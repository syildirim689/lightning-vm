"use client";
// Load limits of the hosts: the default for all of them, and any limit set apart for one host or for all the ticked ones.
import { Button, Modal } from '@heroui/react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { I } from '../../../../components/icon';
import { CheckboxInput, DataTable, FormActions, NumberInput, Section, SelectInput, StatusChip } from '../../../../components/ui';
import { apiFetch } from '../../../../lib/api';
import { useApiAction, useApiQuery } from '../../../../lib/query';

type Limits = { cpuPct: number; memoryPct: number; storagePct: number; minutes: number; stopSales: boolean; alert: boolean };
type Own = { [K in keyof Limits]: Limits[K] | null };
type Host = { connectionId: string; connectionName: string; kind: string; moref: string; name: string; limits: Limits; own: Own; cpuPct: number | null; memoryPct: number | null; storagePct: number | null;
  measuredAt: string | null; over: 'cpu' | 'memory' | null; overSince: string | null; stopped: string[] };
type Doc = { defaults: Limits; hosts: Host[] };
const key = ['vmware', 'host-limits'];
const numbers = ['cpuPct', 'memoryPct', 'storagePct', 'minutes'] as const;
const flags = ['stopSales', 'alert'] as const;
const range = { cpuPct: [50, 100], memoryPct: [50, 100], storagePct: [50, 100], minutes: [10, 120] } as const;
const idOf = (h: Host) => `${h.connectionId}/${h.moref}`;

export default function HostLimits() {
  const t = useTranslations('HostLimits');
  const format = useFormatter();
  const doc = useApiQuery<Doc>(key, '/admin/host-limits', { refetchInterval: 60_000 }).data;
  const [ticked, setTicked] = useState<string[]>([]);
  const [editing, setEditing] = useState<'defaults' | Host[] | null>(null);
  if (!doc) return null;
  const hosts = doc.hosts.filter((h) => ticked.includes(idOf(h)));
  const at = (v: string) => format.dateTime(new Date(v), { dateStyle: 'short', timeStyle: 'short' });
  const measure = (now: number | null, limit: number, own: number | null) => <span className="flex flex-col"><span className={`tabular-nums ${now !== null && now >= limit ? 'text-danger' : ''}`}>{now === null ? '–' : `${now}%`}</span>
    <span className="text-xs tabular-nums text-muted">{t('limit', { n: limit })}{own !== null && ` · ${t('own')}`}</span></span>;
  return <div id="limits"><Section title={t('title')} description={t('help')} actions={<span className="flex flex-wrap gap-2">
    {hosts.length > 0 && <Button size="sm" onPress={() => setEditing(hosts)}><I name="pencil" size={14}/>{t('editMany', { n: hosts.length })}</Button>}
    <Button size="sm" variant="secondary" onPress={() => setEditing('defaults')}><I name="settings" size={14}/>{t('defaults')}</Button></span>}>
    <p className="mb-3 text-sm text-muted">{t('defaultsNow', { cpu: doc.defaults.cpuPct, memory: doc.defaults.memoryPct, storage: doc.defaults.storagePct, minutes: doc.defaults.minutes })}</p>
    {doc.hosts.length > 1 && <div className="mb-2"><CheckboxInput label={t('all')} isSelected={hosts.length === doc.hosts.length} onChange={(on) => setTicked(on ? doc.hosts.map(idOf) : [])}/></div>}
    <DataTable label={t('title')} rows={doc.hosts} rowKey={idOf} empty={t('none')} minWidth={860}
      columns={[{ id: 'tick', label: <span className="sr-only">{t('select')}</span> }, { id: 'host', label: t('host') }, { id: 'cpu', label: 'CPU' }, { id: 'ram', label: 'RAM' }, { id: 'disk', label: t('disk') }, { id: 'state', label: t('state') }, { id: 'act', label: <span className="sr-only">{t('edit')}</span> }]}
      cells={(h) => [<CheckboxInput key="t" label={<span className="sr-only">{t('selectOne', { name: h.name })}</span>} isSelected={ticked.includes(idOf(h))} onChange={(on) => setTicked(on ? [...ticked, idOf(h)] : ticked.filter((x) => x !== idOf(h)))}/>,
        <span key="h" className="flex flex-col"><span className="font-medium">{h.name}</span><span className="text-xs text-muted">{h.connectionName}</span></span>,
        measure(h.cpuPct, h.limits.cpuPct, h.own.cpuPct), measure(h.memoryPct, h.limits.memoryPct, h.own.memoryPct), measure(h.storagePct, h.limits.storagePct, h.own.storagePct),
        <span key="s" className="flex flex-col items-start gap-1">
          {h.over ? <StatusChip tone="danger">{t(`over.${h.over}`)}</StatusChip> : h.measuredAt ? <StatusChip tone="success">{t('ok')}</StatusChip> : <StatusChip tone="default">{t('notMeasured')}</StatusChip>}
          {h.overSince && <span className="text-xs text-muted">{t('since', { time: at(h.overSince) })}</span>}
          {h.stopped.length > 0 && <StatusChip tone="warning">{t('stopped', { pools: h.stopped.join(', ') })}</StatusChip>}
          {!h.limits.stopSales && <span className="text-xs text-muted">{t('salesGoOn')}</span>}</span>,
        <Button key="e" size="sm" variant="ghost" isIconOnly aria-label={t('editOne', { name: h.name })} onPress={() => setEditing([h])}><I name="pencil" size={14}/></Button>]}/>
    <Modal.Backdrop isOpen={!!editing} onOpenChange={(open) => { if (!open) setEditing(null); }}>
      <Modal.Container size="md" scroll="inside"><Modal.Dialog>
        <Modal.CloseTrigger/>
        <Modal.Header><Modal.Heading>{editing === 'defaults' ? t('defaults') : editing?.length === 1 ? editing[0].name : t('editMany', { n: editing?.length ?? 0 })}</Modal.Heading></Modal.Header>
        <Modal.Body>{editing === 'defaults' ? <Defaults value={doc.defaults} onDone={() => setEditing(null)}/> : editing && <Edit hosts={editing} defaults={doc.defaults} onDone={() => { setEditing(null); setTicked([]); }}/>}</Modal.Body>
      </Modal.Dialog></Modal.Container>
    </Modal.Backdrop>
  </Section></div>;
}

function Defaults({ value, onDone }: { value: Limits; onDone: () => void }) {
  const t = useTranslations('HostLimits');
  const [v, setV] = useState(value);
  const save = useApiAction(() => apiFetch('/admin/host-limits/defaults', { method: 'PUT', body: v }), { invalidate: [key], success: t('saved'), onSuccess: onDone });
  return <div className="flex flex-col gap-4"><p className="text-sm text-muted">{t('defaultsHelp')}</p>
    <div className="grid gap-3 sm:grid-cols-2">{numbers.map((k) => <NumberInput key={k} label={t(k)} value={v[k]} minValue={range[k][0]} maxValue={range[k][1]} onChange={(x) => setV({ ...v, [k]: x ?? v[k] })}/>)}</div>
    {flags.map((k) => <CheckboxInput key={k} label={t(k)} help={t(`${k}Help`)} isSelected={v[k]} onChange={(x) => setV({ ...v, [k]: x })}/>)}
    <FormActions><Button variant="tertiary" onPress={onDone}>{t('cancel')}</Button><Button isPending={save.isPending} onPress={() => save.mutate()}>{t('save')}</Button></FormActions></div>;
}

// Each limit: left as it is, back to the default, or a value. For one host it starts from what it has.
type Choice = 'keep' | 'default' | 'own';
function Edit({ hosts, defaults, onDone }: { hosts: Host[]; defaults: Limits; onDone: () => void }) {
  const t = useTranslations('HostLimits');
  const single = hosts.length === 1 ? hosts[0] : null;
  const [choice, setChoice] = useState<Record<keyof Limits, Choice>>(() => Object.fromEntries([...numbers, ...flags].map((k) => [k, !single ? 'keep' : single.own[k] === null ? 'default' : 'own'])) as Record<keyof Limits, Choice>);
  const [v, setV] = useState<Limits>(single ? single.limits : defaults);
  const limits = Object.fromEntries([...numbers, ...flags].filter((k) => choice[k] !== 'keep').map((k) => [k, choice[k] === 'default' ? null : v[k]]));
  const save = useApiAction(() => apiFetch('/admin/host-limits', { method: 'PUT', body: { hosts: hosts.map((h) => ({ connectionId: h.connectionId, moref: h.moref })), limits } }), { invalidate: [key], success: t('saved'), onSuccess: onDone });
  const shown = (k: keyof Limits) => (typeof defaults[k] === 'boolean' ? t(defaults[k] ? 'yes' : 'no') : String(defaults[k]));
  return <div className="flex flex-col gap-3">
    {!single && <p className="text-sm text-muted">{hosts.map((h) => h.name).join(', ')}</p>}
    {[...numbers, ...flags].map((k) => <div key={k} className="grid items-end gap-3 sm:grid-cols-2">
      <SelectInput label={t(k)} value={choice[k] === 'own' && typeof v[k] === 'boolean' ? (v[k] ? 'yes' : 'no') : choice[k]}
        onChange={(c) => { if (c === 'yes' || c === 'no') { setV({ ...v, [k]: c === 'yes' }); setChoice({ ...choice, [k]: 'own' }); } else setChoice({ ...choice, [k]: c as Choice }); }}
        options={[...(single ? [] : [{ id: 'keep', label: t('keep') }]), { id: 'default', label: t('useDefault', { value: shown(k) }) }, ...(typeof v[k] === 'boolean' ? [{ id: 'yes', label: t('yes') }, { id: 'no', label: t('no') }] : [{ id: 'own', label: t('ownValue') }])]}/>
      {choice[k] === 'own' && typeof v[k] === 'number' && <NumberInput label={t('value')} value={v[k] as number} minValue={range[k as 'cpuPct'][0]} maxValue={range[k as 'cpuPct'][1]} onChange={(x) => setV({ ...v, [k]: x ?? v[k] })}/>}
    </div>)}
    <FormActions><Button variant="tertiary" onPress={onDone}>{t('cancel')}</Button><Button isPending={save.isPending} isDisabled={!Object.keys(limits).length} onPress={() => save.mutate()}>{t('save')}</Button></FormActions>
  </div>;
}
