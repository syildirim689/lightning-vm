// What the report says about datastores, servers and hosts is stored; an adapter that does not say it changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb, ids } from './harness.mjs';
const { savePlacement, pickDatastore } = await import('../placement.mjs');

test('a full report: datastores, placements of servers only, hosts with both measures', async () => {
  const db = fakeDb();
  await savePlacement(db, ids.conn, { datastores: [{ moref: 'ds-1', capacityBytes: 10, freeBytes: 4, uncommittedBytes: 1, accessible: true, maintenanceMode: 'normal' }],
    placed: [{ name: `lvm-${ids.server}`, host: 'h1', datastore: 'ds-1', bytes: 5, cpuMhz: 100, memoryMb: 900 }, { name: 'lvm-img-1', host: 'h1', datastore: 'ds-1', bytes: 1 }],
    hosts: [{ moref: 'h1', connected: true, cpuUsedMhz: 900, cpuTotalMhz: 1000, memUsedMb: 10, memTotalMb: 100 }, { moref: 'h2', connected: true, cpuUsedMhz: 1, cpuTotalMhz: 1000 }, { moref: 'h3', connected: false, cpuTotalMhz: 1, memTotalMb: 1 }] });
  assert.equal(db.ran(/^UPDATE vmware_datastores/).length, 1);
  assert.deepEqual(JSON.parse(db.ran(/^INSERT INTO server_placement/)[0].params[1]).map((p) => p.id), [ids.server]);
  assert.deepEqual(db.ran(/^INSERT INTO host_loads/).map((q) => q.params[1]), ['h1']);
});

test('an adapter without them leaves everything as discovery stored it', async () => {
  const db = fakeDb();
  await savePlacement(db, ids.conn, { hosts: [{ moref: 'h1', connected: true, cpuUsedMhz: 1, cpuTotalMhz: 10 }], vms: [] });
  assert.equal(db.ran(/^(UPDATE|INSERT)/).length, 0);
});

test('the disk is asked for in bytes; no fitting datastore is none', async () => {
  const db = fakeDb({ routes: [[/FROM pool_datastores/, (p) => (p[1] === 20 * 1024 ** 3 ? [{ moref: 'ds-2' }] : [])]] });
  assert.equal(await pickDatastore(db, { pool_id: 'p', disk_gb: 20 }), 'ds-2');
  assert.equal(await pickDatastore(db, { pool_id: 'p', disk_gb: 21 }), undefined);
});
