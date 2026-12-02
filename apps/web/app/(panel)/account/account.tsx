"use client";
import { Button, toast } from '@heroui/react';
import { useAutoAnimate } from '@formkit/auto-animate/react';
import { useQueryClient } from '@tanstack/react-query';
import NextLink from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { I } from '../../../components/icon';
import { ButtonLink, ConfirmButton, Notice, Section, TextInput } from '../../../components/ui';
import { apiFetch, useErrorText } from '../../../lib/api';
import { useApiForm } from '../../../lib/form';
import { useMe } from '../../../lib/me';
import { useApiQuery } from '../../../lib/query';
import { uniqueName } from '../../../lib/proposals';
import { useProposal } from '../../../lib/use-proposal';
import { useUndoableRemove } from '../../../components/undo';
import { ProjectMembers, SharedProjects } from './team';

// quota: the project's own quota when staff gave it one (null limit: unlimited), with what its servers use of it.
type ProjectQuota = { maxServers: number | null; maxVcpu: number | null; maxMemoryMb: number | null; maxDiskGb: number | null; usage: { servers: number; vcpu: number; memoryMb: number; diskGb: number } };
type Project = { id: string; name: string; servers: number; members?: number; quota?: ProjectQuota | null };
// GET /reseller/summary, managedBy: the reseller this account belongs to (null for everybody else).
// afterLeave: the servers whose monthly price changes once the account leaves (the reseller's discount ends), with
// what each costs now; empty or absent (an older API): nothing changes.
type ManagedBy = { name: string; email: string; brand: string | null; active: boolean; canLeave: boolean;
  afterLeave?: { serverId: string; name: string; currency: string; from: string; to: string }[] };

// For a reseller's customer: who manages the account, what that reseller can and cannot do, how to reach it, and the
// way out. Leaving is asked first, with what follows from it (the servers are billed to the customer from then on).
export function ManagedAccount() {
  const t = useTranslations('Account.managed');
  const format = useFormatter();
  const tc = useTranslations('Order');
  const { error } = useErrorText();
  const client = useQueryClient();
  const router = useRouter();
  const me = useMe();
  const m = useApiQuery<{ managedBy?: ManagedBy | null }>(['reseller', 'summary'], '/reseller/summary').data?.managedBy;
  if (!m) return null;
  const name = m.name || m.brand || m.email;
  async function leave() {
    try {
      const r = await apiFetch<{ servers?: number }>('/reseller/leave', { method: 'POST' });
      toast.success(t('left', { servers: r?.servers ?? 0 }));
    } catch (e) {
      // Already out of the reseller's hands (staff did it meanwhile): said as such, and the page is read again.
      const gone = (e as { code?: string })?.code === 'NOT_MANAGED';
      toast.danger(gone ? t('gone') : error(e));
      if (!gone) throw e;
    }
    // Everything the reseller stood behind is read again: this card, the servers, billing, the brand around the page.
    for (const queryKey of [['reseller'], ['servers'], ['billing'], ['notifications'], ['activity']]) void client.invalidateQueries({ queryKey });
    router.refresh();
  }
  const list = (keys: readonly ('can1' | 'can2' | 'cannot1' | 'cannot2' | 'cannot3')[], icon: string, tone: string) => <ul className="flex flex-col gap-1.5 text-sm text-muted">
    {keys.map((k) => <li key={k} className="flex gap-2"><I name={icon} size={15} className={`mt-0.5 shrink-0 ${tone}`}/><span>{t(k)}</span></li>)}
  </ul>;
  return <Section title={t('title', { name })} description={t('intro')}>
    <div className="flex flex-col gap-4">
      {!m.active && <Notice tone="warning">{t('inactive')}</Notice>}
      <div className="grid gap-4 sm:grid-cols-2">
        <div><h3 className="mb-2 text-sm font-medium">{t('canTitle')}</h3>{list(['can1', 'can2'], 'check', 'text-success')}</div>
        <div><h3 className="mb-2 text-sm font-medium">{t('cannotTitle')}</h3>{list(['cannot1', 'cannot2', 'cannot3'], 'x', 'text-danger')}</div>
      </div>
      <p className="text-sm">{t('contact')}: <a href={`mailto:${m.email}`} className="font-medium text-accent hover:underline">{m.email}</a></p>
      <p className="text-sm text-muted">{t('activity')} <NextLink href="/account?tab=activity" className="font-medium text-accent hover:underline">{t('activityOpen')}</NextLink></p>
      {/* Not offered to a staff member signed in as the customer: staff take a customer out from the reseller's own record. */}
      {m.canLeave && !me?.impersonatedBy && <div>
        <ConfirmButton variant="danger-soft" icon={<I name="log-out" size={16}/>} label={t('leave')} title={t('leaveTitle', { name })} confirmLabel={t('leave')} cancelLabel={tc('projects.cancel')} onConfirm={leave}
          body={<span className="flex flex-col gap-2"><span>{t('leaveBody1')}</span><span>{t('leaveBody2', { name })}</span>
            {!!m.afterLeave?.length && <span className="flex flex-col gap-1 rounded-lg border border-border p-2 text-foreground"><span className="font-medium">{t('afterLeaveTitle')}</span>
              <span role="list" className="flex flex-col gap-0.5">{m.afterLeave.map((p) => <span role="listitem" key={p.serverId} className="[overflow-wrap:anywhere]">{t('afterLeaveLine', { name: p.name,
                to: format.number(Number(p.to), { style: 'currency', currency: p.currency }), from: format.number(Number(p.from), { style: 'currency', currency: p.currency }) })}</span>)}</span>
              <span className="text-xs text-muted">{t('afterLeaveNote')}</span></span>}
            <span>{t('leaveBody3')}</span></span>}/>
      </div>}
    </div>
  </Section>;
}

// A project's own quota as one line: each limit that is set, with what is used of it.
export function useQuotaLine() {
  const t = useTranslations('Order');
  const format = useFormatter();
  return (q: ProjectQuota) => {
    const gb = (mb: number) => format.number(mb / 1024, { maximumFractionDigits: 1 });
    const parts = [q.maxServers != null && t('quotaUse.servers', { used: q.usage.servers, max: q.maxServers }), q.maxVcpu != null && t('quotaUse.vcpu', { used: q.usage.vcpu, max: q.maxVcpu }),
      q.maxMemoryMb != null && t('quotaUse.memory', { used: gb(q.usage.memoryMb), max: gb(q.maxMemoryMb) }), q.maxDiskGb != null && t('quotaUse.disk', { used: q.usage.diskGb, max: q.maxDiskGb })].filter(Boolean);
    return parts.length ? parts.join(' · ') : t('quotaUse.unlimited');
  };
}

export function Projects() {
  const t = useTranslations('Order');
  const quotaLine = useQuotaLine();
  const client = useQueryClient();
  const projects = useApiQuery<{ projects: Project[] }>(['projects'], '/projects').data?.projects;
  const [listRef] = useAutoAnimate<HTMLUListElement>();
  const f = useApiForm({ name: '' });
  // "Proje 1", "Proje 2"…: a number free among this account's projects, nothing personal (members see the name).
  const tp = useTranslations('Proposals');
  const { proposed, again } = useProposal(projects ? uniqueName(tp('project'), projects.map((p) => p.name), { max: 100, numbered: true }) : undefined, f.values.name, f.set('name'));
  // Removed behind Undo (components/undo.tsx): nothing is sent until the message goes.
  const tu = useTranslations('Undo');
  const { hidden, remove } = useUndoableRemove();
  const shown = projects?.filter((p) => !hidden.has(`project:${p.id}`));
  const tt = useTranslations('Team');
  const [team, setTeam] = useState<string | null>(null);
  return <><Section title={t('projects.title')}>
    <div className="flex flex-col gap-4">
      {shown?.length === 0 && <p className="text-sm text-muted">{t('projects.empty')}</p>}
      {projects?.some((p) => p.quota) && <p className="text-sm text-muted">{t('projects.quotaHelp')}</p>}
      {!!shown?.length && <ul ref={listRef} className="flex flex-col divide-y divide-separator rounded-lg border border-border">
        {shown.map((p) => <li key={p.id} className="flex flex-col gap-2 px-3 py-2.5"><div className="flex items-center gap-3">
          <I name="folder" size={16} className="text-muted"/>
          <span className="min-w-0 flex-1"><span className="block truncate font-medium">{p.name}</span><span className="block text-xs text-muted">{t('projects.servers', { n: p.servers })}</span>
            {p.quota && <span className="block text-xs text-muted [overflow-wrap:anywhere]"><span className="font-medium text-foreground">{t('projects.quota')}</span>{' '}{quotaLine(p.quota)}</span>}</span>
          <Button size="sm" variant="ghost" aria-expanded={team === p.id} onPress={() => setTeam(team === p.id ? null : p.id)}><I name="users" size={15}/><span className="sr-only sm:not-sr-only">{tt('button', { n: p.members ?? 0 })}</span></Button>
          {p.servers > 0 && <ButtonLink size="sm" variant="ghost" href={`/?project=${p.id}`}><I name="server" size={15}/><span className="sr-only sm:not-sr-only">{t('projects.show')}</span></ButtonLink>}
          <Button size="sm" variant="ghost" className="min-h-11 min-w-11 sm:min-h-9" aria-label={tu('removeNamed', { name: p.name })}
            onPress={() => remove({ id: `project:${p.id}`, text: `${tu('project', { name: p.name })} ${t('projects.removeBody', { n: p.servers })}`,
              commit: ({ keepalive }) => apiFetch(`/projects/${p.id}`, { method: 'DELETE', keepalive }),
              done: () => { void client.invalidateQueries({ queryKey: ['projects'] }); void client.invalidateQueries({ queryKey: ['servers'] }); } })}>
            <I name="trash-2" size={15}/><span className="sr-only sm:not-sr-only">{t('projects.remove')}</span></Button>
        </div>{team === p.id && <ProjectMembers projectId={p.id}/>}</li>)}
      </ul>}
      <form className="flex flex-wrap items-start gap-3" noValidate
        onSubmit={async (e) => { e.preventDefault(); if (await f.submit('POST', '/projects')) { f.reset(); again(); client.invalidateQueries({ queryKey: ['projects'] }); toast.success(t('projects.created')); } }}>
        <TextInput maxLength={100} className="min-w-60 flex-1" label={t('projects.name')} value={f.values.name} onChange={f.set('name')} error={f.fieldError('name')} proposed={proposed}/>
        <Button type="submit" variant="secondary" className="mt-6" isPending={f.busy}><I name="plus" size={16}/>{t('projects.create')}</Button>
      </form>
    </div>
  </Section><SharedProjects/></>;
}
