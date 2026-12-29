import type { Context, Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { type Ctx, HttpError, dealForUpdate, dealReadablePredicate, dealWritablePredicate, ownerVisiblePredicate } from '../access.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, validatePatch } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson, requireId } from '../http.ts';
import { bad, only, text } from '../validation.ts';

// Rich notes / minutes backed by rock.note_document. Rock owns id/version and attachments;
// Nobita owns the opaque document JSON in doc (outside AccessKit's catalog fields).
const MAX_DOC_CHARS = 512 * 1024;
const TITLE_MAX = 200;

type NoteDocumentRow = {
  id: string;
  tenant_id: string;
  deal_id: string | null;
  account_id: string | null;
  title: string;
  doc: unknown;
  version: number;
  created_by: string;
  updated_by: string;
  created_at: string | Date;
  updated_at: string | Date;
  archived_at?: string | Date | null;
};

type NoteDocumentDto = {
  id: string;
  deal_id: string | null;
  account_id: string | null;
  title: string;
  doc: unknown;
  version: number;
  created_by: string;
  created_by_name: string;
  updated_by: string;
  updated_by_name: string;
  created_at: string | Date;
  updated_at: string | Date;
};

const DOC_SELECT = `n.id, n.deal_id, n.account_id, n.title, n.doc, n.version,
  n.created_by, cu.name as created_by_name, n.updated_by, uu.name as updated_by_name,
  n.created_at, n.updated_at`;
const DOC_FROM = `rock.note_document n
  join rock.app_user cu on cu.id = n.created_by and cu.tenant_id = n.tenant_id
  join rock.app_user uu on uu.id = n.updated_by and uu.tenant_id = n.tenant_id`;

// Layer 2 row visibility: deal documents follow deal sharing predicates (read vs write);
// account documents follow the account owner's team visibility.
const DEAL_VISIBLE = `exists (
  select 1 from rock.deal d
  where d.id = n.deal_id and d.tenant_id = n.tenant_id and d.archived_at is null
    and ${dealReadablePredicate('d', '$1', '$2')}
)`;
const DEAL_WRITABLE = `exists (
  select 1 from rock.deal d
  where d.id = n.deal_id and d.tenant_id = n.tenant_id and d.archived_at is null
    and ${dealWritablePredicate('d', '$1', '$2')}
)`;
const ACCOUNT_VISIBLE = `exists (
  select 1 from rock.account a
  where a.id = n.account_id and a.tenant_id = n.tenant_id and a.archived_at is null
    and ${ownerVisiblePredicate('a.owner_id', '$1', '$2')}
)`;
const DOC_VISIBLE = `(${DEAL_VISIBLE} or ${ACCOUNT_VISIBLE})`;
const DOC_WRITABLE = `(${DEAL_WRITABLE} or ${ACCOUNT_VISIBLE})`;

function toDto(row: Record<string, any>): NoteDocumentDto {
  return {
    id: row.id,
    deal_id: row.deal_id,
    account_id: row.account_id,
    title: row.title,
    doc: row.doc,
    version: row.version,
    created_by: row.created_by,
    created_by_name: row.created_by_name,
    updated_by: row.updated_by,
    updated_by_name: row.updated_by_name,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Host validation for the opaque Nobita JSON: a plain object serialized within 512 KiB. */
function normalizeDoc(value: unknown): string {
  if (value === undefined) throw bad('doc を指定してください。');
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw bad('doc は JSON オブジェクトで指定してください。');
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw bad('doc は JSON オブジェクトで指定してください。');
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw bad('doc を JSON に変換できません。');
  }
  if (typeof json !== 'string') throw bad('doc は JSON オブジェクトで指定してください。');
  if (json.length > MAX_DOC_CHARS) throw bad('doc は 512KiB 以内にしてください。');
  return json;
}

function assertVersion(bodyVersion: unknown, current: number): void {
  if (bodyVersion !== current) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
}

const dealDocumentId = (raw: string) => requireId(raw, '商談が見つかりません。');
const accountDocumentId = (raw: string) => requireId(raw, '取引先が見つかりません。');
const documentId = (raw: string) => requireId(raw, '文書が見つかりません。');

async function assertVisibleDeal(q: Q, ctx: Ctx, id: string): Promise<void> {
  const r = await q(
    `select 1 from rock.deal d
      where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
        and ${dealReadablePredicate('d', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rowCount) throw new HttpError(404, '商談が見つかりません。');
}

async function assertVisibleAccount(q: Q, ctx: Ctx, id: string, lock = false): Promise<void> {
  const r = await q(
    `select 1 from rock.account a
      where a.id = $3 and a.tenant_id = $1 and a.archived_at is null
        and ${ownerVisiblePredicate('a.owner_id', '$1', '$2')}${lock ? ' for share' : ''}`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rowCount) throw new HttpError(404, '取引先が見つかりません。');
}

async function documentDto(q: Q, ctx: Ctx, id: string): Promise<NoteDocumentDto> {
  const r = await q(`select ${DOC_SELECT} from ${DOC_FROM} where n.id = $1 and n.tenant_id = $2`, [id, ctx.tenantId]);
  if (!r.rows[0]) throw new HttpError(404, '文書が見つかりません。');
  return toDto(r.rows[0]);
}

/**
 * Locks one writable, non-archived document for an update or archive.
 * For deal documents, acquires the parent rock.deal row lock FIRST (deal -> note_document)
 * to match ADR-0008 §2.6 / §2.10 and avoid deadlocks with AI worker context/submit transactions.
 * Re-checks deal_id equality after locking the document row. Invisible and missing look the same.
 */
async function visibleDocumentForUpdate(q: Q, ctx: Ctx, id: string): Promise<NoteDocumentRow> {
  // Non-locking peek to learn whether the document belongs to a deal.
  const peek = (await q(
    `select deal_id from rock.note_document where id = $1 and tenant_id = $2 and archived_at is null`,
    [id, ctx.tenantId],
  )).rows[0] as { deal_id: string | null } | undefined;
  if (!peek) throw new HttpError(404, '文書が見つかりません。');

  const peekDealId = peek.deal_id ? String(peek.deal_id) : null;
  if (peekDealId) {
    // Lock order: deal FOR UPDATE -> note_document FOR UPDATE.
    // Enforce writable visibility on the deal so unauthorized callers still receive 404 without modifying deal columns.
    const dealRow = (await q(
      `select d.id from rock.deal d
        where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
          and ${dealWritablePredicate('d', '$1', '$2')}
        for update`,
      [ctx.tenantId, ctx.userId, peekDealId],
    )).rows[0];
    if (!dealRow) throw new HttpError(404, '文書が見つかりません。');
  }

  const r = await q(
    `select n.* from rock.note_document n
      where n.id = $3 and n.tenant_id = $1 and n.archived_at is null and ${DOC_WRITABLE}
      for update`,
    [ctx.tenantId, ctx.userId, id],
  );
  const locked = r.rows[0] as NoteDocumentRow | undefined;
  if (!locked) throw new HttpError(404, '文書が見つかりません。');
  // Re-verify deal_id matches what we locked (fail closed as retryable if mutated concurrently).
  const lockedDealId = locked.deal_id ? String(locked.deal_id) : null;
  if (lockedDealId !== peekDealId) {
    throw new HttpError(409, '文書が同時に更新されました。最新の内容を読み直してください。');
  }
  return locked;
}

async function listDealDocuments(db: Db, ctx: Ctx, rawId: string): Promise<NoteDocumentDto[]> {
  const id = dealDocumentId(rawId);
  return db.read(async (q) => {
    await assertVisibleDeal(q, ctx, id);
    assertAllowed(ctx, 'NoteDocument', 'read');
    const r = await q(
      `select ${DOC_SELECT} from ${DOC_FROM}
        where n.tenant_id = $1 and n.deal_id = $2 and n.archived_at is null
        order by n.updated_at desc, n.id desc`,
      [ctx.tenantId, id],
    );
    return r.rows.map(toDto);
  });
}

async function listAccountDocuments(db: Db, ctx: Ctx, rawId: string): Promise<NoteDocumentDto[]> {
  const id = accountDocumentId(rawId);
  return db.read(async (q) => {
    await assertVisibleAccount(q, ctx, id);
    assertAllowed(ctx, 'NoteDocument', 'read');
    const r = await q(
      `select ${DOC_SELECT} from ${DOC_FROM}
        where n.tenant_id = $1 and n.account_id = $2 and n.archived_at is null
        order by n.updated_at desc, n.id desc`,
      [ctx.tenantId, id],
    );
    return r.rows.map(toDto);
  });
}

async function getDocument(db: Db, ctx: Ctx, rawId: string): Promise<NoteDocumentDto> {
  const id = documentId(rawId);
  return readWithDeniedAudit(
    db, ctx,
    { action: 'document.read', objectType: 'note_document', objectId: id, operation: 'read', existenceCheck: { table: 'note_document', id } },
    () => db.read(async (q) => {
      const row = (await q(
        `select n.id, n.version from rock.note_document n
          where n.id = $3 and n.tenant_id = $1 and n.archived_at is null and ${DOC_VISIBLE}`,
        [ctx.tenantId, ctx.userId, id],
      )).rows[0] as { id: string; version: number } | undefined;
      if (!row) throw new HttpError(404, '文書が見つかりません。');
      assertAllowed(ctx, 'NoteDocument', 'read', row);
      return documentDto(q, ctx, id);
    }),
  );
}

async function addDealDocumentEvent(q: Q, ctx: Ctx, dealId: string, title: string, verb: '作成' | '更新'): Promise<void> {
  await q(
    `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
     values ($1, $2, $3, 'document', $4)`,
    [ctx.tenantId, dealId, ctx.userId, `議事録『${title}』を${verb}`],
  );
  await q('update rock.deal set touched_at = now() where id = $1 and tenant_id = $2', [dealId, ctx.tenantId]);
}

async function createDealDocument(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<NoteDocumentDto> {
  const dealId = dealDocumentId(rawId);
  return writeWithDeniedAudit(db, ctx, { action: 'document.create', objectType: 'document' }, async (q) => {
    const b = only(body, ['title', 'doc']);
    assertAllowed(ctx, 'NoteDocument', 'create');
    const title = text(b.title, 'タイトル', TITLE_MAX);
    const docJson = normalizeDoc(b.doc);
    await dealForUpdate(q, ctx, dealId);
    const inserted = (await q(
      `insert into rock.note_document (tenant_id, deal_id, account_id, title, doc, created_by, updated_by)
       values ($1, $2, null, $3, $4::jsonb, $5, $5) returning id`,
      [ctx.tenantId, dealId, title, docJson, ctx.userId],
    )).rows[0] as { id: string };
    await addDealDocumentEvent(q, ctx, dealId, title, '作成');
    await recordAudit(q, ctx, { action: 'document.create', objectType: 'document', objectId: inserted.id, detail: { dealId, title } });
    await emitEvent(q, ctx, { type: 'document.created', aggregateType: 'document', aggregateId: inserted.id, payload: { dealId, accountId: null, title } });
    return documentDto(q, ctx, inserted.id);
  });
}

async function createAccountDocument(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<NoteDocumentDto> {
  const accountId = accountDocumentId(rawId);
  return writeWithDeniedAudit(db, ctx, { action: 'document.create', objectType: 'document' }, async (q) => {
    const b = only(body, ['title', 'doc']);
    assertAllowed(ctx, 'NoteDocument', 'create');
    const title = text(b.title, 'タイトル', TITLE_MAX);
    const docJson = normalizeDoc(b.doc);
    await assertVisibleAccount(q, ctx, accountId, true);
    const inserted = (await q(
      `insert into rock.note_document (tenant_id, deal_id, account_id, title, doc, created_by, updated_by)
       values ($1, null, $2, $3, $4::jsonb, $5, $5) returning id`,
      [ctx.tenantId, accountId, title, docJson, ctx.userId],
    )).rows[0] as { id: string };
    await recordAudit(q, ctx, { action: 'document.create', objectType: 'document', objectId: inserted.id, detail: { accountId, title } });
    await emitEvent(q, ctx, { type: 'document.created', aggregateType: 'document', aggregateId: inserted.id, payload: { dealId: null, accountId, title } });
    return documentDto(q, ctx, inserted.id);
  });
}

async function updateDocument(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<NoteDocumentDto> {
  const id = documentId(rawId);
  return writeWithDeniedAudit(db, ctx, { action: 'document.update', objectType: 'document', objectId: id, operation: 'update', existenceCheck: { table: 'note_document', id } }, async (q) => {
    const b = only(body, ['version', 'title', 'doc']);
    const cur = await visibleDocumentForUpdate(q, ctx, id);
    assertAllowed(ctx, 'NoteDocument', 'update', cur);
    assertVersion(b.version, cur.version);
    if (b.title === undefined && b.doc === undefined) throw bad('変更する項目がありません。');
    let nextTitle = cur.title;
    if (b.title !== undefined) {
      // AccessKit validates the catalog field title on update; doc is host-validated below.
      const checked = validatePatch(ctx, 'NoteDocument', cur, { title: b.title });
      nextTitle = text(checked.title, 'タイトル', TITLE_MAX);
    }
    const docJson = b.doc === undefined ? JSON.stringify(cur.doc) : normalizeDoc(b.doc);
    const fields: string[] = [];
    if (nextTitle !== cur.title) fields.push('title');
    if (b.doc !== undefined) fields.push('doc');
    await q(
      `update rock.note_document
          set title = $2, doc = $3::jsonb, version = version + 1, updated_by = $4, updated_at = now()
        where id = $1 and tenant_id = $5`,
      [id, nextTitle, docJson, ctx.userId, ctx.tenantId],
    );
    if (cur.deal_id) await addDealDocumentEvent(q, ctx, cur.deal_id, nextTitle, '更新');
    await recordAudit(q, ctx, {
      action: 'document.update', objectType: 'document', objectId: id,
      detail: { fields, ...(cur.deal_id ? { dealId: cur.deal_id } : { accountId: cur.account_id }) },
    });
    await emitEvent(q, ctx, {
      type: 'document.updated', aggregateType: 'document', aggregateId: id,
      payload: { fields, title: nextTitle, dealId: cur.deal_id, accountId: cur.account_id, version: cur.version + 1 },
    });
    return documentDto(q, ctx, id);
  });
}

async function archiveDocument(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<NoteDocumentDto> {
  const id = documentId(rawId);
  return writeWithDeniedAudit(db, ctx, { action: 'document.archive', objectType: 'document', objectId: id, operation: 'delete', existenceCheck: { table: 'note_document', id } }, async (q) => {
    const b = only(body, ['version']);
    const cur = await visibleDocumentForUpdate(q, ctx, id);
    assertAllowed(ctx, 'NoteDocument', 'archive', cur);
    assertVersion(b.version, cur.version);
    await q(
      `update rock.note_document
          set archived_at = now(), updated_by = $2, version = version + 1, updated_at = now()
        where id = $1 and tenant_id = $3`,
      [id, ctx.userId, ctx.tenantId],
    );
    await recordAudit(q, ctx, {
      action: 'document.archive', objectType: 'document', objectId: id,
      detail: { title: cur.title, ...(cur.deal_id ? { dealId: cur.deal_id } : { accountId: cur.account_id }) },
    });
    await emitEvent(q, ctx, {
      type: 'document.archived', aggregateType: 'document', aggregateId: id,
      payload: { title: cur.title, dealId: cur.deal_id, accountId: cur.account_id, version: cur.version + 1 },
    });
    return documentDto(q, ctx, id);
  });
}

export function mountDocuments(app: Hono<AppEnv>, db: Db): void {
  const routeId = (c: Context): string => c.req.param('id') ?? '';
  app.get('/deals/:id/documents', async (c) => c.json(await listDealDocuments(db, c.var.ctx, routeId(c))));
  app.post('/deals/:id/documents', async (c: Context) => c.json(await createDealDocument(db, c.var.ctx, routeId(c), await readJson(c)), 201));
  app.get('/accounts/:id/documents', async (c) => c.json(await listAccountDocuments(db, c.var.ctx, routeId(c))));
  app.post('/accounts/:id/documents', async (c: Context) => c.json(await createAccountDocument(db, c.var.ctx, routeId(c), await readJson(c)), 201));
  app.get('/documents/:id', async (c) => c.json(await getDocument(db, c.var.ctx, routeId(c))));
  app.patch('/documents/:id', async (c: Context) => c.json(await updateDocument(db, c.var.ctx, routeId(c), await readJson(c))));
  app.post('/documents/:id/archive', async (c: Context) => c.json(await archiveDocument(db, c.var.ctx, routeId(c), await readJson(c))));
}
