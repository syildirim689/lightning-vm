// The activity log: every request a person makes to the panel, written after its answer (main.ts, onResponse) as one
// readable row: who (account, API token or nobody signed in), what (method, route, the documented summary of the
// route), on what (the path and its ids), how it went (status, time), from where (IP, browser) and with which input
// (the body, with every secret masked). The logging settings say which requests: writes only (the default), all of
// them with the pages people open, or none. The curated audit log (audit_events) stays as it is beside it.
import { Body, Controller, Get, HttpCode, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { audit, SessionGuard, type AuthedRequest } from './auth';
import { docs } from './api-docs';
import { pool } from './db';
import { apiError } from './errors';
import { logEvent } from './log';
import { Can, PermissionGuard } from './rbac';
import { getSettings, saveSettings, type LoggingSettings } from './settings-store';
import { maskInput, maxDetails } from './mask';

// The query string, with secret parameters masked (a reset link's token, a provider's code).
function maskQuery(q: unknown) {
  if (!q || typeof q !== 'object' || !Object.keys(q).length) return undefined;
  return maskInput(q, 1) as Record<string, unknown>;
}

// Requests that are not somebody doing something: health and metrics probes, the live event stream, the page-view
// beacon itself (it is written as a VIEW row) and the log's own polling of the console's state.
const skipped = /^\/(health|healthz|ready|metrics|live|activity\/view)(\/|$)/;
// Heartbeats the panel sends by itself while a page is open: who is looking at a support ticket.
const heartbeats = new Set(['POST /admin/support/tickets/:id/presence']);
const reads = new Set(['GET', 'HEAD']);

type Row = [Date, string | null, string, string, string | null, string, number, number, string | null, string | null, string, object];
let queue: Row[] = [];
let timer: NodeJS.Timeout | null = null;
async function flush() {
  timer = null;
  const rows = queue; queue = [];
  if (!rows.length) return;
  const values: unknown[] = [];
  const marks = rows.map((r, i) => { values.push(...r); return `(${r.map((_, j) => `$${i * r.length + j + 1}`).join(', ')})`; });
  try {
    await pool.query(`INSERT INTO request_log (at, user_id, via, method, route, path, status, duration_ms, ip, user_agent, request_id, details) VALUES ${marks.join(', ')}`, values);
  } catch (e) { logEvent('error', 'request_log_failed', { error: String((e as Error)?.message ?? e).slice(0, 200), rows: rows.length }); }
}
function push(r: Row) {
  queue.push(r);
  if (queue.length >= 200) void flush();
  else timer ??= setTimeout(() => void flush(), 1000);
}
export const flushRequestLog = flush;

const inet = (ip?: string) => (ip && /^[0-9a-f.:]+$/i.test(ip) ? ip : null);
const agent = (req: FastifyRequest) => String(req.headers['user-agent'] ?? '').slice(0, 300) || null;

// main.ts, onResponse: one row per request, as the settings say.
export async function logRequest(req: FastifyRequest, reply: FastifyReply) {
  if (req.method === 'OPTIONS') return;
  const route = req.routeOptions?.url ?? null;
  const path = (req.url ?? '').split('?')[0];
  if (skipped.test(path) || heartbeats.has(`${req.method} ${route}`)) return;
  let s: LoggingSettings;
  try { s = await getSettings('logging'); } catch { return; }
  if (s.requests === 'off' || (s.requests === 'writes' && reads.has(req.method))) return;
  const r = req as Partial<AuthedRequest>;
  const userId = r.user?.id ?? null;
  // Somebody not signed in: their sign-in, sign-up and password-reset attempts and the like (any write); reads
  // without a person are the public pages and are left out.
  if (!userId && reads.has(req.method)) return;
  // The panel's own background reads (lists loading and refreshing, the menu's counts): what the person opened is the
  // page (a VIEW row), not each read behind it. Only for the panel's own sessions; API tokens are logged as they are.
  if (reads.has(req.method) && req.headers['x-lvm-background'] === '1' && !r.sessionId?.startsWith('token:')) return;
  const via = !userId ? 'anonymous' : r.sessionId?.startsWith('token:') ? 'token' : 'session';
  const body = s.bodies && !reads.has(req.method) && req.body && typeof req.body === 'object' ? maskInput(req.body) : undefined;
  let details: Record<string, unknown> = { ...(maskQuery(req.query) && { query: maskQuery(req.query) }), ...(body !== undefined && { body }),
    ...(r.sessionInfo?.impersonated && { impersonated: true }),
    ...(reply.statusCode >= 400 && (reply as { lvmErrorCode?: unknown }).lvmErrorCode ? { error: String((reply as { lvmErrorCode?: unknown }).lvmErrorCode).slice(0, 80) } : {}) };
  if (JSON.stringify(details).length > maxDetails) details = { ...details, body: '(too large to keep)' };
  push([new Date(), userId, via, req.method, route, path.slice(0, 500), reply.statusCode, Math.round(reply.elapsedTime), inet(req.ip), agent(req), String(req.id), details]);
}

// What a row means in words: the summary the API reference has for its route, in the reader's language.
export function describe(method: string, route: string | null, lang: 'tr' | 'en') {
  if (method === 'VIEW') return null;
  const d = route ? docs[`${method} ${route}`] : undefined;
  return d ? (d.summary as { tr: string; en: string })[lang] : null;
}

const page = 100;
type Filters = { before?: string; q?: string; user?: string; method?: string; status?: string; from?: string; to?: string };
function where(f: Filters) {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => { values.push(v); clauses.push(sql.replace('?', `$${values.length}`)); };
  if (f.before && /^\d{1,19}$/.test(f.before)) add('l.id < ?', f.before);
  const q = (f.q ?? '').trim().slice(0, 100);
  if (q) add(`(l.path ILIKE '%' || ? || '%' OR u.email ILIKE '%' || $${values.length + 1} || '%' OR host(l.ip) LIKE $${values.length + 1} || '%' OR l.details::text ILIKE '%' || $${values.length + 1} || '%')`, q);
  if (f.user && /^[0-9a-f-]{36}$/i.test(f.user)) add('l.user_id = ?', f.user);
  if (f.method && /^(GET|POST|PUT|PATCH|DELETE|VIEW|WRITE)$/.test(f.method)) {
    if (f.method === 'WRITE') clauses.push("l.method IN ('POST', 'PUT', 'PATCH', 'DELETE')"); else add('l.method = ?', f.method);
  }
  if (f.status === 'ok') clauses.push('l.status < 400'); else if (f.status === 'error') clauses.push('l.status >= 400');
  if (f.from && !Number.isNaN(Date.parse(f.from))) add('l.at >= ?', new Date(f.from));
  if (f.to && !Number.isNaN(Date.parse(f.to))) add('l.at < ?', new Date(f.to));
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}
const columns = `l.id::text, l.at, l.user_id AS "userId", u.email, l.via, l.method, l.route, l.path, l.status, l.duration_ms AS "durationMs", host(l.ip) AS ip, l.user_agent AS "userAgent", l.request_id AS "requestId", l.details`;
const langOf = (req: FastifyRequest) => (/^en/i.test(String(req.headers['accept-language'] ?? '')) ? 'en' : 'tr');

const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

@Controller('admin') @UseGuards(PermissionGuard)
export class RequestLogController {
  @Get('request-log') @Can('audit.view')
  async list(@Req() req: FastifyRequest, @Query() f: Filters) {
    const w = where(f);
    const { rows } = await pool.query(`SELECT ${columns} FROM request_log l LEFT JOIN users u ON u.id = l.user_id ${w.sql} ORDER BY l.id DESC LIMIT ${page + 1}`, w.values);
    const lang = langOf(req);
    const entries = rows.slice(0, page).map((r) => ({ ...r, summary: describe(r.method, r.route, lang) }));
    return { entries, nextBefore: rows.length > page ? rows[page - 1].id : null };
  }

  // The rows of a period as CSV (spreadsheet), at most 100 000; the download itself is audited.
  @Get('request-log/export') @Can('audit.view')
  async export(@Req() req: AuthedRequest, @Res() reply: FastifyReply, @Query() f: Filters) {
    const w = where({ ...f, before: undefined });
    const { rows } = await pool.query(`SELECT ${columns} FROM request_log l LEFT JOIN users u ON u.id = l.user_id ${w.sql} ORDER BY l.id DESC LIMIT 100000`, w.values);
    const lang = langOf(req);
    const head = ['time', 'user', 'via', 'method', 'route', 'summary', 'path', 'status', 'duration_ms', 'ip', 'user_agent', 'request_id', 'details'];
    const lines = rows.map((r) => [r.at.toISOString(), r.email ?? r.userId ?? '', r.via, r.method, r.route ?? '', describe(r.method, r.route, lang) ?? '', r.path, r.status ?? '', r.durationMs ?? '',
      r.ip ?? '', r.userAgent ?? '', r.requestId ?? '', r.details].map(csvCell).join(','));
    await audit(req, 'audit.request_log_exported', 'success', req.user.id, { rows: rows.length, from: f.from ?? null, to: f.to ?? null });
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="activity-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send('﻿' + [head.join(','), ...lines].join('\r\n'));
  }

  @Get('settings/logging') @Can('settings.view', 'settings.manage')
  settings() { return getSettings('logging'); }

  @Put('settings/logging') @Can('settings.manage')
  async save(@Req() req: AuthedRequest, @Body() body: Record<string, unknown>) {
    const fields: Record<string, string> = {};
    const days = (k: string, max: number) => { const n = Number(body?.[k]); if (!Number.isInteger(n) || n < 0 || n > max) fields[k] = 'INVALID_VALUE'; return n; };
    const requests = ['off', 'writes', 'all'].includes(String(body?.requests)) ? String(body.requests) as LoggingSettings['requests'] : (fields.requests = 'INVALID_VALUE', 'writes' as const);
    const value: LoggingSettings = { requests, bodies: body?.bodies === true, requestDays: days('requestDays', 3650), auditDays: days('auditDays', 3650),
      recordConsole: body?.recordConsole === true, recordInput: body?.recordInput === true, recordingDays: days('recordingDays', 3650), notifyUser: body?.notifyUser !== false };
    if (Object.keys(fields).length) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', fields);
    await saveSettings('logging', value);
    await audit(req, 'settings.logging', 'success', req.user.id, value);
    return value;
  }
}

// The pages a person opens in the panel (the web app reports each one), written as VIEW rows when the settings log
// everything.
@Controller() @UseGuards(SessionGuard)
export class PageViewController {
  @Post('activity/view') @HttpCode(204)
  async view(@Req() req: AuthedRequest, @Body() body: { path?: unknown; title?: unknown }) {
    const s = await getSettings('logging');
    if (s.requests !== 'all') return;
    const path = typeof body?.path === 'string' && body.path.startsWith('/') ? body.path.slice(0, 500) : null;
    if (!path) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { path: 'INVALID_VALUE' });
    const title = typeof body?.title === 'string' ? body.title.slice(0, 200) : undefined;
    push([new Date(), req.user.id, req.sessionId.startsWith('token:') ? 'token' : 'session', 'VIEW', null, path.split('?')[0].split('#')[0], 200, 0, inet(req.ip), agent(req), String(req.id),
      { ...(title && { title }), ...(path.includes('?') && { query: maskQuery(Object.fromEntries(new URLSearchParams(path.split('?')[1]))) }) }]);
  }
}
