"use client";
// Server settings: what customers may do on their own servers (the API enforces it; staff always may), and the
// hardware options every new VM gets.
import { Button, Card, toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { I } from '../../../../components/icon';
import { FormActions, FormSection, Notice, NumberInput, SelectInput, SwitchInput, TextInput, Loading } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { useApiQuery } from '../../../../lib/query';
import { keepEdits } from '../../../../lib/latest';

type Doc = { customer: { power: boolean; console: boolean; iso: boolean; rootPassword: boolean; delete: boolean; snapshots: boolean; resize: boolean; reinstall: boolean; backups: boolean };
  backups?: { maxPerServer: number }; hardware: { cpuHotAdd: boolean; memoryHotAdd: boolean; nestedHv: boolean };
  traffic?: { overLimit: 'notify' | 'throttle'; throttleMbps: number }; deleteGraceHours?: number; guestUpdates?: boolean; consoleAutologin?: boolean; naming?: { pattern: string; customerMayChoose: boolean; vmLabel?: string }; ipHistoryMonths?: number };

export default function ServerSettings({ readOnly }: { readOnly: boolean }) {
  const t = useTranslations('Settings.servers');
  const { error, field } = useErrorText();
  const [fields, setFields] = useState<Record<string, string>>({});
  const client = useQueryClient();
  const q = useApiQuery<Doc>(['settings', 'servers'], '/admin/settings/servers').data;
  const [v, setV] = useState<Doc | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q && !v) setV(q); }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!v) return <Loading of={['settings', 'servers']}/>;
  async function save() {
    setBusy(true); setFields({});
    // The saved document goes back into the cache: a later visit to this tab starts from it, not from the old one.
    const sent = v;
    try { const r = await apiFetch<Doc>('/admin/settings/servers', { method: 'PUT', body: sent }); client.setQueryData(['settings', 'servers'], r); setV(keepEdits(sent, r)); toast.success(t('saved')); }
    catch (e) { setFields((e as { fields?: Record<string, string> }).fields ?? {}); toast.danger(error(e)); } finally { setBusy(false); }
  }
  const icons = { power: 'power', console: 'square-terminal', iso: 'disc-3', rootPassword: 'key-round', delete: 'trash-2', snapshots: 'camera', resize: 'gauge', reinstall: 'refresh-cw', backups: 'archive' } as const;
  return <Card><Card.Content className="flex flex-col">
    <FormSection title={t('customer')} description={t('customerHelp')} icon={<I name="user-cog" size={16}/>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {(Object.keys(icons) as (keyof Doc['customer'])[]).map((k) => <div key={k} className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
          <div className="flex items-start gap-2">
            <I name={{ power: 'power', console: 'square-terminal', iso: 'disc-3', rootPassword: 'key-round', delete: 'trash-2', snapshots: 'camera', resize: 'gauge', reinstall: 'refresh-cw', backups: 'archive' }[k]} size={16}/>
            <div><p className="text-sm font-medium">{t(`actions.${k}`)}</p><p className="text-xs text-muted">{t(`actionHelp.${k}`)}</p></div>
          </div>
          <SwitchInput label={<span className="sr-only">{t(`actions.${k}`)}</span>} isSelected={v.customer[k]} isDisabled={readOnly}
            onChange={(x) => setV({ ...v, customer: { ...v.customer, [k]: x } })}/>
        </div>)}
      </div>
      <p className="text-xs text-muted">{t('rolesNote')}</p>
    </FormSection>
    <FormSection title={t('naming.title')} description={t('naming.help')} icon={<I name="tag" size={16}/>}>
      <TextInput label={t('naming.pattern')} help={t('naming.patternHelp', { six: '[a-z0-9]{6}', four: '\\d{4}', vars: '{brand} {location} {image} {year}', example: '{brand}-{location}-vm-[a-z0-9]{6}' })} value={v.naming?.pattern ?? ''} isDisabled={readOnly} maxLength={120} spellCheck={false} placeholder="{brand}-{location}-vm-[a-z0-9]{6}"
        onChange={(x) => setV({ ...v, naming: { customerMayChoose: true, ...v.naming, pattern: x } })} error={field(fields['naming.pattern'])}/>
      <TextInput label={t('naming.vmLabel')} help={t('naming.vmLabelHelp', { name: '{name}', id: '{id}' })} value={v.naming?.vmLabel ?? '{name}'} isDisabled={readOnly} maxLength={60} spellCheck={false}
        onChange={(x) => setV({ ...v, naming: { pattern: '', customerMayChoose: true, ...v.naming, vmLabel: x } })} error={field(fields['naming.vmLabel'])}/>
      <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
        <div><p className="text-sm font-medium">{t('naming.choose')}</p><p className="text-xs text-muted">{t('naming.chooseHelp')}</p></div>
        <SwitchInput label={<span className="sr-only">{t('naming.choose')}</span>} isSelected={v.naming?.customerMayChoose !== false} isDisabled={readOnly} onChange={(x) => setV({ ...v, naming: { pattern: '', ...v.naming, customerMayChoose: x } })}/>
      </div>
    </FormSection>
    <FormSection title={t('backupsTitle')} description={t('backupsHelp')} icon={<I name="archive" size={16}/>}>
      <NumberInput className="max-w-xs" label={t('maxBackups')} value={v.backups?.maxPerServer ?? 7} minValue={1} maxValue={50} isDisabled={readOnly} onChange={(x) => setV({ ...v, backups: { maxPerServer: x ?? 7 } })}/>
    </FormSection>
    <FormSection title={t('deleteTitle')} description={t('deleteHelp')} icon={<I name="history" size={16}/>}>
      <NumberInput className="max-w-xs" label={t('deleteGraceHours')} value={v.deleteGraceHours ?? 24} minValue={0} maxValue={168} isDisabled={readOnly} onChange={(x) => setV({ ...v, deleteGraceHours: x ?? 0 })}/>
    </FormSection>
    <FormSection title={t('ipHistory.title')} description={t('ipHistory.help')} icon={<I name="network" size={16}/>}>
      <NumberInput className="max-w-xs" label={t('ipHistory.months')} value={v.ipHistoryMonths ?? 0} minValue={0} maxValue={240} isDisabled={readOnly} onChange={(x) => setV({ ...v, ipHistoryMonths: x ?? 0 })}/>
    </FormSection>
    <FormSection title={t('traffic')} description={t('trafficHelp')} icon={<I name="gauge" size={16}/>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectInput label={t('overLimit')} value={v.traffic?.overLimit ?? 'throttle'} isDisabled={readOnly} onChange={(x) => setV({ ...v, traffic: { throttleMbps: 10, ...v.traffic, overLimit: x as 'throttle' } })}
          options={[{ id: 'throttle', label: t('overLimitThrottle') }, { id: 'notify', label: t('overLimitNotify') }]}/>
        {(v.traffic?.overLimit ?? 'throttle') === 'throttle' && <NumberInput label={t('throttleMbps')} value={v.traffic?.throttleMbps ?? 10} minValue={1} maxValue={10000} isDisabled={readOnly}
          onChange={(x) => setV({ ...v, traffic: { overLimit: 'throttle', ...v.traffic, throttleMbps: x ?? 10 } })} help={t('throttleHelp')}/>}
      </div>
    </FormSection>
    <FormSection title={t('updatesTitle')} description={t('updatesHelp')} icon={<I name="shield-check" size={16}/>}>
      <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
        <div><p className="text-sm font-medium">{t('guestUpdates')}</p><p className="text-xs text-muted">{t('guestUpdatesHelp')}</p></div>
        <SwitchInput label={<span className="sr-only">{t('guestUpdates')}</span>} isSelected={v.guestUpdates !== false} isDisabled={readOnly} onChange={(x) => setV({ ...v, guestUpdates: x })}/>
      </div>
    </FormSection>
    <FormSection title={t('consoleTitle')} description={t('consoleHelp')} icon={<I name="terminal" size={16}/>}>
      <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
        <div><p className="text-sm font-medium">{t('consoleAutologin')}</p><p className="text-xs text-muted">{t('consoleAutologinHelp')}</p></div>
        <SwitchInput label={<span className="sr-only">{t('consoleAutologin')}</span>} isSelected={v.consoleAutologin !== false} isDisabled={readOnly} onChange={(x) => setV({ ...v, consoleAutologin: x })}/>
      </div>
    </FormSection>
    <FormSection title={t('hardware')} description={t('hardwareHelp')} icon={<I name="cpu" size={16}/>}>
      {(['cpuHotAdd', 'memoryHotAdd', 'nestedHv'] as const).map((k) => <div key={k} className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
        <div><p className="text-sm font-medium">{t(`hw.${k}`)}</p><p className="text-xs text-muted">{t(`hwHelp.${k}`)}</p></div>
        <SwitchInput label={<span className="sr-only">{t(`hw.${k}`)}</span>} isSelected={v.hardware[k]} isDisabled={readOnly}
          onChange={(x) => setV({ ...v, hardware: { ...v.hardware, [k]: x } })}/>
      </div>)}
      <Notice tone="default">{t('hardwareNote')}</Notice>
    </FormSection>
    {!readOnly && <FormActions><Button isPending={busy} onPress={save}><I name="check" size={16}/>{t('save')}</Button></FormActions>}
  </Card.Content></Card>;
}
