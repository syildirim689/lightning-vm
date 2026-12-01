// Server names made from a pattern (Settings → Servers), e.g. "{brand}-{location}-vm-[a-z0-9]{6}": a small part of the
// regular expression syntax, read for making names: letters, digits and hyphens as they are, [a-z0-9] classes, \\d, each
// with {n}; {brand}, {location}, {image}, {year} are filled in. Nothing is ever run as a regular expression.
import { randomInt } from 'node:crypto';

// vmLabel: the name a new VM is shown under in vSphere ({name}, {id}; empty: lvm-<id>), given by the worker.
export type Naming = { pattern: string; customerMayChoose: boolean; vmLabel?: string };
type Part = { text: string } | { variable: string } | { chars: string; count: number };
export const namingVariables = ['brand', 'location', 'image', 'year'];
const hostname = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// null: not a pattern (an unknown variable, a character no host name has, an empty or backward range).
export function parsePattern(pattern: string): Part[] | null {
  const parts: Part[] = [];
  let rest = pattern;
  while (rest) {
    let m: RegExpExecArray | null;
    if ((m = /^\{([a-z]+)\}/.exec(rest))) {
      if (!namingVariables.includes(m[1])) return null;
      parts.push({ variable: m[1] });
    } else if ((m = /^(?:\[([a-z0-9-]+)\]|(\\d))(?:\{(\d{1,2})\})?/.exec(rest))) {
      let chars = '';
      const cls = m[2] ? '0-9' : m[1];
      for (let i = 0; i < cls.length; i++) {
        if (cls[i + 1] === '-' && i + 2 < cls.length) {
          const [a, b] = [cls[i], cls[i + 2]];
          if (a === '-' || b === '-' || a > b || /\d/.test(a) !== /\d/.test(b)) return null;
          for (let c = a.charCodeAt(0); c <= b.charCodeAt(0); c++) chars += String.fromCharCode(c);
          i += 2;
        } else chars += cls[i];
      }
      chars = [...new Set(chars)].join('');
      const count = m[3] === undefined ? 1 : Number(m[3]);
      if (!chars || count < 1 || count > 32) return null;
      parts.push({ chars, count });
    } else if ((m = /^[a-z0-9-]+/.exec(rest))) parts.push({ text: m[0] });
    else return null;
    rest = rest.slice(m[0].length);
  }
  return parts.length ? parts : null;
}

// How many different names a pattern can make from the same variables.
export const variety = (parts: Part[]) => parts.reduce((n, p) => ('chars' in p ? n * p.chars.length ** p.count : n), 1);

const turkish: Record<string, string> = { ı: 'i', ğ: 'g', ü: 'u', ş: 's', ö: 'o', ç: 'c' };
export const slug = (v: string, max: number) => v.toLocaleLowerCase('en').replace(/[ığüşöç]/g, (c) => turkish[c]).normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');

// One name; the filled-in parts are shortened so that the random ones are always whole. null: no host name came out.
export function makeName(parts: Part[], vars: Record<string, string>, random: (n: number) => number = randomInt): string | null {
  const fixed = parts.reduce((n, p) => n + ('text' in p ? p.text.length : 'chars' in p ? p.count : 0), 0);
  const filled = parts.filter((p) => 'variable' in p).length;
  const each = filled ? Math.min(24, Math.floor((63 - fixed) / filled)) : 0;
  if (fixed > 63 || (filled && each < 1)) return null;
  const name = parts.map((p) => ('text' in p ? p.text : 'variable' in p ? slug(vars[p.variable] ?? '', each) : Array.from({ length: p.count }, () => p.chars[random(p.chars.length)]).join('')))
    .join('').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  return hostname.test(name) ? name : null;
}

// A name for vSphere: letters, digits, dots, hyphens, underscores and the two variables; with one of them, so that no two
// servers ask for the same, and not the panel's own lvm- names.
export const checkLabel = (v: string) => !v || (v.length <= 60 && /^(?:[A-Za-z0-9._-]|\{name\}|\{id\})+$/.test(v) && /\{(name|id)\}/.test(v) && !/^lvm-/i.test(v));

// The code of what is wrong with a pattern an admin wrote; null: it can be used. Empty: names are typed, as before.
export function checkPattern(pattern: string): string | null {
  if (!pattern) return null;
  const parts = pattern.length <= 120 ? parsePattern(pattern) : null;
  if (!parts || !makeName(parts, { brand: 'b', location: 'l', image: 'i', year: '2026' })) return 'NAME_PATTERN_INVALID';
  return variety(parts) < 10_000 ? 'NAME_PATTERN_NARROW' : null;
}
