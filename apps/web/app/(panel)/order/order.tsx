"use client";
import NextLink from 'next/link';
import { OrderMissing } from './order-missing';
import { useGenerateKey } from '../../../components/use-generate-key';
import { Button, Card, Radio, RadioGroup, Separator, Spinner, toast } from '@heroui/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { I } from '../../../components/icon';
import { ButtonLink, CheckboxInput, CheckboxList, Empty, Notice, NumberInput, PageHeader, Section, SelectInput, StatusChip, TextInput, Loading } from '../../../components/ui';
import { apiFetch, useErrorText, type ApiError } from '../../../lib/api';
import { hostnameSchema, orderBody, useOrder } from '../../../lib/order-store';
import { LocationPicker, type OrderLocation } from './locations';
import { WorkloadAdvisor } from './advisor';
import { needs, pick, snap, type Traffic, type Workload } from '../../../lib/sizing';
import { useApiQuery } from '../../../lib/query';
import type { Summary } from '../../../lib/billing';
import { SshKeys, useIntentKey, useSshKeys } from '../servers-ui';
import { Claim, typeIconName, useTypeText, type Guarantee, type TypeNames } from '../server-types-ui';
import { Copy } from '../server-extras';
import { strongPassword } from '../../../lib/password';
import { copyText, useCopy } from '../../../lib/clipboard';
import { orderLinkKeys, orderLinkQuery, parseOrderLink } from '../../../lib/order-link';
import { PlatformHint, supports, type Platformed } from '../../../components/capabilities';
import { Strength } from '../../(auth)/credentials-form';
import { useEmailVerification } from '../account/email-verification';
import { hostName } from '../../../lib/proposals';
import { lastChoices, type LastServer, type Remembered } from '../../../lib/last-order';

type Custom = { typeKey?: string; cpuMin: number; cpuMax: number; cpuStep: number; memoryMinMb: number; memoryMaxMb: number; memoryStepMb: number; diskMinGb: number; diskMaxGb: number; diskStepGb: number; currency: string };
type Catalog = { naming?: { auto: boolean; fixed: boolean }; packages: { id: string; name: string; vcpu: number; memoryMb: number; diskGb: number; priceMonthly: string; currency: string; poolIds: string[]; imageIds: string[]; typeKey?: string }[];
  // types: the active ones (a package's or rule's typeKey names one); showTypes: Settings → Servers → Types lets the order page show them.
  types?: (TypeNames & { key: string; guarantee: 'shared' | 'dedicated'; icon: string })[]; showTypes?: boolean;
  locations: OrderLocation[];
  pools: ({ id: string; name: string; location: string; locationId: string | null; custom: Custom | null; extraIpv4Max: number; extraIpv4Price: string; ipv6: boolean; guarantee?: Guarantee } & Platformed)[]; images: { id: string; name: string; family: string; minDiskGb: number; poolIds?: string[] }[];
  applications: { id: string; name: string; kind: string; description: string; minMemoryMb: number; minDiskGb: number; priceMonthly: string; available: boolean }[] };
// quota.scope: 'project' when the chosen project has a quota of its own (it then decides instead of the account's).
// limits / usage: absent from an older API.
type Quote = { shape: { vcpu: number; memoryMb: number; diskGb: number }; price: { monthly: string; currency: string };
  quota: { exceeded: string[]; scope?: 'project' | 'account'; usage?: { servers: number; vcpu: number; memoryMb: number; diskGb: number };
    limits?: { max_servers: number | null; max_vcpu: number | null; max_memory_mb: number | null; max_disk_gb: number | null } }; capacityAvailable: boolean; addressAvailable?: boolean;
  budget: { amount: number; currency: string; monthly: number; state: 'ok' | 'near' | 'over' } | null;
  coupon: { code: string; monthly: string; periods: number | null } | { error: string } | null };
type Project = { id: string; name: string };
type Availability = { packages: Record<string, { capacity: boolean; quota: string[] }> };

// The types worth a tab: the admin shows them and more than one has something on sale (a package or a custom rule).
function typeTabs(c: Catalog | undefined) {
  if (!c?.showTypes || !c.types) return [];
  const on = c.types.filter((x) => c.packages.some((p) => p.typeKey === x.key) || c.pools.some((p) => p.custom?.typeKey === x.key));
  return on.length > 1 ? on : [];
}

// Builds, prices and places an order. Every value is validated again by the API.
export default function Order() {
  const t = useTranslations('Order');
  const format = useFormatter();
  const { error, field } = useErrorText();
  const router = useRouter();
  const intent = useIntentKey();
  const d = useOrder();
  const billingQ = useApiQuery<Summary>(['notifications', 'billing-summary'], '/billing/summary');
  const billing = billingQ.data;
  const params = useSearchParams();
  const copy = useCopy();
  const hourly = billing?.enabled && billing.hourly?.enabled ? billing.hourly : null;
  const queryClient = useQueryClient();
  const keys = useSshKeys();
  const generateKey = useGenerateKey();
  // Nobody has to bring a key: without one, ordering makes it (and saves its file).
  const [autoKey, setAutoKey] = useState(true);
  const [makingKey, setMakingKey] = useState(false);
  const tf = useTranslations('Firewalls');
  // Settings → Sign-in security may ask for a verified e-mail address before an order (the API refuses it too).
  const tv = useTranslations('Account.emailVerification');
  const mustVerify = !!useEmailVerification()?.requiredToOrder;
  const firewalls = useApiQuery<{ firewalls: { id: string; name: string }[] }>(['firewalls'], '/firewalls').data?.firewalls ?? [];
  // In the draft (ids only), so leaving the page to add an SSH key or a firewall does not lose the choice.
  const firewallIds = d.firewallIds ?? [];
  const setFirewallIds = (v: string[]) => d.set({ firewallIds: v });
  // Not kept in the draft (sessionStorage): a password stays only on this page.
  const [rootPassword, setRootPassword] = useState('');
  const offered = useApiQuery<Catalog>(['catalog'], '/catalog').data;
  // Only locations a server can be made in: the rest of the catalog is there for the servers that run in them already.
  const catalog = useMemo(() => {
    if (!offered) return offered;
    const pools = offered.pools.filter((p) => p.capabilities?.create !== false);
    return { ...offered, pools, packages: offered.packages.filter((p) => p.poolIds.some((id) => pools.some((x) => x.id === id))), locations: offered.locations.filter((l) => pools.some((p) => p.locationId === l.id)) };
  }, [offered]);
  const tt = useTranslations('ServerTypes.order');
  const tg = useTranslations('ServerTypes.guarantee');
  const typeText = useTypeText();
  // The type tab in view: the one chosen, else the selected package's, else the first that sells something here.
  const [typeState, setTypeState] = useState('');
  const tabs = typeTabs(catalog);
  const activeType = !tabs.length ? null : tabs.find((x) => x.key === typeState)?.key ?? tabs.find((x) => x.key === catalog?.packages.find((p) => p.id === d.packageId)?.typeKey)?.key
    ?? tabs.find((x) => catalog?.packages.some((p) => p.typeKey === x.key && p.poolIds.includes(d.poolId)))?.key ?? tabs[0].key;
  const projects = useApiQuery<{ projects: Project[] }>(['projects'], '/projects').data?.projects ?? [];
  const mineQ = useApiQuery<{ servers: LastServer[] }>(['servers'], '/servers');
  const mine = mineQ.data?.servers ?? [];
  const keysQ = useApiQuery<{ keys: { id: string }[] }>(['ssh-keys'], '/ssh-keys');
  // For the chosen project: when it has a quota of its own, that one says which packages still fit.
  const availability = useApiQuery<Availability>(['availability', d.poolId, d.projectId], d.poolId ? `/catalog/availability?poolId=${d.poolId}${d.projectId ? `&projectId=${d.projectId}` : ''}` : null).data;
  const [failure, setFailure] = useState<ApiError & { text: string }>();
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [nameError, setNameError] = useState<string>();
  const [want, setWant] = useState<{ w: Workload; traffic: Traffic } | null>(null);
  // The code typed, and the one applied to the quote (the API checks it again when the order is placed).
  const [couponInput, setCouponInput] = useState('');
  const [coupon, setCoupon] = useState('');

  // A fresh order starts from the newest server's choices (lib/last-order.ts) and says so; else the first pool. Not for a
  // draft being composed, "order similar" or a shared order link (those set the pool themselves).
  const [remembered, setRemembered] = useState<Remembered | null>(null);
  const projectsQ = useApiQuery<{ projects: Project[] }>(['projects'], '/projects');
  useEffect(() => {
    if (!catalog || d.poolId || !mineQ.data || !projectsQ.data || orderLinkKeys.some((k) => params.has(k))) return;
    const last = lastChoices(mineQ.data.servers, catalog, projectsQ.data.projects.map((p) => p.id));
    if (last) { d.set({ ...last.patch, cloneFrom: '', cloneName: '' }); setRemembered(last); }
  }, [catalog, mineQ.data, projectsQ.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const startFresh = () => { setRemembered(null); d.clear(); setFirewallIds([]); d.set({ poolId: catalog?.pools[0]?.id ?? '' }); };
  // First pool by default (once the servers are known, so the remembered one can come first), and drop selections that
  // no longer exist in the catalog.
  useEffect(() => {
    if (!catalog || (!d.poolId && (mineQ.isPending || projectsQ.isPending))) return;
    if (!catalog.pools.some((p) => p.id === d.poolId) && !(!d.poolId && lastChoices(mineQ.data?.servers, catalog, (projectsQ.data?.projects ?? []).map((p) => p.id)))) d.set({ poolId: catalog.pools[0]?.id ?? '' });
    if (d.packageId && !catalog.packages.some((p) => p.id === d.packageId)) d.set({ packageId: '' });
    if (d.applicationId && !catalog.applications.some((a) => a.id === d.applicationId)) d.set({ applicationId: '' });
  }, [catalog, mineQ.isPending, projectsQ.isPending]); // eslint-disable-line react-hooks/exhaustive-deps

  // Choices with only one answer are made for the person: the only image, the only package here, and a free name
  // once the image is known (the person can change all of them).
  useEffect(() => {
    if (!catalog) return;
    const patch: Partial<typeof d> = {};
    // Only the images of the chosen location; one picked for another location is dropped when the location changes.
    const here = catalog.images.filter((i) => !i.poolIds || !d.poolId || i.poolIds.includes(d.poolId));
    if (d.imageId ? !here.some((i) => i.id === d.imageId) : here.length === 1) patch.imageId = here.length === 1 ? here[0].id : '';
    const packagesHere = catalog.packages.filter((p) => p.poolIds.includes(d.poolId) && (!activeType || p.typeKey === activeType));
    if (d.type === 'package' && !d.packageId && packagesHere.length === 1) patch.packageId = packagesHere[0].id;
    const img = catalog.images.find((i) => i.id === (patch.imageId ?? d.imageId));
    // A free host name from the image's first word ("ubuntu-1", "debian-2"), lib/proposals.ts.
    if (!d.name && img && mineQ.data && !catalog.naming?.auto) patch.name = hostName(img.name.split(/\s/)[0] ?? '', mineQ.data.servers.map((m) => m.name));
    if (Object.keys(patch).length) d.set(patch);
  }, [catalog, d.poolId, d.imageId, d.type, mineQ.data, activeType]); // eslint-disable-line react-hooks/exhaustive-deps
  // With the admin's name pattern the name comes from the API instead.
  useEffect(() => {
    if (!catalog?.naming?.auto || d.name || !d.poolId || !d.imageId) return;
    let left = false;
    void apiFetch<{ name: string | null }>(`/catalog/server-name?poolId=${encodeURIComponent(d.poolId)}&imageId=${encodeURIComponent(d.imageId)}`)
      .then((r) => { if (!left && r.name) d.set({ name: r.name }); }, () => undefined);
    return () => { left = true; };
  }, [catalog, d.poolId, d.imageId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A package chosen some other way (a shared link, the last order) brings its type tab with it.
  useEffect(() => {
    const k = catalog?.packages.find((p) => p.id === d.packageId)?.typeKey;
    if (k && k !== typeState) setTypeState(k);
  }, [catalog, d.packageId]); // eslint-disable-line react-hooks/exhaustive-deps

  // A shared link (/order?loc=…&pkg=…): read once, when the catalog and what this account may pay by are known.
  // Only what the catalog offers is taken (lib/order-link.ts); then the address is cleaned, so a reload keeps the
  // person's later changes instead of the link's. Without these parameters ("order similar", a plain visit) the
  // draft is left alone.
  const linkRead = useRef(false);
  useEffect(() => {
    if (linkRead.current || !catalog || billingQ.isPending) return;
    linkRead.current = true;
    if (!orderLinkKeys.some((k) => params.has(k))) return;
    const current = catalog.pools.some((p) => p.id === d.poolId) ? d.poolId : catalog.pools[0]?.id;
    const patch = parseOrderLink(new URLSearchParams(params.toString()), catalog, { current, hourly: !!hourly });
    if (patch) { d.set({ ...patch, cloneFrom: '', cloneName: '' }); toast.info(t('link.applied')); } else toast.warning(t('link.invalid'));
    router.replace('/order', { scroll: false });
  }, [catalog, billingQ.isPending]); // eslint-disable-line react-hooks/exhaustive-deps

  // SSH keys: the only one is ticked; a key added while ordering (in the form below) is ticked too; removed ones drop out.
  const seenKeys = useRef<string[] | null>(null);
  const keyIds = (keysQ.data?.keys ?? []).map((k) => k.id);
  useEffect(() => {
    if (!keysQ.data) return;
    const valid = d.sshKeyIds.filter((id) => keyIds.includes(id));
    const added = seenKeys.current ? keyIds.filter((id) => !seenKeys.current!.includes(id)) : [];
    const next = added.length ? [...new Set([...valid, ...added])] : !valid.length && keyIds.length === 1 ? keyIds : valid;
    if (next.join() !== d.sshKeyIds.join()) d.set({ sshKeyIds: next });
    seenKeys.current = keyIds;
  }, [keyIds.join(), !!keysQ.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const body = { ...orderBody(d), ...(coupon && d.billingCycle !== 'hourly' && { coupon }) };
  const pool = catalog?.pools.find((p) => p.id === d.poolId);
  // Another location may sell fewer extra addresses (or none).
  useEffect(() => { if (pool && (d.extraIpv4 ?? 0) > pool.extraIpv4Max) d.set({ extraIpv4: pool.extraIpv4Max }); }, [pool?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The custom rule of this location, when it is of the type in view.
  const customHere = pool?.custom && (!activeType || pool.custom.typeKey === activeType) ? pool.custom : null;
  const ready = !!d.poolId && (d.type === 'custom' ? !!customHere : !!d.packageId);
  const quote = useQuery<Quote, ApiError>({
    queryKey: ['quote', body], enabled: ready,
    queryFn: () => apiFetch<Quote>('/catalog/quote', { method: 'POST', body }),
  });

  if (!catalog) return <Loading of={['catalog']}/>;
  if (!catalog.pools.length) return <><PageHeader title={t('title')}/><OrderMissing locations={0}/><Empty icon={<I name="map-pin" size={28}/>} title={t('nothingOffered')}/></>;
  const packages = catalog.packages.filter((p) => p.poolIds.includes(d.poolId) && (!activeType || p.typeKey === activeType));
  const image = catalog.images.find((i) => i.id === d.imageId);
  // Why a package cannot be ordered right now, if it cannot (the API checks again on create).
  const blocked = (p: Catalog['packages'][number]) => image && p.diskGb < image.minDiskGb ? t('why.imageDisk', { min: image.minDiskGb })
    : image?.family === 'esxi' && (p.vcpu < 2 || p.memoryMb < 4096) ? t('why.esxi')
    : availability?.packages[p.id] && !availability.packages[p.id].capacity ? t('why.capacity')
    : availability?.packages[p.id]?.quota.length ? t('why.quota', { limits: availability.packages[p.id].quota.map((x) => t(`quota.${x as 'vcpu'}`)).join(', ') }) : null;
  const orderable = packages.filter((p) => !blocked(p));
  // The advisor's starting size, and the cheapest orderable package that meets it.
  const need = want ? needs(want.w, want.traffic, image?.minDiskGb ?? 0) : null;
  const advice = need ? pick(orderable, need) : null;
  const recommended = advice?.pkg?.id ?? null;
  const bestValue = orderable.length > 1 ? orderable.reduce((a, b) => (Number(a.priceMonthly) / a.vcpu <= Number(b.priceMonthly) / b.vcpu ? a : b)).id : null;
  const taken = new Set(mine.map((m) => m.name));
  const suggest = () => hostName(image?.name.split(/\s/)[0] ?? '', taken);
  // The admin's name pattern (Settings → Servers): the API makes the name, and staff alone may change a fixed one.
  const auto = !!catalog?.naming?.auto, fixedName = !!catalog?.naming?.fixed;
  async function pickName() {
    const made = auto ? (await apiFetch<{ name: string | null }>(`/catalog/server-name?poolId=${encodeURIComponent(d.poolId)}&imageId=${encodeURIComponent(d.imageId)}`).catch(() => null))?.name : null;
    d.set({ name: made ?? suggest() }); setNameError(undefined);
  }
  const couponOk = quote.data?.coupon && 'code' in quote.data.coupon ? quote.data.coupon : null;
  const couponError = quote.data?.coupon && 'error' in quote.data.coupon ? quote.data.coupon.error : undefined;
  const nameTaken = !!d.name && taken.has(d.name);
  const nameOk = hostnameSchema.safeParse(d.name).success && !nameTaken;
  const makesKey = autoKey && !!keysQ.data && keys.length === 0;
  // What still stands between the user and the order, each with the section that fixes it (the API requires all of them).
  const missing = [
    !d.imageId && { key: 'image', at: t('location') },
    !ready && { key: 'plan', at: t('kind') },
    // No free address in this location's IP pools (or none for the extra ones): the order would be refused.
    quote.data?.addressAvailable === false && { key: 'address', at: t('location') },
    !nameOk && { key: 'name', at: t('access') },
    !d.sshKeyIds.length && !makesKey && { key: 'keys', at: t('access') },
  ].filter((m): m is { key: 'image' | 'plan' | 'address' | 'name' | 'keys'; at: string } => !!m);
  // The quota this order counts against (the project's own, or the account's), as it would stand after the order.
  const projectQuota = quote.data?.quota.scope === 'project';
  const quotaRows = (() => {
    const q = quote.data?.quota;
    if (!q?.limits || !q.usage) return [];
    const gb = (mb: number) => format.number(mb / 1024, { maximumFractionDigits: 1 });
    const s = quote.data!.shape;
    return ([['servers', q.limits.max_servers, q.usage.servers + 1, String], ['vcpu', q.limits.max_vcpu, q.usage.vcpu + s.vcpu, String],
      ['memoryMb', q.limits.max_memory_mb, q.usage.memoryMb + s.memoryMb, (n: number) => `${gb(n)} GB`], ['diskGb', q.limits.max_disk_gb, q.usage.diskGb + s.diskGb, (n: number) => `${n} GB`]] as const)
      .filter(([, max]) => max != null).map(([key, max, after, show]) => ({ key, after: show(after), max: show(max!), over: after > max! }));
  })();
  const canCreate = ready && !missing.length && quote.data && !quote.data.quota.exceeded.length && quote.data.capacityAvailable && !couponError && !mustVerify;
  const jump = (title: string) => document.querySelector(`[data-section="${CSS.escape(title)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const steps = [
    { label: t('steps.location'), done: !!d.poolId && !!d.imageId, at: t('location') },
    { label: t('steps.plan'), done: ready, at: t('kind') },
    { label: t('steps.access'), done: nameOk && (d.sshKeyIds.length > 0 || makesKey), at: t('access') },
    { label: t('steps.review'), done: !!canCreate, at: '' },
  ];
  const pkg = catalog.packages.find((p) => p.id === d.packageId);
  const application = catalog.applications.find((a) => a.id === d.applicationId);
  const custom = customHere;
  // What this order is of (its package's or custom rule's type); a dedicated one says what the location really does.
  const orderType = catalog.types?.find((x) => x.key === (d.type === 'custom' ? custom?.typeKey : pkg?.typeKey));
  const orderDedicated = orderType?.guarantee === 'dedicated';
  const typeInView = tabs.find((x) => x.key === activeType);
  const switchType = (k: string) => {
    setTypeState(k);
    const patch: Partial<typeof d> = {};
    if (pkg && pkg.typeKey !== k) patch.packageId = '';
    if (d.type === 'custom' && pool?.custom?.typeKey !== k) patch.type = 'package';
    if (Object.keys(patch).length) d.set(patch);
  };
  const money = (v: string | number, currency: string) => format.number(Number(v), { style: 'currency', currency });
  const gb = (mb: number) => format.number(mb / 1024, { maximumFractionDigits: 1 });
  const quoteField = (name: string) => field(quote.error?.fields?.[name]) ?? field(failure?.fields?.[name]);

  async function create() {
    if (busy || accepted) return;
    setFailure(undefined); setNameError(undefined);
    if (!hostnameSchema.safeParse(d.name).success) { setNameError(field('INVALID_HOSTNAME')); return; }
    if (taken.has(d.name)) { setNameError(field('NAME_TAKEN')); return; }
    setBusy(true);
    try {
      const sshKeyIds = makesKey ? [await generateKey(d.name, [])] : d.sshKeyIds;
      const out = await apiFetch<{ serverId: string; passwordReplaced?: boolean; invoiceId?: string; awaitingPayment?: boolean }>('/servers', { method: 'POST', body: { ...body, name: d.name, sshKeyIds, firewallIds: supports(pool, 'firewall') ? firewallIds : [], ...(rootPassword && { rootPassword }) }, headers: { 'idempotency-key': intent.key() } });
      if (out.passwordReplaced) toast.info(t('passwordReplaced'));
      // The button says so until the next page is there.
      setAccepted(true);
      intent.reset(); d.clear(); setRootPassword(''); queryClient.invalidateQueries({ queryKey: ['tasks'] });
      if (out.awaitingPayment && out.invoiceId) { toast.info(t('payToStart')); router.push(`/billing/invoices/${out.invoiceId}`); } else router.push(`/servers/${out.serverId}`);
    } catch (e) {
      setFailure({ ...(e as ApiError), text: error(e) });
      if ((e as ApiError).code !== 'NETWORK') intent.reset();
    } finally { setBusy(false); }
  }

  return <>
    <PageHeader title={t('title')} description={orderDedicated || typeInView?.guarantee === 'dedicated' ? undefined : t('customNote')}/>
    <ol className="mb-6 flex flex-wrap items-center gap-2" aria-label={t('steps.label')}>
      {steps.map((st, i) => <li key={st.label} className="flex items-center gap-2">
        <button type="button" onClick={() => st.at ? jump(st.at) : document.getElementById('order-summary')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          className="flex items-center gap-2 rounded-full pr-2 hover:bg-default focus-visible:outline-2 focus-visible:outline-accent">
        <motion.span animate={{ scale: st.done ? [1, 1.15, 1] : 1 }} transition={{ duration: 0.3 }}
          className={`grid size-7 place-items-center rounded-full text-xs font-semibold ${st.done ? 'bg-success text-success-foreground' : 'bg-default text-muted'}`}>
          {st.done ? <I name="check" size={14}/> : i + 1}</motion.span>
        <span className={`text-sm ${st.done ? 'text-foreground' : 'text-muted'}`}>{st.label}</span></button>
        {i < steps.length - 1 && <span aria-hidden className="mx-1 hidden h-px w-8 bg-separator sm:block"/>}
      </li>)}
    </ol>
    {mustVerify && <div className="mb-6"><Notice tone="warning" title={tv('orderNotice')}>{tv('orderNoticeBody')}{' '}
      <NextLink href="/account?tab=profile" className="font-medium text-accent hover:underline">{tv('orderNoticeLink')}</NextLink></Notice></div>}
    <OrderMissing locations={catalog.pools.length}/>
    {remembered && !d.cloneFrom && <div className="mb-6" data-remembered><Notice tone="default" title={t('remembered.title', { name: remembered.from })}>
      {t('remembered.body', { what: remembered.picked.map((k) => t(`remembered.what.${k}`)).join(', ') })}{' '}
      <button type="button" className="min-h-11 font-medium text-accent hover:underline sm:min-h-0" onClick={startFresh}>{t('remembered.fresh')}</button></Notice></div>}
    {d.cloneFrom && <div className="mb-6"><Notice tone="accent" title={t('clone.title', { name: d.cloneName })}>{t('clone.help')}{' '}
      <button type="button" className="font-medium text-accent hover:underline" onClick={() => d.set({ cloneFrom: '', cloneName: '' })}>{t('clone.stop')}</button></Notice></div>}
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex flex-col gap-6">
        <Section title={t('location')}>
          {catalog.locations.length > 0 && <div className="mb-4"><LocationPicker locations={catalog.locations} pools={catalog.pools} poolId={d.poolId}
            onPool={(v) => d.set({ poolId: v, packageId: '' })}/></div>}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {!catalog.locations.length && <SelectInput label={t('location')} value={d.poolId} onChange={(v) => d.set({ poolId: v, packageId: '' })}
              options={catalog.pools.map((p) => ({ id: p.id, label: p.location ? `${p.name} · ${p.location}` : p.name }))}/>}
            <SelectInput label={t('image')} value={d.imageId} onChange={(v) => d.set({ imageId: v })} error={quoteField('imageId')}
              options={catalog.images.filter((i) => !i.poolIds || !d.poolId || i.poolIds.includes(d.poolId)).map((i) => ({ id: i.id, label: i.name, description: (i as { own?: boolean }).own ? t('ownImage') : i.family }))}/>
            <SelectInput label={t('project')} value={d.projectId} onChange={(v) => d.set({ projectId: v })}
              options={[{ id: '', label: '–' }, ...projects.map((p) => ({ id: p.id, label: p.name }))]}/>
          </div>
        </Section>

        <Section title={t('kind')}>
          {typeInView && <div className="mb-4 flex flex-col gap-3">
            {/* One choice of several: a radio group (arrow keys move and choose), not tabs: there is no panel per type. */}
            <div role="radiogroup" aria-label={tt('label')} className="flex flex-wrap gap-2"
              onKeyDown={(e) => { const by = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
                if (!by) return; e.preventDefault();
                const group = e.currentTarget; // gone from the event by the next frame
                const next = tabs[(tabs.findIndex((x) => x.key === typeInView.key) + by + tabs.length) % tabs.length]!; switchType(next.key);
                requestAnimationFrame(() => (group.querySelector('[aria-checked="true"]') as HTMLElement | null)?.focus()); }}>
              {tabs.map((x) => <button key={x.key} type="button" role="radio" aria-checked={x.key === typeInView.key} tabIndex={x.key === typeInView.key ? 0 : -1} onClick={() => switchType(x.key)}
                className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent ${x.key === typeInView.key ? 'border-accent bg-accent-soft text-accent-soft-foreground' : 'border-border hover:border-accent'}`}>
                <I name={typeIconName(x.icon)} size={15}/>{typeText.name(x)}</button>)}
            </div>
            <div className="flex flex-col items-start gap-1.5 text-sm" aria-live="polite">
              {typeText.description(typeInView) && <p className="text-muted">{typeText.description(typeInView)}</p>}
              {typeInView.guarantee === 'dedicated' && <StatusChip tone="accent">{tg('dedicated')}</StatusChip>}
              {typeInView.guarantee === 'dedicated' && <Claim guarantee={pool?.guarantee}/>}
              {!packages.length && !custom && <p className="flex items-center gap-1.5 text-warning"><I name="triangle-alert" size={14}/>{tt('notHere', { type: typeText.name(typeInView) })}</p>}
            </div>
          </div>}
          <RadioGroup aria-label={t('kind')} value={d.type} onChange={(v) => d.set({ type: v as 'package' | 'custom' })} orientation="horizontal" className="mb-4">
            <Radio value="package"><Radio.Content><Radio.Control><Radio.Indicator/></Radio.Control>{t('package')}</Radio.Content></Radio>
            <Radio value="custom" isDisabled={!custom}><Radio.Content><Radio.Control><Radio.Indicator/></Radio.Control>{t('custom')}{!custom && ` (${t('noCustom')})`}</Radio.Content></Radio>
          </RadioGroup>
          <WorkloadAdvisor want={want} onWant={setWant} need={need} recommended={d.type === 'package' ? recommended : null} enough={d.type === 'package' ? !!advice?.enough : true}
            applyLabel={d.type === 'package' ? (recommended ? t('advisor.choose') : '') : custom ? t('advisor.apply') : ''}
            onApply={() => { if (d.type === 'package' && recommended) d.set({ packageId: recommended }); else if (custom && need) d.set(snap(need, custom)); }}/>
          {d.type === 'package' && <RadioGroup aria-label={t('package')} value={d.packageId} onChange={(v) => d.set({ packageId: v })} className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {packages.map((p) => <Radio key={p.id} value={p.id} isDisabled={!!blocked(p)} aria-label={t('packageOption', { name: p.name, vcpu: p.vcpu, memory: gb(p.memoryMb), disk: p.diskGb, price: money(p.priceMonthly, p.currency) })}
              className="group relative rounded-xl border border-border p-4 transition-all duration-150 hover:-translate-y-0.5 hover:shadow-md data-[disabled=true]:translate-y-0 data-[disabled=true]:opacity-100 data-[disabled=true]:shadow-none data-[selected=true]:border-accent data-[selected=true]:bg-accent-soft">
              {bestValue === p.id && <span className="absolute -top-2.5 right-3 rounded-full bg-success px-2 py-0.5 text-[10px] font-semibold uppercase text-success-foreground">{t('bestValue')}</span>}
              {recommended === p.id && <motion.span initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} className="absolute -top-2.5 left-3 inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-[10px] font-semibold uppercase text-accent-foreground"><I name="wand-sparkles" size={10}/>{t('advisor.recommended')}</motion.span>}
              <Radio.Content className="flex w-full items-start gap-3">
                {/* A package that cannot be chosen is dimmed, but not the line that says why. */}
                <Radio.Control className="mt-0.5 group-data-[disabled=true]:opacity-50"><Radio.Indicator/></Radio.Control>
                <span className="flex flex-col gap-1 group-data-[disabled=true]:[&>:not([data-why])]:opacity-60">
                  <span className="font-semibold">{p.name}</span>
                  <span className="text-xs text-muted">{t('shape', { vcpu: p.vcpu, memory: gb(p.memoryMb), disk: p.diskGb })}</span>
                  <span className="text-lg font-semibold tabular-nums">{money(p.priceMonthly, p.currency)}<span className="text-xs font-normal text-muted"> / {t('perMonth')}</span></span>
                  <span className="text-[11px] tabular-nums text-muted">{t('perVcpu', { price: money(Number(p.priceMonthly) / p.vcpu, p.currency) })}</span>
                  {blocked(p) && <span data-why className="flex items-center gap-1 text-xs font-medium text-warning"><I name="triangle-alert" size={12}/>{blocked(p)}</span>}
                </span>
              </Radio.Content>
            </Radio>)}
          </RadioGroup>}
          {d.type === 'custom' && custom && <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <NumberInput label="vCPU" value={d.vcpu} onChange={(v) => d.set({ vcpu: v ?? custom.cpuMin })} minValue={custom.cpuMin} maxValue={custom.cpuMax} step={custom.cpuStep}
              error={quoteField('vcpu')} help={t('range', { min: custom.cpuMin, max: custom.cpuMax, step: custom.cpuStep })}/>
            <NumberInput label="RAM (MB)" value={d.memoryMb} onChange={(v) => d.set({ memoryMb: v ?? custom.memoryMinMb })} minValue={custom.memoryMinMb} maxValue={custom.memoryMaxMb} step={custom.memoryStepMb}
              error={quoteField('memoryMb')} help={t('range', { min: custom.memoryMinMb, max: custom.memoryMaxMb, step: custom.memoryStepMb })}/>
            <NumberInput label={t('disk')} value={d.diskGb} onChange={(v) => d.set({ diskGb: v ?? custom.diskMinGb })} minValue={custom.diskMinGb} maxValue={custom.diskMaxGb} step={custom.diskStepGb}
              error={quoteField('diskGb')} help={t('range', { min: custom.diskMinGb, max: custom.diskMaxGb, step: custom.diskStepGb })}/>
          </div>}
        </Section>

        <Section title={t('access')}>
          <div className="flex flex-col gap-4">
            <div className="flex items-start gap-2">
              <TextInput format="serverName" className="flex-1" label={t('name')} value={d.name} onChange={(v) => { d.set({ name: v.toLowerCase() }); setNameError(undefined); }} help={t(fixedName ? 'nameAuto' : 'nameHelp')} isDisabled={fixedName}
                error={nameError ?? (nameTaken ? field('NAME_TAKEN') : d.name && !nameOk ? field('INVALID_HOSTNAME') : undefined) ?? quoteField('name')} autoComplete="off" spellCheck={false}/>
              <Button className="mt-6" variant="secondary" isDisabled={fixedName} onPress={() => void pickName()}><I name="sparkles" size={16}/>{t('suggest')}</Button>
            </div>
            {keys.length === 0 ? <><CheckboxInput label={t('autoKey.label')} isSelected={autoKey} onChange={setAutoKey} help={t('autoKey.help')}/>
                {!autoKey && <><Notice tone="warning">{t('noKeys')}</Notice><SshKeys/></>}</>
              : <CheckboxList label={t('sshKeys')} value={d.sshKeyIds} onChange={(v) => d.set({ sshKeyIds: v })} error={quoteField('sshKeyIds')}
                  options={keys.map((k) => ({ id: k.id, label: k.name }))}/>}
            {keys.length > 0 && <div><Button size="sm" variant="secondary" isPending={makingKey} onPress={async () => { setMakingKey(true);
              try { await generateKey(d.name || 'lightning', keys.map((k) => k.name)); } catch (e) { toast.danger(error(e)); } finally { setMakingKey(false); } }}><I name="wand-sparkles" size={14}/>{t('autoKey.generate')}</Button></div>}
            {image?.family === 'esxi' && <Notice tone="default">{t('esxiNote')}</Notice>}
            <div className="flex items-start gap-2">
              <TextInput className="flex-1" label={t('rootPassword')} type="password" revealable value={rootPassword} onChange={setRootPassword} autoComplete="new-password" maxLength={128}
                help={t('rootPasswordHelp')} error={quoteField('rootPassword')}/>
              <Button className="mt-6" variant="secondary" onPress={() => { const p = strongPassword(); setRootPassword(p); void copyText(p).then((ok) => (ok ? toast.success(t('passwordGenerated')) : toast.warning(t('passwordGeneratedNotCopied')))); }}>
                <I name="wand-sparkles" size={16}/>{t('generate')}</Button>
              {rootPassword && <Copy className="mt-6" text={rootPassword} label={t('rootPassword')}/>}
            </div>
            {rootPassword && <div className="pt-2"><Strength password={rootPassword}/></div>}
            {pool && pool.extraIpv4Max > 0 && <NumberInput label={t('extraIpv4')} value={Math.min(d.extraIpv4 ?? 0, pool.extraIpv4Max)} onChange={(v) => d.set({ extraIpv4: v ?? 0 })} minValue={0} maxValue={pool.extraIpv4Max}
              error={quoteField('extraIpv4')} help={t('extraIpv4Help', { max: pool.extraIpv4Max, price: money(pool.extraIpv4Price, quote.data?.price.currency ?? 'EUR') })}/>}
            {pool?.ipv6 && <p className="flex items-center gap-2 text-sm text-muted"><I name="globe" size={14}/>{t('ipv6Included')}</p>}
            {catalog.applications.length > 0 && <SelectInput label={t('application')} value={d.applicationId} onChange={(v) => d.set({ applicationId: v })} error={quoteField('applicationId')}
              help={t('applicationHelp')} options={[{ id: '', label: t('noApplication') }, ...catalog.applications.map((a) => {
                const shape = quote.data?.shape;
                // Why an application cannot go on this server (the API checks again).
                const why = !a.available ? t('why.appNoLicense') : image && image.family !== 'linux' ? t('why.appLinux')
                  : shape && (shape.memoryMb < a.minMemoryMb || shape.diskGb < a.minDiskGb) ? t('why.appShape', { memory: gb(a.minMemoryMb), disk: a.minDiskGb }) : null;
                return { id: a.id, label: Number(a.priceMonthly) ? `${a.name} · +${money(a.priceMonthly, quote.data?.price.currency ?? 'EUR')}` : a.name, description: why ?? (a.description || undefined), isDisabled: !!why && a.id !== d.applicationId };
              })]}/>}
            {firewalls.length > 0 && (supports(pool, 'firewall') ? <CheckboxList label={tf('title')} value={firewallIds} onChange={setFirewallIds} error={quoteField('firewallIds')}
              help={tf('orderHelp')} options={firewalls.map((f) => ({ id: f.id, label: f.name }))}/>
              : <div className="flex flex-col gap-1"><p className="text-sm font-medium">{tf('title')}</p><PlatformHint/></div>)}
          </div>
        </Section>
      </div>

      <aside id="order-summary" className="scroll-mt-28 lg:sticky lg:top-20 lg:self-start">
        <Card>
          <Card.Header><Card.Title className="text-base font-semibold">{t('summary')}</Card.Title></Card.Header>
          <Card.Content className="flex flex-col gap-3 text-sm">
            {!ready ? <p className="text-muted">{t('choosePlan')}</p>
              : quote.isPending ? <p className="flex items-center gap-2 text-muted"><Spinner size="sm" color="current"/>{t('pricing')}</p>
              : quote.error ? <p role="alert" className="text-danger">{error(quote.error)}</p>
              : quote.data && <motion.div key={quote.data.price.monthly} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }} className="quote flex flex-col gap-2">
                  <p>{t('shape', { vcpu: quote.data.shape.vcpu, memory: gb(quote.data.shape.memoryMb), disk: quote.data.shape.diskGb })}</p>
                  {orderDedicated && <Claim guarantee={pool?.guarantee}/>}
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                    {([[t('location'), pool ? [pool.name, pool.location].filter(Boolean).join(' · ') : '–'], [t('image'), image?.name ?? '–'],
                      [t('steps.plan'), d.type === 'custom' ? t('custom') : pkg?.name ?? '–'], ...(orderType && (tabs.length > 0 || orderDedicated) ? [[tt('type'), typeText.name(orderType)]] : []), [t('name'), d.name || '–'],
                      ...((d.extraIpv4 ?? 0) > 0 ? [[t('extraIpv4'), String(d.extraIpv4)]] : []), ...(application ? [[t('application'), application.name]] : []),
                      ...(firewallIds.length ? [[tf('title'), String(firewallIds.length)]] : [])] as [string, string][]).map(([k, v]) =>
                      <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="truncate text-right font-medium" title={v}>{v}</dd></div>)}
                  </dl>
                  <Separator/>
                  {hourly && <RadioGroup aria-label={t('cycle.label')} value={d.billingCycle} onChange={(v) => d.set({ billingCycle: v as 'monthly' | 'hourly' })} orientation="horizontal">
                    <Radio value="monthly"><Radio.Content><Radio.Control><Radio.Indicator/></Radio.Control>{t('cycle.monthly')}</Radio.Content></Radio>
                    <Radio value="hourly"><Radio.Content><Radio.Control><Radio.Indicator/></Radio.Control>{t('cycle.hourly')}</Radio.Content></Radio>
                  </RadioGroup>}
                  {hourly && d.billingCycle === 'hourly' ? <>
                    <p className="text-2xl font-semibold tabular-nums">{t('cycle.perHour', { price: format.number(Number(quote.data.price.monthly) / 730, { style: 'currency', currency: quote.data.price.currency, maximumFractionDigits: 4 }) })}</p>
                    <p className="text-xs text-muted">{t('cycle.hourlyHelp', { hours: hourly.minHours, max: money(quote.data.price.monthly, quote.data.price.currency) })}</p>
                    {(() => { const cur = quote.data.price.currency;
                      const fromBalance = billing?.enabled ? billing.balance.find((b) => b.currency === cur)?.amount : undefined;
                      const left = Number(hourly.available.find((a) => a.currency === cur)?.amount ?? fromBalance ?? 0);
                      const need = Number(quote.data.price.monthly) / 730 * hourly.minHours;
                      return left < need ? <p className="flex items-start gap-1.5 text-warning"><I name="wallet" size={15} className="mt-0.5 shrink-0"/>{t('cycle.topUp', { need: money(need.toFixed(2), quote.data.price.currency) })}{' '}
                        <NextLink href="/billing?tab=balance" className="font-medium text-accent hover:underline">{t('cycle.topUpLink')}</NextLink></p> : null; })()}
                  </> : couponOk ? <div>
                    <p className="text-2xl font-semibold tabular-nums">{t('monthly', { price: money(couponOk.monthly, quote.data.price.currency) })}</p>
                    <p className="text-xs text-muted"><s className="tabular-nums">{money(quote.data.price.monthly, quote.data.price.currency)}</s>{' · '}
                      {couponOk.periods === null ? t('coupon.always') : t('coupon.periods', { n: couponOk.periods, after: money(quote.data.price.monthly, quote.data.price.currency) })}</p>
                  </div> : <div><p className="text-2xl font-semibold tabular-nums">{t('monthly', { price: money(quote.data.price.monthly, quote.data.price.currency) })}</p>
                    <p className="text-xs text-muted">{t('yearly', { price: money(Number(quote.data.price.monthly) * 12, quote.data.price.currency) })}</p></div>}
                  {billing?.enabled && d.billingCycle !== 'hourly' && (couponOk
                    ? <p className="flex items-center gap-2 text-success"><I name="ticket" size={15}/><span className="font-medium">{t('coupon.applied', { code: couponOk.code })}</span>
                      <Button size="sm" variant="ghost" onPress={() => { setCoupon(''); setCouponInput(''); }}>{t('coupon.remove')}</Button></p>
                    : <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); setCoupon(couponInput.trim().toUpperCase()); }}>
                      <TextInput className="min-w-0 flex-1" label={t('coupon.label')} value={couponInput} onChange={(v) => { setCouponInput(v.toUpperCase()); if (couponError) setCoupon(''); }} maxLength={32} spellCheck={false}
                        error={coupon && couponError ? field(couponError) : undefined}/>
                      <Button type="submit" variant="secondary" isDisabled={!couponInput.trim()}>{t('coupon.apply')}</Button>
                    </form>)}
                  {quote.data.budget && quote.data.budget.state !== 'ok' && <p className={`flex items-start gap-1.5 text-sm ${quote.data.budget.state === 'over' ? 'text-danger' : 'text-warning'}`}>
                    <I name="wallet" size={15} className="mt-0.5 shrink-0"/>{t(quote.data.budget.state === 'over' ? 'budgetOver' : 'budgetNear', { monthly: money(quote.data.budget.monthly, quote.data.budget.currency), amount: money(quote.data.budget.amount, quote.data.budget.currency) })}</p>}
                  {quotaRows.length > 0 && <div data-testid="order-quota" className="flex flex-col gap-1 rounded-lg border border-border p-2.5 text-xs">
                    <p className="font-medium [overflow-wrap:anywhere]">{projectQuota ? t('quotaUse.ofProject', { name: projects.find((p) => p.id === d.projectId)?.name ?? '' }) : t('quotaUse.ofAccount')}</p>
                    <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5">{quotaRows.map((r) => <div key={r.key} className="contents">
                      <dt className="text-muted">{t(`quota.${r.key}`)}</dt>
                      <dd className={`text-right tabular-nums ${r.over ? 'font-medium text-danger' : ''}`}>{t('quotaUse.after', { after: r.after, max: r.max })}</dd></div>)}</dl>
                    <p className="text-muted">{t('quotaUse.afterHelp')}</p>
                  </div>}
                  {quote.data.quota.exceeded.length > 0 && <p className="text-danger" role="status">{t(projectQuota ? 'projectQuotaExceeded' : 'quotaExceeded', { limits: quote.data.quota.exceeded.map((x) => t(`quota.${x as 'vcpu'}`)).join(', ') })}</p>}
                  {!quote.data.capacityAvailable && <p className="text-danger">{t('noCapacity')}</p>}
                </motion.div>}
            {failure && <p role="alert" className="text-danger">{failure.text}</p>}
          </Card.Content>
          <Card.Footer className="flex flex-col items-stretch gap-3">
            {missing.length > 0 && !accepted && <ul aria-label={t('missing.title')} className="flex flex-col gap-1 text-sm">
              <li className="text-xs font-medium uppercase tracking-wider text-muted">{t('missing.title')}</li>
              {missing.map((m) => <li key={m.key}><button type="button" onClick={() => jump(m.at)} className="flex w-full items-center gap-2 rounded-lg px-1 py-0.5 text-left text-warning hover:bg-default focus-visible:outline-2 focus-visible:outline-accent">
                <I name="circle-alert" size={14} className="shrink-0"/>{t(`missing.${m.key}`)}<I name="arrow-right" size={13} className="ml-auto shrink-0"/></button></li>)}
            </ul>}
            <Button fullWidth size="lg" isDisabled={!canCreate} isPending={busy || accepted} onPress={create}>{busy ? <><Spinner size="sm" color="current"/>{t('creating')}</> : accepted ? <><Spinner size="sm" color="current"/>{t('opening')}</> : <><I name="rocket" size={18}/>{t('create')}</>}</Button>
            {/* The configuration as a link: location, image, plan and period only. */}
            <div className="flex flex-col gap-1">
              <Button fullWidth variant="ghost" isDisabled={!ready || !!d.cloneFrom} onPress={() => void copy(`${window.location.origin}/order?${orderLinkQuery(d)}`, t('link.copied'))}><I name="link" size={16}/>{t('link.copy')}</Button>
              <p className="text-center text-xs text-muted">{t('link.help')}</p>
            </div>
          </Card.Footer>
        </Card>
      </aside>
    </div>
  </>;
}

