import { type Ctx, HttpError, VISIBLE_DEALS, STALL_DAYS, assertAssignable, dealForUpdate } from './access.ts';
import type { Db, Q } from '@rock/db';

export const STAGES = ['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const;
const NOTE_KINDS = ['note', 'call', 'meeting'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- input checks: unknown keys are refused, so a typo never silently does nothing
type Rec = Record<string, unknown>;
const bad = (m: string) => new HttpError(422, m);
const text = (v: unknown, label: string, max: number, required = true) => {
  if (typeof v !== 'string') throw bad(`${label}を入力してください。`);
  const s = v.trim();
  if (required && !s) throw bad(`${label}を入力してください。`);
  if (s.length > max) throw bad(`${label}は${max}文字までです。`);
  return s;
};
const uuid = (v: unknown, label: string) => { if (typeof v !== 'string' || !UUID.test(v)) throw bad(`${label}を選んでください。`); return v; };
const oneOf = <T extends string>(v: unknown, xs: readonly T[], label: string) => { if (!xs.includes(v as T)) throw bad(`${label}が正しくありません。`); return v as T; };
const amount = (v: unknown) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 1e12) throw bad('金額は 0 以上の整数（円）で入力してください。');
  return v;
};
const day = (v: unknown) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) throw bad('完了予定日を入力してください。');
  return v;
};
const only = (b: unknown, keys: string[]): Rec => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('入力の形が正しくありません。');
  const extra = Object.keys(b).filter((k) => !keys.includes(k));
  if (extra.length) throw bad(`使えない項目です: ${extra.join(', ')}`);
  return b as Rec;
};
export const dealId = (v: string) => { if (!UUID.test(v)) throw new HttpError(404, '商談が見つかりません。'); return v; };

const P = (ctx: Ctx, ...rest: unknown[]) => [ctx.tenantId, ctx.userId, ...rest];
const DEAL_COLS = `id, name, account_id, account_name, owner_id, owner_name, stage, amount, close_date, next_step, stage_since, touched_at,
  version, is_open, is_stalled, is_overdue, quiet_days`;

// ---- people
export const listUsers = (db: Db) => db.read(async (q) => (await q(
  'select u.id, u.tenant_id, u.name, r.name as role from rock.app_user u join rock.sales_role r on r.id = u.role_id order by u.sort')).rows);

export const me = (db: Db, ctx: Ctx) => db.read(async (q) => {
  const team = (await q(
    `select u.id, u.name, r.name as role from rock.app_user u join rock.sales_role r on r.id = u.role_id
      where u.id in (select user_id from rock.visible_users($1, $2)) order by u.sort`, P(ctx))).rows;
  return { user: team.find((u) => u.id === ctx.userId), team, isManager: team.length > 1, stallDays: STALL_DAYS };
});

// ---- deals
export const listDeals = (db: Db, ctx: Ctx) => db.read(async (q) => (await q(
  `with ${VISIBLE_DEALS} select ${DEAL_COLS} from v
    where is_open or stage_since > now() - interval '90 days' order by close_date, id`, P(ctx))).rows);

async function readDeal(q: Q, ctx: Ctx, id: string) {
  const deal = (await q(`with ${VISIBLE_DEALS} select ${DEAL_COLS} from v where id = $3`, P(ctx, id))).rows[0];
  if (!deal) throw new HttpError(404, '商談が見つかりません。');
  const events = (await q(
    `select e.id, e.kind, e.body, e.created_at, u.name as actor,
        case when e.kind = 'owner' then (select name from rock.app_user where id::text = e.old_value) else e.old_value end as old_value,
        case when e.kind = 'owner' then (select name from rock.app_user where id::text = e.new_value) else e.new_value end as new_value
      from rock.deal_event e join rock.app_user u on u.id = e.actor_id where e.deal_id = $1 order by e.created_at desc, e.id desc limit 200`, [id])).rows;
  return { ...deal, events };
}
export const getDeal = (db: Db, ctx: Ctx, id: string) => db.read((q) => readDeal(q, ctx, id));

const addEvent = (q: Q, ctx: Ctx, deal: string, kind: string, body: string, a: string | null = null, b: string | null = null) => q(
  'insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1, $3, $2, $4, $5, $6, $7)', P(ctx, deal, kind, body, a, b));

export const createDeal = (db: Db, ctx: Ctx, body: unknown) => db.write(async (q) => {
  const b = only(body, ['name', 'accountId', 'amount', 'closeDate', 'stage', 'ownerId', 'nextStep']);
  const accountId = uuid(b.accountId, '取引先');
  const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');
  const v = [text(b.name, '商談名', 100), oneOf(b.stage ?? 'contact', STAGES, 'ステージ'), amount(b.amount), day(b.closeDate), text(b.nextStep ?? '', '次の一手', 200, false)];
  await assertAssignable(q, ctx, ownerId);
  if (!(await q('select 1 from rock.account where id = $1 and tenant_id = $2', [accountId, ctx.tenantId])).rowCount) throw bad('取引先を選んでください。');
  const id = (await q(
    `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, next_step) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [ctx.tenantId, accountId, ownerId, ...v])).rows[0].id;
  await addEvent(q, ctx, id, 'created', '');
  return readDeal(q, ctx, id);
});

/** Every change to a deal: stage moves on the board, edits in the drawer, handing over to someone else. */
export const updateDeal = (db: Db, ctx: Ctx, id: string, body: unknown) => db.write(async (q) => {
  const b = only(body, ['version', 'name', 'stage', 'amount', 'closeDate', 'nextStep', 'ownerId']);
  const cur = await dealForUpdate(q, ctx, id);
  if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
  const next = {
    name: b.name === undefined ? cur.name : text(b.name, '商談名', 100),
    stage: b.stage === undefined ? cur.stage : oneOf(b.stage, STAGES, 'ステージ'),
    amount: b.amount === undefined ? cur.amount : amount(b.amount),
    close_date: b.closeDate === undefined ? cur.close_date : day(b.closeDate),
    next_step: b.nextStep === undefined ? cur.next_step : text(b.nextStep, '次の一手', 200, false),
    owner_id: b.ownerId === undefined ? cur.owner_id : uuid(b.ownerId, '担当者'),
  };
  const kinds = { name: 'name', stage: 'stage', amount: 'amount', close_date: 'close_date', next_step: 'next_step', owner_id: 'owner' } as const;
  const changed = (Object.keys(kinds) as (keyof typeof kinds)[]).filter((k) => next[k] !== cur[k]);
  if (changed.length) {
    if (changed.includes('owner_id')) await assertAssignable(q, ctx, next.owner_id);
    await q(
      `update rock.deal set name = $2, stage = $3, amount = $4, close_date = $5, next_step = $6, owner_id = $7, version = version + 1, touched_at = now(),
         stage_since = case when stage <> $3 then now() else stage_since end where id = $1`,
      [id, next.name, next.stage, next.amount, next.close_date, next.next_step, next.owner_id]);
    for (const k of changed) await addEvent(q, ctx, id, kinds[k], '', String(cur[k]), String(next[k]));
  }
  return readDeal(q, ctx, id);
});

export const addNote = (db: Db, ctx: Ctx, id: string, body: unknown) => db.write(async (q) => {
  const b = only(body, ['kind', 'body']);
  const kind = oneOf(b.kind, NOTE_KINDS, '種類'); const t = text(b.body, 'メモ', 2000);
  await dealForUpdate(q, ctx, id);
  await addEvent(q, ctx, id, kind, t);
  await q('update rock.deal set touched_at = now() where id = $1', [id]); // no version bump: a note never conflicts with an edit
  return readDeal(q, ctx, id);
});

// ---- accounts: names are shared by the whole tenant; the deal figures on them are only the caller's visible deals
export const listAccounts = (db: Db, ctx: Ctx) => db.read(async (q) => (await q(
  `with ${VISIBLE_DEALS}
   select a.id, a.name, a.industry, a.owner_id, u.name as owner_name, a.version,
     a.owner_id in (select user_id from rock.visible_users($1, $2)) as can_edit,
     count(v.id) filter (where v.is_open)::int as open_count, coalesce(sum(v.amount) filter (where v.is_open), 0)::bigint as open_amount,
     count(v.id) filter (where v.is_stalled)::int as stalled_count, max(v.touched_at) as last_touched
   from rock.account a join rock.app_user u on u.id = a.owner_id left join v on v.account_id = a.id
   where a.tenant_id = $1 group by a.id, u.name order by open_amount desc, a.name`, P(ctx))).rows);

export const createAccount = (db: Db, ctx: Ctx, body: unknown) => db.write(async (q) => {
  const b = only(body, ['name', 'industry']);
  return (await q('insert into rock.account (tenant_id, owner_id, name, industry) values ($1, $2, $3, $4) returning id, name',
    P(ctx, text(b.name, '取引先名', 100), text(b.industry ?? '', '業種', 40, false)))).rows[0];
});

export const updateAccount = (db: Db, ctx: Ctx, id: string, body: unknown) => db.write(async (q) => {
  const b = only(body, ['version', 'name', 'industry']);
  if (!UUID.test(id)) throw new HttpError(404, '取引先が見つかりません。');
  const cur = (await q('select *, owner_id in (select user_id from rock.visible_users($1, $2)) as can_edit from rock.account where id = $3 and tenant_id = $1 for update', P(ctx, id))).rows[0];
  if (!cur) throw new HttpError(404, '取引先が見つかりません。');
  if (!cur.can_edit) throw new HttpError(403, 'この取引先は、担当者とその上長だけが編集できます。');
  if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
  return (await q('update rock.account set name = $2, industry = $3, version = version + 1 where id = $1 returning id, name',
    [id, text(b.name ?? cur.name, '取引先名', 100), text(b.industry ?? cur.industry, '業種', 40, false)])).rows[0];
});

// ---- the overview: what a manager needs before the weekly review, without asking anyone
export const overview = (db: Db, ctx: Ctx) => db.read(async (q) => {
  const kpi = (await q(
    `with ${VISIBLE_DEALS} select
       count(*) filter (where is_open)::int as open_count, coalesce(sum(amount) filter (where is_open), 0)::bigint as open_amount,
       count(*) filter (where is_stalled)::int as stalled_count, coalesce(sum(amount) filter (where is_stalled), 0)::bigint as stalled_amount,
       count(*) filter (where is_overdue)::int as overdue_count, coalesce(sum(amount) filter (where is_overdue), 0)::bigint as overdue_amount,
       count(*) filter (where is_open and date_trunc('month', close_date) = date_trunc('month', current_date))::int as closing_count,
       coalesce(sum(amount) filter (where is_open and date_trunc('month', close_date) = date_trunc('month', current_date)), 0)::bigint as closing_amount,
       count(*) filter (where stage = 'won' and stage_since >= date_trunc('month', now()))::int as won_count,
       coalesce(sum(amount) filter (where stage = 'won' and stage_since >= date_trunc('month', now())), 0)::bigint as won_amount
     from v`, P(ctx))).rows[0];
  const stages = (await q(
    `with ${VISIBLE_DEALS} select stage, count(*)::int as count, sum(amount)::bigint as amount,
       count(*) filter (where is_stalled)::int as stalled_count, coalesce(sum(amount) filter (where is_stalled), 0)::bigint as stalled_amount
     from v where is_open group by stage`, P(ctx))).rows;
  const members = (await q(
    `with ${VISIBLE_DEALS} select owner_id, owner_name, stage, count(*)::int as count, sum(amount)::bigint as amount,
       count(*) filter (where is_stalled)::int as stalled_count, max(touched_at) as last_touched
     from v where is_open group by owner_id, owner_name, stage`, P(ctx))).rows;
  const attention = (await q(
    `with ${VISIBLE_DEALS} select ${DEAL_COLS} from v where is_stalled or is_overdue
      order by is_stalled desc, quiet_days desc, amount desc, id limit 50`, P(ctx))).rows;
  const moves = (await q(
    `with ${VISIBLE_DEALS} select e.id, e.kind, e.old_value, e.new_value, e.created_at, v.id as deal_id, v.name, v.account_name, v.owner_name, v.amount
      from rock.deal_event e join v on v.id = e.deal_id
      where e.created_at > now() - interval '7 days' and e.kind in ('stage', 'amount', 'close_date', 'created')
      order by e.created_at desc, e.id desc limit 30`, P(ctx))).rows;
  return { kpi, stages, members, attention, moves };
});
