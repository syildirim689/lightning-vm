// Server types, against a real PostgreSQL and Redis (destructive, like the other files here: it wipes the test database
// and Redis DB). What is checked: the types' own rules (keys, the default, built-in ones, what is in use); a dedicated
// package or custom rule is linked only where its guarantee holds, and a pool change that would void one in use is
// refused; a dedicated server counts with its weight in the location's capacity, in the order, in an open resize and
// in a retry, and raw in the quota; a resize stays within the type; a type made inactive or a pool changed while an
// order waits for its locks refuses that order.
// Nothing here builds a server: the locations are fixtures without a hypervisor behind them (as in resize-capacity).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.env.TEST_DATABASE_URL ?? '';
if (!/\/\w+_test(\?|$)/.test(url) || process.env.REDIS_DB !== '15') {
  console.error('Set TEST_DATABASE_URL to a database named *_test and REDIS_DB=15.');
  process.exit(1);
}
process.env.DATABASE_URL = url;

const { createApp, closeConnections } = await import('../../dist/main.js');
const { pool, redis } = await import('../../dist/db.js');
const { issueBootstrapToken } = await import('../../dist/setup.js');
const { runMigrations } = await import('../../dist/migrate.js');
const { notificationQueue } = await import('../../dist/notify.js');
const { encryptSecret } = await import('../../dist/secrets.js');

// vc: vCenter, 4 cores sold 4x (16 vCPU). even: Proxmox, nothing oversold. over: Proxmox, 4x.
let app, admin, user, userId, vcConn, pveConn, vc, even, over, vcImage, pveImage, vps, vds, vdsLarge, keyId;
const csrf = { 'x-lightning-csrf': '1', origin: 'http://localhost', host: 'localhost' };
const password = 'correct horse battery staple';
const GiB = 2 ** 30;
const cookieOf = (res) => res.headers['set-cookie']?.toString().match(/lvm.session_token=([^;]+)/)?.[1];
const call = (method, path, cookie, payload, headers = {}) => app.inject({ method, url: path, payload, headers: { ...csrf, ...headers, ...(cookie && { cookie: `lvm.session_token=${cookie}` }) } });
const get = (path, cookie = admin) => call('GET', path, cookie);
const post = (path, payload, cookie = admin) => call('POST', path, cookie, payload, { 'idempotency-key': randomUUID() });
const put = (path, payload, cookie = admin) => call('PUT', path, cookie, payload);
const del = (path) => call('DELETE', path, admin);
const one = async (sql, args = []) => (await pool.query(sql, args)).rows[0];
const freshLimits = async () => { for (const k of await redis.keys('rl:ba:*')) await redis.del(k); };
const refused = (r, fields, status = 400) => assert.deepEqual([r.statusCode, r.json().fields], [status, fields], r.body);
const game = { nameTr: 'Oyun', nameEn: 'Game', descriptionTr: '', descriptionEn: '', guarantee: 'shared', icon: 'gamepad-2', sort: 5, active: true };
const pkg = (name, vcpu, poolIds, extra = {}) => ({ name, vcpu, memoryMb: 2048, diskGb: 40, priceMonthly: '30', currency: 'TRY', poolIds, ...extra });
const poolBody = (name, connectionId, n, extra = {}) => ({ name, connectionId, computeMoref: `cluster-${n}`, networkMoref: 'net-1', datastoreMorefs: [`ds-${n}`],
  cpuOvercommit: 1, memoryOvercommit: 1, storageOvercommit: 1, reserveCpuPct: 0, reserveMemoryPct: 0, reserveStoragePct: 0, ...extra });
const rule = { cpuMin: 1, cpuMax: 8, memoryMinMb: 1024, memoryMaxMb: 8192, diskMinGb: 20, diskMaxGb: 200, priceVcpu: '1', priceMemoryGb: '1', priceDiskGb: '1', currency: 'TRY' };
let n = 0;
const order = (poolId, packageId) => post('/servers', { type: 'package', poolId, packageId, imageId: poolId === vc ? vcImage : pveImage, name: `t-${++n}`, sshKeyIds: [keyId] }, user);
// A server that is built and idle, as far as the panel knows.
const built = async (poolId, packageId) => {
  const r = await order(poolId, packageId);
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().serverId;
  await pool.query("UPDATE servers SET state = 'ready', power_state = 'poweredOff', vm_moref = $2 WHERE id = $1", [id, `vm-${n}`]);
  await pool.query("UPDATE operations SET status = 'succeeded', finished_at = now() WHERE server_id = $1", [id]);
  return id;
};
const gone = (id) => pool.query("UPDATE servers SET state = 'deleted' WHERE id = $1", [id]);
const poolRow = async (id) => (await get('/admin/pools')).json().pools.find((p) => p.id === id);
// Runs the statement in an open transaction, starts the order, waits until it waits for the lock, then commits.
const whileWaiting = async (sql, args, start) => {
  const waits = () => one("SELECT 1 AS yes FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(sql, args);
    const answer = start();
    for (let i = 0; i < 100 && !(await waits()); i++) await new Promise((done) => setTimeout(done, 50));
    assert.ok(await waits(), 'the order waits');
    await db.query('COMMIT');
    return await answer;
  } finally { await db.query('ROLLBACK').catch(() => undefined); db.release(); }
};

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await redis.flushdb();
  await runMigrations(pool);
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const { token } = await issueBootstrapToken();
  assert.equal((await call('POST', '/setup/admin', undefined, { token, email: 'boss@example.test', password })).statusCode, 201);
  admin = cookieOf(await call('POST', '/auth/sign-in/email', undefined, { email: 'boss@example.test', password }));
  await put('/admin/settings', { registrationOpen: true });
  await pool.query("UPDATE quotas SET max_servers = NULL, max_vcpu = NULL, max_memory_mb = NULL, max_disk_gb = NULL WHERE scope = 'default'");
  await freshLimits();
  const r = await call('POST', '/auth/sign-up/email', undefined, { name: '', email: 'u@example.test', password });
  user = cookieOf(r); userId = r.json().user.id;
  keyId = (await one("INSERT INTO ssh_keys (owner_id, name, public_key, fingerprint) VALUES ($1, 'k', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtureFix u', 'fp') RETURNING id", [userId])).id;
  // Locations nobody can build on (see security-servers.test.mjs): the worker, if one runs, cannot read the password.
  const connection = async (name, kind, clusters) => {
    const id = randomUUID();
    await pool.query(`INSERT INTO vmware_connections (id, name, kind, host, port, username, password_enc, tls_mode, product, write_api, operations)
      VALUES ($1, $2, $3, $4, 443, 'svc', $5, 'system', '{}', 'available', '{"cloneFromImage": true}')`, [id, name, kind, `${kind}.example.test`, encryptSecret('pw', 'not-this-connection')]);
    await pool.query("INSERT INTO vmware_networks (connection_id, moref, name, kind) VALUES ($1, 'net-1', 'net', 'standard')", [id]);
    for (const c of clusters) {
      await pool.query("INSERT INTO vmware_compute (connection_id, moref, name, kind) VALUES ($1, $2, $3, 'cluster')", [id, `cluster-${c}`, `cluster${c}`]);
      await pool.query('INSERT INTO vmware_hosts (connection_id, moref, name, hardware_uuid, cpu_cores, memory_bytes, parent) VALUES ($1, $2, $3, $4, 4, $5, $6)', [id, `host-${c}`, `host${c}`, `hw-${c}`, 512 * GiB, `cluster-${c}`]);
      await pool.query('INSERT INTO vmware_datastores (connection_id, moref, name, capacity_bytes, free_bytes, accessible) VALUES ($1, $2, $3, $4, $4, true)', [id, `ds-${c}`, `ds${c}`, 8000 * GiB]);
    }
    return [id, (await one("INSERT INTO os_images (name, family, connection_id, template_moref) VALUES ($1, 'linux', $2, 'tpl-1') RETURNING id", [`Debian ${kind}`, id])).id];
  };
  [vcConn, vcImage] = await connection('VC', 'vcenter', [1]);
  [pveConn, pveImage] = await connection('PVE', 'proxmox', [2, 3, 4]);
  const location = async (body, i) => {
    const made = await post('/admin/pools', body);
    assert.equal(made.statusCode, 201, made.body);
    await pool.query('INSERT INTO ip_pools (name, pool_id, cidr, gateway, range_start, range_end) VALUES ($1, $2, $3, $4, $5, $6)',
      [body.name, made.json().id, `198.51.${i}.0/24`, `198.51.${i}.1`, `198.51.${i}.10`, `198.51.${i}.200`]);
    return made.json().id;
  };
  vc = await location(poolBody('VC', vcConn, 1, { cpuOvercommit: 4 }), 1);
  even = await location(poolBody('Even', pveConn, 2), 2);
  over = await location(poolBody('Over', pveConn, 3, { cpuOvercommit: 4 }), 3);
  const make = async (body) => { const x = await post('/admin/packages', body); assert.equal(x.statusCode, 201, x.body); return x.json().id; };
  vps = await make(pkg('vps', 2, [vc, even, over]));
  vds = await make(pkg('vds', 2, [vc, even], { typeKey: 'vds' }));
  vdsLarge = await make(pkg('vds-large', 4, [vc], { typeKey: 'vds' }));
});
after(async () => { await notificationQueue.close(); await app?.close(); await closeConnections(); });

test('types: keys, the default and the built-in ones, and what is in use', async () => {
  const list = (await get('/admin/server-types')).json();
  assert.deepEqual(list.types.map((t) => [t.key, t.guarantee, t.builtin, t.packages]), [['vps', 'shared', true, 1], ['vds', 'dedicated', true, 2]]);
  assert.deepEqual(list.settings, { defaultKey: 'vps', showOnOrder: true });
  assert.equal((await get('/admin/server-types', user)).statusCode, 403);
  refused(await post('/admin/server-types', { ...game, key: 'Game', icon: 'nope', guarantee: 'best', nameTr: '', sort: -1 }),
    { key: 'INVALID_VALUE', icon: 'INVALID_VALUE', guarantee: 'INVALID_VALUE', nameTr: 'INVALID_VALUE', sort: 'OUT_OF_RANGE' });
  const made = await post('/admin/server-types', { ...game, key: 'game' });
  assert.deepEqual([made.statusCode, made.json()], [201, { key: 'game' }], made.body);
  refused(await post('/admin/server-types', { ...game, key: 'game' }), { key: 'NAME_TAKEN' }, 409);
  // Nothing refers to it: its guarantee may still change. Then it becomes the default: active, and not deleted.
  assert.equal((await put('/admin/server-types/game', { ...game, guarantee: 'dedicated' })).statusCode, 200);
  refused(await put('/admin/settings/server-types', { defaultKey: 'game', showOnOrder: true }), { defaultKey: 'INVALID_VALUE' });
  refused(await put('/admin/settings/server-types', { defaultKey: 'vds', showOnOrder: true }), { defaultKey: 'INVALID_VALUE' });
  assert.equal((await put('/admin/server-types/game', game)).statusCode, 200);
  refused(await put('/admin/server-types/vps', { ...game, guarantee: 'dedicated' }), { guarantee: 'TYPE_BUILTIN' });
  refused(await put('/admin/server-types/vds', { ...game, guarantee: 'shared' }), { guarantee: 'TYPE_BUILTIN' });
  refused(await put('/admin/settings/server-types', { defaultKey: 'nope', showOnOrder: true }), { defaultKey: 'NOT_AVAILABLE' });
  assert.deepEqual((await put('/admin/settings/server-types', { defaultKey: 'game', showOnOrder: false })).json(), { defaultKey: 'game', showOnOrder: false });
  refused(await put('/admin/server-types/game', { ...game, active: false }), { active: 'TYPE_IS_DEFAULT' });
  refused(await put('/admin/server-types/game', { ...game, guarantee: 'dedicated' }), { guarantee: 'TYPE_IS_DEFAULT' });
  refused(await del('/admin/server-types/game'), { key: 'TYPE_IS_DEFAULT' });
  const id = (await post('/admin/packages', pkg('default type', 1, [vc]))).json().id;
  assert.equal((await get('/admin/packages')).json().packages.find((p) => p.id === id).typeKey, 'game');
  assert.equal((await get('/catalog', user)).json().showTypes, false);
  assert.equal((await put('/admin/settings/server-types', { defaultKey: 'vps', showOnOrder: true })).statusCode, 200);
  assert.equal((await del('/admin/server-types/game')).json().code, 'IN_USE');
  refused(await del('/admin/server-types/vds'), { key: 'TYPE_BUILTIN' });
  refused(await put('/admin/server-types/game', { ...game, guarantee: 'dedicated' }), { guarantee: 'GUARANTEE_IN_USE' });
  // Inactive: not offered and not linked; the package that has it keeps it, saved without a type or with its own.
  assert.equal((await put('/admin/server-types/game', { ...game, active: false })).statusCode, 200);
  refused(await post('/admin/packages', pkg('x', 1, [vc], { typeKey: 'game' })), { typeKey: 'NOT_AVAILABLE' });
  refused(await post('/admin/packages', pkg('x', 1, [vc], { typeKey: 'nope' })), { typeKey: 'NOT_AVAILABLE' });
  for (const extra of [{}, { typeKey: 'game' }]) assert.equal((await put(`/admin/packages/${id}`, pkg('default type', 1, [vc], extra))).statusCode, 200);
  refused(await put(`/admin/packages/${vps}`, pkg('vps', 2, [vc, even, over], { typeKey: 'game' })), { typeKey: 'NOT_AVAILABLE' });
  assert.equal((await get('/admin/packages')).json().packages.find((p) => p.id === id).typeKey, 'game');
  const shown = (await get('/catalog', user)).json();
  assert.ok(!shown.packages.some((p) => p.id === id) && !shown.types.some((t) => t.key === 'game') && shown.types.every((t) => !('builtin' in t)));
  refused(await order(vc, id), { packageId: 'NOT_AVAILABLE' });
  assert.equal((await del(`/admin/packages/${id}`)).statusCode, 204);
  assert.equal((await del('/admin/server-types/game')).statusCode, 204);
  assert.equal((await del('/admin/server-types/game')).statusCode, 404);
  // Each change is in the audit log, with who and what.
  const rows = (await pool.query("SELECT DISTINCT action, metadata->>'key' AS key, actor_id IS NOT NULL AS by FROM audit_events WHERE outcome = 'success' AND action LIKE 'catalog.type\\_%' ORDER BY action")).rows;
  assert.deepEqual(rows, ['created', 'deleted', 'updated'].map((x) => ({ action: `catalog.type_${x}`, key: 'game', by: true })));
  assert.deepEqual((await pool.query("SELECT metadata->>'defaultKey' AS k FROM audit_events WHERE action = 'settings.server_types' ORDER BY k")).rows.map((x) => x.k), ['game', 'vps']);
});

test('a rule saved with its own type keeps it when that is inactive; inUse is what decides a deletion', async () => {
  const listed = async () => (await get('/admin/server-types')).json().types.find((t) => t.key === 'own');
  assert.equal((await post('/admin/server-types', { ...game, key: 'own' })).statusCode, 201);
  assert.equal((await listed()).inUse, false);
  assert.equal((await put(`/admin/pools/${over}/custom-rule`, { ...rule, typeKey: 'own' })).statusCode, 200);
  // Only a rule names it: no package and no server, and still in use.
  let t = await listed();
  assert.deepEqual([t.packages, t.servers, t.inUse], [0, 0, true]);
  assert.equal((await put('/admin/server-types/own', { ...game, active: false })).statusCode, 200);
  for (const extra of [{}, { typeKey: 'own' }]) assert.equal((await put(`/admin/pools/${over}/custom-rule`, { ...rule, ...extra })).statusCode, 200);
  refused(await put(`/admin/pools/${vc}/custom-rule`, { ...rule, typeKey: 'own' }), { typeKey: 'NOT_AVAILABLE' });
  assert.equal((await put('/admin/server-types/own', game)).statusCode, 200);
  assert.equal((await put(`/admin/pools/${over}/custom-rule`, { ...rule, typeKey: 'vps' })).statusCode, 200);
  assert.equal((await listed()).inUse, false);
  // Two packages and a server of it. Made inactive: no orders, but the server may still be resized within its type.
  const small = (await post('/admin/packages', pkg('own', 1, [over], { typeKey: 'own' }))).json().id;
  const large = (await post('/admin/packages', pkg('own-large', 2, [over], { typeKey: 'own' }))).json().id;
  const id = await built(over, small);
  assert.equal((await put('/admin/server-types/own', { ...game, active: false })).statusCode, 200);
  refused(await order(over, small), { packageId: 'NOT_AVAILABLE' });
  refused(await post('/catalog/quote', { type: 'package', poolId: over, packageId: small }, user), { packageId: 'NOT_AVAILABLE' });
  refused(await post(`/servers/${id}/resize/quote`, { type: 'package', packageId: vps }, user), { packageId: 'TYPE_CHANGE_NOT_SUPPORTED' });
  assert.equal((await post(`/servers/${id}/resize/quote`, { type: 'package', packageId: large }, user)).statusCode, 201);
  const grown = await post(`/servers/${id}/resize`, { type: 'package', packageId: large }, user);
  assert.equal(grown.statusCode, 202, grown.body);
  await pool.query("UPDATE operations SET status = 'succeeded', finished_at = now() WHERE id = $1", [grown.json().operation.id]);
  // Deleted, and its packages gone: the row still names the type.
  await gone(id);
  for (const p of [small, large]) assert.equal((await del(`/admin/packages/${p}`)).statusCode, 204);
  t = await listed();
  assert.deepEqual([t.packages, t.servers, t.inUse], [0, 0, true]);
  assert.equal((await del('/admin/server-types/own')).json().code, 'IN_USE');
});

test('a dedicated package or rule is linked only where its guarantee holds', async () => {
  assert.deepEqual([(await poolRow(vc)).guarantee, (await poolRow(even)).guarantee, (await poolRow(over)).guarantee], ['reserved', 'unshared', null]);
  refused(await post('/admin/packages', pkg('x', 2, [vc, over], { typeKey: 'vds' })), { poolIds: 'GUARANTEE_NOT_ENFORCED' });
  refused(await put(`/admin/packages/${vds}`, pkg('vds', 2, [vc, over])), { poolIds: 'GUARANTEE_NOT_ENFORCED' });
  refused(await put(`/admin/pools/${over}/custom-rule`, { ...rule, typeKey: 'vds' }), { typeKey: 'GUARANTEE_NOT_ENFORCED' });
  refused(await put(`/admin/pools/${over}/custom-rule`, { ...rule, typeKey: 'nope' }), { typeKey: 'NOT_AVAILABLE' });
  assert.equal((await put(`/admin/pools/${vc}/custom-rule`, rule)).statusCode, 200);
  const shown = (await get('/catalog', user)).json();
  assert.deepEqual([shown.pools.find((p) => p.id === vc).custom.typeKey, shown.pools.find((p) => p.id === even).guarantee], ['vps', 'unshared']);
});

test('a pool change that would void a guarantee in use is refused', async () => {
  refused(await put(`/admin/pools/${even}`, poolBody('Even', pveConn, 2, { cpuOvercommit: 2, memoryOvercommit: 1.5 })), { cpuOvercommit: 'GUARANTEE_IN_USE', memoryOvercommit: 'GUARANTEE_IN_USE' });
  // Moved onto the hosts of another pool, and another pool onto its hosts, new or existing.
  refused(await put(`/admin/pools/${even}`, poolBody('Even', pveConn, 3)), { computeMoref: 'GUARANTEE_IN_USE' });
  refused(await post('/admin/pools', poolBody('Neighbour', pveConn, 2)), { computeMoref: 'GUARANTEE_IN_USE' });
  refused(await put(`/admin/pools/${over}`, poolBody('Over', pveConn, 2, { cpuOvercommit: 4 })), { computeMoref: 'GUARANTEE_IN_USE' });
  assert.equal((await one("SELECT count(*)::int AS n FROM resource_pools WHERE name = 'Neighbour'")).n, 0);
  // Another class is refused like none at all: a reservation sold is not "not oversold", and the other way round.
  refused(await put(`/admin/pools/${vc}`, poolBody('VC', pveConn, 4)), { computeMoref: 'GUARANTEE_IN_USE' });
  refused(await put(`/admin/pools/${even}`, poolBody('Even', vcConn, 1, { cpuOvercommit: 4 })), { computeMoref: 'GUARANTEE_IN_USE' });
  assert.deepEqual([(await poolRow(vc)).guarantee, (await poolRow(even)).guarantee], ['reserved', 'unshared']);
  // A reservation holds at any ratio, and a pool nothing dedicated is sold in may change.
  for (const cpuOvercommit of [2, 4]) assert.equal((await put(`/admin/pools/${vc}`, poolBody('VC', vcConn, 1, { cpuOvercommit }))).statusCode, 200);
  for (const cpuOvercommit of [1, 4]) assert.equal((await put(`/admin/pools/${over}`, poolBody('Over', pveConn, 3, { cpuOvercommit }))).statusCode, 200);
  // The package no longer sold there, a live server still relies on it; a deleted one does not.
  const id = await built(even, vds);
  const claimed = (await get(`/servers/${id}`, user)).json().server;
  assert.deepEqual([claimed.guarantee, claimed.guaranteePending], ['unshared', false], 'no reservation to wait for here');
  assert.equal((await put(`/admin/packages/${vds}`, pkg('vds', 2, [vc]))).statusCode, 200);
  refused(await put(`/admin/pools/${even}`, poolBody('Even', pveConn, 2, { cpuOvercommit: 2 })), { cpuOvercommit: 'GUARANTEE_IN_USE' });
  await gone(id);
  for (const cpuOvercommit of [2, 1]) assert.equal((await put(`/admin/pools/${even}`, poolBody('Even', pveConn, 2, { cpuOvercommit }))).statusCode, 200);
  assert.equal((await put(`/admin/packages/${vds}`, pkg('vds', 2, [vc, even]))).statusCode, 200);
});

test('a dedicated server counts with its weight in the location, in a growth too, and raw in the quota', async () => {
  const quote = async (packageId) => (await post('/catalog/quote', { type: 'package', poolId: vc, packageId, imageId: vcImage }, user)).json();
  assert.deepEqual((await quote(vds)).type, { key: 'vds', guarantee: 'dedicated' });
  const id = await built(vc, vds);
  let c = (await poolRow(vc)).capacity;
  assert.deepEqual([c.offered.vcpu, c.reserved.vcpu, c.dedicated, c.available.vcpu], [16, 8, { vcpu: 2, memoryMb: 2048 }, 8]);
  assert.equal((await quote(vps)).quota.usage.vcpu, 2);
  // The claim follows the evidence, in all three lists: none before the worker has seen the reservation, nor after it is taken back.
  const claims = async () => (await Promise.all([get(`/servers/${id}`, user).then((r) => r.json().server), ...[['/servers', user], ['/admin/servers', admin]].map(async ([path, who]) =>
    (await get(path, who)).json().servers.find((x) => x.id === id))])).map((x) => [x.guarantee, x.guaranteePending]);
  assert.deepEqual(await claims(), Array(3).fill([null, true]));
  await pool.query('UPDATE servers SET reserved_at = now() WHERE id = $1', [id]);
  assert.deepEqual(await claims(), Array(3).fill(['reserved', false]));
  await pool.query('UPDATE servers SET reserved_at = NULL WHERE id = $1', [id]);
  assert.deepEqual(await claims(), Array(3).fill([null, true]));
  const s = (await get(`/servers/${id}`, user)).json().server;
  assert.deepEqual([s.typeKey, s.typeNameTr, s.typeNameEn, s.typeIcon, 'dedicated' in s, 'reserved' in s], ['vds', 'VDS', 'VDS', 'cpu', false, false]);
  // One of 4 vCPU would cost 16: only 8 are left.
  assert.deepEqual([(await quote(vdsLarge)).capacityAvailable, (await quote(vds)).capacityAvailable], [false, true]);
  const a = (await get(`/catalog/availability?poolId=${vc}`, user)).json().packages;
  assert.deepEqual([a[vdsLarge].capacity, a[vds].capacity, a[vps].capacity], [false, true, true]);
  assert.equal((await order(vc, vdsLarge)).json().code, 'CAPACITY_EXHAUSTED');
  // Another type is refused, as a package and as a custom shape.
  refused(await post(`/servers/${id}/resize/quote`, { type: 'package', packageId: vps }, user), { packageId: 'TYPE_CHANGE_NOT_SUPPORTED' });
  refused(await post(`/servers/${id}/resize`, { type: 'custom', vcpu: 4, memoryMb: 4096, diskGb: 40 }, user), { type: 'TYPE_CHANGE_NOT_SUPPORTED' });
  // Two vCPU more take the 8 that are left, while the resize is still open.
  const grown = await post(`/servers/${id}/resize`, { type: 'package', packageId: vdsLarge }, user);
  assert.equal(grown.statusCode, 202, grown.body);
  c = (await poolRow(vc)).capacity;
  assert.deepEqual([c.reserved.vcpu, c.dedicated.vcpu, c.available.vcpu], [16, 4, 0]);
  assert.equal((await order(vc, vps)).json().code, 'CAPACITY_EXHAUSTED');
  // Failed: the room is back; with 2 of it taken, the retry (8) no longer fits.
  const op = grown.json().operation.id;
  await pool.query("UPDATE operations SET status = 'failed', error_code = 'TASK_FAILED', finished_at = now() WHERE id = $1", [op]);
  await pool.query('UPDATE servers SET price_monthly = 30, package_id = $2 WHERE id = $1', [id, vds]);
  const small = await built(vc, vps);
  const plain = (await get(`/servers/${small}`, user)).json().server;
  assert.deepEqual([plain.guarantee, plain.guaranteePending, (await poolRow(vc)).capacity.available.vcpu], [null, false, 6]);
  assert.equal((await post(`/admin/operations/${op}/retry`)).json().code, 'CAPACITY_EXHAUSTED');
  await gone(small);
  // Ended because the reservation was not applied: the worker left the new price and package, so the retry adds nothing to them.
  await pool.query("UPDATE operations SET error_code = 'RESERVATION_NOT_APPLIED' WHERE id = $1", [op]);
  await pool.query('UPDATE servers SET price_monthly = 80, package_id = $2 WHERE id = $1', [id, vdsLarge]);
  const retried = await post(`/admin/operations/${op}/retry`);
  assert.equal(retried.statusCode, 202, retried.body);
  assert.deepEqual(await one('SELECT price_monthly::text AS p, package_id FROM servers WHERE id = $1', [id]), { p: '80.00', package_id: vdsLarge });
  await pool.query("UPDATE operations SET status = 'succeeded', finished_at = now() WHERE id = $1", [op]);
  await gone(id);
});

test('what changes while an order waits for its locks refuses it', async () => {
  // A type of its own, so that making it inactive touches nothing else.
  assert.equal((await post('/admin/server-types', { ...game, key: 'late' })).statusCode, 201);
  const late = (await post('/admin/packages', pkg('late', 1, [vc], { typeKey: 'late' }))).json().id;
  refused(await whileWaiting("UPDATE server_types SET active = false WHERE key = 'late'", [], () => order(vc, late)), { packageId: 'NOT_AVAILABLE' });
  refused(await whileWaiting('UPDATE resource_pools SET cpu_overcommit = 4 WHERE id = $1', [even], () => order(even, vds)), { packageId: 'GUARANTEE_NOT_ENFORCED' });
  refused(await order(even, vds), { packageId: 'GUARANTEE_NOT_ENFORCED' });
  assert.ok(!(await get('/catalog', user)).json().packages.find((p) => p.id === vds).poolIds.includes(even), 'not shown there either');
  await pool.query('UPDATE resource_pools SET cpu_overcommit = 1 WHERE id = $1', [even]);
  refused(await whileWaiting('UPDATE resource_pools SET active = false WHERE id = $1', [vc], () => order(vc, vps)), { poolId: 'NOT_AVAILABLE' });
  await pool.query('UPDATE resource_pools SET active = true WHERE id = $1', [vc]);
  // The capacity is that of the pool as it is now: at 1x with half kept back 2 vCPU are offered, and the first server fills them.
  const first = await built(vc, vds);
  const r = await whileWaiting('UPDATE resource_pools SET cpu_overcommit = 1, reserve_cpu_pct = 50 WHERE id = $1', [vc], () => order(vc, vps));
  assert.deepEqual([r.statusCode, r.json().code], [409, 'CAPACITY_EXHAUSTED'], r.body);
  await pool.query('UPDATE resource_pools SET cpu_overcommit = 4, reserve_cpu_pct = 0 WHERE id = $1', [vc]);
  await gone(first);
  assert.equal((await one("SELECT count(*)::int AS n FROM servers WHERE state <> 'deleted'")).n, 0);
});

test('an imported server gets the default type and is not dedicated, also where dedicated servers are sold', async () => {
  // The adapter's answer to the rename, and a password it can be asked with; both as they were afterwards.
  const was = [process.env.VMWARE_SERVICE_URL, process.env.VMWARE_SERVICE_TOKEN_FILE];
  const dir = mkdtempSync(join(tmpdir(), 'lvm-types-'));
  writeFileSync(join(dir, 'token'), 'stub');
  const stub = createServer((req, res) => { req.resume(); res.setHeader('content-type', 'application/json'); res.end('{"diskGb": 30}'); });
  await new Promise((done) => stub.listen(0, '127.0.0.1', done));
  const { password_enc: locked } = await one('SELECT password_enc FROM vmware_connections WHERE id = $1', [vcConn]);
  try {
    process.env.VMWARE_SERVICE_URL = `http://127.0.0.1:${stub.address().port}`;
    process.env.VMWARE_SERVICE_TOKEN_FILE = join(dir, 'token');
    await pool.query('UPDATE vmware_connections SET password_enc = $2 WHERE id = $1', [vcConn, encryptSecret('pw', vcConn)]);
    assert.equal((await post('/admin/server-types', { ...game, key: 'taken-over' })).statusCode, 201);
    assert.equal((await put('/admin/settings/server-types', { defaultKey: 'taken-over', showOnOrder: true })).statusCode, 200);
    await pool.query("INSERT INTO vmware_vms (connection_id, moref, name, power_state, host_moref, cpu, memory_mb) VALUES ($1, 'vm-900', 'legacy', 'poweredOff', 'host-1', 2, 2048)", [vcConn]);
    const r = await post('/admin/import', { name: 'legacy', ownerEmail: 'u@example.test', poolId: vc, vmMoref: 'vm-900', imageId: vcImage });
    assert.ok(r.statusCode < 300, r.body);
    const id = r.json().serverId;
    assert.deepEqual(await one('SELECT type_key, dedicated, state FROM servers WHERE id = $1', [id]), { type_key: 'taken-over', dedicated: false, state: 'ready' });
    const s = (await get(`/servers/${id}`, user)).json().server;
    assert.deepEqual([s.typeKey, s.typeNameEn, s.guarantee], ['taken-over', 'Game', null]);
    assert.equal((await poolRow(vc)).capacity.reserved.vcpu, 2, 'counted as it is, not weighted');
    await gone(id);
  } finally {
    await pool.query('UPDATE vmware_connections SET password_enc = $2 WHERE id = $1', [vcConn, locked]);
    for (const [i, k] of ['VMWARE_SERVICE_URL', 'VMWARE_SERVICE_TOKEN_FILE'].entries()) { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; }
    stub.closeAllConnections();
    await new Promise((done) => stub.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dedicated servers are not sold in a virtual data center', async () => {
  const vdc = await post('/admin/vdcs', { name: 'dc', ownerId: userId, poolId: vc, vcpu: 4, memoryMb: 8192, diskGb: 200, maxServers: 2 });
  assert.equal(vdc.statusCode, 201, vdc.body);
  const inside = { vdcId: vdc.json().id, imageId: vcImage, vcpu: 2, memoryMb: 2048, diskGb: 40, sshKeyIds: [keyId] };
  refused(await post('/servers', { ...inside, packageId: vds, name: 'in-1' }, user), { packageId: 'NOT_AVAILABLE' });
  const r = await post('/servers', { ...inside, name: 'in-2' }, user);
  assert.equal(r.statusCode, 202, r.body);
  assert.deepEqual(await one('SELECT type_key, dedicated FROM servers WHERE id = $1', [r.json().serverId]), { type_key: 'vps', dedicated: false });
  // Its servers live in the allocation: the pool's reserved figure is the allocation alone.
  assert.equal((await poolRow(vc)).capacity.reserved.vcpu, 4);
});

test('a location whose connection cannot make servers is marked, not sold, and still resizes the servers that are there', async () => {
  const shown = async () => (await get('/catalog', user)).json().pools.find((p) => p.id === even).capabilities.create;
  const offer = async () => [(await get(`/catalog/availability?poolId=${even}`, user)).json().packages[vps].capacity,
    (await post('/catalog/quote', { type: 'package', poolId: even, packageId: vps, imageId: pveImage }, user)).json().capacityAvailable];
  assert.deepEqual([await shown(), (await poolRow(even)).canCreate, ...await offer()], [true, true, true, true]);
  // The account lost the right to clone; a standalone ESXi is the same case with nothing to gain back.
  await pool.query(`UPDATE vmware_connections SET operations = '{"cloneFromImage": false}' WHERE id = $1`, [pveConn]);
  assert.deepEqual([await shown(), (await poolRow(even)).canCreate, ...await offer()], [false, false, false, false]);
  const r = await order(even, vps);
  assert.deepEqual([r.statusCode, r.json().code], [409, 'PROVISIONING_NOT_SUPPORTED']);
  // The package itself stays in the catalog: a resize chooses from it.
  assert.ok((await get('/catalog', user)).json().packages.find((p) => p.id === vps).poolIds.includes(even));
  await pool.query(`UPDATE vmware_connections SET operations = '{"cloneFromImage": true}' WHERE id = $1`, [pveConn]);
  await pool.query("UPDATE vmware_connections SET kind = 'esxi' WHERE id = $1", [pveConn]);
  assert.deepEqual([await shown(), (await poolRow(even)).canCreate, (await poolRow(even)).guarantee], [false, false, null], 'whatever was stored');
  await pool.query("UPDATE vmware_connections SET kind = 'proxmox' WHERE id = $1", [pveConn]);
  assert.equal(await shown(), true);
});
