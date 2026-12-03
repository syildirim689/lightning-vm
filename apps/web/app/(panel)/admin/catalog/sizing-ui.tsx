"use client";
// Sizing helpers for the catalog: how many servers of a package each pool can still take (live, while the package is
// being edited), the size at which a pool's free CPU, RAM and disk run out together, and the package wizard that cuts a
// ladder of packages from a pool's free capacity and prices them from per-unit prices.
import { Button, Modal, toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { I } from '../../../../components/icon';
import { FieldGroup, Notice, NumberInput, SelectInput, SwitchInput, TextInput } from '../../../../components/ui';
import { apiFetch, useErrorText } from '../../../../lib/api';
import { packageName } from '../../../../lib/proposals';
import { balance, costIn, mix, sellable, shapeAt, unitPrice, type Shape, type Units } from '../../../../lib/sizing';
import { useServerTypes } from '../../server-types-ui';

type Layer = Record<string, number>;
export type SizingPool = { id: string; name: string; cpuOvercommit: number; memoryOvercommit: number; canCreate?: boolean; guarantee?: unknown;
  capacity: { available: Layer }; customRule: Record<string, unknown> | null };

const tone = (n: number) => (n === 0 ? 'bg-danger/15 text-danger' : n < 5 ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success');
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

// The per-unit prices of a pool's custom rule, when it sells by the unit.
export function ruleUnits(p?: SizingPool | null): (Units & { currency: string }) | null {
  const r = p?.customRule;
  if (!r) return null;
  const u = { vcpu: n(r.price_vcpu ?? r.priceVcpu), memoryGb: n(r.price_memory_gb ?? r.priceMemoryGb), diskGb: n(r.price_disk_gb ?? r.priceDiskGb) };
  return u.vcpu + u.memoryGb + u.diskGb > 0 ? { ...u, currency: String(r.currency ?? 'EUR') } : null;
}

// Under the package form: per chosen pool, how many of this size still fit, which resource ends first, and the size at
// which that pool's free resources would run out together (one click applies it).
export function FitPanel({ pools, shape, dedicated, onBalance }: { pools: SizingPool[]; shape: Shape; dedicated: boolean; onBalance: (s: Shape) => void }) {
  const t = useTranslations('Sizing');
  const format = useFormatter();
  if (!pools.length || !(shape.vcpu > 0 && shape.memoryMb > 0 && shape.diskGb > 0)) return <p className="text-sm text-muted">{t('fit.pickPool')}</p>;
  return <ul className="flex flex-col gap-2">{pools.map((p) => {
    const blocked = p.canCreate === false || (dedicated && p.guarantee === null);
    const r = blocked ? { count: 0, limit: 'cpu' as const } : sellable(p.capacity.available, costIn(p, shape, dedicated));
    const ratio = balance(p.capacity.available);
    const even = ratio && shapeAt(shape.vcpu, ratio);
    const same = even && even.memoryMb === shape.memoryMb && even.diskGb === shape.diskGb;
    return <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border px-3 py-2 text-sm">
      <span className={'min-w-10 rounded-full px-2 py-0.5 text-center font-semibold tabular-nums ' + tone(r.count)}>{r.count}</span>
      <span className="font-medium">{p.name}</span>
      <span className="text-muted">{blocked ? t('fit.blocked') : t('fit.limit', { limit: t(`limit.${r.limit}`) })}</span>
      {!blocked && even && !same && <Button size="sm" variant="ghost" className="ml-auto" onPress={() => onBalance(even)}>
        <I name="scale" size={14}/>{t('fit.balance', { memory: format.number(even.memoryMb / 1024, { maximumFractionDigits: 1 }), disk: even.diskGb, count: sellable(p.capacity.available, costIn(p, even, dedicated)).count })}
      </Button>}
      {!blocked && same && <span className="ml-auto text-xs text-success">{t('fit.balanced')}</span>}
    </li>;
  })}</ul>;
}

// The package wizard: pick a pool; sizes double from 1 vCPU, at the pool's balanced ratio (automatic) or at a ratio the
// admin sets (manual); prices come from per-unit prices (the pool's custom rule fills them in) or are typed per row.
export function PackageWizard({ pools, taken, currencies }: { pools: SizingPool[]; taken: string[]; currencies: string[] }) {
  const t = useTranslations('Sizing');
  const [open, setOpen] = useState(false);
  const usable = pools.filter((p) => p.canCreate !== false);
  return <>
    <Button variant="secondary" onPress={() => setOpen(true)} isDisabled={!usable.length}><I name="wand-sparkles" size={16}/>{t('wizard.open')}</Button>
    <Modal.Backdrop isOpen={open} onOpenChange={setOpen}>
      <Modal.Container size="lg" scroll="inside">
        <Modal.Dialog className="sm:max-w-4xl">
          <Modal.CloseTrigger/>
          <Modal.Header><Modal.Heading>{t('wizard.title')}</Modal.Heading></Modal.Header>
          <Modal.Body>{open && <Wizard pools={usable} taken={taken} currencies={currencies} onDone={() => setOpen(false)}/>}</Modal.Body>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  </>;
}

type Row = { on: boolean; vcpu: number; memoryMb: number; diskGb: number; price: string };

function Wizard({ pools, taken, currencies, onDone }: { pools: SizingPool[]; taken: string[]; currencies: string[]; onDone: () => void }) {
  const t = useTranslations('Sizing');
  const format = useFormatter();
  const client = useQueryClient();
  const { error } = useErrorText();
  const types = useServerTypes().data;
  const [poolId, setPoolId] = useState(pools[0]?.id ?? '');
  const pool = pools.find((p) => p.id === poolId) ?? null;
  const avail = pool?.capacity.available ?? {};
  const auto = balance(avail);
  const [mode, setMode] = useState<'auto' | 'manual'>('auto');
  const [memGb, setMemGb] = useState<number | undefined>(2);
  const [diskPer, setDiskPer] = useState<number | undefined>(25);
  const [maxVcpu, setMaxVcpu] = useState<number | undefined>(8);
  const [minDisk, setMinDisk] = useState<number | undefined>(10);
  const rule = ruleUnits(pool);
  const [unitsAuto, setUnitsAuto] = useState(true);
  const [units, setUnits] = useState({ vcpu: '', memoryGb: '', diskGb: '' });
  const [currency, setCurrency] = useState(rule?.currency ?? 'EUR');
  const [typeKey, setTypeKey] = useState(types?.settings.defaultKey ?? '');
  const [busy, setBusy] = useState(false);
  // The ratio the ladder is cut at: the pool's own (its free capacity runs out evenly) or the admin's.
  const ratio = mode === 'auto' && auto ? auto : { memoryMbPerVcpu: (memGb ?? 1) * 1024, diskGbPerVcpu: diskPer ?? 10 };
  const u: Units | null = unitsAuto && rule ? rule
    : units.vcpu || units.memoryGb || units.diskGb ? { vcpu: n(units.vcpu.replace(',', '.')), memoryGb: n(units.memoryGb.replace(',', '.')), diskGb: n(units.diskGb.replace(',', '.')) } : null;
  const ladderKey = `${poolId}|${mode}|${Math.round(ratio.memoryMbPerVcpu)}|${Math.round(ratio.diskGbPerVcpu)}|${maxVcpu}|${minDisk}`;
  const [edits, setEdits] = useState<{ key: string; rows: Row[] } | null>(null);
  const base = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (let v = 1; v <= Math.max(1, maxVcpu ?? 8); v *= 2) out.push({ on: true, ...shapeAt(v, ratio, minDisk ?? 10), price: '' });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ladderKey]);
  // Edits to the rows hold until the ladder itself changes (another pool, ratio or largest size).
  const rows = edits?.key === ladderKey ? edits.rows : base;
  const setRow = (i: number, patch: Partial<Row>) => setEdits({ key: ladderKey, rows: rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const chosen = rows.filter((r) => r.on);
  const mixed = mix(avail, chosen);
  const priceOf = (r: Row) => (r.price ? n(r.price.replace(',', '.')) : u ? unitPrice(r, u) : 0);
  const dedicated = types?.types.find((x) => x.key === typeKey)?.guarantee === 'dedicated';
  const money = (v: number) => format.number(v, { style: 'currency', currency: unitsAuto && rule ? rule.currency : currency });

  const create = async () => {
    setBusy(true);
    const names = [...taken];
    let made = 0;
    try {
      for (const r of chosen) {
        const name = packageName(r.vcpu, r.memoryMb, r.diskGb, names) ?? `${r.vcpu} vCPU`;
        names.push(name);
        const price = priceOf(r);
        await apiFetch('/admin/packages', { method: 'POST', body: JSON.stringify({ name, vcpu: r.vcpu, memoryMb: r.memoryMb, diskGb: r.diskGb, trafficGb: null,
          priceMonthly: price.toFixed(2), priceHourly: (price / 730).toFixed(4), currency: unitsAuto && rule ? rule.currency : currency,
          poolIds: [poolId], imageIds: [], sort: r.vcpu, active: true, ...(typeKey && { typeKey }) }) });
        made++;
      }
      toast.success(t('wizard.created', { count: made }));
      onDone();
    } catch (e) {
      toast.danger(`${t('wizard.createdSome', { count: made })} ${error(e)}`);
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: ['catalog'] });
    }
  };

  const missingPrice = chosen.some((r) => !(priceOf(r) > 0));
  return <div className="flex flex-col gap-4">
    <p className="text-sm text-muted">{t('wizard.intro')}</p>
    <FieldGroup title={t('wizard.where')} cols={2}>
      <SelectInput label={t('wizard.pool')} value={poolId} onChange={setPoolId} options={pools.map((p) => ({ id: p.id, label: p.name,
        description: t('wizard.free', { vcpu: n(p.capacity.available.vcpu), memory: format.number(n(p.capacity.available.memoryMb) / 1024, { maximumFractionDigits: 0 }), disk: n(p.capacity.available.storageGb) }) }))}/>
      {types && types.types.length > 1 && <SelectInput label={t('wizard.type')} value={typeKey} onChange={setTypeKey}
        options={types.types.filter((x) => x.active).map((x) => ({ id: x.key, label: x.key }))}/>}
    </FieldGroup>
    {!auto && <Notice tone="warning">{t('wizard.full')}</Notice>}
    {dedicated && <Notice tone="accent">{t('wizard.dedicated')}</Notice>}

    <FieldGroup title={t('wizard.shape')} description={t('wizard.shapeHelp')} cols={2}>
      <SelectInput label={t('wizard.mode')} value={mode} onChange={(v) => setMode(v as 'auto' | 'manual')} options={[
        { id: 'auto', label: t('wizard.auto'), description: auto ? t('wizard.autoHelp', { memory: format.number(auto.memoryMbPerVcpu / 1024, { maximumFractionDigits: 1 }), disk: Math.round(auto.diskGbPerVcpu) }) : undefined },
        { id: 'manual', label: t('wizard.manual'), description: t('wizard.manualHelp') }]}/>
      <NumberInput label={t('wizard.maxVcpu')} value={maxVcpu} onChange={setMaxVcpu} minValue={1} maxValue={128}/>
      {mode === 'manual' && <>
        <NumberInput label={t('wizard.memPerVcpu')} value={memGb} onChange={setMemGb} minValue={0.5} maxValue={64} step={0.5}/>
        <NumberInput label={t('wizard.diskPerVcpu')} value={diskPer} onChange={setDiskPer} minValue={1} maxValue={2000} step={5}/>
      </>}
      <NumberInput label={t('wizard.minDisk')} value={minDisk} onChange={setMinDisk} minValue={1} maxValue={1000} step={5} help={t('wizard.minDiskHelp')}/>
    </FieldGroup>

    <FieldGroup title={t('wizard.pricing')} description={t('wizard.pricingHelp')} cols={2}>
      <SwitchInput label={rule ? t('wizard.fromRule', { vcpu: money(rule.vcpu), memory: money(rule.memoryGb), disk: money(rule.diskGb) }) : t('wizard.noRule')}
        isSelected={unitsAuto && !!rule} isDisabled={!rule} onChange={setUnitsAuto}/>
      <span/>
      {!(unitsAuto && rule) && <>
        <TextInput format="money" label={t('wizard.unitVcpu')} value={units.vcpu} onChange={(v) => setUnits({ ...units, vcpu: v })} placeholder="0.00"/>
        <TextInput format="money" label={t('wizard.unitMemory')} value={units.memoryGb} onChange={(v) => setUnits({ ...units, memoryGb: v })} placeholder="0.00"/>
        <TextInput format="money" label={t('wizard.unitDisk')} value={units.diskGb} onChange={(v) => setUnits({ ...units, diskGb: v })} placeholder="0.00"/>
        <SelectInput label={t('wizard.currency')} value={currency} onChange={setCurrency} options={currencies.map((c) => ({ id: c, label: c }))}/>
      </>}
    </FieldGroup>

    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-sm">
        <thead className="bg-default/40 text-left text-xs text-muted"><tr>
          <th className="px-3 py-2"><span className="sr-only">{t('wizard.include')}</span></th><th className="px-3 py-2">vCPU</th><th className="px-3 py-2">RAM (GB)</th>
          <th className="px-3 py-2">{t('wizard.disk')}</th><th className="px-3 py-2">{t('wizard.price')}</th>
          <th className="px-3 py-2" title={t('wizard.aloneHelp')}>{t('wizard.alone')}</th><th className="px-3 py-2" title={t('wizard.sharedHelp')}>{t('wizard.shared')}</th>
        </tr></thead>
        <tbody>{rows.map((r, i) => {
          const alone = sellable(avail, costIn(pool ?? { cpuOvercommit: 1, memoryOvercommit: 1 }, r, dedicated));
          const shared = r.on ? mixed.find((m) => m.shape === r)?.shared : undefined;
          return <tr key={i} className={'border-t border-border ' + (r.on ? '' : 'opacity-50')}>
            <td className="px-3 py-1.5"><input type="checkbox" aria-label={t('wizard.includeRow', { vcpu: r.vcpu })} checked={r.on} onChange={(e) => setRow(i, { on: e.target.checked })}/></td>
            <td className="px-3 py-1.5 tabular-nums">{r.vcpu}</td>
            <td className="px-3 py-1.5"><input className="w-20 rounded-md border border-border bg-transparent px-2 py-1 tabular-nums" type="number" min={0.5} step={0.5} aria-label={`RAM ${r.vcpu} vCPU`}
              value={r.memoryMb / 1024} onChange={(e) => setRow(i, { memoryMb: Math.max(512, Math.round(Number(e.target.value) * 2) * 512) })}/></td>
            <td className="px-3 py-1.5"><input className="w-20 rounded-md border border-border bg-transparent px-2 py-1 tabular-nums" type="number" min={1} step={5} aria-label={`${t('wizard.disk')} ${r.vcpu} vCPU`}
              value={r.diskGb} onChange={(e) => setRow(i, { diskGb: Math.max(1, Math.round(Number(e.target.value))) })}/></td>
            <td className="px-3 py-1.5"><input className="w-24 rounded-md border border-border bg-transparent px-2 py-1 tabular-nums" inputMode="decimal" aria-label={`${t('wizard.price')} ${r.vcpu} vCPU`}
              placeholder={u ? unitPrice(r, u).toFixed(2) : '0.00'} value={r.price} onChange={(e) => setRow(i, { price: e.target.value })}/></td>
            <td className="px-3 py-1.5"><span className={'rounded-full px-2 py-0.5 font-semibold tabular-nums ' + tone(alone.count)}>{alone.count}</span></td>
            <td className="px-3 py-1.5 tabular-nums">{shared ? shared.count : '–'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <p className="text-xs text-muted">{t('wizard.tableHelp')}</p>
    {missingPrice && <Notice tone="warning">{t('wizard.needPrice')}</Notice>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" onPress={onDone}>{t('wizard.cancel')}</Button>
      <Button onPress={create} isDisabled={!chosen.length || missingPrice || !poolId} isPending={busy}><I name="plus" size={16}/>{t('wizard.create', { count: chosen.length })}</Button>
    </div>
  </div>;
}
