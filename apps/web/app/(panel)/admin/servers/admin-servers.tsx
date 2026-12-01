"use client";
import { Button, Card, SearchField, Tabs } from '@heroui/react';
import NextLink from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { memoryGb } from '../../../../lib/sizes';
import { parseAsBoolean, parseAsString, parseAsStringLiteral, useQueryState } from 'nuqs';
import { I } from '../../../../components/icon';
import { Ago, ConfirmButton, DataTable, Mono, Notice, PageHeader, SelectInput, StatusChip, TextInput } from '../../../../components/ui';
import { useRef, useState } from 'react';
import { can } from '../../../../lib/permissions';
import { useMe } from '../../../../lib/me';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { downloadCsv } from '../../../../lib/csv';
import { fold } from '../../../../lib/note-line';
import { useApiAction, useApiQuery } from '../../../../lib/query';
import { FavoriteStar, moving, ServerType, StateBadge, type Server } from '../../servers-ui';
import { ServerFilters, ServerTotals, stateGroup, useServerFilters } from '../../server-filters';
import { ImportVms } from './import-vms';
import { UpdatesOverview, useUpdatesOverview } from './updates-overview';
import { Copy } from '../../server-extras';
import { useBytes } from '../../../../lib/units';

type Operation = { id: string; kind: string; status: string; step: string | null; attempts: number; errorCode: string | null; errorDetail: string | null;
  warnings?: string[]; createdAt: string; serverName: string | null; serverId: string | null; ownerEmail: string | null };
type Finding = { id: number; kind: string; serverId: string | null; serverName: string | null; vmMoref: string | null; detail: Record<string, string>; lastSeen: string; connectionName: string };

export default function AdminServers() {
  const t = useTranslations('Servers');
  const tt = useTranslations('ServerTypes.filter');
  const format = useFormatter();
  const { error, code: codeText } = useErrorText();
  // Tab and search live in the URL, so a view can be bookmarked and the back button works.
  const [tab, setTab] = useQueryState('tab', parseAsString.withDefault('servers'));
  const servers = useApiQuery<{ servers: Server[] }>(['admin', 'servers'], '/admin/servers', { refetchInterval: (d) => (d?.servers.some(moving) ? 5_000 : 20_000) }).data?.servers ?? [];
  const ops = useApiQuery<{ operations: Operation[] }>(['admin', 'operations'], '/admin/operations', { refetchInterval: 5_000 }).data?.operations ?? [];
  const findings = useApiQuery<{ findings: Finding[] }>(['admin', 'findings'], '/admin/reconciliation', { refetchInterval: 15_000 }).data?.findings ?? [];
  const retry = useApiAction((id: string) => apiFetch(`/admin/operations/${id}/retry`, { method: 'POST' }), { invalidate: [['admin']], success: t('admin.retried') });
  const reconcile = useApiAction(() => apiFetch('/admin/reconcile', { method: 'POST' }), { invalidate: [['admin', 'findings']], success: t('admin.reconcileQueued') });

  const filters = useServerFilters(servers);
  const waitingSecurity = (useUpdatesOverview().data?.servers ?? []).filter((x) => x.reported && x.security > 0).length;
  const me = useMe();
  const [bulkAction, setBulkAction] = useState('shutdown');
  const [bulkTag, setBulkTag] = useState('');
  const tagging = bulkAction === 'tag' || bulkAction === 'untag';
  // Rows ticked for the bulk action. Shift+click gives every row from the last ticked one to this one the state this
  // one takes (as on the customer's list); a row the filters hide no longer counts.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  // What the action applies to: the ticked rows, or (said explicitly) everything the filters show.
  const [scope, setScope] = useState<'selected' | 'shown'>('selected');
  const bulk = useApiAction((ids: string[]) => apiFetch<{ started: number; skipped: number }>('/admin/servers/actions', { method: 'POST', body: { action: bulkAction, serverIds: ids, ...(tagging && { tag: bulkTag.trim() }) }, headers: { 'idempotency-key': crypto.randomUUID() } }),
    { invalidate: [['admin']], success: (r) => (tagging ? t('list.select.tagDone', { n: r.started }) : t('admin.bulkDone', { started: r.started, skipped: r.skipped })),
      onSuccess: () => { setPicked(new Set()); anchor.current = null; setScope('selected'); } });
  const [onlyStarred, setOnlyStarred] = useQueryState('starred', parseAsBoolean.withDefault(false).withOptions({ history: 'replace' }));
  // Kept in the address, so a link to "failed operations" works and the view survives a reload.
  const [opShow, setOpShow] = useQueryState('ops', parseAsStringLiteral(['all', 'failed', 'active'] as const).withDefault('all').withOptions({ history: 'replace' }));
  const [opFind, setOpFind] = useQueryState('opq', parseAsString.withDefault('').withOptions({ history: 'replace', throttleMs: 300 }));
  const opNeedle = fold(opFind.trim());
  const opGroup = (o: Operation) => (o.status === 'failed' ? 'failed' : o.status === 'pending' || o.status === 'running' ? 'active' : 'done');
  const shownOps = ops.filter((o) => (opShow === 'all' || opGroup(o) === opShow) && (!opNeedle || fold(`${o.serverName ?? ''} ${o.ownerEmail ?? ''} ${t(`kind.${o.kind as 'create'}`)} ${o.errorCode ?? ''}`).includes(opNeedle)));
  // Starred first; optionally only them.
  const shown = filters.shown.filter((x) => !onlyStarred || x.favorite).sort((x, y) => Number(!!y.favorite) - Number(!!x.favorite));
  const chosen = shown.filter((x) => picked.has(x.id));
  const flip = (id: string, range: boolean) => {
    const from = shown.findIndex((x) => x.id === anchor.current), to = shown.findIndex((x) => x.id === id);
    setPicked((p) => {
      const n = new Set(p), on = !p.has(id);
      const ids = range && from >= 0 && to >= 0 ? shown.slice(Math.min(from, to), Math.max(from, to) + 1).map((x) => x.id) : [id];
      ids.forEach((x) => (on ? n.add(x) : n.delete(x)));
      return n;
    });
    anchor.current = id;
  };
  const mayBulk = !!me && can(me.permissions, 'servers.manage_all');
  // One request takes at most 200 servers: the first 200 in the order shown.
  const pool = scope === 'shown' ? shown : chosen;
  const targets = pool.slice(0, 200);
  const actionName = t(`action.${bulkAction as 'shutdown'}`);
  const failed = ops.filter((o) => o.status === 'failed').length;
  const bytes = useBytes();
  const opTone = (s: string) => (s === 'succeeded' ? 'success' : s === 'failed' ? 'danger' : s === 'cancelled' ? 'default' : 'accent') as 'success';

  return <>
    <PageHeader eyebrow={t('admin.eyebrow')} title={t('admin.title')} description={t('admin.intro')}/>
    <Card>
      <Card.Content>
        <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k))}>
          <Tabs.ListContainer>
            <Tabs.List aria-label={t('admin.title')}>
              <Tabs.Tab id="servers">{t('admin.servers')} <span className="ml-1 text-xs text-muted">{servers.length}</span><Tabs.Indicator/></Tabs.Tab>
              <Tabs.Tab id="operations">{t('admin.operations')}{failed > 0 && <StatusChip tone="danger">{failed}</StatusChip>}<Tabs.Indicator/></Tabs.Tab>
              <Tabs.Tab id="reconciliation">{t('admin.reconciliation')}{findings.length > 0 && <StatusChip tone="warning">{findings.length}</StatusChip>}<Tabs.Indicator/></Tabs.Tab>
              <Tabs.Tab id="updates">{t('admin.updates')}{waitingSecurity > 0 && <StatusChip tone="danger">{waitingSecurity}</StatusChip>}<Tabs.Indicator/></Tabs.Tab>
              {can(me?.permissions, 'servers.manage_all') && <Tabs.Tab id="import">{t('admin.import')}<Tabs.Indicator/></Tabs.Tab>}
            </Tabs.List>
          </Tabs.ListContainer>

          <Tabs.Panel id="servers" className="flex flex-col gap-4 pt-4">
            <h2 className="sr-only">{t('admin.servers')}</h2>
            <ServerFilters f={filters} placeholder={t('admin.search')}/>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
              <span role="status">{t('admin.shown', { shown: shown.length, total: filters.servers.length })}</span>
              <Button size="sm" variant={onlyStarred ? 'primary' : 'ghost'} aria-pressed={onlyStarred} onPress={() => setOnlyStarred(!onlyStarred)}><I name="star" size={15}/>{t('admin.onlyStarred')}</Button>
              <Button size="sm" variant="secondary" isDisabled={!shown.length} onPress={() => exportCsv(shown)}><I name="download" size={15}/>{t('admin.exportCsv')}</Button>
            </div>
            {mayBulk && shown.length > 0 && <div role="region" aria-label={t('admin.bulkBar')} className="flex flex-col gap-3 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span role="status" className="mr-auto text-sm font-medium tabular-nums">{t('list.select.count', { n: chosen.length })}</span>
                <Button size="sm" variant="ghost" onPress={() => { setPicked(chosen.length === shown.length ? new Set() : new Set(shown.map((x) => x.id))); anchor.current = null; }}>
                  <I name="list-checks" size={15}/>{chosen.length === shown.length ? t('list.select.none') : t('admin.bulkSelectShown', { n: shown.length })}</Button>
                {chosen.length > 0 && chosen.length < shown.length && <Button size="sm" variant="ghost" onPress={() => { setPicked(new Set()); anchor.current = null; }}><I name="x" size={15}/>{t('list.select.none')}</Button>}
              </div>
              <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
                <div role="group" aria-label={t('admin.bulkScope')} className="flex flex-col gap-1">
                  <span aria-hidden className="text-sm font-medium">{t('admin.bulkScope')}</span>
                  <div className="flex flex-wrap gap-1.5">{(['selected', 'shown'] as const).map((k) => <button key={k} type="button" aria-pressed={scope === k} onClick={() => setScope(k)}
                    className={`min-h-11 rounded-lg border px-3 text-sm tabular-nums transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none ${scope === k ? 'border-accent bg-accent-soft text-accent-soft-foreground' : 'border-border hover:border-accent'}`}>
                    {k === 'selected' ? t('admin.bulkScopeSelected', { n: chosen.length }) : t('admin.bulkScopeShown', { n: shown.length })}</button>)}</div>
                </div>
                <SelectInput className="sm:w-56" label={t('admin.bulkWhat')} value={bulkAction} onChange={setBulkAction}
                  options={(['shutdown', 'power_on', 'power_off', 'reset', 'tag', 'untag', 'delete', 'restore'] as const).map((a) => ({ id: a, label: t(`action.${a}`) }))}/>
                {tagging && <TextInput format="tag" className="sm:w-48" label={t('list.select.tags')} value={bulkTag} onChange={setBulkTag} maxLength={24}/>}
                <ConfirmButton variant={['power_off', 'reset', 'delete'].includes(bulkAction) ? 'danger' : 'primary'} icon={<I name="zap" size={15}/>} isDisabled={bulk.isPending || !targets.length || (tagging && !bulkTag.trim())}
                  label={t('admin.bulkApply', { n: targets.length })} title={`${actionName}: ${t('admin.bulkApply', { n: targets.length })}`}
                  body={`${t(scope === 'shown' ? 'admin.bulkConfirm' : 'admin.bulkConfirmSelected', { action: actionName, n: targets.length })}${pool.length > targets.length ? ` ${t('admin.bulkLimit', { n: pool.length, max: targets.length })}` : ''}${bulkAction === 'delete' ? ` ${t('admin.bulkDeleteNote')}` : ''}`}
                  confirmLabel={t('admin.bulkYes', { action: actionName, n: targets.length })} cancelLabel={t('confirm.no')}
                  onConfirm={() => bulk.mutateAsync(targets.map((x) => x.id)).then(() => undefined)}/>
              </div>
              <p className="text-xs text-muted" aria-live="polite">{scope === 'shown' ? t('admin.bulkHelp') : chosen.length ? (pool.length > targets.length ? t('admin.bulkLimit', { n: pool.length, max: targets.length }) : t('list.select.rangeHint')) : t('admin.bulkPick')}</p>
            </div>}
            <DataTable label={t('admin.servers')} rows={shown} rowKey={(s) => s.id} empty={filters.servers.length ? t('admin.emptyFiltered') : t('admin.empty')} minWidth={900}
              columns={[{ id: 'name', label: t('col.name') }, { id: 'owner', label: t('admin.owner') }, { id: 'state', label: t('col.state') }, { id: 'ip', label: 'IP' }, { id: 'size', label: t('col.size') }, { id: 'type', label: tt('label') }, { id: 'loc', label: t('col.location') }, { id: 'tags', label: t('admin.tags') }]}
              cells={(s) => [<span key="n" className="flex items-center gap-1">{mayBulk && <button type="button" role="checkbox" aria-checked={picked.has(s.id)} aria-label={t('list.select.toggle', { name: s.name })} onClick={(e) => flip(s.id, e.shiftKey)}
                  onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); /* a range click must not select the text between */ }}
                  className="-ml-1 grid size-9 shrink-0 place-items-center rounded-lg outline-offset-2 hover:bg-default focus-visible:outline-2 focus-visible:outline-accent">
                  <span aria-hidden className={`grid size-5 place-items-center rounded-md border-2 transition-colors motion-reduce:transition-none ${picked.has(s.id) ? 'border-accent bg-accent text-accent-foreground' : 'border-border bg-surface'}`}>{picked.has(s.id) && <I name="check" size={13}/>}</span></button>}<FavoriteStar id={s.id} on={!!s.favorite} name={s.name} listKey={['admin', 'servers']} className="relative -ml-2 shrink-0"/><NextLink href={`/servers/${s.id}`} className="whitespace-nowrap font-medium text-accent hover:underline">{s.name}</NextLink>{s.locked && <I name="lock" size={13} className="text-warning"/>}</span>,
                s.ownerEmail && can(me?.permissions, 'users.view') ? <NextLink key="o" href={`/admin/users?q=${encodeURIComponent(s.ownerEmail)}`} className="text-accent hover:underline">{s.ownerEmail}</NextLink> : s.ownerEmail ?? '–', <span key="b" className="flex flex-wrap gap-1 [&>*]:whitespace-nowrap"><StateBadge server={s}/>{s.deleteAt && <StatusChip tone="danger">{t('trash.badge', { when: format.relativeTime(new Date(s.deleteAt), new Date()) })}</StatusChip>}</span>,
                s.address ? <span key="ip" className="flex items-center gap-1"><Mono>{s.address}</Mono><Copy text={s.address} label={`${s.name} IP`}/></span> : '–', <span key="z" className="flex flex-col"><span>{t('size', { vcpu: s.vcpu, memory: memoryGb(format, s.memoryMb), disk: s.diskGb })}</span>
                  <span className={`text-xs ${s.trafficGb && (s.trafficBytes ?? 0) >= s.trafficGb * 1024 ** 3 ? 'text-danger' : 'text-muted'}`}>{bytes(s.trafficBytes ?? 0)}{s.trafficGb ? ` / ${s.trafficGb} GB` : ''}</span>
                  {Number(s.priceMonthly) > 0 && <span className="text-xs font-medium tabular-nums">{t('list.perMonth', { price: format.number(Number(s.priceMonthly), { style: 'currency', currency: s.currency }) })}</span>}</span>, <ServerType key="ty" server={s}/>, s.poolName,
                s.tags?.length ? <span key="t" className="flex flex-wrap gap-1">{s.tags.map((x) => <span key={x} className="rounded-full bg-default px-2 py-0.5 text-xs">{x}</span>)}</span> : '–']}/>
            <ServerTotals servers={shown}/>
          </Tabs.Panel>

          <Tabs.Panel id="operations" className="pt-4">
            <h2 className="sr-only">{t('admin.operations')}</h2>
            <div className="mb-3 flex flex-col gap-2 md:flex-row md:items-center">
              <SearchField aria-label={t('admin.opFind')} value={opFind} onChange={setOpFind} className="w-full md:w-72">
                <SearchField.Group><SearchField.SearchIcon/><SearchField.Input placeholder={t('admin.opFind')}/><SearchField.ClearButton/></SearchField.Group>
              </SearchField>
              <div role="group" aria-label={t('col.state')} className="flex flex-wrap gap-1.5">
                {(['all', 'failed', 'active'] as const).map((k) => <button key={k} type="button" aria-pressed={opShow === k} onClick={() => setOpShow(k)}
                  className={`min-h-10 rounded-lg border px-3 text-sm transition-colors ${opShow === k ? 'border-accent bg-accent-soft text-accent-soft-foreground' : 'border-border hover:border-accent'}`}>
                  {t(`admin.opShow.${k}`)} <span className="tabular-nums text-muted">{k === 'all' ? ops.length : ops.filter((o) => opGroup(o) === k).length}</span></button>)}
              </div>
            </div>
            <DataTable label={t('admin.operations')} rows={shownOps} rowKey={(o) => o.id} minWidth={760} empty={ops.length ? t('admin.opNone') : '…'}
              sortBy={{ when: (o) => Date.parse(o.createdAt), op: (o) => o.kind, name: (o) => o.serverName, state: (o) => o.status }}
              columns={[{ id: 'when', label: t('col.when') }, { id: 'op', label: t('col.operation') }, { id: 'name', label: t('col.name') }, { id: 'state', label: t('col.state') }, { id: 'detail', label: t('col.detail') }, { id: 'act', label: <span className="sr-only">{t('admin.retry')}</span> }]}
              cells={(o) => [<span key="w" className="flex flex-col"><span>{format.dateTime(new Date(o.createdAt), { dateStyle: 'medium', timeStyle: 'medium' })}</span><span className="text-xs text-muted"><Ago at={o.createdAt}/></span></span>,
                t(`kind.${o.kind as 'create'}`),
                <span key="n" className="flex flex-col">{o.serverId ? <NextLink href={`/servers/${o.serverId}`} className="font-medium text-accent hover:underline">{o.serverName ?? '–'}</NextLink> : o.serverName ?? '–'}
                  {o.ownerEmail && <span className="text-xs text-muted">{o.ownerEmail}</span>}</span>,
                <StatusChip key="s" tone={opTone(o.status)}>{t(`opStatus.${o.status as 'pending'}`)}{o.attempts > 1 ? ` · ${t('attempt', { n: o.attempts })}` : ''}</StatusChip>,
                o.errorCode ? <span key="d" className="flex max-w-md flex-col"><span>{t('errorCode', { message: error({ code: o.errorCode }), code: o.errorCode })}</span>
                  {o.errorDetail && <span className="line-clamp-2 break-all font-mono text-xs text-muted" title={o.errorDetail}>{o.errorDetail}</span>}</span>
                  // What the platform left undone although the operation went through (the worker keeps the codes on the operation).
                  : o.warnings?.length ? <span key="d" className="flex max-w-md flex-col">{o.step ? <span>{t(`step.${o.step as 'queued'}`)}</span> : null}
                    {o.warnings.map((w) => <span key={w} className="text-xs text-warning">{codeText(w)}</span>)}</span>
                  : o.step ? t(`step.${o.step as 'queued'}`) : '',
                o.status === 'failed' ? <Button key="r" size="sm" variant="secondary" isPending={retry.isPending && retry.variables === o.id} onPress={() => retry.mutate(o.id)}><I name="rotate-cw" size={14}/>{t('admin.retry')}</Button> : null]}/>
          </Tabs.Panel>

          <Tabs.Panel id="reconciliation" className="flex flex-col gap-4 pt-4">
            <h2 className="sr-only">{t('admin.reconciliation')}</h2>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="max-w-2xl text-sm text-muted">{t('admin.reconcileExplain')}</p>
              <Button variant="secondary" isPending={reconcile.isPending} onPress={() => reconcile.mutate()}><I name="scan-search" size={16}/>{t('admin.reconcile')}</Button>
            </div>
            {findings.length === 0 ? <Notice tone="success">{t('admin.noFindings')}</Notice>
              : <DataTable label={t('admin.reconciliation')} rows={findings} rowKey={(f) => String(f.id)}
                  columns={[{ id: 'when', label: t('col.when') }, { id: 'kind', label: t('admin.finding') }, { id: 'name', label: t('col.name') }, { id: 'detail', label: t('col.detail') }]}
                  cells={(f) => [format.dateTime(new Date(f.lastSeen), { dateStyle: 'medium', timeStyle: 'short' }), <StatusChip key="k" tone="warning">{t(`finding.${f.kind as 'vm_missing'}`)}</StatusChip>,
                    f.serverId ? <NextLink key="n" href={`/servers/${f.serverId}`} className="font-medium text-accent hover:underline">{f.serverName ?? f.serverId}</NextLink> : f.serverName ?? f.detail.name ?? f.vmMoref ?? '–', `${f.connectionName}${f.detail.actual ? ` · ${f.detail.recorded} → ${f.detail.actual}` : ''}`]}/>}
          </Tabs.Panel>
          <Tabs.Panel id="updates" className="pt-4"><h2 className="sr-only">{t('admin.updates')}</h2><UpdatesOverview canManage={can(me?.permissions, 'servers.manage_all')}/></Tabs.Panel>
          {can(me?.permissions, 'servers.manage_all') && <Tabs.Panel id="import" className="pt-4"><h2 className="sr-only">{t('admin.import')}</h2><ImportVms/></Tabs.Panel>}
        </Tabs>
      </Card.Content>
    </Card>
  </>;
}

// The filtered rows as a spreadsheet (UTF-8 with BOM so Excel keeps Turkish letters; cells quoted, formulas defused).
function exportCsv(rows: Server[]) {
  downloadCsv('servers', ['name', 'owner', 'state', 'power', 'group', 'ip', 'vcpu', 'memory_mb', 'disk_gb', 'location', 'type', 'guarantee', 'image', 'price_monthly', 'currency', 'traffic_month_bytes', 'traffic_allowance_gb', 'tags', 'created_at'],
    rows.map((s) => [s.name, s.ownerEmail, s.state, s.powerState, stateGroup(s), s.address, s.vcpu, s.memoryMb, s.diskGb, s.location || s.poolName, s.typeKey ?? '', s.guarantee ?? (s.guaranteePending ? 'pending' : ''), s.imageName, s.priceMonthly, s.currency, s.trafficBytes ?? 0, s.trafficGb ?? '', (s.tags ?? []).join(' '), s.createdAt]));
}
