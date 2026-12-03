// The workload advisor's rules (run with: node --test lib/*.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { needs, pick, snap } from './sizing.ts';

const pkgs = [
  { id: 's', vcpu: 1, memoryMb: 2048, diskGb: 25, priceMonthly: '5' },
  { id: 'm', vcpu: 2, memoryMb: 4096, diskGb: 50, priceMonthly: '10' },
  { id: 'l', vcpu: 4, memoryMb: 8192, diskGb: 100, priceMonthly: '20' },
  { id: 'm2', vcpu: 2, memoryMb: 4096, diskGb: 60, priceMonthly: '12' },
];

test('needs grow with traffic, disk in steps of 5 GB and never below the image minimum', () => {
  assert.deepEqual(needs('website', 'low'), { vcpu: 1, memoryMb: 2048, diskGb: 25 });
  assert.deepEqual(needs('website', 'medium'), { vcpu: 2, memoryMb: 4096, diskGb: 40 });
  assert.deepEqual(needs('dev', 'low', 30), { vcpu: 1, memoryMb: 1024, diskGb: 30 });
});

test('the cheapest package that fits; otherwise the biggest, marked as not enough', () => {
  assert.deepEqual(pick(pkgs, needs('website', 'medium')), { pkg: pkgs[1], enough: true });
  assert.deepEqual(pick(pkgs, needs('database', 'high')), { pkg: pkgs[2], enough: false });
  assert.deepEqual(pick([], needs('dev', 'low')), { pkg: null, enough: false });
});

test('a custom shape snaps up to the steps and stays in range', () => {
  const r = { cpuMin: 1, cpuMax: 8, cpuStep: 1, memoryMinMb: 1024, memoryMaxMb: 16384, memoryStepMb: 1024, diskMinGb: 20, diskMaxGb: 200, diskStepGb: 10 };
  assert.deepEqual(snap({ vcpu: 3, memoryMb: 3000, diskGb: 25 }, r), { vcpu: 3, memoryMb: 3072, diskGb: 30 });
  assert.deepEqual(snap({ vcpu: 16, memoryMb: 65536, diskGb: 500 }, r), { vcpu: 8, memoryMb: 16384, diskGb: 200 });
});

test('sellable: whole servers that still fit, and the resource that runs out first', async () => {
  const { sellable } = await import('./sizing.ts');
  assert.deepEqual(sellable({ vcpu: 10, memoryMb: 8192, storageGb: 1000 }, { vcpu: 2, memoryMb: 2048, diskGb: 50 }), { count: 4, limit: 'ram' });
  assert.deepEqual(sellable({ vcpu: 3, memoryMb: 65536, storageGb: 1000 }, { vcpu: 2, memoryMb: 2048, diskGb: 50 }), { count: 1, limit: 'cpu' });
  assert.deepEqual(sellable({}, { vcpu: 1, memoryMb: 1024, diskGb: 10 }).count, 0);
});

test('a dedicated server costs its size times the overcommit ratios; a shared one its size', async () => {
  const { costIn } = await import('./sizing.ts');
  const pool = { cpuOvercommit: 4, memoryOvercommit: 1.5 };
  assert.deepEqual(costIn(pool, { vcpu: 2, memoryMb: 1000, diskGb: 40 }, true), { vcpu: 8, memoryMb: 1500, diskGb: 40 });
  assert.deepEqual(costIn(pool, { vcpu: 2, memoryMb: 1000, diskGb: 40 }), { vcpu: 2, memoryMb: 1000, diskGb: 40 });
});

test('per-unit prices add up to a monthly price in cents', async () => {
  const { unitPrice } = await import('./sizing.ts');
  assert.equal(unitPrice({ vcpu: 2, memoryMb: 4096, diskGb: 40 }, { vcpu: 1.5, memoryGb: 0.75, diskGb: 0.05 }), 8);
  assert.equal(unitPrice({ vcpu: 1, memoryMb: 1536, diskGb: 25 }, { vcpu: 1, memoryGb: 1, diskGb: 0.033 }), 3.33);
});

test('the balanced ratio uses up every resource together, and nothing free gives none', async () => {
  const { balance, shapeAt, sellable } = await import('./sizing.ts');
  const free = { vcpu: 40, memoryMb: 163840, storageGb: 2000 };
  const r = balance(free)!;
  assert.deepEqual(r, { memoryMbPerVcpu: 4096, diskGbPerVcpu: 50 });
  const s = shapeAt(2, r);
  assert.deepEqual(s, { vcpu: 2, memoryMb: 8192, diskGb: 100 });
  assert.equal(sellable(free, s).count, 20);
  assert.equal(balance({ vcpu: 0, memoryMb: 100, storageGb: 10 }), null);
  assert.deepEqual(shapeAt(1, { memoryMbPerVcpu: 100, diskGbPerVcpu: 1 }, 20), { vcpu: 1, memoryMb: 512, diskGb: 20 });
});

test('the ladder doubles up to the largest size and shares the capacity evenly', async () => {
  const { ladder } = await import('./sizing.ts');
  const rows = ladder({ vcpu: 30, memoryMb: 61440, storageGb: 600 }, { memoryMbPerVcpu: 2048, diskGbPerVcpu: 20 }, { maxVcpu: 8 });
  assert.deepEqual(rows.map((r) => r.shape.vcpu), [1, 2, 4, 8]);
  assert.deepEqual(rows.map((r) => r.alone.count), [30, 15, 7, 3]);
  // A quarter each: 7.5 vCPU, 15 GB and 150 GB per rung.
  assert.deepEqual(rows.map((r) => r.shared.count), [7, 3, 1, 0]);
});
