"use client";
// The activity log: every request people made (and, when logging everything, every page they opened), newest first,
// as sentences: who, what (the API reference's words for the route), on which address, how it went, from where.
import { Button, Card, SearchField, toast } from '@heroui/react';
import { useFormatter, useTranslations } from 'next-intl';
import { parseAsString, useQueryState } from 'nuqs';
import React, { useState } from 'react';
import { I } from '../../../../components/icon';
import { Mono, SelectInput, StatusChip, TextInput } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { useApiQuery } from '../../../../lib/query';

export type RequestRow = { id: string; at: string; userId: string | null; email: string | null; via: 'session' | 'token' | 'anonymous'; method: string; route: string | null; path: string;
  status: number | null; durationMs: number | null; ip: string | null; userAgent: string | null; requestId: string | null; details: Record<string, unknown>; summary: string | null };
type Page = { entries: RequestRow[]; nextBefore: string | null };

const methodTone = (m: string) => (m === 'DELETE' ? 'danger' : m === 'VIEW' || m === 'GET' ? 'default' : 'accent') as 'danger' | 'default' | 'accent';
// The browser and system in a few words, from the user agent.
export function browserOf(ua: string | null) {
  if (!ua) return null;
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|python|node|Go-http|axios|terraform/i.test(ua) ? ua.split(/[ /]/)[0] : null;
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : null;
  return [b, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
}

export default function ActivityLog() {
  const t = useTranslations('Logs');
  const format = useFormatter();
  const { error } = useErrorText();
  const [q, setQ] = useQueryState('aq', parseAsString.withDefault(''));
  const [method, setMethod] = useQueryState('method', parseAsString.withDefault(''));
  const [status, setStatus] = useQueryState('status', parseAsString.withDefault(''));
  const [from, setFrom] = useQueryState('from', parseAsString.withDefault(''));
  const [to, setTo] = useQueryState('to', parseAsString.withDefault(''));
  const [user, setUser] = useQueryState('user', parseAsString.withDefault(''));
  // Dates typed as days (local time); the API takes instants.
  const iso = (d: string, end = false) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T00:00:00`).getTime() + (end ? 864e5 : 0) : NaN);
  const filters = Object.fromEntries(Object.entries({ q, method, status, user, from: Number.isNaN(iso(from)) ? '' : new Date(iso(from)).toISOString(), to: Number.isNaN(iso(to, true)) ? '' : new Date(iso(to, true)).toISOString() }).filter(([, v]) => v));
  const params = new URLSearchParams(filters).toString();
  const firstQ = useApiQuery<Page>(['admin', 'request-log', params], `/admin/request-log?${params}`, { keep: true });
  const first = firstQ.data, stale = firstQ.isPlaceholderData;
  const [more, setMore] = useState<{ params: string; entries: RequestRow[]; next: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const extra = more?.params === params ? more : null;
  const rows = [...(first?.entries ?? []), ...(extra?.entries ?? [])];
  const cursor = stale ? null : extra ? extra.next : first?.nextBefore;
  const dayOf = (at: string) => format.dateTime(new Date(at), { year: 'numeric', month: '2-digit', day: '2-digit' });
  const pick = (v: string, set: (v: string) => void) => <button type="button" className="hover:text-accent hover:underline" title={t('filterBy', { v })} onClick={() => set(v)}>{v}</button>;
  const who = (r: RequestRow) => r.email ? <button type="button" className="font-medium hover:text-accent hover:underline" title={t('onlyUser')} onClick={() => { void setUser(r.userId); }}>{r.email}</button>
    : <span className="font-medium">{r.via === 'anonymous' ? t('anonymous') : r.userId ?? t('anonymous')}</span>;

  return <Card><Card.Content className="flex flex-col gap-4">
    <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-end">
      <SearchField aria-label={t('search')} value={q} onChange={(v) => setQ(v || null)} className="w-full md:w-72">
        <SearchField.Group><SearchField.SearchIcon/><SearchField.Input placeholder={t('searchPlaceholder')}/><SearchField.ClearButton/></SearchField.Group>
      </SearchField>
      <SelectInput className="w-full md:w-44" label={t('kind')} value={method} onChange={(v) => setMethod(v || null)}
        options={[{ id: '', label: t('all') }, ...(['WRITE', 'VIEW', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => ({ id: m, label: t(`methods.${m}`) }))]}/>
      <SelectInput className="w-full md:w-36" label={t('result')} value={status} onChange={(v) => setStatus(v || null)}
        options={[{ id: '', label: t('all') }, { id: 'ok', label: t('ok') }, { id: 'error', label: t('failed') }]}/>
      <TextInput className="w-full md:w-40" type="date" label={t('from')} value={from} onChange={(v) => setFrom(v || null)}/>
      <TextInput className="w-full md:w-40" type="date" label={t('to')} value={to} onChange={(v) => setTo(v || null)}/>
      <Button variant="secondary" onPress={() => { window.location.href = `/api/admin/request-log/export?${params}`; }}><I name="download" size={16}/>{t('export')}</Button>
    </div>
    {user && <div className="flex items-center gap-2 text-sm"><I name="user" size={14}/>{t('userFilter', { who: rows.find((r) => r.userId === user)?.email ?? user })}
      <Button size="sm" variant="tertiary" onPress={() => { void setUser(null); }}><I name="x" size={14}/>{t('clear')}</Button></div>}
    {!first ? <p role="status" className="text-sm text-muted">…</p> : !rows.length ? <p className="py-8 text-center text-sm text-muted">{t('empty')}</p>
    : <ol className="flex flex-col">
      {rows.map((r, i) => <React.Fragment key={r.id}>
        {(i === 0 || dayOf(rows[i - 1]!.at) !== dayOf(r.at)) && <li className="mt-3 border-b border-separator pb-1.5 text-xs font-semibold uppercase tracking-wide text-muted first:mt-0">
          {format.dateTime(new Date(r.at), { dateStyle: 'full' })}</li>}
        <li className="flex flex-col gap-1 border-b border-separator py-2.5 last:border-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <time className="w-20 shrink-0 tabular-nums text-xs text-muted" dateTime={r.at}>{format.dateTime(new Date(r.at), { timeStyle: 'medium' })}</time>
            {who(r)}
            <span>{r.method === 'VIEW' ? t('opened', { title: String(r.details?.title ?? r.path) }) : r.summary ?? t('did', { method: r.method })}</span>
            {r.status !== null && r.method !== 'VIEW' && <StatusChip tone={r.status >= 400 ? 'danger' : 'success'}>{r.status >= 400 ? `${r.status}${r.details?.error ? ` · ${String(r.details.error)}` : ''}` : t('okShort')}</StatusChip>}
            {r.via === 'token' && <StatusChip tone="default">{t('viaToken')}</StatusChip>}
            {r.details?.impersonated === true && <StatusChip tone="warning">{t('impersonated')}</StatusChip>}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-0 text-xs text-muted md:pl-22">
            <StatusChip tone={methodTone(r.method)}>{r.method}</StatusChip>
            <Mono>{r.path}</Mono>
            {r.durationMs !== null && r.method !== 'VIEW' && <span>{t('ms', { n: r.durationMs })}</span>}
            {r.ip && <span className="flex items-center gap-1"><I name="globe" size={12}/>{pick(r.ip, (v) => void setQ(v))}</span>}
            {browserOf(r.userAgent) && <span className="flex items-center gap-1" title={r.userAgent ?? ''}><I name="monitor" size={12}/>{browserOf(r.userAgent)}</span>}
            {Object.keys(r.details ?? {}).length > 0 && <details className="w-full">
              <summary className="cursor-pointer text-accent">{t('details')}</summary>
              <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md bg-default p-2 font-mono">{JSON.stringify(r.details, null, 2)}</pre>
              {r.requestId && <p className="mt-1">{t('requestId')}: <Mono>{r.requestId}</Mono></p>}
            </details>}
          </div>
        </li></React.Fragment>)}
    </ol>}
    {rows.length > 0 && <p className="text-xs text-muted">{t('shown', { n: rows.length })}</p>}
    {cursor && <div><Button variant="secondary" size="sm" isPending={busy} onPress={async () => {
      setBusy(true);
      try { const r = await apiFetch<Page>(`/admin/request-log?${params}${params ? '&' : ''}before=${cursor}`); setMore({ params, entries: [...(extra?.entries ?? []), ...r.entries], next: r.nextBefore }); }
      catch (e) { toast.danger(error(e)); } finally { setBusy(false); }
    }}><I name="chevrons-down" size={15}/>{t('more')}</Button></div>}
  </Card.Content></Card>;
}
