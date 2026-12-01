"use client";
// Changing a server after the order: a bigger or smaller size (the disk only grows), and a fresh install from another
// image. Both are operations (task list, history, notification); the price shown is the API's own quote.
import { Button, toast } from '@heroui/react';
import { useUnits } from '../../lib/units';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { memoryGb } from '../../lib/sizes';
import { useState } from 'react';
import { I } from '../../components/icon';
import { CheckboxInput, ConfirmButton, NumberInput, Notice, Section, SelectInput, TextInput } from '../../components/ui';
import { apiFetch, type ApiError, useErrorText } from '../../lib/api';
import { useApiQuery } from '../../lib/query';
import { createOnce, sameKey } from '../../lib/once';
import type { Server } from './servers-ui';
import { useTypeText } from './server-types-ui';

type Custom = { typeKey?: string; cpuMin: number; cpuMax: number; cpuStep: number; memoryMinMb: number; memoryMaxMb: number; memoryStepMb: number; diskMinGb: number; diskMaxGb: number; diskStepGb: number };
type Catalog = { packages: { id: string; name: string; vcpu: number; memoryMb: number; diskGb: number; priceMonthly: string; currency: string; poolIds: string[]; imageIds: string[]; typeKey?: string }[];
  pools: { id: string; custom: Custom | null }[]; images: { id: string; name: string; family: string; minDiskGb: number; poolIds?: string[] }[] };
type Quote = { shape: { vcpu: number; memoryMb: number; diskGb: number }; priceMonthly: string; currency: string; chargeNow: string; periodEnd: string | null };

// The same resize or reinstall pressed again while the first is on its way sends nothing more (lib/once.ts).
const sending = createOnce();
async function send(path: string, body: object) {
  return sending.run(sameKey([path, body]), () => apiFetch<{ invoiceId?: string }>(path, { method: 'POST', body, headers: { 'idempotency-key': crypto.randomUUID() } }));
}

export function ServerResize({ server, busy }: { server: Server; busy: boolean }) {
  const { memory } = useUnits();
  const t = useTranslations('ServerChange');
  const tt = useTranslations('ServerTypes.resize');
  const typeText = useTypeText();
  const format = useFormatter();
  const { error } = useErrorText();
  const client = useQueryClient();
  const catalog = useApiQuery<Catalog>(['catalog'], '/catalog').data;
  // A resize never changes the type (the API refuses it): only plans and rules of the server's own type are offered.
  const sameType = (k?: string) => !server.typeKey || !k || k === server.typeKey;
  const rule = catalog?.pools.find((p) => p.id === server.poolId)?.custom ?? null;
  const custom = rule && sameType(rule.typeKey) ? rule : null;
  const packages = (catalog?.packages ?? []).filter((p) => p.poolIds.includes(server.poolId) && p.id !== server.packageId && sameType(p.typeKey));
  const [type, setType] = useState<'package' | 'custom'>(packages.length || !custom ? 'package' : 'custom');
  const [packageId, setPackageId] = useState('');
  const [shape, setShape] = useState({ vcpu: server.vcpu, memoryMb: server.memoryMb, diskGb: server.diskGb });
  const [sending, setSending] = useState(false);
  const body = type === 'package' ? { type, packageId } : { type, ...shape };
  const unchanged = type === 'custom' && shape.vcpu === server.vcpu && shape.memoryMb === server.memoryMb && shape.diskGb === server.diskGb;
  const ready = type === 'package' ? !!packageId : !unchanged;
  const quote = useQuery<Quote, ApiError>({ queryKey: ['resize-quote', server.id, body], enabled: ready, retry: false,
    queryFn: () => apiFetch<Quote>(`/servers/${server.id}/resize/quote`, { method: 'POST', body }) });
  const money = (v: string) => format.number(Number(v), { style: 'currency', currency: quote.data?.currency ?? server.currency });
  if (!catalog || (!packages.length && !custom)) return null;
  const q = quote.data;
  const shrinks = q && (q.shape.vcpu < server.vcpu || q.shape.memoryMb < server.memoryMb);

  async function apply() {
    setSending(true);
    try {
      const out = await send(`/servers/${server.id}/resize`, body);
      toast.success(out.invoiceId ? t('startedInvoice') : t('started'));
      client.invalidateQueries({ queryKey: ['servers'] }); client.invalidateQueries({ queryKey: ['tasks'] }); client.invalidateQueries({ queryKey: ['billing'] });
    } catch (e) { toast.danger(error(e)); } finally { setSending(false); }
  }

  return <Section title={t('resize.title')} description={t('resize.help')}>
    <div className="flex flex-col gap-4">
      {server.typeKey && <p className="text-xs text-muted">{tt('sameType', { type: typeText.name({ nameTr: server.typeNameTr ?? server.typeKey, nameEn: server.typeNameEn ?? server.typeKey }) })}</p>}
      {packages.length > 0 && custom && <SelectInput className="max-w-xs" label={t('resize.kind')} value={type} onChange={(v) => setType(v as 'package' | 'custom')}
        options={[{ id: 'package', label: t('resize.package') }, { id: 'custom', label: t('resize.custom') }]}/>}
      {type === 'package' ? <SelectInput className="max-w-md" label={t('resize.package')} value={packageId} onChange={setPackageId}
        options={packages.map((p) => ({ id: p.id, label: p.name, description: `${p.vcpu} vCPU · ${memoryGb(format, p.memoryMb)} GB · ${p.diskGb} GB · ${format.number(Number(p.priceMonthly), { style: 'currency', currency: p.currency })}`,
          isDisabled: p.diskGb < server.diskGb }))}/>
        : custom && <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <NumberInput label="vCPU" value={shape.vcpu} onChange={(v) => setShape({ ...shape, vcpu: v ?? server.vcpu })} minValue={custom.cpuMin} maxValue={custom.cpuMax} step={custom.cpuStep}/>
          <NumberInput label="RAM (MB)" value={shape.memoryMb} onChange={(v) => setShape({ ...shape, memoryMb: v ?? server.memoryMb })} minValue={custom.memoryMinMb} maxValue={custom.memoryMaxMb} step={custom.memoryStepMb}/>
          <NumberInput label={t('resize.disk')} value={shape.diskGb} onChange={(v) => setShape({ ...shape, diskGb: v ?? server.diskGb })} minValue={Math.max(custom.diskMinGb, server.diskGb)} maxValue={custom.diskMaxGb} step={custom.diskStepGb}
            help={t('resize.diskGrowOnly', { gb: server.diskGb })}/>
        </div>}
      {ready && quote.error && <Notice tone="warning">{error(quote.error)}</Notice>}
      {q && <dl className="grid gap-3 rounded-xl border border-border p-3 text-sm sm:grid-cols-3">
        <div><dt className="text-muted">{t('resize.now')}</dt><dd className="mt-0.5">{server.vcpu} vCPU · {memory(server.memoryMb)} · {server.diskGb} GB · {money(server.priceMonthly)}</dd></div>
        <div><dt className="text-muted">{t('resize.after')}</dt><dd className="mt-0.5 font-medium">{q.shape.vcpu} vCPU · {memory(q.shape.memoryMb)} · {q.shape.diskGb} GB · {money(q.priceMonthly)}</dd>
          {Number(q.priceMonthly) !== Number(server.priceMonthly) && <dd className={`text-xs font-medium ${Number(q.priceMonthly) > Number(server.priceMonthly) ? 'text-warning' : 'text-success'}`}>
            {t('resize.diff', { sign: Number(q.priceMonthly) > Number(server.priceMonthly) ? '+' : '−', amount: money(String(Math.abs(Number(q.priceMonthly) - Number(server.priceMonthly)))) })}</dd>}</div>
        <div><dt className="text-muted">{t('resize.chargeNow')}</dt><dd className="mt-0.5 font-medium">{Number(q.chargeNow) > 0 ? money(q.chargeNow) : t('resize.nothingNow')}</dd>
          {Number(q.chargeNow) > 0 && q.periodEnd && <dd className="text-xs text-muted">{t('resize.until', { date: format.dateTime(new Date(q.periodEnd), { dateStyle: 'medium' }) })}</dd>}</div>
      </dl>}
      {q && <p className="text-xs text-muted">{server.powerState === 'poweredOn' ? t('resize.restart') : t('resize.offline')}{shrinks ? ` ${t('resize.shrinkNote')}` : ''}</p>}
      {unchanged && <p className="text-xs text-muted">{t('resize.unchanged')}</p>}
      <div><ConfirmButton icon={<I name="gauge" size={16}/>} label={t('resize.apply')} isDisabled={!q || !ready || busy || sending || server.state !== 'ready'}
        title={t('resize.confirmTitle', { name: server.name })}
        body={q ? `${q.shape.vcpu} vCPU · ${memory(q.shape.memoryMb)} · ${q.shape.diskGb} GB · ${money(q.priceMonthly)}${t('resize.perMonth')}. ${Number(q.chargeNow) > 0 ? t('resize.confirmCharge', { amount: money(q.chargeNow) }) : t('resize.nothingNow')}. ${server.powerState === 'poweredOn' ? t('resize.restart') : t('resize.offline')}` : ''}
        confirmLabel={t('resize.apply')} cancelLabel={t('resize.cancel')} onConfirm={apply}/></div>
    </div>
  </Section>;
}

export function ServerReinstall({ server, busy, own }: { server: Server; busy: boolean; own: boolean }) {
  const t = useTranslations('ServerChange');
  const { memory } = useUnits();
  const { error, field } = useErrorText();
  const client = useQueryClient();
  const catalog = useApiQuery<Catalog>(['catalog'], '/catalog').data;
  const keys = useApiQuery<{ keys: { id: string; name: string }[] }>(['ssh-keys'], '/ssh-keys').data?.keys ?? [];
  const pkg = catalog?.packages.find((p) => p.id === server.packageId);
  const images = (catalog?.images ?? []).filter((i) => i.minDiskGb <= server.diskGb && (!pkg?.imageIds.length || pkg.imageIds.includes(i.id))
    // Only images that exist where this server runs (the current one stays listed).
    && (!i.poolIds || i.poolIds.includes(server.poolId) || i.id === server.imageId));
  const [imageId, setImageId] = useState(server.imageId);
  const [newKeys, setNewKeys] = useState(false);
  const [keyId, setKeyId] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  if (!catalog) return null;

  async function run() {
    setSending(true); setFields({});
    try {
      await send(`/servers/${server.id}/reinstall`, { imageId, confirm: confirm.trim(), ...(newKeys && keyId && { sshKeyIds: [keyId] }) });
      toast.success(t('reinstall.started'));
      setConfirm('');
      client.invalidateQueries({ queryKey: ['servers'] }); client.invalidateQueries({ queryKey: ['tasks'] });
    } catch (e) { setFields((e as ApiError).fields ?? {}); toast.danger(error(e)); } finally { setSending(false); }
  }

  return <Section title={t('reinstall.title')} description={t('reinstall.help')} className="border border-danger/30">
    <div className="flex flex-col gap-4">
      <SelectInput className="max-w-md" label={t('reinstall.image')} value={imageId} onChange={setImageId} error={field(fields.imageId)}
        options={images.map((i) => ({ id: i.id, label: i.name, description: i.id === server.imageId ? t('reinstall.current') : (i as { own?: boolean }).own ? t('reinstall.own') : undefined }))}/>
      {own && <CheckboxInput label={t('reinstall.newKey')} isSelected={newKeys} onChange={setNewKeys} help={t('reinstall.keysHelp')}/>}
      {newKeys && <SelectInput className="max-w-md" label={t('reinstall.key')} value={keyId} onChange={setKeyId} error={field(fields.sshKeyIds)}
        options={keys.map((k) => ({ id: k.id, label: k.name }))}/>}
      {/* Before the name is typed: what the server is now and becomes, what stays and what goes. */}
      <dl aria-label={t('reinstall.summary')} className="grid gap-3 rounded-xl border border-border p-3 text-sm sm:grid-cols-3">
        <div><dt className="flex items-center gap-1.5 text-muted"><I name="disc-3" size={14} className="shrink-0"/>{t('reinstall.image')}</dt>
          <dd className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 [overflow-wrap:anywhere]"><span>{server.imageName}</span>
            <I name="arrow-right" size={14} className="shrink-0 text-muted"/><span className="sr-only">{t('reinstall.becomes')}</span>
            <span className="font-medium">{images.find((i) => i.id === imageId)?.name ?? '–'}</span></dd>
          {imageId === server.imageId && <dd className="text-xs text-muted">{t('reinstall.sameImage')}</dd>}</div>
        <div><dt className="flex items-center gap-1.5 text-muted"><I name="circle-check" size={14} className="shrink-0 text-success"/>{t('reinstall.kept')}</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere]">{t('reinstall.keptList', { address: server.address ?? '–', vcpu: server.vcpu, memory: memory(server.memoryMb), disk: server.diskGb })}</dd></div>
        <div><dt className="flex items-center gap-1.5 text-muted"><I name="eraser" size={14} className="shrink-0 text-danger"/>{t('reinstall.erased')}</dt>
          <dd className="mt-0.5 font-medium text-danger">{t('reinstall.erasedList')}</dd></div>
      </dl>
      <Notice tone="danger">{t('reinstall.warning')}</Notice>
      <div className="flex flex-wrap items-end gap-3">
        <TextInput transient className="min-w-0 flex-1 sm:min-w-64" label={t('reinstall.confirm', { name: server.name })} value={confirm} onChange={setConfirm} autoComplete="off" error={field(fields.confirm)}/>
        <Button variant="danger" isDisabled={confirm.trim() !== server.name || !imageId || busy || sending || server.locked || (newKeys && !keyId)} isPending={sending} onPress={run}>
          <I name="refresh-cw" size={16}/>{t('reinstall.button')}</Button>
      </div>
      {server.locked && <p className="text-xs text-muted">{t('reinstall.locked')}</p>}
    </div>
  </Section>;
}
