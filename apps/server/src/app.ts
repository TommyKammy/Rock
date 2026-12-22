import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type Ctx, HttpError } from './access.ts';
import type { Db } from '@rock/db';
import * as uc from './usecases.ts';
import { isUuid } from './validation.ts';

type Env = { Variables: { ctx: Ctx } };

export function createApp(db: Db) {
  const app = new Hono<Env>().basePath('/api');
  app.use(bodyLimit({ maxSize: 64 * 1024 }));
  app.onError((e, c) => {
    if (e instanceof HttpError) return c.json({ error: e.message }, e.status as 400);
    console.error(e);
    return c.json({ error: 'サーバーで問題が起きました。もう一度お試しください。' }, 500);
  });
  app.notFound((c) => c.json({ error: '見つかりません。' }, 404));
  const json = async (c: Context) => { try { return await c.req.json(); } catch { throw new HttpError(400, '入力を読み取れません。'); } };

  app.get('/users', async (c) => c.json((await uc.listUsers(db)).map(({ tenant_id: _, ...u }) => u)));

  // NOT real authentication: the browser says who it is. Fine for a synthetic-data trial on one machine, nothing else.
  app.use(async (c, next) => {
    const id = c.req.header('x-rock-user');
    const ctx = isUuid(id) ? await uc.resolveUser(db, id) : undefined;
    if (!ctx) throw new HttpError(401, '利用者を選んでください。');
    c.set('ctx', ctx);
    await next();
  });

  app.get('/me', async (c) => c.json(await uc.me(db, c.var.ctx)));
  app.get('/overview', async (c) => c.json(await uc.overview(db, c.var.ctx)));
  app.get('/deals', async (c) => c.json(await uc.listDeals(db, c.var.ctx)));
  app.post('/deals', async (c) => c.json(await uc.createDeal(db, c.var.ctx, await json(c)), 201));
  app.get('/deals/:id', async (c) => c.json(await uc.getDeal(db, c.var.ctx, uc.dealId(c.req.param('id')))));
  app.patch('/deals/:id', async (c) => c.json(await uc.updateDeal(db, c.var.ctx, uc.dealId(c.req.param('id')), await json(c))));
  app.post('/deals/:id/notes', async (c) => c.json(await uc.addNote(db, c.var.ctx, uc.dealId(c.req.param('id')), await json(c)), 201));
  app.get('/accounts', async (c) => c.json(await uc.listAccounts(db, c.var.ctx)));
  app.post('/accounts', async (c) => c.json(await uc.createAccount(db, c.var.ctx, await json(c)), 201));
  app.patch('/accounts/:id', async (c) => c.json(await uc.updateAccount(db, c.var.ctx, c.req.param('id'), await json(c))));
  return app;
}
