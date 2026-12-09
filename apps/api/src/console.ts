import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { pool, redis } from './db';
import { getSettings } from './settings-store';
import { apiError } from './errors';
import { audit, type AuthedRequest } from './auth';
import { Can, PermissionGuard } from './rbac';
import { can } from './permissions';
import { newToken, sha256 } from './security';
import { callAdapter, storedTarget } from './vmware';
import { revokeConsoles, sessionSeconds } from './console-revoke';

// The browser gets only this one-time cookie, scoped to the gateway path. The VMware ticket goes
// to Redis for the console gateway and never appears in a response, URL or log.
const consoleCookie = 'lvm_console';
type Ticket = { url: string; sha1?: string; sha256?: string[]; certPem?: string; headers?: Record<string, string>; password?: string; vmName: string };

const authHash = (req: AuthedRequest) => sha256(req.sessionToken).toString('hex');

// Closing consoles (and the marker that covers tickets not redeemed yet) is in console-revoke.ts, which the session
// code can import too.
export { revokeConsoles };

// bound.asked: the moment before the caller's right to this console was read (a revocation from then on covers the
// ticket); bound.expectName: the managed name the VM must carry (a customer's server; docs/adapter-contract.md).
export async function openConsole(req: AuthedRequest, reply: FastifyReply, connectionId: string, vm: string, ownedServer = false, bound: { asked?: number; expectName?: string } = {}) {
  const issuedAt = bound.asked ?? Date.now();
  // A console belongs to a signed-in browser (its revocation follows the browser session), never to an API token.
  if (req.sessionId.startsWith('token:')) throw apiError(403, 'TOKEN_NOT_ALLOWED', 'Open the console from the panel');
  if (!/^[\w-]{1,80}$/.test(vm)) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { vm: 'INVALID_VALUE' });
  const { rows: [c] } = await pool.query('SELECT * FROM vmware_connections WHERE id = $1', [connectionId]);
  if (!c) throw apiError(404, 'NOT_FOUND', 'Unknown connection');
  // A platform without a console in the panel is said so; on VMware it is a matter of the service account's privilege.
  if (!['vcenter', 'esxi', 'proxmox'].includes(c.kind)) throw apiError(409, 'PLATFORM_NOT_SUPPORTED', 'This platform has no console in the panel yet');
  if (c.kind !== 'proxmox' && !c.operations?.console) throw apiError(409, 'CONSOLE_NOT_PERMITTED', 'The service account lacks the console privilege');
  // Admin route: any VM of a connection. Customer route (ownedServer): the caller already proved ownership.
  if (!ownedServer && !can(req.user.permissions, 'consoles.any')) throw apiError(403, 'FORBIDDEN', 'Permission required');
  let ticket: Ticket;
  try { ticket = await callAdapter<Ticket>('/v1/console-ticket', { ...storedTarget(c), vm, ...(bound.expectName && { expectName: bound.expectName }) }, 30_000); }
  catch (err) {
    const code = (err as { getResponse?: () => { code?: string } }).getResponse?.().code ?? 'VMWARE_ERROR';
    await audit(req, 'console.session_issued', 'failure', req.user.id, { connectionId, vm, code });
    throw err;
  }
  const token = newToken();
  const key = sha256(token).toString('hex');
  // Recorded sessions (logging settings): the gateway writes the screen, and with recordInput the keyboard and mouse
  // too, to a compressed file named by this id; the row says whose session it was (console-recordings.ts).
  const logging = await getSettings('logging');
  const record = logging.recordConsole ? { id: randomUUID(), input: logging.recordInput } : null;
  if (record) {
    const serverId = /^lvm-([0-9a-f-]{36})$/.exec(bound.expectName ?? '')?.[1] ?? null;
    await pool.query('INSERT INTO console_recordings (id, user_id, connection_id, server_id, vm, vm_name, input) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [record.id, req.user.id, connectionId, serverId, vm, ticket.vmName ?? '', record.input]);
  }
  await redis.set(`console:session:${key}`, JSON.stringify({
    url: ticket.url, sha1: ticket.sha1 ?? '', sha256: ticket.sha256 ?? [], certPem: ticket.certPem ?? '', ...(ticket.headers && { headers: ticket.headers }),
    userId: req.user.id, authHash: authHash(req), vm, vmName: ticket.vmName, connectionId, issuedAt, ...(record && { record }),
  }), 'EX', sessionSeconds, 'NX');
  reply.setCookie(consoleCookie, token, { path: '/console/ws', httpOnly: true, sameSite: 'strict', secure: req.protocol === 'https', maxAge: sessionSeconds });
  await audit(req, 'console.session_issued', 'success', req.user.id, { connectionId, vm, vmName: ticket.vmName, ...(record && { recordingId: record.id, recordInput: record.input }) });
  // Proxmox's VNC proxy asks for a one-time password; it opens only this proxy, for this session. recorded: the page
  // says so to the person (unless the settings turned that notice off).
  return { vmName: ticket.vmName, expiresInSeconds: sessionSeconds, path: '/console/ws', ...(ticket.password && { password: ticket.password }),
    ...(record && logging.notifyUser && { recorded: { input: record.input } }) };
}

@Controller('admin') @UseGuards(PermissionGuard)
export class ConsoleController {
  // Admins may open the console of any VM in a connected inventory. Customer consoles (own servers
  // only) arrive with servers and ownership in the provisioning phase.
  @Post('vmware/connections/:id/vms/:vm/console') @HttpCode(201) @Can('consoles.any')
  open(@Req() req: AuthedRequest, @Res({ passthrough: true }) reply: FastifyReply, @Param('id', ParseUUIDPipe) id: string, @Param('vm') vm: string) {
    return openConsole(req, reply, id, vm);
  }

  @Get('console/sessions') @Can('consoles.any', 'vmware.manage')
  async sessions() {
    const active = await redis.hgetall('console:active');
    const entries = Object.entries(active).map(([key, v]) => ({ key, ...JSON.parse(v) }));
    const { rows } = await pool.query('SELECT id, email FROM users WHERE id = ANY($1)', [entries.map((e) => e.userId)]);
    const email = new Map(rows.map((r) => [r.id, r.email]));
    return { sessions: entries.map((e) => ({ ...e, email: email.get(e.userId) ?? null })) };
  }

  @Post('console/sessions/:key/revoke') @HttpCode(204) @Can('consoles.any', 'vmware.manage')
  async revoke(@Req() req: AuthedRequest, @Param('key') key: string) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { key: 'INVALID_VALUE' });
    await revokeConsoles({ sessionKey: key });
    await audit(req, 'console.revoked', 'success', req.user.id, { sessionKey: key });
  }
}
