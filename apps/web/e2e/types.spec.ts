import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Server types (VPS, VDS, own): the settings tab, the package form, the order page and a dedicated server's claim. Runs
// after app.spec.ts, on the deployment and the catalog that suite has set up. E2E_SHOTS=<directory> keeps screenshots.
test.use({ locale: 'en-US' });

const admin = { email: process.env.E2E_ADMIN_EMAIL ?? 'admin@example.test', password: process.env.E2E_ADMIN_PASSWORD ?? 'e2e admin passphrase 2026' };
const csrf = { 'x-lightning-csrf': '1' };
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
let cookies: Cookies | undefined; // one sign-in for both tests: sign-in is limited per address
async function signInAdmin(page: Page) {
  try { await page.context().addCookies(cookies ?? JSON.parse(readFileSync(join(tmpdir(), 'lightning-e2e-admin-session.json'), 'utf8')) as Cookies); } catch { /* run alone */ }
  if ((await page.request.get('/api/auth/me')).ok()) return;
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel(/E-posta|Email/).fill(admin.email);
  await page.getByLabel(/Parola|Password/).fill(admin.password);
  await page.getByRole('button', { name: /^(Giriş yap|Sign in)$/ }).click();
  await expect(page).toHaveURL(/\/admin$/);
  cookies = await page.context().cookies();
}
// Cards and dialogs fade in, and a colour read half way through a fade is no colour the page has (as in ux2.spec.ts).
async function settle(page: Page) {
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[style*="opacity"]')]
    .filter((e) => { const o = Number(e.style.opacity); return o > 0 && o < 1; }).length
    + document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity).length),
  { timeout: 10_000, message: 'the page stood still' }).toBe(0).catch(() => undefined);
}
async function look(page: Page, name: string) {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), { message: `${name} at ${width} px: no sideways scrolling`, timeout: 5_000 }).toBeLessThanOrEqual(1);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: join(process.env.E2E_SHOTS, `${name}-${width}.png`), fullPage: true, animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await settle(page);
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(' ')} ${JSON.stringify(n.any[0]?.data ?? '')}`).join(', ')}`);
  expect(bad, name).toEqual([]);
}
const getJson = async (page: Page, path: string) => (await page.request.get(`/api${path}`)).json();

test('types: the settings tab lists the built-in types and makes, changes and removes one of your own', async ({ page }) => {
  await signInAdmin(page);
  await page.goto('/admin/settings?tab=types');
  const row = (key: string) => page.getByRole('row').filter({ hasText: key });
  await expect(row('vps')).toContainText('Shared');
  await expect(row('vds')).toContainText('Dedicated');
  await look(page, 'settings-types');

  await page.getByRole('button', { name: 'New type' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Key', { exact: false }).first().fill('e2e-cloud');
  await form.getByLabel('Name (Turkish)').fill('Bulut E2E');
  await form.getByLabel('Name (English)').fill('Cloud E2E');
  await look(page, 'settings-type-form');
  await form.getByRole('button', { name: 'Create type' }).click();
  await expect(row('Cloud E2E')).toContainText('Shared');

  await row('Cloud E2E').getByRole('button', { name: 'Edit Cloud E2E' }).click();
  await page.getByRole('dialog').getByLabel('Name (English)').fill('Cloud E2E 2');
  await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
  await expect(row('Cloud E2E 2')).toBeVisible();

  await row('Cloud E2E 2').getByRole('button', { name: 'Remove Cloud E2E 2' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
  await expect(row('Cloud E2E 2')).toHaveCount(0);
  // A built-in type cannot be removed.
  await expect(row('vds').getByRole('button', { name: /^Remove/ })).toBeDisabled();
});

test('types: a dedicated package is sold on vCenter, the order page offers it by type, and the server claims its reservation once it has been read back', async ({ page }) => {
  test.skip(!process.env.E2E_VCSIM_HOST, 'needs compose.simulator.yaml and E2E_VCSIM_HOST');
  test.setTimeout(300_000);
  await signInAdmin(page);
  const pools = (await getJson(page, '/admin/pools')).pools as { id: string; name: string; guarantee: string | null; reserveCpuPct: number; location?: string | null }[];
  const catalog = await getJson(page, '/catalog') as { packages: { poolIds: string[]; imageIds: string[]; diskGb: number; memoryMb: number; currency?: string }[]; images: { id: string; poolId?: string; poolIds?: string[] }[] };
  const offered = catalog.packages;
  const model = offered.find((x) => pools.some((p) => p.guarantee === 'reserved' && x.poolIds.includes(p.id)));
  expect(model, 'a package sold on a vCenter location (the catalog test of app.spec.ts)').toBeTruthy();
  const poolId = model!.poolIds.find((id) => pools.some((p) => p.id === id && p.guarantee === 'reserved'))!;
  // The simulator's only host is small, and at 4x one dedicated vCPU costs four of the location's: the CPU held back is
  // opened for this test and put back after it.
  const pool = pools.find((p) => p.id === poolId)!;
  const setHeadroom = async (reserveCpuPct: number) => {
    const r = await page.request.put(`/api/admin/pools/${poolId}`, { headers: csrf, data: { ...pool, location: pool.location || undefined, reserveCpuPct } });
    expect(r.status(), await r.text()).toBe(200);
  };
  const undo: (() => Promise<unknown>)[] = []; // also when the test stops half way: the tests after it use the same location
  undo.push(() => setHeadroom(pool.reserveCpuPct));
  await setHeadroom(0);
  try {
  const name = `E2E VDS ${Date.now() % 100_000}`;
  // A package without images of its own sells every image of its locations.
  const image = model!.imageIds[0] ?? catalog.images.find((i) => (i.poolIds ?? [i.poolId]).includes(poolId))?.id ?? catalog.images[0]?.id;
  const made = await page.request.post('/api/admin/packages', { headers: csrf, data: { name, typeKey: 'vds', vcpu: 1, memoryMb: 512, diskGb: model!.diskGb,
    priceMonthly: '50', currency: model!.currency ?? 'TRY', poolIds: [poolId], imageIds: model!.imageIds } });
  expect(made.status(), await made.text()).toBe(201);
  const packageId = (await made.json() as { id: string }).id;
  undo.unshift(() => page.request.delete(`/api/admin/packages/${packageId}`, { headers: csrf }));

  await page.goto('/admin/catalog');
  await look(page, 'catalog');
  await page.goto('/order');
  const types = page.getByRole('radiogroup').filter({ has: page.getByRole('radio', { name: 'VDS' }) }).first();
  await expect(types).toBeVisible();
  await types.getByRole('radio', { name: 'VPS' }).click();
  await page.keyboard.press('ArrowRight');
  await expect(types.getByRole('radio', { name: 'VDS' })).toBeFocused();
  await expect(types.getByRole('radio', { name: 'VDS' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText(name).first()).toBeVisible();
  await expect(page.getByText('vCPUs run on shared physical cores')).toHaveCount(0);
  await look(page, 'order-vds');

  const keys = (await getJson(page, '/ssh-keys')).keys as { id: string }[];
  const sshKey = keys[0]?.id ?? (await (await page.request.post('/api/ssh-keys', { headers: csrf,
    data: { name: 'e2e-types', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMa0iBTtZu9kbSNXzg5M6pZ1rn8F1143iWq3JIcGimfn e2e' } })).json() as { id: string }).id;
  const ordered = await page.request.post('/api/servers', { headers: { ...csrf, 'idempotency-key': `e2e-types-${Date.now()}` },
    data: { type: 'package', poolId, packageId, imageId: image, name: 'e2e-vds', sshKeyIds: [sshKey] } });
  expect(ordered.status(), await ordered.text()).toBe(202);
  const id = (await ordered.json() as { serverId: string }).serverId;
  undo.unshift(async () => {
    await page.request.delete(`/api/servers/${id}`, { headers: { ...csrf, 'idempotency-key': `e2e-types-undo-${Date.now()}` }, data: { confirm: 'e2e-vds', now: true } });
  });
  const server = async () => (await getJson(page, `/servers/${id}`)).server as { state: string; guarantee: string | null; guaranteePending: boolean };
  // The page while it is built, held at one moment (the simulator's copy takes seconds): the figure, the steps and what is
  // needed next, without the sections that make no sense yet. An operation from before there was a step log renders too.
  const real = await getJson(page, `/servers/${id}`) as { server: object; operations: object[] };
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  for (const log of [{ progress: 43, steps: [{ step: 'clone', at: at(58) }] }, {}]) {
    await page.route(`**/api/servers/${id}`, (route) => route.fulfill({ json: { ...real, server: { ...real.server, state: 'provisioning' },
      operations: [{ ...real.operations[0], progress: null, steps: [], kind: 'create', status: 'running', step: 'clone', attempts: 1, errorCode: null, createdAt: at(60), startedAt: at(59), finishedAt: null, ...log }] } }));
    await page.goto(`/servers/${id}`);
    const view = page.locator('[data-build-view="running"]');
    await expect(view).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('e2e-vds');
    await expect(view.getByRole('list', { name: 'Steps', exact: true }).locator('[aria-current="step"]')).toContainText('Disk copy from the image');
    const percent = Number(await view.getByRole('progressbar', { name: 'Build progress' }).getAttribute('aria-valuenow'));
    expect(percent).toBeGreaterThan(0);
    expect(percent).toBeLessThanOrEqual(95);
    if (log.progress) await expect(view.getByRole('progressbar', { name: 'Disk copy' })).toHaveAttribute('aria-valuenow', '43');
    await expect(view.getByText(/^ssh root@/)).toBeVisible();
    await expect(page.getByText('Reinstall', { exact: true })).toHaveCount(0);
    await look(page, log.progress ? 'server-building' : 'server-building-old-row');
    await page.unroute(`**/api/servers/${id}`);
  }
  // The simulator's clone drops the reservation: the worker has to notice, set it again and read it back.
  await expect.poll(async () => (await server()).state, { timeout: 180_000, intervals: [2_000] }).toBe('ready');
  expect(await server()).toMatchObject({ guarantee: 'reserved', guaranteePending: false });
  await page.goto(`/servers/${id}`);
  await expect(page.getByText(/reserved for this server on the hypervisor/).first()).toBeVisible();
  await look(page, 'server-vds');
  for (const [path, shot] of [['/', 'servers'], ['/admin/servers', 'admin-servers']] as const) {
    await page.goto(path);
    await expect(page.getByText('e2e-vds').filter({ visible: true }).first()).toBeVisible();
    await look(page, shot);
  }
  // Gone at once, so that the tests after this one find the location as it was: no grace period.
  const asked = await page.request.delete(`/api/servers/${id}`, { headers: { ...csrf, 'idempotency-key': `e2e-types-del-${Date.now()}` }, data: { confirm: 'e2e-vds', now: true } });
  expect(asked.status(), await asked.text()).toBe(202);
  await expect.poll(async () => (await page.request.get(`/api/servers/${id}`)).status() === 404 || (await server()).state === 'deleted', { timeout: 120_000, intervals: [2_000] }).toBe(true);
  } finally {
    for (const step of undo) await step();
  }
});

test('keys: the account page makes an SSH key in the browser, saves its private half and adds the public half', async ({ page }) => {
  await signInAdmin(page);
  const list = async () => (await getJson(page, '/ssh-keys')).keys as { id: string; name: string }[];
  const before = (await list()).map((k) => k.id);
  await page.goto('/account?tab=keys');
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST') sent.push(r.postData() ?? ''); });
  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Make a new key' }).click();
  const file = await saved;
  try {
    expect(file.suggestedFilename()).toMatch(/^lightning.*\.key$/);
    expect(readFileSync(await file.path(), 'utf8')).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+-----END OPENSSH PRIVATE KEY-----\n$/);
    await expect(page.getByText(/Your private key was saved as/)).toBeVisible();
    await expect.poll(async () => (await list()).length).toBe(before.length + 1);
    expect(sent.join('\n')).not.toContain('PRIVATE KEY');
    await look(page, 'account-keys');
  } finally {
    for (const k of await list()) if (!before.includes(k.id)) await page.request.delete(`/api/ssh-keys/${k.id}`, { headers: csrf });
  }
});
