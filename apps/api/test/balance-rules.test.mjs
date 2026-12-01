// Which server moves when a host or datastore is over its limits.
import test from 'node:test';
import assert from 'node:assert/strict';
const { hostMove, storeMove, overloaded } = await import('../dist/balance-rules.js');

const limits = { cpu: 90, memory: 90, storage: 80 };
const host = (moref, cpu, memory = 40, over = {}) => ({ moref, usable: true, cpuTotalMhz: 10000, memoryTotalMb: 100000, samples: [{ cpu, memory }, { cpu, memory }], ...over });
const store = (moref, used, over = {}) => ({ moref, usable: true, capacityBytes: 1000, freeBytes: 1000 - used * 10, roomBytes: 1000 - used * 10, hosts: ['h1', 'h2', 'h3'], ...over });
const vm = (id, over = {}) => ({ id, host: 'h1', datastore: 'd1', cpuMhz: 1500, memoryMb: 4000, bytes: 100, movable: true, ...over });

test('only a load that lasts counts', () => {
  assert.equal(overloaded(host('h1', 95), limits), 'cpu');
  assert.equal(overloaded(host('h1', 20, 95), limits), 'memory');
  assert.equal(overloaded(host('h1', 0, 0, { samples: [{ cpu: 99, memory: 10 }, { cpu: 60, memory: 10 }] }), limits), null);
  assert.equal(overloaded(host('h1', 0, 0, { samples: [{ cpu: 99, memory: 10 }] }), limits), null, 'measured once');
});

test('the smallest server that helps goes to the least loaded host that stays clear of the limits', () => {
  const hosts = [host('h1', 95), host('h2', 50), host('h3', 30)];
  assert.deepEqual(hostMove(hosts, [store('d1', 10)], [vm('big', { cpuMhz: 4000 }), vm('fits', { cpuMhz: 1500 }), vm('tiny', { cpuMhz: 100 })], limits), { server: 'fits', reason: 'cpu', source: 'h1', target: 'h3' });
  assert.equal(hostMove([host('h1', 95), host('h2', 75)], [store('d1', 10)], [vm('a')], limits), null, 'it would only move the problem');
  assert.equal(hostMove([host('h1', 95), host('h2', 10, 85)], [store('d1', 10)], [vm('a')], limits), null, 'the other limit counts too');
  assert.equal(hostMove([host('h1', 95), host('h2', 10, 40, { usable: false })], [store('d1', 10)], [vm('a')], limits), null);
  assert.equal(hostMove([host('h1', 95), host('h2', 10)], [store('d1', 10, { hosts: ['h1'] })], [vm('a')], limits), null, 'a local disk cannot follow');
  assert.equal(hostMove([host('h1', 95), host('h2', 10)], [store('d1', 10)], [vm('a', { movable: false })], limits), null);
  assert.equal(hostMove([host('h1', 80), host('h2', 10)], [store('d1', 10)], [vm('a')], limits), null);
});

test('a full datastore gives a disk to one that keeps room', () => {
  assert.deepEqual(storeMove([store('d1', 85), store('d2', 30)], [vm('a'), vm('b', { bytes: 300 })], limits), { server: 'a', reason: 'storage', source: 'd1', target: 'd2' });
  assert.equal(storeMove([store('d1', 85), store('d2', 70)], [vm('a')], limits), null);
  assert.equal(storeMove([store('d1', 85), store('d2', 30, { hosts: ['h9'] })], [vm('a')], limits), null);
  assert.equal(storeMove([store('d1', 85), store('d2', 30, { roomBytes: 50 })], [vm('a')], limits), null);
  assert.equal(storeMove([store('d1', 79), store('d2', 30)], [vm('a')], limits), null);
});
