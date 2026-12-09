// The logs' upkeep (logs.mjs): recordings follow their gateway events; retention deletes what is older than the settings keep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pruneLogs, recordingEvent } from '../logs.mjs';

const fakeDb = (settings, recordings = []) => {
  const calls = [];
  return { calls, async query(sql, params = []) {
    calls.push([sql.replace(/\s+/g, ' ').trim(), params]);
    if (sql.includes("FROM settings")) return { rows: settings ? [{ value: settings }] : [] };
    if (sql.startsWith('SELECT id FROM console_recordings')) return { rows: recordings.map((id) => ({ id })) };
    return { rows: [], rowCount: 2 };
  } };
};
const id = '0b8e5c1a-7d2f-4e61-8a3b-5c6d7e8f9a0b';

test('a recording opens, then closes with its size, or is marked failed or unused', async () => {
  const db = fakeDb();
  await recordingEvent(db, { event: 'opened', recordingId: id, at: '2026-12-09T10:00:00Z' });
  await recordingEvent(db, { event: 'closed', recordingId: id, reason: 'CONSOLE_CLOSED', durationMs: '61000', recordingBytes: '4096' });
  await recordingEvent(db, { event: 'failed', recordingId: id, reason: 'CONSOLE_RECORDING_FAILED' });
  await recordingEvent(db, { event: 'denied', recordingId: id, reason: 'CONSOLE_LIMIT' });
  await recordingEvent(db, { event: 'closed' }); // no recording: nothing
  await recordingEvent(db, { event: 'closed', recordingId: '../x' });
  assert.equal(db.calls.length, 4);
  assert.match(db.calls[0][0], /status = 'recording'/);
  assert.deepEqual(db.calls[1][1].slice(0, 4), [id, 'done', null, 'CONSOLE_CLOSED']);
  assert.deepEqual(db.calls[1][1].slice(5), [61000, 4096]);
  assert.deepEqual(db.calls[2][1].slice(0, 3), [id, 'failed', 'CONSOLE_RECORDING_FAILED']);
  assert.deepEqual(db.calls[3][1].slice(0, 3), [id, 'unused', 'CONSOLE_LIMIT']);
});

test('a recording that could not be written to the end is failed, one cut at its limit done with the reason', async () => {
  const db = fakeDb();
  await recordingEvent(db, { event: 'closed', recordingId: id, recordingProblem: 'RECORDING_WRITE_FAILED' });
  await recordingEvent(db, { event: 'closed', recordingId: id, recordingProblem: 'RECORDING_LIMIT', reason: 'CONSOLE_CLOSED' });
  assert.deepEqual(db.calls[0][1].slice(1, 3), ['failed', 'RECORDING_WRITE_FAILED']);
  assert.deepEqual(db.calls[1][1].slice(1, 3), ['done', 'RECORDING_LIMIT']);
});

test('retention deletes by the settings: the audit log only with a limit, recording files with their rows', async () => {
  const removed = [];
  const db = fakeDb({ requestDays: 30, auditDays: 0, recordingDays: 7 }, [id, 'not-an-id']);
  const done = await pruneLogs(db, () => {}, async (p) => { removed.push(p.split(String.fromCharCode(92)).join('/')); });
  assert.ok(db.calls.some(([sql, p]) => sql.startsWith('DELETE FROM request_log') && p[0] === 30));
  assert.ok(!db.calls.some(([sql]) => sql.startsWith('DELETE FROM audit_events')));
  assert.deepEqual(removed, [`/recordings/${id}.lvmrec.gz`]);
  assert.ok(db.calls.some(([sql, p]) => sql.startsWith('DELETE FROM console_recordings') && p[0] === id));
  assert.equal(done.requests, 2);
});

test('days 0 keeps everything; a missing file does not stop the rest', async () => {
  const db = fakeDb({ requestDays: 0, auditDays: 365, recordingDays: 1 }, [id]);
  await pruneLogs(db, () => {}, async () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); });
  assert.ok(!db.calls.some(([sql]) => sql.startsWith('DELETE FROM request_log')));
  assert.ok(db.calls.some(([sql, p]) => sql.startsWith('DELETE FROM audit_events') && p[0] === 365));
  assert.ok(db.calls.some(([sql]) => sql.startsWith('DELETE FROM console_recordings')));
});
