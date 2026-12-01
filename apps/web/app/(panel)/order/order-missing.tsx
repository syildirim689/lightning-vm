"use client";
// Why nothing can be ordered, for staff who can change it: what is missing and where it is set up. Customers never see it.
import { useTranslations } from 'next-intl';
import { ButtonLink, Notice } from '../../../components/ui';
import { useMe } from '../../../lib/me';
import { can } from '../../../lib/permissions';
import { useApiQuery } from '../../../lib/query';

export function OrderMissing({ locations }: { locations: number }) {
  const t = useTranslations('Order.notReady');
  const staff = can(useMe()?.permissions, 'catalog.manage');
  const pools = useApiQuery<{ pools: { canCreate?: boolean }[] }>(['catalog', 'pools'], staff ? '/admin/pools' : null).data?.pools;
  const images = useApiQuery<{ images: unknown[] }>(['catalog', 'images'], staff ? '/admin/images' : null).data?.images;
  const ip = useApiQuery<{ ipPools: unknown[] }>(['catalog', 'ip'], staff ? '/admin/ip-pools' : null).data?.ipPools;
  if (!pools || !images || !ip) return null;
  const steps = [
    !pools.length ? { key: 'pool', href: '/admin/catalog?tab=pools' } : !pools.some((p) => p.canCreate) ? { key: 'create', href: '/admin/vmware' } : !locations ? { key: 'hidden', href: '/admin/catalog?tab=pools' } : null,
    !images.length ? { key: 'image', href: '/admin/catalog?tab=images' } : null,
    !ip.length ? { key: 'ip', href: '/admin/catalog?tab=ip' } : null,
  ].filter((x) => x !== null);
  if (!steps.length) return null;
  return <div className="mb-6"><Notice tone="warning" title={t('title')}>
    <ul className="mt-2 flex flex-col gap-2">{steps.map((s) => <li key={s.key} className="flex flex-wrap items-center gap-3">
      <span>{t(s.key as 'pool')}</span><ButtonLink href={s.href} variant="secondary" size="sm">{t('open')}</ButtonLink></li>)}</ul>
  </Notice></div>;
}
