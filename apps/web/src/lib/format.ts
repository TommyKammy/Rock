import type { Stage } from './api';

export const STAGES: { id: Stage; label: string }[] = [
  { id: 'contact', label: '初回接触' }, { id: 'discovery', label: 'ヒアリング' }, { id: 'proposal', label: '提案' }, { id: 'negotiation', label: '交渉' },
  { id: 'won', label: '受注' }, { id: 'lost', label: '失注' },
];
export const OPEN_STAGES = STAGES.slice(0, 4);
export const stageLabel = (s: string | null) => STAGES.find((x) => x.id === s)?.label ?? '';
export const nextStage = (s: Stage): Stage | null => (['contact', 'discovery', 'proposal', 'negotiation', 'won'] as Stage[])[['contact', 'discovery', 'proposal', 'negotiation'].indexOf(s) + 1 || 99] ?? null;

const oku = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
const n = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });
/** Yen as 万円 / 億円, the way sales figures are read aloud. */
export const money = (yen: number) => (yen >= 1e8 ? `${oku.format(yen / 1e8)}億円` : yen >= 1e4 || yen === 0 ? `${n.format(yen / 1e4)}万円` : `${n.format(yen)}円`);
export const day = (iso: string) => { const [, m, d] = iso.slice(0, 10).split('-'); return `${Number(m)}/${Number(d)}`; };
const dt = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
export const when = (iso: string) => dt.format(new Date(iso));
export const ago = (iso: string) => {
  const min = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return min < 1 ? 'たった今' : min < 60 ? `${min}分前` : min < 1440 ? `${Math.floor(min / 60)}時間前` : `${Math.floor(min / 1440)}日前`;
};
export const change = (kind: string, a: string | null, b: string | null): string => {
  if (kind === 'stage') return `${stageLabel(a)} → ${stageLabel(b)}`;
  if (kind === 'amount') return `金額 ${money(Number(a))} → ${money(Number(b))}`;
  if (kind === 'close_date') return `完了予定 ${day(a ?? '')} → ${day(b ?? '')}`;
  if (kind === 'owner') return `担当者 ${a} → ${b}`;
  if (kind === 'next_step') return b ? `次の一手「${b}」` : '次の一手を消去';
  if (kind === 'name') return `商談名を「${b}」に変更`;
  if (kind === 'contact') return b ? `主な担当者を「${b || '未設定'}」に変更` : '主な担当者を解除';
  if (kind === 'lost_reason') return b ? `失注理由「${b}」` : '失注理由を消去';
  if (kind === 'management_note') return '上長メモを更新';
  if (kind === 'quote') return b || '見積を更新';
  if (kind === 'document') return b || '議事録を更新';
  if (kind === 'ai_draft') return b || 'AI下書きを確定';
  if (kind === 'task' || kind === 'email') return b || (kind === 'task' ? 'タスクを完了' : 'メールを記録');
  if (kind === 'custom') return b || 'カスタム項目を更新';
  return kind === 'created' ? '商談を作成' : '';
};
