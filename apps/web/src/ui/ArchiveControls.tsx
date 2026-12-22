import { useState } from 'react';
import { api } from '@/lib/api';
import { Button, CloseButton, Modal } from '@/ui/kit';

/** Toggle between the normal list and the soft-archived records list. */
export function ArchiveToggle({ archived, onChange }: { archived: boolean; onChange: (v: boolean) => void }) {
  return (
    <Button size="sm" variant={archived ? 'primary' : 'outline'} aria-pressed={archived} onClick={() => onChange(!archived)}>
      {archived ? '通常の一覧に戻る' : 'アーカイブ済みを表示'}
    </Button>
  );
}

/** Shared confirmation dialog for restoring one soft-archived record via POST <endpoint>. */
export function RestoreDialog({ title, name, version, endpoint, onClose, onRestored }: {
  title: string; name: string; version: number; endpoint: string; onClose: () => void; onRestored: () => void;
}) {
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true); setError('');
    try { await api<{ id: string; restored: boolean }>('POST', endpoint, { version }); onRestored(); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  };
  return (
    <Modal label={title + 'を復元'} onClose={onClose}>
      <div className="flex items-center justify-between px-5 pt-5 pb-4"><h2 className="text-base font-medium tracking-[-0.01em]">{title}を復元</h2><CloseButton onClick={onClose} /></div>
      <div className="px-5 pb-5">
        <p className="text-sm leading-6 text-fu-body">「{name}」を復元しますか？</p>
        <p className="mt-1.5 text-[13px] leading-5 text-fu-muted">通常の一覧に戻ります。アーカイブ中に変更された内容や、関連する記録の状態はそのまま引き継がれます。</p>
        {error && <p role="alert" className="mt-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs leading-5 text-fu-negative-text">{error}</p>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-fu-line px-5 py-4">
        <Button onClick={onClose}>やめる</Button>
        <Button variant="primary" disabled={busy} onClick={() => void run()}>{busy ? '復元中…' : '復元する'}</Button>
      </div>
    </Modal>
  );
}
