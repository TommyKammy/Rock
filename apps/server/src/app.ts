import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type Ctx, HttpError } from './access.ts';
import type { AppEnv } from './env.ts';
import type { Db } from '@rock/db';
import * as uc from './usecases.ts';
import { isUuid } from './validation.ts';
import { mountContacts } from './modules/contacts.ts';
import { mountLeads } from './modules/leads.ts';
import { mountTasks } from './modules/tasks.ts';
import { mountCases } from './modules/cases.ts';
import { mountCommerce } from './modules/commerce.ts';
import { mountContracts } from './modules/contracts.ts';
import { mountDocuments } from './modules/documents.ts';
import { mountTimeline } from './modules/timeline.ts';
import { mountForecast } from './modules/forecast.ts';
import { mountAdmin } from './modules/admin.ts';
import { mountOrg } from './modules/org.ts';
import { mountNotifications } from './modules/notifications.ts';
import { mountQuotas } from './modules/quotas.ts';
import { mountInsights } from './modules/insights.ts';
import { mountData } from './modules/data.ts';
import { mountProcess } from './modules/process.ts';
import { mountWebhooks } from './modules/webhooks.ts';
import { mountRetention } from './modules/retention.ts';
import { mountTokens } from './modules/tokens.ts';
import { mountAssistant } from './modules/assistant.ts';
import { mountScimSettings } from './modules/scim-roles.ts';
import { mountDashboards } from './modules/dashboards.ts';
import { mountAiGateway } from './modules/ai-gateway.ts';
import { mountAiAssistant } from './modules/ai-assistant.ts';
import { mountRetrieval } from './modules/retrieval.ts';
import { mountProposals } from './modules/proposals.ts';
import { mountAuth } from './modules/auth.ts';
import { mountScim } from './modules/scim.ts';
import { mountOpsMonitor } from './modules/ops-monitor.ts';
import { mountViews } from './modules/views.ts';
import { mountRelations } from './modules/relations.ts';
import { mountAttachments } from './modules/attachments.ts';
import { mountXlsxExport } from './modules/xlsx-export.ts';
import { mountPipelines } from './modules/pipelines.ts';
import { mountPublicApi } from './modules/public-api.ts';
import { mountAutomation } from './modules/automation.ts';
import { mountExternalSync } from './modules/external-sync.ts';
import { mountSharing } from './modules/sharing.ts';
import { mountSemanticReports } from './modules/semantic-reports.ts';
import { mountAiGovernance } from './modules/ai-governance.ts';
import { mountEgressPolicies } from './modules/egress-policies.ts';
import { mountWebToLead } from './modules/web-to-lead.ts';
import { mountEmailTemplates } from './modules/email-templates.ts';
import { mountAccessPolicy } from './modules/access-policy.ts';
import { mountCustomObjects } from './modules/custom-objects.ts';
import { mountPageLayouts } from './modules/page-layouts.ts';
import { mountAiWorkers } from './modules/ai-workers.ts';
import { mountAgentV1 } from './modules/agent-v1.ts';
import { mountDealSummary } from './modules/deal-summary.ts';
import { withLockConflictDb } from './lock-conflict.ts';
import { mountI18n } from './i18n.ts';
import { recordHttpLatencyMs, withHttpSpan } from './observability.ts';
import { authMiddleware } from './request-auth.ts';
import { ERROR_ID_HEADER, defaultErrorCode, jsonError, logServerError, newErrorId } from './error-response.ts';
import { extractRequestTargetIds, recordDenied } from './audit.ts';
import { recordHttp5xx } from './ops-metrics.ts';
import { ROCK_API_CSP, ROCK_WEB_CSP, applySecurityHeaders } from './security-headers.ts';

export function createApp(ownerDb: Db, opts: { enforceDevRuntimeGate?: boolean } = {}) {
  // Every HTTP handler runs on the least-privilege app role; RLS receives the tenant from AsyncLocalStorage.
  const db: Db = ownerDb.app ?? ownerDb;
  const app = new Hono<AppEnv>().basePath('/api');
  // 1 MiB for JSON payloads (rich notes and CSV imports); 21 MiB only for multipart attachment uploads.
  const onBodyTooLarge = (c: Context<AppEnv>) => {
    const errorId = newErrorId();
    logServerError(errorId, `${c.req.method} ${c.req.path}`, 'Request payload is too large', { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    c.header(ERROR_ID_HEADER, errorId);
    if (c.req.path.startsWith('/api/scim/')) {
      c.header('Content-Type', 'application/scim+json; charset=utf-8');
      return c.json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '413', detail: 'Request payload is too large.' }, 413);
    }
    if (c.req.path === '/api/mcp') {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '送信データが大きすぎます。', data: { code: 'PAYLOAD_TOO_LARGE', errorId } } }, 413);
    }
    if (c.req.path === '/api/agent/v1' || c.req.path.startsWith('/api/agent/v1/')) {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: '送信データが大きすぎます。', code: 'PAYLOAD_TOO_LARGE', retryable: false, errorId }, 413);
    }
    return jsonError(c, 413, '送信データが大きすぎます。', 'PAYLOAD_TOO_LARGE', { errorId, alreadyLogged: true });
  };
  const jsonBodyLimit = bodyLimit({ maxSize: 1024 * 1024, onError: onBodyTooLarge });
  const importBodyLimit = bodyLimit({ maxSize: 6 * 1024 * 1024, onError: onBodyTooLarge });
  const uploadBodyLimit = bodyLimit({ maxSize: 21 * 1024 * 1024, onError: onBodyTooLarge });
  const bodyLimitMiddleware = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    if (c.req.method === 'POST' && c.req.path === '/api/attachments') {
      return uploadBodyLimit(c, next);
    }
    if (c.req.method === 'POST' && c.req.path.startsWith('/api/imports/')) {
      return importBodyLimit(c, next);
    }
    return jsonBodyLimit(c, next);
  };
  // Observability runs BEFORE body limits so early 413 responses still carry X-Rock-Trace-Id and latency metrics.
  app.use(async (c, next) => {
    const start = performance.now();
    await withHttpSpan(c.req.method, c.req.path, async (traceId) => {
      c.header('X-Rock-Trace-Id', traceId);
      await next();
    });
    applySecurityHeaders(c, c.req.path === '/api/v1/docs' ? ROCK_WEB_CSP : ROCK_API_CSP);
    if (c.req.path !== '/api/ops/monitor') {
      recordHttpLatencyMs(performance.now() - start);
      if (c.res.status >= 500) recordHttp5xx(c.res.status);
    }
  });
  app.use(bodyLimitMiddleware);
  app.onError(async (e, c) => {
    if (e instanceof HttpError) {
      const code = e.code || defaultErrorCode(e.status);
      if (e.status === 403 && !e.denialAudited) {
        const ctx = c.get('ctx');
        if (ctx?.tenantId) {
          let parsedBody = c.get('parsedBody');
          if (parsedBody === undefined && !c.req.raw.bodyUsed && (c.req.header('content-type') ?? '').includes('application/json')) {
            try { parsedBody = await c.req.raw.clone().json(); } catch { parsedBody = undefined; }
          }
          const targetIds = extractRequestTargetIds(c, parsedBody);
          const combined = [...new Set([...(e.denialTargetIds ?? []).map((x) => x.toLowerCase()), ...targetIds])].slice(0, 16);
          const safePath = c.req.path.split('?')[0].slice(0, 120);
          await recordDenied(db, ctx, `http.${c.req.method.toLowerCase()}_denied`, 'http_request', combined[0] ?? '', {
            reason: code,
            operation: c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : c.req.method === 'DELETE' ? 'delete' : 'update',
            route: safePath,
            ...(combined.length ? { targetIds: combined } : {}),
          });
          e.denialAudited = true;
        }
      }
      const errorId = e.errorId ?? newErrorId();
      const alreadyLogged = Boolean(e.errorId);
      if (c.req.path === '/api/agent/v1' || c.req.path.startsWith('/api/agent/v1/')) {
        c.header('Cache-Control', 'no-store');
        c.header(ERROR_ID_HEADER, errorId);
        return c.json({ error: e.message, code, retryable: e.status === 503 || e.status === 429, errorId }, e.status as 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 503);
      }
      return jsonError(c, e.status, e.message, code, { errorId, cause: e, alreadyLogged, preserveMessage: true });
    }
    const errorId = newErrorId();
    logServerError(errorId, `${c.req.method} ${c.req.path}`, e);
    if (c.req.path === '/api/agent/v1' || c.req.path.startsWith('/api/agent/v1/')) {
      c.header('Cache-Control', 'no-store');
      c.header(ERROR_ID_HEADER, errorId);
      return c.json({ error: 'サーバーで問題が起きました。もう一度お試しください。', code: 'INTERNAL_ERROR', retryable: true, errorId }, 500);
    }
    return jsonError(c, 500, 'サーバーで問題が起きました。もう一度お試しください。', 'INTERNAL_ERROR', { errorId, alreadyLogged: true });
  });
  app.notFound((c) => {
    if (c.req.path === '/api/agent/v1' || c.req.path.startsWith('/api/agent/v1/')) {
      const errorId = newErrorId();
      c.header('Cache-Control', 'no-store');
      c.header(ERROR_ID_HEADER, errorId);
      return c.json({ error: '見つかりません。', code: 'NOT_FOUND', retryable: false, errorId }, 404);
    }
    return jsonError(c, 404, '見つかりません。', 'NOT_FOUND');
  });
  const json = async (c: Context<AppEnv>) => {
    try {
      const body = await c.req.json();
      c.set('parsedBody', body);
      return body;
    } catch { throw new HttpError(400, '入力を読み取れません。'); }
  };

  // Unauthenticated liveness/readiness probe for a reverse proxy or orchestrator. No tenant data is returned.
  app.get('/healthz', async (c) => {
    try { await db.read((q) => q('select 1')); return c.json({ ok: true, db: 'ok', time: new Date().toISOString() }); }
    catch (e) {
      const errorId = newErrorId();
      logServerError(errorId, 'GET /api/healthz', e, { status: 503, code: 'DB_UNAVAILABLE' });
      c.header(ERROR_ID_HEADER, errorId);
      return c.json({ ok: false, db: 'error', error: 'データベースに接続できません。', code: 'DB_UNAVAILABLE', errorId }, 503);
    }
  });
  mountOpsMonitor(app, db);
  mountI18n(app);

  // dev: the existing x-rock-user picker. sso: opaque session cookie only (x-rock-user ignored).
  app.use(authMiddleware(db, opts));
  mountAuth(app, db);
  mountScim(app, db);
  app.get('/users', async (c) => c.json((await uc.listUsers(db, c.get('ctx'))).map((u) => ({ id: u.id, name: u.name, role: u.role }))));

  app.get('/me', async (c) => c.json(await uc.me(db, c.var.ctx)));
  app.get('/members/:id', async (c) => c.json(await uc.getMemberProfile(db, c.var.ctx, c.req.param('id'))));
  app.get('/overview', async (c) => c.json(await uc.overview(db, c.var.ctx)));
  app.get('/deals', async (c) => c.json(await uc.listDeals(db, c.var.ctx)));
  app.post('/deals', async (c) => c.json(await uc.createDeal(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, await json(c)), 201));
  app.get('/deals/:id', async (c) => c.json(await uc.getDeal(db, c.var.ctx, uc.dealId(c.req.param('id')))));
  app.patch('/deals/:id', async (c) => c.json(await uc.updateDeal(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, uc.dealId(c.req.param('id')), await json(c))));
  app.post('/deals/:id/notes', async (c) => c.json(await uc.addNote(db, c.var.ctx, uc.dealId(c.req.param('id')), await json(c)), 201));
  app.get('/accounts', async (c) => c.json(await uc.listAccounts(db, c.var.ctx, { archived: c.req.query('archived') === '1' })));
  app.post('/accounts', async (c) => c.json(await uc.createAccount(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, await json(c)), 201));
  app.patch('/accounts/:id', async (c) => c.json(await uc.updateAccount(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await json(c))));

  mountContacts(app, db);
  mountLeads(app, db);
  mountTasks(app, db);
  mountCommerce(app, db);
  mountCases(app, db);
  mountContracts(app, db);
  mountDocuments(app, db);
  mountTimeline(app, db);
  mountForecast(app, db);
  mountAdmin(app, db);
  mountOrg(app, db);
  mountNotifications(app, db);
  mountQuotas(app, db);
  mountInsights(app, db);
  mountData(app, db);
  mountProcess(app, db);
  mountWebhooks(app, db);
  mountRetention(app, db);
  mountTokens(app, db);
  mountAssistant(app, db);
  mountScimSettings(app, db);
  mountDashboards(app, db);
  mountAiGateway(app, db);
  mountAiAssistant(app, db);
  mountRetrieval(app, db);
  mountProposals(app, db);
  mountViews(app, db);
  mountRelations(app, db);
  mountAttachments(app, db);
  mountXlsxExport(app, db);
  mountPipelines(app, db);
  mountWebToLead(app, db);
  mountPublicApi(app, db);
  mountAutomation(app, db);
  mountExternalSync(app, db);
  mountSharing(app, db);
  mountSemanticReports(app, db);
  mountAiGovernance(app, db);
  mountEgressPolicies(app, db);
  mountEmailTemplates(app, db);
  mountAccessPolicy(app, db);
  mountCustomObjects(app, db);
  mountPageLayouts(app, db);
  mountAiWorkers(app, db);
  mountAgentV1(app, db);
  mountDealSummary(app, db);
  return app;
}
