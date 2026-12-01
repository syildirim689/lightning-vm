// Load limits of the hosts: one default for all, and any of them set apart for one host or several at once. A host over
// its CPU or memory limit for its whole time, or a datastore over its disk limit, is noted (over_limits) and told to
// staff; while every host or datastore a location could use is over, the location takes no new orders (a platform that
// moves running servers may relieve it, balance.ts; what runs there is never touched here).
import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { audit, type AuthedRequest } from './auth';
import { hostState, storeOver } from './balance-rules';
import { pool } from './db';
import { apiError } from './errors';
import { notify } from './notify';
import { Can, PermissionGuard } from './rbac';
import { getSettings, saveSettings, type HostLimits } from './settings-store';

type Input = Record<string, unknown>;
const numbers = { cpuPct: [50, 100], memoryPct: [50, 100], storagePct: [50, 100], minutes: [10, 120] } as const;
const flags = ['stopSales', 'alert'] as const;
const column = { cpuPct: 'cpu_pct', memoryPct: 'memory_pct', storagePct: 'storage_pct', minutes: 'minutes', stopSales: 'stop_sales', alert: 'alert' } as const;
type Field = keyof typeof column;

// The fields sent; null (only where allowed): back to the default.
function read(body: unknown, nullable: boolean) {
  const b = (body && typeof body === 'object' ? body : {}) as Input;
  const out: Partial<Record<Field, number | boolean | null>> = {}, errors: Record<string, string> = {};
  for (const k of Object.keys(column) as Field[]) {
    const v = b[k];
    if (v === undefined) continue;
    if (v === null && nullable) out[k] = null;
    else if ((flags as readonly string[]).includes(k)) { if (typeof v === 'boolean') out[k] = v; else errors[k] = 'INVALID_VALUE'; }
    else { const [min, max] = numbers[k as keyof typeof numbers]; if (Number.isInteger(v) && (v as number) >= min && (v as number) <= max) out[k] = v as number; else errors[k] = 'OUT_OF_RANGE'; }
  }
  if (Object.keys(errors).length) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', errors);
  return out;
}

@Controller('admin/host-limits') @UseGuards(PermissionGuard)
export class HostLimitsController {
  @Get() @Can('vmware.view', 'vmware.manage', 'catalog.view', 'catalog.manage')
  async list() {
    const { rows: hosts } = await pool.query(`SELECT e.connection_id AS "connectionId", c.name AS "connectionName", c.kind, e.moref, e.name,
        json_build_object('cpuPct', e.cpu_pct, 'memoryPct', e.memory_pct, 'storagePct', e.storage_pct, 'minutes', e.minutes, 'stopSales', e.stop_sales, 'alert', e.alert) AS limits,
        json_build_object('cpuPct', l.cpu_pct, 'memoryPct', l.memory_pct, 'storagePct', l.storage_pct, 'minutes', l.minutes, 'stopSales', l.stop_sales, 'alert', l.alert) AS own,
        round(n.cpu_mhz * 100.0 / n.cpu_total_mhz)::int AS "cpuPct", round(n.memory_mb * 100.0 / n.memory_total_mb)::int AS "memoryPct", n.at AS "measuredAt",
        (SELECT max(CASE WHEN d.capacity_bytes > 0 THEN round((d.capacity_bytes - d.free_bytes) * 100.0 / d.capacity_bytes)::int END) FROM vmware_datastores d
          WHERE d.connection_id = e.connection_id AND d.accessible AND (cardinality(d.host_morefs) = 0 OR e.moref = ANY(d.host_morefs))) AS "storagePct",
        o.reason AS over, o.since AS "overSince",
        ARRAY(SELECT p.name FROM resource_pools p JOIN pool_sales_stopped s ON s.pool_id = p.id AND (s.host_reason IS NOT NULL OR s.storage_over)
          WHERE p.connection_id = e.connection_id AND (e.parent = p.compute_moref OR e.moref = p.compute_moref) ORDER BY p.name) AS stopped
      FROM host_effective_limits e JOIN vmware_connections c ON c.id = e.connection_id
      LEFT JOIN host_limits l ON l.connection_id = e.connection_id AND l.host_moref = e.moref
      LEFT JOIN over_limits o ON o.connection_id = e.connection_id AND o.kind = 'host' AND o.moref = e.moref
      LEFT JOIN LATERAL (SELECT * FROM host_loads x WHERE x.connection_id = e.connection_id AND x.host_moref = e.moref ORDER BY x.at DESC LIMIT 1) n ON true
      ORDER BY c.name, e.name`);
    return { defaults: await getSettings('hostLimits'), hosts };
  }

  @Put('defaults') @Can('vmware.manage')
  async defaults(@Req() req: AuthedRequest, @Body() body: Input) {
    const value = { ...(await getSettings('hostLimits')), ...read(body, false) } as HostLimits;
    await saveSettings('hostLimits', value);
    await audit(req, 'vmware.host_limits_default', 'success', req.user.id, value);
    return value;
  }

  // One host or many at once: the fields sent are set on all of them (null: back to the default), the others stay.
  @Put() @Can('vmware.manage')
  async set(@Req() req: AuthedRequest, @Body() body: Input) {
    const list = Array.isArray(body?.hosts) ? body.hosts as Input[] : [];
    const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if (!list.length || list.length > 500 || !list.every((h) => h && uuid.test(String(h.connectionId)) && typeof h.moref === 'string')) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { hosts: 'REQUIRED' });
    const v = read(body.limits, true);
    const fields = Object.keys(v) as Field[];
    if (!fields.length) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { limits: 'REQUIRED' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const h of list) {
        // Column names come from the list above, never from the request.
        const { rowCount } = await client.query(`INSERT INTO host_limits (connection_id, host_moref, ${fields.map((f) => column[f]).join(', ')})
          SELECT connection_id, moref, ${fields.map((f, i) => `$${i + 3}::${(flags as readonly string[]).includes(f) ? 'boolean' : 'int'}`).join(', ')} FROM vmware_hosts WHERE connection_id = $1 AND moref = $2
          ON CONFLICT (connection_id, host_moref) DO UPDATE SET ${fields.map((f) => `${column[f]} = EXCLUDED.${column[f]}`).join(', ')}`, [h.connectionId, h.moref, ...fields.map((f) => v[f])]);
        if (!rowCount) throw apiError(404, 'NOT_FOUND', 'Unknown host');
      }
      await client.query('DELETE FROM host_limits WHERE cpu_pct IS NULL AND memory_pct IS NULL AND storage_pct IS NULL AND minutes IS NULL AND stop_sales IS NULL AND alert IS NULL');
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK').catch(() => undefined); throw err; } finally { client.release(); }
    await audit(req, 'vmware.host_limits', 'success', req.user.id, { hosts: list.map((h) => String(h.moref)), limits: v });
    return { changed: list.length };
  }
}

// Whether a location takes new orders now: the limit that stops it, or null.
export async function salesStopped(poolId: unknown, db: Pick<typeof pool, 'query'> = pool): Promise<'cpu' | 'memory' | 'storage' | null> {
  const { rows: [s] } = await db.query('SELECT host_reason, storage_over FROM pool_sales_stopped WHERE pool_id = $1', [poolId]);
  return s?.host_reason ?? (s?.storage_over ? 'storage' : null);
}

async function note(kind: 'host' | 'datastore', at: { connection_id: string; moref: string; name: string; connection: string; before: string | null; alert: boolean }, now: string | null, pct: number) {
  if (now === at.before) return;
  const key = [at.connection_id, kind, at.moref];
  if (now) await pool.query('INSERT INTO over_limits (connection_id, kind, moref, reason) VALUES ($1, $2, $3, $4) ON CONFLICT (connection_id, kind, moref) DO UPDATE SET reason = EXCLUDED.reason', [...key, now]);
  else await pool.query('DELETE FROM over_limits WHERE connection_id = $1 AND kind = $2 AND moref = $3', key);
  // Told when it begins and when it ends, not when only the reason changes.
  if (at.alert && (!at.before || !now)) await notify(now ? 'admin.host_over_limit' : 'admin.host_under_limit', 'staff:vmware.view', { name: at.name, connection: at.connection, kind, reason: now ?? at.before, pct: Math.round(pct) });
}

export async function checkLimits() {
  const { rows: hosts } = await pool.query(`SELECT e.*, c.name AS connection, o.reason AS before,
      COALESCE((SELECT json_agg(json_build_object('cpu', l.cpu_mhz * 100.0 / l.cpu_total_mhz, 'memory', l.memory_mb * 100.0 / l.memory_total_mb) ORDER BY l.at) FROM host_loads l
        WHERE l.connection_id = e.connection_id AND l.host_moref = e.moref AND l.at > now() - make_interval(mins => e.minutes)), '[]') AS samples
    FROM host_effective_limits e JOIN vmware_connections c ON c.id = e.connection_id
    LEFT JOIN over_limits o ON o.connection_id = e.connection_id AND o.kind = 'host' AND o.moref = e.moref`);
  for (const h of hosts) {
    const now = hostState({ samples: h.samples, limits: { cpu: h.cpu_pct, memory: h.memory_pct } }, h.before);
    const r = (now ?? h.before) as 'cpu' | 'memory' | null;
    await note('host', h, now, r && h.samples.length ? h.samples.at(-1)[r] : 0);
  }
  // Only datastores a location uses, measured lately; one no location uses any more is forgotten.
  const { rows: stores } = await pool.query(`SELECT d.connection_id, d.moref, d.name, c.name AS connection, o.reason AS before, min(d.used_pct)::float8 AS used, min(d.limit_pct) AS pct, bool_or(d.limit_alerts) AS alert,
      min(d.refreshed_at) > now() - interval '30 minutes' AS fresh
    FROM pool_datastores d JOIN vmware_connections c ON c.id = d.connection_id LEFT JOIN over_limits o ON o.connection_id = d.connection_id AND o.kind = 'datastore' AND o.moref = d.moref
    WHERE d.capacity_bytes > 0 GROUP BY d.connection_id, d.moref, d.name, c.name, o.reason`);
  for (const d of stores) await note('datastore', d, d.fresh && storeOver(d.used, d.pct, !!d.before) ? 'storage' : null, d.used);
  await pool.query(`DELETE FROM over_limits o WHERE (o.kind = 'host' AND NOT EXISTS (SELECT 1 FROM vmware_hosts h WHERE h.connection_id = o.connection_id AND h.moref = o.moref))
    OR (o.kind = 'datastore' AND NOT EXISTS (SELECT 1 FROM pool_datastores d WHERE d.connection_id = o.connection_id AND d.moref = o.moref))`);
}
