'use client';
// Teams (api: team.ts): the members of one of the owner's projects, and the projects other accounts share with this one.
import { Button, toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { I } from '../../../components/icon';
import { ButtonLink, ConfirmButton, Section, SelectInput, StatusChip, TextInput } from '../../../components/ui';
import { apiFetch, useErrorText } from '../../../lib/api';
import { useMe } from '../../../lib/me';
import { useApiQuery } from '../../../lib/query';

type Member = { userId: string; email: string; name: string | null; role: 'viewer' | 'operator' };

export function ProjectMembers({ projectId }: { projectId: string }) {
  const t = useTranslations('Team');
  const { error, field } = useErrorText();
  const client = useQueryClient();
  const key = ['projects', projectId, 'members'];
  const q = useApiQuery<{ members: Member[]; max: number }>(key, `/projects/${projectId}/members`);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'viewer' | 'operator'>('viewer');
  const [fieldError, setFieldError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const refresh = () => { void client.invalidateQueries({ queryKey: key }); void client.invalidateQueries({ queryKey: ['projects'] }); };
  const roles = [{ id: 'viewer', label: t('role.viewer') }, { id: 'operator', label: t('role.operator') }];
  async function add() {
    setBusy(true); setFieldError(undefined);
    try { await apiFetch(`/projects/${projectId}/members`, { method: 'POST', body: { email, role } }); toast.success(t('added', { email })); setEmail(''); refresh(); }
    catch (e) { setFieldError((e as { fields?: Record<string, string> }).fields?.email); toast.danger(error(e)); } finally { setBusy(false); }
  }
  async function change(m: Member, next: string) {
    try { await apiFetch(`/projects/${projectId}/members/${m.userId}`, { method: 'PUT', body: { role: next } }); refresh(); } catch (e) { toast.danger(error(e)); }
  }
  async function remove(m: Member) {
    try { await apiFetch(`/projects/${projectId}/members/${m.userId}`, { method: 'DELETE' }); toast.success(t('removed', { email: m.email })); refresh(); } catch (e) { toast.danger(error(e)); }
  }
  const members = q.data?.members ?? [];
  return <div className="flex flex-col gap-3 rounded-lg bg-surface-secondary p-3">
    <p className="text-sm text-muted">{t('help')}</p>
    {members.length > 0 && <ul className="flex flex-col divide-y divide-separator">
      {members.map((m) => <li key={m.userId} className="flex flex-wrap items-center gap-2 py-2">
        <span className="min-w-0 flex-1 truncate text-sm">{m.email}</span>
        <SelectInput className="w-40" label={t('roleLabel')} value={m.role} onChange={(v) => change(m, v)} options={roles}/>
        <ConfirmButton size="sm" variant="ghost" icon={<I name="trash-2" size={14}/>} label={t('remove')} title={t('removeTitle', { email: m.email })} body={t('removeBody')}
          confirmLabel={t('remove')} cancelLabel={t('cancel')} onConfirm={() => remove(m)}/>
      </li>)}
    </ul>}
    {q.data && members.length < q.data.max && <form className="flex flex-wrap items-start gap-2" noValidate onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <TextInput type="email" className="min-w-60 flex-1" label={t('email')} value={email} onChange={setEmail} error={field(fieldError)} autoComplete="off"/>
      <SelectInput className="w-40" label={t('roleLabel')} value={role} onChange={(v) => setRole(v as 'viewer' | 'operator')} options={roles}/>
      <Button type="submit" variant="secondary" className="mt-6" isPending={busy} isDisabled={!email.trim()}><I name="user-plus" size={16}/>{t('add')}</Button>
    </form>}
    <p className="text-xs text-muted">{t('roles')}</p>
  </div>;
}

export function SharedProjects() {
  const t = useTranslations('Team');
  const { error } = useErrorText();
  const client = useQueryClient();
  const q = useApiQuery<{ projects: { id: string; name: string; role: 'viewer' | 'operator'; ownerEmail: string; servers: number }[] }>(['shared-projects'], '/shared-projects');
  const me = useMe()?.id;
  if (!q.data?.projects.length) return null;
  async function leave(id: string) {
    if (!me) return;
    try { await apiFetch(`/projects/${id}/members/${me}`, { method: 'DELETE' }); toast.success(t('left')); }
    catch (e) { toast.danger(error(e)); }
    for (const queryKey of [['shared-projects'], ['servers']]) void client.invalidateQueries({ queryKey });
  }
  return <Section title={t('sharedTitle')} description={t('sharedHelp')}>
    <ul className="flex flex-col divide-y divide-separator rounded-lg border border-border">
      {q.data.projects.map((p) => <li key={p.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
        <I name="users" size={16} className="text-muted"/>
        <span className="min-w-0 flex-1"><span className="block truncate font-medium">{p.name}</span>
          <span className="block text-xs text-muted">{t('sharedBy', { email: p.ownerEmail, n: p.servers })}</span></span>
        <StatusChip tone={p.role === 'operator' ? 'accent' : 'default'}>{t(`role.${p.role}`)}</StatusChip>
        {p.servers > 0 && <ButtonLink size="sm" variant="ghost" href={`/?project=${p.id}`}><I name="server" size={15}/>{t('show')}</ButtonLink>}
        <ConfirmButton size="sm" variant="ghost" icon={<I name="log-out" size={14}/>} label={t('leave')} title={t('leaveTitle', { name: p.name })} body={t('leaveBody')}
          confirmLabel={t('leave')} cancelLabel={t('cancel')} onConfirm={() => leave(p.id)}/>
      </li>)}
    </ul>
  </Section>;
}
