"use client";
// A server being built, in small: the step it is in, the figure and the bar (the server list and the task manager). The
// page itself is app/(panel)/server-build.tsx; all three take their figure from lib/build-progress.ts.
import { useNow, useTranslations } from 'next-intl';
import { pickEstimate } from '../lib/eta';
import { usePercent } from '../lib/percent';
import { steadyBuild, type Build, type BuildOperation } from '../lib/build-progress';
import { useEstimates } from './eta';
import { I } from './icon';

export function useBuild(op: BuildOperation, o: { diskGb?: number | null; firewall?: boolean; every?: number }): { build: Build; now: number } {
  const now = useNow({ updateInterval: o.every ?? 2_000 }).getTime();
  const usual = pickEstimate(useEstimates(), op.kind, o.diskGb)?.e.median;
  return { build: steadyBuild(op, { now, usual, firewall: o.firewall }), now };
}

// The step in words: "Copying the disk", "Waiting for payment", "Cancelling".
export function useBuildWords() {
  const t = useTranslations('Build');
  return (b: Build) => b.phase === 'payment' ? t('phase.payment') : b.phase === 'cancelling' ? t('phase.cancelling') : b.phase === 'retrying' ? t('phase.retrying') : t(`step.${b.current}.now`);
}

// The bar itself: one line in the accent, dashes of light moving over it while it runs (none for reduced motion).
export function BuildBar({ build, label, className = '' }: { build: Build; label: string; className?: string }) {
  const still = build.phase === 'payment' || build.phase === 'cancelling';
  return <span role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={build.percent} className={`block h-1.5 w-full overflow-hidden rounded-full bg-default ${className}`}>
    <span className={`block h-full rounded-full transition-[width] duration-700 ease-out ${build.phase === 'payment' ? 'bg-warning' : still ? 'bg-muted' : 'build-run bg-accent'}`} style={{ width: `${Math.max(build.percent, 2)}%` }}/>
  </span>;
}

export function BuildLine({ op, diskGb, firewall }: { op: BuildOperation; diskGb?: number | null; firewall?: boolean }) {
  const t = useTranslations('Build');
  const { build } = useBuild(op, { diskGb, firewall });
  const words = useBuildWords();
  const waits = build.phase === 'payment';
  const percent = usePercent();
  return <span data-build className="flex min-w-0 flex-col gap-1 text-xs">
    <span className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-1.5 font-medium"><I name={waits ? 'wallet' : 'hammer'} size={12} className="shrink-0 text-accent"/><span className="truncate">{words(build)}</span></span>
      <span className="shrink-0 tabular-nums text-muted">{percent(build.percent)}</span>
    </span>
    <BuildBar build={build} label={t('progress')}/>
  </span>;
}
