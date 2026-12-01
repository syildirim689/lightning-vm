// Which server to move when a host or a datastore of a location is over its limits (pure; balance.ts asks it). One move
// at a time, and only where the target stays clearly below the limits afterwards, so that nothing moves back and forth.
export type Limits = { cpu: number; memory: number };
// samples: the loads of the watched minutes, in percent of the host.
export type HostLoad = { moref: string; usable: boolean; cpuTotalMhz: number; memoryTotalMb: number; limits: Limits; samples: { cpu: number; memory: number }[] };
export type StoreLoad = { moref: string; usable: boolean; capacityBytes: number; freeBytes: number; roomBytes: number; limit: number; hosts: string[] };
export type Vm = { id: string; host: string | null; datastore: string | null; cpuMhz: number; memoryMb: number; bytes: number; movable: boolean };
export type Move = { server: string; reason: 'cpu' | 'memory' | 'storage'; source: string; target: string };

const MARGIN = 10; // percent points a target host stays below its limits
const STORE_MARGIN = 5;
const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
const mounts = (d: StoreLoad | undefined, host: string | null) => !d || !d.hosts.length || !host || d.hosts.includes(host);

// Over a limit in every sample of the watched time (a single peak is nothing), and measured at least twice.
export function overloaded(h: Pick<HostLoad, 'samples' | 'limits'>): 'cpu' | 'memory' | null {
  const l = h.limits;
  if (h.samples.length < 2) return null;
  if (h.samples.every((s) => s.memory >= l.memory)) return 'memory';
  return h.samples.every((s) => s.cpu >= l.cpu) ? 'cpu' : null;
}

// What a host is over, given what it was over before: it is free again only clearly below the limit (RELIEF points), so
// that sales do not open and close by the minute. Nothing measured any more: nothing is known, so it stops nobody.
const RELIEF = 5;
export function hostState(h: Pick<HostLoad, 'samples' | 'limits'>, before: 'cpu' | 'memory' | null): 'cpu' | 'memory' | null {
  if (!h.samples.length) return null;
  const now = overloaded(h);
  if (now || !before) return now;
  return avg(h.samples.map((s) => s[before])) > h.limits[before] - RELIEF ? before : null;
}
export const storeOver = (usedPct: number, limit: number, before: boolean) => usedPct >= (before ? limit - RELIEF + 2 : limit);

export function hostMove(hosts: HostLoad[], stores: StoreLoad[], vms: Vm[]): Move | null {
  for (const from of hosts) {
    const reason = overloaded(from), l = from.limits;
    if (!reason) continue;
    const size = (v: Vm) => (reason === 'cpu' ? v.cpuMhz : v.memoryMb);
    // The smallest server that already helps enough, else the biggest there is.
    const total = reason === 'cpu' ? from.cpuTotalMhz : from.memoryTotalMb;
    const excess = ((avg(from.samples.map((s) => s[reason])) - l[reason] + MARGIN) / 100) * total;
    const mine = vms.filter((v) => v.host === from.moref && v.movable && size(v) > 0).sort((a, b) => size(a) - size(b));
    for (const v of [...mine.filter((x) => size(x) >= excess), ...mine.filter((x) => size(x) < excess).reverse()]) {
      const store = stores.find((d) => d.moref === v.datastore);
      if (v.datastore && !store) continue; // a disk outside the location's datastores: who reaches it is not known
      const after = (h: HostLoad) => ({ cpu: avg(h.samples.map((s) => s.cpu)) + (v.cpuMhz / h.cpuTotalMhz) * 100, memory: avg(h.samples.map((s) => s.memory)) + (v.memoryMb / h.memoryTotalMb) * 100 });
      const target = hosts.filter((h) => h.moref !== from.moref && h.usable && h.samples.length > 0 && mounts(store, h.moref))
        .map((h) => ({ h, a: after(h) })).filter(({ h, a }) => a.cpu <= h.limits.cpu - MARGIN && a.memory <= h.limits.memory - MARGIN)
        .sort((x, y) => Math.max(x.a.cpu, x.a.memory) - Math.max(y.a.cpu, y.a.memory))[0];
      if (target) return { server: v.id, reason, source: from.moref, target: target.h.moref };
    }
  }
  return null;
}

export const usedPct = (d: StoreLoad) => (d.capacityBytes > 0 ? ((d.capacityBytes - d.freeBytes) / d.capacityBytes) * 100 : 100);
export function storeMove(stores: StoreLoad[], vms: Vm[]): Move | null {
  for (const from of [...stores].sort((a, b) => usedPct(b) - b.limit - (usedPct(a) - a.limit))) {
    if (usedPct(from) < from.limit) return null;
    const excess = ((usedPct(from) - from.limit + STORE_MARGIN) / 100) * from.capacityBytes;
    const mine = vms.filter((v) => v.datastore === from.moref && v.movable && v.bytes > 0).sort((a, b) => a.bytes - b.bytes);
    for (const v of [...mine.filter((x) => x.bytes >= excess), ...mine.filter((x) => x.bytes < excess).reverse()]) {
      const after = (d: StoreLoad) => ((d.capacityBytes - d.freeBytes + v.bytes) / d.capacityBytes) * 100;
      const target = stores.filter((d) => d.moref !== from.moref && d.usable && d.capacityBytes > 0 && mounts(d, v.host) && d.roomBytes >= v.bytes && after(d) <= d.limit - STORE_MARGIN)
        .sort((a, b) => after(a) - after(b))[0];
      if (target) return { server: v.id, reason: 'storage', source: from.moref, target: target.moref };
    }
  }
  return null;
}
