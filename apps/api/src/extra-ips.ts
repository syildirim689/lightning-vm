// Extra IPv4 on a running server (migration 097). The address comes from the IP pool of the server's primary address
// (one subnet, one gateway in the guest), up to the location's "extra IPv4 per server". The server's monthly price
// grows by the location's price for one address and the rest of the period is invoiced like an extra disk; giving the
// address back lowers the price from now (nothing is refunded), puts it in its pool's quarantine and removes its PTR.
// The guest learns its addresses from cloud-init: on VMware the panel writes them by a restart (network_apply);
// elsewhere the customer adds them inside the server (the page shows how).
import { Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { isIP } from 'node:net';
import { audit, SessionGuard, type AuthedRequest } from './auth';
import { billResize, resizeCharge } from './billing';
import { hourlyOf } from './billing-rules';
import { pool } from './db';
import { apiError } from './errors';
import { Can } from './rbac';
import { rdnsQueue } from './rdns';
import { discounted, resellerOf } from './reseller';
import { customerMay, findServer, hashOf, idempotencyKey, ownerWrite, refuseBilledElsewhere, replay, repriced, startOperation } from './servers';

const rdns = (data: object) => rdnsQueue.add('rdns', data, { attempts: 5, backoff: { type: 'exponential', delay: 10_000 }, removeOnComplete: true, removeOnFail: 100 }).catch(() => undefined);

// Where the panel can write the addresses into the guest itself: a Linux image with cloud-init on vCenter or ESXi.
async function placeOf(serverId: string) {
  const { rows: [w] } = await pool.query(`SELECT i.family, i.cloud_init, c.kind, p.extra_ipv4_max AS max, p.extra_ipv4_price::text AS price
    FROM servers s JOIN resource_pools p ON p.id = s.pool_id LEFT JOIN os_images i ON i.id = s.image_id LEFT JOIN vmware_connections c ON c.id = p.connection_id WHERE s.id = $1`, [serverId]);
  return { max: Number(w?.max ?? 0), price: String(w?.price ?? '0'), family: w?.family as string | undefined,
    applyInGuest: w?.family === 'linux' && !!w?.cloud_init && ['vcenter', 'esxi'].includes(w?.kind) };
}

async function priceFor(ownerId: string, raw: string) {
  const reseller = await resellerOf(ownerId);
  return { reseller, price: reseller ? discounted(raw, reseller.discountPct) : (Math.round(Number(raw) * 100) / 100).toFixed(2) };
}

@Controller('servers/:id') @UseGuards(SessionGuard)
export class ExtraIpsController {
  // What adding one would cost and whether the panel can write it into the server.
  @Get('ips/offer')
  async offer(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const s = await findServer(req, id);
    const place = await placeOf(id);
    const { rows: [n] } = await pool.query("SELECT count(*)::int AS used FROM ip_allocations WHERE server_id = $1 AND kind = 'extra'", [id]);
    const { price } = await priceFor(s.owner_id, place.price);
    const { rows: [net] } = await pool.query("SELECT masklen(ip.cidr) AS prefix FROM ip_allocations a JOIN ip_pools ip ON ip.id = a.ip_pool_id WHERE a.server_id = $1 AND a.kind = 'primary'", [id]);
    const sold = place.max > 0 && !s.vdc_id && !s.external_source;
    return { sold, max: place.max, used: n.used, priceMonthly: price, currency: String(s.currency).trim(), applyInGuest: place.applyInGuest, family: place.family ?? null, prefix: net?.prefix ?? null };
  }

  @Post('ips') @HttpCode(201) @Can('server.resize')
  async add(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const s = await findServer(req, id, true);
    refuseBilledElsewhere(req, s); // nobody would bill the address
    await customerMay(req, 'resize');
    if (s.state !== 'ready' || !s.vm_moref) throw apiError(409, 'INVALID_SERVER_STATE', 'Not possible in this state');
    if (s.vdc_id) throw apiError(409, 'VDC_SERVER', 'Change the virtual data center instead');
    const place = await placeOf(id);
    if (place.max <= 0) throw apiError(409, 'EXTRA_IPV4_NOT_SOLD', 'This location does not sell extra IPv4');
    const { reseller, price } = await priceFor(s.owner_id, place.price);
    // Under the owner's lock (two requests of one account) and the IP pool's (two accounts asking at the same moment):
    // the count, the free address and the price in one transaction.
    const added = await ownerWrite(s, async (db) => {
      const { rows: [primary] } = await db.query("SELECT ip_pool_id FROM ip_allocations WHERE server_id = $1 AND kind = 'primary'", [id]);
      if (!primary) throw apiError(409, 'INVALID_SERVER_STATE', 'The server has no primary address');
      await db.query("SELECT pg_advisory_xact_lock(hashtext('ip_pool:' || $1::text))", [primary.ip_pool_id]);
      const { rows: [n] } = await db.query("SELECT count(*)::int AS used FROM ip_allocations WHERE server_id = $1 AND kind = 'extra'", [id]);
      if (n.used >= place.max) throw apiError(409, 'IP_LIMIT', 'This server has as many extra addresses as the location allows');
      const { rows: [free] } = await db.query(`SELECT host(i.range_start + g) AS address FROM ip_pools i, generate_series(0::bigint, i.range_end - i.range_start) g
        WHERE i.id = $1 AND (i.range_start + g) <> ALL(i.excluded) AND (i.range_start + g) <> i.gateway
          AND NOT EXISTS (SELECT 1 FROM ip_allocations a WHERE a.address = i.range_start + g)
          AND NOT EXISTS (SELECT 1 FROM ip_quarantine q WHERE q.address = i.range_start + g AND q.available_at > now())
        ORDER BY g LIMIT 1`, [primary.ip_pool_id]);
      if (!free) throw apiError(409, 'IP_EXHAUSTED', 'No free IP address in this location');
      await db.query("INSERT INTO ip_allocations (ip_pool_id, address, server_id, kind, price_monthly) VALUES ($1, $2, $3, 'extra', $4)", [primary.ip_pool_id, free.address, id, price]);
      const { rows: [before] } = await db.query('SELECT price_monthly::text AS p FROM servers WHERE id = $1', [id]);
      const { rows: [after] } = await db.query(`UPDATE servers SET extra_ipv4 = extra_ipv4 + 1, price_monthly = price_monthly + $2,
        price_hourly = CASE WHEN billing_mode = 'hourly' AND price_hourly IS NOT NULL THEN price_hourly + $3::numeric ELSE price_hourly END, updated_at = now()
        WHERE id = $1 RETURNING price_monthly::text AS p`, [id, price, hourlyOf(price)]);
      return { address: free.address as string, before: before.p as string, after: after.p as string };
    }, true).catch((err) => {
      if (err?.code === '23505') throw apiError(409, 'IP_EXHAUSTED', 'The address was taken meanwhile; ask again');
      throw err;
    });
    await repriced(id);
    // The rest of the period, as for an extra disk. The address is the customer's from now even if the invoice could not be made.
    let invoiceId: string | null = null;
    const charge = await resizeCharge(id, added.before, added.after);
    if (charge.chargeNow !== '0.00') {
      invoiceId = await billResize({ ...s, owner_id: reseller?.id ?? s.owner_id }, charge.chargeNow, String(s.currency).trim(),
        { vcpu: s.vcpu, memoryMb: s.memory_mb, diskGb: s.disk_gb }, `ek IPv4 ${added.address}`);
    }
    rdns({ action: 'default', serverId: id });
    await audit(req, 'server.ip_added', 'success', req.user.id, { serverId: id, address: added.address, priceMonthly: price });
    return { address: added.address, priceMonthly: price, applyInGuest: place.applyInGuest, ...(invoiceId && { invoiceId }) };
  }

  // Gives an extra address back: it stops working in the guest after its next network change.
  @Delete('ips/:address') @Can('server.resize')
  async remove(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Param('address') address: string) {
    if (isIP(address) !== 4) throw apiError(404, 'NOT_FOUND', 'Not an extra address of this server');
    const s = await findServer(req, id, true);
    refuseBilledElsewhere(req, s);
    await customerMay(req, 'resize');
    if (!['ready', 'error'].includes(s.state)) throw apiError(409, 'INVALID_SERVER_STATE', 'Not possible in this state');
    const place = await placeOf(id);
    const { price: current } = await priceFor(s.owner_id, place.price);
    const gone = await ownerWrite(s, async (db) => {
      const { rows: [a] } = await db.query("SELECT ip_pool_id, host(address) AS address, ptr, price_monthly::text AS price FROM ip_allocations WHERE server_id = $1 AND address = $2::inet AND kind = 'extra' FOR UPDATE", [id, address]);
      if (!a) return null;
      // Its reputation may still be this customer's: it waits out the pool's quarantine before anyone else gets it.
      await db.query(`INSERT INTO ip_quarantine (address, ip_pool_id, available_at, server_name)
        SELECT $1::inet, ip.id, now() + make_interval(hours => ip.quarantine_hours), $3 FROM ip_pools ip WHERE ip.id = $2 AND ip.quarantine_hours > 0
        ON CONFLICT (address) DO UPDATE SET released_at = now(), available_at = EXCLUDED.available_at, server_name = EXCLUDED.server_name`, [a.address, a.ip_pool_id, s.name]);
      await db.query('DELETE FROM ip_allocations WHERE address = $1::inet AND server_id = $2', [a.address, id]);
      const price = a.price ?? current;
      await db.query(`UPDATE servers SET extra_ipv4 = greatest(0, extra_ipv4 - 1), price_monthly = greatest(0, price_monthly - $2::numeric),
        price_hourly = CASE WHEN billing_mode = 'hourly' AND price_hourly IS NOT NULL THEN greatest(0, price_hourly - $3::numeric) ELSE price_hourly END, updated_at = now()
        WHERE id = $1`, [id, price, hourlyOf(price)]);
      return { address: a.address as string, ptr: a.ptr as string | null, price };
    }, true);
    if (!gone) throw apiError(404, 'NOT_FOUND', 'Not an extra address of this server');
    await repriced(id);
    if (gone.ptr) rdns({ action: 'clear', addresses: [gone.address] });
    await audit(req, 'server.ip_removed', 'success', req.user.id, { serverId: id, address: gone.address });
    return { removed: true, address: gone.address, applyInGuest: place.applyInGuest };
  }

  // Writes the addresses the panel holds into the server: cloud-init applies them on a restart (VMware, Linux).
  @Post('network/apply') @HttpCode(202) @Can('server.resize')
  async apply(@Req() req: AuthedRequest, @Headers('idempotency-key') header: string | undefined, @Param('id', ParseUUIDPipe) id: string) {
    const key = idempotencyKey(header, req.user.id);
    const requestHash = hashOf({ id, apply: 'network' });
    const earlier = await replay(key, requestHash);
    if (earlier) return earlier;
    const s = await findServer(req, id, true);
    await customerMay(req, 'resize');
    if (s.state !== 'ready' || !s.vm_moref) throw apiError(409, 'INVALID_SERVER_STATE', 'Not possible in this state');
    if (!(await placeOf(id)).applyInGuest) throw apiError(409, 'NETWORK_APPLY_NOT_SUPPORTED', 'Add the addresses inside the server');
    const operation = await startOperation(req, s, 'network_apply', key, requestHash, {});
    await audit(req, 'server.network_applied', 'success', req.user.id, { serverId: id });
    return { serverId: id, operation };
  }
}
