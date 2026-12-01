"use client";
// Server types in the panel (Settings → Servers → Types): a type is a name and a guarantee class (shared, or dedicated:
// counted 1:1 and sold only where that can be kept). The pieces every list and form shares: the name in the viewer's
// language, the icon, the badge and the sentence a guarantee allows us to say.
import { useLocale, useTranslations } from 'next-intl';
import { I } from '../../components/icon';
import { StatusChip } from '../../components/ui';
import { useApiQuery } from '../../lib/query';

// The icons a type may take (the API's list is the same); the names are literal so the icon bundle holds them.
export const typeIcons: Record<string, string> = { server: 'server', cpu: 'cpu', cloud: 'cloud', 'gamepad-2': 'gamepad-2', 'hard-drive': 'hard-drive', zap: 'zap', layers: 'layers', rocket: 'rocket', boxes: 'boxes', database: 'database' };
export const typeIconName = (icon?: string | null) => (icon && typeIcons[icon]) || 'server';

// What a server really gets: reserved on the hypervisor, or not oversold (1:1). null: nothing is promised.
export type Guarantee = 'reserved' | 'unshared' | null;
export type TypeNames = { nameTr: string; nameEn: string; descriptionTr?: string; descriptionEn?: string };
export type ServerTypeRow = TypeNames & { key: string; guarantee: 'shared' | 'dedicated'; icon: string; sort: number; active: boolean; builtin: boolean; packages: number; servers: number; inUse: boolean };
export type ServerTypesDoc = { types: ServerTypeRow[]; icons: string[]; settings: { defaultKey: string; showOnOrder: boolean } };
export const serverTypesKey = ['admin', 'server-types'];
// Staff only (catalog and settings pages); customers get the types inside GET /catalog.
export const useServerTypes = () => useApiQuery<ServerTypesDoc>(serverTypesKey, '/admin/server-types');

// Name and description in the viewer's language (the other one when a text is empty).
export function useTypeText() {
  const tr = useLocale() === 'tr';
  return {
    name: (x: TypeNames) => (tr ? x.nameTr || x.nameEn : x.nameEn || x.nameTr),
    description: (x: TypeNames) => (tr ? x.descriptionTr || x.descriptionEn : x.descriptionEn || x.descriptionTr) ?? '',
  };
}

// The type of a server or package: its icon and name; a dedicated type is marked in colour.
export function TypeBadge({ type, dedicated }: { type: TypeNames & { icon?: string | null }; dedicated: boolean }) {
  const { name } = useTypeText();
  return <StatusChip tone={dedicated ? 'accent' : 'default'}><span className="inline-flex items-center gap-1"><I name={typeIconName(type.icon)} size={12}/>{name(type)}</span></StatusChip>;
}

// "CPU and memory are reserved…" / "this location is not oversold (1:1)": only what the platform really does.
export function Claim({ guarantee, className = 'text-xs text-muted' }: { guarantee: Guarantee | undefined; className?: string }) {
  const t = useTranslations('ServerTypes.claim');
  if (!guarantee) return null;
  return <p className={`flex items-start gap-1.5 ${className}`}><I name="shield-check" size={13} className="mt-0.5 shrink-0"/>{t(guarantee)}</p>;
}
