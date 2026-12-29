import { Send } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button, CloseButton, Field, Modal, formOk, inputClass, selectClass } from '@/ui/kit';
import type { EmailTemplate } from '@/views/EmailTemplatesPanel';

type SyncConnection = {
  id: string;
  provider: string;
  accountEmail: string;
  enabled: boolean;
  hasToken: boolean;
};
type ContactOption = { id: string; name: string; email: string };
type SendResult = { ok: boolean; provider: string; messageId: string; recorded: boolean; warning?: string };

export function SendEmailModal({
  dealId,
  dealName,
  contacts,
  onClose,
  onSent,
  say,
}: {
  dealId: string;
  dealName: string;
  contacts: ContactOption[];
  onClose: () => void;
  onSent: () => void;
  say: (m: string, bad?: boolean) => void;
}) {
  const [connections, setConnections] = useState<SyncConnection[]>([]);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [contactId, setContactId] = useState('');
  const [to, setTo] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [sendUnknown, setSendUnknown] = useState(false);
  const renderSeqRef = useRef(0);

  useEffect(() => () => { renderSeqRef.current += 1; }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      api<{ items: SyncConnection[] }>('GET', '/sync/connections'),
      api<{ items: EmailTemplate[] }>('GET', '/email-templates'),
    ]).then(([connRes, tplRes]) => {
      if (!alive) return;
      const usable = (connRes.items ?? []).filter((c) => c.enabled && c.hasToken);
      setConnections(usable);
      if (usable[0]) setConnectionId(usable[0].id);
      setTemplates(tplRes.items ?? []);
      const firstEmailContact = contacts.find((c) => c.email && c.email.trim());
      if (firstEmailContact) {
        setContactId(firstEmailContact.id);
        setTo(firstEmailContact.email);
      }
      setLoading(false);
    }).catch((err) => {
      if (!alive) return;
      setError((err as Error).message);
      setLoading(false);
    });
    return () => { alive = false; };
  }, []);

  const onSelectContact = (nextId: string) => {
    renderSeqRef.current += 1;
    setRendering(false);
    setContactId(nextId);
    const found = contacts.find((c) => c.id === nextId);
    setTo(found?.email ?? '');
    if (templateId) setTemplateId('');
  };

  const applyTemplate = async (nextTplId: string) => {
    const seq = ++renderSeqRef.current;
    setTemplateId(nextTplId);
    if (!nextTplId) {
      setRendering(false);
      return;
    }
    setRendering(true);
    setError('');
    try {
      const rendered = await api<{ subject: string; body: string }>('POST', `/email-templates/${nextTplId}/render`, {
        dealId,
        ...(contactId ? { contactId } : {}),
      });
      if (seq !== renderSeqRef.current) return;
      setSubject(rendered.subject);
      setBody(rendered.body);
    } catch (err) {
      if (seq !== renderSeqRef.current) return;
      setError((err as Error).message);
    } finally {
      if (seq === renderSeqRef.current) setRendering(false);
    }
  };

  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!formOk(e.currentTarget) || !connectionId) return;
    setSending(true);
    setError('');
    setWarning('');
    try {
      const res = await api<SendResult>('POST', '/sync/send-email', {
        connectionId,
        to: to.trim(),
        subject: subject.trim(),
        body,
        dealId,
      });
      if (!res.recorded && res.warning) {
        setWarning(res.warning);
        say(res.warning, true);
        onSent();
        return;
      }
      say('メールを送信しました。');
      onSent();
      onClose();
    } catch (err) {
      const isApiErr = err instanceof ApiError;
      const isUnknownOutcome =
        (isApiErr && (err.code === 'EMAIL_SEND_UNKNOWN' || (!err.code && (err.status === 0 || err.status < 400 || err.status >= 500)))) ||
        !isApiErr;
      if (isUnknownOutcome) {
        setSendUnknown(true);
        const msg = isApiErr && err.code === 'EMAIL_SEND_UNKNOWN'
          ? err.message
          : `${(err as Error).message} メール送信の結果を確認できませんでした。重複送信を避けるため、送信済みフォルダーを確認してください。`;
        setError(msg);
      } else {
        setError((err as Error).message);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal label={`メール送信: ${dealName}`} onClose={onClose} canClose={() => !sending} wide>
      <div className="flex flex-col">
        <header className="flex items-center justify-between border-b border-fu-line px-5 py-4">
          <h2 className="text-base font-medium">メール送信（{dealName}）</h2>
          <CloseButton onClick={() => { if (!sending) onClose(); }} />
        </header>
        <div className="p-5">
          {error && <p role="alert" className="mb-3 rounded-fu-md bg-fu-negative-soft px-3 py-2 text-xs text-fu-negative-text">{error}</p>}
          {warning && (
            <div role="alert" className="mb-3 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
              <p>{warning}</p>
              <div className="mt-2"><Button size="sm" variant="outline" onClick={onClose}>閉じる</Button></div>
            </div>
          )}
          {loading ? (
            <p role="status" className="py-6 text-center text-xs text-fu-muted">読み込んでいます…</p>
          ) : connections.length === 0 ? (
            <p className="rounded-fu-md bg-fu-sunken px-3 py-5 text-center text-xs text-fu-muted">
              有効なメール送信接続がありません。「設定 → メール・予定同期」から Google または Microsoft 365 の接続を有効にしてください。
            </p>
          ) : (
            <form noValidate onSubmit={(e) => void send(e)} className="grid gap-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="送信元アカウント">
                  {(p) => (
                    <select {...p} required value={connectionId} onChange={(e) => setConnectionId(e.target.value)} className={cn(selectClass, 'w-full')}>
                      {connections.map((c) => (
                        <option key={c.id} value={c.id}>{c.accountEmail}（{c.provider}）</option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="担当者から選択">
                  {(p) => (
                    <select {...p} value={contactId} onChange={(e) => onSelectContact(e.target.value)} className={cn(selectClass, 'w-full')}>
                      <option value="">手入力する</option>
                      {contacts.map((c) => (
                        <option key={c.id} value={c.id}>{c.name}{c.email ? `（${c.email}）` : '（メール未登録）'}</option>
                      ))}
                    </select>
                  )}
                </Field>
              </div>
              <Field label="宛先メールアドレス" error="正しいメールアドレスを入力してください。">
                {(p) => <input {...p} type="email" required value={to} onChange={(e) => setTo(e.target.value)} placeholder="customer@example.jp" className={inputClass} />}
              </Field>
              <Field label="テンプレートを差し込む">
                {(p) => (
                  <select {...p} value={templateId} disabled={rendering} onChange={(e) => void applyTemplate(e.target.value)} className={cn(selectClass, 'w-full')}>
                    <option value="">選択しない</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>{t.name}（{t.shared ? '共有' : '個人'}）</option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="件名" error="件名を入力してください。">
                {(p) => <input {...p} required maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} className={inputClass} />}
              </Field>
              <Field label="本文" error="本文を入力してください（最大8,000文字）。">
                {(p) => <textarea {...p} required maxLength={8000} rows={7} value={body} onChange={(e) => setBody(e.target.value)} className={cn(inputClass, 'h-auto py-2 text-sm')} />}
              </Field>
              <div className="mt-2 flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={onClose} disabled={sending}>キャンセル</Button>
                <Button type="submit" variant="primary" disabled={sending || rendering || Boolean(warning) || sendUnknown}>
                  <Send className="size-3.5" />{sending ? '送信中…' : 'メールを送信'}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    </Modal>
  );
}
