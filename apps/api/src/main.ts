import 'reflect-metadata';
import { Controller, Get, Module, Res } from '@nestjs/common';
import { Transform } from 'node:stream';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import fastifyCookie from '@fastify/cookie';
import { collectDefaultMetrics, register } from 'prom-client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { closeConnections, pool, redis } from './db';
import { apiError, ErrorCodeFilter } from './errors';
import { logEvent, maskSecrets } from './log';
import { claimRequest, csrfRejected, duplicateKey, releaseRequest } from './security';
import { audit, AuthController } from './auth';
import { EmailVerificationController } from './email-verification';
import { PublicController, SettingsController, SettingsOverviewController, SmsSettingsController } from './settings';
import { RolesController } from './rbac';
import { NotificationPolicyController, NotificationsController } from './notifications';
import { ChatController, ChatSettingsController } from './chat';
import { LiveController } from './live';
import { startSupportJanitor, SupportAdminController, SupportController } from './support';
import { StatsController } from './stats';
import { SignInMethodsController } from './sign-in-methods';
import { IncidentsController, startStatusSampler, StatusController, StatusPageSettingsController } from './status';
import { DirectorySettingsController } from './directory';
import { startNotificationWorker } from './notify';
import { startWebhookWorker } from './webhooks';
import { DeveloperController } from './developer';
import { ImportController } from './import';
import { DisputesAdminController, DisputesController } from './disputes';
import { CouponsAdminController } from './coupons';
import { TransfersAdminController, TransfersController } from './transfers';
import { ExternalController } from './external';
import { BackupsAdminController, BackupsController } from './backups';
import { ResellerController, ResellersAdminController } from './reseller';
import { PlacementController } from './placement';
import { StorageController } from './storage';
import { startBalancer } from './balance';
import { HostLimitsController } from './limits';
import { DiskPriceController, DisksController } from './disks';
import { ExtraIpsController } from './extra-ips';
import { TeamController } from './team';
import { PrivateNetworksController, PrivateNetworkSettingsController } from './privnet';
import { ImagesController } from './images';
import { ImageImportsController } from './image-imports';
import { ensureRoles, watchRoles } from './permissions';
import { AttentionController, InsightsController, startInsightAlerts, StaffInsightsController } from './insights';
import { startHostLive } from './host-live';
import { startOsAlerts } from './os-alerts';
import { AdminServerUpdatesController, GuestUpdatesController, ServerUpdatesController } from './guest-updates';
import { OnboardingController, DigestController, AccountExportController, SmartController, TimeZoneController, MySessionsController } from './smart';
import { SchedulesController, startScheduler } from './schedules';
import { BillingAdminController, BillingCallbackController, BillingController, BillingSettingsController, startBilling } from './billing';
import { EinvoiceDocumentController, EinvoiceSettingsController, startEinvoice } from './einvoice';
import { ActivityController, AuditController } from './audit-log';
import { logRequest, PageViewController, RequestLogController } from './request-log';
import { ConsoleRecordingsController } from './console-recordings';
import { AnnouncementAdminController, AnnouncementController } from './announcement';
import { SnapshotsController } from './snapshots';
import { AlertsController } from './alerts';
import { TerminalController } from './terminal';
import { fromNodeHeaders } from 'better-auth/node';
import { getAuth, reloadAuth } from './better-auth';
import { SetupController } from './setup';
import { AdminController, UserSummaryController } from './admin';
import { UserSecurityController } from './user-security';
import { VmwareController } from './vmware';
import { ApiAdminController } from './api-access';
import { registerApiHooks, startApiLogJanitor } from './api-rate';
import { ApiDocsController, reference } from './api-reference';
import { startVmwareAutoScan, VmwareScanController } from './vmware-scan';
import { ConsoleController } from './console';
import { CatalogAdminController, CatalogController } from './catalog';
import { ServerTypesController } from './server-types';
import { ServersAdminController, ServersController } from './servers';
import { FirewallsController } from './firewalls';
import { PaymentsController } from './payments';
import { ApplicationCallbackController, ApplicationsController } from './applications';
import { IsoAdminController, ServerIsoController } from './isos';
import { DomainController } from './domain';
import { LocationsController } from './locations';
import { TopologyAdminController, TopologyController } from './topology';
import { PowerController } from './power';
import { AbuseController } from './abuse';
import { SupportSimilarController, SupportSuggestController } from './support-suggest';
import { PaymentRiskController } from './payment-risk';
import { ScheduleSuggestionController } from './schedule-suggest';
import { MaintenanceHoursController } from './maintenance-hours';
import { PeriodicDigestController, startPeriodicDigests } from './periodic-digest';
import { startBudgetForecasts } from './cost-forecast';
import { AnomaliesAdminController, AnomaliesController } from './anomalies';
import { ServerHintsController } from './server-hints';
import { VdcAdminController, VdcController } from './vdc';
import { RdnsSettingsController, ServerIpsController, startRdnsWorker } from './rdns';
import { SavedViewsController } from './saved-views';
import { httpDuration } from './metrics';

export { closeConnections };
collectDefaultMetrics({ prefix: 'lightning_api_' });

@Controller()
class HealthController {
  @Get('health') health() { return { status: 'alive' }; }
  @Get('ready') async ready() {
    try { await Promise.all([pool.query('SELECT 1'), redis.ping()]); return { status: 'ready' }; }
    catch { throw apiError(503, 'DEPENDENCY_UNAVAILABLE', 'Dependencies unavailable'); }
  }
  @Get('metrics') async metrics(@Res() reply: FastifyReply) {
    reply.type(register.contentType).send(await register.metrics());
  }
}

// Every controller; the API reference (api-reference.ts) reads its routes from this list.
export const controllers = [HealthController, SavedViewsController, ApiAdminController, ApiDocsController, AuthController, PublicController, SetupController, AdminController, VmwareController, VmwareScanController, ConsoleController, CatalogAdminController, CatalogController, ServerTypesController, ServersController, ServersAdminController, FirewallsController, PaymentsController, RdnsSettingsController, ServerIpsController,
  SettingsController, SettingsOverviewController, SmsSettingsController, RolesController, NotificationsController, NotificationPolicyController,
  InsightsController, StaffInsightsController, AttentionController, ApplicationsController, ApplicationCallbackController, UserSecurityController, ServerUpdatesController, GuestUpdatesController, AdminServerUpdatesController, IsoAdminController, ServerIsoController, DomainController, LocationsController, TopologyAdminController, TopologyController, PowerController, AbuseController, VdcAdminController, VdcController, SmartController, OnboardingController, DigestController, AccountExportController, TimeZoneController, MySessionsController, EmailVerificationController, SchedulesController, AuditController, ActivityController, RequestLogController, PageViewController, ConsoleRecordingsController, AnnouncementController, AnnouncementAdminController, SnapshotsController, AlertsController, TerminalController, ChatController, ChatSettingsController, LiveController, DirectorySettingsController, StatusController, StatusPageSettingsController, UserSummaryController, IncidentsController, SupportController, SupportAdminController, StatsController, SignInMethodsController,
  // Rule-based helpers (docs/smart-features.md), on their own line so that the long one above is not touched for them.
  AnomaliesController, AnomaliesAdminController, ServerHintsController, ScheduleSuggestionController, MaintenanceHoursController, PeriodicDigestController, PaymentRiskController, SupportSimilarController, SupportSuggestController,
  BillingController, BillingCallbackController, BillingAdminController, BillingSettingsController, EinvoiceSettingsController, EinvoiceDocumentController, DeveloperController, ImportController, DisputesController, DisputesAdminController, ExternalController, BackupsController, BackupsAdminController, ResellerController, ResellersAdminController, PlacementController, StorageController, HostLimitsController, DisksController, DiskPriceController, ExtraIpsController, TeamController, PrivateNetworksController, PrivateNetworkSettingsController, ImagesController, ImageImportsController, CouponsAdminController, TransfersController, TransfersAdminController];
reference.controllers = controllers;
@Module({ controllers })
class AppModule {}

// Only Caddy (and the web container behind it) on the Compose network talks to the API; its X-Forwarded-* headers are
// trusted. Caddy sends one client address, the one it worked out itself (deploy/caddy/Caddyfile), never the chain a
// client wrote: so trusting every private range here cannot be used to walk into a client-written entry.
const trustedProxies = process.env.TRUSTED_PROXIES?.split(',') ?? ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

// A body is parsed before any guard runs, so every route takes a small one (JSON forms; the largest carry a
// certificate chain or an install script). Only the routes that carry files take more, each what its own check
// allows: ticket and dispute attachments (3 files of 2 MB, base64), the logo and favicon (256 KB each).
const bodyLimit = 256 * 1024;
export const largeBodies: Record<string, number> = {
  'POST /support/tickets': 9 * 1024 * 1024, 'POST /support/tickets/:id/messages': 9 * 1024 * 1024, 'POST /billing/invoices/:id/disputes': 9 * 1024 * 1024,
  'PUT /admin/settings/branding': 1024 * 1024,
};

export async function createApp() {
  const adapter = new FastifyAdapter({ trustProxy: trustedProxies, logger: { base: { service: 'api', env: process.env.APP_ENV || 'production' }, formatters: { level: (level) => ({ level }) },
    // The request line: method, URL, host and client address; no headers (so no cookie or token to redact), and the
    // URL with what it carries as a secret masked (a reset token, a sign-in link's, a provider's code and state).
    serializers: { req: (req: FastifyRequest) => ({ method: req.method, url: maskSecrets(req.url ?? ''), host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort }) } }, bodyLimit,
    // Open live streams (GET /live) must not hold a restart: closing ends every connection.
    forceCloseConnections: true });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter);
  await app.register(fastifyCookie);
  // Before the controllers' routes are registered (app.init): the few that carry files get their own limit.
  app.getHttpAdapter().getInstance().addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      const limit = largeBodies[`${method} ${route.url}`];
      if (limit) route.bodyLimit = limit;
    }
  });
  // Stripe's webhook is verified over the body's bytes as they arrived (billing.ts): they are kept beside the parsed
  // body, for that one route.
  app.getHttpAdapter().getInstance().addHook('preParsing', async (req, _reply, payload) => {
    if (req.method !== 'POST' || req.routeOptions.url !== '/billing/callback/stripe') return payload;
    const chunks: Buffer[] = [];
    const copy = new Transform({ transform(chunk: Buffer, _enc, done) { chunks.push(chunk); done(null, chunk); }, flush(done) { (req as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks); done(); } });
    return payload.pipe(copy);
  });
  registerApiHooks(app.getHttpAdapter().getInstance());
  app.getHttpAdapter().getInstance().addHook('onRequest', async (req, reply) => {
    if (csrfRejected(req)) return reply.status(403).send({ code: 'CSRF_REJECTED', message: 'Cross-site request rejected' });
    // The file routes take megabytes, read before any guard runs: not from a caller who shows neither a session
    // cookie nor an API token. The guard's own answer, given here before the body is read.
    if (largeBodies[`${req.method} ${req.routeOptions.url}`] && !/(?:^|;\s*)(?:__Secure-)?lvm\.session_token=/.test(req.headers.cookie ?? '') && !/^Bearer lvm_/.test(req.headers.authorization ?? '')) {
      return reply.status(401).send({ code: 'UNAUTHENTICATED', message: 'Sign in required' });
    }
  });
  app.getHttpAdapter().getInstance().addHook('preHandler', async (req, reply) => {
    const key = duplicateKey(req);
    if (!key) return;
    if (!(await claimRequest(key))) return reply.status(409).send({ code: 'DUPLICATE_REQUEST', message: 'The same request is already being processed' });
    (req as { dedupeKey?: string }).dedupeKey = key;
  });
  // The claim ends when the work has: normally with the answer (onResponse below). A browser that went away before
  // the answer (a reload or a closed tab during a check) never gets onResponse, and its claim used to stay for the
  // full two minutes, refusing the same request when it was sent again ("already being processed"). onSend runs
  // once the handler is done, whether or not anyone is still listening: the claim is let go when the connection
  // closes, which for a browser already gone is now.
  app.getHttpAdapter().getInstance().addHook('onSend', async (req, reply, payload) => {
    const key = (req as { dedupeKey?: string }).dedupeKey;
    if (key) {
      if (reply.raw.destroyed) await releaseRequest(key);
      else reply.raw.once('close', () => void releaseRequest(key));
    }
    return payload;
  });
  // Route templates (/servers/:id), not raw URLs, keep the label set bounded.
  app.getHttpAdapter().getInstance().addHook('onResponse', async (req, reply) => {
    const key = (req as { dedupeKey?: string }).dedupeKey;
    if (key) await releaseRequest(key);
    httpDuration.observe({ method: req.method, route: req.routeOptions.url ?? 'unmatched', status: `${Math.floor(reply.statusCode / 100)}xx` }, reply.elapsedTime / 1000);
    await logRequest(req, reply).catch(() => undefined);
  });
  // better-auth's routes (sign-in, sign-up, sign-out, sessions, password reset, passkeys). Caddy strips /api,
  // so the prefix is put back to match better-auth's basePath and the URLs it builds. The CSRF hook above
  // still runs first; static routes such as GET /auth/me take precedence over this wildcard. The instance
  // is built on the first request, after migrations (better-auth validates and caches the schema once).
  app.getHttpAdapter().getInstance().route({
    method: ['GET', 'POST'],
    url: '/auth/*',
    // Sign-in forms, mostly from people who are not signed in: nothing here is large.
    bodyLimit: 64 * 1024,
    async handler(req, reply) {
      const headers = fromNodeHeaders(req.headers);
      headers.set('x-lvm-client-ip', req.ip);
      // Signing out is the one thing here whose person is gone once it is done: they are read first, for the logs.
      if (req.method === 'POST' && /^\/auth\/sign-out(\?|$)/.test(req.url)) {
        const s = await getAuth().api.getSession({ headers }).catch(() => null);
        if (s?.user?.id) {
          (req as { user?: unknown }).user = s.user;
          await audit(req, 'auth.logout', 'success', s.user.id).catch(() => undefined);
        }
      }
      const res = await getAuth().handler(new Request(new URL(`/api${req.url}`, `${req.protocol}://${req.host}`), {
        method: req.method, headers, body: req.method === 'GET' || req.body === undefined ? undefined : JSON.stringify(req.body),
      }));
      reply.status(res.status);
      res.headers.forEach((v, k) => { if (k !== 'set-cookie') reply.header(k, v); });
      const cookies = res.headers.getSetCookie();
      if (cookies.length) reply.header('set-cookie', cookies);
      return reply.send(res.body ? await res.text() : null);
    },
  });
  app.useGlobalFilters(new ErrorCodeFilter());
  // better-auth asks synchronously whether a role exists; load them before the first request.
  await ensureRoles().catch(() => logEvent('error', 'roles_load_failed'));
  await reloadAuth().catch(() => logEvent('error', 'sso_load_failed'));
  return app;
}

async function main() {
  const app = await createApp();
  app.enableShutdownHooks();
  startNotificationWorker();
  startWebhookWorker();
  startRdnsWorker();
  watchRoles();
  startInsightAlerts();
  startOsAlerts();
  startHostLive();
  startApiLogJanitor();
  startVmwareAutoScan();
  startScheduler();
  startBalancer();
  startBilling();
  startBudgetForecasts();
  startPeriodicDigests();
  startEinvoice();
  startStatusSampler();
  startSupportJanitor();
  await app.listen(4000, '0.0.0.0');
  process.on('SIGTERM', closeConnections); process.on('SIGINT', closeConnections);
}
if (require.main === module) main().catch(() => { logEvent('fatal', 'startup_failed'); process.exit(1); });
