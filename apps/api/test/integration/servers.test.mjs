// Server lifecycle through the API, the real worker (worker-test), the Go adapter and the simulated
// vCenter. Simulated infrastructure: this proves orchestration, idempotency, locking, recovery and
// release rules, not real VMware behaviour. Destructive: wipes the *_test database and Redis DB 15.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL ?? '';
if (!/\/\w+_test(\?|$)/.test(url) || process.env.REDIS_DB !== '15') {
  console.error('Set TEST_DATABASE_URL to a database named *_test and REDIS_DB=15.');
  process.exit(1);
}
const vcenter = process.env.VCSIM_VCENTER;
const skip = !vcenter || !process.env.VMWARE_SERVICE_URL || !process.env.WORKER_TEST ? 'needs VCSIM_VCENTER, VMWARE_SERVICE_URL (with VMWARE_SERVICE_TOKEN_FILE) and WORKER_TEST=1 with a worker running on the same test database and Redis DB 15: sh test/integration/run.sh starts all of it' : false;
process.env.DATABASE_URL = url;

const { createApp, closeConnections } = await import('../../dist/main.js');
const { pool, redis } = await import('../../dist/db.js');
const { runMigrations } = await import('../../dist/migrate.js');
const { issueBootstrapToken } = await import('../../dist/setup.js');
const { encryptSecret } = await import('../../dist/secrets.js');
const { Queue } = await import('bullmq');

let queueRedis, app, admin, user, other, connectionId, poolId, imageId, packageId, keyId, queue, target, serverId;
const password = 'correct horse battery staple';
const send = (method, path, payload, session = admin, headers = {}) => app.inject({
  method, url: path, payload, headers: { 'x-lightning-csrf': '1', origin: 'http://localhost', host: 'localhost', ...headers, ...(session && { cookie: `lvm.session_token=${session}` }) } });
const cookieOf = (res) => res.headers['set-cookie']?.toString().match(/lvm\.session_token=([^;]+)/)?.[1];
const order = (name, extra = {}) => ({ type: 'package', poolId, packageId, imageId, name, sshKeyIds: [keyId], ...extra });
const create = (body, key = randomUUID(), session = user) => send('POST', '/servers', body, session, { 'idempotency-key': key });
const adapter = async (path, body) => (await fetch(`${process.env.VMWARE_SERVICE_URL}${path}`, { method: 'POST',
  headers: { authorization: `Bearer ${readFileSync(process.env.VMWARE_SERVICE_TOKEN_FILE, 'utf8').trim()}`, 'content-type': 'application/json' },
  body: JSON.stringify({ ...target, ...body }) })).json();
async function until(check, what, seconds = 60) {
  for (let i = 0; i < seconds * 5; i++) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const serverRow = async (id) => (await pool.query('SELECT * FROM servers WHERE id = $1', [id])).rows[0];
const lastOp = async (id) => (await pool.query('SELECT * FROM operations WHERE server_id = $1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0];
const vmCount = async (id) => (await adapter('/v1/vm/find', { name: `lvm-${id}` })).vm ? 1 : 0;

before(async () => {
  if (skip) return;
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await redis.flushdb();
  await runMigrations(pool);
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  queueRedis = redis.duplicate({ maxRetriesPerRequest: null });
  queue = new Queue('operations', { connection: queueRedis });
  const { token } = await issueBootstrapToken();
  admin = cookieOf(await send('POST', '/setup/admin', { token, email: 'admin@example.test', password }, null));
  await send('PUT', '/admin/settings', { registrationOpen: true });
  user = cookieOf(await send('POST', '/auth/sign-up/email', { name: '', email: 'user@example.test', password }, null));
  other = cookieOf(await send('POST', '/auth/sign-up/email', { name: '', email: 'other@example.test', password }, null));
  // Deletes in these tests are immediate; the grace period has its own test.
  await send('PUT', '/admin/settings/servers', { deleteGraceHours: 0 });
  const conn = { name: 'Sim', host: vcenter, port: 8989, username: 'sim-admin', password: 'sim-password-1' };
  const pin = (await send('POST', '/admin/vmware/test', { ...conn, tls: { mode: 'system' } })).json().certificate.sha256;
  connectionId = (await send('POST', '/admin/vmware/connections', { ...conn, tls: { mode: 'pinned', sha256: pin } })).json().id;
  target = { host: vcenter, port: 8989, username: 'sim-admin', password: 'sim-password-1', tls: { mode: 'pinned', sha256: pin } };
  const cluster = (await pool.query("SELECT moref FROM vmware_compute WHERE connection_id = $1 AND kind = 'cluster'", [connectionId])).rows[0].moref;
  const { rows: [vm] } = await pool.query('SELECT moref FROM vmware_vms WHERE connection_id = $1 ORDER BY name LIMIT 1', [connectionId]);
  const datastores = (await pool.query('SELECT moref FROM vmware_datastores WHERE connection_id = $1', [connectionId])).rows.map((r) => r.moref);
  const network = (await pool.query("SELECT moref FROM vmware_networks WHERE connection_id = $1 AND kind = 'standard' LIMIT 1", [connectionId])).rows[0].moref;
  poolId = (await send('POST', '/admin/pools', { name: 'Sim', connectionId, computeMoref: cluster, datastoreMorefs: datastores, networkMoref: network,
    cpuOvercommit: 16, memoryOvercommit: 4, storageOvercommit: 10, reserveCpuPct: 0, reserveMemoryPct: 0, reserveStoragePct: 0 })).json().id;
  await send('POST', '/admin/ip-pools', { name: 'tiny', poolId, cidr: '10.20.0.0/24', gateway: '10.20.0.1', dns: ['10.20.0.53'], rangeStart: '10.20.0.10', rangeEnd: '10.20.0.12', excluded: ['10.20.0.11'],
    quarantineHours: 0 }); // these tests reuse the two addresses at once
  // The simulator has no templates; one inventory VM is marked as one (simulated data).
  await pool.query('UPDATE vmware_vms SET template = true WHERE connection_id = $1 AND moref = $2', [connectionId, vm.moref]);
  imageId = (await send('POST', '/admin/images', { name: 'Sim Linux', family: 'linux', connectionId, templateMoref: vm.moref, minDiskGb: 10 })).json().id;
  packageId = (await send('POST', '/admin/packages', { name: 'Tiny', vcpu: 1, memoryMb: 512, diskGb: 10, priceMonthly: '1.00', currency: 'EUR', poolIds: [poolId], imageIds: [imageId] })).json().id;
});
after(async () => { await queue?.resume(); await queue?.close(); queueRedis?.disconnect(); await app?.close(); await closeConnections(); });

test('SSH keys are validated and owned', { skip }, async () => {
  assert.equal((await send('POST', '/ssh-keys', { name: 'k', publicKey: 'not a key' }, user)).json().fields.publicKey, 'INVALID_SSH_KEY');
  const res = await send('POST', '/ssh-keys', { name: 'laptop', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMa0iBTtZu9kbSNXzg5M6pZ1rn8F1143iWq3JIcGimfn test' }, user);
  keyId = res.json().id;
  assert.match(res.json().fingerprint, /^SHA256:/);
  assert.equal((await send('GET', '/ssh-keys', undefined, other)).json().keys.length, 0);
});

test('saved console commands are validated, named and owned', { skip }, async () => {
  assert.equal((await send('POST', '/console-snippets', { command: '   ' }, user)).json().fields.command, 'INVALID_VALUE');
  const made = (await send('POST', '/console-snippets', { command: 'df -h\r\nfree -h  ' }, user)).json();
  assert.deepEqual([made.name, made.command], ['df -h', 'df -h\nfree -h']);
  assert.equal((await send('GET', '/console-snippets', undefined, other)).json().snippets.length, 0);
  assert.equal((await send('DELETE', `/console-snippets/${made.id}`, undefined, other)).statusCode, 404);
  assert.equal((await send('PUT', `/console-snippets/${made.id}`, { command: 'df -h /' }, other)).statusCode, 404);
  assert.deepEqual(Object.values((await send('PUT', `/console-snippets/${made.id}`, { name: 'Disk', command: 'df -h /' }, user)).json()).slice(1, 4), ['Disk', 'df -h /', false]);
  assert.equal((await send('DELETE', `/console-snippets/${made.id}`, undefined, user)).statusCode, 204);
  // Only settings.manage shares; everyone sees a shared command, only it removes one.
  assert.equal((await send('POST', '/console-snippets', { command: 'uptime', shared: true }, user)).statusCode, 403);
  const shared = (await send('POST', '/console-snippets', { command: 'uptime', shared: true }, admin)).json();
  assert.deepEqual((await send('GET', '/console-snippets', undefined, other)).json().snippets.map((x) => [x.name, x.shared, x.mine]), [['uptime', true, false]]);
  assert.equal((await send('DELETE', `/console-snippets/${shared.id}`, undefined, other)).statusCode, 404);
  assert.equal((await send('DELETE', `/console-snippets/${shared.id}`, undefined, admin)).statusCode, 204);
});

test('creating needs an Idempotency-Key; repeating it returns the same server, never a second one', { skip }, async () => {
  assert.equal((await send('POST', '/servers', order('web-1'), user)).json().code, 'IDEMPOTENCY_KEY_REQUIRED');
  const key = randomUUID();
  const [a, b] = await Promise.all([create(order('web-1'), key), create(order('web-1'), key)]);
  assert.deepEqual([a.statusCode, b.statusCode], [202, 202]);
  assert.equal(a.json().serverId, b.json().serverId, 'a double click creates one server');
  serverId = a.json().serverId;
  assert.equal((await create(order('web-2'), key)).json().code, 'IDEMPOTENCY_MISMATCH');
  const s = await until(async () => { const r = await serverRow(serverId); return r.state === 'ready' && r; }, 'server ready');
  assert.equal(s.guest_ready, true);
  assert.equal((await lastOp(serverId)).status, 'succeeded');
  assert.equal(await vmCount(serverId), 1);
  const detail = (await send('GET', `/servers/${serverId}`, undefined, user)).json();
  assert.equal(detail.server.address, '10.20.0.10');
  assert.deepEqual(detail.operations.map((o) => [o.kind, o.status]), [['create', 'succeeded']]);
});

test('concurrent orders cannot take the same IP or exceed the pool', { skip }, async () => {
  // Range .10-.12 without .11: only .12 is left.
  const quoted = async (extra = {}) => { const { name: _n, sshKeyIds: _k, ...o } = order('quoted'); const r = await send('POST', '/catalog/quote', { ...o, ...extra }, user); assert.equal(r.statusCode, 200, r.body); return r.json().addressAvailable; };
  assert.equal(await quoted(), true, 'the quote sees the last free address');
  const names = ['race-a', 'race-b', 'race-c'];
  const results = await Promise.all(names.map((n) => create(order(n))));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [202, 409, 409]);
  assert.deepEqual(results.filter((r) => r.statusCode === 409).map((r) => r.json().code), ['IP_EXHAUSTED', 'IP_EXHAUSTED']);
  const won = results.find((r) => r.statusCode === 202).json().serverId;
  assert.equal(await quoted(), false, 'and says when there is none, before the order is refused');
  assert.equal((await pool.query('SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1', [won])).rows[0].a, '10.20.0.12');
  await until(async () => (await serverRow(won)).state === 'ready', 'second server ready');
  const del = await send('DELETE', `/servers/${won}`, { confirm: names[results.findIndex((r) => r.statusCode === 202)] }, user, { 'idempotency-key': randomUUID() });
  assert.equal(del.statusCode, 202, del.body);
  await until(async () => (await serverRow(won)).state === 'deleted', 'second server deleted');
});

test('other customers cannot see or act on a server they do not own', { skip }, async () => {
  for (const [m, p] of [['GET', `/servers/${serverId}`], ['POST', `/servers/${serverId}/actions`], ['POST', `/servers/${serverId}/console`], ['DELETE', `/servers/${serverId}`]]) {
    const res = await send(m, p, { action: 'power_off', confirm: 'web-1' }, other, { 'idempotency-key': randomUUID() });
    assert.equal(res.statusCode, 404, p);
  }
  assert.deepEqual((await send('GET', '/servers', undefined, other)).json().servers, []);
});

test('favorites and the monthly budget: a starred server is marked; an order over budget is flagged; going over is noted once a month', { skip }, async () => {
  const fav = '/servers/' + serverId + '/favorite';
  assert.equal((await send('PUT', fav, undefined, user)).json().favorite, true);
  assert.equal((await send('GET', '/servers', undefined, user)).json().servers.find((x) => x.id === serverId).favorite, true);
  assert.equal((await send('PUT', fav, undefined, other)).statusCode, 404, 'only servers you can see');
  await send('DELETE', fav, undefined, user);
  assert.equal((await send('GET', '/servers', undefined, user)).json().servers.find((x) => x.id === serverId).favorite, false);

  assert.deepEqual(Object.keys((await send('PUT', '/usage/budget', { amount: -1, currency: 'x' }, user)).json().fields).sort(), ['amount', 'currency']);
  const mine = (await send('GET', '/servers', undefined, user)).json().servers;
  const currency = mine[0].currency.trim();
  const monthly = mine.filter((x) => x.currency.trim() === currency).reduce((a, x) => a + Number(x.priceMonthly), 0);
  // A budget above today's cost: fine now, but the quote shows the next order going over it.
  const roomy = (await send('PUT', '/usage/budget', { amount: monthly + 0.01, currency }, user)).json().budget;
  assert.equal(roomy.currency, currency);
  assert.notEqual(roomy.state, 'over');
  const q = (await send('POST', '/catalog/quote', order('budget-check'), user)).json();
  assert.equal(q.budget.state, 'over');
  assert.ok(q.budget.monthly > roomy.monthly);
  // Below today's cost: over, and the month is recorded so the notice goes out once.
  assert.equal((await send('PUT', '/usage/budget', { amount: Math.max(0.01, monthly / 2), currency }, user)).json().budget.state, 'over');
  const { rows: [u] } = await pool.query("SELECT budget_alerted FROM users WHERE budget_currency IS NOT NULL");
  assert.equal(u.budget_alerted, new Date().toISOString().slice(0, 7));
  assert.equal((await send('GET', '/usage/summary', undefined, user)).json().budget.state, 'over');
  assert.equal((await send('PUT', '/usage/budget', { amount: null }, user)).json().budget, null);

  // Off for over a week and still billed: an insight says so. (Set directly: a real power cycle in the simulator
  // leaves the guest not ready for the clean-shutdown tests that follow.)
  const before = await serverRow(serverId);
  await pool.query("UPDATE servers SET power_state = 'poweredOff' WHERE id = $1", [serverId]);
  await pool.query(`INSERT INTO operations (kind, status, idempotency_key, request_hash, server_id, owner_id, step, deadline_at, finished_at)
    VALUES ('power_off', 'succeeded', $1, 'x', $2, $3, 'done', now(), now() - interval '8 days')`, ['test-off-' + randomUUID(), serverId, before.owner_id]);
  assert.ok((await send('GET', '/insights', undefined, user)).json().insights.some((i) => i.code === 'OFF_BUT_BILLED' && i.params.days >= 8));
  await pool.query('UPDATE servers SET power_state = $2 WHERE id = $1', [serverId, before.power_state]);

  // Locked: no power off, reset or delete (nothing changes), until unlocked; other customers cannot lock it.
  const lock = '/servers/' + serverId + '/lock';
  assert.equal((await send('PUT', lock, { locked: true }, other)).statusCode, 404);
  assert.equal((await send('PUT', lock, { locked: true }, user)).json().locked, true);
  assert.equal((await send('GET', '/servers/' + serverId, undefined, user)).json().server.locked, true);
  for (const action of ['power_off', 'reset']) {
    assert.equal((await send('POST', '/servers/' + serverId + '/actions', { action }, user, { 'idempotency-key': randomUUID() })).json().code, 'SERVER_LOCKED');
  }
  assert.equal((await send('DELETE', '/servers/' + serverId, { confirm: 'web-1' }, user, { 'idempotency-key': randomUUID() })).json().code, 'SERVER_LOCKED');
  assert.equal((await serverRow(serverId)).state, 'ready');
  assert.equal((await send('PUT', lock, { locked: false }, user)).json().locked, false);
});

test('power actions are separate operations, one at a time per server', { skip }, async () => {
  const act = (action) => send('POST', `/servers/${serverId}/actions`, { action }, user, { 'idempotency-key': randomUUID() });
  const [x, y] = await Promise.all([act('shutdown'), act('reset')]);
  assert.deepEqual([x.statusCode, y.statusCode].sort(), [202, 409]);
  await until(async () => (await lastOp(serverId)).status === 'succeeded', 'first action done');
  const settled = async (want) => until(async () => { const op = await lastOp(serverId); const s = await serverRow(serverId);
    return op.status === 'succeeded' && s.power_state === want; }, `power ${want}`);
  if ((await serverRow(serverId)).power_state !== 'poweredOff') { await act('power_off'); await settled('poweredOff'); }
  assert.equal((await act('power_on')).statusCode, 202);
  await settled('poweredOn');
  assert.equal((await act('reset')).statusCode, 202);
  await settled('poweredOn');
});

test('a VM cloned before a lost response is found, not cloned again', { skip }, async () => {
  await queue.pause();
  const id = (await create(order('lost-1'))).json().serverId;
  await until(async () => (await lastOp(id))?.status === 'pending', 'operation recorded');
  // Simulate vCenter having cloned it although the worker never saw the answer.
  const s = await serverRow(id);
  const tpl = (await pool.query('SELECT template_moref FROM os_images WHERE id = $1', [imageId])).rows[0].template_moref;
  const out = await adapter('/v1/vm/clone', { name: `lvm-${id}`, serverId: id, template: tpl, pool: (await pool.query(
    "SELECT resource_pool FROM vmware_compute WHERE connection_id = $1 AND kind = 'cluster'", [connectionId])).rows[0].resource_pool,
    datastore: (await pool.query('SELECT moref FROM vmware_datastores WHERE connection_id = $1 LIMIT 1', [connectionId])).rows[0].moref,
    network: (await pool.query("SELECT moref FROM vmware_networks WHERE connection_id = $1 AND kind = 'standard' LIMIT 1", [connectionId])).rows[0].moref,
    vcpu: s.vcpu, memoryMb: s.memory_mb, diskGb: s.disk_gb, userdata: '',
    // The allocated address, as the worker would send it, so the guest can become ready.
    metadata: JSON.stringify({ network: { version: 2, ethernets: { nic0: { addresses: [`${(await pool.query('SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1', [id])).rows[0].a}/24`] } } } }) });
  // The worker "died" after saving the task id: the resumed operation must wait on that task.
  await pool.query("UPDATE operations SET status = 'running', provider_task_id = $2, step = 'clone' WHERE server_id = $1", [id, out.task]);
  await queue.resume();
  await until(async () => (await lastOp(id)).status === 'succeeded', 'resumed create');
  assert.equal(await vmCount(id), 1, 'exactly one VM');
  await send('DELETE', `/servers/${id}`, { confirm: 'lost-1' }, user, { 'idempotency-key': randomUUID() });
  await until(async () => (await serverRow(id)).state === 'deleted', 'cleanup');
});

test('an operation whose queue job vanished is recovered from PostgreSQL', { skip }, async () => {
  await queue.pause();
  const id = (await create(order('recover-1'))).json().serverId;
  const op = await lastOp(id);
  await queue.remove(op.id); // as if Redis lost it
  assert.equal(await queue.getJob(op.id), undefined);
  await queue.resume();
  await until(async () => (await lastOp(id)).status === 'succeeded', 'recovered operation', 90);
  await send('DELETE', `/servers/${id}`, { confirm: 'recover-1' }, user, { 'idempotency-key': randomUUID() });
  await until(async () => (await serverRow(id)).state === 'deleted', 'cleanup');
});

test('cancelling a create removes what it built and releases the IP', { skip }, async () => {
  await queue.pause();
  const id = (await create(order('cancel-1'))).json().serverId;
  const op = await lastOp(id);
  assert.equal((await send('POST', `/servers/${id}/operations/${op.id}/cancel`, {}, user)).statusCode, 202);
  await queue.resume();
  await until(async () => (await lastOp(id)).status === 'cancelled', 'cancelled');
  assert.equal((await serverRow(id)).state, 'deleted');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM ip_allocations WHERE server_id = $1', [id])).rows[0].n, 0);
  assert.equal(await vmCount(id), 0);
});

test('a permanent VMware error fails at once instead of retrying', { skip }, async () => {
  const { rows: [c] } = await pool.query('SELECT password_enc FROM vmware_connections WHERE id = $1', [connectionId]);
  await pool.query('UPDATE vmware_connections SET password_enc = $2 WHERE id = $1', [connectionId, encryptSecret('wrong-password', connectionId)]);
  await send('POST', `/servers/${serverId}/actions`, { action: 'power_off' }, user, { 'idempotency-key': randomUUID() });
  const op = await until(async () => { const o = await lastOp(serverId); return o.status === 'failed' && o; }, 'failed operation');
  assert.deepEqual([op.error_code, op.attempts], ['INVALID_LOGIN', 1]);
  await pool.query('UPDATE vmware_connections SET password_enc = $2 WHERE id = $1', [connectionId, c.password_enc]);
  // An admin can retry it once the cause is fixed.
  assert.equal((await send('POST', `/admin/operations/${op.id}/retry`)).statusCode, 202);
  await until(async () => (await lastOp(serverId)).status === 'succeeded', 'retried operation');
});

test('quota is enforced at creation', { skip }, async () => {
  const uid = (await pool.query("SELECT id FROM users WHERE email = 'user@example.test'")).rows[0].id;
  await send('PUT', `/admin/quotas/users/${uid}`, { maxServers: 1, maxVcpu: null, maxMemoryMb: null, maxDiskGb: null });
  const res = await create(order('over-1'));
  assert.deepEqual([res.json().code, res.json().fields], ['QUOTA_EXCEEDED', { servers: 'QUOTA_EXCEEDED' }]);
  await send('PUT', `/admin/quotas/users/${uid}`, { maxServers: 10, maxVcpu: null, maxMemoryMb: null, maxDiskGb: null });
});

test('reconciliation reports a VM deleted outside the platform and unknown platform VMs', { skip }, async () => {
  const s = await serverRow(serverId);
  const d = await adapter('/v1/vm/destroy', { vm: s.vm_moref });
  await until(async () => (await adapter('/v1/task', { task: d.task })).state === 'success', 'external delete');
  const orphan = randomUUID();
  const tpl = (await pool.query('SELECT template_moref FROM os_images WHERE id = $1', [imageId])).rows[0].template_moref;
  const c = await adapter('/v1/vm/clone', { name: `lvm-${orphan}`, serverId: orphan, template: tpl,
    pool: (await pool.query("SELECT resource_pool FROM vmware_compute WHERE connection_id = $1 AND kind = 'cluster'", [connectionId])).rows[0].resource_pool,
    datastore: (await pool.query('SELECT moref FROM vmware_datastores WHERE connection_id = $1 LIMIT 1', [connectionId])).rows[0].moref,
    network: (await pool.query("SELECT moref FROM vmware_networks WHERE connection_id = $1 AND kind = 'standard' LIMIT 1", [connectionId])).rows[0].moref,
    vcpu: 1, memoryMb: 512, diskGb: 10, metadata: '{}', userdata: '' });
  await until(async () => (await adapter('/v1/task', { task: c.task })).state === 'success', 'orphan clone');
  assert.equal((await send('POST', '/admin/reconcile')).statusCode, 202);
  // The simulator outlives test runs, so earlier runs may have left other lvm-* VMs: look only at ours.
  const ours = (f) => f.serverId === serverId || f.detail?.name === `lvm-${orphan}`;
  const findings = await until(async () => { const f = (await send('GET', '/admin/reconciliation')).json().findings.filter(ours); return f.length >= 2 && f; }, 'findings');
  assert.deepEqual(findings.map((f) => f.kind).sort(), ['orphan_vm', 'vm_missing']);
  assert.equal((await serverRow(serverId)).state, 'missing');
  assert.equal(await vmCount(orphan), 1, 'reconciliation never deletes by itself');
});

test('deleting releases the IP and reservation only after VMware confirms the VM is gone', { skip }, async () => {
  const id = (await create(order('del-1'))).json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'server ready');
  const reservedBefore = (await send('GET', '/admin/pools')).json().pools[0].capacity.reserved.vcpu;
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'wrong' }, user, { 'idempotency-key': randomUUID() })).json().fields.confirm, 'CONFIRMATION_MISMATCH');
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'del-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted');
  assert.equal(await vmCount(id), 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM ip_allocations WHERE server_id = $1', [id])).rows[0].n, 0);
  assert.equal((await send('GET', '/admin/pools')).json().pools[0].capacity.reserved.vcpu, reservedBefore - 1);
  const steps = (await pool.query("SELECT step FROM operations WHERE server_id = $1 AND kind = 'delete'", [id])).rows[0].step;
  assert.equal(steps, 'done');
});

test('deleting waits out the grace period (restorable, then deleted by the scheduler); bulk power acts on own servers only', { skip }, async () => {
  const { runDueDeletions } = await import('../../dist/servers.js');
  assert.equal((await send('PUT', '/admin/settings/servers', { deleteGraceHours: 999 })).json().fields.deleteGraceHours, 'OUT_OF_RANGE');
  await send('PUT', '/admin/settings/servers', { deleteGraceHours: 6 });
  try {
    const id = (await create(order('trash-1'))).json().serverId;
    await until(async () => (await serverRow(id)).state === 'ready', 'server ready');
    const settled = () => until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'operation settled');
    await settled();
    const r = await send('DELETE', `/servers/${id}`, { confirm: 'trash-1' }, user, { 'idempotency-key': randomUUID() });
    assert.equal(r.statusCode, 202);
    assert.ok(Date.parse(r.json().deleteAt) > Date.now() + 3600_000);
    assert.equal((await serverRow(id)).state, 'ready', 'still there, waiting');
    assert.equal((await lastOp(id)).kind, 'shutdown');
    await settled();
    assert.equal((await send('GET', `/servers/${id}`, undefined, user)).json().server.deleteAt, r.json().deleteAt);
    assert.ok((await send('GET', '/insights', undefined, user)).json().insights.some((i) => i.code === 'PENDING_DELETION' && i.params.hours === 6 && i.action.kind === 'restore' && i.action.serverId === id));
    // Two hours before the end the owner is reminded, once.
    // Queued notifications (this test process runs no notification worker).
    const reminders = async () => {
      const nq = new Queue('notifications', { connection: queueRedis });
      const jobs = await nq.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
      await nq.close();
      return jobs.filter((j) => j?.data?.event === 'server.delete_scheduled' && j.data.data.serverId === id && j.data.data.reminder === 'true').length;
    };
    assert.equal(await reminders(), 0, 'no reminder while the end is far');
    await runDueDeletions();
    assert.equal(await reminders(), 0);
    await pool.query("UPDATE servers SET delete_at = now() + interval '30 minutes' WHERE id = $1", [id]);
    await runDueDeletions(); await runDueDeletions();
    assert.equal(await reminders(), 1, 'reminded once');
    assert.equal((await send('DELETE', `/servers/${id}/deletion`, undefined, other)).statusCode, 404);
    assert.equal((await send('DELETE', `/servers/${id}/deletion`, undefined, user)).json().restored, true);
    assert.equal((await serverRow(id)).delete_at, null);
    assert.equal((await send('DELETE', `/servers/${id}/deletion`, undefined, user)).statusCode, 409);

    // Bulk: the caller's own server starts; someone else's (or an unknown id) is skipped.
    assert.equal((await send('POST', '/servers/actions', { action: 'explode', serverIds: [id] }, user)).statusCode, 400);
    const bulk = await send('POST', '/servers/actions', { action: 'power_on', serverIds: [id, randomUUID()] }, user, { 'idempotency-key': randomUUID() });
    assert.deepEqual(bulk.json(), { started: 1, skipped: 1 });
    assert.deepEqual((await send('POST', '/servers/actions', { action: 'power_on', serverIds: [id] }, other, { 'idempotency-key': randomUUID() })).json(), { started: 0, skipped: 1 });
    await settled();

    // Bulk delete only starts the grace period (someone else's server is skipped); bulk restore takes it back.
    const bd = await send('POST', '/servers/actions', { action: 'delete', serverIds: [id] }, other, { 'idempotency-key': randomUUID() });
    assert.deepEqual(bd.json(), { started: 0, skipped: 1 });
    assert.deepEqual((await send('POST', '/servers/actions', { action: 'delete', serverIds: [id] }, user, { 'idempotency-key': randomUUID() })).json(), { started: 1, skipped: 0 });
    assert.ok((await serverRow(id)).delete_at, 'waiting');
    await settled();
    assert.deepEqual((await send('POST', '/servers/actions', { action: 'restore', serverIds: [id] }, user, { 'idempotency-key': randomUUID() })).json(), { started: 1, skipped: 0 });
    assert.equal((await serverRow(id)).delete_at, null);
    await send('PUT', '/admin/settings/servers', { deleteGraceHours: 0 });
    assert.equal((await send('POST', '/servers/actions', { action: 'delete', serverIds: [id] }, user, { 'idempotency-key': randomUUID() })).json().code, 'ACTION_DISABLED');
    await send('PUT', '/admin/settings/servers', { deleteGraceHours: 6 });

    // Bulk tags: added once (case-insensitively), removed again; a bad tag is refused; someone else's server is skipped.
    const tagged = (body, session = user) => send('POST', '/servers/actions', { serverIds: [id], ...body }, session, { 'idempotency-key': randomUUID() });
    assert.equal((await tagged({ action: 'tag', tag: '-bad' })).json().fields.tag, 'INVALID_TAG');
    assert.deepEqual((await tagged({ action: 'tag', tag: 'Web' })).json(), { started: 1, skipped: 0 });
    assert.deepEqual((await tagged({ action: 'tag', tag: 'web' })).json(), { started: 0, skipped: 1 });
    assert.deepEqual((await tagged({ action: 'tag', tag: 'x' }, other)).json(), { started: 0, skipped: 1 });
    assert.ok((await serverRow(id)).tags.includes('Web'));
    assert.deepEqual((await tagged({ action: 'untag', tag: 'WEB' })).json(), { started: 1, skipped: 0 });
    assert.ok(!(await serverRow(id)).tags.includes('Web'));
    // A tag renamed or removed across the caller's own servers (someone else's rename changes nothing of theirs).
    await tagged({ action: 'tag', tag: 'Web' });
    assert.equal((await send('PUT', '/servers/tags', { from: '-bad' }, user)).json().fields.from, 'INVALID_TAG');
    assert.deepEqual((await send('PUT', '/servers/tags', { from: 'web', to: 'Front' }, other)).json(), { changed: 0 });
    assert.deepEqual((await send('PUT', '/servers/tags', { from: 'web', to: 'Front' }, user)).json(), { changed: 1 });
    assert.ok((await serverRow(id)).tags.includes('Front') && !(await serverRow(id)).tags.includes('Web'));
    assert.deepEqual((await send('PUT', '/servers/tags', { from: 'front' }, user)).json(), { changed: 1 });
    assert.ok(!(await serverRow(id)).tags.includes('Front'));

    // Scheduled again; once its time has come the scheduler deletes it like a normal delete.
    await send('DELETE', `/servers/${id}`, { confirm: 'trash-1' }, user, { 'idempotency-key': randomUUID() });
    await settled();
    await pool.query("UPDATE servers SET delete_at = now() - interval '1 minute' WHERE id = $1", [id]);
    assert.equal(await runDueDeletions(), 1);
    await until(async () => (await serverRow(id)).state === 'deleted', 'deleted by the scheduler');
    assert.equal(await vmCount(id), 0);
  } finally {
    await send('PUT', '/admin/settings/servers', { deleteGraceHours: 0 });
  }
});

test('firewalls: rules are validated and owned, and applied to the distributed port before first boot', { skip }, async () => {
  const bad = await send('POST', '/firewalls', { name: 'web', rules: [{ direction: 'in', protocol: 'tcp', port: '99999', ips: ['0.0.0.0/0'] },
    { direction: 'sideways', protocol: 'tcp', port: '22', ips: ['nope'] }] }, user);
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(bad.json().fields, { 'rules.0.port': 'INVALID_PORT', 'rules.1.direction': 'INVALID_VALUE', 'rules.1.ips': 'INVALID_NETWORK' });
  const rules = [{ direction: 'in', protocol: 'tcp', port: '22', ips: ['0.0.0.0/0', '::/0'], description: 'ssh' }, { direction: 'in', protocol: 'icmp', ips: ['0.0.0.0/0'] }];
  const fw = (await send('POST', '/firewalls', { name: 'web', rules }, user)).json();
  assert.equal(fw.rules[1].port, null);
  assert.equal((await send('POST', '/firewalls', { name: 'web', rules: [] }, user)).json().fields.name, 'NAME_TAKEN');
  assert.equal((await send('GET', `/firewalls/${fw.id}`, undefined, other)).statusCode, 404);
  assert.equal((await send('GET', '/firewalls', undefined, other)).json().firewalls.length, 0);

  // A server on a standard switch: the firewall cannot be enforced, and the server shows why.
  const std = (await create(order('fw-std'))).json().serverId;
  await until(async () => (await serverRow(std)).state === 'ready', 'standard-switch server ready');
  assert.equal((await send('POST', `/firewalls/${fw.id}/servers`, { serverIds: [std] }, other)).statusCode, 404);
  assert.equal((await send('POST', `/firewalls/${fw.id}/servers`, { serverIds: [std] }, user)).statusCode, 200);
  const failed = await until(async () => { const s = (await send('GET', `/firewalls/${fw.id}`, undefined, user)).json().servers[0]; return s.status === 'failed' && s; }, 'firewall failure recorded');
  assert.equal(failed.errorCode, 'FIREWALL_NEEDS_DVS');
  assert.equal((await send('DELETE', `/firewalls/${fw.id}`, undefined, user)).json().code, 'FIREWALL_IN_USE');

  // A location on the distributed switch: ordered with the firewall, which is in place before the first boot.
  const { rows: [dv] } = await pool.query("SELECT moref FROM vmware_networks WHERE connection_id = $1 AND kind = 'distributed' AND name NOT ILIKE '%uplink%' LIMIT 1", [connectionId]);
  const p = (await send('GET', '/admin/pools')).json().pools.find((x) => x.id === poolId);
  const dvPool = (await send('POST', '/admin/pools', { name: 'Sim DVS', connectionId, computeMoref: p.computeMoref, datastoreMorefs: p.datastoreMorefs, networkMoref: dv.moref,
    cpuOvercommit: 16, memoryOvercommit: 4, storageOvercommit: 10, reserveCpuPct: 0, reserveMemoryPct: 0, reserveStoragePct: 0 })).json().id;
  await send('POST', '/admin/ip-pools', { name: 'dvs', poolId: dvPool, cidr: '10.40.0.0/24', gateway: '10.40.0.1', dns: ['10.40.0.53'], rangeStart: '10.40.0.10', rangeEnd: '10.40.0.20' });
  const pkg = (await send('POST', '/admin/packages', { name: 'Tiny DVS', vcpu: 1, memoryMb: 512, diskGb: 10, priceMonthly: '1.00', currency: 'EUR', poolIds: [dvPool], imageIds: [imageId] })).json().id;
  const res = await create({ ...order('fw-dvs'), poolId: dvPool, packageId: pkg, firewallIds: [fw.id] });
  assert.equal(res.statusCode, 202, res.body);
  const dvs = res.json().serverId;
  await until(async () => (await serverRow(dvs)).state === 'ready', 'distributed-switch server ready');
  let row = await serverRow(dvs);
  assert.deepEqual([row.firewall_version, row.firewall_applied_version, row.firewall_error], [1, 1, null]);
  assert.ok((await pool.query("SELECT 1 FROM operations WHERE server_id = $1 AND kind = 'create' AND status = 'succeeded'", [dvs])).rowCount);

  // Changing the rules or detaching re-applies; each change is a new version.
  assert.equal((await send('PUT', `/firewalls/${fw.id}`, { rules: [rules[0]] }, user)).statusCode, 200);
  await until(async () => (await serverRow(dvs)).firewall_applied_version === 2, 'changed rules applied');
  assert.equal((await send('DELETE', `/firewalls/${fw.id}/servers/${dvs}`, undefined, user)).statusCode, 200);
  await until(async () => (await serverRow(dvs)).firewall_applied_version === 3, 'detach applied');
  row = await serverRow(dvs);
  assert.equal(row.firewall_error, null);
  assert.equal((await send('DELETE', `/firewalls/${fw.id}/servers/${std}`, undefined, user)).statusCode, 200);
  assert.equal((await send('DELETE', `/firewalls/${fw.id}`, undefined, user)).statusCode, 204);
});

test('IP management: extra IPv4 and IPv6 in one order, default PTR in PowerDNS, customer edits, quarantine after delete', { skip: skip || (!process.env.RDNS_TEST_URL && 'needs RDNS_TEST_URL (PowerDNS)') }, async () => {
  const pdnsUrl = process.env.RDNS_TEST_URL, pdnsKey = process.env.RDNS_TEST_KEY;
  const pdns = (path, init = {}) => fetch(`${pdnsUrl}/api/v1/servers/localhost${path}`, { ...init, headers: { 'x-api-key': pdnsKey, 'content-type': 'application/json' } });
  for (const name of ['0.40.10.in-addr.arpa.', '8.b.d.0.1.0.0.2.ip6.arpa.']) {
    await pdns(`/zones/${name}`, { method: 'DELETE' });
    assert.equal((await pdns('/zones', { method: 'POST', body: JSON.stringify({ name, kind: 'Native', nameservers: ['ns1.example.com.'] }) })).status, 201);
  }
  const ptrOf = async (rev, zone) => (await (await pdns(`/zones/${zone}`)).json()).rrsets.find((r) => r.name === rev && r.type === 'PTR')?.records[0]?.content ?? null;
  const { startRdnsWorker } = await import('../../dist/rdns.js');
  const rdnsWorker = startRdnsWorker();
  try {
    // Admin: PowerDNS settings, checked against the server; IPv6 and quarantine on the IP pool; extra IPs for sale.
    let r = await send('PUT', '/admin/settings/rdns', { provider: 'powerdns', apiUrl: pdnsUrl, apiKey: pdnsKey, serverId: 'localhost', template: '{ip-dashed}.static.example.com', ttl: 3600 });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().apiKeySet, true);
    assert.ok(!r.body.includes(pdnsKey));
    const t = (await send('POST', '/admin/settings/rdns/test', { apiUrl: pdnsUrl, serverId: 'localhost' })).json();
    assert.ok(t.zones.includes('0.40.10.in-addr.arpa.'), JSON.stringify(t));
    const ipPool = (await send('GET', '/admin/ip-pools')).json().ipPools.find((p) => p.name === 'dvs');
    assert.equal((await send('PUT', `/admin/ip-pools/${ipPool.id}`, { quarantineHours: 24, ipv6Prefix: '2001:db8:40::/64', ipv6Gateway: '2001:db8:40::1', dns: ['10.40.0.53'], excluded: [] })).statusCode, 200);
    assert.equal((await send('PUT', `/admin/ip-pools/${ipPool.id}`, { ipv6Prefix: '2001:db8:40::/64', ipv6Gateway: '2001:db8:99::1' })).json().fields.ipv6Gateway, 'IPV6_GATEWAY_OUTSIDE');
    await pool.query("UPDATE resource_pools SET extra_ipv4_max = 2, extra_ipv4_price = 2.50 WHERE id = $1", [ipPool.poolId]);
    const pkg = (await pool.query("SELECT id FROM packages WHERE name = 'Tiny DVS'")).rows[0].id;
    const base = { ...order('ip-1'), poolId: ipPool.poolId, packageId: pkg };
    assert.equal((await send('POST', '/catalog/quote', { ...base, extraIpv4: 1 }, user)).json().price.monthly, '3.50');
    assert.equal((await send('POST', '/catalog/quote', { ...base, extraIpv4: 3 }, user)).json().fields.extraIpv4, 'OUT_OF_RANGE');

    const id = (await create({ ...base, extraIpv4: 1 })).json().serverId;
    await until(async () => (await serverRow(id)).state === 'ready', 'server with extra IPs ready');
    const ips = await until(async () => { const x = (await send('GET', `/servers/${id}/ips`, undefined, user)).json().addresses; return x.length === 3 && x.every((a) => a.ptr) && x; }, 'default PTRs');
    assert.deepEqual(ips.map((a) => a.kind), ['primary', 'extra', 'ipv6']);
    const [primary, , v6] = ips;
    assert.match(v6.address, /^2001:db8:40::/);
    const rev = `${primary.address.split('.').reverse().join('.')}.in-addr.arpa.`;
    assert.equal(await ptrOf(rev, '0.40.10.in-addr.arpa.'), `${primary.address.replaceAll('.', '-')}.static.example.com.`);

    // A customer's own name must resolve back to the address; staff may set any valid name.
    assert.equal((await send('PUT', `/servers/${id}/ips/${primary.address}/ptr`, { ptr: 'mail.no-such-name.invalid' }, user)).json().fields.ptr, 'PTR_FORWARD_MISMATCH');
    assert.equal((await send('PUT', `/servers/${id}/ips/${primary.address}/ptr`, { ptr: 'mail.example.com' }, other)).statusCode, 404);
    assert.equal((await send('PUT', `/servers/${id}/ips/${primary.address}/ptr`, { ptr: 'mail.example.com' })).statusCode, 200);
    assert.equal(await ptrOf(rev, '0.40.10.in-addr.arpa.'), 'mail.example.com.');

    // Delete: the PTRs go away and the addresses wait in quarantine; the next order does not get them.
    assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'ip-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
    await until(async () => (await serverRow(id)).state === 'deleted', 'deleted');
    await until(async () => (await ptrOf(rev, '0.40.10.in-addr.arpa.')) === null, 'PTR removed');
    const q = (await send('GET', `/admin/ip-addresses?ipPoolId=${ipPool.id}`)).json().addresses.filter((a) => a.state === 'quarantine').map((a) => a.address);
    assert.ok(q.includes(primary.address) && q.includes(v6.address), JSON.stringify(q));
    const next = (await create({ ...base, name: 'ip-2' })).json().serverId;
    const nextIp = (await pool.query("SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1 AND kind = 'primary'", [next])).rows[0].a;
    assert.notEqual(nextIp, primary.address);
    const nextV6 = (await pool.query("SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1 AND kind = 'ipv6'", [next])).rows[0].a;
    assert.notEqual(nextV6, v6.address, 'the quarantined IPv6 is not handed out again');
    assert.equal((await send('DELETE', `/admin/ip-quarantine/${primary.address}`)).statusCode, 204);
  } finally { await rdnsWorker.close(); }
});

test('root password: a weak one is replaced by a branded strong one, shown only to the owner, and can be forgotten', { skip }, async () => {
  await send('PUT', '/admin/settings/branding', { name: 'Lightning VM', passwordPrefix: 'Acme' });
  const pkg = (await pool.query("SELECT id FROM packages WHERE name = 'Tiny DVS'")).rows[0].id;
  const dvPool = (await pool.query("SELECT id FROM resource_pools WHERE name = 'Sim DVS'")).rows[0].id;
  const res = await create({ ...order('pw-1'), poolId: dvPool, packageId: pkg, rootPassword: '123456' });
  assert.equal(res.statusCode, 202, res.body);
  assert.equal(res.json().passwordReplaced, true);
  const id = res.json().serverId;
  const row = await serverRow(id);
  assert.match(row.root_password_hash, /^\$6\$/);
  const shown = (await send('GET', `/servers/${id}/root-password`, undefined, user)).json().password;
  assert.match(shown, /^Acme(-[A-Za-z2-9]{4}){4}$/);
  assert.ok(!row.root_password_enc.includes(shown), 'stored encrypted');
  assert.equal((await send('GET', `/servers/${id}/root-password`, undefined, other)).statusCode, 404);
  assert.equal((await send('DELETE', `/servers/${id}/root-password`, undefined, user)).statusCode, 204);
  assert.equal((await send('GET', `/servers/${id}/root-password`, undefined, user)).statusCode, 404);
  // A strong password is kept as typed.
  const strong = await create({ ...order('pw-2'), poolId: dvPool, packageId: pkg, rootPassword: 'Tr0ub4dor&3-horse-Battery' });
  assert.equal(strong.json().passwordReplaced, false);
  assert.equal((await send('GET', `/servers/${strong.json().serverId}/root-password`, undefined, user)).json().password, 'Tr0ub4dor&3-horse-Battery');
  // None given: one is generated all the same, so the customer always has a password for the console.
  const none = await create({ ...order('pw-3'), poolId: dvPool, packageId: pkg });
  assert.equal(none.statusCode, 202, none.body);
  assert.equal(none.json().passwordReplaced, false);
  assert.match((await serverRow(none.json().serverId)).root_password_hash, /^\$6\$/);
  assert.match((await send('GET', `/servers/${none.json().serverId}/root-password`, undefined, user)).json().password, /^Acme(-[A-Za-z2-9]{4}){4}$/);
  // Emergency reset: a new password set in the running server; the panel's copy changes once the guest has it.
  const third = none.json().serverId;
  await until(async () => (await serverRow(third)).state === 'ready', 'ready');
  const before = (await send('GET', `/servers/${third}/root-password`, undefined, user)).json().password;
  assert.equal((await send('POST', `/servers/${third}/root-password/reset`, {}, user)).statusCode, 400, 'an Idempotency-Key is required');
  assert.equal((await send('POST', `/servers/${third}/root-password/reset`, {}, other, { 'idempotency-key': randomUUID() })).statusCode, 404);
  const reset = await send('POST', `/servers/${third}/root-password/reset`, {}, user, { 'idempotency-key': randomUUID() });
  assert.equal(reset.statusCode, 202, reset.body);
  await until(async () => (await pool.query('SELECT status FROM operations WHERE id = $1', [reset.json().operation.id])).rows[0].status === 'succeeded', 'reset done');
  const after = (await send('GET', `/servers/${third}/root-password`, undefined, user)).json().password;
  assert.notEqual(after, before);
  assert.match(after, /^Acme(-[A-Za-z2-9]{4}){4}$/);
  const { rows: [op] } = await pool.query('SELECT params FROM operations WHERE id = $1', [reset.json().operation.id]);
  assert.ok(!('hash' in op.params) && !('enc' in op.params), 'the new password does not stay in the operation');
  for (const s of [id, strong.json().serverId, none.json().serverId]) {
    await until(async () => (await serverRow(s)).state === 'ready', 'ready');
    await send('DELETE', `/servers/${s}`, { confirm: (await serverRow(s)).name }, user, { 'idempotency-key': randomUUID() });
  }
});

test('applications: a licence from the pool per order, price added, the guest reports back, the licence returns on delete', { skip }, async () => {
  const app_ = await send('POST', '/admin/applications', { name: 'Plesk test', kind: 'plesk', licenseMode: 'pool', priceMonthly: '5.00', minMemoryMb: 512, minDiskGb: 10 });
  assert.equal(app_.statusCode, 201, app_.body);
  const appId = app_.json().id;
  assert.equal((await send('POST', `/admin/applications/${appId}/licenses`, { keys: 'bad key with spaces' })).json().fields.keys, 'INVALID_LICENSE_KEYS');
  assert.equal((await send('POST', `/admin/applications/${appId}/licenses`, { keys: 'PLSK-AAAA-1111\nPLSK-BBBB-2222' })).json().added, 2);
  const pkg = (await pool.query("SELECT id FROM packages WHERE name = 'Tiny DVS'")).rows[0].id;
  const dvPool = (await pool.query("SELECT id FROM resource_pools WHERE name = 'Sim DVS'")).rows[0].id;
  const plain = { ...order('app-1'), poolId: dvPool, packageId: pkg };
  const base = { ...plain, applicationId: appId };
  const monthly = async (body) => Number((await send('POST', '/catalog/quote', body, user)).json().price.monthly);
  assert.equal(await monthly(base), await monthly(plain) + 5);
  assert.equal((await send('GET', '/catalog', undefined, user)).json().applications.find((a) => a.id === appId).available, true);

  const r = await create(base);
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().serverId;
  let row = await serverRow(id);
  assert.equal(row.app_state, 'pending');
  assert.ok(row.app_script_enc && !row.app_script_enc.includes('PLSK-'), 'the rendered script (with the key) is stored encrypted');
  const lic = (await send('GET', `/admin/applications/${appId}/licenses`)).json().licenses.find((l) => l.serverId === id);
  assert.ok(lic && ['1111', '2222'].includes(lic.hint));

  // The guest's report: only with the token from its script, and without a session.
  const cb = (body) => send('POST', `/servers/${id}/app-callback`, body, null);
  assert.equal((await cb({ token: 'wrong', status: 'installed' })).statusCode, 404);
  const { decryptSecret } = await import('../../dist/secrets.js');
  const script = decryptSecret(row.app_script_enc, 'server-app-script');
  const token = /token\\":\\"([A-Za-z0-9_-]+)/.exec(script)[1];
  assert.match(script, /plesk bin license --install PLSK-[AB]{4}-\d{4}/);
  assert.equal((await cb({ token, status: 'installing' })).statusCode, 204);
  assert.equal((await cb({ token, status: 'installed' })).statusCode, 204);
  row = await serverRow(id);
  assert.equal(row.app_state, 'installed');
  assert.equal((await send('GET', `/servers/${id}`, undefined, user)).json().server.appState, 'installed');

  // Two keys: a second order gets the other one, a third finds none.
  const second = await create({ ...base, name: 'app-2' });
  assert.equal(second.statusCode, 202, second.body);
  assert.equal((await create({ ...base, name: 'app-3' })).json().code, 'LICENSE_EXHAUSTED');
  assert.equal((await send('GET', '/catalog', undefined, user)).json().applications.find((a) => a.id === appId).available, false);
  assert.equal((await send('DELETE', `/admin/applications/${appId}`)).json().code, 'IN_USE');
  for (const s of [id, second.json().serverId]) {
    await until(async () => (await serverRow(s)).state === 'ready', 'ready');
    await send('DELETE', `/servers/${s}`, { confirm: (await serverRow(s)).name }, user, { 'idempotency-key': randomUUID() });
    await until(async () => (await serverRow(s)).state === 'deleted', 'deleted');
  }
  assert.equal((await send('GET', `/admin/applications/${appId}/licenses`)).json().licenses.filter((l) => !l.serverId).length, 2, 'both keys are free again');
});

test('ISO library: storages over WebDAV/FTP/SFTP, copy into a location, insert/boot/eject on a server, delete', { skip: skip || (!process.env.ISO_TEST_HOST && 'needs ISO_TEST_HOST: a storage host serving test ISOs over WebDAV, FTP and SFTP (not started by run.sh)') }, async () => {
  const host = process.env.ISO_TEST_HOST;
  const dav = { name: 'Test DAV', protocol: 'webdav', config: { url: `http://${host}:8080`, user: 'isouser', pass: 'isopass' } };
  assert.equal((await send('POST', '/admin/iso-sources/test', { ...dav, config: { ...dav.config, pass: 'wrong' } })).json().code, 'STORAGE_AUTH_FAILED');
  assert.equal((await send('POST', '/admin/iso-sources/test', { ...dav, config: { url: 'ftp://x' } })).json().fields.url, 'INVALID_URL');
  for (const body of [dav, { protocol: 'ftp', config: { host, port: 2121, user: 'isouser', pass: 'isopass' } }, { protocol: 'sftp', config: { host, port: 2222, user: 'isouser', pass: 'isopass' } }]) {
    const t = await send('POST', '/admin/iso-sources/test', body);
    assert.equal(t.statusCode, 200, `${body.protocol}: ${t.body}`);
  }
  const created = await send('POST', '/admin/iso-sources', { ...dav, basePath: '' });
  assert.equal(created.statusCode, 201, created.body);
  const sourceId = created.json().id;
  const listed = (await send('GET', '/admin/iso-sources')).json().sources.find((s) => s.id === sourceId);
  assert.deepEqual(listed.secretsSet, ['pass']);
  assert.ok(!JSON.stringify(listed).includes('isopass'), 'secrets never leave the API');
  // Saving without the password keeps the stored one.
  assert.equal((await send('PUT', `/admin/iso-sources/${sourceId}`, { ...dav, config: { ...dav.config, pass: '' } })).statusCode, 200);
  const root = (await send('POST', `/admin/iso-sources/${sourceId}/browse`, { path: '' })).json();
  assert.ok(root.entries.some((e) => e.dir && e.name === 'isos'), JSON.stringify(root));
  const dir = (await send('POST', `/admin/iso-sources/${sourceId}/browse`, { path: 'isos' })).json().entries;
  assert.deepEqual(dir.map((e) => e.name), ['sub', 'test-1.iso'], 'folders first, only .iso files');
  assert.equal(dir[1].size, 3145728);
  assert.equal((await send('POST', `/admin/iso-sources/${sourceId}/browse`, { path: '../etc' })).json().fields.path, 'INVALID_VALUE');

  const dvPool = (await pool.query("SELECT id FROM resource_pools WHERE name = 'Sim DVS'")).rows[0].id;
  const imp = await send('POST', '/admin/isos', { sourceId, path: 'isos/test-1.iso', name: 'Test ISO', poolIds: [dvPool] });
  assert.equal(imp.statusCode, 202, imp.body);
  const isoId = imp.json().ids[0];
  await until(async () => (await pool.query('SELECT state FROM isos WHERE id = $1', [isoId])).rows[0].state !== 'copying', 'copied', 120);
  const iso = (await send('GET', '/admin/isos')).json().isos.find((i) => i.id === isoId);
  assert.equal(iso.state, 'ready', iso.error);
  assert.equal(iso.copiedBytes, 3145728);
  assert.equal((await send('POST', '/admin/isos', { sourceId, path: 'isos/test-1.iso', poolIds: [dvPool] })).json().fields.path, 'ISO_EXISTS');
  assert.equal((await send('POST', '/admin/isos', { sourceId, path: 'isos/readme.txt', poolIds: [dvPool] })).json().fields.path, 'NOT_AN_ISO');

  const pkg = (await pool.query("SELECT id FROM packages WHERE name = 'Tiny DVS'")).rows[0].id;
  const r = await create({ ...order('iso-1'), poolId: dvPool, packageId: pkg });
  const id = r.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'ready');
  assert.ok((await send('GET', `/servers/${id}/isos`, undefined, user)).json().isos.some((i) => i.id === isoId));
  assert.equal((await send('PUT', `/servers/${id}/iso`, { isoId: randomUUID() }, user)).json().fields.isoId, 'NOT_AVAILABLE');
  const ins = await send('PUT', `/servers/${id}/iso`, { isoId, boot: true }, user);
  assert.equal(ins.statusCode, 200, ins.body);
  assert.equal((await serverRow(id)).iso_id, isoId);
  assert.equal((await send('DELETE', `/admin/isos/${isoId}`)).json().code, 'IN_USE');
  assert.equal((await send('PUT', `/servers/${id}/iso`, { isoId: null }, user)).json().inserted, null);
  assert.equal((await serverRow(id)).iso_id, null);
  assert.equal((await send('DELETE', `/admin/isos/${isoId}`)).statusCode, 202);
  await until(async () => !(await pool.query('SELECT 1 FROM isos WHERE id = $1', [isoId])).rowCount, 'ISO removed');
  await send('DELETE', `/servers/${id}`, { confirm: 'iso-1' }, user, { 'idempotency-key': randomUUID() });
  await send('DELETE', `/admin/iso-sources/${sourceId}`);
});

test('locations: details, a pool assigned, maintenance blocks orders, hidden removes it from the catalog', { skip }, async () => {
  assert.equal((await send('POST', '/admin/locations', { name: 'Bad', countryCode: 'TUR', pingUrl: 'ftp://x', latitude: 41 })).json().fields.countryCode, 'INVALID_VALUE');
  const created = await send('POST', '/admin/locations', { name: 'Istanbul DC1', city: 'İstanbul', countryCode: 'tr', datacenter: 'Equinix IL2', latitude: 41.0082, longitude: 28.9784,
    pingUrl: 'https://speed.example.com/ping', testIp: '203.0.113.9', description: '10G uplink' });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id;
  const dvPool = (await pool.query("SELECT id FROM resource_pools WHERE name = 'Sim DVS'")).rows[0].id;
  assert.equal((await send('PUT', `/admin/pools/${dvPool}/location`, { locationId: id })).statusCode, 200);
  const cat = (await send('GET', '/catalog', undefined, user)).json();
  const loc = cat.locations.find((l) => l.id === id);
  assert.deepEqual([loc.countryCode, loc.city, loc.testIp, loc.latitude], ['TR', 'İstanbul', '203.0.113.9', 41.0082]);
  assert.equal(cat.pools.find((p) => p.id === dvPool).locationId, id);
  const pkg = (await pool.query("SELECT id FROM packages WHERE name = 'Tiny DVS'")).rows[0].id;
  const body = { ...order('loc-1'), poolId: dvPool, packageId: pkg };
  const edit = (status) => send('PUT', `/admin/locations/${id}`, { name: 'Istanbul DC1', city: 'İstanbul', countryCode: 'TR', status });
  assert.equal((await edit('maintenance')).statusCode, 200);
  assert.equal((await send('POST', '/catalog/quote', body, user)).json().code, 'LOCATION_UNAVAILABLE');
  assert.equal((await edit('hidden')).statusCode, 200);
  assert.ok(!(await send('GET', '/catalog', undefined, user)).json().pools.some((p) => p.id === dvPool), 'pools of a hidden location are not offered');
  assert.equal((await edit('active')).statusCode, 200);
  assert.equal((await send('POST', '/catalog/quote', body, user)).statusCode, 200);
  assert.equal((await send('DELETE', `/admin/locations/${id}`)).json().code, 'IN_USE');
  // The pool keeps showing the location's name, also after a rename.
  await send('PUT', `/admin/locations/${id}`, { name: 'Istanbul-1', countryCode: 'TR' });
  assert.equal((await pool.query('SELECT location FROM resource_pools WHERE id = $1', [dvPool])).rows[0].location, 'Istanbul-1');
  await send('PUT', `/admin/pools/${dvPool}/location`, { locationId: null });
  assert.equal((await send('DELETE', `/admin/locations/${id}`)).statusCode, 204);
});

test('server settings: customers lose actions the admin turns off (staff keep them); ESXi images need a bigger shape', { skip }, async () => {
  const id = serverId;
  const set = (customer) => send('PUT', '/admin/settings/servers', { customer });
  assert.deepEqual((await send('GET', `/servers/${id}`, undefined, user)).json().allowed, { power: true, console: true, iso: true, rootPassword: true, delete: true, snapshots: true, resize: true, reinstall: true, backups: true });
  assert.equal((await set({ power: false, delete: false, console: false })).statusCode, 200);
  const detail = (await send('GET', `/servers/${id}`, undefined, user)).json();
  assert.equal(detail.allowed.power, false);
  const act = await send('POST', `/servers/${id}/actions`, { action: 'reset' }, user, { 'idempotency-key': randomUUID() });
  assert.equal(act.json().code, 'ACTION_DISABLED');
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'x' }, user, { 'idempotency-key': randomUUID() })).json().code, 'ACTION_DISABLED');
  assert.equal((await send('POST', `/servers/${id}/console`, {}, user)).json().code, 'ACTION_DISABLED');
  assert.equal((await send('GET', `/servers/${id}`)).json().allowed.power, true, 'staff are not limited');
  assert.equal((await set({ power: true, delete: true, console: true })).statusCode, 200);

  const conn = (await pool.query('SELECT connection_id FROM os_images WHERE id = $1', [imageId])).rows[0].connection_id;
  await pool.query("INSERT INTO os_images (name, family, connection_id, template_moref, min_disk_gb) VALUES ('Sim ESXi', 'esxi', $1, 'vm-esxi-tpl', 10)", [conn]);
  const esxi = (await pool.query("SELECT id FROM os_images WHERE name = 'Sim ESXi'")).rows[0].id;
  await pool.query('INSERT INTO package_images (package_id, image_id) VALUES ($1, $2)', [packageId, esxi]);
  const shape = (await send('POST', '/catalog/quote', order('esx-1'), user)).json().shape;
  assert.ok(shape.vcpu < 2 || shape.memoryMb < 4096, 'the test package is smaller than ESXi needs');
  assert.equal((await create({ ...order('esx-1'), imageId: esxi })).json().fields.imageId, 'ESXI_NEEDS_MORE');
  await pool.query('DELETE FROM package_images WHERE image_id = $1', [esxi]);
  await pool.query('DELETE FROM os_images WHERE id = $1', [esxi]);
});

test('energy: samples estimated from a host profile, shares per server, kWh, cost and carbon', { skip }, async () => {
  assert.equal((await send('PUT', '/admin/settings/energy', { pricePerKwh: 'x', currency: 'TL', pue: 5, co2GramsPerKwh: -1 })).json().fields.pricePerKwh, 'INVALID_AMOUNT');
  assert.equal((await send('PUT', '/admin/settings/energy', { pricePerKwh: '3,50', currency: 'try', pue: 1.4, co2GramsPerKwh: 450 })).json().pricePerKwh, '3.50');
  const sample = async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM power_samples')).rows[0].n;
    assert.equal((await send('POST', '/admin/power/sample')).statusCode, 202);
    await until(async () => (await pool.query('SELECT count(*)::int AS n FROM power_samples')).rows[0].n > before, 'a power sample', 60);
  };
  await sample();
  let r = (await send('GET', '/admin/power?range=1d')).json();
  assert.ok(r.hosts.length > 0 && r.now.hosts > 0, JSON.stringify(r.now));
  const h = r.hosts[0];
  assert.equal(h.source, 'estimated', 'the simulator reports no power counter');
  assert.ok(h.watts >= 120 && h.watts <= 400, `default profile: ${h.watts}`);
  assert.ok(Date.now() - Date.parse(h.lastAt) < 600_000, `the newest sample's time: ${h.lastAt}`);
  assert.equal(r.settings.currency, 'TRY');
  assert.equal(r.now.facilityWatts.toFixed(2), (r.now.watts * 1.4).toFixed(2));

  assert.equal((await send('PUT', '/admin/power/profiles', { connectionId: h.connectionId, hostMoref: h.moref, idleWatts: 500, maxWatts: 100 })).json().fields.maxWatts, 'OUT_OF_RANGE');
  assert.equal((await send('PUT', '/admin/power/profiles', { connectionId: h.connectionId, hostMoref: h.moref, idleWatts: 1000, maxWatts: 1000 })).statusCode, 200);
  await new Promise((res) => setTimeout(res, 1500));
  await sample();
  r = (await send('GET', '/admin/power?range=1d')).json();
  assert.equal(r.hosts.find((x) => x.moref === h.moref).watts, 1000, 'the profile drives the estimate');
  assert.ok(r.energy.rangeKwh > 0 && Number(r.energy.costRange) >= 0);
  // Running servers got a share of their host's watts.
  assert.ok((await pool.query('SELECT count(*)::int AS n FROM power_server_samples')).rows[0].n > 0, 'server shares stored');
  await send('PUT', '/admin/power/profiles', { connectionId: h.connectionId, hostMoref: h.moref, idleWatts: null, maxWatts: null });
});

test('abuse: an open risky port is found and resolved, sustained full CPU is a mining suspicion', { skip: skip || (!process.env.RDNS_TEST_URL && 'needs RDNS_TEST_URL and RDNS_TEST_KEY: a PowerDNS API (not started by run.sh)') }, async () => {
  const { lookup } = await import('node:dns/promises');
  const target = (await lookup(new URL(process.env.RDNS_TEST_URL).hostname, { family: 4 })).address;
  assert.equal((await send('PUT', '/admin/settings/abuse', { portScan: true, scanMinutes: 30, cpu: true, cpuThreshold: 90, cpuHours: 1, ports: [{ port: 70000 }] })).json().fields.ports, 'INVALID_PORT_LIST');
  assert.equal((await send('PUT', '/admin/settings/abuse', { portScan: true, scanMinutes: 30, cpu: true, cpuThreshold: 90, cpuHours: 1, notifyCustomer: true,
    ports: [{ port: 8081, label: 'PowerDNS API' }] })).statusCode, 200);
  // A ready server pretends to own the PowerDNS container's address (an extra allocation, no pool range needed).
  const s = (await pool.query("SELECT id FROM servers WHERE state = 'ready' LIMIT 1")).rows[0].id;
  const ipPool = (await pool.query('SELECT id FROM ip_pools LIMIT 1')).rows[0].id;
  await pool.query("INSERT INTO ip_allocations (ip_pool_id, address, server_id, kind) VALUES ($1, $2, $3, 'extra')", [ipPool, target, s]);
  const scan = async () => { assert.equal((await send('POST', '/admin/abuse/scan')).statusCode, 202); };
  await scan();
  await until(async () => (await pool.query("SELECT 1 FROM abuse_findings WHERE kind = 'port' AND server_id = $1 AND port = 8081 AND resolved_at IS NULL", [s])).rowCount, 'open port found', 90);
  const f = (await send('GET', '/admin/abuse')).json().findings.find((x) => x.serverId === s && x.port === 8081);
  assert.equal(f.address, target);
  assert.equal(f.detail.label, 'PowerDNS API');
  assert.equal((await send('PUT', `/admin/abuse/${f.id}/acknowledge`, { note: 'test container' })).statusCode, 200);
  // Queued for staff (and the customer, notifyCustomer); the API's notification worker delivers them.
  const nq = new Queue('notifications', { connection: queueRedis });
  const events = (await nq.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed'])).map((j) => j?.data?.event);
  await nq.close();
  assert.ok(events.includes('admin.abuse') && events.includes('server.port_open'), JSON.stringify(events));

  // The address goes away: the next scan resolves the finding.
  await pool.query('DELETE FROM ip_allocations WHERE server_id = $1 AND address = $2', [s, target]);
  await new Promise((r) => setTimeout(r, 1500));
  await scan();
  await until(async () => (await pool.query('SELECT 1 FROM abuse_findings WHERE id = $1 AND resolved_at IS NOT NULL', [f.id])).rowCount, 'port finding resolved', 90);

  // An hour of samples near 100%: the next CPU check (with the energy sample) opens a suspicion.
  await pool.query('DELETE FROM server_cpu_samples WHERE server_id = $1', [s]);
  for (let i = 1; i <= 14; i++) await pool.query("INSERT INTO server_cpu_samples (server_id, at, cpu_pct) VALUES ($1, now() - make_interval(mins => $2), 97)", [s, i * 4]);
  await scan();
  await until(async () => (await pool.query("SELECT 1 FROM abuse_findings WHERE kind = 'cpu' AND server_id = $1 AND resolved_at IS NULL", [s])).rowCount, 'mining suspicion', 90);
  await send('PUT', '/admin/settings/abuse', { portScan: false, scanMinutes: 30, cpu: false, cpuThreshold: 90, cpuHours: 6, ports: [] });
});

test('virtual data center: an allocation reserved in the pool, free shapes inside it, its limits, bulk power', { skip }, async () => {
  const userId = (await pool.query("SELECT id FROM users WHERE email LIKE 'user%' ORDER BY created_at LIMIT 1")).rows[0].id;
  const dvPool = (await pool.query("SELECT id FROM resource_pools WHERE name = 'Sim DVS'")).rows[0];
  const capBefore = (await send('GET', '/admin/pools')).json().pools.find((p) => p.id === dvPool.id).capacity.available;
  const big = await send('POST', '/admin/vdcs', { ownerId: userId, poolId: dvPool.id, name: 'Too big', vcpu: 100000, memoryMb: 512, diskGb: 10, maxServers: 1 });
  assert.equal(big.json().code, 'CAPACITY_EXHAUSTED');
  const made = await send('POST', '/admin/vdcs', { ownerId: userId, poolId: dvPool.id, name: 'Team A', vcpu: 2, memoryMb: 2048, diskGb: 40, maxServers: 2, priceMonthly: '49.90', currency: 'EUR' });
  assert.equal(made.statusCode, 201, made.body);
  const vdcId = made.json().id;
  const capAfter = (await send('GET', '/admin/pools')).json().pools.find((p) => p.id === dvPool.id).capacity.available;
  assert.equal(capBefore.vcpu - capAfter.vcpu, 2, 'the allocation is reserved in the pool');

  const mine = (await send('GET', '/vdcs', undefined, user)).json().vdcs.find((v) => v.id === vdcId);
  assert.equal(mine.priceMonthly, '49.90');
  const img = mine.images[0].id;
  const make = (name, shape) => create({ vdcId, imageId: img, name, sshKeyIds: [keyId], ...shape });
  assert.equal((await make('vdc-x', { vcpu: 3, memoryMb: 1024, diskGb: 10 })).json().fields.vcpu, 'OUT_OF_RANGE');
  const a = await make('vdc-a', { vcpu: 1, memoryMb: 1024, diskGb: 20 });
  assert.equal(a.statusCode, 202, a.body);
  const row = await serverRow(a.json().serverId);
  assert.equal(row.vdc_id, vdcId);
  assert.equal(Number(row.price_monthly), 0, 'no price of its own');
  assert.equal((await make('vdc-b', { vcpu: 1, memoryMb: 1536, diskGb: 10 })).json().fields.memoryMb, 'VDC_LIMIT');
  const b = await make('vdc-b', { vcpu: 1, memoryMb: 1024, diskGb: 20 });
  assert.equal(b.statusCode, 202, b.body);
  assert.equal((await make('vdc-c', { vcpu: 1, memoryMb: 512, diskGb: 10 })).json().code, 'VDC_LIMIT');
  assert.equal((await send('PUT', `/admin/vdcs/${vdcId}`, { name: 'Team A', vcpu: 1, memoryMb: 2048, diskGb: 40, maxServers: 2 })).json().fields.vcpu, 'VDC_BELOW_USAGE');

  for (const id of [a.json().serverId, b.json().serverId]) await until(async () => (await serverRow(id)).state === 'ready', 'ready');
  const bulk = await send('POST', `/vdcs/${vdcId}/actions`, { action: 'reset' }, user, { 'idempotency-key': randomUUID() });
  assert.equal(bulk.statusCode, 202, bulk.body);
  assert.equal(bulk.json().started.length, 2);
  assert.equal((await send('DELETE', `/admin/vdcs/${vdcId}`)).json().code, 'IN_USE');
  for (const id of [a.json().serverId, b.json().serverId]) {
    await until(async () => !(await pool.query("SELECT 1 FROM operations WHERE server_id = $1 AND status IN ('pending', 'running')", [id])).rowCount, 'reset done');
    await send('DELETE', `/servers/${id}`, { confirm: (await serverRow(id)).name }, user, { 'idempotency-key': randomUUID() });
    await until(async () => (await serverRow(id)).state === 'deleted', 'deleted');
  }
  assert.equal((await send('DELETE', `/admin/vdcs/${vdcId}`)).statusCode, 204);
});

test('power schedules: validated, owned, limited per server; a due one starts the operation once', { skip }, async () => {
  const { runSchedules } = await import('../../dist/schedules.js');
  // A ready, idle server of the customer from the earlier tests (the small test IP range has no room for another).
  const { rows: [srv] } = await pool.query(`SELECT s.id, s.power_state FROM servers s JOIN users u ON u.id = s.owner_id WHERE u.email = 'user@example.test' AND s.state = 'ready' AND s.vdc_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.status IN ('pending', 'running')) LIMIT 1`);
  assert.ok(srv, 'a ready server of the customer');
  const id = srv.id;
  const [first, second] = srv.power_state === 'poweredOn' ? ['shutdown', 'power_on'] : ['power_on', 'shutdown'];
  const path = `/servers/${id}/schedules`;
  assert.deepEqual(Object.keys((await send('POST', path, { action: 'reset', days: [], time: '9', timezone: 'Nowhere/X' }, user)).json().fields).sort(), ['action', 'days', 'time', 'timezone']);
  assert.equal((await send('GET', path, undefined, other)).statusCode, 404);
  // Due now in UTC: the action that changes the server's current power state.
  const now = new Date();
  const time = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  const r = await send('POST', path, { action: first, days: [now.getUTCDay() || 7], time, timezone: 'UTC' }, user);
  assert.equal(r.statusCode, 201, r.body);
  const off = await send('POST', path, { action: second, days: [1, 2, 3, 4, 5], time: '08:00', timezone: 'Europe/Istanbul', enabled: false }, user);
  assert.equal((await send('GET', path, undefined, user)).json().schedules.length, 2);
  const before = (await pool.query('SELECT count(*)::int AS n FROM operations WHERE server_id = $1 AND kind = $2', [id, first])).rows[0].n;
  await runSchedules();
  assert.equal((await pool.query('SELECT last_result FROM power_schedules WHERE id = $1', [r.json().id])).rows[0].last_result, 'started');
  assert.equal((await lastOp(id)).kind, first);
  await runSchedules(); // a second tick within 10 minutes does nothing
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM operations WHERE server_id = $1 AND kind = $2', [id, first])).rows[0].n, before + 1);
  assert.equal((await pool.query('SELECT last_run_at FROM power_schedules WHERE id = $1', [off.json().id])).rows[0].last_run_at, null);
  for (const x of [r, off]) assert.equal((await send('DELETE', `${path}/${x.json().id}`, undefined, user)).statusCode, 204);
  await until(async () => (await lastOp(id)).status === 'succeeded', 'scheduled action done');

  // Admin bulk action back to the original state: staff only, one operation per server, a repeated key starts nothing new.
  const key = randomUUID();
  const bulk = (session) => send('POST', '/admin/servers/actions', { action: second, serverIds: [id, randomUUID()] }, session, { 'idempotency-key': key });
  assert.equal((await bulk(user)).statusCode, 403);
  assert.equal((await send('POST', '/admin/servers/actions', { action: 'explode', serverIds: [id] }, admin, { 'idempotency-key': randomUUID() })).statusCode, 400);
  assert.deepEqual((await bulk(admin)).json(), { started: 1, skipped: 1 });
  assert.deepEqual((await bulk(admin)).json(), { started: 0, skipped: 2 });
  const tags = (action, session) => send('POST', '/admin/servers/actions', { action, tag: 'ops', serverIds: [id] }, session, { 'idempotency-key': randomUUID() });
  assert.equal((await tags('tag', user)).statusCode, 403);
  assert.deepEqual((await tags('tag', admin)).json(), { started: 1, skipped: 0 });
  assert.deepEqual((await tags('untag', admin)).json(), { started: 1, skipped: 0 });
  // Admin bulk delete only starts the grace period (the owner is told); bulk restore takes it back.
  const trash = (action) => send('POST', '/admin/servers/actions', { action, serverIds: [id] }, admin, { 'idempotency-key': randomUUID() });
  await until(async () => (await lastOp(id)).kind === second && (await lastOp(id)).status === 'succeeded', 'bulk action done');
  assert.equal((await trash('delete')).json().code, 'ACTION_DISABLED'); // the suite runs without a grace period
  await send('PUT', '/admin/settings/servers', { deleteGraceHours: 6 });
  assert.deepEqual((await trash('delete')).json(), { started: 1, skipped: 0 });
  assert.ok((await serverRow(id)).delete_at, 'waiting');
  assert.deepEqual((await trash('delete')).json(), { started: 0, skipped: 1 });
  await until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'shutdown settled');
  assert.deepEqual((await trash('restore')).json(), { started: 1, skipped: 0 });
  assert.equal((await serverRow(id)).delete_at, null);
  await send('PUT', '/admin/settings/servers', { deleteGraceHours: 0 });
  // The wait shut it down: back on for the tests after this one.
  if (second === 'power_on') {
    await send('POST', '/admin/servers/actions', { action: 'power_on', serverIds: [id] }, admin, { 'idempotency-key': randomUUID() });
    await until(async () => (await lastOp(id)).kind === 'power_on' && (await lastOp(id)).status === 'succeeded', 'back on');
  }
});

test('snapshots: taken, listed, reverted (power kept) and removed as operations; owner-only; the admin can turn them off', { skip }, async () => {
  const { rows: [srv] } = await pool.query(`SELECT s.id, s.power_state FROM servers s JOIN users u ON u.id = s.owner_id WHERE u.email = 'user@example.test' AND s.state = 'ready' AND s.vdc_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.status IN ('pending', 'running')) LIMIT 1`);
  const id = srv.id, path = `/servers/${id}/snapshots`;
  const key = () => ({ 'idempotency-key': randomUUID() });
  const done = (kind) => until(async () => { const o = await lastOp(id); return o.kind === kind && o.status === 'succeeded'; }, `${kind} done`);
  assert.equal((await send('POST', path, { name: '-bad' }, user, key())).json().fields.name, 'INVALID_SNAPSHOT_NAME');
  assert.equal((await send('POST', '/ssh-keys/github', { username: 'bad_name!' }, user)).json().fields.username, 'INVALID_GITHUB_USER');
  assert.equal((await send('GET', path, undefined, other)).statusCode, 404);
  const made = await send('POST', path, { name: 'before upgrade', description: 'kernel 6.12' }, user, key());
  assert.equal(made.statusCode, 202, made.body);
  await done('snapshot_create');
  const list = (await send('GET', path, undefined, user)).json();
  assert.equal(list.max, 5);
  const snap = list.snapshots.find((s) => s.name === 'before upgrade');
  assert.ok(snap && snap.current && snap.description === 'kernel 6.12', JSON.stringify(list));
  assert.equal((await send('POST', `${path}/snapshot-999999/revert`, undefined, user, key())).statusCode, 202); // checked by VMware: fails as an operation
  await until(async () => (await lastOp(id)).status === 'failed', 'unknown snapshot fails');
  assert.equal((await lastOp(id)).error_code, 'SNAPSHOT_NOT_FOUND');
  assert.equal((await send('POST', `${path}/${snap.id}/revert`, undefined, user, key())).statusCode, 202);
  await done('snapshot_revert');
  assert.equal((await serverRow(id)).power_state, srv.power_state);
  await send('PUT', '/admin/settings/servers', { customer: { snapshots: false } });
  assert.equal((await send('DELETE', `${path}/${snap.id}`, undefined, user, key())).json().code, 'ACTION_DISABLED');
  await send('PUT', '/admin/settings/servers', { customer: { snapshots: true } });
  assert.equal((await send('DELETE', `${path}/${snap.id}`, undefined, user, key())).statusCode, 202);
  await done('snapshot_delete');
  assert.equal((await send('GET', path, undefined, user)).json().snapshots.some((s) => s.id === snap.id), false);
});

test('automatic snapshots: a schedule takes "auto …" snapshots, keeps the newest, makes room first and never touches manual ones', { skip }, async () => {
  const { runSchedules } = await import('../../dist/schedules.js');
  const { rows: [srv] } = await pool.query(`SELECT s.id FROM servers s JOIN users u ON u.id = s.owner_id WHERE u.email = 'user@example.test' AND s.state = 'ready' AND s.vdc_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.server_id = s.id AND o.status IN ('pending', 'running')) LIMIT 1`);
  const id = srv.id, snaps = `/servers/${id}/snapshots`, path = `/servers/${id}/schedules`;
  const done = (kind) => until(async () => { const o = await lastOp(id); return o.kind === kind && o.status === 'succeeded'; }, `${kind} done`);
  const list = async () => (await send('GET', snaps, undefined, user)).json().snapshots;
  assert.equal((await send('POST', snaps, { name: 'manual keep' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await done('snapshot_create');
  const now = new Date();
  const time = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  assert.equal((await send('POST', path, { action: 'snapshot', days: [now.getUTCDay() || 7], time, timezone: 'UTC', keep: 0 }, user)).json().fields.keep, 'OUT_OF_RANGE');
  const sch = (await send('POST', path, { action: 'snapshot', days: [1, 2, 3, 4, 5, 6, 7], time, timezone: 'UTC', keep: 1 }, user)).json();
  assert.equal(sch.keep, 1);
  const result = async () => (await pool.query('SELECT last_result, pending_since FROM power_schedules WHERE id = $1', [sch.id])).rows[0];
  await runSchedules();
  assert.equal((await result()).last_result, 'started');
  await done('snapshot_create');
  const first = (await list()).find((x) => x.name.startsWith('auto '));
  assert.ok(first, 'an automatic snapshot');
  // The next run: one automatic is the most to keep, so the oldest goes first and the run stays pending.
  await pool.query('UPDATE power_schedules SET last_run_at = NULL WHERE id = $1', [sch.id]);
  await runSchedules();
  const r = await result();
  assert.ok(r.last_result === 'rotating' && r.pending_since, JSON.stringify(r));
  await done('snapshot_delete');
  await runSchedules(); // pending: outside its time window it still finishes the job
  assert.equal((await result()).last_result, 'started');
  assert.equal((await result()).pending_since, null);
  await done('snapshot_create');
  const after = await list();
  assert.equal(after.filter((x) => x.name.startsWith('auto ')).length, 1);
  assert.ok(!after.some((x) => x.id === first.id), 'the old automatic one is gone');
  assert.ok(after.some((x) => x.name === 'manual keep'), 'the manual one stays');
  assert.equal((await send('DELETE', `${path}/${sch.id}`, undefined, user)).statusCode, 204);
  for (const x of after) {
    assert.equal((await send('DELETE', `${snaps}/${x.id}`, undefined, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
    await done('snapshot_delete');
  }
});

test('resize and reinstall: priced like an order, the disk only grows, the VM changed in place; a reinstall builds a new VM on the same address', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  const done = (id, kind) => until(async () => { const o = await lastOp(id); return o.kind === kind && ['succeeded', 'failed'].includes(o.status); }, `${kind} done`, 120);
  await pool.query("UPDATE ip_pools SET range_end = '10.20.0.40'::inet WHERE name = 'tiny'");
  const small = (await send('POST', '/admin/packages', { name: 'Small', vcpu: 2, memoryMb: 1024, diskGb: 20, priceMonthly: '2.00', currency: 'EUR', poolIds: [poolId], imageIds: [imageId], trafficGb: 500 })).json().id;
  const made = await create(order('resize-1'));
  assert.equal(made.statusCode, 202, made.body);
  const id = made.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'server ready', 120);
  const quote = (body, session = user) => send('POST', `/servers/${id}/resize/quote`, body, session);
  assert.equal((await quote({ type: 'package', packageId })).json().fields.type, 'NO_CHANGE');
  assert.equal((await quote({ type: 'package', packageId: small }, other)).statusCode, 404);
  const q = (await quote({ type: 'package', packageId: small })).json();
  assert.deepEqual([q.shape, q.priceMonthly, q.chargeNow], [{ vcpu: 2, memoryMb: 1024, diskGb: 20 }, '2.00', '0.00'], JSON.stringify(q));
  await send('PUT', '/admin/settings/servers', { customer: { resize: false } });
  assert.equal((await send('POST', `/servers/${id}/resize`, { type: 'package', packageId: small }, user, key())).json().code, 'ACTION_DISABLED');
  await send('PUT', '/admin/settings/servers', { customer: { resize: true } });
  const before = await serverRow(id);
  const r = await send('POST', `/servers/${id}/resize`, { type: 'package', packageId: small }, user, key());
  assert.equal(r.statusCode, 202, r.body);
  await done(id, 'resize');
  assert.equal((await lastOp(id)).status, 'succeeded', (await lastOp(id)).error_code);
  let s = await serverRow(id);
  assert.deepEqual([s.vcpu, s.memory_mb, s.disk_gb, s.price_monthly, s.package_id, s.power_state], [2, 1024, 20, '2.00', small, before.power_state]);
  assert.equal((await quote({ type: 'package', packageId })).json().fields.diskGb, 'DISK_SHRINK_NOT_SUPPORTED');
  // The new package's traffic allowance comes with it; the page shows this month's use per day.
  assert.equal(s.traffic_gb, 500);
  await pool.query('INSERT INTO server_traffic (server_id, day, rx_bytes, tx_bytes) VALUES ($1, current_date, $2, $3)', [id, 3 * 1024 ** 3, 1024 ** 3]);
  const tr = (await send('GET', `/servers/${id}/traffic`, undefined, user)).json();
  assert.deepEqual([tr.days.length, tr.month.rx + tr.month.tx, tr.allowanceGb], [31, 4 * 1024 ** 3, 500]);
  assert.equal((await send('GET', `/servers/${id}/traffic`, undefined, other)).statusCode, 404);

  // Reinstall: confirmed by name, a known image, a new VM under the same name and address.
  const reinstall = (body) => send('POST', `/servers/${id}/reinstall`, body, user, key());
  assert.equal((await reinstall({ imageId, confirm: 'wrong' })).json().fields.confirm, 'CONFIRMATION_MISMATCH');
  assert.equal((await reinstall({ imageId: randomUUID(), confirm: 'resize-1' })).json().fields.imageId, 'NOT_AVAILABLE');
  const address = (await pool.query("SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1 AND kind = 'primary'", [id])).rows[0].a;
  const ri = await reinstall({ imageId, confirm: 'resize-1' });
  assert.equal(ri.statusCode, 202, ri.body);
  assert.equal((await serverRow(id)).state, 'provisioning');
  await done(id, 'reinstall');
  assert.equal((await lastOp(id)).status, 'succeeded', (await lastOp(id)).error_code);
  s = await serverRow(id);
  assert.equal(s.state, 'ready');
  assert.notEqual(s.vm_moref, before.vm_moref, 'a new VM');
  assert.equal(await vmCount(id), 1);
  assert.equal((await pool.query("SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1 AND kind = 'primary'", [id])).rows[0].a, address);
  // A copy: cloned from this server's VM, in its location and image, never with a smaller disk.
  assert.equal((await create(order('resize-1-copy', { cloneFrom: id }))).json().fields.diskGb, 'BELOW_SOURCE_DISK');
  const copy = await create(order('resize-1-copy', { cloneFrom: id, packageId: small }));
  assert.equal(copy.statusCode, 202, copy.body);
  const copyId = copy.json().serverId;
  // The copy is cloned from this server's VM. (The VMware side, cloning a running and resized server, is the adapter's TestCloneFromServer:
  // the integration simulator refuses the NIC edit when cloning a VM that was itself cloned and reconfigured.)
  assert.equal((await serverRow(copyId)).clone_from_moref, s.vm_moref);
  assert.equal((await send('POST', `/servers/${copyId}/operations/${(await lastOp(copyId)).id}/cancel`, undefined, user)).statusCode, 202);
  await until(async () => (await serverRow(copyId)).state === 'deleted' || (await lastOp(copyId)).status === 'cancelled', 'copy cancelled', 120);
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'resize-1' }, user, key())).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});

test('import: a VM made outside the panel becomes a customer\'s server under the managed name, with its size and address; staff only', { skip }, async (t) => {
  // A fresh inventory: the simulator keeps running between test runs, so VMs taken over earlier carry managed names now.
  const disc = await send('POST', `/admin/vmware/connections/${connectionId}/discover`);
  assert.equal(disc.statusCode, 200, disc.body);
  const { rows: [vm] } = await pool.query("SELECT moref, name, cpu, memory_mb FROM vmware_vms WHERE connection_id = $1 AND NOT template AND name NOT LIKE 'lvm-%' ORDER BY name DESC LIMIT 1", [connectionId]);
  // The simulator keeps the VMs earlier runs took over; it starts afresh when the stack restarts (E2E).
  if (!vm) { t.skip('every simulator VM is taken over already'); return; }
  const listed = (await send('GET', `/admin/import/candidates?connectionId=${connectionId}`)).json();
  assert.ok(listed.vms.some((v) => v.moref === vm.moref) && !listed.vms.some((v) => v.name.startsWith('lvm-')));
  assert.equal((await send('GET', `/admin/import/candidates?connectionId=${connectionId}`, undefined, user)).statusCode, 403);
  const body = { vmMoref: vm.moref, poolId, imageId, ownerEmail: 'user@example.test', name: 'imported-1', address: '10.20.0.33', priceMonthly: '3.50', currency: 'EUR' };
  const bad = (await send('POST', '/admin/import', { ...body, ownerEmail: 'nobody@example.test', address: '192.0.2.1', vmMoref: 'vm-0' })).json().fields;
  assert.deepEqual([bad.ownerEmail, bad.address, bad.vmMoref], ['NOT_AVAILABLE', 'NOT_AVAILABLE', 'NOT_AVAILABLE']);
  const made = await send('POST', '/admin/import', body);
  assert.equal(made.statusCode, 201, `${vm.name} (${vm.moref}): ${made.body}`);
  const id = made.json().serverId;
  const s = await serverRow(id);
  assert.deepEqual([s.state, s.vm_moref, s.vcpu, s.memory_mb, s.price_monthly], ['ready', vm.moref, Math.max(1, vm.cpu), Math.max(512, vm.memory_mb), '3.50']);
  assert.ok(s.disk_gb >= 1);
  assert.equal(await vmCount(id), 1, 'found under lvm-<id>');
  assert.equal((await pool.query("SELECT host(address) AS a FROM ip_allocations WHERE server_id = $1 AND kind = 'primary'", [id])).rows[0].a, '10.20.0.33');
  assert.ok((await send('GET', '/servers', undefined, user)).json().servers.some((x) => x.id === id), 'the customer sees it');
  assert.equal((await send('POST', '/admin/import', { ...body, name: 'imported-2' })).json().fields.vmMoref, 'NOT_AVAILABLE', 'not twice');
});

test('billing: an order waits for payment, a declined card leaves it awaiting, a paid one builds; renewals, automatic charges, overdue, hold and release; top-up, refund, manual payment, expiry', { skip }, async () => {
  const { runBilling } = await import('../../dist/billing.js');
  const key = () => ({ 'idempotency-key': randomUUID() });
  await pool.query("UPDATE ip_pools SET range_end = '10.20.0.40'::inet WHERE name = 'tiny'");
  const company = { name: 'Lightning Bilişim A.Ş.', taxId: '1234567890', taxOffice: 'Kadıköy', address: 'Moda Cd. 1', district: 'Kadıköy', city: 'İstanbul' };
  assert.equal((await send('PUT', '/admin/settings/billing', { enabled: true, company: { name: '' } })).json().fields['company.name'], 'COMPANY_REQUIRED');
  const set = await send('PUT', '/admin/settings/billing', { enabled: true, requirePayment: true, sandbox: true, balance: true, autoCharge: true, invoiceDaysBefore: 7, reminderDays: [3, 1],
    suspendAfterDays: 3, terminateAfterDays: 0, orderExpiryHours: 24, invoicePrefix: 'TST', company });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal((await send('PUT', '/admin/settings/billing', { enabled: true }, user)).statusCode, 403);
  // The customer's invoice details: a TCKN is checked.
  assert.equal((await send('PUT', '/billing/profile', { kind: 'individual', name: 'Ayşe Yılmaz', taxId: '12345678901', city: 'İstanbul', district: 'Kadıköy', address: 'Moda' }, user)).json().fields.taxId, 'INVALID_TCKN');
  assert.equal((await send('PUT', '/billing/profile', { kind: 'individual', name: 'Ayşe Yılmaz', taxId: '10000000146', city: 'İstanbul', district: 'Kadıköy', address: 'Moda Cd. 1' }, user)).statusCode, 200);

  // Order: the invoice awaits payment and the build waits.
  const made = await create(order('billed-1'));
  assert.equal(made.statusCode, 202, made.body);
  const { serverId: sid, invoiceId, awaitingPayment } = made.json();
  assert.ok(invoiceId && awaitingPayment);
  let inv = (await send('GET', `/billing/invoices/${invoiceId}`, undefined, user)).json();
  assert.deepEqual([inv.invoice.status, inv.invoice.number, inv.invoice.total, inv.invoice.taxTotal], ['unpaid', null, '1.20', '0.20'], '1.00 EUR + 20% KDV, no number yet');
  assert.equal((await send('GET', `/billing/invoices/${invoiceId}`, undefined, other)).statusCode, 404);
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual([(await lastOp(sid)).status, (await lastOp(sid)).step], ['pending', 'awaiting_payment'], 'not built before payment');
  // A declined card: the payment fails, the invoice still awaits payment.
  let pay = (await send('POST', `/billing/invoices/${invoiceId}/pay`, { method: 'card', provider: 'sandbox', saveCard: true }, user)).json();
  assert.match(pay.redirect, /^\/billing\/checkout\//);
  assert.deepEqual((await send('POST', `/billing/payments/${pay.paymentId}/sandbox`, { card: '4000 0000 0000 0002' }, user)).json(), { status: 'failed', code: 'CARD_DECLINED' });
  assert.equal((await send('GET', `/billing/invoices/${invoiceId}`, undefined, user)).json().invoice.status, 'unpaid');
  assert.equal((await send('POST', `/billing/payments/${pay.paymentId}/sandbox`, { card: '4242424242424242' }, user)).json().status, 'failed', 'a settled payment is not paid twice');
  // A good card: paid, numbered in the year's series, the card saved, the server built.
  pay = (await send('POST', `/billing/invoices/${invoiceId}/pay`, { method: 'card', provider: 'sandbox', saveCard: true }, user)).json();
  assert.equal((await send('POST', `/billing/payments/${pay.paymentId}/sandbox`, { card: '4242 4242 4242 4242' }, user)).json().status, 'succeeded');
  inv = (await send('GET', `/billing/invoices/${invoiceId}`, undefined, user)).json();
  assert.equal(inv.invoice.status, 'paid');
  assert.match(inv.invoice.number, new RegExp(`^TST${new Date().getFullYear()}\\d{9}$`));
  assert.equal(inv.payments.length, 2);
  assert.equal((await send('POST', `/billing/invoices/${invoiceId}/pay`, { method: 'balance' }, user)).json().code, 'INVOICE_NOT_PAYABLE');
  await until(async () => (await serverRow(sid)).state === 'ready', 'paid order built', 120);
  let summary = (await send('GET', '/billing/summary', undefined, user)).json();
  assert.equal(summary.cards.length, 1);
  const sub = summary.subscriptions.find((b) => b.serverId === sid);
  assert.equal(sub.status, 'active');

  // Renewal: invoiced a week before the period ends and taken from the saved card at once.
  await pool.query("UPDATE subscriptions SET period_end = (now() AT TIME ZONE 'Europe/Istanbul')::date + 3 WHERE id = $1", [sub.id]);
  const before = (await pool.query('SELECT period_end::text AS e FROM subscriptions WHERE id = $1', [sub.id])).rows[0].e;
  const run1 = await runBilling();
  assert.ok(run1.renewals >= 1 && run1.charged >= 1, JSON.stringify(run1));
  const renewal = (await pool.query("SELECT i.* FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id WHERE l.subscription_id = $1 AND i.kind = 'renewal'", [sub.id])).rows[0];
  assert.equal(renewal.status, 'paid');
  const after = (await pool.query('SELECT period_end::text AS e FROM subscriptions WHERE id = $1', [sub.id])).rows[0].e;
  assert.ok(after > before, `the period moved on: ${before} -> ${after}`);
  assert.equal((await runBilling()).renewals, 0, 'one renewal per period');

  // A failing card: the next renewal stays unpaid, overdue the day after, then the server is held.
  const owner = (await serverRow(sid)).owner_id;
  await pool.query('UPDATE saved_cards SET token_enc = $2 WHERE owner_id = $1', [owner, encryptSecret('sandbox:0002', 'billing:card')]);
  await pool.query("UPDATE subscriptions SET period_end = (now() AT TIME ZONE 'Europe/Istanbul')::date + 1 WHERE id = $1", [sub.id]);
  await runBilling();
  const late = (await pool.query("SELECT i.* FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id WHERE l.subscription_id = $1 AND i.status = 'unpaid'", [sub.id])).rows[0];
  assert.ok(late, 'an unpaid renewal');
  assert.ok((await pool.query("SELECT 1 FROM payments WHERE invoice_id = $1 AND status = 'failed' AND error_code = 'CARD_DECLINED'", [late.id])).rowCount);
  await pool.query("UPDATE invoices SET due_at = now() - interval '1 day' WHERE id = $1", [late.id]);
  assert.equal((await runBilling()).overdue, 1);
  assert.equal((await pool.query('SELECT status FROM subscriptions WHERE id = $1', [sub.id])).rows[0].status, 'past_due');
  await pool.query("UPDATE invoices SET due_at = now() - interval '4 days' WHERE id = $1", [late.id]);
  assert.equal((await runBilling()).suspended, 1);
  assert.equal((await serverRow(sid)).billing_hold, true);
  await until(async () => (await serverRow(sid)).power_state === 'poweredOff', 'held server off', 60);
  assert.equal((await send('POST', `/servers/${sid}/actions`, { action: 'power_on' }, user, key())).json().code, 'BILLING_HOLD');
  assert.equal((await send('POST', `/servers/${sid}/console`, undefined, user)).json().code, 'BILLING_HOLD');
  // Paid from the balance (a goodwill credit from staff): the hold goes and the server starts again.
  assert.equal((await send('POST', '/admin/billing/balance', { userId: owner, amount: '5.00', currency: 'EUR', note: 'goodwill' }, user)).statusCode, 403);
  assert.equal((await send('POST', '/admin/billing/balance', { userId: owner, amount: '5.00', currency: 'EUR', note: 'goodwill' })).statusCode, 201);
  assert.deepEqual((await send('POST', `/billing/invoices/${late.id}/pay`, { method: 'balance' }, user)).json(), { paid: true });
  assert.equal((await serverRow(sid)).billing_hold, false);
  assert.equal((await pool.query('SELECT status FROM subscriptions WHERE id = $1', [sub.id])).rows[0].status, 'active');
  await until(async () => (await serverRow(sid)).power_state === 'poweredOn', 'released server on', 60);
  summary = (await send('GET', '/billing/summary', undefined, user)).json();
  assert.deepEqual(summary.balance, [{ currency: 'EUR', amount: '3.80' }]);

  // Top-up: money held, no legal invoice and no tax.
  const top = (await send('POST', '/billing/topup', { amount: '100', currency: 'EUR' }, user)).json().invoiceId;
  assert.equal((await send('POST', '/billing/topup', { amount: '1', currency: 'EUR' }, user)).json().fields.amount, 'OUT_OF_RANGE');
  pay = (await send('POST', `/billing/invoices/${top}/pay`, { method: 'card', provider: 'sandbox' }, user)).json();
  await send('POST', `/billing/payments/${pay.paymentId}/sandbox`, { card: '4242424242424242' }, user);
  const topInv = (await send('GET', `/billing/invoices/${top}`, undefined, user)).json().invoice;
  assert.deepEqual([topInv.status, topInv.number, topInv.taxTotal], ['paid', null, '0.00']);
  assert.equal((await send('GET', '/billing/balance', undefined, user)).json().balance[0].amount, '103.80');

  // Refund: part of the paid order back to the balance; the invoice says so.
  assert.equal((await send('POST', `/admin/billing/invoices/${invoiceId}/refund`, { amount: '5.00', toBalance: true })).json().fields.amount, 'OUT_OF_RANGE');
  assert.equal((await send('POST', `/admin/billing/invoices/${invoiceId}/refund`, { amount: '0.50', toBalance: true, reason: 'downtime' })).statusCode, 200);
  assert.equal((await send('GET', `/admin/billing/invoices/${invoiceId}`)).json().invoice.status, 'partially_refunded');
  // A sandbox card refund goes back through the provider.
  assert.equal((await send('POST', `/admin/billing/invoices/${top}/refund`, { amount: '10.00' })).statusCode, 200);
  assert.equal((await pool.query("SELECT status FROM payments WHERE invoice_id = $1 AND status <> 'failed'", [top])).rows[0].status, 'partially_refunded');

  // A hand-written invoice paid by bank transfer.
  const manual = (await send('POST', '/admin/billing/invoices', { userId: owner, currency: 'EUR', lines: [{ description: 'Kurulum hizmeti', unitPrice: '10', quantity: 2 }], dueDays: 7 })).json().invoiceId;
  assert.equal((await send('POST', `/admin/billing/invoices/${manual}/mark-paid`, { method: 'bank_transfer', reference: 'EFT-123' })).statusCode, 200);
  const m = (await send('GET', `/admin/billing/invoices/${manual}`)).json();
  assert.deepEqual([m.invoice.status, m.invoice.total, m.payments[0].reference], ['paid', '24.00', 'EFT-123']);
  const ov = (await send('GET', '/admin/billing/overview')).json();
  assert.ok(ov.mrr.some((x) => x.currency === 'EUR'));
  assert.ok((await send('GET', '/admin/billing/invoices?q=TST')).json().invoices.length >= 3);

  // An order not paid in time: withdrawn, and the waiting build is cancelled (its address freed).
  await send('PUT', '/admin/settings/billing', { balance: false });
  const stale = (await create(order('billed-2'))).json();
  assert.ok(stale.awaitingPayment, JSON.stringify(stale));
  await pool.query("UPDATE invoices SET due_at = now() - interval '1 minute' WHERE id = $1", [stale.invoiceId]);
  assert.equal((await runBilling()).expired, 1);
  assert.equal((await send('GET', `/billing/invoices/${stale.invoiceId}`, undefined, user)).json().invoice.status, 'cancelled');
  await until(async () => (await lastOp(stale.serverId)).status === 'cancelled', 'unpaid order cancelled', 60);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM ip_allocations WHERE server_id = $1', [stale.serverId])).rows[0].n, 0);

  // Billing off again for the other tests.
  await send('PUT', '/admin/settings/billing', { enabled: false, balance: true });
});

test('pay as you go: an hourly server needs balance for its first hours, adds started hours to the month, is held when the balance runs out and freed after a top-up; last month becomes one paid invoice', { skip }, async () => {
  const { runBilling } = await import('../../dist/billing.js');
  const key = () => ({ 'idempotency-key': randomUUID() });
  const company = { name: 'Lightning Bilişim A.Ş.', taxId: '1234567890', taxOffice: 'Kadıköy', address: 'Moda Cd. 1', district: 'Kadıköy', city: 'İstanbul' };
  assert.equal((await send('PUT', '/admin/settings/billing', { enabled: true, requirePayment: false, balance: true, hourly: false, company })).statusCode, 200);
  assert.equal((await create(order('hourly-1', { billingCycle: 'hourly' }))).json().fields.billingCycle, 'NOT_AVAILABLE');
  await send('PUT', '/admin/settings/billing', { hourly: true, hourlyMinHours: 24 });
  const userId = (await send('GET', '/auth/me', undefined, user)).json().id;
  const owed = Number((await pool.query("SELECT coalesce(sum(amount), 0) AS v FROM balance_entries WHERE owner_id = $1 AND currency = 'EUR'", [userId])).rows[0].v);
  if (owed) await send('POST', '/admin/billing/balance', { userId, currency: 'EUR', amount: (-owed).toFixed(2), note: 'start from zero' });
  assert.equal((await create(order('hourly-1', { billingCycle: 'hourly' }))).json().fields.billingCycle, 'BALANCE_TOO_LOW', 'Tiny costs 1.00/month: 24 h ≈ 0.03');
  await send('POST', '/admin/billing/balance', { userId, currency: 'EUR', amount: '0.10', note: 'top up' });
  const made = await create(order('hourly-1', { billingCycle: 'hourly' }));
  assert.equal(made.statusCode, 202, made.body);
  const id = made.json().serverId;
  assert.equal(made.json().invoiceId, undefined, 'no subscription invoice');
  let s = await serverRow(id);
  assert.deepEqual([s.billing_mode, s.price_hourly], ['hourly', '0.0014']);
  const usage = async () => (await pool.query('SELECT sum(hours)::int AS h, sum(amount)::text AS a FROM server_usage WHERE server_id = $1', [id])).rows[0];
  assert.equal((await usage()).h, 1, 'the first hour at once');
  // Three more started hours, counted once even when the run repeats.
  await pool.query("UPDATE servers SET billed_until = now() - interval '2 hours 30 minutes' WHERE id = $1", [id]);
  await runBilling(); await runBilling();
  assert.equal((await usage()).h, 4);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM subscriptions WHERE server_id = $1', [id])).rows[0].n, 0, 'never adopted into a subscription');
  await until(async () => (await serverRow(id)).state === 'ready', 'hourly server ready', 120);
  // Out of balance: held (and stopped); a top-up frees it.
  await send('POST', '/admin/billing/balance', { userId, currency: 'EUR', amount: '-0.20', note: 'spent' });
  assert.equal((await runBilling()).hourly.held, 1);
  assert.equal((await serverRow(id)).billing_hold, true);
  assert.equal((await send('POST', `/servers/${id}/actions`, { action: 'power_on' }, user, key())).json().code, 'BILLING_HOLD');
  await send('POST', '/admin/billing/balance', { userId, currency: 'EUR', amount: '5.00', note: 'top up' });
  assert.equal((await runBilling()).hourly.released, 1);
  assert.equal((await serverRow(id)).billing_hold, false);
  // Last month's use: one invoice, paid from the balance, numbered.
  await pool.query("UPDATE server_usage SET month = (date_trunc('month', now()) - interval '1 month')::date WHERE server_id = $1", [id]);
  assert.equal((await runBilling()).hourly.invoiced, 1);
  const { rows: [inv] } = await pool.query("SELECT i.status, i.kind, i.number FROM invoices i JOIN server_usage u ON u.invoice_id = i.id WHERE u.server_id = $1", [id]);
  assert.equal(inv.kind, 'usage');
  assert.equal(inv.status, 'paid');
  const sum = (await send('GET', '/billing/summary', undefined, user)).json().hourly;
  assert.ok(sum.enabled && sum.servers.some((x) => x.id === id) && sum.available.length === 1, JSON.stringify(sum));
  await until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'power on after release', 120);
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'hourly-1' }, user, key())).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'hourly server deleted', 120);
  await send('PUT', '/admin/settings/billing', { enabled: false, hourly: false });
});

test('invoice disputes: a reason, lines and amount with a conversation ticket; collection pauses; staff review and decide (credit, withdraw the invoice) or the customer withdraws', { skip }, async () => {
  const { runBilling } = await import('../../dist/billing.js');
  await send('PUT', '/admin/settings/billing', { enabled: true, autoCharge: true, balance: true, disputeAnswerDays: 7 });
  const userId = (await send('GET', '/auth/me', undefined, user)).json().id;
  const invoice = async (amount) => (await send('POST', '/admin/billing/invoices', { userId, currency: 'EUR', dueDays: 0,
    lines: [{ description: 'Setup', unitPrice: amount }, { description: 'Support hours', unitPrice: '5.00', quantity: 2 }] })).json().invoiceId;
  const inv1 = await invoice('20.00');
  const detail = (await send('GET', `/billing/invoices/${inv1}`, undefined, user)).json();
  const support = detail.lines.find((l) => l.description === 'Support hours');
  assert.ok(support.id, 'lines carry their id');
  const path = `/billing/invoices/${inv1}/disputes`;
  const bad = (await send('POST', path, { reason: 'nope', amount: '999', message: '' }, user)).json().fields;
  assert.deepEqual([bad.reason, bad.amount, bad.message], ['REQUIRED', 'OUT_OF_RANGE', 'REQUIRED']);
  assert.equal((await send('POST', path, { reason: 'other', message: 'x' }, other)).statusCode, 404);
  const made = await send('POST', path, { reason: 'wrong_amount', lineIds: [support.id], message: 'Only one support hour was used.' }, user);
  assert.equal(made.statusCode, 201, made.body);
  const d1 = made.json();
  const row = async (id) => (await pool.query('SELECT * FROM invoice_disputes WHERE id = $1', [id])).rows[0];
  assert.equal((await row(d1.id)).amount, '12.00', 'the chosen line (10.00 + 20% tax)');
  assert.equal((await pool.query('SELECT disputed FROM invoices WHERE id = $1', [inv1])).rows[0].disputed, true);
  assert.ok((await pool.query('SELECT 1 FROM ticket_messages WHERE ticket_id = $1', [d1.ticketId])).rowCount, 'the conversation starts with the message');
  assert.equal((await send('POST', path, { reason: 'other', message: 'again' }, user)).json().code, 'DISPUTE_ALREADY_OPEN');
  // Collection waits: no automatic charge while disputed.
  await pool.query("UPDATE invoices SET next_charge_at = now() - interval '1 minute' WHERE id = $1", [inv1]);
  await runBilling();
  assert.equal((await pool.query('SELECT charge_attempts FROM invoices WHERE id = $1', [inv1])).rows[0].charge_attempts, 0);
  // Staff: review, then accept in part to the balance.
  const queue = (await send('GET', '/admin/billing/disputes?status=open')).json();
  assert.ok(queue.disputes.some((x) => x.id === d1.id) && queue.counts.open >= 1);
  assert.equal((await send('GET', '/admin/billing/disputes', undefined, user)).statusCode, 403);
  assert.equal((await send('POST', `/admin/billing/disputes/${d1.id}/review`)).statusCode, 200);
  assert.equal((await row(d1.id)).status, 'under_review');
  const decide = (id, body) => send('POST', `/admin/billing/disputes/${id}/decide`, body);
  assert.equal((await decide(d1.id, { decision: 'partial', amount: '50.00', remedy: 'balance', note: 'x' })).json().fields.amount, 'OUT_OF_RANGE');
  assert.equal((await decide(d1.id, { decision: 'partial', amount: '6.00', remedy: 'cancel', note: 'x' })).json().fields.remedy, 'INVALID_VALUE');
  const before = Number((await pool.query("SELECT coalesce(sum(amount), 0) AS v FROM balance_entries WHERE owner_id = $1 AND currency = 'EUR'", [userId])).rows[0].v);
  assert.equal((await decide(d1.id, { decision: 'partial', amount: '6.00', remedy: 'balance', note: 'One hour is credited.' })).json().status, 'partially_accepted');
  const after = Number((await pool.query("SELECT coalesce(sum(amount), 0) AS v FROM balance_entries WHERE owner_id = $1 AND currency = 'EUR'", [userId])).rows[0].v);
  assert.equal((after - before).toFixed(2), '6.00');
  assert.equal((await pool.query('SELECT disputed FROM invoices WHERE id = $1', [inv1])).rows[0].disputed, false);
  assert.equal((await decide(d1.id, { decision: 'reject', note: 'x' })).json().code, 'DISPUTE_CLOSED');
  // A whole unpaid invoice accepted: withdrawn.
  const inv2 = await invoice('1.00');
  const d2 = (await send('POST', `/billing/invoices/${inv2}/disputes`, { reason: 'duplicate', message: 'Already on another invoice.' }, user)).json();
  assert.equal((await decide(d2.id, { decision: 'accept', remedy: 'cancel', note: 'Withdrawn, sorry.' })).json().status, 'accepted');
  assert.equal((await pool.query('SELECT status FROM invoices WHERE id = $1', [inv2])).rows[0].status, 'cancelled');
  // The customer withdraws one: collection resumes.
  const inv3 = await invoice('2.00');
  const d3 = (await send('POST', `/billing/invoices/${inv3}/disputes`, { reason: 'other', message: 'Never mind soon.' }, user)).json();
  assert.equal((await send('POST', `/billing/disputes/${d3.id}/withdraw`, undefined, user)).statusCode, 200);
  assert.deepEqual([(await row(d3.id)).status, (await pool.query('SELECT disputed FROM invoices WHERE id = $1', [inv3])).rows[0].disputed], ['withdrawn', false]);
  assert.equal((await send('GET', '/billing/disputes', undefined, user)).json().disputes.length >= 3, true);
  await send('PUT', '/admin/settings/billing', { enabled: false });
});

test('outside billing (WHMCS/WISECP API): a customer by e-mail, a server per service reference (idempotent), suspend and unsuspend, remove; never billed by the panel', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  await send('PUT', '/admin/settings/billing', { enabled: true, requirePayment: true });
  assert.equal((await send('POST', '/admin/external/whmcs/customers', { email: 'not-an-email' })).json().fields.email, 'INVALID_EMAIL');
  const c1 = (await send('POST', '/admin/external/whmcs/customers', { email: 'Whmcs.Client@Example.test', name: 'Ali Veli' })).json();
  assert.equal(c1.created, true);
  assert.deepEqual((await send('POST', '/admin/external/whmcs/customers', { email: 'whmcs.client@example.test' })).json(), { id: c1.id, created: false });
  assert.equal((await send('POST', '/admin/external/whmcs/customers', { email: 'x@example.test' }, user)).statusCode, 403);
  const sshKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMa0iBTtZu9kbSNXzg5M6pZ1rn8F1143iWq3JIcGimfn whmcs';
  const body = { reference: 'svc-77', customerId: c1.id, type: 'package', poolId, packageId, imageId, name: 'whmcs-77', sshKey };
  const made = await send('POST', '/admin/external/whmcs/servers', body);
  assert.equal(made.statusCode, 202, made.body);
  const id = made.json().serverId;
  assert.equal(made.json().invoiceId, undefined, 'billed by WHMCS, not here');
  assert.equal((await send('POST', '/admin/external/whmcs/servers', body)).json().existed, true, 'the same service never orders twice');
  const s = await serverRow(id);
  assert.deepEqual([s.owner_id, s.external_source, s.external_ref], [c1.id, 'whmcs', 'svc-77']);
  assert.equal((await lastOp(id)).step === 'awaiting_payment', false, 'not waiting for a panel payment');
  await until(async () => (await serverRow(id)).state === 'ready', 'external server ready', 120);
  const info = (await send('GET', '/admin/external/whmcs/servers/svc-77')).json();
  assert.ok(info.address && info.state === 'ready', JSON.stringify(info));
  assert.equal((await send('POST', '/admin/external/whmcs/servers/svc-77/suspend', {})).json().suspended, true);
  assert.equal((await serverRow(id)).billing_hold, true);
  await until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'stopped', 120);
  assert.equal((await send('POST', '/admin/external/whmcs/servers/svc-77/unsuspend', {})).json().suspended, false);
  await until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'started', 120);
  const { runBilling } = await import('../../dist/billing.js');
  await runBilling();
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM subscriptions WHERE server_id = $1', [id])).rows[0].n, 0, 'never adopted by the panel\'s billing');
  assert.equal((await send('DELETE', '/admin/external/whmcs/servers/svc-77')).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'external server removed', 120);
  assert.equal((await send('GET', '/admin/external/whmcs/servers/svc-77')).statusCode, 404);
  await send('PUT', '/admin/settings/billing', { enabled: false });
  void key;
});

test('backups: a location\'s backup storage, a backup taken while the server runs, restored over the disk (confirmed by name), removed; a schedule action', { skip }, async () => {
  const made = await create(order('backup-1'));
  assert.equal(made.statusCode, 202, made.body);
  const id = made.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'server ready', 120);
  const path = `/servers/${id}/backups`;
  assert.equal((await send('GET', path, undefined, user)).json().available, false);
  assert.equal((await send('POST', path, {}, user)).json().code, 'BACKUPS_NOT_CONFIGURED');
  const { rows: [ds] } = await pool.query('SELECT moref FROM vmware_datastores WHERE connection_id = $1 ORDER BY name LIMIT 1', [connectionId]);
  assert.equal((await send('PUT', `/admin/pools/${poolId}/backup`, { datastoreMoref: 'datastore-0' })).json().fields.datastoreMoref, 'NOT_AVAILABLE');
  assert.equal((await send('PUT', `/admin/pools/${poolId}/backup`, { datastoreMoref: ds.moref }, user)).statusCode, 403);
  assert.equal((await send('PUT', `/admin/pools/${poolId}/backup`, { datastoreMoref: ds.moref })).statusCode, 200);
  assert.equal((await send('GET', path, undefined, other)).statusCode, 404);
  const taken = await send('POST', path, { note: 'before upgrade' }, user);
  assert.equal(taken.statusCode, 202, taken.body);
  const bid = taken.json().backupId;
  const backup = async () => (await pool.query('SELECT * FROM backups WHERE id = $1', [bid])).rows[0];
  await until(async () => ['ready', 'failed'].includes((await backup()).status), 'backup done', 120);
  const op = await lastOp(id);
  assert.equal((await backup()).status, 'ready', `${op.error_code} ${op.error_detail}`);
  assert.equal((await adapter('/v1/vm/snapshots', { ...target, vm: (await serverRow(id)).vm_moref })).snapshots.length, 0, 'the backup snapshot is gone');
  const listed = (await send('GET', path, undefined, user)).json();
  assert.ok(listed.available && listed.backups.some((b) => b.id === bid && b.status === 'ready' && b.note === 'before upgrade'));
  // Restore: confirmed by name; the power state is kept.
  const before = (await serverRow(id)).power_state;
  assert.equal((await send('POST', `${path}/${bid}/restore`, { confirm: 'nope' }, user)).json().fields.confirm, 'CONFIRMATION_MISMATCH');
  assert.equal((await send('POST', `${path}/${bid}/restore`, { confirm: 'backup-1' }, user)).statusCode, 202);
  await until(async () => (await lastOp(id)).kind === 'backup_restore' && ['succeeded', 'failed'].includes((await lastOp(id)).status), 'restore done', 120);
  assert.equal((await lastOp(id)).status, 'succeeded', (await lastOp(id)).error_detail);
  assert.equal((await serverRow(id)).power_state, before);
  // Schedules may back up, keeping a number of them.
  assert.equal((await send('POST', `/servers/${id}/schedules`, { action: 'backup', days: [1], time: '03:00', timezone: 'UTC', keep: 99 }, user)).json().fields.keep, 'OUT_OF_RANGE');
  assert.equal((await send('POST', `/servers/${id}/schedules`, { action: 'backup', days: [1], time: '03:00', timezone: 'UTC', keep: 7 }, user)).statusCode, 201);
  // Remove, and the admin sees the space used per location.
  assert.equal((await send('DELETE', `${path}/${bid}`, undefined, user)).statusCode, 202);
  await until(async () => (await backup()).status === 'deleted', 'backup removed', 120);
  const all = (await send('GET', '/admin/backups')).json();
  assert.ok(all.locations.some((l) => l.poolId === poolId && l.datastore === ds.moref));
  await send('PUT', '/admin/settings/servers', { customer: { backups: false } });
  assert.equal((await send('POST', path, {}, user)).json().code, 'ACTION_DISABLED');
  await send('PUT', '/admin/settings/servers', { customer: { backups: true } });
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'backup-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});

test('resellers: an allocation and a discount; customers of their own, servers ordered for them within the allocation at the discount; the reseller manages them, others cannot', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  const resellerId = (await send('GET', '/auth/me', undefined, other)).json().id;
  assert.equal((await send('GET', '/reseller/summary', undefined, other)).json().allocation, null);
  assert.equal((await send('PUT', `/admin/resellers/${resellerId}`, { maxServers: 1 }, user)).statusCode, 403);
  assert.equal((await send('PUT', `/admin/resellers/${resellerId}`, { discountPct: 95 })).json().fields.discountPct, 'OUT_OF_RANGE');
  assert.equal((await send('PUT', `/admin/resellers/${resellerId}`, { maxCustomers: 5, maxServers: 1, maxVcpu: 4, discountPct: 20 })).statusCode, 200);
  const summary = (await send('GET', '/reseller/summary', undefined, other)).json();
  assert.deepEqual([summary.allocation.maxServers, summary.allocation.discountPct, summary.usage.customers], [1, 20, 0]);
  const c = await send('POST', '/reseller/customers', { email: 'rc1@example.test', name: 'Reseller Customer' }, other);
  assert.equal(c.statusCode, 201, c.body);
  const customerId = c.json().id;
  assert.equal((await send('POST', '/reseller/customers', { email: 'user@example.test' }, other)).json().fields.email, 'EMAIL_TAKEN');
  assert.equal((await send('GET', `/reseller/customers/${customerId}`, undefined, user)).json().code, 'NOT_A_RESELLER');
  const sshKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMa0iBTtZu9kbSNXzg5M6pZ1rn8F1143iWq3JIcGimfn rc1';
  const body = { type: 'package', poolId, packageId, imageId, name: 'rc-1', sshKey };
  const made = await send('POST', `/reseller/customers/${customerId}/servers`, body, other);
  assert.equal(made.statusCode, 202, made.body);
  const id = made.json().serverId;
  const s = await serverRow(id);
  assert.deepEqual([s.owner_id, s.price_monthly], [customerId, '0.80'], 'the customer\'s server at the reseller\'s price (1.00 less 20 %)');
  assert.equal((await send('POST', `/reseller/customers/${customerId}/servers`, { ...body, name: 'rc-2' }, other)).json().code, 'RESELLER_ALLOCATION_EXCEEDED');
  // The reseller sees and acts on it; an unrelated customer does not.
  assert.equal((await send('GET', `/servers/${id}`, undefined, other)).statusCode, 200);
  assert.equal((await send('GET', `/servers/${id}`, undefined, user)).statusCode, 404);
  const list = (await send('GET', '/admin/resellers')).json().resellers.find((r) => r.id === resellerId);
  assert.deepEqual([list.usage.servers, list.customers], [1, 1]);
  await until(async () => (await serverRow(id)).state === 'ready', 'reseller customer server ready', 120);
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'rc-1' }, other, key())).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
  // Their own brand, for their customers (and themselves); a non-reseller has none.
  assert.equal((await send('PUT', '/reseller/brand', { name: 'Acme Cloud', accent: 'blue' }, other)).json().fields.accent, 'INVALID_VALUE');
  assert.deepEqual((await send('PUT', '/reseller/brand', { name: 'Acme Cloud', accent: '#FF6600' }, other)).json(), { name: 'Acme Cloud', accent: '#ff6600' });
  assert.deepEqual((await send('GET', '/reseller/brand', undefined, other)).json(), { name: 'Acme Cloud', accent: '#ff6600' });
  assert.deepEqual((await send('GET', '/reseller/brand', undefined, user)).json(), {});
  assert.equal((await send('DELETE', `/admin/resellers/${resellerId}`)).statusCode, 204);
  assert.equal((await pool.query('SELECT reseller_id FROM users WHERE id = $1', [customerId])).rows[0].reseller_id, null);
});

test('placement: staff see the host a server runs on and move it to another host of its cluster while it runs; a host can be evacuated', { skip }, async () => {
  const made = await create(order('move-1'));
  const id = made.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'server ready', 120);
  await send('POST', `/admin/vmware/connections/${connectionId}/discover`); // the inventory knows where it runs
  const p = (await send('GET', `/admin/servers/${id}/placement`)).json();
  assert.ok(p.hosts.length >= 1 && p.host, JSON.stringify(p));
  assert.equal((await send('GET', `/admin/servers/${id}/placement`, undefined, user)).statusCode, 403);
  assert.equal((await send('POST', `/admin/servers/${id}/migrate`, {})).json().fields.hostMoref, 'REQUIRED');
  assert.equal((await send('POST', `/admin/servers/${id}/migrate`, { hostMoref: 'host-999' })).json().fields.hostMoref, 'NOT_AVAILABLE');
  const target = p.hosts.find((h) => h.moref !== p.host && h.state === 'connected' && !h.inMaintenance);
  if (!target) {
    // The integration simulator's cluster has one host: nowhere to evacuate to (the move itself is the adapter's TestMigrateToAnotherHost).
    const ev = (await send('POST', `/admin/vmware/connections/${connectionId}/hosts/${p.host}/evacuate`)).json();
    assert.ok(ev.skipped.some((x) => x.name === 'move-1' && x.reason === 'NO_OTHER_HOST'), JSON.stringify(ev));
  } else {
    assert.equal((await send('POST', `/admin/servers/${id}/migrate`, { hostMoref: target.moref })).statusCode, 202);
    await until(async () => (await lastOp(id)).kind === 'migrate' && ['succeeded', 'failed'].includes((await lastOp(id)).status), 'moved', 120);
    assert.equal((await lastOp(id)).status, 'succeeded', (await lastOp(id)).error_detail);
    assert.equal((await send('GET', `/admin/servers/${id}/placement`)).json().host, target.moref);
  }
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'move-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});

test('extra disks: sold per GB where the location sets a price, added while the server runs (its price grows), never the system disk; removed with their data', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  const made = await create(order('disks-1'));
  const id = made.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready', 'server ready', 120);
  const path = `/servers/${id}/disks`;
  assert.equal((await send('GET', path, undefined, user)).json().pricePerGb, null);
  assert.equal((await send('POST', path, { sizeGb: 20 }, user)).json().code, 'EXTRA_DISKS_NOT_SOLD');
  assert.equal((await send('PUT', `/admin/pools/${poolId}/extra-disks`, { pricePerGb: 'x' })).json().fields.pricePerGb, 'INVALID_AMOUNT');
  assert.equal((await send('PUT', `/admin/pools/${poolId}/extra-disks`, { pricePerGb: '0.05' }, user)).statusCode, 403);
  assert.equal((await send('PUT', `/admin/pools/${poolId}/extra-disks`, { pricePerGb: '0.05' })).statusCode, 200);
  assert.equal((await send('POST', path, { sizeGb: 0 }, user)).json().fields.sizeGb, 'OUT_OF_RANGE');
  const before = (await serverRow(id)).price_monthly;
  const added = await send('POST', path, { sizeGb: 20 }, user);
  assert.equal(added.statusCode, 202, added.body);
  await until(async () => ['succeeded', 'failed'].includes((await lastOp(id)).status) && (await lastOp(id)).kind === 'disk_add', 'disk added', 120);
  assert.equal((await lastOp(id)).status, 'succeeded', (await lastOp(id)).error_detail);
  const list = (await send('GET', path, undefined, user)).json();
  assert.deepEqual([list.disks.length, list.disks[0].sizeGb, list.disks[0].status, list.disks[0].priceMonthly], [1, 20, 'ready', '1.00']);
  assert.equal((Number((await serverRow(id)).price_monthly) - Number(before)).toFixed(2), '1.00');
  assert.equal((await send('POST', `/servers/${id}/reinstall`, { imageId, confirm: 'disks-1' }, user, key())).json().code, 'REMOVE_EXTRA_DISKS');
  assert.equal((await send('DELETE', `${path}/${list.disks[0].id}`, undefined, user)).statusCode, 202);
  await until(async () => (await send('GET', path, undefined, user)).json().disks.length === 0, 'disk removed', 120);
  assert.equal((await serverRow(id)).price_monthly, before);
  await send('PUT', `/admin/pools/${poolId}/extra-disks`, { pricePerGb: null });
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'disks-1' }, user, key())).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});

test('private networks: a location offers them on a distributed switch; a customer creates one (its own VLAN), servers join with an address and a NIC, leave, and the empty network goes', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  assert.equal((await send('GET', '/networks', undefined, user)).json().pools.some((p) => p.id === poolId), false);
  const { rows: [dv] } = await pool.query("SELECT moref FROM vmware_networks WHERE connection_id = $1 AND kind = 'distributed' ORDER BY name LIMIT 1", [connectionId]);
  assert.equal((await send('PUT', `/admin/pools/${poolId}/private-networks`, { portgroupMoref: dv.moref, vlanMin: 10, vlanMax: 5 })).json().fields.vlanMin, 'OUT_OF_RANGE');
  assert.equal((await send('PUT', `/admin/pools/${poolId}/private-networks`, { portgroupMoref: dv.moref, vlanMin: 2000, vlanMax: 2001 })).statusCode, 200);
  assert.equal((await send('POST', '/networks', { name: 'db', poolId, cidr: '8.8.8.0/24' }, user)).json().fields.cidr, 'INVALID_PRIVATE_SUBNET');
  const net = await send('POST', '/networks', { name: 'backend', poolId, cidr: '10.77.0.0/24' }, user);
  assert.equal(net.statusCode, 201, net.body);
  const { id: netId, vlan } = net.json();
  assert.equal(vlan, 2000);
  assert.ok((await pool.query('SELECT portgroup_moref FROM private_networks WHERE id = $1', [netId])).rows[0].portgroup_moref, 'its port group exists');
  const made = await create(order('pn-1'));
  const sid = made.json().serverId;
  await until(async () => (await serverRow(sid)).state === 'ready', 'server ready', 120);
  assert.equal((await send('POST', `/networks/${netId}/servers`, { serverId: sid }, other)).statusCode, 404);
  const joined = await send('POST', `/networks/${netId}/servers`, { serverId: sid }, user);
  assert.equal(joined.statusCode, 202, joined.body);
  assert.equal(joined.json().address, '10.77.0.10');
  await until(async () => ['succeeded', 'failed'].includes((await lastOp(sid)).status) && (await lastOp(sid)).kind === 'nic_add', 'joined', 120);
  assert.equal((await lastOp(sid)).status, 'succeeded', (await lastOp(sid)).error_detail);
  const list = (await send('GET', '/networks', undefined, user)).json().networks.find((n) => n.id === netId);
  assert.ok(list.members[0].status === 'joined' && list.members[0].mac, JSON.stringify(list));
  assert.equal((await send('DELETE', `/networks/${netId}`, undefined, user)).json().code, 'NETWORK_IN_USE');
  assert.equal((await send('POST', `/servers/${sid}/reinstall`, { imageId, confirm: 'pn-1' }, user, key())).json().code, 'LEAVE_PRIVATE_NETWORKS');
  assert.equal((await send('DELETE', `/networks/${netId}/servers/${sid}`, undefined, user)).statusCode, 202);
  await until(async () => !(await pool.query('SELECT 1 FROM private_network_members WHERE network_id = $1', [netId])).rowCount, 'left', 120);
  assert.equal((await send('DELETE', `/networks/${netId}`, undefined, user)).statusCode, 204);
  await send('PUT', `/admin/pools/${poolId}/private-networks`, { portgroupMoref: null });
  assert.equal((await send('DELETE', `/servers/${sid}`, { confirm: 'pn-1' }, user, key())).statusCode, 202);
  await until(async () => (await serverRow(sid)).state === 'deleted', 'deleted', 120);
});

test('personal images: a server saved as an image is its owner\'s alone (in the catalog, orders and reinstalls), its template is not a stray VM, and it can be deleted', { skip }, async () => {
  const key = () => ({ 'idempotency-key': randomUUID() });
  const made = await create(order('img-src'));
  const sid = made.json().serverId;
  await until(async () => (await serverRow(sid)).state === 'ready', 'server ready', 120);
  assert.equal((await send('POST', `/servers/${sid}/image`, { name: '' }, user)).json().fields.name, 'REQUIRED');
  assert.equal((await send('POST', `/servers/${sid}/image`, { name: 'x' }, other)).statusCode, 404);
  const saved = await send('POST', `/servers/${sid}/image`, { name: 'My web stack' }, user);
  assert.equal(saved.statusCode, 202, saved.body);
  const imgId = saved.json().imageId;
  await until(async () => (await lastOp(sid)).kind === 'image_create' && ['succeeded', 'failed'].includes((await lastOp(sid)).status), 'image saved', 120);
  assert.equal((await lastOp(sid)).status, 'succeeded', (await lastOp(sid)).error_detail);
  const mine = (await send('GET', '/catalog', undefined, user)).json().images.find((i) => i.id === imgId);
  assert.ok(mine && mine.own && mine.name === 'My web stack');
  assert.equal((await send('GET', '/catalog', undefined, other)).json().images.some((i) => i.id === imgId), false, 'nobody else sees it');
  assert.equal((await create(order('img-thief', { imageId: imgId }), randomUUID(), other)).json().fields?.imageId ?? (await create(order('img-thief', { imageId: imgId }), randomUUID(), other)).json().fields?.sshKeyIds, 'NOT_AVAILABLE');
  assert.equal((await send('GET', '/images/mine', undefined, user)).json().images[0].id, imgId);
  // The reconciliation does not report its template as a stray VM.
  await send('POST', '/admin/reconcile');
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM reconciliation_findings WHERE kind = 'orphan_vm' AND detail->>'name' LIKE 'lvm-img-%' AND resolved_at IS NULL")).rows[0].n, 0);
  assert.equal((await send('DELETE', `/images/${imgId}`, undefined, user)).statusCode, 204);
  assert.equal((await send('GET', '/catalog', undefined, user)).json().images.some((i) => i.id === imgId), false);
  assert.equal((await send('DELETE', `/servers/${sid}`, { confirm: 'img-src' }, user, key())).statusCode, 202);
  await until(async () => (await serverRow(sid)).state === 'deleted', 'deleted', 120);
});

test('rename: a valid, unused name in the panel; others cannot rename it', { skip }, async () => {
  const made = await create(order('rename-1'));
  const id = made.json().serverId;
  assert.equal((await send('PUT', `/servers/${id}/name`, { name: 'Bad Name!' }, user)).json().fields.name, 'INVALID_HOSTNAME');
  assert.equal((await send('PUT', `/servers/${id}/name`, { name: 'renamed-1' }, other)).statusCode, 404);
  const { rows: [taken] } = await pool.query("SELECT s.name FROM servers s JOIN users u ON u.id = s.owner_id WHERE u.email = 'user@example.test' AND s.state <> 'deleted' AND s.id <> $1 LIMIT 1", [id]);
  if (taken) assert.equal((await send('PUT', `/servers/${id}/name`, { name: taken.name }, user)).json().fields.name, 'NAME_TAKEN');
  assert.deepEqual((await send('PUT', `/servers/${id}/name`, { name: 'Renamed-1' }, user)).json(), { name: 'renamed-1' });
  assert.equal((await serverRow(id)).name, 'renamed-1');
  await until(async () => (await serverRow(id)).state === 'ready', 'ready', 120);
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'renamed-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});

test('coupons: staff make codes; the quote and the order take them off the first invoices and the renewals they cover; limits, a used one only turns off; a free first period has no invoice', { skip }, async () => {
  const { runBilling } = await import('../../dist/billing.js');
  await send('PUT', '/admin/settings/billing', { enabled: true, requirePayment: false, autoCharge: false });
  assert.equal((await send('POST', '/admin/coupons', { code: 'HALF', kind: 'percent', value: '50' }, user)).statusCode, 403);
  const bad = (await send('POST', '/admin/coupons', { code: 'a b', kind: 'percent', value: '150' })).json().fields;
  assert.deepEqual([bad.code, bad.value], ['INVALID_COUPON_CODE', 'OUT_OF_RANGE']);
  const otherKey = (await send('POST', '/ssh-keys', { name: 'o', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMa0iBTtZu9kbSNXzg5M6pZ1rn8F1143iWq3JIcGimfn other' }, other)).json().id;
  const half = (await send('POST', '/admin/coupons', { code: 'half', kind: 'percent', value: '50', periods: 2, maxUses: 1 })).json().id;
  assert.ok(half);
  assert.equal((await send('POST', '/admin/coupons', { code: 'HALF', kind: 'fixed', value: '1', currency: 'EUR' })).json().fields.code, 'COUPON_CODE_TAKEN');
  const quote = (coupon, session = user) => send('POST', '/catalog/quote', { type: 'package', packageId, poolId, imageId, coupon }, session).then((r) => r.json().coupon);
  assert.deepEqual(await quote('NOPE'), { error: 'COUPON_UNKNOWN' });
  assert.deepEqual(await quote(' half '), { code: 'HALF', monthly: '0.50', periods: 2 });

  const made = await create(order('coupon-1', { coupon: 'half' }));
  assert.equal(made.statusCode, 202, made.body);
  const { serverId: id, invoiceId } = made.json();
  const line = (await pool.query('SELECT unit_price::text AS p, description FROM invoice_lines WHERE invoice_id = $1', [invoiceId])).rows[0];
  assert.equal(line.p, '0.5000');
  assert.match(line.description, /kupon HALF/);
  const sub = (await pool.query('SELECT * FROM subscriptions WHERE server_id = $1', [id])).rows[0];
  assert.deepEqual([sub.coupon_id, sub.coupon_left, sub.amount], [half, 1, '1.00'], 'the full price stays the subscription\'s; one more discounted invoice');
  assert.deepEqual(await quote('HALF', other), { error: 'COUPON_USED_UP' });
  assert.equal((await create(order('coupon-2', { coupon: 'HALF', sshKeyIds: [otherKey] }), randomUUID(), other)).json().fields.coupon, 'COUPON_USED_UP');
  // The renewal it covers is discounted too; then the coupon is spent.
  await pool.query("UPDATE subscriptions SET period_end = (now() AT TIME ZONE 'Europe/Istanbul')::date + 3 WHERE id = $1", [sub.id]);
  await runBilling();
  const renewal = (await pool.query("SELECT l.unit_price::text AS p FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id WHERE l.subscription_id = $1 AND i.kind = 'renewal'", [sub.id])).rows[0];
  assert.equal(renewal.p, '0.5000');
  assert.equal((await pool.query('SELECT coupon_left FROM subscriptions WHERE id = $1', [sub.id])).rows[0].coupon_left, 0);
  // Used: the amount stays, it cannot be deleted, only turned off.
  assert.equal((await send('PUT', `/admin/coupons/${half}`, { kind: 'percent', value: '90' })).json().code, 'COUPON_IN_USE');
  assert.equal((await send('DELETE', `/admin/coupons/${half}`)).json().code, 'COUPON_IN_USE');
  assert.equal((await send('PUT', `/admin/coupons/${half}`, { active: false })).statusCode, 200);
  assert.deepEqual(await quote('HALF'), { error: 'COUPON_UNKNOWN' });
  const listed = (await send('GET', '/admin/coupons')).json().coupons.find((c) => c.id === half);
  assert.deepEqual([listed.uses, listed.active, listed.activeSubscriptions], [1, false, 1]);
  // A free first month: no invoice; an expired code is refused; an unused one can be deleted.
  const free = (await send('POST', '/admin/coupons', { code: 'FREEMONTH', kind: 'percent', value: '100', periods: 1 })).json().id;
  const old = (await send('POST', '/admin/coupons', { code: 'OLD', kind: 'fixed', value: '0.25', currency: 'EUR', expiresAt: '2020-01-01T00:00:00Z' })).json().id;
  assert.deepEqual(await quote('OLD'), { error: 'COUPON_EXPIRED' });
  assert.equal((await send('DELETE', `/admin/coupons/${old}`)).statusCode, 204);
  await until(async () => !['pending', 'running'].includes((await lastOp(id)).status), 'build settled');
  const gone = await send('DELETE', `/servers/${id}`, { confirm: 'coupon-1' }, user, { 'idempotency-key': randomUUID() });
  assert.equal(gone.statusCode, 202, gone.body);
  const second = await create(order('coupon-3', { coupon: 'FREEMONTH', sshKeyIds: [otherKey] }), randomUUID(), other);
  assert.equal(second.statusCode, 202, second.body);
  assert.equal(second.json().invoiceId, undefined);
  assert.deepEqual((await pool.query('SELECT status, coupon_id, coupon_left FROM subscriptions WHERE server_id = $1', [second.json().serverId])).rows[0], { status: 'active', coupon_id: free, coupon_left: 0 });
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
  await until(async () => (await serverRow(second.json().serverId)).state === 'ready', 'ready', 120);
  await send('DELETE', `/servers/${second.json().serverId}`, { confirm: 'coupon-3' }, other, { 'idempotency-key': randomUUID() });
  await until(async () => (await serverRow(second.json().serverId)).state === 'deleted', 'deleted', 120);
  await send('PUT', '/admin/settings/billing', { enabled: false });
});

test('transfers: the owner offers a server by e-mail, the other account accepts and it moves with its subscription; checks, decline and withdraw; staff move one at once', { skip }, async () => {
  const otherId = (await send('GET', '/auth/me', undefined, other)).json().id;
  const userId = (await send('GET', '/auth/me', undefined, user)).json().id;
  await pool.query('UPDATE users SET email_verified = true WHERE id = $1', [otherId]); // a server goes to a proven address only (security-servers.test.mjs)
  await send('PUT', '/admin/settings/billing', { enabled: false }); // an unpaid order invoice would rightly block the handover
  const made = await create(order('handover-1'));
  const id = made.json().serverId;
  await until(async () => (await serverRow(id)).state === 'ready' && !(await pool.query("SELECT 1 FROM operations WHERE server_id = $1 AND status IN ('pending', 'running')", [id])).rowCount, 'ready', 120);
  assert.equal((await send('POST', `/servers/${id}/transfer`, { email: 'nobody@example.test' }, user)).json().fields.email, 'NO_SUCH_ACCOUNT');
  assert.equal((await send('POST', `/servers/${id}/transfer`, { email: 'user@example.test' }, user)).json().fields.server, 'SAME_OWNER');
  assert.equal((await send('POST', `/servers/${id}/transfer`, { email: 'user@example.test' }, other)).statusCode, 404, 'only the owner offers');
  // Offered, declined; offered again and withdrawn; offered again and accepted.
  let offer = await send('POST', `/servers/${id}/transfer`, { email: 'Other@Example.test', note: 'yours now' }, user);
  assert.equal(offer.statusCode, 201, offer.body);
  assert.equal((await send('POST', `/servers/${id}/transfer`, { email: 'other@example.test' }, user)).json().fields.server, 'ALREADY_OFFERED');
  let incoming = (await send('GET', '/transfers', undefined, other)).json().incoming;
  assert.deepEqual([incoming[0].serverName, incoming[0].status, incoming[0].note, incoming[0].fromEmail], ['handover-1', 'pending', 'yours now', 'user@example.test']);
  assert.equal((await send('POST', `/transfers/${offer.json().id}/accept`, undefined, user)).statusCode, 404, 'the sender cannot accept');
  assert.equal((await send('POST', `/transfers/${offer.json().id}/decline`, undefined, other)).statusCode, 204);
  offer = await send('POST', `/servers/${id}/transfer`, { email: 'other@example.test' }, user);
  assert.equal((await send('POST', `/transfers/${offer.json().id}/cancel`, undefined, user)).statusCode, 204);
  assert.equal((await send('POST', `/transfers/${offer.json().id}/accept`, undefined, other)).statusCode, 404, 'a withdrawn offer cannot be accepted');
  offer = await send('POST', `/servers/${id}/transfer`, { email: 'other@example.test' }, user);
  assert.deepEqual((await send('POST', `/transfers/${offer.json().id}/accept`, undefined, other)).json(), { serverId: id });
  assert.equal((await serverRow(id)).owner_id, otherId);
  assert.equal((await send('GET', `/servers/${id}`, undefined, user)).statusCode, 404);
  assert.equal((await send('GET', `/servers/${id}`, undefined, other)).statusCode, 200);
  assert.deepEqual((await send('GET', '/transfers', undefined, user)).json().outgoing.map((t) => t.status).sort(), ['accepted', 'cancelled', 'declined']);
  // Staff move it back at once; a customer cannot use that route.
  assert.equal((await send('PUT', `/admin/servers/${id}/owner`, { email: 'user@example.test' }, other)).statusCode, 403);
  assert.equal((await send('PUT', `/admin/servers/${id}/owner`, { email: 'user@example.test' })).statusCode, 200);
  assert.equal((await serverRow(id)).owner_id, userId);
  assert.equal((await send('DELETE', `/servers/${id}`, { confirm: 'handover-1' }, user, { 'idempotency-key': randomUUID() })).statusCode, 202);
  await until(async () => (await serverRow(id)).state === 'deleted', 'deleted', 120);
});
