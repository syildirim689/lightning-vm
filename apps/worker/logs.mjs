// The logs' upkeep: the row of each recorded console session follows its gateway events, and what is older than the
// logging settings keep (the activity log, the audit log when it has a limit, console recordings) is deleted once a
// day. Days 0: kept forever.
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const recordingsDir = process.env.RECORDINGS_DIR || '/recordings';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const loggingDefaults = { requests: 'writes', bodies: true, requestDays: 180, auditDays: 0, recordConsole: false, recordInput: false, recordingDays: 30, notifyUser: true };

// One console gateway event, for the recording it names (if any).
export async function recordingEvent(db, f) {
  const id = f.recordingId;
  if (!uuid.test(id ?? '')) return;
  const at = f.at ?? new Date().toISOString();
  if (f.event === 'opened') {
    await db.query("UPDATE console_recordings SET status = 'recording', started_at = $2 WHERE id = $1 AND status = 'issued'", [id, at]);
  } else if (f.event === 'closed') {
    const problem = f.recordingProblem || null;
    await db.query(`UPDATE console_recordings SET status = $2, reason = coalesce($3, $4), ended_at = $5, duration_ms = $6, bytes = $7,
        started_at = coalesce(started_at, $5::timestamptz - make_interval(secs => $6::bigint / 1000.0)) WHERE id = $1 AND status IN ('issued', 'recording')`,
      [id, problem === 'RECORDING_WRITE_FAILED' ? 'failed' : 'done', problem, f.reason || null, at, Number(f.durationMs) || 0, Number(f.recordingBytes) || 0]);
  } else if (f.event === 'failed' || f.event === 'denied') {
    // Nothing was shown: a recording that failed to start is kept as such, one that never began is not listed.
    const failed = f.reason === 'CONSOLE_RECORDING_FAILED';
    await db.query("UPDATE console_recordings SET status = $2, reason = $3, ended_at = $4 WHERE id = $1 AND status = 'issued'", [id, failed ? 'failed' : 'unused', f.reason || null, at]);
  }
}

export async function pruneLogs(db, log, remove = unlink) {
  const { rows: [r] } = await db.query("SELECT value FROM settings WHERE key = 'logging'");
  const s = { ...loggingDefaults, ...(r?.value ?? {}) };
  const done = {};
  const days = (n) => (Number.isInteger(Number(n)) && Number(n) > 0 ? Number(n) : 0);
  if (days(s.requestDays)) done.requests = (await db.query('DELETE FROM request_log WHERE at < now() - make_interval(days => $1)', [days(s.requestDays)])).rowCount;
  if (days(s.auditDays)) done.audit = (await db.query('DELETE FROM audit_events WHERE created_at < now() - make_interval(days => $1)', [days(s.auditDays)])).rowCount;
  // Tickets never redeemed (the console page was closed before it connected): no file, nothing to list.
  await db.query("UPDATE console_recordings SET status = 'unused', reason = coalesce(reason, 'NOT_OPENED') WHERE status = 'issued' AND issued_at < now() - interval '1 day'");
  if (days(s.recordingDays)) {
    const { rows } = await db.query('SELECT id FROM console_recordings WHERE issued_at < now() - make_interval(days => $1) LIMIT 5000', [days(s.recordingDays)]);
    for (const { id } of rows) {
      if (!uuid.test(id)) continue;
      await remove(join(recordingsDir, `${id}.lvmrec.gz`)).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
      await db.query('DELETE FROM console_recordings WHERE id = $1', [id]);
    }
    done.recordings = rows.length;
  }
  if (Object.values(done).some((n) => n > 0)) log('info', 'logs_pruned', done);
  return done;
}
