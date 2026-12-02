// Capacity arithmetic for one resource pool. Every figure is shown separately so that "physical",
// "kept back", "offered", "reserved" and "really used" are never confused.

export type PoolSettings = {
  cpu_overcommit: number; memory_overcommit: number; storage_overcommit: number;
  reserve_cpu_pct: number; reserve_memory_pct: number; reserve_storage_pct: number;
};
export type Host = { cpu_cores: number | null; memory_bytes: number | string | null };
export type Datastore = { capacity_bytes: number | string; free_bytes: number | string; uncommitted_bytes: number | string };
export type Vm = { cpu: number | null; memory_mb: number | null; committed_bytes: number | string | null; template: boolean };
export type Reserved = { vcpu: number; memoryMb: number; diskGb: number };

const GiB = 1024 ** 3;
const n = (v: number | string | null | undefined) => Number(v ?? 0);

// reserved: in offered units, a dedicated server with its weight (costOf); dedicated: those servers' own sizes.
export function poolCapacity(p: PoolSettings, hosts: Host[], datastores: Datastore[], vms: Vm[], reserved: Reserved, dedicated: { vcpu: number; memoryMb: number } = { vcpu: 0, memoryMb: 0 }, ownBytes = 0) {
  // vCPUs are counted against physical cores (not hyper-threads); CPU overcommit applies on top.
  const physical = {
    cores: hosts.reduce((s, h) => s + n(h.cpu_cores), 0),
    memoryMb: Math.floor(hosts.reduce((s, h) => s + n(h.memory_bytes), 0) / 1024 ** 2),
    storageGb: Math.floor(datastores.reduce((s, d) => s + n(d.capacity_bytes), 0) / GiB),
  };
  const headroom = {
    cores: Math.ceil((physical.cores * p.reserve_cpu_pct) / 100),
    memoryMb: Math.ceil((physical.memoryMb * p.reserve_memory_pct) / 100),
    storageGb: Math.ceil((physical.storageGb * p.reserve_storage_pct) / 100),
  };
  const offered = {
    vcpu: Math.floor((physical.cores - headroom.cores) * p.cpu_overcommit),
    memoryMb: Math.floor((physical.memoryMb - headroom.memoryMb) * p.memory_overcommit),
    storageGb: Math.floor((physical.storageGb - headroom.storageGb) * p.storage_overcommit),
  };
  const live = vms.filter((v) => !v.template);
  // What already runs there, whoever created it, plus thin disks that may still grow.
  const used = {
    vcpu: live.reduce((s, v) => s + n(v.cpu), 0),
    memoryMb: live.reduce((s, v) => s + n(v.memory_mb), 0),
    storageWrittenGb: Math.ceil(datastores.reduce((s, d) => s + n(d.capacity_bytes) - n(d.free_bytes), 0) / GiB),
    storageProvisionedGb: Math.ceil(datastores.reduce((s, d) => s + n(d.capacity_bytes) - n(d.free_bytes) + n(d.uncommitted_bytes), 0) / GiB),
  };
  const available = {
    vcpu: Math.max(0, offered.vcpu - used.vcpu - reserved.vcpu),
    memoryMb: Math.max(0, offered.memoryMb - used.memoryMb - reserved.memoryMb),
    storageGb: Math.max(0, offered.storageGb - Math.max(0, used.storageProvisionedGb - Math.floor(ownBytes / GiB)) - reserved.diskGb),
  };
  // Thin provisioning can promise more than exists; real free space must still cover the headroom.
  const realFreeGb = Math.floor(datastores.reduce((s, d) => s + n(d.free_bytes), 0) / GiB);
  const warnings = [
    ...(realFreeGb < headroom.storageGb ? ['STORAGE_FREE_BELOW_HEADROOM'] : []),
    ...(used.storageProvisionedGb > physical.storageGb ? ['STORAGE_OVERPROVISIONED'] : []),
    ...(used.memoryMb > physical.memoryMb ? ['MEMORY_OVERCOMMITTED'] : []),
  ];
  return { physical, headroom, offered, used, reserved, dedicated, available, realFreeGb, warnings };
}

export type CustomRule = {
  cpu_min: number; cpu_max: number; cpu_step: number;
  memory_min_mb: number; memory_max_mb: number; memory_step_mb: number;
  disk_min_gb: number; disk_max_gb: number; disk_step_gb: number;
  min_memory_mb_per_vcpu: number; max_memory_mb_per_vcpu: number;
};
export type Shape = { vcpu: number; memoryMb: number; diskGb: number };

// Field codes for a custom server shape; empty when the rule allows it.
export function checkCustom(rule: CustomRule, s: Shape): Record<string, string> {
  const fields: Record<string, string> = {};
  const check = (name: keyof Shape, value: number, min: number, max: number, step: number) => {
    if (!Number.isInteger(value) || value < min || value > max) fields[name] = 'OUT_OF_RANGE';
    else if ((value - min) % step !== 0) fields[name] = 'INVALID_STEP';
  };
  check('vcpu', s.vcpu, rule.cpu_min, rule.cpu_max, rule.cpu_step);
  check('memoryMb', s.memoryMb, rule.memory_min_mb, rule.memory_max_mb, rule.memory_step_mb);
  check('diskGb', s.diskGb, rule.disk_min_gb, rule.disk_max_gb, rule.disk_step_gb);
  if (!fields.vcpu && !fields.memoryMb) {
    const perCpu = s.memoryMb / s.vcpu;
    if (perCpu < rule.min_memory_mb_per_vcpu || perCpu > rule.max_memory_mb_per_vcpu) fields.memoryMb = 'RATIO_NOT_ALLOWED';
  }
  return fields;
}

// Server types (server-types.ts). Where a dedicated server's guarantee holds: 'reserved' on a platform whose adapter sets
// a hypervisor reservation, whatever is oversold around it; 'unshared' elsewhere, only in a location that oversells
// neither CPU nor memory and shares its hosts with no other location; null: not sold there.
export const typeIcons = ['server', 'cpu', 'cloud', 'gamepad-2', 'hard-drive', 'zap', 'layers', 'rocket', 'boxes', 'database'];
export const reservingKinds = ['vcenter', 'hyperv'];
export type Guarantee = 'reserved' | 'unshared' | null;
export type Ratios = { cpu_overcommit: number; memory_overcommit: number };
export function guaranteeOf(kind: string, p: Ratios, sharesCompute: boolean): Guarantee {
  if (reservingKinds.includes(kind)) return 'reserved';
  if (kind === 'esxi') return null; // servers there are shared ones: nothing is reserved for them
  return p.cpu_overcommit === 1 && p.memory_overcommit === 1 && !sharesCompute ? 'unshared' : null;
}
// What a server takes of the pool's offered (oversold) units: a dedicated one its size times the ratios, so that it is
// counted 1:1 against the hardware. The ratios have two decimals; the product is made in hundredths, so that it rounds
// up exactly as PostgreSQL's numeric does in reservedFor (10 x 1.1 is 11, not 12).
export function costOf(s: Shape, dedicated: boolean, p: Ratios): Shape {
  if (!dedicated) return s;
  const times = (v: number, ratio: number) => Math.ceil((v * Math.round(ratio * 100)) / 100);
  return { vcpu: times(s.vcpu, p.cpu_overcommit), memoryMb: times(s.memoryMb, p.memory_overcommit), diskGb: s.diskGb };
}
export function fits(available: { vcpu: number; memoryMb: number; storageGb: number }, cost: Shape): boolean {
  return cost.vcpu <= available.vcpu && cost.memoryMb <= available.memoryMb && cost.diskGb <= available.storageGb;
}

export type Limits = { max_servers: number | null; max_vcpu: number | null; max_memory_mb: number | null; max_disk_gb: number | null };
export type Usage = { servers: number; vcpu: number; memoryMb: number; diskGb: number };

// Quota fields that one more server of this shape would exceed. NULL limits are unlimited.
export function exceededQuota(limits: Limits, usage: Usage, s: Shape): string[] {
  const over: string[] = [];
  if (limits.max_servers !== null && usage.servers + 1 > limits.max_servers) over.push('servers');
  if (limits.max_vcpu !== null && usage.vcpu + s.vcpu > limits.max_vcpu) over.push('vcpu');
  if (limits.max_memory_mb !== null && usage.memoryMb + s.memoryMb > limits.max_memory_mb) over.push('memoryMb');
  if (limits.max_disk_gb !== null && usage.diskGb + s.diskGb > limits.max_disk_gb) over.push('diskGb');
  return over;
}

// What a location's platform can do beyond the basics, for the panel to hide what would only fail: from the connection's
// kind and the operations discovery stored for its service account. The console and firewalls depend on privileges
// (firewalls also on vCenter with a distributed switch); moving a server and saving it as an image need vCenter; backups
// and ISOs work on any VMware connection. The other adapters answer PLATFORM_NOT_SUPPORTED to all of these (their `later` lists).
// create: whether a server can be made here at all: the adapter copies a template (on a standalone ESXi the disk of an
// image the panel imported) for the stored account. Servers that are there already are managed all the same.
// copy: whether a server can be copied into a new one; a standalone ESXi copies only images.
// metrics: whether the adapter returns performance samples (the charts); the others answer with none.
export type Capabilities = { create: boolean; copy: boolean; console: boolean; firewall: boolean; migrate: boolean; image: boolean; backup: boolean; iso: boolean; metrics: boolean };
// Platforms whose adapter cannot measure a server's CPU (it reported 0): nothing is concluded about idle or oversized servers there.
export const noCpuKinds = ['xcpng', 'ovirt', 'libvirt', 'incus'];
const creatingKinds = ['vcenter', 'esxi', 'proxmox', 'xcpng', 'ovirt', 'hyperv', 'libvirt', 'incus'];
export function capabilitiesOf(kind: string, operations: Record<string, boolean> | null | undefined): Capabilities {
  const vmware = kind === 'vcenter' || kind === 'esxi';
  const create = creatingKinds.includes(kind) && !!operations?.cloneFromImage;
  return { create, copy: create && kind !== 'esxi', console: (vmware && !!operations?.console) || kind === 'proxmox', firewall: vmware && !!operations?.firewall, migrate: kind === 'vcenter', image: kind === 'vcenter', backup: vmware, iso: vmware,
    metrics: vmware || kind === 'proxmox' };
}
