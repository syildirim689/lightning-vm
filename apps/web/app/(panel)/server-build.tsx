"use client";
// The server's page while the server is built (create, reinstall), in place of its sections: how far it is, every step
// with its time and what happens in it, what the person needs next, and an activity log. Also a create that failed
// before there was a VM, and the short "it is ready" card after a build that succeeded. The arithmetic: lib/build-progress.ts.
import { Button, Card } from '@heroui/react';
import { AnimatePresence, motion } from 'motion/react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { supports } from '../../components/capabilities';
import { BuildBar, useBuild, useBuildWords } from '../../components/build';
import { EtaLine } from '../../components/eta';
import { I } from '../../components/icon';
import { ButtonLink, ConfirmButton, Mono } from '../../components/ui';
import { useErrorText } from '../../lib/api';
import { buildBegan, buildProgress, clock, isOpen, stepOf, type Build, type BuildOperation, type BuildPart, type BuildStep } from '../../lib/build-progress';
import { useCopy } from '../../lib/clipboard';
import { usePercent } from '../../lib/percent';
import { Copy } from './server-extras';
import type { Server } from './servers-ui';

type Op = BuildOperation & { attempts: number; errorCode: string | null; createdAt: string };
const stepIcons: Record<BuildStep, string> = { order: 'clipboard-check', remove: 'trash-2', copy: 'hard-drive-download', configure: 'sliders-horizontal', firewall: 'shield-check', start: 'power', system: 'terminal', ready: 'rocket' };

// How this server is reached: SSH as root, or Remote Desktop.
const commandOf = (s: Server) => !s.address ? null : /windows/i.test(s.imageName ?? '') ? { kind: 'rdp' as const, text: `mstsc /v:${s.address}` } : { kind: 'ssh' as const, text: `ssh root@${s.address}` };

// words: what the page already formats (the size, the price, the type's badge). failed / remove: the failed create's
// notice with its one next step, and the form that deletes what is left.
export function ServerBuild({ server: s, op, sshKeys, words, onCancel, failed, remove }: { server: Server; op: Op; sshKeys?: string[]; words: { size: string; price: string; type: React.ReactNode };
  onCancel?: () => Promise<unknown>; failed?: React.ReactNode; remove?: React.ReactNode }) {
  // The page's other parts come and go with this view: what it says is at the top, at its start and once it is over.
  useEffect(() => { const top = () => window.scrollTo({ top: 0 }); top(); return top; }, []);
  const t = useTranslations('Build');
  const { build, now } = useBuild(op, { diskGb: s.diskGb, firewall: !!s.firewallCount, every: 1_000 });
  const say = useBuildWords();
  return <div data-build-view={build.phase} className="flex flex-col gap-6">
    {/* Said when the step changes, not at every percent. */}
    <span role="status" className="sr-only">{failed ? t('failed.title') : t('announce', { step: say(build), i: build.index, n: build.count })}</span>
    <Hero s={s} op={op} build={build} now={now} words={words} failed={!!failed}/>
    {failed}
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-6">
        <Card className="rise">
          <Card.Header><Card.Title className="text-base font-semibold">{t('steps')}</Card.Title></Card.Header>
          <Card.Content><ol className="flex flex-col" aria-label={t('steps')}>{build.parts.map((p, i) => <Step key={p.key} part={p} op={op} build={build} last={i === build.parts.length - 1} windows={/windows/i.test(s.imageName)}/>)}</ol></Card.Content>
        </Card>
        <Log op={op}/>
        {remove}
      </div>
      <Facts s={s} op={op} build={build} sshKeys={sshKeys} words={words} onCancel={failed ? undefined : onCancel} failed={!!failed}/>
    </div>
  </div>;
}

// The figure, what is being built, the bar with one part per step, and the clock.
function Hero({ s, op, build, now, words, failed }: { s: Server; op: Op; build: Build; now: number; words: { size: string; price: string }; failed: boolean }) {
  const t = useTranslations('Build');
  const percent = usePercent();
  const say = useBuildWords();
  const elapsed = Math.max(0, ((op.finishedAt ? Date.parse(op.finishedAt) : now) - buildBegan(op)) / 1000);
  // A reinstall's server still names the old system until that is gone.
  const os = op.kind === 'reinstall' && (build.current === 'order' || build.current === 'remove') ? null : s.imageName;
  const facts: [string, React.ReactNode][] = [['disc-3', os], ['cpu', words.size], ['map-pin', s.location || s.poolName], ['tag', words.price]];
  const waits = build.phase === 'payment';
  return <Card className="build-hero rise relative overflow-hidden">
    <span aria-hidden className="build-glow" data-tone={failed ? 'danger' : waits ? 'warning' : 'accent'}/>
    <Card.Content className="relative flex flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
        <div className="flex min-w-0 flex-1 basis-72 flex-col gap-2">
          <p className={`flex items-center gap-2 text-xs font-semibold uppercase tracking-wider ${failed ? 'text-danger' : waits ? 'text-warning' : 'text-accent'}`}>
            <I name={failed ? 'circle-x' : waits ? 'wallet' : 'hammer'} size={14}/>{failed ? t('failed.title') : waits ? t('phase.payment') : t(`kind.${op.kind === 'reinstall' ? 'reinstall' : 'create'}`)}</p>
          <p className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">{failed ? t('failed.at', { step: t(`step.${build.current}.title`) }) : waits ? t('payment.headline') : say(build)}</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm text-muted" aria-label={t('building')}>
            {facts.filter(([, v]) => v).map(([icon, v]) => <li key={icon} className="flex min-w-0 items-center gap-1.5"><FactIcon name={icon}/><span className="min-w-0 break-words">{v}</span></li>)}
          </ul>
        </div>
        {!failed && <p aria-hidden className="text-6xl font-semibold leading-none tracking-tighter tabular-nums sm:text-7xl" data-build-percent>{percent(build.percent)}</p>}
      </div>
      <div role="progressbar" aria-label={t('progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={build.percent} aria-valuetext={t('valueText', { percent: percent(build.percent), step: t(`step.${build.current}.title`) })} className="flex items-center gap-1">
        {build.parts.map((p) => <span key={p.key} style={{ flexGrow: Math.max(p.weight, 3) }} className={`h-2.5 min-w-2 basis-0 overflow-hidden rounded-full ${p.state === 'failed' ? 'bg-danger' : 'bg-default'}`}>
          {p.state !== 'failed' && p.fraction > 0 && <span className={`block h-full rounded-full transition-[width] duration-700 ease-out ${p.state === 'running' && build.phase !== 'retrying' ? 'build-run bg-accent' : p.state === 'done' ? 'bg-accent' : 'bg-muted'}`} style={{ width: `${Math.max(p.fraction * 100, 4)}%` }}/>}
        </span>)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 text-sm">
        {!waits && <p className="flex items-center gap-2"><I name="timer" size={15} className="text-muted"/><span className="text-muted">{t('elapsed')}</span>
          <span className="font-mono font-medium tabular-nums" data-build-elapsed>{clock(elapsed)}</span></p>}
        {!failed && !waits && <EtaLine kind={op.kind} diskGb={s.diskGb} elapsed={elapsed}/>}
        <p className="text-muted">{op.attempts > 1 && <>{t('attempt', { n: op.attempts })} · </>}{t('stepOf', { i: build.index, n: build.count })}</p>
      </div>
    </Card.Content>
  </Card>;
}
function FactIcon({ name }: { name: string }) {
  return <I name={name === 'disc-3' ? 'disc-3' : name === 'cpu' ? 'cpu' : name === 'tag' ? 'tag' : 'map-pin'} size={14} className="shrink-0"/>;
}

// One step: its mark on the line, its name, how long it took, and one sentence of what happens in it.
function Step({ part: p, op, build, last, windows }: { part: BuildPart; op: Op; build: Build; last: boolean; windows: boolean }) {
  const t = useTranslations('Build');
  const { error } = useErrorText();
  const percent = usePercent();
  const active = p.state === 'running';
  const waits = active && build.phase === 'payment', retrying = active && build.phase === 'retrying';
  const mark = p.state === 'done' ? 'bg-success/15 text-success' : p.state === 'failed' ? 'bg-danger/15 text-danger' : waits || retrying ? 'bg-warning/15 text-warning' : active ? 'bg-accent text-accent-foreground' : 'bg-default text-muted';
  const copy = p.key === 'copy' && active ? build.copyPercent : null;
  const text = waits ? t('payment.step') : p.key === 'system' && windows ? t('step.system.windows') : t(`step.${p.key}.what`);
  return <li data-step={p.key} data-state={p.state} aria-current={active ? 'step' : undefined} className={`relative flex gap-4 ${last ? '' : 'pb-6'}`}>
    {!last && <span aria-hidden className={`absolute bottom-0 left-[1.1875rem] top-10 w-0.5 rounded-full transition-colors duration-500 ${p.state === 'done' ? 'bg-success/50' : 'bg-separator'}`}/>}
    <span aria-hidden className={`relative grid size-10 shrink-0 place-items-center rounded-full transition-colors duration-500 ${mark} ${active && !waits && !retrying ? 'build-pulse' : ''}`}>
      {p.state === 'done' ? <I name="check" size={18}/> : p.state === 'failed' ? <I name="x" size={18}/> : retrying ? <I name="rotate-cw" size={17}/> : waits ? <I name="wallet" size={17}/> : <StepIcon step={p.key}/>}
    </span>
    <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className={`font-medium ${p.state === 'pending' ? 'text-muted' : ''}`}>{t(`step.${p.key}.title`)}<span className="sr-only">: {t(`state.${waits ? 'waiting' : p.state}`)}</span></span>
        <span className="text-sm tabular-nums text-muted">{copy !== null && <span className="mr-2 font-medium text-foreground">{percent(copy)}</span>}{p.seconds !== null && !waits && clock(p.seconds)}</span>
      </p>
      {/* A step that is over or still to come needs no more than its sentence; on phones those say it only when they run. */}
      <p className={`max-w-prose text-sm text-muted ${active || p.state === 'failed' ? '' : 'max-sm:hidden'}`}>{text}</p>
      {copy !== null && <BuildBar build={{ ...build, percent: copy }} label={t('copyProgress')} className="mt-1.5"/>}
      {active && (retrying || (op.attempts > 1 && op.errorCode)) && <p className="mt-1 flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm"><I name="rotate-cw" size={14} className="mt-0.5 shrink-0 text-warning"/>
        <span>{t(retrying ? 'retry.next' : 'retry.running', { n: op.attempts, reason: error({ code: op.errorCode ?? '' }) })}</span></p>}
      {p.state === 'failed' && op.errorCode && <p className="mt-1 text-sm text-danger">{error({ code: op.errorCode })}</p>}
    </div>
  </li>;
}
const StepIcon = ({ step }: { step: BuildStep }) => <I name={stepIcons[step]} size={17}/>;

// What the person needs next, ready to copy, and the way out.
function Facts({ s, op, build, sshKeys, words, onCancel, failed }: { s: Server; op: Op; build: Build; sshKeys?: string[]; words: { size: string; price: string; type: React.ReactNode }; onCancel?: () => Promise<unknown>; failed: boolean }) {
  const t = useTranslations('Build');
  const ts = useTranslations('Servers');
  const te = useTranslations('Extras');
  const [asked, setAsked] = useState(false);
  const command = commandOf(s);
  const reinstallEarly = op.kind === 'reinstall' && (build.current === 'order' || build.current === 'remove');
  const cancelling = asked || build.phase === 'cancelling';
  const row = (label: string, value: React.ReactNode, copy?: string) => <div className="flex items-center justify-between gap-3 py-2">
    <dt className="shrink-0 text-muted">{label}</dt><dd className="flex min-w-0 items-center gap-1 text-right">{value}{copy && <Copy text={copy} label={label}/>}</dd></div>;
  return <Card className="rise lg:sticky lg:top-20">
    <Card.Header><Card.Title className="text-base font-semibold">{t('facts')}</Card.Title></Card.Header>
    <Card.Content className="flex flex-col gap-4">
      {command && !failed && <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">{te(command.kind)}</p>
        <p className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-default/50 py-1 pl-3 pr-1 font-mono text-sm"><span className="min-w-0 flex-1 break-all">{command.text}</span><Copy text={command.text} label={te(command.kind)}/></p>
        <p className="text-xs text-muted">{t('commandHelp')}</p>
      </div>}
      <dl className="divide-y divide-separator text-sm">
        {row('IP', s.address ? <Mono>{s.address}</Mono> : '–', s.address ?? undefined)}
        {!!sshKeys?.length && row(t('sshKey', { n: sshKeys.length }), <span className="min-w-0 break-words">{sshKeys.join(', ')}</span>)}
        {!reinstallEarly && row(ts('detail.image'), s.imageName)}
        {row(ts('col.size'), words.size)}
        {row(ts('detail.location'), s.location || s.poolName)}
        {words.type && row(t('type'), words.type)}
        {row(ts('detail.id'), <Mono>{s.id.slice(0, 8)}</Mono>, s.id)}
      </dl>
      {!failed && <p className="flex items-start gap-2 rounded-lg bg-accent-soft px-3 py-2.5 text-sm text-accent-soft-foreground"><I name="coffee" size={16} className="mt-0.5 shrink-0"/><span>{t(build.phase === 'payment' ? 'payment.leave' : 'leave')}</span></p>}
      {onCancel && (cancelling ? <p role="status" className="text-sm text-muted">{t('cancel.asked')}</p>
        : <ConfirmButton variant="secondary" icon={<I name="x" size={16}/>} label={ts('action.cancel')} title={t('cancel.title')} body={t('cancel.body')} confirmLabel={t('cancel.yes')} cancelLabel={t('cancel.no')}
          onConfirm={async () => { if (await onCancel()) setAsked(true); }}/>)}
    </Card.Content>
  </Card>;
}

// Every step as it began, with its time: for the curious, and for a ticket.
function Log({ op }: { op: Op }) {
  const t = useTranslations('Build');
  const format = useFormatter();
  const rows: { at: string; text: string }[] = [{ at: op.createdAt, text: t('log.ordered') }];
  if (op.startedAt) rows.push({ at: op.startedAt, text: t('log.started') });
  let before: string | null = null;
  for (const x of op.steps ?? []) {
    const k = stepOf(x.step), undo = k === 'remove' && op.kind === 'create';
    const name = undo ? 'undo' : k;
    if (!k || !name || name === before || Number.isNaN(Date.parse(x.at))) continue;
    rows.push({ at: x.at, text: undo ? t('log.undo') : t(`step.${k}.title`) });
    before = name;
  }
  if (op.finishedAt) rows.push({ at: op.finishedAt, text: t(op.status === 'succeeded' ? 'log.done' : 'log.failed') });
  const at = (x: string) => { const d = new Date(x); return <time dateTime={d.toISOString()} title={format.dateTime(d, { dateStyle: 'medium', timeStyle: 'medium' })} className="shrink-0 font-mono text-xs tabular-nums text-muted">{format.dateTime(d, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>; };
  return <details className="group rounded-2xl border border-border bg-surface text-sm">
    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-2xl px-4 py-3 font-medium outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
      <I name="scroll-text" size={16} className="text-muted"/>{t('log.title')}<span className="text-xs font-normal text-muted">{t('log.count', { n: rows.length })}</span><I name="chevron-down" size={16} className="ml-auto text-muted transition-transform group-open:rotate-180"/></summary>
    <ol className="flex flex-col gap-2 border-t border-separator px-4 py-3">
      {rows.map((r, n) => <li key={n} className="flex items-baseline gap-3">{at(r.at)}<span className="min-w-0">{r.text}</span></li>)}
      <li className="break-all pt-1 text-xs text-muted">{t('log.operation', { id: op.id })}</li>
    </ol>
  </details>;
}

// A build that just succeeded, above the normal page for two minutes: the time it took, step by step, and the two things
// to do with a new server. It folds away by itself (or when closed), so the page below slides instead of jumping.
export function BuildDone({ server: s, op, console: hasConsole }: { server: Server; op: Op; console: boolean }) {
  const t = useTranslations('Build');
  const te = useTranslations('Extras');
  const copy = useCopy();
  const now = useNow({ updateInterval: 5_000 }).getTime();
  const [closed, setClosed] = useState<string>();
  const end = Date.parse(op.finishedAt ?? '');
  const show = !isOpen(op.status) && now - end <= 120_000 && closed !== op.id;
  const build = buildProgress(op, { now, firewall: !!s.firewallCount });
  const command = commandOf(s);
  return <AnimatePresence initial={false}>
    {show && <motion.div key={op.id} initial={{ opacity: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0, marginTop: '-1.5rem' }} transition={{ duration: 0.4, ease: [0.2, 0.7, 0.2, 1] }} className="overflow-hidden rounded-2xl">
      <section aria-label={t('done.title')} data-build-done className="relative flex flex-col gap-4 overflow-hidden rounded-2xl border border-success/40 bg-surface p-5">
        <span aria-hidden className="build-glow" data-tone="success"/>
        <div className="relative flex flex-wrap items-center gap-4 pr-10">
          <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-full bg-success/15 text-success"><I name="check" size={22}/></span>
          <div role="status" className="min-w-0 flex-1 sm:basis-56"><p className="text-lg font-semibold tracking-tight">{t('done.title')}</p>
            <p className="text-sm text-muted">{t(op.kind === 'reinstall' ? 'done.reinstalled' : 'done.created', { time: clock((end - buildBegan(op)) / 1000) })}</p></div>
          <div className="flex flex-wrap gap-2 max-sm:order-last max-sm:w-full">
            {command && <Button onPress={() => void copy(command.text, te('copied', { what: te(command.kind) }))}><I name="copy" size={16}/>{t(`done.${command.kind}`)}</Button>}
            {hasConsole && supports(s, 'console') && <ButtonLink variant="secondary" href={`/servers/${s.id}/console`}><I name="square-terminal" size={16}/>{t('done.console')}</ButtonLink>}
          </div>
          <Button isIconOnly size="sm" variant="ghost" className="absolute -right-1 top-0 min-h-9 min-w-9" aria-label={t('done.close')} onPress={() => setClosed(op.id)}><I name="x" size={16}/></Button>
        </div>
        <ol aria-label={t('done.steps')} className="relative flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
          {build.parts.filter((p) => p.seconds !== null && p.key !== 'order').map((p) => <li key={p.key} className="flex items-center gap-1.5"><I name="check" size={13} className="text-success"/><span className="text-muted">{t(`step.${p.key}.title`)}</span><span className="font-mono text-xs tabular-nums">{clock(p.seconds!)}</span></li>)}
        </ol>
      </section>
    </motion.div>}
  </AnimatePresence>;
}
