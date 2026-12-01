// Storage of a location, load balancing, address history and name patterns, against a real PostgreSQL and Redis
// (destructive, like the other files here). No hypervisor and no worker: what the worker measures is written by hand, and
// a move that is started stays open.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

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

const { runBalance } = await import('../../dist/balance.js');
const { checkLimits } = await import('../../dist/limits.js');
const { pickDatastore } = await import('../../../worker/placement.mjs');

let app, admin, customer, customerId, poolId, imageId, packageId, sshKey, connectionId;
const csrf = { 'x-lightning-csrf': '1', origin: 'http://localhost', host: 'localhost' };
const password = 'correct horse battery staple', GiB = 2 ** 30;
const cookieOf = (res) => res.headers['set-cookie']?.toString().match(/lvm.session_token=([^;]+)/)?.[1];
const call = (method, path, cookie, payload, headers = {}) => app.inject({ method, url: path, payload, headers: { ...csrf, ...headers, ...(cookie && { cookie: `lvm.session_token=${cookie}` }) } });
const one = async (sql, args = []) => (await pool.query(sql, args)).rows[0];
let n = 0;
const order = (cookie, extra = {}) => call('POST', '/servers', cookie, { type: 'package', poolId, packageId, imageId, name: `s-${++n}`, sshKeyIds: [sshKey], ...extra }, { 'idempotency-key': randomUUID() });
const built = async (host, store, load = {}) => {
  const r = await order(customer);
  assert.equal(r.statusCode, 202, r.body);
  const id = r.json().serverId;
  await pool.query("UPDATE servers SET state = 'ready', vm_moref = $2 WHERE id = $1", [id, `vm-${n}`]);
  await pool.query("UPDATE operations SET status = 'succeeded', finished_at = now() - interval '1 hour' WHERE server_id = $1", [id]);
  await pool.query('INSERT INTO server_placement (server_id, datastore_moref, host_moref, bytes, cpu_mhz, memory_mb, measured_at) VALUES ($1, $2, $3, $4, $5, $6, now())',
    [id, store, host, load.bytes ?? 40 * GiB, load.cpu ?? 100, load.memory ?? 2048]);
  return id;
};
const store = (moref, capacity, free, uncommitted = 0) => pool.query('UPDATE vmware_datastores SET capacity_bytes = $2, free_bytes = $3, uncommitted_bytes = $4, refreshed_at = now() WHERE moref = $1', [moref, capacity * GiB, free * GiB, uncommitted * GiB]);
const set = (body) => call('PUT', `/admin/pools/${poolId}/storage`, admin, body);
const shown = async () => (await call('GET', `/admin/pools/${poolId}/storage`, admin)).json();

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
  await call('PUT', '/admin/settings', admin, { registrationOpen: true });
  await pool.query("UPDATE quotas SET max_servers = NULL, max_vcpu = NULL, max_memory_mb = NULL, max_disk_gb = NULL WHERE scope = 'default'");
  connectionId = randomUUID();
  await pool.query(`INSERT INTO vmware_connections (id, name, kind, host, port, username, password_enc, tls_mode, product, write_api, operations)
    VALUES ($1, 'Fixture', 'vcenter', 'vc.example.test', 443, 'svc', $2, 'system', '{}', 'available', '{"cloneFromImage": true}')`, [connectionId, encryptSecret('pw', 'not-this-connection')]);
  imageId = (await one("INSERT INTO os_images (name, family, connection_id, template_moref) VALUES ('Debian', 'linux', $1, 'tpl-1') RETURNING id", [connectionId])).id;
  packageId = (await one("INSERT INTO packages (name, vcpu, memory_mb, disk_gb, price_monthly, currency) VALUES ('small', 2, 2048, 40, 30, 'TRY') RETURNING id")).id;
  for (const h of ['h1', 'h2']) await pool.query("INSERT INTO vmware_hosts (connection_id, moref, name, hardware_uuid, cpu_cores, memory_bytes, parent, connection_state, in_maintenance) VALUES ($1, $2, $2, $2, 64, $3, 'c1', 'connected', false)", [connectionId, h, 512 * GiB]);
  for (const d of ['d1', 'd2']) await pool.query("INSERT INTO vmware_datastores (connection_id, moref, name, capacity_bytes, free_bytes, accessible, host_morefs) VALUES ($1, $2, $2, $3, $3, true, '{h1,h2}')", [connectionId, d, 1000 * GiB]);
  poolId = (await one(`INSERT INTO resource_pools (name, location, connection_id, compute_moref, datastore_morefs, network_moref, reserve_storage_pct) VALUES ('P', 'İstanbul', $1, 'c1', '{d1,d2}', 'net-1', 0) RETURNING id`, [connectionId])).id;
  await pool.query('INSERT INTO package_pools (package_id, pool_id) VALUES ($1, $2)', [packageId, poolId]);
  await pool.query("INSERT INTO ip_pools (name, pool_id, cidr, gateway, range_start, range_end) VALUES ('P', $1, '198.51.100.0/24', '198.51.100.1', '198.51.100.10', '198.51.100.200')", [poolId]);
  const r = await call('POST', '/auth/sign-up/email', undefined, { name: '', email: 'c@example.test', password });
  customer = cookieOf(r); customerId = r.json().user.id;
  sshKey = (await one("INSERT INTO ssh_keys (owner_id, name, public_key, fingerprint) VALUES ($1, 'k', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtureFix k', 'fp') RETURNING id", [customerId])).id;
});
after(async () => { await notificationQueue.close(); await app?.close(); await closeConnections(); });

test('where a new disk goes: by the rule, never to a closed or full datastore; a disk being made takes its room', async () => {
  const pick = (gb) => pickDatastore(pool, { pool_id: poolId, disk_gb: gb });
  await store('d1', 1000, 500); await store('d2', 1000, 300);
  assert.equal(await pick(40), 'd1');
  assert.equal((await set({ policy: 'best_fit' })).statusCode, 200);
  assert.equal(await pick(40), 'd2');
  assert.equal(await pick(400), 'd1', 'it fits only there');
  assert.equal((await set({ policy: 'in_order', order: ['d2', 'd1'] })).statusCode, 200);
  assert.equal(await pick(40), 'd2');
  await set({ paused: ['d2'] });
  assert.equal(await pick(40), 'd1');
  assert.equal(await pick(600), undefined);
  await set({ policy: 'most_free', paused: [], order: ['d1', 'd2'] });
  await store('d1', 1000, 150);  // 85 % used: over the limit of 80, d2 (70 %) comes first
  assert.equal(await pick(40), 'd2');
  await store('d1', 1000, 500, 480); // thin disks promised nearly all of it
  assert.equal(await pick(40), 'd2');
  await store('d1', 1000, 500);
  const id = (await order(customer)).json().serverId;
  await pool.query("INSERT INTO server_placement (server_id, datastore_moref) VALUES ($1, 'd1')", [id]);
  const d1 = (await shown()).datastores.find((d) => d.moref === 'd1');
  assert.equal(d1.pendingBytes, 40 * GiB);
  assert.equal(d1.roomBytes, 460 * GiB);
  await pool.query("UPDATE server_placement SET bytes = $2, measured_at = now() WHERE server_id = $1", [id, 40 * GiB]);
  assert.equal((await shown()).datastores.find((d) => d.moref === 'd1').pendingBytes, 0);
  for (const bad of [{ policy: 'x' }, { paused: ['nope'] }, { order: ['d1'] }, { order: ['d1', 'd1'] }, { namePattern: 'A' }, { mode: 'x' }]) assert.equal((await set(bad)).statusCode, 400, JSON.stringify(bad));
});

test('an order whose disk fits on no single datastore is refused', async () => {
  await store('d1', 100, 30); await store('d2', 100, 30);
  const r = await order(customer);
  assert.equal(r.statusCode, 409, r.body);
  await store('d1', 1000, 30, 0); await store('d2', 1000, 30, 0);
  await pool.query('UPDATE resource_pools SET storage_overcommit = 1 WHERE id = $1', [poolId]);
  const before = await pool.query('SELECT 1 FROM servers');
  const again = await order(customer);
  assert.equal(again.json().code === 'DATASTORE_FULL' || again.json().code === 'CAPACITY_EXHAUSTED', true, again.body);
  assert.equal((await pool.query('SELECT 1 FROM servers')).rowCount, before.rowCount);
  await store('d1', 1000, 500); await store('d2', 1000, 500);
});

test('a host over its limit: suggested, then moved; one move at a time', async () => {
  const big = await built('h1', 'd1', { cpu: 2000 });
  const load = async (h, cpu) => { for (const m of [1, 6]) await pool.query("INSERT INTO host_loads (connection_id, host_moref, at, cpu_mhz, cpu_total_mhz, memory_mb, memory_total_mb) VALUES ($1, $2, now() - make_interval(mins => $3), $4, 10000, 1000, 100000)", [connectionId, h, m, cpu]); };
  await load('h1', 9500); await load('h2', 1000);
  await runBalance();
  assert.equal((await pool.query('SELECT 1 FROM balance_moves')).rowCount, 0, 'off by default');
  assert.equal((await set({ mode: 'suggest' })).statusCode, 200);
  await runBalance(); await runBalance();
  let { moves } = await shown();
  assert.deepEqual(moves.map((m) => [m.serverId, m.outcome, m.source, m.target]), [[big, 'suggested', 'h1', 'h2']]);
  await set({ mode: 'auto' });
  await pool.query('UPDATE servers SET locked = true WHERE id = $1', [big]);
  await runBalance();
  assert.equal((await pool.query("SELECT 1 FROM operations WHERE kind = 'migrate'")).rowCount, 0, 'a locked server stays');
  await pool.query('UPDATE servers SET locked = false WHERE id = $1', [big]);
  await runBalance(); await runBalance();
  assert.deepEqual((await pool.query("SELECT server_id, params->>'host' AS host FROM operations WHERE kind = 'migrate'")).rows, [{ server_id: big, host: 'h2' }]);
  ({ moves } = await shown());
  assert.equal(moves[0].outcome, 'started', JSON.stringify(moves[0]));
  await pool.query("UPDATE operations SET status = 'succeeded', finished_at = now() - interval '1 hour' WHERE kind = 'migrate'");
  await pool.query('DELETE FROM host_loads');
  await set({ mode: 'off' });
});

test('emptying a datastore moves its servers and closes it; a platform that cannot move refuses both', async () => {
  const r = await call('POST', `/admin/pools/${poolId}/storage/d1/evacuate`, admin);
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().started.length, 1);
  assert.deepEqual((await shown()).datastores.map((d) => d.paused), [true, false]);
  assert.equal((await pool.query("SELECT 1 FROM operations WHERE kind = 'migrate' AND params->>'datastore' = 'd2'")).rowCount, 1);
  await set({ paused: [] });
  await pool.query("UPDATE vmware_connections SET kind = 'esxi'");
  assert.equal((await set({ mode: 'auto' })).statusCode, 409);
  assert.equal((await call('POST', `/admin/pools/${poolId}/storage/d1/evacuate`, admin)).statusCode, 409);
  assert.equal((await shown()).canMove, false);
  await pool.query("UPDATE vmware_connections SET kind = 'vcenter'");
  assert.ok([401, 403, 404].includes((await call('GET', `/admin/pools/${poolId}/storage`, customer)).statusCode));
  assert.ok([401, 403, 404].includes((await call('GET', '/admin/ip-history', customer)).statusCode));
});

test('the history of an address: given, renamed, handed over, taken back', async () => {
  const id = await built('h2', 'd2');
  const of = async () => (await call('GET', `/admin/ip-history?serverId=${id}`, admin)).json().history;
  let h = await of();
  assert.equal(h.length, 1);
  assert.equal(h[0].owner, 'c@example.test'); assert.equal(h[0].releasedAt, null); assert.equal(h[0].serverExists, true);
  await pool.query("UPDATE servers SET name = 'renamed' WHERE id = $1", [id]);
  assert.equal((await of())[0].serverName, 'renamed');
  const boss = (await one("SELECT id FROM users WHERE email = 'boss@example.test'")).id;
  await pool.query('UPDATE servers SET owner_id = $2 WHERE id = $1', [id, boss]);
  h = await of();
  assert.deepEqual(h.map((e) => [e.owner, !!e.releasedAt]), [['boss@example.test', false], ['c@example.test', true]]);
  await pool.query('DELETE FROM ip_allocations WHERE server_id = $1', [id]);
  assert.ok((await of()).every((e) => e.releasedAt));
  const find = async (q) => (await call('GET', `/admin/ip-history?q=${encodeURIComponent(q)}`, admin)).json().history.length;
  assert.equal(await find('renamed'), 2);
  assert.equal(await find('%'), 0, 'a wildcard is only a character');
});

test('names from a pattern: given when left out, fixed for customers when they may not choose', async () => {
  const save = (naming) => call('PUT', '/admin/settings/servers', admin, { naming });
  assert.equal((await save({ pattern: 'A{nobody}' })).json().fields['naming.pattern'], 'NAME_PATTERN_INVALID');
  assert.equal((await save({ pattern: 'vm-[0-9]' })).json().fields['naming.pattern'], 'NAME_PATTERN_NARROW');
  assert.equal((await save({ pattern: 'acme-{location}-vm-[a-z0-9]{6}' })).statusCode, 200);
  assert.match((await call('GET', `/catalog/server-name?poolId=${poolId}&imageId=${imageId}`, customer)).json().name, /^acme-istanbul-vm-[a-z0-9]{6}$/);
  const name = async (r) => { assert.equal(r.statusCode, 202, r.body); return (await one('SELECT name FROM servers WHERE id = $1', [r.json().serverId])).name; };
  assert.match(await name(await order(customer, { name: undefined })), /^acme-istanbul-vm-/);
  assert.equal(await name(await order(customer, { name: 'mine' })), 'mine');
  await save({ customerMayChoose: false });
  const fixed = await order(customer, { name: 'mine-too' });
  assert.match(await name(fixed), /^acme-istanbul-vm-/);
  const rename = await call('PUT', `/servers/${fixed.json().serverId}/name`, customer, { name: 'other' });
  assert.equal(rename.json().code, 'NAME_FIXED', rename.body);
  assert.deepEqual((await call('GET', '/catalog', customer)).json().naming, { auto: true, fixed: true });
  assert.deepEqual((await call('GET', '/catalog', admin)).json().naming, { auto: true, fixed: false });
  await save({ pattern: '', customerMayChoose: true });
  assert.equal((await order(customer, { name: undefined })).statusCode, 400);
});

test('limits: the default, one host, many at once; what is not given stays, null goes back', async () => {
  const path = '/admin/host-limits';
  const put = (body) => call('PUT', path, admin, body);
  const at = (moref) => ({ connectionId, moref });
  const of = async () => Object.fromEntries((await call('GET', path, admin)).json().hosts.map((h) => [h.moref, h]));
  assert.deepEqual((await call('GET', path, admin)).json().defaults, { cpuPct: 90, memoryPct: 90, storagePct: 80, minutes: 15, stopSales: true, alert: true });
  assert.equal((await call('PUT', `${path}/defaults`, admin, { cpuPct: 85 })).statusCode, 200);
  assert.equal((await of()).h1.limits.cpuPct, 85);
  assert.equal((await put({ hosts: [at('h1')], limits: { cpuPct: 70, stopSales: false } })).statusCode, 200);
  assert.equal((await put({ hosts: [at('h1'), at('h2')], limits: { memoryPct: 75 } })).statusCode, 200);
  const now = await of();
  assert.deepEqual([now.h1.limits.cpuPct, now.h1.limits.memoryPct, now.h1.limits.stopSales, now.h2.limits.cpuPct, now.h2.limits.memoryPct], [70, 75, false, 85, 75]);
  assert.equal((await put({ hosts: [at('h1'), at('nope')], limits: { cpuPct: 60 } })).statusCode, 404);
  assert.equal((await of()).h1.limits.cpuPct, 70, 'one unknown host: none changes');
  for (const bad of [{ hosts: [], limits: { cpuPct: 60 } }, { hosts: [at('h1')], limits: {} }, { hosts: [at('h1')], limits: { cpuPct: 49 } }, { hosts: [at('h1')], limits: { alert: 'x' } }]) assert.equal((await put(bad)).statusCode, 400);
  assert.equal((await call('PUT', `${path}/defaults`, admin, { cpuPct: null })).statusCode, 400);
  assert.equal((await call('PUT', path, customer, { hosts: [at('h1')], limits: { cpuPct: 60 } })).statusCode, 403);
  await put({ hosts: [at('h1'), at('h2')], limits: { cpuPct: null, memoryPct: null, stopSales: null } });
  assert.equal((await pool.query('SELECT 1 FROM host_limits')).rowCount, 0);
  await call('PUT', `${path}/defaults`, admin, { cpuPct: 90 });
});

test('over the limits a location stops selling when no host is left; staff still may; it opens again by itself', async () => {
  const load = async (h, cpu) => { await pool.query('DELETE FROM host_loads WHERE host_moref = $1', [h]);
    for (const m of [1, 6]) await pool.query("INSERT INTO host_loads (connection_id, host_moref, at, cpu_mhz, cpu_total_mhz, memory_mb, memory_total_mb) VALUES ($1, $2, now() - make_interval(mins => $3), $4, 10000, 1000, 100000)", [connectionId, h, m, cpu]); };
  await load('h1', 9500); await load('h2', 2000);
  await checkLimits();
  assert.equal((await order(customer)).statusCode, 202, 'one host is free');
  await load('h2', 9200);
  await checkLimits();
  const r = await order(customer);
  assert.equal(r.json().code, 'LOCATION_BUSY', r.body);
  assert.equal((await call('GET', `/catalog/availability?poolId=${poolId}`, customer)).json().packages[packageId].capacity, false);
  assert.equal((await shown()).salesStopped, 'cpu');
  const boss = (await one("SELECT id FROM users WHERE email = 'boss@example.test'")).id;
  const bossKey = (await one("INSERT INTO ssh_keys (owner_id, name, public_key, fingerprint) VALUES ($1, 'k', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureFixtureFixtureFixtureFixtureFixtureFix b', 'fp2') RETURNING id", [boss])).id;
  assert.equal((await order(admin, { sshKeyIds: [bossKey] })).statusCode, 202, 'staff may');
  await call('PUT', '/admin/host-limits', admin, { hosts: [{ connectionId, moref: 'h2' }], limits: { stopSales: false } });
  assert.equal((await order(customer)).statusCode, 202, 'a host whose limit stops no sales');
  await call('PUT', '/admin/host-limits', admin, { hosts: [{ connectionId, moref: 'h2' }], limits: { stopSales: null } });
  await load('h2', 8800); await checkLimits();
  assert.equal((await order(customer)).json().code, 'LOCATION_BUSY', 'just below is not free yet');
  await load('h2', 5000); await checkLimits();
  assert.equal((await order(customer)).statusCode, 202);
  await pool.query('DELETE FROM host_loads'); await checkLimits();
  assert.equal((await pool.query("SELECT 1 FROM over_limits WHERE kind = 'host'")).rowCount, 0, 'nothing measured stops nobody');
  await store('d1', 1000, 150); await store('d2', 1000, 180); await checkLimits();
  assert.equal((await shown()).salesStopped, 'storage');
  assert.equal((await order(customer)).json().code, 'LOCATION_BUSY');
  await store('d2', 1000, 600); await checkLimits();
  assert.equal((await order(customer)).statusCode, 202);
});

test('a location\'s own name pattern comes before the panel\'s', async () => {
  assert.equal((await set({ namePattern: 'ist-[a-z]{8}' })).statusCode, 200);
  assert.match((await call('GET', `/catalog/server-name?poolId=${poolId}`, customer)).json().name, /^ist-[a-z]{8}$/);
  assert.equal((await set({ namePattern: 'bad{' })).statusCode, 400);
  assert.equal((await set({ namePattern: '' })).statusCode, 200);
  assert.equal((await call('GET', `/catalog/server-name?poolId=${poolId}`, customer)).json().name, null);
  const save = (b) => call('PUT', '/admin/settings/servers', admin, b);
  assert.equal((await save({ naming: { vmLabel: 'lvm-{name}' } })).statusCode, 400);
  assert.equal((await save({ naming: { vmLabel: 'fixed' } })).statusCode, 400);
  assert.equal((await save({ naming: { vmLabel: 'prod_{name}' }, ipHistoryMonths: 24 })).statusCode, 200);
  assert.equal((await save({ ipHistoryMonths: -1 })).statusCode, 400);
});
