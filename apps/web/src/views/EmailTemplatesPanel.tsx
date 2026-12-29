import { FileText, Pencil, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { type Me, api, useData } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Badge, Button, Empty, Loading, Stale, inputClass, selectClass } from '@/ui/kit';
import { SettingsBody, SettingsHeader } from '@/ui/SettingsChrome';

export type EmailTemplate = {
  id: string;
  name: string;
  category: string;
  subjectTemplate: string;
  bodyTemplate: string;
  shared: boolean;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
};

const CATEGORY_OPTIONS = [
  ['general', '一般'],
  ['proposal', '提案'],
  ['follow_up', 'フォローアップ'],
  ['quote', '見積'],
  ['renewal', '更新案内'],
  ['support', 'サポート'],
] as const;

const CATEGORY_LABEL: Record<string, string> = Object.fromEntries(CATEGORY_OPTIONS);
const PLACEHOLDERS = ['{{account.name}}', '{{contact.name}}', '{{deal.name}}', '{{deal.amount}}', '{{sender.name}}'] as const;

export function EmailTemplatesPanel({ me, say }: { me: Me; say: (m: string, bad?: boolean) => void }) {
  const canShare = Boolean(me.isManager || me.isAdmin);
  const [filterCat, setFilterCat] = useState('all');
  const queryPath = filterCat === 'all' ? '/email-templates' : `/email-templates?category=${encodeURIComponent(filterCat)}`;
  const { data, error, reload } = useData<{ items: EmailTemplate[] }>(queryPath);
  const items = data?.items ?? [];

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState('general');
  const [subjectTemplate, setSubjectTemplate] = useState('');
  const [bodyTemplate, setBodyTemplate] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState('');

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setCategory('general');
    setSubjectTemplate('');
    setBodyTemplate('');
    setShared(false);
  };

  const startEdit = (t: EmailTemplate) => {
    setEditingId(t.id);
    setName(t.name);
    setCategory(t.category);
    setSubjectTemplate(t.subjectTemplate);
    setBodyTemplate(t.bodyTemplate);
    setShared(t.shared);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('save');
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        category,
        subjectTemplate: subjectTemplate.trim(),
        bodyTemplate,
      };
      if (canShare) payload.shared = shared;
      else if (!editingId) payload.shared = false;
      if (editingId) {
        await api<EmailTemplate>('PATCH', `/email-templates/${editingId}`, payload);
        say('メールテンプレートを更新しました。');
      } else {
        await api<EmailTemplate>('POST', '/email-templates', payload);
        say('メールテンプレートを作成しました。');
      }
      resetForm();
      await reload();
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  const remove = async (t: EmailTemplate) => {
    if (!window.confirm(`「${t.name}」を削除しますか？`)) return;
    setBusy(`del:${t.id}`);
    try {
      await api('DELETE', `/email-templates/${t.id}`);
      if (editingId === t.id) resetForm();
      await reload();
      say('メールテンプレートを削除しました。');
    } catch (err) {
      say((err as Error).message, true);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="min-w-0">
      <SettingsHeader
        icon={FileText}
        title="メールテンプレート"
        description="商談詳細画面からのメール送信で利用できる定型文を管理します。差込変数を使うと、閲覧権限の範囲で取引先名・担当者名・商談情報・送信者名を安全に差し込みます。"
      />
      <SettingsBody>
        <Stale error={error} />
        <p className="mb-4 text-xs text-fu-muted">
          利用可能な差込変数：
          {PLACEHOLDERS.map((p) => (
            <code key={p} className="ml-1.5 rounded bg-fu-sunken px-1.5 py-0.5 font-mono text-[11px] text-fu-ink">{p}</code>
          ))}
        </p>

        <form onSubmit={(e) => void save(e)} className="grid gap-3 rounded-fu-md border border-fu-line bg-fu-sunken/50 p-4 sm:grid-cols-2">
          <label className="text-xs text-fu-muted">
            テンプレート名
            <input aria-label="テンプレート名" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder="初回フォローアップ" className={cn(inputClass, 'mt-1 w-full')} />
          </label>
          <label className="text-xs text-fu-muted">
            カテゴリ
            <select aria-label="カテゴリ" value={category} onChange={(e) => setCategory(e.target.value)} className={cn(selectClass, 'mt-1 w-full')}>
              {CATEGORY_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </label>
          <label className="text-xs text-fu-muted sm:col-span-2">
            件名テンプレート
            <input aria-label="件名テンプレート" value={subjectTemplate} onChange={(e) => setSubjectTemplate(e.target.value)} required maxLength={200} placeholder="【{{account.name}}】{{deal.name}}のご案内" className={cn(inputClass, 'mt-1 w-full')} />
          </label>
          <label className="text-xs text-fu-muted sm:col-span-2">
            本文テンプレート
            <textarea aria-label="本文テンプレート" value={bodyTemplate} onChange={(e) => setBodyTemplate(e.target.value)} required maxLength={8000} rows={5} placeholder={'{{account.name}}\n{{contact.name}} 様\n\nお世話になっております。{{sender.name}}です。'} className={cn(inputClass, 'mt-1 h-auto w-full py-2 font-mono text-xs')} />
          </label>
          {canShare && (
            <label className="flex items-center gap-2 text-xs text-fu-body sm:col-span-2">
              <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
              全社共有テンプレートにする（上長・管理者のみ）
            </label>
          )}
          <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" variant="primary" disabled={busy === 'save'}>
              {editingId ? '更新する' : 'テンプレートを作成'}
            </Button>
            {editingId && (
              <Button type="button" variant="outline" onClick={resetForm}>キャンセル</Button>
            )}
          </div>
        </form>

        <div className="mt-5 flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">登録済みテンプレート</h3>
          <select aria-label="カテゴリで絞り込み" value={filterCat} onChange={(e) => setFilterCat(e.target.value)} className={selectClass}>
            <option value="all">すべて</option>
            {CATEGORY_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </div>

        <div className="mt-3 space-y-2">
          {!data && !error && <Loading />}
          {data && items.length === 0 && <Empty>登録済みのメールテンプレートはありません。</Empty>}
          {items.map((t) => {
            const canEdit = me.isAdmin || t.createdBy === me.user.id;
            return (
              <article key={t.id} className="rounded-fu-md border border-fu-line bg-fu-surface p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-fu-ink">{t.name}</span>
                      <Badge tone={t.shared ? 'blue' : 'plain'}>{t.shared ? '共有' : '個人'}</Badge>
                      <Badge tone="plain">{CATEGORY_LABEL[t.category] ?? t.category}</Badge>
                    </div>
                    <p className="mt-1 truncate text-xs text-fu-body">件名: {t.subjectTemplate}</p>
                    <p className="mt-0.5 text-[11px] text-fu-muted">作成者: {t.createdByName ?? '不明'}</p>
                  </div>
                  {canEdit && (
                    <div className="flex items-center gap-1.5">
                      <Button size="sm" variant="outline" aria-label={`${t.name}を編集`} onClick={() => startEdit(t)}>
                        <Pencil className="size-3.5" />編集
                      </Button>
                      <Button size="sm" variant="outline" aria-label={`${t.name}を削除`} disabled={busy === `del:${t.id}`} onClick={() => void remove(t)}>
                        <Trash2 className="size-3.5" />削除
                      </Button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </SettingsBody>
    </section>
  );
}
