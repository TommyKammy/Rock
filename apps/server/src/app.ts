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
import { mountCommerce } from './modules/commerce.ts';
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
import { authMiddleware } from './request-auth.ts';
import { defaultErrorCode, jsonError, logServerError, newErrorId } from './error-response.ts';

export function createApp(ownerDb: Db) {
  // Every HTTP handler runs on the least-privilege app role; RLS receives the tenant from AsyncLocalStorage.
  const db: Db = ownerDb.app ?? ownerDb;
  const app = new Hono<AppEnv>().basePath('/api');
  // 1 MiB for JSON payloads (rich notes and CSV imports are larger than the MVP's 64 KiB).
  app.use(bodyLimit({
    maxSize: 1024 * 1024,
    // Hono's HTTPException would otherwise be caught by the generic 500 handler (Opus review W1).
    onError: (c) => jsonError(c, 413, '送信データが大きすぎます。', 'PAYLOAD_TOO_LARGE'),
  }));
  app.onError((e, c) => {
    if (e instanceof HttpError) {
      const errorId = e.errorId ?? newErrorId();
      const code = e.code || defaultErrorCode(e.status);
      if (e.status >= 500 && !e.errorId) logServerError(errorId, `${c.req.method} ${c.req.path}`, e);
      return jsonError(c, e.status, e.message, code, { errorId, details: e.details });
    }
    const errorId = newErrorId();
    logServerError(errorId, `${c.req.method} ${c.req.path}`, e);
    return jsonError(c, 500, 'サーバーで問題が起きました。もう一度お試しください。', 'INTERNAL_ERROR', { errorId });
  });
  app.notFound((c) => jsonError(c, 404, '見つかりません。', 'NOT_FOUND'));
  const json = async (c: Context) => { try { return await c.req.json(); } catch { throw new HttpError(400, '入力を読み取れません。'); } };

  // Unauthenticated liveness/readiness probe for a reverse proxy or orchestrator. No tenant data is returned.
  app.get('/healthz', async (c) => {
    try { await db.read((q) => q('select 1')); return c.json({ ok: true, db: 'ok', time: new Date().toISOString() }); }
    catch { return c.json({ ok: false, db: 'error' }, 503); }
  });

  // dev: the existing x-rock-user picker. sso: opaque session cookie only (x-rock-user ignored).
  app.use(authMiddleware(db));
  mountAuth(app, db);
  mountScim(app, db);
  app.get('/users', async (c) => c.json((await uc.listUsers(db, c.get('ctx'))).map(({ tenant_id: _, ...u }) => u)));

  app.get('/me', async (c) => c.json(await uc.me(db, c.var.ctx)));
  app.get('/members/:id', async (c) => c.json(await uc.getMemberProfile(db, c.var.ctx, c.req.param('id'))));
  app.get('/overview', async (c) => c.json(await uc.overview(db, c.var.ctx)));
  app.get('/deals', async (c) => c.json(await uc.listDeals(db, c.var.ctx)));
  app.post('/deals', async (c) => c.json(await uc.createDeal(db, c.var.ctx, await json(c)), 201));
  app.get('/deals/:id', async (c) => c.json(await uc.getDeal(db, c.var.ctx, uc.dealId(c.req.param('id')))));
  app.patch('/deals/:id', async (c) => c.json(await uc.updateDeal(db, c.var.ctx, uc.dealId(c.req.param('id')), await json(c))));
  app.post('/deals/:id/notes', async (c) => c.json(await uc.addNote(db, c.var.ctx, uc.dealId(c.req.param('id')), await json(c)), 201));
  app.get('/accounts', async (c) => c.json(await uc.listAccounts(db, c.var.ctx, { archived: c.req.query('archived') === '1' })));
  app.post('/accounts', async (c) => c.json(await uc.createAccount(db, c.var.ctx, await json(c)), 201));
  app.patch('/accounts/:id', async (c) => c.json(await uc.updateAccount(db, c.var.ctx, c.req.param('id'), await json(c))));

  mountContacts(app, db);
  mountLeads(app, db);
  mountTasks(app, db);
  mountCommerce(app, db);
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
  return app;
}
