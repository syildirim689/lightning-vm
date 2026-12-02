// The step machine across attempts: what a retry does after a failed, vanished or unanswered step, and what a final
// failure puts back. PostgreSQL and the adapter are stand-ins (harness.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { attempt, connection, fail, fakeAdapter, fakeDb, ids } from './harness.mjs';
import { adapterBase, addedDisk, cloudInit, forgetRestoreHold, networkApplyInit, passwordResetInit, processOperation, reconcile, warningCodes } from '../operations.mjs';

const vmOf = (powerState, moref = 'vm-1') => ({ vm: { moref, powerState, toolsRunning: powerState === 'poweredOn', ips: ['203.0.113.20'] } });
const resizeParams = { vcpu: 4, memoryMb: 8192, diskGb: 80, powerOn: true, from: { vcpu: 2, memoryMb: 4096, diskGb: 40, priceMonthly: '10.00', packageId: 'pkg-old' } };

test('a resize whose task failed is issued again by the retry, with the server still off; it is not reported done', async () => {
  const db = fakeDb({ op: { kind: 'resize', params: resizeParams } });
  let state = 'poweredOn', resizes = 0;
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/find') return vmOf(state);
    if (path === '/v1/vm/power') { state = body.action === 'on' ? 'poweredOn' : 'poweredOff'; return { task: '' }; }
    if (path === '/v1/vm/resize') return { task: ++resizes === 1 ? 'task-1' : '' };
    if (path === '/v1/task') return { state: 'error', code: 'TASK_FAILED', error: 'host busy' };
  });
  const first = await attempt(processOperation, db);
  assert.equal(first.code, 'TASK_FAILED');
  assert.equal(db.op.status, 'pending');
  assert.equal(db.op.step, 'resize', 'the step stays at resize');
  assert.equal(db.op.provider_task_id, null, 'the failed task is forgotten');
  assert.equal(state, 'poweredOff', 'not started between attempts');
  assert.equal(db.ran(/^UPDATE servers SET vcpu/).length, 0);

  assert.equal(await attempt(processOperation, db), null);
  assert.equal(resizes, 2, 'the resize was asked for again');
  assert.equal(calls.to('/v1/task').length, 1, 'the failed task is not polled again');
  assert.deepEqual(db.ran(/^UPDATE servers SET vcpu/).map((q) => q.params), [[ids.server, 4, 8192, 80]]);
  assert.equal(state, 'poweredOn');
  assert.equal(db.op.status, 'succeeded');
});

test('a resize that finally fails starts the server again, restores every field "from" carries and withdraws the invoice the API added later', async () => {
  const later = { ...resizeParams, invoiceId: 'inv-1', from: { ...resizeParams.from, trafficGb: null, priceHourly: '0.0137' } };
  const db = fakeDb({ op: { kind: 'resize', step: 'resize', params: resizeParams }, // loaded at the job's start: no invoice id yet
    routes: [[/^SELECT step, params FROM operations/, () => [{ step: 'resize', params: later }]]] });
  const calls = fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOff') : path === '/v1/vm/resize' ? fail('DISK_HAS_SNAPSHOTS') : {}));
  const err = await attempt(processOperation, db);
  assert.equal(err.message, 'DISK_HAS_SNAPSHOTS');
  assert.equal(db.op.status, 'failed');
  assert.deepEqual(calls.to('/v1/vm/power').map((c) => c.body.action), ['on']);
  assert.deepEqual(db.ran(/^UPDATE servers SET price_monthly/)[0].params, [ids.server, '10.00', 'pkg-old', true, null, true, '0.0137']);
  assert.deepEqual(db.ran(/^UPDATE invoices SET status = 'cancelled'/)[0].params, ['inv-1']);
});

test('"from" without allowance and hourly price leaves those columns alone; a resize that was done keeps its price', async () => {
  const db = fakeDb({ op: { kind: 'resize', step: 'resize', params: { ...resizeParams, invoiceId: 'inv-1' } } });
  fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOff') : path === '/v1/vm/resize' ? fail('DISK_HAS_SNAPSHOTS') : {}));
  await attempt(processOperation, db);
  assert.deepEqual(db.ran(/^UPDATE servers SET price_monthly/)[0].params.slice(3), [false, null, false, null]);

  // Resized, then the start failed for good (step "on"): the VM has the new shape, so the new price and invoice stand.
  const done = fakeDb({ op: { kind: 'resize', step: 'on', params: { ...resizeParams, invoiceId: 'inv-1' } } });
  fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOff') : path === '/v1/vm/power' ? fail('INSUFFICIENT_RESOURCES') : {}));
  assert.equal((await attempt(processOperation, done)).message, 'INSUFFICIENT_RESOURCES');
  assert.equal(done.ran(/^UPDATE servers SET price_monthly/).length, 0);
  assert.equal(done.ran(/^UPDATE invoices/).length, 0);
});

test('a backup whose disk-copy task vanished is not marked ready: the copy is issued again', async () => {
  const backup = { id: '55555555-5555-4555-8555-555555555555', datastore_moref: 'ds-9', path: 'a/b.vmdk' };
  const db = fakeDb({ op: { kind: 'backup_create', params: { backupId: backup.id } }, server: { disk_gb: 40 }, routes: [[/^SELECT \* FROM backups/, () => [backup]]] });
  let snapshots = [], copies = 0;
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/snapshots') return { snapshots };
    if (path === '/v1/vm/snapshot') { snapshots = body.action === 'create' ? [{ id: 'snapshot-1', name: body.name }] : []; return { task: '' }; }
    if (path === '/v1/vm/disk-copy') return { task: ++copies === 1 ? 'task-copy' : '' };
    if (path === '/v1/task') return { state: 'unknown', code: 'TASK_NOT_FOUND' };
  });
  const first = await attempt(processOperation, db);
  assert.equal(first.code, 'TASK_FAILED');
  assert.ok(!first.permanent, 'retryable');
  assert.equal(db.op.provider_task_id, null);
  assert.equal(db.ran(/^UPDATE backups SET status = 'ready'/).length, 0);

  assert.equal(await attempt(processOperation, db), null);
  assert.equal(copies, 2);
  assert.equal(calls.to('/v1/vm/snapshot').filter((c) => c.body.action === 'create').length, 1, 'the snapshot is not taken twice');
  assert.equal(db.ran(/^UPDATE backups SET status = 'ready'/).length, 1);
  assert.deepEqual(snapshots, [], 'the backup snapshot is removed');
});

test('a vanished task is judged by the real object where asking again is not safe', async () => {
  // Removing a snapshot: gone from the list is done (a second removal would fail with SNAPSHOT_NOT_FOUND).
  const del = fakeDb({ op: { kind: 'snapshot_delete', step: 'snapshot', provider_task_id: 'task-7', params: { snapshot: 'snapshot-3' } } });
  let calls = fakeAdapter((path) => (path === '/v1/task' ? { state: 'unknown', code: 'TASK_NOT_FOUND' } : path === '/v1/vm/snapshots' ? { snapshots: [] } : vmOf('poweredOn')));
  assert.equal(await attempt(processOperation, del), null);
  assert.equal(calls.to('/v1/vm/snapshot').length, 0);
  // Still listed: the id is dropped and the retry removes it.
  const again = fakeDb({ op: { kind: 'snapshot_delete', step: 'snapshot', provider_task_id: 'task-7', params: { snapshot: 'snapshot-3' } } });
  calls = fakeAdapter((path) => (path === '/v1/task' ? { state: 'unknown', code: 'TASK_NOT_FOUND' } : path === '/v1/vm/snapshots' ? { snapshots: [{ id: 'snapshot-3', name: 'x' }] } : path === '/v1/vm/snapshot' ? { task: '' } : vmOf('poweredOn')));
  assert.equal((await attempt(processOperation, again)).code, 'TASK_FAILED');
  assert.equal(await attempt(processOperation, again), null);
  assert.equal(calls.to('/v1/vm/snapshot').length, 1);
  // Power on: the VM's own state decides.
  const on = fakeDb({ op: { kind: 'power_on', step: 'on', provider_task_id: 'task-8' } });
  calls = fakeAdapter((path) => (path === '/v1/task' ? { state: 'unknown', code: 'TASK_NOT_FOUND' } : vmOf('poweredOff')));
  assert.equal((await attempt(processOperation, on)).code, 'TASK_FAILED', 'still off: not a success');
  assert.equal(on.op.provider_task_id, null);
});

test('the disk a disk_add made: never the system disk or a held one; by "before" when known, else by size', () => {
  const disks = [{ key: 2000, system: true, sizeGb: 40 }, { key: 2001, sizeGb: 20 }, { key: 2002, sizeGb: 50 }, { key: 2003, sizeGb: 20 }];
  assert.equal(addedDisk(disks, [2001], { sizeGb: 20 }).key, 2003);
  assert.equal(addedDisk(disks, [2001, 2003], { sizeGb: 20 }), null);
  assert.equal(addedDisk(disks, [2001], { before: [2000, 2001, 2002] }).key, 2003);
  assert.equal(addedDisk(disks, [], { before: [2000, 2001, 2002, 2003] }), null);
  assert.equal(addedDisk([{ key: 2000, system: true, sizeGb: 20 }], [], { sizeGb: 20 }), null);
});

test('a disk_add retry adopts the disk its earlier call made instead of adding a second one', async () => {
  const params = { diskId: '66666666-6666-4666-8666-666666666666', sizeGb: 20 };
  const routes = [[/^SELECT device_key FROM server_disks/, () => [{ device_key: 2001 }]]];
  const disks = [{ key: 2000, system: true, sizeGb: 40 }, { key: 2001, sizeGb: 20 }, { key: 2002, sizeGb: 20 }];
  // The platform answered {task: ""} after creating; then the attempt failed. Step "disk", no task id.
  const db = fakeDb({ op: { kind: 'disk_add', step: 'disk', params }, routes });
  let calls = fakeAdapter((path) => (path === '/v1/vm/disks' ? { disks } : {}));
  assert.equal(await attempt(processOperation, db), null);
  assert.equal(calls.to('/v1/vm/disk-add').length, 0);
  assert.deepEqual(db.ran(/^UPDATE server_disks SET device_key/)[0].params, [params.diskId, 2002]);
  // Nothing to adopt (the earlier call never arrived): the disk is added and found as the new key.
  const none = fakeDb({ op: { kind: 'disk_add', step: 'disk', params }, routes });
  const list = disks.slice(0, 2);
  calls = fakeAdapter((path) => { if (path === '/v1/vm/disks') return { disks: [...list] }; if (path === '/v1/vm/disk-add') { list.push({ key: 2005, sizeGb: 20 }); return { task: '' }; } });
  assert.equal(await attempt(processOperation, none), null);
  assert.equal(calls.to('/v1/vm/disk-add').length, 1);
  assert.deepEqual(none.ran(/^UPDATE server_disks SET device_key/)[0].params, [params.diskId, 2005]);
});

test('removing a disk deletes its row and lowers the price in one statement', async () => {
  const db = fakeDb({ op: { kind: 'disk_remove', params: { diskId: 'd-1', key: 2001, hourlySubtract: '0.0027' } }, routes: [[/^SELECT \* FROM server_disks/, () => [{ id: 'd-1', price_monthly: '2.00' }]]] });
  fakeAdapter(() => ({ task: '' }));
  assert.equal(await attempt(processOperation, db), null);
  const both = db.ran(/DELETE FROM server_disks/);
  assert.equal(both.length, 1);
  assert.match(both[0].sql, /^WITH gone AS \(DELETE FROM server_disks WHERE id = \$2 RETURNING price_monthly\)\s+UPDATE servers s SET price_monthly = greatest\(0, s\.price_monthly - gone\.price_monthly\)/);
  assert.ok(both[0].sql.includes("price_hourly = CASE WHEN s.billing_mode = 'hourly' AND s.price_hourly IS NOT NULL AND $3::numeric IS NOT NULL THEN greatest(0, s.price_hourly - $3::numeric) ELSE s.price_hourly END"));
  assert.deepEqual(both[0].params, [ids.server, 'd-1', '0.0027']);
  assert.equal(db.ran(/^UPDATE servers SET price_monthly/).length, 0);
});

test('cancelling a create waits for the running clone before it looks for the VM to destroy', async () => {
  const db = fakeDb({ op: { kind: 'create', step: 'clone', provider_task_id: 'task-clone', cancel_requested: true }, server: { vm_moref: null } });
  let polls = 0, vm = null;
  const calls = fakeAdapter((path) => {
    if (path === '/v1/task') { if (++polls < 3) return { state: 'running' }; vm = 'vm-9'; return { state: 'success', vm }; } // the VM is defined when the copy ends
    if (path === '/v1/vm/find') return { vm: vm ? vmOf('poweredOff', vm).vm : null };
    if (path === '/v1/vm/destroy') { vm = null; return { task: '' }; }
  });
  assert.equal((await attempt(processOperation, db)).message, 'CANCELLED');
  assert.equal(polls, 3);
  assert.deepEqual(calls.to('/v1/vm/destroy').map((c) => c.body.vm), ['vm-9']);
  assert.equal(db.op.status, 'cancelled');
  assert.equal(db.ran(/^UPDATE servers SET state = 'deleted'/).length, 1);

  // Past the deadline with the clone still running: nothing is marked deleted; the cancel is left failed for staff.
  const late = fakeDb({ op: { kind: 'create', step: 'clone', provider_task_id: 'task-clone', cancel_requested: true, late: true }, server: { vm_moref: null } });
  fakeAdapter((path) => (path === '/v1/task' ? { state: 'running' } : { vm: null }));
  await attempt(processOperation, late);
  assert.equal(late.op.status, 'failed');
  assert.equal(late.ran(/^UPDATE servers SET state = 'deleted'/).length, 0);
});

test('a clean shutdown of a server that is already off succeeds; a guest that ignores it fails with SHUTDOWN_TIMEOUT', async () => {
  const off = fakeDb({ op: { kind: 'shutdown' } });
  fakeAdapter((path) => (path === '/v1/vm/power' ? fail('TOOLS_NOT_RUNNING') : vmOf('poweredOff')));
  assert.equal(await attempt(processOperation, off), null);
  assert.equal(off.op.status, 'succeeded');

  const on = fakeDb({ op: { kind: 'shutdown' } });
  fakeAdapter((path) => (path === '/v1/vm/power' ? fail('TOOLS_NOT_RUNNING') : vmOf('poweredOn')));
  assert.equal((await attempt(processOperation, on)).message, 'TOOLS_NOT_RUNNING', 'running without a guest agent is still refused');

  const deaf = fakeDb({ op: { kind: 'shutdown' } });
  fakeAdapter((path) => (path === '/v1/vm/power' ? { task: '' } : vmOf('poweredOn')));
  assert.equal((await attempt(processOperation, deaf)).message, 'SHUTDOWN_TIMEOUT');
  assert.equal(deaf.op.status, 'failed');
  assert.equal(deaf.op.error_code, 'SHUTDOWN_TIMEOUT');
});

test('a reset of a stopped server starts it', async () => {
  const db = fakeDb({ op: { kind: 'reset' } });
  let state = 'poweredOff';
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/power') { if (body.action === 'reset') return { task: 'task-r' }; state = 'poweredOn'; return { task: '' }; }
    if (path === '/v1/task') return { state: 'error', code: 'INVALID_STATE' };
    return vmOf(state);
  });
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(calls.to('/v1/vm/power').map((c) => c.body.action), ['reset', 'on']);
  assert.equal(db.op.status, 'succeeded');
});

test('a delete retried after its transaction committed still clears the PTR records and deletes the backup files', async () => {
  let released = [{ address: '203.0.113.20', ptr: null }], backups = [{ datastore_moref: 'ds-9', path: 'a/b.vmdk' }], crash = true;
  const db = fakeDb({ op: { kind: 'delete' }, routes: [
    [/^DELETE FROM ip_allocations/, () => { const r = released; released = []; return r; }],
    [/^UPDATE backups SET status = 'deleted'/, () => { const r = backups; backups = []; return r; }],
    [/^UPDATE operations SET status = 'succeeded'/, () => { if (crash) { crash = false; throw new Error('connection lost'); } db.op.status = 'succeeded'; }]] });
  const calls = fakeAdapter((path) => (path === '/v1/vm/find' ? { vm: null } : {}));
  const cleared = [];
  const rdns = async (job) => { cleared.push(job); };
  assert.ok(await attempt(processOperation, db, { rdns }), 'the first attempt dies after the commit');
  assert.deepEqual(cleared, []);
  assert.equal(await attempt(processOperation, db, { rdns }), null);
  assert.deepEqual(cleared, [{ action: 'clear', addresses: ['203.0.113.20'] }]);
  assert.deepEqual(calls.to('/v1/backup/delete').at(-1).body.name, 'a/b.vmdk');
  assert.equal(calls.to('/v1/backup/delete').length, 2, 'asked again on the retry (already gone is success)');
});

test('reconcile closes findings that no longer hold and gives a returned VM its earlier state', async () => {
  const [a, b, c] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
  const db = fakeDb({ routes: [
    [/^SELECT DISTINCT c\.\*/, () => [connection()]],
    [/^SELECT s\.id, s\.state, s\.power_state/, () => [{ id: a, state: 'ready', power_state: 'poweredOn', vm_moref: 'vm-a' }, { id: b, state: 'missing', power_state: 'unknown', vm_moref: 'vm-b' }, { id: c, state: 'error', power_state: 'poweredOff', vm_moref: 'vm-c' }]],
    [/^SELECT 'lvm-' \|\| id/, () => [a, b, c].map((id) => ({ name: `lvm-${id}` }))]] });
  fakeAdapter(() => ({ vms: [{ name: `lvm-${a}`, moref: 'vm-a', powerState: 'poweredOn' }, { name: `lvm-${b}`, moref: 'vm-b', powerState: 'poweredOff' }, { name: 'lvm-stray', moref: 'vm-s', powerState: 'poweredOff' }] }));
  await reconcile(db, () => {});
  const findings = db.ran(/^INSERT INTO reconciliation_findings/).map((q) => [q.params[1], q.params[2] ?? q.params[3], q.params[4]]);
  assert.deepEqual(findings, [['power_drift', b, { recorded: 'unknown', actual: 'poweredOff' }], ['vm_missing', c, { was: 'error' }], ['orphan_vm', 'vm-s', { name: 'lvm-stray' }]]);
  assert.match(db.ran(/^INSERT INTO reconciliation_findings/)[0].sql, /detail = reconciliation_findings\.detail \|\| EXCLUDED\.detail/, 'a later run keeps the recorded earlier state');
  // b is back: its state comes from the finding (or its error code), never a flat "ready".
  const back = db.ran(/^UPDATE servers s SET state = COALESCE/);
  assert.deepEqual(back.map((q) => q.params), [[b]]);
  assert.match(back[0].sql, /detail->>'was' IN \('ready', 'error'\)[\s\S]*CASE WHEN s\.error_code IS NULL THEN 'ready' ELSE 'error' END/);
  assert.equal(db.ran(/SET state = 'ready'/).length, 0);
  // Open findings other than: c missing, b drifted, the stray VM. (a's old drift, b's missing, strays gone: closed.)
  const closed = db.ran(/^UPDATE reconciliation_findings SET resolved_at = now\(\) WHERE connection_id = \$1/);
  assert.deepEqual(closed.map((q) => q.params), [[ids.conn, [c], [b], ['vm-s'], []]]);
  assert.equal(db.ran(/^UPDATE servers SET vm_moref/).length, 0, 'the ids match: nothing is re-bound');
});

test('reconcile re-binds a server whose VM is listed under another id, before it counts as ready again', async () => {
  const [a, b] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
  // a went missing as VM 102 and is back under its name as 103; 102 is b's VM by now (Proxmox gave the number out again).
  const db = fakeDb({ routes: [
    [/^SELECT DISTINCT c\.\*/, () => [connection({ kind: 'proxmox' })]],
    [/^SELECT s\.id, s\.state, s\.power_state/, () => [{ id: a, state: 'missing', power_state: 'unknown', vm_moref: '102' }, { id: b, state: 'ready', power_state: 'poweredOn', vm_moref: '102' }]],
    [/^SELECT 'lvm-' \|\| id/, () => [a, b].map((id) => ({ name: `lvm-${id}` }))]] });
  fakeAdapter(() => ({ vms: [{ name: `lvm-${a}`, moref: '103', powerState: 'poweredOff' }, { name: `lvm-${b}`, moref: '102', powerState: 'poweredOn' }] }));
  await reconcile(db, () => {});
  assert.deepEqual(db.ran(/^UPDATE servers SET vm_moref/).map((q) => q.params), [[a, '103', '102']]);
  const finding = db.ran(/^INSERT INTO reconciliation_findings/).find((q) => q.params[1] === 'vm_id_changed');
  assert.deepEqual(finding.params.slice(1), ['vm_id_changed', a, '103', { recorded: '102', actual: '103' }]);
  const order = db.log.map((q) => q.sql);
  assert.ok(order.findIndex((s) => /^UPDATE servers SET vm_moref/.test(s)) < order.findIndex((s) => /^UPDATE servers s SET state = COALESCE/.test(s)), 'the id first, then the state');
  assert.deepEqual(db.ran(/^UPDATE reconciliation_findings SET resolved_at/)[0].params[4], [a], 'the finding stays open for this run');
});

test('after a restore the worker starts nothing and reconcile only reports, until the hold is released', async () => {
  let held = true;
  const hold = [/^SELECT 1 FROM maintenance_state/, () => (held ? [{}] : [])];
  forgetRestoreHold();
  try {
    const db = fakeDb({ op: { kind: 'delete', step: 'queued' }, routes: [hold] });
    const calls = fakeAdapter(() => ({ vm: null }));
    const logged = [];
    await processOperation(db, { id: db.op.id, attemptsMade: 0, opts: { attempts: 6 } }, (level, event) => logged.push(event));
    assert.deepEqual([db.op.status, db.op.attempts, calls.length], ['pending', 0, 0], 'the operation is as the backup held it');
    assert.deepEqual(logged, ['operation_held']);

    const [a, b] = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'];
    const rec = fakeDb({ routes: [hold,
      [/^SELECT DISTINCT c\.\*/, () => [connection()]],
      [/^SELECT s\.id, s\.state, s\.power_state/, () => [{ id: a, state: 'ready', power_state: 'poweredOn', vm_moref: 'vm-1' }, { id: b, state: 'ready', power_state: 'poweredOn', vm_moref: 'vm-2' }]],
      [/^SELECT 'lvm-' \|\| id/, () => [a, b].map((id) => ({ name: `lvm-${id}` }))]] });
    fakeAdapter(() => ({ vms: [{ name: `lvm-${a}`, moref: 'vm-9', powerState: 'poweredOff' }] }));
    await reconcile(rec, () => {});
    assert.deepEqual(rec.ran(/^INSERT INTO reconciliation_findings/).map((q) => q.params[1]), ['vm_id_changed', 'power_drift', 'vm_missing']);
    assert.equal(rec.ran(/^UPDATE servers/).length, 0, 'no server row is changed while the hold is on');

    // Released: the same operation runs.
    held = false;
    forgetRestoreHold();
    assert.equal(await attempt(processOperation, db), null);
    assert.equal(db.op.status, 'succeeded');
  } finally { forgetRestoreHold(); }
});

test('a deadline that passes while an issued task runs undoes nothing: the task is waited for, and its outcome decides', async () => {
  // The deadline is over (late) when the resize task is issued and while it runs.
  const db = fakeDb({ op: { kind: 'resize', step: 'resize', late: false, params: { ...resizeParams, invoiceId: 'inv-1' } } });
  let state = 'poweredOff', polls = 0;
  fakeAdapter((path, body) => {
    if (path === '/v1/vm/find') return vmOf(state);
    if (path === '/v1/vm/power') { state = body.action === 'on' ? 'poweredOn' : 'poweredOff'; return { task: '' }; }
    if (path === '/v1/vm/resize') { db.op.late = true; return { task: 'task-r' }; }
    if (path === '/v1/task') return ++polls < 4 ? { state: 'running' } : { state: 'success' };
  });
  assert.equal(await attempt(processOperation, db), null);
  assert.equal(polls, 4, 'waited past the deadline');
  assert.equal(db.op.status, 'succeeded');
  assert.deepEqual(db.ran(/^UPDATE servers SET vcpu/).map((q) => q.params), [[ids.server, 4, 8192, 80]]);
  assert.equal(db.ran(/^UPDATE servers SET price_monthly/).length + db.ran(/^UPDATE invoices/).length, 0);
  assert.equal(state, 'poweredOn');

  // The deadline still stops what is not issued yet: a resize picked up late is not started, and its price goes back.
  const early = fakeDb({ op: { kind: 'resize', step: 'resize', late: true, params: resizeParams } });
  const none = fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOff') : {}));
  assert.equal((await attempt(processOperation, early)).message, 'TIMEOUT');
  assert.equal(none.to('/v1/vm/resize').length, 0);
  assert.equal(early.ran(/^UPDATE servers SET price_monthly/).length, 1);
});

test('a task whose outcome cannot be learned ends the operation as OUTCOME_UNKNOWN: price, invoice and rows stay, staff are told', async () => {
  const told = [];
  const notify = async (event, to, data) => { told.push([event, data.code]); };
  // Still running at the hard limit past the deadline.
  const db = fakeDb({ op: { kind: 'resize', step: 'resize', provider_task_id: 'task-r', late: true, abandoned: true, params: { ...resizeParams, invoiceId: 'inv-1' } } });
  let calls = fakeAdapter((path) => (path === '/v1/task' ? { state: 'running' } : vmOf('poweredOff')));
  assert.equal((await attempt(processOperation, db, { notify })).message, 'OUTCOME_UNKNOWN');
  assert.deepEqual([db.op.status, db.op.error_code, db.op.provider_task_id], ['failed', 'OUTCOME_UNKNOWN', 'task-r'], 'the task id is kept for a retry to read');
  assert.equal(db.ran(/^UPDATE servers SET price_monthly/).length + db.ran(/^UPDATE invoices/).length, 0, 'the billing state is as the operation wrote it');
  assert.equal(calls.to('/v1/vm/power').length, 0, 'not started under a task that may still run');
  assert.deepEqual(told, [['server.failed', 'OUTCOME_UNKNOWN'], ['admin.operation_failed', 'OUTCOME_UNKNOWN']]);

  // The adapter cannot be asked about the task any more, on the last attempt: the same, for an extra disk.
  const params = { diskId: '66666666-6666-4666-8666-666666666666', sizeGb: 20 };
  const disk = fakeDb({ op: { kind: 'disk_add', step: 'disk', provider_task_id: 'task-d', params } });
  calls = fakeAdapter((path) => { if (path === '/v1/task') throw new Error('connection refused'); return { disks: [{ key: 2000, system: true, sizeGb: 40 }] }; });
  const first = await attempt(processOperation, disk);
  assert.deepEqual([first.code, disk.op.status], ['VMWARE_SERVICE_UNAVAILABLE', 'pending'], 'retried while attempts are left');
  assert.equal((await attempt(processOperation, disk, { last: true })).message, 'OUTCOME_UNKNOWN');
  assert.deepEqual([disk.op.status, disk.op.error_code, disk.op.provider_task_id], ['failed', 'OUTCOME_UNKNOWN', 'task-d']);
  assert.equal(disk.ran(/^UPDATE server_disks SET status = 'failed'/).length, 0, 'the row is not marked failed (its owner could delete it and its price while the disk exists)');

  // A task that answered with an error is a known outcome: the undo runs as before.
  const failed = fakeDb({ op: { kind: 'disk_add', step: 'disk', provider_task_id: 'task-d', late: true, params } });
  fakeAdapter((path) => (path === '/v1/task' ? { state: 'error', code: 'INSUFFICIENT_RESOURCES', error: 'no room' } : { disks: [] }));
  assert.equal((await attempt(processOperation, failed)).message, 'INSUFFICIENT_RESOURCES');
  assert.equal(failed.ran(/^UPDATE server_disks SET status = 'failed'/).length, 1);
});

test('every request about a server names the VM it expects; a copy names its source, an order from an image none', async () => {
  const name = `lvm-${ids.server}`;
  const db = fakeDb({ op: { kind: 'snapshot_create', params: { name: 'before upgrade' } } });
  let calls = fakeAdapter((path) => (path === '/v1/vm/snapshot' ? { task: '' } : { snapshots: [] }));
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(calls.to('/v1/vm/snapshot').map((c) => [c.body.vm, c.body.expectName]), [['vm-1', name]]);
  const off = fakeDb({ op: { kind: 'power_off' } });
  calls = fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOff') : { task: '' }));
  assert.equal(await attempt(processOperation, off), null);
  assert.deepEqual(calls.to('/v1/vm/power').map((c) => [c.body.vm, c.body.expectName]), [['vm-1', name]]);
  // The adapter's refusal is final: the number belongs to another VM, a retry would not change that.
  const other = fakeDb({ op: { kind: 'power_off' } });
  fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOn') : fail('VM_MISMATCH')));
  assert.equal((await attempt(processOperation, other)).message, 'VM_MISMATCH');
  assert.equal(other.op.status, 'failed');

  const source = '77777777-7777-4777-8777-777777777777';
  const server = { vm_moref: null, pool_id: 'pool-1', datastore_morefs: ['ds-1'], compute_moref: 'c-1', template_moref: '100', clone_from_moref: '107', clone_from_server_id: source };
  const inventory = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]], [/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id/, () => [{}]]];
  const answers = (path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : vmOf('poweredOn', 'vm-9'));
  const copy = fakeDb({ op: { kind: 'create' }, server, routes: inventory });
  calls = fakeAdapter(answers);
  assert.equal(await attempt(processOperation, copy), null);
  assert.deepEqual(calls.to('/v1/vm/clone').map((c) => [c.body.template, c.body.expectName]), [['107', `lvm-${source}`]]);
  const plain = fakeDb({ op: { kind: 'create' }, server: { ...server, clone_from_moref: null, clone_from_server_id: null }, routes: inventory });
  calls = fakeAdapter(answers);
  assert.equal(await attempt(processOperation, plain), null);
  assert.deepEqual(calls.to('/v1/vm/clone').map((c) => [c.body.template, 'expectName' in c.body]), [['100', false]]);
});

test('the customer\'s SSH keys are root\'s: disable_root is off and the keys stay top-level for the adapters that read them', () => {
  const u = JSON.parse(cloudInit({ id: ids.server, name: 'web1', address: '203.0.113.20', prefix: 24, gateway: '203.0.113.1', dns: ['1.1.1.1'], ssh_public_keys: ['ssh-ed25519 AAAA me'], image_family: 'linux' }).userdata.replace('#cloud-config\n', ''));
  assert.equal(u.disable_root, false);
  assert.deepEqual(u.ssh_authorized_keys, ['ssh-ed25519 AAAA me']);
  assert.equal(u.ssh_pwauth, false);
});

test('root signs in by itself on the VM console unless turned off; never on Windows', () => {
  const base = { id: ids.server, name: 'web1', address: '203.0.113.20', prefix: 24, gateway: '203.0.113.1', dns: ['1.1.1.1'], ssh_public_keys: [], image_family: 'linux', root_password_hash: '$6$salt$hash' };
  const u = (s) => JSON.parse(cloudInit(s).userdata.replace('#cloud-config\n', ''));
  const on = u(base);
  const tty = on.write_files.find((f) => f.path === '/etc/systemd/system/getty@tty1.service.d/lightning-autologin.conf');
  assert.match(tty.content, /^\[Service\]\nExecStart=\nExecStart=-\/sbin\/agetty --autologin root --noclear %I \$TERM\n$/);
  assert.ok(on.write_files.some((f) => f.path.startsWith('/etc/systemd/system/serial-getty@ttyS0.service.d/')));
  assert.match(on.runcmd[0][2], /systemctl restart getty@tty1\.service/);
  assert.deepEqual(on.chpasswd, { expire: false, list: 'root:$6$salt$hash' }, 'the password still works over the console and RDP');
  assert.equal(on.ssh_pwauth, false, 'SSH stays key-only');
  const off = u({ ...base, console_autologin: false });
  assert.ok(!(off.write_files ?? []).some((f) => f.path.includes('autologin')));
  assert.ok(!(u({ ...base, image_family: 'windows' }).write_files ?? []).some((f) => f.path.includes('autologin')));
});

test('an emergency password reaches cloud-init as a new instance with only the password', () => {
  const s = { id: ids.server, name: 'web1', address: '203.0.113.20', prefix: 24, gateway: '203.0.113.1', dns: ['1.1.1.1'], ssh_public_keys: ['ssh-ed25519 AAAA me'], image_family: 'linux' };
  const { metadata, userdata } = passwordResetInit(s, '$6$salt$new', '0a1b2c3d-0000-4000-8000-000000000000');
  const meta = JSON.parse(metadata);
  assert.equal(meta['instance-id'], `${ids.server}-pw-0a1b2c3d`);
  assert.deepEqual(meta.network, JSON.parse(cloudInit(s).metadata).network, 'the same network');
  const u = JSON.parse(userdata.replace('#cloud-config\n', ''));
  assert.deepEqual(u.chpasswd, { expire: false, list: 'root:$6$salt$new' });
  assert.equal(u.ssh_deletekeys, false, 'host keys stay');
  assert.equal(u.preserve_hostname, true);
  assert.equal(u.ssh_pwauth, false);
  assert.ok(!u.runcmd && !u.write_files, 'nothing runs again');
});

test('an extra address added later reaches cloud-init as a new instance with only the network', () => {
  const s = { id: ids.server, name: 'web1', address: '203.0.113.20', extra: ['203.0.113.21'], prefix: 24, gateway: '203.0.113.1', dns: ['1.1.1.1'], ssh_public_keys: [], image_family: 'linux', root_password_hash: '$6$x$y' };
  const { metadata, userdata } = networkApplyInit(s, '0a1b2c3d-0000-4000-8000-000000000000');
  const meta = JSON.parse(metadata);
  assert.equal(meta['instance-id'], `${ids.server}-net-0a1b2c3d`);
  assert.deepEqual(meta.network.ethernets.nic0.addresses, ['203.0.113.20/24', '203.0.113.21/24']);
  const u = JSON.parse(userdata.replace('#cloud-config\n', ''));
  assert.ok(!u.chpasswd, 'the password is left as it is');
  assert.equal(u.ssh_deletekeys, false);
  assert.equal(u.preserve_hostname, true);
  assert.ok(!u.runcmd && !u.write_files);
});

test('each platform has its adapter; an unknown or absent kind is VMware\'s', () => {
  assert.equal(adapterBase('proxmox'), 'http://proxmox:8080');
  assert.equal(adapterBase('incus'), 'http://incus:8080');
  assert.equal(adapterBase(undefined), 'http://vmware:8080');
});

test('what a clone did not do is kept on the operation and logged; a repeated attempt does not list it twice', async () => {
  assert.deepEqual(warningCodes({ warnings: ['EXTRA_ADDRESSES_NOT_CONFIGURED', 'EXTRA_ADDRESSES_NOT_CONFIGURED', 'not a code', 7] }), ['EXTRA_ADDRESSES_NOT_CONFIGURED']);
  assert.deepEqual([warningCodes({}), warningCodes({ warnings: 'X' })], [[], []]);
  const db = fakeDb({ op: { kind: 'create' }, server: { vm_moref: null, datastore_morefs: ['ds-1'], compute_moref: 'c-1' },
    routes: [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]]] });
  fakeAdapter((path) => (path === '/v1/vm/clone' ? { task: 'UPID:x|105', existed: false, warnings: ['EXTRA_ADDRESSES_NOT_CONFIGURED'] } : path === '/v1/task' ? fail('TASK_FAILED', 'stopped here') : { vm: null }));
  const logged = [];
  for (let i = 0; i < 2; i++) await processOperation(db, { id: db.op.id, attemptsMade: 0, opts: { attempts: 6 } }, (level, event, fields) => logged.push([level, event, fields.warnings])).catch(() => {});
  assert.deepEqual(db.op.params.warnings, ['EXTRA_ADDRESSES_NOT_CONFIGURED']);
  assert.deepEqual(logged.filter((l) => l[1] === 'operation_warnings')[0], ['warn', 'operation_warnings', ['EXTRA_ADDRESSES_NOT_CONFIGURED']]);
});

test('a copy is built only from its source server as it is now: gone, handed over or on another VM, nothing is cloned', async () => {
  const source = '77777777-7777-4777-8777-777777777777';
  const server = { vm_moref: null, pool_id: 'pool-1', datastore_morefs: ['ds-1'], compute_moref: 'c-1', template_moref: 'tpl-1', clone_from_moref: '107', clone_from_server_id: source };
  const inventory = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]]];
  const answers = (path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : vmOf('poweredOn', 'vm-9'));
  // The source row no longer matches (another owner, deleted, reinstalled onto another VM): the stand-in answers no row.
  const gone = fakeDb({ op: { kind: 'create' }, server, routes: inventory });
  let calls = fakeAdapter(answers);
  assert.equal((await attempt(processOperation, gone)).message, 'CLONE_SOURCE_GONE');
  assert.equal(gone.op.status, 'failed', 'permanent: not retried');
  assert.equal(calls.to('/v1/vm/clone').length, 0);
  assert.deepEqual(gone.ran(/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id = \$2 AND pool_id = \$3 AND vm_moref = \$4 AND state = 'ready'/)[0].params, [source, ids.owner, 'pool-1', '107']);
  // An order from before the source was recorded (no source id) is not built from a bare VM id either.
  const unbound = fakeDb({ op: { kind: 'create' }, server: { ...server, clone_from_server_id: null }, routes: [...inventory, [/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id/, (p) => (p[0] ? [{}] : [])]] });
  calls = fakeAdapter(answers);
  assert.equal((await attempt(processOperation, unbound)).message, 'CLONE_SOURCE_GONE');
  assert.equal(calls.to('/v1/vm/clone').length, 0);
  // Still the copy owner's ready server on that VM: cloned from it.
  const ok = fakeDb({ op: { kind: 'create' }, server, routes: [...inventory, [/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id/, () => [{}]]] });
  calls = fakeAdapter(answers);
  assert.equal(await attempt(processOperation, ok), null);
  assert.deepEqual(calls.to('/v1/vm/clone').map((c) => c.body.template), ['107']);
  // An ordinary order asks nothing about a source.
  const plain = fakeDb({ op: { kind: 'create' }, server: { ...server, clone_from_moref: null, clone_from_server_id: null }, routes: inventory });
  calls = fakeAdapter(answers);
  assert.equal(await attempt(processOperation, plain), null);
  assert.deepEqual(calls.to('/v1/vm/clone').map((c) => c.body.template), ['tpl-1']);
  assert.equal(plain.ran(/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id/).length, 0);
});

test('a cancel asked for while a resize task runs waits for its real outcome: the resize that landed keeps its price', async () => {
  const db = fakeDb({ op: { kind: 'resize', params: { ...resizeParams, invoiceId: 'inv-1' } } });
  let state = 'poweredOff', polls = 0;
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/find') return vmOf(state);
    if (path === '/v1/vm/power') { state = body.action === 'on' ? 'poweredOn' : 'poweredOff'; return { task: '' }; }
    if (path === '/v1/vm/resize') { db.op.cancel_requested = true; return { task: 'task-r' }; } // the cancel lands once the task is issued
    if (path === '/v1/task') return ++polls < 3 ? { state: 'running' } : { state: 'success' };
  });
  assert.equal(await attempt(processOperation, db), null);
  assert.equal(polls, 3, 'the task was waited for, not abandoned');
  assert.equal(db.op.status, 'succeeded');
  assert.deepEqual(db.ran(/^UPDATE servers SET vcpu/).map((q) => q.params), [[ids.server, 4, 8192, 80]]);
  assert.equal(db.ran(/^UPDATE servers SET price_monthly/).length, 0, 'the price is not put back');
  assert.equal(db.ran(/^UPDATE invoices/).length, 0);
  assert.equal(calls.to('/v1/vm/resize').length, 1);

  // A worker restart finds the stored task and the cancel request: it still waits (the first check does not end it).
  const resumed = fakeDb({ op: { kind: 'resize', step: 'resize', provider_task_id: 'task-r', cancel_requested: true, params: resizeParams } });
  fakeAdapter((path) => (path === '/v1/task' ? { state: 'success' } : path === '/v1/vm/find' ? vmOf('poweredOn') : { task: '' }));
  assert.equal(await attempt(processOperation, resumed), null);
  assert.equal(resumed.ran(/^UPDATE servers SET vcpu/).length, 1);
  assert.equal(resumed.ran(/^UPDATE servers SET price_monthly/).length, 0);

  // The task it waited for failed: that is the real outcome, and only then is the price put back.
  const failed = fakeDb({ op: { kind: 'resize', step: 'resize', provider_task_id: 'task-r', cancel_requested: true, params: resizeParams } });
  fakeAdapter((path) => (path === '/v1/task' ? { state: 'error', code: 'INSUFFICIENT_RESOURCES', error: 'no room' } : path === '/v1/vm/find' ? vmOf('poweredOff') : {}));
  assert.equal((await attempt(processOperation, failed)).message, 'INSUFFICIENT_RESOURCES');
  assert.equal(failed.ran(/^UPDATE servers SET price_monthly/).length, 1);
});

test('a cancel asked for before the resize task is issued stops it there: nothing is changed and the old price returns', async () => {
  const db = fakeDb({ op: { kind: 'resize', params: resizeParams } });
  let state = 'poweredOn';
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/find') return vmOf(state);
    if (path === '/v1/vm/power') { state = body.action === 'on' ? 'poweredOn' : 'poweredOff'; if (body.action !== 'on') db.op.cancel_requested = true; return { task: '' }; } // cancelled while it is being stopped
  });
  assert.equal((await attempt(processOperation, db)).message, 'CANCELLED');
  assert.equal(calls.to('/v1/vm/resize').length, 0);
  assert.equal(db.op.status, 'failed');
  assert.equal(db.ran(/^UPDATE servers SET vcpu/).length, 0);
  assert.deepEqual(db.ran(/^UPDATE servers SET price_monthly/)[0].params.slice(0, 3), [ids.server, '10.00', 'pkg-old']);
  assert.equal(state, 'poweredOn', 'started again as it was');
});

test('a disk_add cancelled while its task runs ends with the disk it made, not with a failed row for a disk that exists', async () => {
  const params = { diskId: '66666666-6666-4666-8666-666666666666', sizeGb: 20 };
  const db = fakeDb({ op: { kind: 'disk_add', params } });
  const list = [{ key: 2000, system: true, sizeGb: 40 }];
  const calls = fakeAdapter((path) => {
    if (path === '/v1/vm/disks') return { disks: [...list] };
    if (path === '/v1/vm/disk-add') { db.op.cancel_requested = true; return { task: 'task-d' }; }
    if (path === '/v1/task') { list.push({ key: 2001, sizeGb: 20 }); return { state: 'success' }; }
  });
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(db.ran(/^UPDATE server_disks SET device_key/)[0].params, [params.diskId, 2001]);
  assert.equal(db.ran(/^UPDATE server_disks SET status = 'failed'/).length, 0);
  assert.equal(calls.to('/v1/task').length, 1);
  // Cancelled before the worker picked it up: nothing is issued and the row is marked failed (its removal credits the price once, api disks.ts).
  const early = fakeDb({ op: { kind: 'disk_add', step: 'queued', cancel_requested: true, params } });
  const none = fakeAdapter(() => ({}));
  assert.equal((await attempt(processOperation, early)).message, 'CANCELLED');
  assert.equal(none.length, 0);
  assert.equal(early.ran(/^UPDATE server_disks SET status = 'failed'/).length, 1);
});

test('only a dedicated server\'s clone and resize carry reserve and cpuReservationMhz; the CPU is vCPUs times the slowest host', async () => {
  const hosts = [/FROM vmware_hosts/, (p) => { assert.deepEqual(p, ['33333333-3333-4333-8333-333333333333', 'c-1']); return [{ mhz: 2400 }]; }];
  const server = { vm_moref: null, vcpu: 3, memory_mb: 4096, disk_gb: 40, pool_id: 'pool-1', datastore_morefs: ['ds-1'], compute_moref: 'c-1', template_moref: '100' };
  const inventory = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]], hosts];
  const answers = (path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : path === '/v1/vm/resize' ? { task: '' } : path === '/v1/vm/details' ? { cpu: { reservationMhz: 1e9 }, memory: { reservationMb: 1e9 } } : vmOf('poweredOn', 'vm-9'));
  for (const dedicated of [false, true]) {
    const create = fakeDb({ op: { kind: 'create' }, server: { ...server, dedicated }, routes: inventory });
    let calls = fakeAdapter(answers);
    assert.equal(await attempt(processOperation, create), null);
    const [clone] = calls.to('/v1/vm/clone');
    assert.deepEqual([clone.body.reserve, clone.body.cpuReservationMhz], dedicated ? [true, 7200] : [undefined, undefined]);
    assert.equal('reserve' in clone.body || 'cpuReservationMhz' in clone.body, dedicated);
    assert.equal(create.ran(/FROM vmware_hosts/).length, dedicated ? 2 : 0, 'a shared server does not even look at the hosts');
    assert.equal(calls.to('/v1/vm/details').length, dedicated ? 1 : 0, 'a shared server is not read back');

    // The new size, not the old one: lowering a dedicated server lowers its reservation with it.
    for (const vcpu of [8, 1]) {
      const db = fakeDb({ op: { kind: 'resize', params: { ...resizeParams, vcpu } }, server: { ...server, vm_moref: 'vm-1', dedicated }, routes: [hosts] });
      calls = fakeAdapter(answers);
      assert.equal(await attempt(processOperation, db), null);
      const [resize] = calls.to('/v1/vm/resize');
      assert.equal('reserve' in resize.body || 'cpuReservationMhz' in resize.body, dedicated);
      assert.equal(calls.to('/v1/vm/details').length, dedicated ? 1 : 0);
      if (dedicated) assert.deepEqual([resize.body.reserve, resize.body.cpuReservationMhz, resize.body.vcpu], [true, vcpu * 2400, vcpu]);
      else assert.deepEqual(Object.keys(resize.body).sort(), ['diskGb', 'expectName', 'host', 'memoryMb', 'password', 'port', 'tls', 'username', 'vcpu', 'vm']);
    }
  }
});

test('a dedicated server on VMware without a known host CPU speed is not made without its reservation', async () => {
  const server = { vm_moref: null, pool_id: 'pool-1', datastore_morefs: ['ds-1'], compute_moref: 'c-1', template_moref: '100', dedicated: true };
  const inventory = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]], [/FROM vmware_hosts/, () => [{ mhz: null }]]];
  const create = fakeDb({ op: { kind: 'create' }, server, routes: inventory });
  const calls = fakeAdapter((path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : vmOf('poweredOn', 'vm-9')));
  const e = await attempt(processOperation, create);
  assert.equal(e.message, 'INVENTORY_STALE');
  assert.equal(create.op.status, 'failed');
  assert.equal(calls.to('/v1/vm/clone').length, 0);
  const resize = fakeDb({ op: { kind: 'resize', params: resizeParams }, server: { dedicated: true, compute_moref: 'c-1' }, routes: inventory });
  const again = fakeAdapter(() => ({ task: '' }));
  assert.equal((await attempt(processOperation, resize)).message, 'INVENTORY_STALE');
  assert.deepEqual(again.filter((c) => c.path !== '/v1/vm/power' || c.body.action !== 'on').map((c) => c.path), [], 'raised before the server is stopped or changed (the failure only puts it back on, as it was)');
  // Hyper-V needs no MHz (it reserves 100 percent): the flag goes alone.
  const hv = connection({ kind: 'hyperv' });
  const ok = fakeDb({ op: { kind: 'create' }, conn: hv, server, routes: inventory });
  const hvCalls = fakeAdapter((path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : vmOf('poweredOn', 'vm-9')));
  assert.equal(await attempt(processOperation, ok), null);
  const [clone] = hvCalls.to('/v1/vm/clone');
  assert.deepEqual([clone.body.reserve, 'cpuReservationMhz' in clone.body], [true, false]);
});

// A VMware adapter that keeps what it is told; "lose" makes the first (or every) resize fail to take the reservation.
function reserving({ held = false, lose = 0 } = {}) {
  const st = { cpu: held ? 9600 : 0, mem: held ? 4096 : 0, power: 'poweredOff', resizes: 0, order: [] };
  const answer = (path, body) => {
    st.order.push(path === '/v1/vm/power' ? "power:" + body.action : path);
    if (path === '/v1/vm/clone') return { vm: 'vm-9' };
    if (path === '/v1/vm/details') return { cpu: { reservationMhz: st.cpu }, memory: { reservationMb: st.mem } };
    if (path === '/v1/vm/resize') { if (++st.resizes > lose) { st.cpu = body.cpuReservationMhz; st.mem = body.memoryMb; } return { task: '' }; }
    if (path === '/v1/vm/power') { st.power = body.action === 'on' ? 'poweredOn' : 'poweredOff'; return { task: '' }; }
    return vmOf(st.power, 'vm-9');
  };
  return { st, answer };
}
const dedicatedServer = { vm_moref: null, vcpu: 4, memory_mb: 4096, disk_gb: 40, dedicated: true, pool_id: 'pool-1', datastore_morefs: ['ds-1'], compute_moref: 'c-1', template_moref: '100' };
const hostRoutes = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]], [/FROM vmware_hosts/, () => [{ mhz: 2400 }]]];

test('a dedicated server on vCenter is read back after the clone: present at once, repaired once, or never powered on', async () => {
  // Present: one read, no repair.
  const ok = reserving({ held: true });
  let db = fakeDb({ op: { kind: 'create' }, server: dedicatedServer, routes: hostRoutes });
  let calls = fakeAdapter(ok.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual([calls.to('/v1/vm/details').length, calls.to('/v1/vm/resize').length], [1, 0]);
  assert.ok(ok.st.order.indexOf('/v1/vm/details') < ok.st.order.indexOf('power:on'), 'read before power-on');
  assert.equal(db.op.status, 'succeeded');

  // Missing, then repaired by one resize of the same size with the reservation.
  const fixed = reserving();
  db = fakeDb({ op: { kind: 'create' }, server: dedicatedServer, routes: hostRoutes });
  calls = fakeAdapter(fixed.answer);
  assert.equal(await attempt(processOperation, db), null);
  const [repair] = calls.to('/v1/vm/resize');
  assert.deepEqual([calls.to('/v1/vm/resize').length, repair.body.vcpu, repair.body.memoryMb, repair.body.diskGb, repair.body.reserve, repair.body.cpuReservationMhz], [1, 4, 4096, 40, true, 9600]);
  assert.equal(calls.to('/v1/vm/details').length, 2, 'read again after the repair');
  assert.equal(db.op.step, 'done');

  // Missing for good: final, and the server was never started.
  const lost = reserving({ lose: 9 });
  db = fakeDb({ op: { kind: 'create' }, server: dedicatedServer, routes: hostRoutes });
  calls = fakeAdapter(lost.answer);
  assert.equal((await attempt(processOperation, db, { last: true })).message, 'RESERVATION_NOT_APPLIED');
  assert.equal(db.op.status, 'failed');
  assert.equal(calls.to('/v1/vm/resize').length, 1, 'repaired once only');
  assert.equal(calls.to('/v1/vm/power').length, 0);
  assert.notEqual(db.op.step, 'on');
});

test('the reservation check runs again on a retry that finds the VM already cloned, and leaves the stored task alone when nothing is missing', async () => {
  const fx = reserving({ held: true });
  // The VM exists (vm_moref set) and the step is still "clone"; a task id stored by the clone is waited for, then dropped.
  const db = fakeDb({ op: { kind: 'create', step: 'clone', provider_task_id: 'task-clone' }, server: { ...dedicatedServer, vm_moref: 'vm-9' }, routes: hostRoutes });
  const calls = fakeAdapter((path, body) => (path === '/v1/task' ? { state: 'success' } : fx.answer(path, body)));
  assert.equal(await attempt(processOperation, db), null);
  assert.equal(calls.to('/v1/vm/clone').length, 0);
  assert.deepEqual([calls.to('/v1/task').length, calls.to('/v1/vm/details').length, calls.to('/v1/vm/resize').length], [1, 1, 0]);
  // A reinstall retried at that step must not remove the new VM again: the repair keeps the step "clone".
  const lost = reserving();
  const re = fakeDb({ op: { kind: 'reinstall', step: 'clone', params: { imageId: 'img' } }, server: { ...dedicatedServer, vm_moref: 'vm-9' }, routes: hostRoutes });
  const steps = [];
  const orig = re.query;
  re.query = (sql, params) => { if (/^UPDATE operations SET step/.test(sql.trim())) steps.push(params[1]); return orig(sql, params); };
  const seen = fakeAdapter(lost.answer);
  assert.equal(await attempt(processOperation, re), null);
  assert.equal(seen.to('/v1/vm/destroy').length, 0);
  assert.equal(seen.to('/v1/vm/resize').length, 1);
  assert.ok(steps.slice(0, steps.indexOf('firewall') < 0 ? steps.indexOf('power_on') : steps.indexOf('firewall')).every((x) => x === 'clone'), 'no other step before the check is done: ' + steps);
});

test('a shared server makes no reservation call at all, and neither does a dedicated one on another platform', async () => {
  const fx = reserving();
  const db = fakeDb({ op: { kind: 'create' }, server: { ...dedicatedServer, dedicated: false }, routes: hostRoutes });
  const calls = fakeAdapter(fx.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.equal(calls.to('/v1/vm/details').length + calls.to('/v1/vm/resize').length, 0);
  // Proxmox: reserve is sent, but nothing is read back (only vCenter is checked).
  const px = fakeDb({ op: { kind: 'create' }, conn: connection({ kind: 'proxmox' }), server: dedicatedServer, routes: hostRoutes });
  const pc = fakeAdapter((path, body) => (path === '/v1/vm/guest-setup' ? {} : fx.answer(path, body)));
  assert.equal(await attempt(processOperation, px), null);
  assert.equal(pc.to('/v1/vm/details').length, 0);
  assert.equal(pc.to('/v1/vm/clone')[0].body.reserve, true);
  // A standalone ESXi: nothing is sent and nothing is read.
  const esxi = fakeDb({ op: { kind: 'resize', params: resizeParams }, conn: connection({ kind: 'esxi' }), server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: hostRoutes });
  const ec = fakeAdapter(fx.answer);
  assert.equal(await attempt(processOperation, esxi), null);
  assert.ok('reserve' in ec.to('/v1/vm/resize')[0].body === false && ec.to('/v1/vm/details').length === 0);
});

test('a dedicated resize reads the reservation back before the server is started again, and a final failure starts it as it ran', async () => {
  const fx = reserving({ held: true });
  fx.st.power = 'poweredOn';
  let db = fakeDb({ op: { kind: 'resize', params: resizeParams }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: hostRoutes });
  let calls = fakeAdapter((path, body) => { const out = fx.answer(path, body); if (path === '/v1/vm/resize') { fx.st.cpu = 0; fx.st.mem = 0; fx.st.resizes = 0; } return out; });
  // The first resize does not take it; the repair does.
  let n = 0;
  calls = fakeAdapter((path, body) => { if (path === '/v1/vm/resize') n++; const out = fx.answer(path, body); if (path === '/v1/vm/resize' && n === 1) { fx.st.cpu = 0; fx.st.mem = 0; } return out; });
  assert.equal(await attempt(processOperation, db), null);
  const order = fx.st.order;
  assert.ok(order.indexOf('power:shutdown') < order.indexOf('/v1/vm/resize') && order.lastIndexOf('/v1/vm/details') < order.lastIndexOf('power:on'), order.join(' '));
  assert.equal(n, 2);

  // Never taken: the operation fails, the server that ran is started again (as after any failed resize) and the price is not put back.
  const bad = reserving({ lose: 9 });
  bad.st.power = 'poweredOn';
  db = fakeDb({ op: { kind: 'resize', params: resizeParams }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: hostRoutes });
  calls = fakeAdapter(bad.answer);
  assert.equal((await attempt(processOperation, db, { last: true })).message, 'RESERVATION_NOT_APPLIED');
  assert.equal(bad.st.power, 'poweredOn');
  assert.equal(calls.to('/v1/vm/power').filter((c) => c.body.action === 'on').length, 1);
  assert.equal(db.op.status, 'failed');
  assert.equal(db.ran(/^UPDATE servers SET price_monthly/).length, 0);
});

// reserved_at: the stamp of a confirmed reservation. Every write of it, in order: true (set) or false (cleared).
const stamps = (db) => db.ran(/reserved_at = CASE/).map((q) => q.params[1]);

test('reserved_at is set when the reservation is confirmed and cleared before a resize changes the VM; shared servers never touch it', async () => {
  const fx = reserving();
  let db = fakeDb({ op: { kind: 'create' }, server: dedicatedServer, routes: hostRoutes });
  fakeAdapter(fx.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(stamps(db), [true], 'set after the read-back (here after the repair)');

  const held = reserving({ held: true });
  held.st.power = 'poweredOn';
  db = fakeDb({ op: { kind: 'resize', params: resizeParams }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: hostRoutes });
  fakeAdapter(held.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(stamps(db), [false, true], 'cleared before the server is stopped, set once confirmed');
  const log = db.log.map((q) => q.sql);
  assert.ok(log.findIndex((x) => /reserved_at = CASE/.test(x)) < log.findIndex((x) => /^UPDATE servers SET vcpu/.test(x)));

  // Hyper-V: the clone that ran the reserve is the evidence.
  db = fakeDb({ op: { kind: 'create' }, conn: connection({ kind: 'hyperv' }), server: dedicatedServer, routes: hostRoutes });
  fakeAdapter(held.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual(stamps(db), [true]);

  // Shared: no write, no extra query.
  db = fakeDb({ op: { kind: 'resize', params: resizeParams }, server: { ...dedicatedServer, dedicated: false, vm_moref: 'vm-1' }, routes: hostRoutes });
  fakeAdapter(held.answer);
  assert.equal(await attempt(processOperation, db), null);
  assert.deepEqual([stamps(db), db.ran(/vmware_hosts/).length], [[], 0]);
});

test('a reinstall clears reserved_at with the old VM, then sets it when the new one is confirmed', async () => {
  const fx = reserving({ held: true });
  const db = fakeDb({ op: { kind: 'reinstall', params: { imageId: 'img' } }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: hostRoutes });
  let destroyed = false, finds = 0;
  fakeAdapter((path, body) => { if (path === '/v1/vm/destroy') destroyed = true; return path === '/v1/vm/destroy' ? { task: '' } : path === '/v1/vm/find' && destroyed && !finds++ ? { vm: null } : fx.answer(path, body); });
  const err = await attempt(processOperation, db);
  assert.equal(err, null, String(err?.message));
  assert.equal(db.ran(/^UPDATE servers SET vm_moref = NULL, reserved_at = NULL/).length, 1);
  assert.deepEqual(stamps(db), [true]);
});

test('after a snapshot revert or a backup restore the reservation is read back on vCenter; a failure still ends the operation, with the server on again', async () => {
  const backup = { id: 'b1', datastore_moref: 'ds-1', path: 'p' };
  const routes = [...hostRoutes, [/^SELECT \* FROM backups/, () => [backup]]];
  for (const kind of ['snapshot_revert', 'backup_restore']) {
    const params = kind === 'backup_restore' ? { backupId: 'b1', powerOn: true } : { snapshot: 'snapshot-1', powerOn: true };
    // The revert took the reservation away; the repair puts it back.
    const fx = reserving({ held: true });
    fx.st.power = 'poweredOn';
    const inner = fx.answer;
    const lose = (path, body) => { const out = inner(path, body); if (path === '/v1/vm/snapshot' || path === '/v1/vm/disk-copy') { fx.st.cpu = 0; fx.st.mem = 0; } return out ?? {}; };
    let db = fakeDb({ op: { kind, params }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes });
    let calls = fakeAdapter((path, body) => (path === '/v1/vm/snapshot' || path === '/v1/vm/disk-copy' ? (lose(path, body), { task: '' }) : lose(path, body)));
    assert.equal(await attempt(processOperation, db), null, kind);
    assert.equal(calls.to('/v1/vm/resize').length, 1, kind + ': repaired');
    assert.deepEqual(stamps(db), [false, true], kind);
    assert.equal(fx.st.power, 'poweredOn');

    // Never repaired: the restore stays, the server runs again, the operation is failed.
    const bad = reserving({ held: true, lose: 9 });
    bad.st.power = 'poweredOn';
    const gone = (path, body) => { const out = bad.answer(path, body); if (path === '/v1/vm/snapshot' || path === '/v1/vm/disk-copy') { bad.st.cpu = 0; bad.st.mem = 0; return { task: '' }; } return out; };
    db = fakeDb({ op: { kind, params }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes });
    calls = fakeAdapter(gone);
    assert.equal((await attempt(processOperation, db, { last: true })).message, 'RESERVATION_NOT_APPLIED', kind);
    assert.equal(db.op.status, 'failed');
    assert.deepEqual(stamps(db), [false], 'left empty');
    assert.equal(bad.st.power, 'poweredOn');
    assert.equal(calls.to('/v1/vm/snapshot').length + calls.to('/v1/vm/disk-copy').length, 1, 'the revert or restore is not done again or undone');

    // Hyper-V: no read-back, reserved_at stays empty. Shared: nothing extra.
    db = fakeDb({ op: { kind, params }, conn: connection({ kind: 'hyperv' }), server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes });
    calls = fakeAdapter(() => ({ task: '' }));
    await attempt(processOperation, db);
    assert.deepEqual([stamps(db), calls.to('/v1/vm/details').length], [[false], 0]);
    db = fakeDb({ op: { kind, params }, server: { ...dedicatedServer, dedicated: false, vm_moref: 'vm-1' }, routes });
    calls = fakeAdapter(() => ({ task: '' }));
    await attempt(processOperation, db);
    assert.deepEqual([stamps(db), calls.to('/v1/vm/details').length, db.ran(/vmware_hosts/).length], [[], 0, 0]);
  }
});

test('a reinstall of a dedicated server that cannot compute its reservation destroys nothing', async () => {
  const noSpeed = [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]], [/FROM vmware_hosts/, () => [{ mhz: null }]]];
  const db = fakeDb({ op: { kind: 'reinstall', params: { imageId: 'img' } }, server: { ...dedicatedServer, vm_moref: 'vm-1' }, routes: noSpeed });
  const calls = fakeAdapter((path) => (path === '/v1/vm/find' ? vmOf('poweredOn') : {}));
  assert.equal((await attempt(processOperation, db)).message, 'INVENTORY_STALE');
  assert.equal(calls.to('/v1/vm/destroy').length, 0);
  assert.equal(calls.to('/v1/vm/power').filter((c) => c.body.action !== 'on').length, 0);
  assert.equal(db.ran(/^UPDATE servers SET vm_moref = NULL/).length, 0, 'the server still points at its VM');
});

test('a server that is not dedicated asks vCenter to clear the reservation of a dedicated source or a personal image; no other clone does', async () => {
  const src = '77777777-7777-4777-8777-777777777777';
  const base = { ...dedicatedServer, dedicated: false, template_moref: '100' };
  const run = async (server, sourceDedicated, conn = connection()) => {
    const db = fakeDb({ op: { kind: 'create' }, conn, server, routes: [...hostRoutes, [/^SELECT 1 FROM servers WHERE id = \$1 AND owner_id/, () => [{}]], [/^SELECT dedicated FROM servers/, () => [{ dedicated: sourceDedicated }]]] });
    const calls = fakeAdapter((path) => (path === '/v1/vm/clone' ? { vm: 'vm-9' } : path === '/v1/vm/details' ? { cpu: { reservationMhz: 1e9 }, memory: { reservationMb: 1e9 } } : vmOf('poweredOn', 'vm-9')));
    assert.equal(await attempt(processOperation, db), null);
    return calls.to('/v1/vm/clone')[0].body;
  };
  const copy = { ...base, clone_from_moref: '107', clone_from_server_id: src };
  assert.equal((await run(copy, true)).clearReservation, true, 'a copy of a dedicated server');
  assert.equal('clearReservation' in (await run(copy, false)), false, 'a copy of a shared server');
  assert.equal((await run({ ...base, image_owner_id: 'owner-1' }, false)).clearReservation, true, 'a personal image');
  assert.equal('clearReservation' in (await run(base, false)), false, 'an image of the platform');
  assert.equal('clearReservation' in (await run({ ...copy, dedicated: true }, true)), false, 'a dedicated copy reserves instead');
  const dedicatedBody = await run({ ...copy, dedicated: true }, true);
  assert.equal(dedicatedBody.reserve, true);
  assert.equal('clearReservation' in (await run({ ...base, image_owner_id: 'owner-1' }, false, connection({ kind: 'hyperv' }))), false, 'Hyper-V needs nothing');
});

const esxiBuild = (over = {}) => ({ op: { kind: 'create', params: {}, ...over }, conn: connection({ kind: 'esxi', compat: { customization: 'guestinfo' } }),
  server: { vm_moref: null, template_moref: '7', datastore_morefs: ['ds-1', 'ds-2'], image_family: 'linux', vcpu: 1, memory_mb: 1024, disk_gb: 20 },
  routes: [[/^SELECT moref FROM pool_datastores/, () => [{ moref: 'ds-2' }]], [/^SELECT resource_pool FROM vmware_compute/, () => [{ resource_pool: 'ha-root-pool' }]]] });
test('a standalone ESXi is asked twice: the disk copy is waited for, then the VM is made on the same datastore', async () => {
  const db = fakeDb(esxiBuild());
  let vm = null;
  const calls = fakeAdapter((path, body) => {
    if (path === '/v1/vm/clone') { if (!body.copied) return { task: 'copy-1', step: 'copy' }; vm = '9'; return { vm }; }
    if (path === '/v1/task') return { state: 'success' };
    if (path === '/v1/vm/find') return vm ? vmOf('poweredOn', vm) : { vm: null };
    return {};
  });
  await attempt(processOperation, db);
  const asked = calls.to('/v1/vm/clone').map((c) => c.body);
  assert.deepEqual(asked.map((b) => [b.copied ?? false, b.datastore, b.customization]), [[false, 'ds-2', 'guestinfo'], [true, 'ds-2', 'guestinfo']]);
  assert.deepEqual(db.ran(/^UPDATE servers SET vm_moref = \$2/).map((q) => q.params), [[ids.server, '9']]);
});

test('a worker restarted during the copy resumes with the datastore of the copy; a copy whose result is unknown is made again', async () => {
  const run = async (task) => {
    const db = fakeDb(esxiBuild({ provider_task_id: 'copy-1', step: 'clone', params: { cloneDatastore: 'ds-1' } }));
    const calls = fakeAdapter((path, body) => (path === '/v1/task' ? (body.task === 'copy-1' ? task : { state: 'success' }) : path === '/v1/vm/find' ? { vm: null }
      : path === '/v1/vm/clone' ? (body.copied ? { vm: '9' } : { task: 'copy-2', step: 'copy' }) : {}));
    await attempt(processOperation, db);
    return calls.to('/v1/vm/clone').map((c) => [c.body.copied ?? false, c.body.datastore]);
  };
  assert.deepEqual((await run({ state: 'success' }))[0], [true, 'ds-1']);
  assert.deepEqual((await run({ state: 'unknown', code: 'TASK_NOT_FOUND' })).slice(0, 2), [[false, 'ds-2'], [true, 'ds-2']]);
});

test('deleting a server on a standalone ESXi removes what a build without a VM left; other platforms are not asked', async () => {
  for (const [kind, n] of [['esxi', 1], ['vcenter', 0]]) {
    const db = fakeDb({ op: { kind: 'delete' }, conn: connection({ kind }), server: { vm_moref: null, datastore_morefs: ['ds-1'] } });
    const calls = fakeAdapter((path) => (path === '/v1/vm/find' ? { vm: null } : {}));
    await attempt(processOperation, db);
    assert.deepEqual(calls.to('/v1/vm/cleanup').map((c) => [c.body.name, c.body.datastores]), Array(n).fill([`lvm-${ids.server}`, ['ds-1']]));
  }
});

// What the page reads during a build: the steps with their times and the platform's percentage. For display only.
test('a build notes its steps and the task percentage; a write of them that fails does not fail the build', async () => {
  for (const broken of [false, true]) {
    const steps = [], progress = [];
    const note = (list) => (p) => { if (broken) throw new Error('params write refused'); list.push(p[1]); };
    const db = fakeDb({ op: { kind: 'create' }, server: { vm_moref: null, datastore_morefs: ['ds-1'], compute_moref: 'c-1', firewall_version: 0, firewall_applied_version: 0 },
      routes: [[/FROM pool_datastores/, () => [{ moref: 'ds-1' }]], [/FROM vmware_compute/, () => [{ resource_pool: 'rp-1' }]],
        [/^UPDATE operations SET params = \(params - 'progress'\)/, note(steps)],
        [/^UPDATE operations SET params = params \|\| jsonb_build_object\('progress'/, note(progress)]] });
    const polls = [{ progress: 5 }, { progress: 5 }, {}, { progress: 'x' }, { progress: 41.9 }, { progress: 400 }];
    fakeAdapter((path) => (path === '/v1/vm/clone' ? { task: 'task-1' } : path === '/v1/task' ? (polls.length ? { state: 'running', ...polls.shift() } : { state: 'success', vm: 'vm-9' }) : vmOf('poweredOn', 'vm-9')));
    assert.equal(await attempt(processOperation, db), null);
    assert.equal(db.op.status, 'succeeded');
    if (!broken) { assert.deepEqual(steps, ['clone', 'configure', 'power_on', 'readiness']); assert.deepEqual(progress, [5, 41, 100]); }
  }
  // Other operations leave their params alone.
  const other = fakeDb({ op: { kind: 'power_on' } });
  fakeAdapter((path) => (path === '/v1/vm/power' ? { task: 'task-2' } : path === '/v1/task' ? { state: 'success', progress: 50 } : vmOf('poweredOn')));
  await attempt(processOperation, other);
  assert.equal(other.ran(/SET params =/).length, 0);
});
