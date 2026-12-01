// Server types: what an offer is called (VPS, VDS, the operator's own) and whether it is dedicated (counted 1:1 and
// sold only where the guarantee holds, capacity.ts guaranteeOf). Packages and custom rules name one (catalog.ts); a
// server keeps the one it was ordered with.
import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { pool } from './db';
import { apiError } from './errors';
import { audit, type AuthedRequest } from './auth';
import { Can, PermissionGuard } from './rbac';
import { forgetSettings, getSettings, saveSettings } from './settings-store';
import { typeIcons } from './capacity';
import { defaultType, Fields, inTransaction, typeColumns } from './catalog';

type Input = Record<string, unknown>;

function readType(body: Input, creating: boolean) {
  const f = new Fields(body);
  const key = typeof body.key === 'string' ? body.key : '';
  if (creating && !/^[a-z][a-z0-9-]{1,23}$/.test(key)) f.errors.key = 'INVALID_VALUE';
  const description = (name: string) => {
    const v = body[name] ?? '';
    if (typeof v !== 'string' || v.trim().length > 300) { f.errors[name] = 'INVALID_VALUE'; return ''; }
    return v.trim();
  };
  const icon = body.icon === undefined ? 'server' : String(body.icon);
  if (!typeIcons.includes(icon)) f.errors.icon = 'INVALID_VALUE';
  // Left out: shared on a new type, as it is on an existing one.
  const guarantee = body.guarantee === undefined ? null : String(body.guarantee);
  if (guarantee !== null && guarantee !== 'shared' && guarantee !== 'dedicated') f.errors.guarantee = 'INVALID_VALUE';
  const v = { key, nameTr: f.text('nameTr', 40), nameEn: f.text('nameEn', 40), descriptionTr: description('descriptionTr'), descriptionEn: description('descriptionEn'),
    guarantee, icon, sort: f.int('sort', 0, 10000, 0), active: body.active !== false };
  f.done();
  return v;
}

// Anything that names the type, deleted servers too. Where it decides (referenced), the type's row is locked FOR UPDATE by the caller: nothing can
// start to refer to it meanwhile (the foreign keys wait for that lock).
const inUse = (key: string) => `(EXISTS (SELECT 1 FROM packages WHERE type_key = ${key}) OR EXISTS (SELECT 1 FROM custom_rules WHERE type_key = ${key}) OR EXISTS (SELECT 1 FROM servers WHERE type_key = ${key}))`;
const referenced = async (client: PoolClient, key: string) => (await client.query(`SELECT ${inUse('$1')} AS used`, [key])).rows[0].used as boolean;
const locked = async (client: PoolClient, key: string) => {
  const { rows: [t] } = await client.query('SELECT guarantee, builtin FROM server_types WHERE key = $1 FOR UPDATE', [key]);
  if (!t) throw apiError(404, 'NOT_FOUND', 'Unknown server type');
  return t as { guarantee: string; builtin: boolean };
};

@Controller('admin') @UseGuards(PermissionGuard)
export class ServerTypesController {
  // packages, servers: how many are of this type now (servers: not deleted). inUse: whether anything names it
  // (referenced), so that it cannot be deleted and its guarantee cannot change.
  @Get('server-types') @Can('catalog.view', 'catalog.manage', 'settings.view', 'settings.manage')
  async list() {
    const { rows } = await pool.query(`SELECT ${typeColumns}, t.builtin, (SELECT count(*)::int FROM packages p WHERE p.type_key = t.key) AS packages,
      (SELECT count(*)::int FROM servers s WHERE s.type_key = t.key AND s.state <> 'deleted') AS servers, ${inUse('t.key')} AS "inUse" FROM server_types t ORDER BY t.sort, t.key`);
    const { defaultKey, showOnOrder } = await getSettings('serverTypes');
    return { types: rows, icons: typeIcons, settings: { defaultKey, showOnOrder } };
  }

  @Post('server-types') @HttpCode(201) @Can('catalog.manage', 'settings.manage')
  async create(@Req() req: AuthedRequest, @Body() body: Input) {
    const v = readType(body ?? {}, true);
    const guarantee = v.guarantee ?? 'shared';
    const { rowCount } = await pool.query(`INSERT INTO server_types (key, name_tr, name_en, description_tr, description_en, guarantee, icon, sort, active)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (key) DO NOTHING`, [v.key, v.nameTr, v.nameEn, v.descriptionTr, v.descriptionEn, guarantee, v.icon, v.sort, v.active]);
    if (!rowCount) throw apiError(409, 'VALIDATION_FAILED', 'Duplicate', { key: 'NAME_TAKEN' });
    await audit(req, 'catalog.type_created', 'success', req.user.id, { key: v.key, guarantee });
    return { key: v.key };
  }

  // Same fields as a new type, without the key.
  @Put('server-types/:key') @Can('catalog.manage', 'settings.manage')
  async update(@Req() req: AuthedRequest, @Param('key') key: string, @Body() body: Input) {
    const v = readType(body ?? {}, false);
    await inTransaction(async (client) => {
      const t = await locked(client, key);
      if (!v.active && key === await defaultType(client)) throw apiError(400, 'VALIDATION_FAILED', 'The default type stays active', { active: 'TYPE_IS_DEFAULT' });
      if (v.guarantee && v.guarantee !== t.guarantee) {
        // Imports and the servers of data centers carry the default and the built-in type without being dedicated.
        if (t.builtin) throw apiError(400, 'VALIDATION_FAILED', 'Built in', { guarantee: 'TYPE_BUILTIN' });
        if (key === await defaultType(client)) throw apiError(400, 'VALIDATION_FAILED', 'The default type stays shared', { guarantee: 'TYPE_IS_DEFAULT' });
        if (await referenced(client, key)) throw apiError(400, 'VALIDATION_FAILED', 'In use', { guarantee: 'GUARANTEE_IN_USE' });
      }
      await client.query(`UPDATE server_types SET name_tr=$2, name_en=$3, description_tr=$4, description_en=$5, guarantee=COALESCE($6, guarantee), icon=$7, sort=$8, active=$9, updated_at=now()
        WHERE key=$1`, [key, v.nameTr, v.nameEn, v.descriptionTr, v.descriptionEn, v.guarantee, v.icon, v.sort, v.active]);
    });
    await audit(req, 'catalog.type_updated', 'success', req.user.id, { key, active: v.active });
    return { key };
  }

  @Delete('server-types/:key') @HttpCode(204) @Can('catalog.manage', 'settings.manage')
  async remove(@Req() req: AuthedRequest, @Param('key') key: string) {
    await inTransaction(async (client) => {
      const t = await locked(client, key);
      if (t.builtin) throw apiError(400, 'VALIDATION_FAILED', 'Built in', { key: 'TYPE_BUILTIN' });
      if (key === await defaultType(client)) throw apiError(400, 'VALIDATION_FAILED', 'The default type', { key: 'TYPE_IS_DEFAULT' });
      if (await referenced(client, key)) throw apiError(409, 'IN_USE', 'Still referenced by other records');
      await client.query('DELETE FROM server_types WHERE key = $1', [key]);
    });
    await audit(req, 'catalog.type_deleted', 'success', req.user.id, { key });
  }

  // Saved while the type's row is held, so it cannot be deactivated or deleted between the check and the save.
  @Put('settings/server-types') @Can('settings.manage')
  async saveDefaults(@Req() req: AuthedRequest, @Body() body: Input) {
    const value = { defaultKey: String(body?.defaultKey ?? ''), showOnOrder: body?.showOnOrder === true };
    await inTransaction(async (client) => {
      const { rows: [t] } = await client.query('SELECT guarantee FROM server_types WHERE key = $1 AND active FOR SHARE', [value.defaultKey]);
      if (!t) throw apiError(400, 'VALIDATION_FAILED', 'Unknown type', { defaultKey: 'NOT_AVAILABLE' });
      if (t.guarantee === 'dedicated') throw apiError(400, 'VALIDATION_FAILED', 'The default type is a shared one', { defaultKey: 'INVALID_VALUE' });
      await saveSettings('serverTypes', value, client);
    });
    forgetSettings('serverTypes');
    await audit(req, 'settings.server_types', 'success', req.user.id, value);
    return value;
  }
}
