// Recorded console sessions: the console gateway writes each one to RECORDINGS_DIR/<id>.lvmrec.gz (the screen as the
// VM sent it and, when the settings ask for it, the keyboard and mouse as the person sent them), the worker fills in
// how it ended. Staff with audit.view list them and play them back in the panel; every playback and deletion is
// audited. The worker deletes them after the logging settings' recordingDays.
import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { createReadStream } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { audit, type AuthedRequest } from './auth';
import { pool } from './db';
import { apiError } from './errors';
import { Can, PermissionGuard } from './rbac';

export const recordingsDir = process.env.RECORDINGS_DIR || '/recordings';
export const recordingFile = (id: string) => join(recordingsDir, `${id}.lvmrec.gz`);
const page = 50;

@Controller('admin/console-recordings') @UseGuards(PermissionGuard)
export class ConsoleRecordingsController {
  @Get() @Can('audit.view')
  async list(@Query('before') before?: string, @Query('q') q?: string) {
    const needle = (q ?? '').trim().slice(0, 100);
    const { rows } = await pool.query(`SELECT r.id, r.user_id AS "userId", u.email, r.connection_id AS "connectionId", c.name AS "connectionName", r.server_id AS "serverId", s.name AS "serverName",
        r.vm, r.vm_name AS "vmName", r.input, r.status, r.reason, r.issued_at AS "issuedAt", r.started_at AS "startedAt", r.ended_at AS "endedAt", r.duration_ms AS "durationMs", r.bytes
      FROM console_recordings r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN vmware_connections c ON c.id = r.connection_id LEFT JOIN servers s ON s.id = r.server_id
      WHERE r.status <> 'unused' AND ($1::timestamptz IS NULL OR r.issued_at < $1)
        AND ($2 = '' OR u.email ILIKE '%' || $2 || '%' OR r.vm_name ILIKE '%' || $2 || '%' OR s.name ILIKE '%' || $2 || '%' OR r.vm = $2)
      ORDER BY r.issued_at DESC LIMIT ${page + 1}`, [before && !Number.isNaN(Date.parse(before)) ? new Date(before) : null, needle]);
    return { recordings: rows.slice(0, page), nextBefore: rows.length > page ? rows[page - 1].issuedAt : null };
  }

  // The compressed file as it is (the browser unpacks and plays it); its viewing is audited.
  @Get(':id/file') @Can('audit.view')
  async file(@Req() req: AuthedRequest, @Res() reply: FastifyReply, @Param('id', ParseUUIDPipe) id: string) {
    const { rows: [r] } = await pool.query('SELECT id, vm, vm_name, user_id, status FROM console_recordings WHERE id = $1', [id]);
    if (!r) throw apiError(404, 'NOT_FOUND', 'Unknown recording');
    const path = recordingFile(id);
    const info = await stat(path).catch(() => null);
    if (!info) throw apiError(404, 'RECORDING_MISSING', 'The recording file is not there (deleted after its retention, or never written)');
    await audit(req, 'console.recording_viewed', 'success', req.user.id, { recordingId: id, vm: r.vm, vmName: r.vm_name, ownerOfSession: r.user_id });
    reply.header('content-type', 'application/octet-stream').header('content-length', String(info.size)).header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename="console-${id}.lvmrec.gz"`);
    return reply.send(createReadStream(path));
  }

  @Delete(':id') @HttpCode(204) @Can('settings.manage')
  async remove(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const { rows: [r] } = await pool.query("UPDATE console_recordings SET status = 'unused', reason = 'DELETED' WHERE id = $1 RETURNING vm, vm_name", [id]);
    if (!r) throw apiError(404, 'NOT_FOUND', 'Unknown recording');
    await unlink(recordingFile(id)).catch(() => undefined);
    await audit(req, 'console.recording_deleted', 'success', req.user.id, { recordingId: id, vm: r.vm, vmName: r.vm_name });
  }
}
