import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBegan, buildProgress, clock, failedBeforeVm, steadyBuild, type BuildOperation } from './build-progress.ts';

const t0 = Date.parse('2026-01-01T10:00:00Z');
const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
const op = (over: Partial<BuildOperation> = {}): BuildOperation => ({ id: 'op', kind: 'create', status: 'running', step: 'clone', attempts: 1, errorCode: null, createdAt: iso(0), startedAt: iso(1), finishedAt: null, progress: null, steps: [], ...over });
const run = (o: BuildOperation, s: number, more = {}) => buildProgress(o, { now: t0 + s * 1000, usual: 120, ...more });
const log = (...x: [string, number][]) => x.map(([step, s]) => ({ step, at: iso(s) }));
const states = (b: ReturnType<typeof run>) => Object.fromEntries(b.parts.map((p) => [p.key, p.state]));

test('a whole build only goes forward and is 100 only once it succeeded', () => {
  const L: [string, number][] = [['clone', 2], ['configure', 26], ['firewall', 30], ['power_on', 31], ['on', 32], ['readiness', 35]];
  const phases: [Partial<BuildOperation>, number, number][] = [
    [{ status: 'pending', step: 'queued', startedAt: null }, 0, 2],
    ...Array.from({ length: 20 }, (_, n): [Partial<BuildOperation>, number, number] => [{ step: 'clone', progress: n ? n * 5 : null, steps: log(...L.slice(0, 1)) }, 5 + n, 6 + n]),
    [{ step: 'clone', steps: log(...L.slice(0, 2)) }, 26, 30],
    [{ step: 'firewall', steps: log(...L.slice(0, 3)) }, 30, 31],
    [{ step: 'power_on', steps: log(...L.slice(0, 4)) }, 31, 32],
    [{ step: 'on', steps: log(...L.slice(0, 5)) }, 32, 35],
    [{ step: 'readiness', steps: log(...L) }, 35, 5000],
  ];
  let before = 0;
  for (const [o, from, to] of phases) for (let s = from; s <= to; s += Math.max(1, (to - from) / 50)) {
    const { percent } = run(op(o), s, { floor: before, firewall: true });
    assert.ok(percent >= before, `${o.step} at ${s}: ${percent} after ${before}`);
    assert.ok(percent <= 95, `${o.step} at ${s}: ${percent}`);
    before = percent;
  }
  assert.ok(before >= 93, `long after the usual time nearly everything is behind it: ${before}`);
  const done = run(op({ status: 'succeeded', step: 'done', finishedAt: iso(90), steps: log(['clone', 2], ['configure', 26], ['power_on', 31], ['readiness', 35]) }), 95);
  assert.equal(done.percent, 100);
  assert.equal(done.phase, 'done');
  assert.ok(done.parts.every((p) => p.state === 'done'));
  assert.deepEqual(done.parts.map((p) => [p.key, p.seconds]), [['order', 2], ['copy', 24], ['configure', 5], ['start', 4], ['system', 55], ['ready', null]]);
});

test('the disk copy shows the platform\'s own percentage', () => {
  const at = (progress: number | null) => run(op({ progress, steps: log(['clone', 2]) }), 10);
  assert.equal(at(40).copyPercent, 40);
  assert.equal(at(null).copyPercent, null);
  assert.ok(at(80).percent > at(40).percent);
  assert.ok(at(100).percent < 60, 'a finished copy is not a finished server');
  assert.equal(at(250).copyPercent, 100);
  // The percentage belongs to the copy: in the next phase it is not read.
  const next = run(op({ progress: 10, steps: log(['clone', 2], ['configure', 20]) }), 21);
  assert.deepEqual([next.current, next.copyPercent], ['configure', null]);
  assert.equal(states(next).copy, 'done');
});

test('a floor is kept, and no floor brings an open build to 100', () => {
  assert.equal(run(op({ progress: 5 }), 10, { floor: 70 }).percent, 70);
  assert.equal(run(op(), 10, { floor: 100 }).percent, 95);
  assert.ok(run(op(), 10, { floor: NaN }).percent >= 0);
});

test('old rows without a log, times or anything else still give a figure', () => {
  const bare = run({ id: 'x', kind: 'create', status: 'running', step: 'readiness' }, 10, { usual: null });
  assert.equal(bare.current, 'system');
  assert.deepEqual(bare.parts.map((p) => p.state), ['done', 'done', 'done', 'done', 'running', 'pending']);
  assert.ok(bare.parts.every((p) => p.seconds === null));
  assert.ok(bare.percent > 0 && bare.percent <= 95);
  for (const step of [null, 'queued', 'something_new']) {
    const b = run({ id: 'x', kind: 'create', status: 'pending', step, steps: null }, 1);
    assert.ok(Number.isInteger(b.percent) && b.percent < 10, String(step));
  }
  const odd = run(op({ steps: [{ step: 'clone', at: 'yesterday' }, { step: 'x', at: iso(1) }], progress: NaN }), 5);
  assert.equal(odd.current, 'copy');
  assert.ok(Number.isFinite(odd.percent));
  // A clock that is behind the server's: nothing negative.
  const early = run(op({ steps: log(['clone', 2]) }), -30);
  assert.ok(early.parts.every((p) => (p.seconds ?? 0) >= 0) && early.percent >= 0);
});

test('the firewall is a step only where there is one, and does not change the figure', () => {
  const without = run(op({ progress: 50 }), 5), withOne = run(op({ progress: 50 }), 5, { firewall: true });
  assert.ok(!without.parts.some((p) => p.key === 'firewall') && withOne.parts.some((p) => p.key === 'firewall'));
  assert.equal(without.percent, withOne.percent);
  assert.ok(run(op({ step: 'firewall' }), 5).parts.some((p) => p.key === 'firewall'), 'the operation is in it');
});

test('a reinstall removes the old VM first', () => {
  const b = run(op({ kind: 'reinstall', step: 'verify_gone', steps: log(['destroy', 1], ['verify_gone', 4]) }), 5);
  assert.equal(b.phase, 'running');
  assert.deepEqual(b.parts.map((p) => p.key), ['order', 'remove', 'copy', 'configure', 'start', 'system', 'ready']);
  assert.deepEqual([b.index, b.count], [2, 7]);
  assert.equal(b.parts[1].seconds, 4);
  const copy = run(op({ kind: 'reinstall', step: 'clone', progress: 1, steps: log(['destroy', 1], ['verify_gone', 4], ['clone', 5]) }), 6);
  assert.ok(copy.percent > b.percent);
});

test('a retry keeps what was reached and says so', () => {
  const steps = log(['clone', 2], ['configure', 20], ['power_on', 22], ['readiness', 25]);
  const waiting = run(op({ status: 'pending', step: 'readiness', attempts: 1, errorCode: 'VMWARE_SERVICE_UNAVAILABLE', steps }), 60);
  assert.equal(waiting.phase, 'retrying');
  const again = run(op({ step: 'power_on', attempts: 2, errorCode: 'VMWARE_SERVICE_UNAVAILABLE', steps: [...steps, ...log(['power_on', 70])] }), 71);
  assert.equal(again.phase, 'running');
  assert.equal(again.current, 'start');
  assert.equal(states(again).system, 'pending');
  assert.ok(again.percent >= run(op({ step: 'readiness', steps }), 25).percent, 'also on a page that was just opened');
  assert.equal(again.parts.find((p) => p.key === 'start')!.seconds, 4, 'both times it ran');
});

test('waiting for the payment is a state of the first step, not an error, and no progress', () => {
  const b = run(op({ status: 'pending', step: 'awaiting_payment', startedAt: null }), 90_000);
  assert.deepEqual([b.phase, b.percent, b.current], ['payment', 0, 'order']);
  assert.equal(b.parts[0].state, 'running');
});

test('a failed build stops at its step; a cancelled one is undone', () => {
  const failed = run(op({ status: 'failed', errorCode: 'TEMPLATE_NOT_FOUND', finishedAt: iso(9), steps: log(['clone', 2]) }), 900);
  assert.equal(failed.phase, 'failed');
  assert.deepEqual([states(failed).order, states(failed).copy, states(failed).start], ['done', 'failed', 'pending']);
  assert.equal(failed.parts.find((p) => p.key === 'copy')!.seconds, 7, 'it ended with the operation');
  assert.ok(failed.percent < 95);
  const undo = run(op({ step: 'destroy', steps: log(['clone', 2], ['configure', 20], ['destroy', 30]) }), 31);
  assert.deepEqual([undo.phase, undo.current], ['cancelling', 'configure']);
  assert.ok(!undo.parts.some((p) => p.key === 'remove'));
});

test('steadyBuild shows the same or more each time, per operation', () => {
  const now = t0 + 20_000;
  const a = steadyBuild(op({ id: 'a', progress: 60 }), { now }).percent;
  assert.equal(steadyBuild(op({ id: 'a', progress: 10 }), { now }).percent, a);
  assert.ok(steadyBuild(op({ id: 'b', progress: 10 }), { now }).percent < a);
});

test('failed before there was a VM', () => {
  const f = op({ status: 'failed', step: 'clone' });
  assert.equal(failedBeforeVm(f, { state: 'error', hasVm: false }), true);
  assert.equal(failedBeforeVm(f, { state: 'error', hasVm: true }), false);
  assert.equal(failedBeforeVm(f, { state: 'error' }), true, 'an older API');
  assert.equal(failedBeforeVm({ ...f, step: 'readiness' }, { state: 'error' }), false);
  assert.equal(failedBeforeVm({ ...f, kind: 'reinstall' }, { state: 'error', hasVm: false }), false);
  assert.equal(failedBeforeVm({ ...f, status: 'running' }, { state: 'provisioning', hasVm: false }), false);
  assert.equal(failedBeforeVm(undefined, { state: 'error' }), false);
});

test('the wait for a payment is not time the build took', () => {
  assert.equal(buildBegan({ createdAt: iso(0), startedAt: iso(3) }), t0);
  assert.equal(buildBegan({ createdAt: iso(0), startedAt: iso(90_000) }), t0 + 90_000_000);
  assert.equal(buildBegan({ createdAt: iso(0), startedAt: null }), t0);
});

test('clock', () => assert.deepEqual([0, 127, 3727, -4].map(clock), ['00:00', '02:07', '1:02:07', '00:00']));
