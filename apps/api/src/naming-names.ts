// A free name from the admin's pattern (naming.ts; the location's own one, else the panel's), not used by any server there is.
import { pool } from './db';
import { makeName, parsePattern } from './naming';
import { getSettings } from './settings-store';

export async function nameFor(poolId: unknown, imageId?: unknown): Promise<string | null> {
  const { rows: [own] } = await pool.query('SELECT name_pattern FROM resource_pools WHERE id = $1', [poolId]).catch(() => ({ rows: [] }));
  const pattern = own?.name_pattern || (await getSettings('servers')).naming?.pattern;
  const parts = pattern ? parsePattern(pattern) : null;
  if (!parts) return null;
  const { rows: [p] } = await pool.query(`SELECT COALESCE(NULLIF(l.city, ''), l.name, NULLIF(p.location, ''), p.name) AS location FROM resource_pools p LEFT JOIN locations l ON l.id = p.location_id WHERE p.id = $1`, [poolId]).catch(() => ({ rows: [] }));
  const { rows: [i] } = await pool.query('SELECT name FROM os_images WHERE id = $1', [imageId ?? null]).catch(() => ({ rows: [] }));
  const vars = { brand: (await getSettings('branding')).name, location: p?.location ?? '', image: i?.name ?? '', year: String(new Date().getFullYear()) };
  for (let n = 0; n < 20; n++) {
    const name = makeName(parts, vars);
    if (name && !(await pool.query("SELECT 1 FROM servers WHERE name = $1 AND state <> 'deleted'", [name])).rowCount) return name;
  }
  return null;
}
