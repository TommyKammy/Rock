import { FilePlus2, FileText, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, type Me, api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button, CloseButton, Empty, Modal } from '@/ui/kit';
import { NobitaEditor, type NobitaEditorSave } from '@/ui/NobitaEditor';

type DocDto = {
  id: string; deal_id: string | null; account_id: string | null; title: string; doc: unknown; version: number;
  created_by: string; created_by_name: string; updated_by: string; updated_by_name: string;
  created_at: string; updated_at: string;
};

type Props = {
  parentType: 'deal' | 'account';
  parentId: string;
  initialDocId?: string | null;
  me?: Me;
  onClose: () => void;
  onChanged?: () => void;
};

const newDoc = (title: string): Record<string, unknown> => ({ id: crypto.randomUUID(), version: 1, title, blocks: [] });
const formatWhen = (iso: string) => new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' }).format(new Date(iso));

/** Rock's host dialog for Nobita documents on a deal or an account: list, create, edit, version conflicts. */
export function DocumentsDialog({ parentType, parentId, initialDocId, me, onClose, onChanged }: Props) {
  const base = parentType === 'deal' ? `/deals/${parentId}/documents` : `/accounts/${parentId}/documents`;
  const [docs, setDocs] = useState<DocDto[] | null>(null);
  const [selected, setSelected] = useState<string | 'new' | null>(initialDocId ?? null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dirty, setDirty] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const newTitle = `議事録 ${new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' }).format(new Date())}`;

  const load = useCallback(async (prefer?: string | 'new') => {
    try {
      const list = await api<DocDto[]>('GET', base);
      setDocs(list);
      setSelected((prev) => {
        const wanted = prefer ?? prev ?? initialDocId;
        if (wanted === 'new') return 'new';
        if (typeof wanted === 'string' && list.some((d) => d.id === wanted)) return wanted;
        return list[0]?.id ?? 'new';
      });
      setError('');
    } catch (e) {
      setDocs([]);
      setError((e as Error).message);
    }
  }, [base]);

  useEffect(() => { void load(); }, [load]);

  const confirmDiscard = () => !dirty || window.confirm('保存していない変更があります。破棄してよろしいですか？');
  const choose = (id: string | 'new') => {
    if (id === selected) return;
    if (!confirmDiscard()) return;
    setDirty(false); setError(''); setNotice(''); setSelected(id);
  };
  const close = () => { if (!confirmDiscard()) return; onClose(); };
  const refresh = async () => {
    if (!confirmDiscard()) return;
    setDirty(false); setNotice('');
    // Remount the editor so a discarded in-memory draft cannot survive a refresh of the same document/new-document slot.
    setReloadToken((x) => x + 1);
    await load(selected === 'new' ? 'new' : typeof selected === 'string' ? selected : undefined);
  };

  const current = selected && selected !== 'new' ? docs?.find((d) => d.id === selected) : undefined;
  const save = async (v: NobitaEditorSave) => {
    setError('');
    try {
      if (selected === 'new') {
        const created = await api<DocDto>('POST', base, { title: v.title, doc: v.doc ?? newDoc(v.title) });
        setDirty(false); setError(''); setNotice('保存しました。');
        await load(created.id);
        onChanged?.();
      } else if (current) {
        const body: Record<string, unknown> = { version: current.version };
        if (v.title !== current.title) body.title = v.title;
        if (v.doc !== null) body.doc = v.doc;
        if (Object.keys(body).length === 1) { setDirty(false); setNotice('変更はありません。'); return; }
        const updated = await api<DocDto>('PATCH', `/documents/${current.id}`, body);
        setDirty(false); setError(''); setNotice('保存しました。');
        setDocs((list) => list?.map((d) => (d.id === updated.id ? updated : d)) ?? list);
        onChanged?.();
      } else {
        throw new Error('保存先の議事録が見つかりません。');
      }
    } catch (e) {
      const detail = (e as Error).message;
      setError((e as ApiError).status === 409 ? `${detail} ほかの人が先に更新しました。「読み直す」で最新の一覧を取得できます。` : detail);
      throw e;
    }
  };

  return (
    <Modal wide label="議事録・メモ" onClose={onClose} canClose={() => !dirty || window.confirm('保存していない変更があります。破棄して閉じますか？')}>
      <div className="flex h-[min(86dvh,820px)] flex-col">
        <header className="flex items-center gap-3 border-b border-fu-line px-5 py-3.5">
          <FileText className="size-4 text-fu-muted" />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-medium tracking-[-0.01em]">議事録・メモ</h2>
            <p className="mt-0.5 text-xs text-fu-muted">文書IDと版はRock、形式と編集はNobita。保存すると活動の経緯に残ります。</p>
          </div>
          <Button size="sm" onClick={() => void refresh()}><RefreshCw className="size-3.5" />読み直す</Button>
          <CloseButton onClick={close} />
        </header>
        {error && <p role="alert" className="border-b border-fu-negative/20 bg-fu-negative-soft px-5 py-2 text-[13px] text-fu-negative-text">{error}</p>}
        {notice && !error && <p role="status" className="border-b border-fu-positive/20 bg-fu-positive-soft px-5 py-2 text-[13px] text-fu-positive-text">{notice}</p>}
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-56 shrink-0 flex-col border-r border-fu-line bg-fu-sunken">
            <div className="p-3">
              <Button size="sm" className="w-full" variant={selected === 'new' ? 'primary' : 'outline'} onClick={() => choose('new')}><FilePlus2 className="size-3.5" />新しい議事録</Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {docs === null && <p role="status" className="px-2 py-3 text-xs text-fu-muted">読み込んでいます…</p>}
              {docs !== null && docs.length === 0 && <p className="px-2 py-2 text-xs leading-5 text-fu-muted">まだ議事録はありません。</p>}
              {docs?.map((d) => (
                <button key={d.id} type="button" aria-current={selected === d.id ? 'true' : undefined} onClick={() => choose(d.id)}
                  className={cn('mb-1 block w-full rounded-fu-md border px-2.5 py-2 text-left focus-visible:-outline-offset-2', selected === d.id ? 'border-fu-line-strong bg-fu-surface shadow-fu-card' : 'border-transparent hover:bg-fu-hover')}>
                  <span className="block truncate text-[13px] font-medium">{d.title}</span>
                  <span className="mt-0.5 block truncate text-[11px] text-fu-muted">{d.updated_by_name}・{formatWhen(d.updated_at)}・版{d.version}</span>
                </button>
              ))}
            </div>
          </aside>
          <main className="min-w-0 flex-1 overflow-y-auto bg-fu-sunken/50 p-4">
            {selected === 'new' && (
              <NobitaEditor key={`new-${reloadToken}`} title={newTitle} doc={undefined} onSave={save} onDirtyChange={(d) => { setDirty(d); if (d) setNotice(''); }} />
            )}
            {selected !== null && selected !== 'new' && current && (
              <NobitaEditor key={`${current.id}-${reloadToken}`} title={current.title} doc={current.doc} onSave={save} onDirtyChange={(d) => { setDirty(d); if (d) setNotice(''); }} />
            )}
            {selected !== null && selected !== 'new' && docs !== null && !current && <Empty>この議事録は表示できません。「読み直す」を押してください。</Empty>}
            {me && <p className="mt-2 px-1 text-[11px] text-fu-muted">編集中の画面: {me.user.name}。閲覧・編集できる範囲は、もとの商談または取引先の権限に従います。</p>}
          </main>
        </div>
      </div>
    </Modal>
  );
}

export default DocumentsDialog;
