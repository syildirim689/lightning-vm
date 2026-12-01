// How far the building of a server is ("create" and "reinstall"): the steps with their state and time, and one honest
// figure for the whole. Pure functions (node --test lib/*.test.ts); the page, the server list and the task manager
// all take theirs from here.
//
// The figure is the share of the steps that are over, each with its weight, plus the part of the running one: the
// platform's own percentage while the disk is copied, otherwise the time it usually takes, approached and never reached.
// It stops at 95 until the operation has succeeded, and never goes back (a retry keeps what was reached).

export type BuildStep = 'order' | 'remove' | 'copy' | 'configure' | 'firewall' | 'start' | 'system' | 'ready';
export type BuildOperation = { id: string; kind: string; status: string; step: string | null; attempts?: number; errorCode?: string | null; createdAt?: string;
  startedAt?: string | null; finishedAt?: string | null; progress?: number | null; steps?: { step: string; at: string }[] | null };
export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'stopped';
export type BuildPart = { key: BuildStep; state: StepState; weight: number; startedAt: string | null; seconds: number | null; fraction: number };
// payment: waits for the first invoice; retrying: an attempt failed, the next one is on its way; cancelling: what was
// built is being removed.
export type BuildPhase = 'payment' | 'queued' | 'running' | 'retrying' | 'cancelling' | 'done' | 'failed' | 'cancelled';
export type Build = { phase: BuildPhase; percent: number; parts: BuildPart[]; current: BuildStep; index: number; count: number; copyPercent: number | null };

export const isBuild = (kind: string) => kind === 'create' || kind === 'reinstall';
export const isOpen = (status: string) => status === 'pending' || status === 'running';

const CAP = 95;
// How much of the whole each step stands for: roughly its share of the time. The firewall's share is counted whether or
// not there is one, so the figure is the same where that is not known (the task manager).
const weights: Record<BuildStep, number> = { order: 3, remove: 10, copy: 48, configure: 6, firewall: 2, start: 5, system: 36, ready: 0 };
const all: BuildStep[] = ['order', 'remove', 'copy', 'configure', 'firewall', 'start', 'system', 'ready'];
// The worker's step names. A create only passes destroy and verify_gone when it is cancelled (undone).
const names: Record<string, BuildStep> = { queued: 'order', awaiting_payment: 'order', destroy: 'remove', verify_gone: 'remove', clone: 'copy', configure: 'configure',
  firewall: 'firewall', power_on: 'start', on: 'start', readiness: 'system', done: 'ready' };
export const stepOf = (step: string | null | undefined): BuildStep | null => (step ? names[step] ?? null : null);

const time = (at: string | null | undefined) => { const n = at ? Date.parse(at) : NaN; return Number.isFinite(n) ? n : null; };
// Towards 1 and never there: 0.8 at the usual time.
const paced = (seconds: number, usual: number) => 1 - Math.exp(-1.6 * Math.max(0, seconds) / Math.max(1, usual));

// When the work on it began: the order, or, where that waited long (for its payment, for a place in the queue), the moment
// the worker took it up. What a build "took" does not include days of an unpaid invoice.
export function buildBegan(op: { createdAt?: string; startedAt?: string | null }): number {
  const created = time(op.createdAt), started = time(op.startedAt);
  return started !== null && (created === null || started - created > 600_000) ? started : created ?? 0;
}

// now: milliseconds. usual: this panel's own median for the whole build in seconds, when it has one. firewall: whether
// the server has one. floor: the figure shown before (never less is shown).
export function buildProgress(op: BuildOperation, { now, usual, firewall, floor = 0 }: { now: number; usual?: number | null; firewall?: boolean; floor?: number }): Build {
  const undoing = op.kind === 'create' && (op.step === 'destroy' || op.step === 'verify_gone');
  const key = (step: string | null | undefined) => { const k = stepOf(step); return k === 'remove' && op.kind === 'create' ? null : k; };
  const log = (Array.isArray(op.steps) ? op.steps : []).map((x) => ({ key: key(x?.step), at: time(x?.at) })).filter((x): x is { key: BuildStep; at: number } => !!x.key && x.at !== null);
  const list = all.filter((k) => k !== 'remove' || op.kind === 'reinstall');
  const at = (k: BuildStep) => list.indexOf(k);
  const reached = Math.max(0, ...log.map((x) => at(x.key)));
  // The step itself says where it is; 'configure' is only in the log (it belongs to the worker's step "clone").
  let current: BuildStep = key(op.step) ?? (op.step ? list[reached] : 'order');
  if (current === 'copy' && log.at(-1)?.key === 'configure') current = 'configure';
  const over = op.status === 'succeeded';
  if (over) current = 'ready';
  const i = at(current);

  // The time each step took: from where it begins to where the next one does (a step that ran again adds up).
  const created = time(op.createdAt), end = time(op.finishedAt) ?? now;
  const spans = new Map<BuildStep, { from: number; ms: number }>();
  const marks = [...(created !== null ? [{ key: 'order' as BuildStep, at: created }] : []), ...log];
  marks.forEach((m, n) => {
    const ms = Math.max(0, (marks[n + 1]?.at ?? end) - m.at), had = spans.get(m.key);
    spans.set(m.key, { from: had?.from ?? m.at, ms: (had?.ms ?? 0) + ms });
  });
  // Without a log (an older worker) only the order's beginning is known; it did not last until now.
  if (!log.length && current !== 'order') spans.delete('order');

  const phase: BuildPhase = over ? 'done' : op.status === 'failed' ? 'failed' : op.status === 'cancelled' ? 'cancelled' : undoing ? 'cancelling'
    : op.step === 'awaiting_payment' ? 'payment' : op.status === 'pending' && op.errorCode ? 'retrying' : current === 'order' ? 'queued' : 'running';
  const copyPercent = current === 'copy' && isOpen(op.status) && typeof op.progress === 'number' && Number.isFinite(op.progress) ? Math.min(100, Math.max(0, Math.round(op.progress))) : null;

  const total = list.reduce((n, k) => n + weights[k], 0);
  // What of the running step is behind us, between 0 and 1.
  const fraction = () => {
    if (phase === 'payment' || phase === 'cancelling' || current === 'ready') return 0;
    if (current === 'order') return 0.5;
    if (copyPercent !== null) return copyPercent / 100;
    const span = spans.get(current);
    // The system's first start takes what is left of the usual time; the others their share of it.
    const left = current === 'system' && usual && created !== null && span ? usual - (span.from - buildBegan(op)) / 1000 : ((usual ?? 180) * weights[current]) / total;
    return paced((span?.ms ?? 0) / 1000, Math.max(current === 'system' ? 20 : 5, left)) * (current === 'copy' ? 0.85 : 1);
  };
  const part = isOpen(op.status) ? fraction() : 0;
  const behind = (n: number) => list.slice(0, n).reduce((sum, k) => sum + weights[k], 0);
  const here = phase === 'payment' ? 0 : ((behind(i) + weights[current] * part) / total) * CAP;
  const before = (behind(reached) / total) * CAP; // a later step an earlier attempt already came to
  const percent = over ? 100 : Math.min(CAP, Math.max(0, Math.floor(Math.max(here, before, Number.isFinite(floor) ? floor : 0))));

  const hasFirewall = !!firewall || current === 'firewall' || log.some((x) => x.key === 'firewall');
  const parts = list.filter((k) => k !== 'firewall' || hasFirewall).map((k): BuildPart => {
    const n = at(k), span = spans.get(k);
    const state: StepState = over || n < i ? 'done' : n > i ? 'pending' : phase === 'failed' ? 'failed' : phase === 'cancelled' || phase === 'cancelling' ? 'stopped' : 'running';
    return { key: k, state, weight: weights[k], startedAt: span && state !== 'pending' ? new Date(span.from).toISOString() : null,
      seconds: span && k !== 'ready' && state !== 'pending' ? span.ms / 1000 : null, fraction: state === 'done' ? 1 : state === 'pending' ? 0 : part };
  });
  return { phase, percent, parts, current, index: Math.max(1, parts.findIndex((p) => p.key === current) + 1), count: parts.length, copyPercent };
}

// The figure last shown per operation, so that it goes back nowhere: not between two reads, nor from one page to another.
const shown = new Map<string, number>();
export function steadyBuild(op: BuildOperation, o: { now: number; usual?: number | null; firewall?: boolean }): Build {
  const b = buildProgress(op, { ...o, floor: shown.get(op.id) ?? 0 });
  if (isOpen(op.status)) {
    shown.delete(op.id); shown.set(op.id, b.percent);
    if (shown.size > 200) shown.delete([...shown.keys()][0]);
  }
  return b;
}

// A create that ended before its VM existed: there is nothing to show but the failure. An API that does not say whether
// there is a VM: told by the step it stopped at.
export function failedBeforeVm(op: BuildOperation | undefined, server: { state: string; hasVm?: boolean }): boolean {
  if (!op || op.kind !== 'create' || op.status !== 'failed' || server.state !== 'error') return false;
  return server.hasVm !== undefined ? !server.hasVm : !op.step || ['queued', 'awaiting_payment', 'clone'].includes(op.step);
}

// "02:07", "1:02:07".
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds)), two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
}
