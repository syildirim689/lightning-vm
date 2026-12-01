// Operating system images for a standalone ESXi, which has no templates: the panel downloads a publisher's cloud image and
// puts it on the host as a powered-off VM of its own ("lvm-img-<id>"); servers copy its disk (services/vmware/esxi.go).
// Only this list can be downloaded: no address is taken from the request.
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { Queue } from 'bullmq';
import { audit, type AuthedRequest } from './auth';
import { capabilitiesOf } from './capacity';
import { pool, redis } from './db';
import { apiError } from './errors';
import { Can, PermissionGuard } from './rbac';

const ubuntu = (name: string, code: string) => ({ key: `ubuntu-${code}`, name, url: `https://cloud-images.ubuntu.com/${code}/current/${code}-server-cloudimg-amd64.ova`, sums: `https://cloud-images.ubuntu.com/${code}/current/SHA256SUMS` });
export const imagePresets = [ubuntu('Ubuntu 24.04 LTS', 'noble'), ubuntu('Ubuntu 22.04 LTS', 'jammy')];
const queue = new Queue('isos', { connection: redis });

@Controller('admin/image-imports') @UseGuards(PermissionGuard)
export class ImageImportsController {
  @Get() @Can('catalog.view', 'catalog.manage')
  async list() {
    const { rows: pools } = await pool.query(`SELECT p.id, p.name, c.kind, c.operations FROM resource_pools p JOIN vmware_connections c ON c.id = p.connection_id WHERE c.kind = 'esxi' ORDER BY p.name`);
    const { rows: imports } = await pool.query(`SELECT i.id, i.name, p.name AS "poolName", i.size_bytes::float8 AS "sizeBytes", i.copied_bytes::float8 AS "copiedBytes", i.state, i.error
      FROM image_imports i JOIN resource_pools p ON p.id = i.pool_id WHERE i.state <> 'ready' ORDER BY i.created_at`);
    return { presets: imagePresets.map(({ key, name }) => ({ key, name })), imports,
      pools: pools.filter((p) => capabilitiesOf(p.kind, p.operations).create).map(({ id, name }) => ({ id, name })) };
  }

  @Post() @HttpCode(202) @Can('catalog.manage')
  async start(@Req() req: AuthedRequest, @Body() body: Record<string, unknown>) {
    const preset = imagePresets.find((p) => p.key === body?.preset);
    if (!preset) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { preset: 'INVALID_VALUE' });
    const { rows: [p] } = await pool.query('SELECT p.id, c.kind, c.operations FROM resource_pools p JOIN vmware_connections c ON c.id = p.connection_id WHERE p.id = $1', [String(body.poolId ?? '')]).catch(() => ({ rows: [] }));
    if (!p) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { poolId: 'INVALID_VALUE' });
    if (p.kind !== 'esxi') throw apiError(409, 'PLATFORM_NOT_SUPPORTED', 'Other platforms use their own templates');
    if (!capabilitiesOf(p.kind, p.operations).create) throw apiError(409, 'PROVISIONING_NOT_SUPPORTED', 'This location cannot create servers');
    const { rows: [i] } = await pool.query(`INSERT INTO image_imports (pool_id, name, preset, url, sums_url) SELECT $1::uuid, $2::text, $3::text, $4::text, $5::text
      WHERE NOT EXISTS (SELECT 1 FROM image_imports WHERE pool_id = $1::uuid AND preset = $3::text AND state = 'copying') RETURNING id`, [p.id, preset.name, preset.key, preset.url, preset.sums]);
    if (!i) throw apiError(409, 'IN_USE', 'This image is being downloaded already');
    await queue.add('image', { importId: i.id }, { attempts: 1, jobId: `image-${i.id}`, removeOnComplete: true, removeOnFail: 100 });
    await audit(req, 'catalog.image_import_started', 'success', req.user.id, { id: i.id, preset: preset.key, poolId: p.id });
    return { id: i.id };
  }

  // Dismisses a failed download or stops a running one (the worker notices at its next progress update).
  @Delete(':id') @HttpCode(204) @Can('catalog.manage')
  async remove(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const { rowCount } = await pool.query("DELETE FROM image_imports WHERE id = $1 AND state <> 'ready'", [id]);
    if (!rowCount) throw apiError(404, 'NOT_FOUND', 'Unknown import');
    await audit(req, 'catalog.image_import_removed', 'success', req.user.id, { id });
  }
}
