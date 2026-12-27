import Uppy from '@uppy/core';
import { Paperclip, Download, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, currentUser } from '@/lib/api';
import { Button } from '@/ui/kit';

type AttachmentRow = {
  id: string; objectType: string; objectId: string; fileName: string;
  contentType: string; sizeBytes: number; uploaderName: string; createdAt: string;
};

const MAX_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.csv', '.txt', '.docx', '.xlsx', '.pptx'];

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Secure attachment list/upload/download/delete panel validated client-side via @uppy/core (MIT). */
export function AttachmentsPanel({ objectType, objectId, canWrite = true }: { objectType: 'deal' | 'account' | 'contact' | 'quote'; objectId: string; canWrite?: boolean }) {
  const [items, setItems] = useState<AttachmentRow[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const uppy = useMemo(() => new Uppy({
    autoProceed: false,
    restrictions: {
      maxFileSize: MAX_BYTES,
      maxNumberOfFiles: 1,
      allowedFileTypes: ALLOWED_EXTS,
    },
  }), []);

  useEffect(() => () => { uppy.destroy(); }, [uppy]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: AttachmentRow[] }>('GET', `/attachments?objectType=${encodeURIComponent(objectType)}&objectId=${encodeURIComponent(objectId)}`);
      setItems(r.items); setError('');
    } catch (e) { setError((e as Error).message); }
  }, [objectType, objectId]);

  useEffect(() => { void load(); }, [load]);

  const uploadFile = async (file: File) => {
    setError('');
    uppy.cancelAll();
    try {
      uppy.addFile({ name: file.name, type: file.type, data: file });
    } catch (e) {
      setError((e as Error).message || 'このファイルはアップロードできません。');
      return;
    }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('objectType', objectType);
      fd.append('objectId', objectId);
      fd.append('file', file);
      const res = await fetch('/api/attachments', {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-rock-user': currentUser() ?? '' },
        body: fd,
      });
      const json = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'アップロードに失敗しました。');
      uppy.cancelAll();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const downloadFile = async (row: AttachmentRow) => {
    setError('');
    try {
      const res = await fetch(`/api/attachments/${row.id}/download`, {
        method: 'GET',
        credentials: 'include',
        headers: { 'x-rock-user': currentUser() ?? '' },
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(json.error || 'ダウンロードに失敗しました。');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = row.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) { setError((e as Error).message); }
  };

  const deleteFile = async (id: string) => {
    if (!window.confirm('この添付ファイルを削除しますか？')) return;
    setBusy(true); setError('');
    try {
      await api('DELETE', `/attachments/${id}`);
      await load();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <div className="mt-4 rounded-fu-md border border-fu-line p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium"><Paperclip className="size-4" />添付ファイル（最大 20MB）</h3>
        {canWrite && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept={ALLOWED_EXTS.join(',')}
              className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadFile(f); }}
            />
            <Button size="sm" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Upload className="size-3.5" />{busy ? '送信中…' : 'ファイルを追加'}
            </Button>
          </>
        )}
      </div>
      {error && <p role="alert" className="mt-2 rounded-fu-md bg-fu-negative-soft px-2.5 py-1.5 text-fu-negative-text">{error}</p>}
      {items.length === 0 ? (
        <p className="mt-2 text-fu-muted">添付ファイルはありません（PDF / 画像 / Office / CSV / TXT）。</p>
      ) : (
        <ul className="mt-2 divide-y divide-fu-line">
          {items.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <p className="truncate font-medium text-fu-ink">{item.fileName}</p>
                <p className="text-fu-muted">{formatSize(item.sizeBytes)}・{item.uploaderName || '担当者'}</p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                <Button size="sm" onClick={() => void downloadFile(item)}><Download className="size-3.5" /></Button>
                {canWrite && <Button size="sm" disabled={busy} onClick={() => void deleteFile(item.id)}><Trash2 className="size-3.5" /></Button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
