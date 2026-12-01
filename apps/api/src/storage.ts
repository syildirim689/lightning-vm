// A location's storage for staff: its datastores with their real and promised use, which servers are on them, the rule a
// new disk is placed by, and load balancing (balance.ts). Also who had an IP address when (ip_history, written by the
// database itself).
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { audit, type AuthedRequest } from './auth';
import { loadsOf } from './balance';
import { capabilitiesOf } from './capacity';
import { Fields, platformCan } from './catalog';
import { pool } from './db';
import { apiError } from './errors';
import { Can, PermissionGuard } from './rbac';
import { hashOf, startOperation } from './servers';

type Input = Record<string, unknown>;
const policies = ['most_free', 'best_fit', 'in_order'], modes = ['off', 'suggest', 'auto'];
async function poolOf(id: string) {
  const { rows: [p] } = await pool.query('SELECT p.*, c.kind, c.operations FROM resource_pools p JOIN vmware_connections c ON c.id = p.connection_id WHERE p.id = $1', [id]);
  if (!p) throw apiError(404, 'NOT_FOUND', 'Unknown pool');
  return p;
}
const n = (v: unknown) => Number(v ?? 0);

@Controller('admin') @UseGuards(PermissionGuard)
export class StorageController {
  @Get('pools/:id/storage') @Can('catalog.view', 'catalog.manage')
  async storage(@Param('id', ParseUUIDPipe) id: string) {
    const p = await poolOf(id);
    const { hosts, stores, vms } = await loadsOf(p);
    const { rows: moves } = await pool.query(`SELECT b.id, b.server_id AS "serverId", s.name AS "serverName", b.reason, b.outcome, b.error, b.created_at AS "createdAt",
        COALESCE(hf.name, df.name, b.source) AS source, COALESCE(ht.name, dt.name, b.target) AS target, b.target AS "targetMoref", o.status
      FROM balance_moves b JOIN servers s ON s.id = b.server_id LEFT JOIN operations o ON o.id = b.operation_id
      LEFT JOIN vmware_hosts hf ON b.reason <> 'storage' AND hf.connection_id = $2 AND hf.moref = b.source LEFT JOIN vmware_hosts ht ON b.reason <> 'storage' AND ht.connection_id = $2 AND ht.moref = b.target
      LEFT JOIN vmware_datastores df ON b.reason = 'storage' AND df.connection_id = $2 AND df.moref = b.source LEFT JOIN vmware_datastores dt ON b.reason = 'storage' AND dt.connection_id = $2 AND dt.moref = b.target
      WHERE b.pool_id = $1 ORDER BY b.created_at DESC LIMIT 20`, [id, p.connection_id]);
    const on = (moref: string) => vms.filter((v) => v.datastore_moref === moref);
    return {
      policy: p.datastore_policy, canMove: capabilitiesOf(p.kind, p.operations).migrate,
      balance: { mode: p.balance_mode, cpuPct: p.balance_cpu_pct, memoryPct: p.balance_memory_pct, storagePct: p.balance_storage_pct, minutes: p.balance_minutes },
      datastores: stores.map((d) => ({ moref: d.moref, name: d.name, type: d.type, capacityBytes: n(d.capacity_bytes), freeBytes: n(d.free_bytes), uncommittedBytes: n(d.uncommitted_bytes),
        pendingBytes: n(d.pending_bytes), roomBytes: n(d.room_bytes), usedPct: n(d.used_pct), accessible: d.accessible, maintenance: !['', 'normal'].includes(d.maintenance_mode ?? ''), paused: d.paused,
        refreshedAt: d.refreshed_at, servers: on(d.moref).sort((a, b) => n(b.bytes) - n(a.bytes)).slice(0, 200).map((v) => ({ id: v.id, name: v.name, bytes: n(v.bytes) })) })),
      hosts: hosts.map((h) => { const last = h.samples.at(-1); return { moref: h.moref, name: h.name, usable: h.usable, cpuPct: last ? Math.round(last.cpu) : null, memoryPct: last ? Math.round(last.memory) : null,
        servers: vms.filter((v) => v.host_moref === h.moref).length }; }),
      moves,
    };
  }

  // A field not sent keeps its value. `order`: the datastores in the order they are filled ("in_order").
  @Put('pools/:id/storage') @Can('catalog.manage')
  async update(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: Input) {
    const p = await poolOf(id);
    const f = new Fields(body ?? {});
    const one = (name: string, list: string[], now: string) => { const v = body?.[name] === undefined ? now : String(body[name]); if (!list.includes(v)) f.errors[name] = 'INVALID_VALUE'; return v; };
    const all = p.datastore_morefs as string[];
    const list = (name: string, now: string[]) => { const v = body?.[name]; if (v === undefined) return now;
      if (!Array.isArray(v) || !v.every((m) => all.includes(m)) || new Set(v).size !== v.length) { f.errors[name] = 'INVALID_VALUE'; return now; } return v as string[]; };
    const v = { policy: one('policy', policies, p.datastore_policy), mode: one('mode', modes, p.balance_mode), paused: list('paused', p.datastore_paused), order: list('order', all),
      cpuPct: f.int('cpuPct', 50, 100, p.balance_cpu_pct), memoryPct: f.int('memoryPct', 50, 100, p.balance_memory_pct), storagePct: f.int('storagePct', 50, 100, p.balance_storage_pct), minutes: f.int('minutes', 10, 120, p.balance_minutes) };
    if (v.order.length !== all.length) f.errors.order = 'INVALID_VALUE';
    f.done();
    if (v.mode !== 'off' && !capabilitiesOf(p.kind, p.operations).migrate) throw apiError(409, 'PLATFORM_NOT_SUPPORTED', 'This platform cannot move servers');
    await pool.query(`UPDATE resource_pools SET datastore_policy = $2, datastore_paused = $3, datastore_morefs = $4, balance_mode = $5, balance_cpu_pct = $6, balance_memory_pct = $7, balance_storage_pct = $8,
      balance_minutes = $9, updated_at = now() WHERE id = $1`, [id, v.policy, v.paused, v.order, v.mode, v.cpuPct, v.memoryPct, v.storagePct, v.minutes]);
    await audit(req, 'catalog.pool_storage', 'success', req.user.id, { id, ...v });
    return v;
  }

  // Every server of this location on a datastore goes to the others, the biggest first, each to the one with the most
  // room left; what does not fit or is busy is listed. The datastore takes no new servers from then on.
  @Post('pools/:id/storage/:datastore/evacuate') @HttpCode(202) @Can('servers.manage_all')
  async evacuate(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Param('datastore') moref: string) {
    const p = await poolOf(id);
    if (!(p.datastore_morefs as string[]).includes(moref)) throw apiError(404, 'NOT_FOUND', 'Unknown datastore');
    await platformCan(id, 'migrate');
    await pool.query('UPDATE resource_pools SET datastore_paused = array_append(datastore_paused, $2), updated_at = now() WHERE id = $1 AND NOT $2 = ANY(datastore_paused)', [id, moref]);
    const { stores, vms } = await loadsOf(p);
    const room = new Map(stores.filter((d) => d.moref !== moref && d.accessible && !d.paused && ['', 'normal'].includes(d.maintenance_mode ?? ''))
      .map((d) => [d.moref as string, { left: Math.min(n(d.room_bytes), n(d.real_bytes)), hosts: d.host_morefs as string[] }]));
    const started: string[] = [], skipped: { name: string; reason: string }[] = [];
    for (const s of vms.filter((v) => v.datastore_moref === moref).sort((a, b) => n(b.bytes) - n(a.bytes))) {
      const target = [...room].filter(([, r]) => r.left >= n(s.bytes) && (!r.hosts.length || !s.host_moref || r.hosts.includes(s.host_moref))).sort(([, a], [, b]) => b.left - a.left)[0];
      if (!s.movable) { skipped.push({ name: s.name, reason: 'INVALID_SERVER_STATE' }); continue; }
      if (!target) { skipped.push({ name: s.name, reason: 'DATASTORE_FULL' }); continue; }
      const key = `migrate:${s.id}:${randomUUID()}`, params = { host: null, datastore: target[0] };
      try { await startOperation(req, s, 'migrate', key, hashOf({ id: s.id, ...params, key }), params); target[1].left -= n(s.bytes); started.push(s.name); }
      catch (e) { skipped.push({ name: s.name, reason: (e as { getResponse?: () => { code?: string } }).getResponse?.().code ?? 'FAILED' }); }
    }
    await audit(req, 'catalog.datastore_evacuate', 'success', req.user.id, { id, datastore: moref, started: started.length, skipped: skipped.length });
    return { started, skipped };
  }

  // Who had an address, newest first: by address, server name or owner's e-mail (part of it), or of one server.
  @Get('ip-history') @Can('catalog.view', 'catalog.manage', 'servers.view_all')
  async ipHistory(@Query('q') q?: string, @Query('ipPoolId') ipPoolId?: string, @Query('serverId') serverId?: string) {
    const id = (v?: string) => (v && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v) ? v : null);
    const text = typeof q === 'string' ? q.trim().slice(0, 100).replace(/[\\%_]/g, '\\$&') : '';
    const { rows } = await pool.query(`SELECT h.id::text AS id, host(h.address) AS address, h.ip_pool_id AS "ipPoolId", h.kind, h.server_id AS "serverId", h.server_name AS "serverName", u.email AS owner,
        h.assigned_at AS "assignedAt", h.released_at AS "releasedAt", (s.id IS NOT NULL AND s.state <> 'deleted') AS "serverExists"
      FROM ip_history h LEFT JOIN users u ON u.id = h.owner_id LEFT JOIN servers s ON s.id = h.server_id
      WHERE ($1 = '' OR host(h.address) ILIKE '%' || $1 || '%' OR h.server_name ILIKE '%' || $1 || '%' OR u.email ILIKE '%' || $1 || '%')
        AND ($2::uuid IS NULL OR h.ip_pool_id = $2) AND ($3::uuid IS NULL OR h.server_id = $3)
      ORDER BY h.released_at IS NOT NULL, COALESCE(h.released_at, h.assigned_at) DESC, h.id DESC LIMIT 500`, [text, id(ipPoolId), id(serverId)]);
    return { history: rows };
  }
}
