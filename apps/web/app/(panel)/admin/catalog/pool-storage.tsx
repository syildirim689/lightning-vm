"use client";
// A location's storage: how full its datastores are and who is on them, where a new disk goes, and load balancing
// between its hosts and datastores.
import { Button, Disclosure } from '@heroui/react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { useEffect, useState } from 'react';
import { I } from '../../../../components/icon';
import { ConfirmButton, DataTable, Loading, Notice, SelectInput, StatusChip, SwitchInput, TextInput } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { useApiAction, useApiQuery } from '../../../../lib/query';

type Store = { moref: string; name: string; type: string | null; capacityBytes: number; freeBytes: number; uncommittedBytes: number; pendingBytes: number; roomBytes: number; usedPct: number; limitPct: number;
  accessible: boolean; maintenance: boolean; paused: boolean; refreshedAt: string; servers: { id: string; name: string; bytes: number }[] };
type Balance = { mode: 'off' | 'suggest' | 'auto' };
type Doc = { policy: 'most_free' | 'best_fit' | 'in_order'; canMove: boolean; balance: Balance; namePattern: string; salesStopped: 'cpu' | 'memory' | 'storage' | null; datastores: Store[];
  hosts: { moref: string; name: string; usable: boolean; cpuPct: number | null; memoryPct: number | null; cpuLimit: number; memoryLimit: number; servers: number }[];
  moves: { id: string; serverId: string; serverName: string; reason: 'cpu' | 'memory' | 'storage'; outcome: 'started' | 'suggested' | 'failed'; error: string | null; createdAt: string; source: string; target: string; targetMoref: string; status: string | null }[] };

export function PoolStorage({ poolId }: { poolId: string }) {
  const t = useTranslations('Catalog.storage');
  const [open, setOpen] = useState(false);
  return <Disclosure isExpanded={open} onExpandedChange={setOpen}>
    <Disclosure.Heading><Disclosure.Trigger className="flex items-center gap-2 text-sm font-medium text-accent">{t('title')}<Disclosure.Indicator/></Disclosure.Trigger></Disclosure.Heading>
    <Disclosure.Content><Disclosure.Body className="pt-3">{open && <Body poolId={poolId}/>}</Disclosure.Body></Disclosure.Content>
  </Disclosure>;
}

function Body({ poolId }: { poolId: string }) {
  const t = useTranslations('Catalog.storage');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const path = `/admin/pools/${poolId}/storage`;
  const key = ['catalog', 'pool-storage', poolId];
  const doc = useApiQuery<Doc>(key, path).data;
  const { field } = useErrorText();
  const [pattern, setPattern] = useState<string | null>(null);
  const [b, setB] = useState<Balance | null>(null);
  useEffect(() => { if (doc && !b) setB(doc.balance); }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useApiAction((body: Record<string, unknown>) => apiFetch(path, { method: 'PUT', body }), { invalidate: [key], success: t('saved') });
  const empty = useApiAction((moref: string) => apiFetch<{ started: string[]; skipped: unknown[] }>(`${path}/${encodeURIComponent(moref)}/evacuate`, { method: 'POST' }),
    { invalidate: [key], success: (r) => t('evacuated', { started: r.started.length, skipped: r.skipped.length }) });
  const move = useApiAction((m: Doc['moves'][number]) => apiFetch(`/admin/servers/${m.serverId}/migrate`, { method: 'POST', body: m.reason === 'storage' ? { datastoreMoref: m.targetMoref } : { hostMoref: m.targetMoref } }),
    { invalidate: [key], success: t('moving') });
  if (!doc || !b) return <Loading of={key}/>;
  const gb = (v: number) => `${format.number(v / 1024 ** 3, { maximumFractionDigits: 0 })} GB`;
  const at = (v: string) => format.dateTime(new Date(v), { dateStyle: 'short', timeStyle: 'short' });
  const order = doc.datastores.map((d) => d.moref);
  const up = (i: number) => { const o = [...order]; [o[i - 1], o[i]] = [o[i], o[i - 1]]; save.mutate({ order: o }); };
  const stale = doc.datastores.some((d) => now.getTime() - Date.parse(d.refreshedAt) > 30 * 60_000);
  return <div className="flex flex-col gap-4">
    {doc.salesStopped && <Notice tone="warning">{t(`stopped.${doc.salesStopped}`)}</Notice>}
    <div className="flex flex-wrap items-end gap-3">
      <TextInput className="min-w-56 flex-1" label={t('namePattern')} help={t('namePatternHelp')} value={pattern ?? doc.namePattern} onChange={setPattern} maxLength={120} spellCheck={false} placeholder="{brand}-{location}-vm-[a-z0-9]{6}" error={field((save.error as { fields?: Record<string, string> } | null)?.fields?.namePattern)}/>
      <Button size="sm" variant="secondary" isPending={save.isPending} isDisabled={pattern === null || pattern === doc.namePattern} onPress={() => save.mutate({ namePattern: pattern })}><I name="check" size={14}/>{t('saveName')}</Button>
    </div>
    <SelectInput label={t('policy')} help={t(`policyHelp.${doc.policy}`)} value={doc.policy} isDisabled={save.isPending} onChange={(v) => save.mutate({ policy: v })}
      options={(['most_free', 'best_fit', 'in_order'] as const).map((id) => ({ id, label: t(`policies.${id}`) }))}/>
    <DataTable label={t('datastores')} rows={doc.datastores} rowKey={(d) => d.moref} minWidth={620}
      columns={[{ id: 'name', label: t('datastore') }, { id: 'used', label: t('used') }, { id: 'room', label: t('room') }, { id: 'servers', label: t('servers') }, { id: 'takes', label: t('takesNew') }, { id: 'act', label: <span className="sr-only">{t('actions')}</span> }]}
      cells={(d) => [
        <span key="n" className="flex flex-col gap-0.5"><span className="font-medium">{d.name}</span><span className="text-xs text-muted">{d.type ?? ''}</span>
          {!d.accessible && <StatusChip tone="danger">{t('notAccessible')}</StatusChip>}{d.maintenance && <StatusChip tone="warning">{t('maintenance')}</StatusChip>}</span>,
        <span key="u" className="flex flex-col"><span className={`tabular-nums ${d.usedPct >= d.limitPct ? 'text-warning' : ''}`}>{format.number(d.usedPct, { maximumFractionDigits: 1 })}%</span>
          <span className="text-xs tabular-nums text-muted">{t('freeOf', { free: gb(d.freeBytes), total: gb(d.capacityBytes) })}</span></span>,
        <span key="r" className="flex flex-col"><span className="tabular-nums">{gb(d.roomBytes)}</span>
          {d.uncommittedBytes + d.pendingBytes > 0 && <span className="text-xs tabular-nums text-muted">{t('promised', { n: gb(d.uncommittedBytes + d.pendingBytes) })}</span>}</span>,
        d.servers.length ? <details key="s"><summary className="cursor-pointer">{d.servers.length}</summary><ul className="flex flex-col text-xs">
          {d.servers.map((s) => <li key={s.id}><a className="hover:underline" href={`/servers/${s.id}`}>{s.name}</a> <span className="text-muted">{s.bytes ? gb(s.bytes) : ''}</span></li>)}</ul></details> : '0',
        <SwitchInput key="t" label={<span className="sr-only">{t('takesNewOf', { name: d.name })}</span>} isSelected={!d.paused} isDisabled={save.isPending}
          onChange={(on) => save.mutate({ paused: doc.datastores.filter((x) => (x.moref === d.moref ? !on : x.paused)).map((x) => x.moref) })}/>,
        <span key="a" className="flex gap-1">
          {doc.policy === 'in_order' && order.indexOf(d.moref) > 0 && <Button size="sm" variant="ghost" isIconOnly aria-label={t('up', { name: d.name })} isDisabled={save.isPending} onPress={() => up(order.indexOf(d.moref))}><I name="arrow-up" size={14}/></Button>}
          {doc.canMove && doc.datastores.length > 1 && d.servers.length > 0 && <ConfirmButton size="sm" variant="ghost" icon={<I name="truck" size={14}/>} label={t('evacuate')} title={t('evacuateTitle', { name: d.name })} body={t('evacuateBody')}
            confirmLabel={t('evacuate')} cancelLabel={t('cancel')} isDisabled={empty.isPending} onConfirm={() => empty.mutate(d.moref)}/>}</span>]}/>
    <p className="text-xs text-muted">{t('roomNote')}</p>
    {stale && <Notice tone="warning">{t('stale')}</Notice>}
    <div className="flex flex-col gap-3 rounded-xl border border-border p-3">
      <p className="font-medium">{t('balance')}</p>
      {!doc.canMove ? <Notice tone="default">{t('cannotMove')}</Notice> : <>
        <SelectInput label={t('mode')} help={t(`modeHelp.${b.mode}`)} value={b.mode} onChange={(v) => setB({ ...b, mode: v as Balance['mode'] })} options={(['off', 'suggest', 'auto'] as const).map((id) => ({ id, label: t(`modes.${id}`) }))}/>
        {b.mode === 'auto' && <p className="text-xs text-muted">{t('drsNote')}</p>}
        <div><Button size="sm" variant="secondary" isPending={save.isPending} onPress={() => save.mutate({ mode: b.mode })}><I name="check" size={14}/>{t('saveBalance')}</Button></div>
      </>}
      <p className="text-sm"><NextLink className="text-accent hover:underline" href="/admin/vmware#limits">{t('limitsLink')}</NextLink></p>
      <DataTable label={t('hosts')} rows={doc.hosts} rowKey={(h) => h.moref} minWidth={420}
        columns={[{ id: 'h', label: t('host') }, { id: 'c', label: 'CPU' }, { id: 'm', label: 'RAM' }, { id: 's', label: t('servers') }]}
        cells={(h) => [h.name, h.cpuPct === null ? '–' : `${h.cpuPct}% / ${h.cpuLimit}%`, h.memoryPct === null ? '–' : `${h.memoryPct}% / ${h.memoryLimit}%`, h.servers]}/>
      {doc.moves.length > 0 && <DataTable label={t('moves')} rows={doc.moves} rowKey={(m) => m.id} minWidth={560}
        columns={[{ id: 'w', label: t('when') }, { id: 's', label: t('server') }, { id: 'f', label: t('fromTo') }, { id: 'o', label: t('outcome') }, { id: 'a', label: <span className="sr-only">{t('actions')}</span> }]}
        cells={(m) => [at(m.createdAt), <a key="s" className="hover:underline" href={`/servers/${m.serverId}`}>{m.serverName}</a>, `${m.source} → ${m.target} (${t(`reasons.${m.reason}`)})`,
          <StatusChip key="o" tone={m.outcome === 'failed' || m.status === 'failed' ? 'danger' : m.outcome === 'suggested' ? 'default' : m.status === 'succeeded' ? 'success' : 'accent'}>{t(m.outcome === 'failed' || m.status === 'failed' ? 'outcomes.failed' : m.outcome === 'suggested' ? 'outcomes.suggested' : m.status === 'succeeded' ? 'outcomes.done' : 'outcomes.started')}</StatusChip>,
          m.outcome === 'suggested' && now.getTime() - Date.parse(m.createdAt) < 6 * 3600_000 ? <Button key="a" size="sm" variant="secondary" isDisabled={move.isPending} onPress={() => move.mutate(m)}><I name="truck" size={14}/>{t('move')}</Button> : null]}/>}
    </div>
  </div>;
}
