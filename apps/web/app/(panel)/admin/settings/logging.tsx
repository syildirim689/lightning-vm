"use client";
// What the panel keeps of what people do: the activity log (which requests, with their input or not, how long) and
// the recorded console sessions (on or off, the keyboard too or only the screen, how long, whether people are told).
import { Button, Card, toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { I } from '../../../../components/icon';
import { ButtonLink, FormActions, FormSection, Loading, Notice, NumberInput, SwitchInput } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { keepEdits } from '../../../../lib/latest';
import { useApiQuery } from '../../../../lib/query';

export type LoggingDoc = { requests: 'off' | 'writes' | 'all'; bodies: boolean; requestDays: number; auditDays: number; recordConsole: boolean; recordInput: boolean; recordingDays: number; notifyUser: boolean };

export default function LoggingSettings({ readOnly }: { readOnly: boolean }) {
  const t = useTranslations('Settings.logging');
  const { error } = useErrorText();
  const client = useQueryClient();
  const q = useApiQuery<LoggingDoc>(['settings', 'logging'], '/admin/settings/logging').data;
  const [v, setV] = useState<LoggingDoc | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q && !v) setV(q); }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!v) return <Loading of={['settings', 'logging']}/>;
  async function save() {
    const sent = v!;
    setBusy(true);
    try { const r = await apiFetch<LoggingDoc>('/admin/settings/logging', { method: 'PUT', body: sent }); client.setQueryData(['settings', 'logging'], r); setV((now) => (now ? keepEdits(sent, r)(now) : r)); toast.success(t('saved')); }
    catch (e) { toast.danger(error(e)); } finally { setBusy(false); }
  }
  const days = (k: 'requestDays' | 'auditDays' | 'recordingDays') => <NumberInput label={t(`days.${k}`)} value={v[k]} minValue={0} maxValue={3650} isDisabled={readOnly}
    onChange={(x) => setV({ ...v, [k]: x ?? 0 })} help={v[k] === 0 ? t('forever') : t('daysHelp', { n: v[k] })}/>;
  return <Card><Card.Content className="flex flex-col">
    <FormSection title={t('requests')} description={t('requestsHelp')} icon={<I name="scroll-text" size={16}/>}>
      <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label={t('requests')}>
        {(['off', 'writes', 'all'] as const).map((p) => <button key={p} type="button" role="radio" aria-checked={v.requests === p} disabled={readOnly}
          onClick={() => setV({ ...v, requests: p })}
          className={`flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors ${v.requests === p ? 'border-accent bg-accent-soft' : 'border-border hover:border-accent'}`}>
          <span className="text-sm font-semibold">{t(`levels.${p}`)}</span><span className="text-xs text-muted">{t(`levelHelp.${p}`)}</span>
        </button>)}
      </div>
      <SwitchInput label={t('bodies')} isSelected={v.bodies} onChange={(x) => setV({ ...v, bodies: x })} isDisabled={readOnly || v.requests === 'off'}/>
      <p className="text-xs text-muted">{t('masked')}</p>
    </FormSection>
    <FormSection title={t('retention')} description={t('retentionHelp')} icon={<I name="calendar-clock" size={16}/>}>
      <div className="grid gap-3 sm:grid-cols-3">{days('requestDays')}{days('auditDays')}{days('recordingDays')}</div>
    </FormSection>
    <FormSection title={t('console')} description={t('consoleHelp')} icon={<I name="monitor-play" size={16}/>}>
      <SwitchInput label={t('recordConsole')} isSelected={v.recordConsole} onChange={(x) => setV({ ...v, recordConsole: x })} isDisabled={readOnly}/>
      <SwitchInput label={t('recordInput')} isSelected={v.recordInput} onChange={(x) => setV({ ...v, recordInput: x })} isDisabled={readOnly || !v.recordConsole}/>
      {v.recordConsole && v.recordInput && <Notice tone="warning">{t('inputWarning')}</Notice>}
      <SwitchInput label={t('notifyUser')} isSelected={v.notifyUser} onChange={(x) => setV({ ...v, notifyUser: x })} isDisabled={readOnly || !v.recordConsole}/>
      {v.recordConsole && !v.notifyUser && <Notice tone="warning">{t('notifyWarning')}</Notice>}
      <p className="text-xs text-muted">{t('privacy')}</p>
    </FormSection>
    <FormSection title={t('view')} description={t('viewHelp')} icon={<I name="eye" size={16}/>}>
      <div className="flex flex-wrap gap-2">
        <ButtonLink href="/admin/audit?tab=activity" variant="secondary"><I name="scroll-text" size={16}/>{t('openActivity')}</ButtonLink>
        <ButtonLink href="/admin/audit?tab=recordings" variant="secondary"><I name="monitor-play" size={16}/>{t('openRecordings')}</ButtonLink>
      </div>
    </FormSection>
    {!readOnly && <FormActions><Button isPending={busy} onPress={save}><I name="check" size={16}/>{t('save')}</Button></FormActions>}
  </Card.Content></Card>;
}
