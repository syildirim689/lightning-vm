"use client";
// Images for a standalone ESXi, which has no templates of its own: the panel downloads a cloud image into the host.
import { Button, ProgressBar } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { I } from '../../../../components/icon';
import { ConfirmButton, SelectInput, StatusChip } from '../../../../components/ui';
import { apiFetch } from '../../../../lib/api';
import { useApiAction, useApiQuery } from '../../../../lib/query';
import { useUnits } from '../../../../lib/units';

type Import = { id: string; name: string; poolName: string; sizeBytes: number | null; copiedBytes: number; state: 'copying' | 'failed'; error: string | null };
type Data = { presets: { key: string; name: string }[]; pools: { id: string; name: string }[]; imports: Import[] };
const key = ['catalog', 'image-imports'];

export function ImageImports() {
  const t = useTranslations('Catalog.imageImports');
  const te = useTranslations('errors');
  const { bytes } = useUnits();
  const client = useQueryClient();
  const data = useApiQuery<Data>(key, '/admin/image-imports', { refetchInterval: (d) => (d?.imports.some((i) => i.state === 'copying') ? 2000 : false) }).data;
  const [preset, setPreset] = useState('');
  const [poolId, setPoolId] = useState('');
  const start = useApiAction((body: { preset: string; poolId: string }) => apiFetch('/admin/image-imports', { method: 'POST', body }), { invalidate: [key], success: t('started') });
  const remove = useApiAction((id: string) => apiFetch(`/admin/image-imports/${id}`, { method: 'DELETE' }), { invalidate: [key] });
  // A finished download leaves this list and joins the images.
  const running = data?.imports.length ?? 0;
  useEffect(() => { void client.invalidateQueries({ queryKey: ['catalog', 'images'] }); }, [running, client]);
  if (!data || (!data.pools.length && !data.imports.length)) return null;
  const chosen = { preset: preset || data.presets[0]?.key || '', poolId: poolId || data.pools[0]?.id || '' };
  const message = (e: string | null) => { const [code, ...rest] = (e ?? '').split(': '); return [te.has(code as 'IMAGE_INVALID') ? te(code as 'IMAGE_INVALID') : code, rest.join(': ')].filter(Boolean).join(' '); };
  return <section aria-label={t('title')} className="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4">
    <div><h3 className="text-sm font-semibold">{t('title')}</h3><p className="max-w-3xl text-sm text-muted">{t('explain')}</p></div>
    {data.pools.length > 0 && <div className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
      <SelectInput label={t('image')} value={chosen.preset} onChange={setPreset} options={data.presets.map((p) => ({ id: p.key, label: p.name }))}/>
      <SelectInput label={t('location')} value={chosen.poolId} onChange={setPoolId} options={data.pools.map((p) => ({ id: p.id, label: p.name }))}/>
      <Button isPending={start.isPending} onPress={() => start.mutate(chosen)}><I name="hard-drive-download" size={16}/>{t('download')}</Button>
    </div>}
    {data.imports.map((i) => <div key={i.id} className="flex flex-wrap items-center gap-3 border-t border-separator pt-3 text-sm">
      <span className="font-medium">{i.name}</span><span className="text-muted">{i.poolName}</span>
      <StatusChip tone={i.state === 'failed' ? 'danger' : 'accent'}>{t(`states.${i.state}`)}</StatusChip>
      {i.state === 'copying' && <span className="flex min-w-44 flex-1 flex-col gap-1">
        <ProgressBar aria-label={t('progress', { name: i.name })} value={i.sizeBytes ? (i.copiedBytes / i.sizeBytes) * 100 : 0} size="sm"><ProgressBar.Track><ProgressBar.Fill/></ProgressBar.Track></ProgressBar>
        <span className="text-xs tabular-nums text-muted">{bytes(i.copiedBytes)} / {bytes(i.sizeBytes)}</span></span>}
      {i.state === 'failed' && <span className="flex-1 text-danger">{message(i.error)}</span>}
      <ConfirmButton size="sm" variant="ghost" icon={<I name="trash-2" size={14}/>} label={t('remove')} title={`${t('remove')}: ${i.name}`} body={t('removeConfirm')}
        confirmLabel={t('remove')} cancelLabel={t('cancel')} onConfirm={() => remove.mutateAsync(i.id).then(() => undefined)}/>
    </div>)}
  </section>;
}
