// Phase D4: Internationalization (i18next, MIT) with Japanese default and English support.
import i18next from 'i18next';
import type { Hono } from 'hono';
import type { AppEnv } from './env.ts';

export type SupportedLocale = 'ja' | 'en';

const RESOURCES = {
  ja: {
    translation: {
      'nav.dashboard': 'ダッシュボード',
      'nav.deals': '商談',
      'nav.accounts': '取引先',
      'nav.contacts': '担当者',
      'nav.leads': 'リード',
      'nav.tasks': 'タスク',
      'nav.quotes': '見積',
      'nav.reports': 'レポート',
      'nav.settings': '設定',
      'stage.contact': '接触',
      'stage.discovery': 'ヒアリング',
      'stage.proposal': '提案',
      'stage.negotiation': '交渉',
      'stage.won': '受注',
      'stage.lost': '失注',
      'approval.pending': '承認待ち',
      'approval.approved': '承認済み',
      'approval.rejected': '却下',
      'error.unauthorized': '認証が必要です。',
      'error.forbidden': 'この操作を行う権限がありません。',
      'error.not_found': '見つかりません。',
      'error.internal': 'サーバーで問題が起きました。もう一度お試しください。',
    },
  },
  en: {
    translation: {
      'nav.dashboard': 'Dashboard',
      'nav.deals': 'Deals',
      'nav.accounts': 'Accounts',
      'nav.contacts': 'Contacts',
      'nav.leads': 'Leads',
      'nav.tasks': 'Tasks',
      'nav.quotes': 'Quotes',
      'nav.reports': 'Reports',
      'nav.settings': 'Settings',
      'stage.contact': 'Contact',
      'stage.discovery': 'Discovery',
      'stage.proposal': 'Proposal',
      'stage.negotiation': 'Negotiation',
      'stage.won': 'Won',
      'stage.lost': 'Lost',
      'approval.pending': 'Pending Approval',
      'approval.approved': 'Approved',
      'approval.rejected': 'Rejected',
      'error.unauthorized': 'Authentication required.',
      'error.forbidden': 'Permission denied.',
      'error.not_found': 'Not found.',
      'error.internal': 'An internal server error occurred. Please try again.',
    },
  },
} as const;

void i18next.init({
  lng: 'ja',
  fallbackLng: 'ja',
  interpolation: { escapeValue: false },
  resources: RESOURCES,
});

export function resolveLocale(queryLang?: string | null, acceptLanguage?: string | null): SupportedLocale {
  const q = (queryLang ?? '').trim().toLowerCase();
  if (q === 'en' || q.startsWith('en-')) return 'en';
  if (q === 'ja' || q.startsWith('ja-')) return 'ja';
  const accept = (acceptLanguage ?? '').trim().toLowerCase();
  if (accept) {
    const candidates = accept.split(',').map((part) => {
      const [tagRaw, ...params] = part.split(';').map((s) => s.trim());
      const tag = tagRaw ?? '';
      let weight = 1;
      for (const p of params) {
        if (p.startsWith('q=')) {
          const parsed = Number(p.slice(2));
          weight = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
        }
      }
      return { tag, weight };
    }).filter((c) => c.weight > 0).sort((a, b) => b.weight - a.weight);
    for (const c of candidates) {
      if (c.tag === 'en' || c.tag.startsWith('en-')) return 'en';
      if (c.tag === 'ja' || c.tag.startsWith('ja-')) return 'ja';
    }
  }
  return 'ja';
}

export function getMessages(locale: SupportedLocale): Record<string, string> {
  const t = i18next.getFixedT(locale);
  const out: Record<string, string> = {};
  for (const key of Object.keys(RESOURCES.ja.translation)) {
    out[key] = t(key);
  }
  return out;
}

export function mountI18n(app: Hono<AppEnv>): void {
  app.get('/i18n/messages', (c) => {
    const locale = resolveLocale(c.req.query('lang'), c.req.header('accept-language'));
    c.header('Vary', 'Accept-Language');
    return c.json({ locale, messages: getMessages(locale) });
  });
}
