// Synthetic data. All companies and people are invented. Dates are relative to today so the demo never goes stale.
import type { Q } from './index.ts';

const id = (kind: number, n: number) => `00000000-0000-4000-8000-${String(kind).padStart(4, '0')}${String(n).padStart(8, '0')}`;
export const TENANT = id(1, 1);
const ROLES: [number, number | null, string][] = [[1, null, '営業部長'], [2, 1, '東日本課長'], [3, 1, '西日本課長'], [4, 2, '東日本担当'], [5, 3, '西日本担当']];
const PEOPLE: [number, string, string, string][] = [
  [1, '森川 玲', 'morikawa@rock.example', '営業部長'], [2, '白石 悠', 'shiraishi@rock.example', '営業課長'], [3, '黒田 杏', 'kuroda@rock.example', '営業課長'],
  [4, '青木 陽', 'aoki@rock.example', '営業担当'], [4, '藤野 澪', 'fujino@rock.example', '営業担当'], [4, '真鍋 樹', 'manabe@rock.example', '営業担当'],
  [5, '小柳 凪', 'koyanagi@rock.example', '営業担当'], [5, '早瀬 律', 'hayase@rock.example', '営業担当'], [5, '三枝 遥', 'saegusa@rock.example', '営業担当'],
];
export const USER = {
  director: id(3, 1), east: id(3, 2), west: id(3, 3),
  aoki: id(3, 4), fujino: id(3, 5), manabe: id(3, 6), koyanagi: id(3, 7), hayase: id(3, 8), saegusa: id(3, 9),
};
const COMPANIES: [string, string][] = [
  ['ひばり精機', '製造'], ['みなと物流', '運輸'], ['あおば食品', '食品'], ['つばめ電装', '製造'], ['北斗リテール', '小売'], ['若葉ケアサービス', '介護'],
  ['すばる建材', '建設'], ['千景ホテルズ', '宿泊'], ['ミカゲ化成', '化学'], ['やまびこ学園', '教育'], ['なぎさ水産', '食品'], ['アカツキ印刷', '印刷'],
  ['しらかば不動産', '不動産'], ['こだま通信工業', '通信'], ['ふたば農園', '農業'], ['はるか観光', '旅行'], ['かがみ光学', '製造'], ['まつかぜ倉庫', '運輸'],
];
const DEAL_PRODUCTS = ['在庫管理システム刷新', '受発注クラウド導入', '保守契約の更新', '倉庫ハンディ端末', '生産計画ツール', '拠点ネットワーク更改', '勤怠・シフト管理', '顧客ポータル構築', '帳票電子化', 'データ連携基盤'];
const NEXT = ['見積の前提を確認する電話', '決裁者との面談を設定', '導入スケジュール案を送付', 'デモの日程調整', '競合比較の資料を用意', '契約書の修正点を確認', '現場ヒアリングの実施'];
const NOTES: [string, string][] = [
  ['call', '担当者と電話。予算は来年度分で確保済みとのこと。'], ['meeting', '現場の課題をヒアリング。手作業の転記が月40時間ほど。'],
  ['note', '競合は1社。価格より導入支援の手厚さを重視している。'], ['call', '決裁者が出張中。来週あらためて連絡する。'],
  ['meeting', 'デモを実施。現場の反応は良い。権限まわりの質問が多い。'], ['note', '法務の確認待ち。契約条件の修正は小さい見込み。'],
];
const STAGES = ['contact', 'discovery', 'proposal', 'negotiation'];

const CONTACT_NAMES = ['佐藤 健', '鈴木 花子', '高橋 直樹', '田中 美咲', '伊藤 翔', '渡辺 真由', '山本 大輔', '中村 彩', '小林 拓也', '加藤 由紀',
  '吉田 優斗', '山田 沙織', '佐々木 隼人', '山口 恵', '松本 隆', '井上 七海', '木村 誠', '林 千尋', '清水 亮', '山崎 里奈',
  '池田 和真', '阿部 茉奈', '橋本 剛', '石川 遥', '中島 修', '前田 琴音', '藤田 洋平', '小川 明日香', '岡田 創', '長谷川 芽衣',
  '後藤 圭', '近藤 沙耶', '斎藤 大和', '藤井 美月', '西村 涼', '青野 佳奈'];
const CONTACT_TITLES = ['部長', '課長', '担当', 'マネージャー', '主任'];
const DEPARTMENTS = ['情報システム部', '調達部', '営業部', '生産管理部', '財務部', '総務部'];
const LEAD_SOURCES = ['web', 'referral', 'event', 'outbound', 'phone', 'other'];
const LEAD_STATUSES = ['new', 'working', 'qualified', 'new', 'working', 'qualified', 'unqualified', 'new', 'working'];
const LEAD_NOTES = ['展示会で名刺を交換。在庫管理の相談あり。', '紹介経由。来期の予算化を検討中。', 'Web問い合わせ。デモ希望。', '電話で問い合わせ。現行システムの保守期限が近い。'];

const CATALOG: { code: string; name: string; category: string; unit: string; price: number; desc: string }[] = [
  { code: 'SRV-INS', name: '導入支援サービス', category: 'サービス', unit: '式', price: 1_200_000, desc: '要件定義から初期導入までを支援' },
  { code: 'SRV-TRN', name: '管理者研修', category: 'サービス', unit: '回', price: 450_000, desc: '管理者向けの操作・運用研修' },
  { code: 'LIC-CRM', name: 'Rock CRM ライセンス（年間）', category: 'ソフトウェア', unit: '式', price: 2_400_000, desc: '標準機能の年間利用ライセンス' },
  { code: 'LIC-API', name: 'データ連携オプション', category: 'ソフトウェア', unit: '式', price: 980_000, desc: '外部システムとの連携基盤' },
  { code: 'HW-HHT', name: '倉庫ハンディ端末', category: 'ハードウェア', unit: '台', price: 180_000, desc: 'バーコード読取対応の業務端末' },
  { code: 'HW-GW', name: '拠点ネットワーク機器', category: 'ハードウェア', unit: '台', price: 620_000, desc: '冗長構成のルーター・スイッチ一式' },
  { code: 'SUP-STD', name: '標準サポート（年間）', category: 'サポート', unit: '式', price: 600_000, desc: '平日メール・電話サポート' },
  { code: 'SRV-MIG', name: 'データ移行サービス', category: 'サービス', unit: '式', price: 850_000, desc: '既存データの移行と検証' },
  { code: 'SRV-BPR', name: '業務設計コンサルティング', category: 'サービス', unit: '式', price: 1_500_000, desc: '業務フローの整理と改善提案' },
  { code: 'SRV-EDU', name: '現場向け操作研修', category: 'サービス', unit: '回', price: 280_000, desc: '現場担当者向けの操作研修' },
];

export async function seed(q: Q): Promise<void> {
  let s = 20261222;
  const rnd = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const pick = <T,>(xs: T[]) => xs[int(0, xs.length - 1)];

  await q('insert into rock.tenant values ($1, $2)', [TENANT, 'デモ株式会社']);
  for (const [n, parent, name] of ROLES) await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin, sort) values ($1, $2, $3, $4, $5, $6)', [id(2, n), TENANT, parent && id(2, parent), name, n === 1, n]);
  for (const [i, [role, name, email, title]] of PEOPLE.entries()) await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title) values ($1, $2, $3, $4, $5, $6, $7)', [id(3, i + 1), TENANT, id(2, role), name, i, email, title]);

  const reps = [4, 5, 6, 7, 8, 9].map((n) => id(3, n));
  const accountOwners: string[] = [];
  for (const [i, [name, industry]] of COMPANIES.entries()) {
    const owner = reps[i % 6];
    accountOwners.push(owner);
    await q(`insert into rock.account (id, tenant_id, name, industry, website, phone, address, description, owner_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() - interval '200 days', now() - interval '200 days')`,
      [id(4, i + 1), TENANT, name, industry, `https://example.test/${i + 1}`, `03-5550-${String(1000 + i)}`, `東京都（合成）${i + 1}区`, `${name}は合成データ上の取引先です。`, owner]);
  }

  // ---- deals: same generator as the MVP so the stall-detection baseline stays comparable
  let n = 0;
  const deals: { id: string; owner: string; stage: string; account: number }[] = [];
  const deal = async (rep: number, stage: string, quietDays: number, closeInDays: number) => {
    n += 1;
    const account = 1 + rep + 6 * int(0, 2); // one of this rep's three accounts
    const at = Math.max(0, STAGES.indexOf(stage) < 0 ? 3 : STAGES.indexOf(stage));
    const stageDays = quietDays + int(0, 6);
    const created = stageDays + (at + 1) * int(7, 16);
    const dealId = id(5, n); const owner = reps[rep];
    const amount = int(6, 90) * 100_000 * (rnd() < 0.18 ? 5 : 1);
    const closed = stage === 'won' || stage === 'lost';
    await q(`insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, stage_since, touched_at, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, current_date + $7::int, $8, $9, now() - make_interval(days => $10), now() - make_interval(days => $11, hours => 1), now() - make_interval(days => $12), now() - make_interval(days => $11, hours => 1))`,
      [dealId, TENANT, id(4, account), pick(DEAL_PRODUCTS), stage, amount, closeInDays, closed || rnd() < 0.2 ? '' : pick(NEXT), owner, closed ? quietDays : stageDays, quietDays, created]);
    const ev = (kind: string, days: number, body = '', a: string | null = null, b: string | null = null) =>
      q(`insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at) values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8, hours => 1))`,
        [TENANT, dealId, owner, kind, body, a, b, days]);
    await ev('created', created);
    const path = closed ? [...STAGES, stage] : STAGES.slice(0, at + 1);
    for (let k = 1; k < path.length; k++) {
      const last = closed ? stageDays : stageDays;
      await ev('stage', Math.round(created - ((created - last) * k) / (path.length - 1)), '', path[k - 1], path[k]);
    }
    if (!closed) { const [kind, body] = pick(NOTES); await ev(kind, quietDays, body); }
    deals.push({ id: dealId, owner, stage, account });
  };
  for (let rep = 0; rep < 6; rep++) {
    const neglect = rep === 2 || rep === 4; // two reps with several quiet deals, so there is something to find
    for (const stage of STAGES) {
      await deal(rep, stage, neglect && rnd() < 0.7 ? int(15, 38) : int(0, 6), int(12, 75));
      if (rnd() < 0.75) await deal(rep, stage, rnd() < 0.2 ? int(14, 24) : int(0, 10), rnd() < 0.2 ? -int(1, 12) : int(5, 60));
    }
    await deal(rep, 'won', int(1, 16), -int(0, 9));
    if (rep % 2 === 0) await deal(rep, 'lost', int(2, 20), -int(0, 9));
  }

  // ---- contacts: two per account, owned by the account owner. The first is the primary contact.
  let contactNo = 0;
  for (let a = 0; a < COMPANIES.length; a++) {
    const owner = accountOwners[a];
    for (let k = 0; k < 2; k++) {
      contactNo += 1;
      const name = CONTACT_NAMES[(contactNo - 1) % CONTACT_NAMES.length];
      const title = CONTACT_TITLES[(a + k) % CONTACT_TITLES.length];
      const department = DEPARTMENTS[(a * 2 + k) % DEPARTMENTS.length];
      const mobile = contactNo % 3 === 0 ? `090-5550-${String(2000 + contactNo)}` : '';
      await q(`insert into rock.contact (id, tenant_id, account_id, name, title, department, email, phone, mobile, is_primary, owner_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() - interval '120 days', now() - interval '120 days')`,
        [id(6, contactNo), TENANT, id(4, a + 1), name, title, department, `contact${contactNo}@example.test`, `03-5550-${String(3000 + contactNo)}`, mobile, k === 0, owner]);
    }
  }

  // ---- leads: three per rep, spread over statuses. None is converted yet so the demo can convert them.
  const leadBase = Date.now();
  for (let i = 0; i < 18; i++) {
    const owner = reps[i % 6];
    const status = LEAD_STATUSES[i % LEAD_STATUSES.length];
    await q(`insert into rock.lead (id, tenant_id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id, created_at, updated_at, touched_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() - make_interval(days => $13), now() - make_interval(days => $14), now() - make_interval(days => $14))`,
      [id(7, i + 1), TENANT, `見込み商会${i + 1}`, `担当者${i + 1}`, '購買担当', `lead${i + 1}@example.test`, `03-5550-${String(4000 + i)}`, LEAD_SOURCES[i % LEAD_SOURCES.length], status,
        int(3, 30) * 100_000, LEAD_NOTES[i % LEAD_NOTES.length], owner, int(10, 45), int(1, 12)]);
  }
  void leadBase;

  // ---- tasks / planned activities on open deals, owned by the deal owner
  const openDeals = deals.filter((d) => STAGES.includes(d.stage));
  const TASK_KINDS = ['todo', 'call', 'meeting', 'email'];
  const TASK_TITLES = ['見積内容を電話で確認', '決裁者との打ち合わせを設定', '導入スケジュール案をメールで送る', '競合比較の資料を作る', '契約条件の確認', '現場ヒアリングの準備', 'デモ環境を準備する', '社内の稟議状況を確認'];
  for (let i = 0; i < 24; i++) {
    const d = openDeals[i % openDeals.length];
    const status = i % 6 === 5 ? 'done' : 'open';
    const kind = TASK_KINDS[i % TASK_KINDS.length];
    const dueOffset = status === 'done' ? -int(1, 8) : (i % 7 === 0 ? -int(1, 4) : int(0, 14));
    await q(`insert into rock.task (id, tenant_id, title, kind, status, priority, due_date, notes, assignee_id, created_by, deal_id, account_id, completed_at, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, current_date + $7::int, $8, $9, $9, $10, $11, $12, now() - make_interval(days => $13), now() - interval '1 day')`,
      [id(8, i + 1), TENANT, TASK_TITLES[i % TASK_TITLES.length], kind, status, i % 5 === 0 ? 'high' : 'normal', dueOffset, status === 'done' ? '完了' : '', d.owner, d.id, id(4, d.account), status === 'done' ? new Date() : null, int(0, 6)]);
  }

  // ---- product catalog
  for (const [i, p] of CATALOG.entries()) {
    await q('insert into rock.product (id, tenant_id, code, name, category, unit, unit_price, description, active) values ($1, $2, $3, $4, $5, $6, $7, $8, true)',
      [id(9, i + 1), TENANT, p.code, p.name, p.category, p.unit, p.price, p.desc]);
  }
  const products = CATALOG.map((p, i) => ({ id: id(9, i + 1), ...p }));

  // ---- quotes: six drafts (one with a 15% discount that needs approval) and one confirmed quote
  for (let qi = 1; qi <= 7; qi++) {
    const d = openDeals[(qi * 7) % openDeals.length];
    const discounted = qi === 3;
    const status = qi === 7 ? 'confirmed' : 'draft';
    const quoteId = id(10, qi);
    const lines: { p: typeof products[number]; qty: number; bp: number; gross: number; disc: number; net: number }[] = [];
    for (let li = 0; li < (qi % 2 === 0 ? 2 : 3); li++) {
      const p = products[(qi * 3 + li) % products.length];
      const qty = li === 0 ? 1 : int(1, 3);
      const bp = discounted && li === 0 ? 1500 : 0;
      const gross = p.price * qty;
      const net = Math.round(p.price * qty * (10000 - bp) / 10000);
      lines.push({ p, qty, bp, gross, disc: gross - net, net });
    }
    const subtotal = lines.reduce((a, l) => a + l.gross, 0);
    const total = lines.reduce((a, l) => a + l.net, 0);
    const discountTotal = subtotal - total;
    const requires = discountTotal * 10000 > subtotal * 1000;
    await q(`insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, valid_until, notes, subtotal, discount_total, total, requires_approval, content_revision, version, confirmed_by, confirmed_at, created_by, created_at, updated_at)
      values ($1, $2, $3, $4, $5, $6, current_date + 30, $7, $8, $9, $10, $11, 1, 1, $12, $13, $14, now() - make_interval(days => $15), now() - make_interval(days => $15))`,
      [quoteId, TENANT, d.id, `Q-2026-${String(qi).padStart(4, '0')}`, `${DEAL_PRODUCTS[qi % DEAL_PRODUCTS.length]} 御見積`, status, qi === 3 ? '値引きの条件は上長承認が必要です。' : '', subtotal, discountTotal, total, requires, status === 'confirmed' ? d.owner : null, status === 'confirmed' ? new Date() : null, d.owner, qi]);
    let lineNo = 0;
    for (const l of lines) {
      lineNo += 1;
      await q(`insert into rock.quote_line (tenant_id, quote_id, line_no, product_id, description, quantity, list_unit_price, unit_price, discount_bp, gross_amount, discount_amount, net_amount)
        values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11)`,
        [TENANT, quoteId, lineNo, l.p.id, l.p.name, l.qty, l.p.price, l.bp, l.gross, l.disc, l.net]);
    }
  }

  // ---- custom field definitions and a few sample values
  await q('insert into rock.custom_field_def (id, tenant_id, object_type, key, label, type, options, required, active, sort) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9)', [id(13, 1), TENANT, 'deal', 'competitor', '競合', 'text', '[]', false, 1]);
  await q('insert into rock.custom_field_def (id, tenant_id, object_type, key, label, type, options, required, active, sort) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9)', [id(13, 2), TENANT, 'deal', 'decision_stage', '決裁状況', 'select', JSON.stringify(['予算確保', '稟議中', '決裁済み']), false, 2]);
  await q('insert into rock.custom_field_def (id, tenant_id, object_type, key, label, type, options, required, active, sort) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9)', [id(13, 3), TENANT, 'account', 'employees', '従業員数', 'integer', '[]', false, 1]);
  for (const [i, d] of openDeals.entries()) {
    if (i % 3 === 0) {
      const decision = ['予算確保', '稟議中', '決裁済み'][i % 3];
      await q('update rock.deal set custom = $2::jsonb where id = $1', [d.id, JSON.stringify({ competitor: ['大手ベンダーA', '地域SIer B', '内製', '未確認'][i % 4], decision_stage: decision })]);
    }
  }
  for (let a = 0; a < COMPANIES.length; a += 4) {
    await q('update rock.account set custom = $2::jsonb where id = $1', [id(4, a + 1), JSON.stringify({ employees: int(50, 900) })]);
  }
}
