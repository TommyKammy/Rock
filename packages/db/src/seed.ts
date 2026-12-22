// Synthetic data. All companies and people are invented. Dates are relative to today so the demo never goes stale.
import type { Q } from './index.ts';

const id = (kind: number, n: number) => `00000000-0000-4000-8000-${String(kind).padStart(4, '0')}${String(n).padStart(8, '0')}`;
export const TENANT = id(1, 1);
const ROLES: [number, number | null, string][] = [[1, null, '営業部長'], [2, 1, '東日本課長'], [3, 1, '西日本課長'], [4, 2, '東日本担当'], [5, 3, '西日本担当']];
const PEOPLE: [number, string][] = [
  [1, '森川 玲'], [2, '白石 悠'], [3, '黒田 杏'],
  [4, '青木 陽'], [4, '藤野 澪'], [4, '真鍋 樹'], [5, '小柳 凪'], [5, '早瀬 律'], [5, '三枝 遥'],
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
const PRODUCTS = ['在庫管理システム刷新', '受発注クラウド導入', '保守契約の更新', '倉庫ハンディ端末', '生産計画ツール', '拠点ネットワーク更改', '勤怠・シフト管理', '顧客ポータル構築', '帳票電子化', 'データ連携基盤'];
const NEXT = ['見積の前提を確認する電話', '決裁者との面談を設定', '導入スケジュール案を送付', 'デモの日程調整', '競合比較の資料を用意', '契約書の修正点を確認', '現場ヒアリングの実施'];
const NOTES: [string, string][] = [
  ['call', '担当者と電話。予算は来期分で確保済みとのこと。'], ['meeting', '現場の課題をヒアリング。手作業の転記が月40時間ほど。'],
  ['note', '競合は1社。価格より導入支援の手厚さを重視している。'], ['call', '決裁者が出張中。来週あらためて連絡する。'],
  ['meeting', 'デモを実施。現場の反応は良い。権限まわりの質問が多い。'], ['note', '法務の確認待ち。契約条件の修正は小さい見込み。'],
];
const STAGES = ['contact', 'discovery', 'proposal', 'negotiation'];

export async function seed(q: Q): Promise<void> {
  let s = 20261222;
  const rnd = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const pick = <T,>(xs: T[]) => xs[int(0, xs.length - 1)];

  await q('insert into rock.tenant values ($1, $2)', [TENANT, 'デモ株式会社']);
  for (const [n, parent, name] of ROLES) await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin) values ($1, $2, $3, $4, $5)', [id(2, n), TENANT, parent && id(2, parent), name, n === 1]);
  for (const [i, [role, name]] of PEOPLE.entries()) await q('insert into rock.app_user values ($1, $2, $3, $4, $5)', [id(3, i + 1), TENANT, id(2, role), name, i]);

  const reps = [4, 5, 6, 7, 8, 9].map((n) => id(3, n));
  for (const [i, [name, industry]] of COMPANIES.entries()) {
    await q(`insert into rock.account (id, tenant_id, name, industry, owner_id, created_at) values ($1, $2, $3, $4, $5, now() - interval '200 days')`,
      [id(4, i + 1), TENANT, name, industry, reps[i % 6]]);
  }
  let n = 0;
  const deal = async (rep: number, stage: string, quietDays: number, closeInDays: number) => {
    n += 1;
    const account = 1 + rep + 6 * int(0, 2); // one of this rep's three accounts
    const at = Math.max(0, STAGES.indexOf(stage) < 0 ? 3 : STAGES.indexOf(stage));
    const stageDays = quietDays + int(0, 6);
    const created = stageDays + (at + 1) * int(7, 16);
    const dealId = id(5, n); const owner = reps[rep];
    const amount = int(6, 90) * 100_000 * (rnd() < 0.18 ? 5 : 1);
    const closed = stage === 'won' || stage === 'lost';
    await q(`insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, stage_since, touched_at, created_at)
      values ($1, $2, $3, $4, $5, $6, current_date + $7::int, $8, $9, now() - make_interval(days => $10), now() - make_interval(days => $11, hours => 1), now() - make_interval(days => $12))`,
      [dealId, TENANT, id(4, account), pick(PRODUCTS), stage, amount, closeInDays, closed || rnd() < 0.2 ? '' : pick(NEXT), owner, closed ? quietDays : stageDays, quietDays, created]);
    const ev = (kind: string, days: number, body = '', a: string | null = null, b: string | null = null) =>
      q(`insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at) values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8, hours => 1))`,
        [TENANT, dealId, owner, kind, body, a, b, days]);
    await ev('created', created);
    const path = closed ? [...STAGES, stage] : STAGES.slice(0, at + 1);
    for (let k = 1; k < path.length; k++) {
      const last = closed ? quietDays : stageDays;
      await ev('stage', Math.round(created - ((created - last) * k) / (path.length - 1)), '', path[k - 1], path[k]);
    }
    if (!closed) { const [kind, body] = pick(NOTES); await ev(kind, quietDays, body); }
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
}
