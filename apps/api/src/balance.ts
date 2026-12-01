// Load balancing of a location (off unless staff turn it on): every minute the last loads the worker measured are checked
// against its limits (balance-rules.ts); a server is moved live, or the move is only suggested. Needs a platform that
// moves servers (vCenter): standalone hosts cannot hand a running server to each other.
import { randomUUID } from 'node:crypto';
import type { AuthedRequest } from './auth';
import { hostMove, storeMove, type HostLoad, type Limits, type StoreLoad, type Vm } from './balance-rules';
import { capabilitiesOf } from './capacity';
import { pool, redis } from './db';
import { logEvent } from './log';
import { restoreHold } from './restore-hold';
import { hashOf, startOperation } from './servers';

export async function loadsOf(p: Record<string, any>) {
  const [hosts, stores, vms] = await Promise.all([
    pool.query(`SELECT h.moref, h.name, (h.in_maintenance IS NOT TRUE AND h.connection_state = 'connected') AS usable,
        COALESCE(json_agg(json_build_object('cpu', l.cpu_mhz * 100.0 / l.cpu_total_mhz, 'memory', l.memory_mb * 100.0 / l.memory_total_mb, 'at', l.at) ORDER BY l.at)
          FILTER (WHERE l.at IS NOT NULL), '[]') AS samples, max(l.cpu_total_mhz)::float8 AS cpu, max(l.memory_total_mb)::float8 AS memory
      FROM vmware_hosts h LEFT JOIN host_loads l ON l.connection_id = h.connection_id AND l.host_moref = h.moref AND l.at > now() - make_interval(mins => $3)
      WHERE h.connection_id = $1 AND (h.parent = $2 OR h.moref = $2) GROUP BY h.connection_id, h.moref, h.name ORDER BY h.name`, [p.connection_id, p.compute_moref, p.balance_minutes]),
    pool.query('SELECT * FROM pool_datastores WHERE pool_id = $1 ORDER BY sort_order', [p.id]),
    // A server busy, locked, held or moved lately (two hours; a disk, a day) stays where it is.
    pool.query(`SELECT s.id, s.name, s.owner_id, sp.host_moref, sp.datastore_moref, sp.cpu_mhz, sp.memory_mb, sp.bytes::float8 AS bytes,
        (s.state = 'ready' AND s.vm_moref IS NOT NULL AND NOT s.locked AND NOT s.billing_hold AND sp.measured_at > now() - interval '20 minutes'
          AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.status IN ('pending', 'running'))) AS movable,
        EXISTS (SELECT 1 FROM balance_moves b WHERE b.server_id = s.id AND b.outcome <> 'suggested'
          AND b.created_at > now() - CASE b.reason WHEN 'storage' THEN interval '1 day' ELSE interval '2 hours' END) AS moved
      FROM servers s JOIN server_placement sp ON sp.server_id = s.id WHERE s.pool_id = $1 AND s.state <> 'deleted'`, [p.id]),
  ]);
  return { hosts: hosts.rows, stores: stores.rows, vms: vms.rows };
}

const limitsOfPool = (p: Record<string, any>): Limits => ({ cpu: p.balance_cpu_pct, memory: p.balance_memory_pct, storage: p.balance_storage_pct });

async function balance(p: Record<string, any>) {
  // One move at a time in a location, and time for its effect to be measured.
  if ((await pool.query(`SELECT 1 FROM operations o JOIN servers s ON s.id = o.server_id WHERE s.pool_id = $1 AND o.kind = 'migrate' AND (o.status IN ('pending', 'running') OR o.finished_at > now() - make_interval(mins => $2))`, [p.id, p.balance_minutes])).rowCount) return;
  const at = await loadsOf(p);
  const hosts: HostLoad[] = at.hosts.map((h) => ({ moref: h.moref, usable: h.usable, cpuTotalMhz: h.cpu ?? 0, memoryTotalMb: h.memory ?? 0, samples: h.samples }));
  const stores: StoreLoad[] = at.stores.map((d) => ({ moref: d.moref, usable: d.accessible && !d.paused && ['', 'normal'].includes(d.maintenance_mode ?? ''), capacityBytes: Number(d.capacity_bytes),
    freeBytes: Number(d.real_bytes), roomBytes: Number(d.room_bytes), hosts: d.host_morefs }));
  const vms: Vm[] = at.vms.map((v) => ({ id: v.id, host: v.host_moref, datastore: v.datastore_moref, cpuMhz: v.cpu_mhz ?? 0, memoryMb: v.memory_mb ?? 0, bytes: v.bytes ?? 0, movable: v.movable && !v.moved }));
  // A day-old picture of the datastores moves nothing.
  const fresh = at.stores.length > 0 && at.stores.every((d) => Date.now() - new Date(d.refreshed_at).getTime() < 20 * 60_000);
  const move = hostMove(hosts, stores, vms, limitsOfPool(p)) ?? (fresh ? storeMove(stores, vms, limitsOfPool(p)) : null);
  if (!move) return;
  if (p.balance_mode === 'suggest') {
    await pool.query(`INSERT INTO balance_moves (pool_id, server_id, reason, source, target, outcome) SELECT $1, $2, $3, $4, $5, 'suggested'
      WHERE NOT EXISTS (SELECT 1 FROM balance_moves WHERE pool_id = $1 AND outcome = 'suggested' AND reason = $3 AND source = $4 AND created_at > now() - interval '6 hours')`, [p.id, move.server, move.reason, move.source, move.target]);
    return;
  }
  const s = at.vms.find((v) => v.id === move.server)!;
  const params = move.reason === 'storage' ? { host: null, datastore: move.target } : { host: move.target, datastore: null };
  // Nobody in particular asked: the audit row has no actor and names the balancer.
  const key = `balance:${s.id}:${randomUUID()}`;
  const pseudo = { id: 'balance', ip: null, user: { id: null } } as unknown as AuthedRequest;
  const op = await startOperation(pseudo, { id: s.id, owner_id: s.owner_id }, 'migrate', key, hashOf({ id: s.id, ...params, key }), params)
    .catch((e) => ({ error: (e as { getResponse?: () => { code?: string } }).getResponse?.().code ?? 'FAILED' }));
  const error = 'error' in op ? op.error : null;
  await pool.query('INSERT INTO balance_moves (pool_id, server_id, reason, source, target, outcome, error, operation_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [p.id, move.server, move.reason, move.source, move.target, error ? 'failed' : 'started', error, 'id' in op ? op.id : null]);
  logEvent('info', 'balance_move', { pool: p.id, server: move.server, reason: move.reason, ...(error && { error }) });
}

export async function runBalance() {
  const { rows } = await pool.query(`SELECT p.*, c.kind, c.operations FROM resource_pools p JOIN vmware_connections c ON c.id = p.connection_id WHERE p.balance_mode <> 'off'`);
  for (const p of rows.filter((x) => capabilitiesOf(x.kind, x.operations).migrate)) {
    await balance(p).catch((e) => logEvent('error', 'balance_failed', { pool: p.id, error: String((e as Error)?.message ?? e).slice(0, 200) }));
  }
  await pool.query("DELETE FROM balance_moves WHERE created_at < now() - interval '90 days'");
  await pool.query("DELETE FROM ip_history WHERE released_at < now() - interval '2 years'");
}

export function startBalancer() {
  return setInterval(async () => {
    if (!(await redis.set('lock:balance', '1', 'EX', 55, 'NX').catch(() => null))) return;
    if (await restoreHold().catch(() => true)) return; // what the database says is from the backup
    await runBalance().catch((e) => logEvent('error', 'balance_failed', { error: String((e as Error)?.message ?? e).slice(0, 200) }));
  }, 60_000).unref();
}
