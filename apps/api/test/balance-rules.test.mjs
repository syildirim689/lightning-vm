// Which server moves when a host or datastore is over its limits.
import test from 'node:test';
import assert from 'node:assert/strict';
const { hostMove, storeMove, overloaded, hostState, storeOver } = await import('../dist/balance-rules.js');

const limits = { cpu: 90, memory: 90 };
const host = (moref, cpu, memory = 40, over = {}) => ({ moref, usable: true, cpuTotalMhz: 10000, memoryTotalMb: 100000, limits, samples: [{ cpu, memory }, { cpu, memory }], ...over });
const store = (moref, used, over = {}) => ({ moref, usable: true, capacityBytes: 1000, freeBytes: 1000 - used * 10, roomBytes: 1000 - used * 10, limit: 80, hosts: ['h1', 'h2', 'h3'], ...over });
const vm = (id, over = {}) => ({ id, host: 'h1', datastore: 'd1', cpuMhz: 1500, memoryMb: 4000, bytes: 100, movable: true, ...over });

test('only a load that lasts counts', () => {
  assert.equal(overloaded(host('h1', 95)), 'cpu');
  assert.equal(overloaded(host('h1', 20, 95)), 'memory');
  assert.equal(overloaded(host('h1', 0, 0, { samples: [{ cpu: 99, memory: 10 }, { cpu: 60, memory: 10 }] })), null);
  assert.equal(overloaded(host('h1', 0, 0, { samples: [{ cpu: 99, memory: 10 }] })), null, 'measured once');
});

test('the smallest server that helps goes to the least loaded host that stays clear of the limits', () => {
  const hosts = [host('h1', 95), host('h2', 50), host('h3', 30)];
  assert.deepEqual(hostMove(hosts, [store('d1', 10)], [vm('big', { cpuMhz: 4000 }), vm('fits', { cpuMhz: 1500 }), vm('tiny', { cpuMhz: 100 })]), { server: 'fits', reason: 'cpu', source: 'h1', target: 'h3' });
  assert.equal(hostMove([host('h1', 95), host('h2', 75)], [store('d1', 10)], [vm('a')]), null, 'it would only move the problem');
  assert.equal(hostMove([host('h1', 95), host('h2', 10, 85)], [store('d1', 10)], [vm('a')]), null, 'the other limit counts too');
  assert.equal(hostMove([host('h1', 95), host('h2', 10, 40, { usable: false })], [store('d1', 10)], [vm('a')]), null);
  assert.equal(hostMove([host('h1', 95), host('h2', 10)], [store('d1', 10, { hosts: ['h1'] })], [vm('a')]), null, 'a local disk cannot follow');
  assert.equal(hostMove([host('h1', 95), host('h2', 10)], [store('d1', 10)], [vm('a', { movable: false })]), null);
  assert.equal(hostMove([host('h1', 80), host('h2', 10)], [store('d1', 10)], [vm('a')]), null);
});

test('a full datastore gives a disk to one that keeps room', () => {
  assert.deepEqual(storeMove([store('d1', 85), store('d2', 30)], [vm('a'), vm('b', { bytes: 300 })]), { server: 'a', reason: 'storage', source: 'd1', target: 'd2' });
  assert.equal(storeMove([store('d1', 85), store('d2', 70)], [vm('a')]), null);
  assert.equal(storeMove([store('d1', 85), store('d2', 30, { hosts: ['h9'] })], [vm('a')]), null);
  assert.equal(storeMove([store('d1', 85), store('d2', 30, { roomBytes: 50 })], [vm('a')]), null);
  assert.equal(storeMove([store('d1', 79), store('d2', 30)], [vm('a')]), null);
});

test('each host and datastore has its own limits', () => {
  const strict = { cpu: 60, memory: 60 };
  assert.equal(overloaded(host('h1', 65, 10, { limits: strict })), 'cpu');
  assert.equal(hostMove([host('h1', 95), host('h2', 45, 10, { limits: strict })], [store('d1', 10)], [vm('a')]), null, "the target's own limit decides");
  assert.equal(storeMove([store('d1', 65, { limit: 60 }), store('d2', 10)], [vm('a')]).target, 'd2');
});

test('over a limit, and free again only clearly below it', () => {
  assert.equal(hostState(host('h1', 95), null), 'cpu');
  assert.equal(hostState(host('h1', 88), null), null);
  assert.equal(hostState(host('h1', 88), 'cpu'), 'cpu');
  assert.equal(hostState(host('h1', 84), 'cpu'), null);
  assert.equal(hostState(host('h1', 20, 95), 'cpu'), 'memory');
  assert.equal(hostState(host('h1', 0, 0, { samples: [] }), 'cpu'), null, 'not measured any more');
  assert.deepEqual([storeOver(80, 80, false), storeOver(79, 80, false), storeOver(79, 80, true), storeOver(76, 80, true)], [true, false, true, false]);
});
