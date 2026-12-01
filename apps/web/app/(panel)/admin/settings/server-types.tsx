"use client";
// Settings → Servers → Types: the kinds of server on sale (VPS, VDS, your own) and what each promises. A type has a
// name and description in both languages, an icon, an order and a guarantee: shared (a label only) or dedicated
// (counted 1:1, sold only where the platform can keep that). Packages and custom rules each belong to one type.
// Below the list: which type packages get when none is chosen, and whether the order page shows the types.
import { Button, Card, Modal, toast } from '@heroui/react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { I } from '../../../../components/icon';
import { ConfirmButton, DataTable, Empty, FormActions, FormSection, Loading, Mono, Notice, NumberInput, SelectInput, StatusChip, SwitchInput, TextInput } from '../../../../components/ui';
import { apiFetch } from '../../../../lib/api';
import { useApiForm } from '../../../../lib/form';
import { useApiAction } from '../../../../lib/query';
import { serverTypesKey, typeIconName, useServerTypes, useTypeText, type ServerTypeRow, type ServerTypesDoc } from '../../server-types-ui';

// canManage: may add, change and remove types (catalog or settings rights); readOnly: may not change the defaults.
export default function ServerTypes({ readOnly, canManage }: { readOnly: boolean; canManage: boolean }) {
  const t = useTranslations('ServerTypes');
  const tg = useTranslations('ServerTypes.guarantee');
  const typeText = useTypeText();
  const q = useServerTypes();
  const remove = useApiAction((key: string) => apiFetch(`/admin/server-types/${key}`, { method: 'DELETE' }), { invalidate: [serverTypesKey, ['catalog']], success: t('list.removed') });
  if (!q.data) return <Loading of={serverTypesKey}/>;
  const { types, icons, settings } = q.data;
  return <Card><Card.Content className="flex flex-col">
    <FormSection title={t('tab.title')} description={t('tab.intro')} icon={<I name="boxes" size={16}/>}>
      {canManage && <div className="flex justify-end"><TypeModal icons={icons} defaultKey={settings.defaultKey}/></div>}
      <Notice tone="default">{t('platformNote')}</Notice>
      <DataTable label={t('list.title')} rows={types} rowKey={(x) => x.key} empty={<Empty icon={<I name="boxes" size={28}/>} title={t('list.empty')}/>} minWidth={760}
        sortBy={{ name: (x) => typeText.name(x), guarantee: (x) => x.guarantee, packages: (x) => x.packages, servers: (x) => x.servers, order: (x) => x.sort }}
        columns={[{ id: 'name', label: t('list.name') }, { id: 'guarantee', label: t('list.guarantee') }, { id: 'packages', label: t('list.packages') }, { id: 'servers', label: t('list.servers') },
          { id: 'active', label: t('list.active') }, { id: 'order', label: t('list.order') }, { id: 'act', label: <span className="sr-only">{t('list.actions')}</span> }]}
        cells={(x) => [
          <span key="n" className="flex items-center gap-2.5"><I name={typeIconName(x.icon)} size={18} className="shrink-0 text-accent"/>
            <span className="flex flex-col"><span className="font-medium">{typeText.name(x)}</span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted"><Mono>{x.key}</Mono>
                {x.builtin && <StatusChip tone="default">{t('list.builtin')}</StatusChip>}
                {x.inUse && !x.packages && !x.servers && <span>{t('list.inUseOther')}</span>}
                {x.key === settings.defaultKey && <StatusChip tone="accent">{t('default.chip')}</StatusChip>}</span></span></span>,
          <StatusChip key="g" tone={x.guarantee === 'dedicated' ? 'accent' : 'default'}>{tg(x.guarantee)}</StatusChip>,
          <span key="p" className="tabular-nums">{x.packages}</span>,
          <span key="s" className="tabular-nums">{x.servers}</span>,
          <StatusChip key="a" tone={x.active ? 'success' : 'default'}>{x.active ? t('list.on') : t('list.off')}</StatusChip>,
          <span key="o" className="tabular-nums">{x.sort}</span>,
          canManage ? <span key="x" className="flex justify-end gap-1">
            <TypeModal type={x} icons={icons} defaultKey={settings.defaultKey}/>
            <ConfirmButton size="sm" variant="ghost" icon={<I name="trash-2" size={15}/>} isDisabled={x.builtin || x.inUse || x.key === settings.defaultKey}
              label={<><span aria-hidden>{t('list.remove')}</span><span className="sr-only">{t('list.removeOf', { name: typeText.name(x) })}</span></>}
              title={t('list.removeOf', { name: typeText.name(x) })} body={t('list.removeConfirm', { name: typeText.name(x) })} confirmLabel={t('list.remove')} cancelLabel={t('list.cancel')}
              onConfirm={() => remove.mutateAsync(x.key).then(() => undefined)}/></span> : null]}/>
    </FormSection>
    <FormSection title={t('default.title')} description={t('default.help')} icon={<I name="star" size={16}/>}>
      <Defaults settings={settings} types={types} readOnly={readOnly}/>
    </FormSection>
  </Card.Content></Card>;
}

// Which type a package starts with, and whether customers see the types on the order page.
function Defaults({ settings, types, readOnly }: { settings: ServerTypesDoc['settings']; types: ServerTypeRow[]; readOnly: boolean }) {
  const t = useTranslations('ServerTypes.default');
  const ts = useTranslations('Settings');
  const typeText = useTypeText();
  const client = useQueryClient();
  const f = useApiForm(settings);
  async function save() {
    const out = await f.submit('PUT', '/admin/settings/server-types');
    if (!out) return;
    toast.success(t('saved'));
    void client.invalidateQueries({ queryKey: serverTypesKey }); void client.invalidateQueries({ queryKey: ['catalog'] });
  }
  return <form className="flex flex-col gap-4" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <SelectInput className="max-w-md" label={t('type')} help={`${t('typeHelp')} ${t('typeNoDedicated')}`} value={f.values.defaultKey} onChange={f.set('defaultKey')} isDisabled={readOnly} error={f.fieldError('defaultKey')}
      options={types.filter((x) => x.guarantee === 'shared' && (x.active || x.key === f.values.defaultKey)).map((x) => ({ id: x.key, label: typeText.name(x) }))}/>
    <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
      <div><p className="text-sm font-medium">{t('showOnOrder')}</p><p className="text-xs text-muted">{t('showOnOrderHelp')}</p></div>
      <SwitchInput label={<span className="sr-only">{t('showOnOrder')}</span>} isSelected={f.values.showOnOrder} onChange={f.set('showOnOrder')} isDisabled={readOnly}/>
    </div>
    {f.failure && <div role="alert"><Notice tone="danger">{f.failure.text}</Notice></div>}
    {!readOnly && <FormActions><Button type="submit" isPending={f.busy}><I name="check" size={16}/>{ts('save')}</Button></FormActions>}
  </form>;
}

// "New type", or the small Edit button of a row: the form in a dialog that closes itself after a successful save.
function TypeModal({ type, icons, defaultKey }: { type?: ServerTypeRow; icons: string[]; defaultKey: string }) {
  const t = useTranslations('ServerTypes');
  const typeText = useTypeText();
  const [open, setOpen] = useState(false);
  const name = type ? typeText.name(type) : '';
  return <>
    {type ? <Button size="sm" variant="ghost" aria-label={t('list.editOf', { name })} onPress={() => setOpen(true)}><I name="pencil" size={14}/>{t('list.edit')}</Button>
      : <Button onPress={() => setOpen(true)}><I name="plus" size={16}/>{t('list.add')}</Button>}
    <Modal.Backdrop isOpen={open} onOpenChange={setOpen}>
      <Modal.Container size="lg" scroll="inside">
        <Modal.Dialog className="sm:max-w-2xl">
          <Modal.CloseTrigger/>
          <Modal.Header><Modal.Heading>{type ? t('form.editTitle', { name }) : t('form.newTitle')}</Modal.Heading></Modal.Header>
          <Modal.Body><TypeForm type={type} icons={icons} isDefault={!!type && type.key === defaultKey} onDone={() => setOpen(false)}/></Modal.Body>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  </>;
}

function TypeForm({ type, icons, isDefault, onDone }: { type?: ServerTypeRow; icons: string[]; isDefault: boolean; onDone: () => void }) {
  const t = useTranslations('ServerTypes.form');
  const tg = useTranslations('ServerTypes.guarantee');
  const client = useQueryClient();
  const labelId = useId();
  const f = useApiForm({ key: type?.key ?? '', nameTr: type?.nameTr ?? '', nameEn: type?.nameEn ?? '', descriptionTr: type?.descriptionTr ?? '', descriptionEn: type?.descriptionEn ?? '',
    guarantee: type?.guarantee ?? 'shared', icon: type?.icon ?? 'server', sort: type?.sort ?? 100, active: type?.active ?? true });
  // The promise cannot change while anything refers to the type (packages, rules, servers, removed ones too), nor on a built-in type.
  const inUse = !!type && (type.inUse || type.builtin);
  async function save() {
    const { key, ...rest } = f.values;
    const out = await f.submit(type ? 'PUT' : 'POST', type ? `/admin/server-types/${type.key}` : '/admin/server-types', type ? rest : { key, ...rest });
    if (!out) return;
    await client.invalidateQueries({ queryKey: serverTypesKey }); void client.invalidateQueries({ queryKey: ['catalog'] });
    toast.success(t('saved')); onDone();
  }
  const iconName = (n: string) => (t.has(`iconNames.${n}` as 'iconNames.server') ? t(`iconNames.${n}` as 'iconNames.server') : n);
  return <form className="flex flex-col gap-4" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
    {!type && <TextInput label={t('key')} help={t('keyHelp')} value={f.values.key} onChange={(v) => f.set('key')(v.toLowerCase())} error={f.fieldError('key')} maxLength={24} isRequired
      autoComplete="off" spellCheck={false} placeholder="game-server"/>}
    {type && <p className="text-sm text-muted">{t('keyFixed', { key: type.key })}</p>}
    <div className="grid gap-4 sm:grid-cols-2">
      <TextInput label={t('nameTr')} value={f.values.nameTr} onChange={f.set('nameTr')} error={f.fieldError('nameTr')} maxLength={40} isRequired/>
      <TextInput label={t('nameEn')} value={f.values.nameEn} onChange={f.set('nameEn')} error={f.fieldError('nameEn')} maxLength={40} isRequired/>
      <TextInput multiline label={t('descriptionTr')} value={f.values.descriptionTr} onChange={f.set('descriptionTr')} error={f.fieldError('descriptionTr')} maxLength={300} help={t('descriptionHelp')}/>
      <TextInput multiline label={t('descriptionEn')} value={f.values.descriptionEn} onChange={f.set('descriptionEn')} error={f.fieldError('descriptionEn')} maxLength={300} help={t('descriptionHelp')}/>
    </div>
    <SelectInput label={t('guarantee')} value={f.values.guarantee} onChange={(v) => f.set('guarantee')(v === 'dedicated' ? 'dedicated' : 'shared')} isDisabled={inUse} error={f.fieldError('guarantee')}
      help={<><span className="block">{f.values.guarantee === 'dedicated' ? t('guaranteeDedicated') : t('guaranteeShared')}</span>
        {type?.builtin ? <span className="block">{t('guaranteeBuiltin')}</span> : type?.inUse && <span className="block">{type.packages || type.servers ? t('guaranteeLocked', { packages: type.packages, servers: type.servers }) : t('guaranteeLockedOther')}</span>}</>}
      options={[{ id: 'shared', label: tg('shared') }, { id: 'dedicated', label: tg('dedicated') }]}/>
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <span id={labelId} className="text-sm font-medium">{t('icon')}</span>
      <div className="flex flex-wrap gap-2">{icons.map((n) => <button key={n} type="button" aria-pressed={f.values.icon === n} aria-label={iconName(n)} title={iconName(n)} onClick={() => f.set('icon')(n)}
        className={`grid size-11 place-items-center rounded-lg border transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent ${f.values.icon === n ? 'border-accent bg-accent-soft text-accent-soft-foreground' : 'border-border hover:border-accent'}`}>
        <I name={typeIconName(n)} size={20}/></button>)}</div>
      {f.fieldError('icon') && <p role="alert" className="text-xs text-danger">{f.fieldError('icon')}</p>}
    </div>
    <div className="grid gap-4 sm:grid-cols-2">
      <NumberInput label={t('sort')} help={t('sortHelp')} value={f.values.sort} onChange={(v) => f.set('sort')(v ?? 0)} minValue={0} maxValue={10000} step={10} error={f.fieldError('sort')}/>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3">
          <div><p className="text-sm font-medium">{t('active')}</p><p className="text-xs text-muted">{isDefault ? t('activeDefault') : t('activeHelp')}</p></div>
          <SwitchInput label={<span className="sr-only">{t('active')}</span>} isSelected={f.values.active} onChange={f.set('active')} isDisabled={isDefault}/>
        </div>
        {f.fieldError('active') && <p role="alert" className="text-xs text-danger">{f.fieldError('active')}</p>}
      </div>
    </div>
    {f.failure && <div role="alert"><Notice tone="danger">{f.failure.text}</Notice></div>}
    <div className="sticky bottom-0 -mx-1 flex flex-wrap justify-end gap-2 border-t border-separator bg-overlay px-1 py-3">
      <Button variant="tertiary" onPress={onDone}>{t('cancel')}</Button>
      <Button type="submit" isPending={f.busy}><I name="check" size={16}/>{type ? t('save') : t('create')}</Button>
    </div>
  </form>;
}
