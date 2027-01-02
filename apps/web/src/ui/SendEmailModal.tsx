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
type ContactOption = { id: string; name: string; email?: string; anonymized?: boolean };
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
  const [subjectInvalidated, setSubjectInvalidated] = useState(false);
  const [bodyInvalidated, setBodyInvalidated] = useState(false);
  const templateContactInvalidated = subjectInvalidated || bodyInvalidated;
  const [templateInvalidationMsg, setTemplateInvalidationMsg] = useState('');
  const visibleContacts = contacts.filter((c) => !c.anonymized);
  const visibleContactsRef = useRef(visibleContacts);
  visibleContactsRef.current = visibleContacts;
  const toFromContactRef = useRef(false);
  const manualToRef = useRef(false);
  const appliedTemplateContactIdRef = useRef<string | null>(null);
  const appliedTemplateToRef = useRef<string | null>(null);
  const toRef = useRef(to);
  toRef.current = to;
  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const subjectFromTemplateRef = useRef(false);
  const bodyFromTemplateRef = useRef(false);
  const subjectEditGenRef = useRef(0);
  const bodyEditGenRef = useRef(0);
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
      if (!manualToRef.current) {
        const firstEmailContact = visibleContactsRef.current.find((c) => c.email && c.email.trim());
        if (firstEmailContact?.email) {
          setContactId(firstEmailContact.id);
          setTo(firstEmailContact.email);
          toFromContactRef.current = true;
        }
      }
      setLoading(false);
    }).catch((err) => {
      if (!alive) return;
      setError((err as Error).message);
      setLoading(false);
    });
    return () => { alive = false; };
  }, []);

  const invalidateAppliedTemplate = (reason: 'unavailable' | 'changed'): string | null => {
    if (!appliedTemplateContactIdRef.current && appliedTemplateToRef.current === null) return null;
    appliedTemplateContactIdRef.current = null;
    appliedTemplateToRef.current = null;
    setTemplateId('');
    let keptManualSubj = false;
    let keptManualBody = false;
    if (subjectFromTemplateRef.current) {
      setSubject('');
      subjectFromTemplateRef.current = false;
      setSubjectInvalidated(false);
    } else if (subjectRef.current.trim() !== '') {
      keptManualSubj = true;
      setSubjectInvalidated(true);
    }
    if (bodyFromTemplateRef.current) {
      setBody('');
      bodyFromTemplateRef.current = false;
      setBodyInvalidated(false);
    } else if (bodyRef.current.trim() !== '') {
      keptManualBody = true;
      setBodyInvalidated(true);
    }
    if (keptManualSubj || keptManualBody) {
      const banner = reason === 'unavailable'
        ? 'テンプレート元の担当者が利用できなくなりました。件名・本文に旧情報が含まれていないか確認してください。'
        : '宛先の担当者が変更されました。件名・本文に前の担当者の情報が残っていないか確認してください。';
      setTemplateInvalidationMsg(banner);
      return reason === 'unavailable'
        ? 'テンプレートを適用した担当者が利用できなくなったため、件名・本文を確認してください。'
        : '宛先の担当者を変更したため、件名・本文に前の担当者の情報が残っていないか確認してください。';
    }
    return reason === 'unavailable'
      ? 'テンプレートを適用した担当者が利用できなくなったため、生成された件名・本文をクリアしました。'
      : '宛先の担当者を変更したため、前の担当者向けに生成された件名・本文をクリアしました。';
  };

  useEffect(() => {
    const msgs: string[] = [];
    if (contactId) {
      const live = visibleContacts.find((c) => c.id === contactId);
      if (!live) {
        renderSeqRef.current += 1;
        setRendering(false);
        setTemplateId('');
        setContactId('');
        if (toFromContactRef.current) {
          setTo('');
          toFromContactRef.current = false;
        }
        msgs.push('選択していた担当者が利用できなくなったため、宛先をクリアしました。');
      } else if (toFromContactRef.current && (live.email ?? '').trim().toLowerCase() !== toRef.current.trim().toLowerCase()) {
        renderSeqRef.current += 1;
        setRendering(false);
        setTemplateId('');
        setContactId('');
        setTo('');
        toFromContactRef.current = false;
        msgs.push('選択していた担当者のメールアドレスが変更または削除されたため、宛先をクリアしました。');
      }
    }
    const tplContactId = appliedTemplateContactIdRef.current;
    if (tplContactId) {
      const tplLive = visibleContacts.find((c) => c.id === tplContactId);
      if (!tplLive || (appliedTemplateToRef.current !== null && (tplLive.email ?? '').trim().toLowerCase() !== appliedTemplateToRef.current.toLowerCase())) {
        const tplMsg = invalidateAppliedTemplate('unavailable');
        if (tplMsg) msgs.push(tplMsg);
      }
    }
    if (msgs.length > 0) setError(msgs.join(' '));
  }, [contacts, contactId, visibleContacts]);

  const onSelectContact = (nextId: string) => {
    renderSeqRef.current += 1;
    setRendering(false);
    setContactId(nextId);
    const found = visibleContacts.find((c) => c.id === nextId);
    const nextEmail = found?.email ?? '';
    setTo(nextEmail);
    toFromContactRef.current = Boolean(nextEmail);
    manualToRef.current = false;
    if (templateId) setTemplateId('');
    if (
      (appliedTemplateContactIdRef.current && appliedTemplateContactIdRef.current !== nextId)
      || (appliedTemplateToRef.current !== null && nextEmail.trim() !== appliedTemplateToRef.current)
    ) {
      const tplMsg = invalidateAppliedTemplate('changed');
      if (tplMsg) setError(tplMsg);
    }
  };

  const applyTemplate = async (nextTplId: string) => {
    const seq = ++renderSeqRef.current;
    const requestedTo = toRef.current.trim();
    const matchedContact = contactId ? visibleContactsRef.current.find((c) => c.id === contactId) : undefined;
    const matchedEmail = (matchedContact?.email ?? '').trim().toLowerCase();
    const requestedContactId = matchedContact
      && ((matchedEmail !== '' && matchedEmail === requestedTo.toLowerCase()) || (matchedEmail === '' && requestedTo === ''))
      ? matchedContact.id
      : '';
    const startSubjGen = subjectEditGenRef.current;
    const startBodyGen = bodyEditGenRef.current;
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
        ...(requestedContactId ? { contactId: requestedContactId } : {}),
      });
      if (seq !== renderSeqRef.current) return;
      if (toRef.current.trim() !== requestedTo) return;
      if (requestedContactId) {
        const liveMatched = visibleContactsRef.current.find((c) => c.id === requestedContactId);
        const liveEmail = (liveMatched?.email ?? '').trim().toLowerCase();
        const stillMatches = liveMatched
          && ((liveEmail !== '' && liveEmail === requestedTo.toLowerCase()) || (liveEmail === '' && requestedTo === ''));
        if (!stillMatches) return;
      }
      const applySubj = subjectEditGenRef.current === startSubjGen;
      const applyBody = bodyEditGenRef.current === startBodyGen;
      if (applySubj || applyBody) {
        appliedTemplateContactIdRef.current = requestedContactId || null;
        appliedTemplateToRef.current = requestedTo;
      }
      if (applySubj) {
        subjectFromTemplateRef.current = true;
        setSubject(rendered.subject);
        setSubjectInvalidated(false);
      }
      if (applyBody) {
        bodyFromTemplateRef.current = true;
        setBody(rendered.body);
        setBodyInvalidated(false);
      }
      if (applySubj && applyBody) {
        setTemplateInvalidationMsg('');
      }
    } catch (err) {
      if (seq !== renderSeqRef.current) return;
      setError((err as Error).message);
    } finally {
      if (seq === renderSeqRef.current) setRendering(false);
    }
  };

  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (templateContactInvalidated || rendering || sending || Boolean(warning) || sendUnknown) return;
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
          {templateContactInvalidated && (
            <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-fu-md bg-fu-warning-soft px-3 py-2 text-xs text-fu-warning-text">
              <span className="flex-1">{templateInvalidationMsg || 'テンプレート元の担当者が利用できなくなりました。件名・本文に旧情報が含まれていないか確認してください。'}</span>
              <Button size="sm" onClick={() => { setSubjectInvalidated(false); setBodyInvalidated(false); setTemplateInvalidationMsg(''); }}>確認しました</Button>
            </div>
          )}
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
                      {visibleContacts.map((c) => (
                        <option key={c.id} value={c.id}>{c.name}{c.email ? `（${c.email}）` : '（メール未登録）'}</option>
                      ))}
                    </select>
                  )}
                </Field>
              </div>
              <Field label="宛先メールアドレス" error="正しいメールアドレスを入力してください。">
                {(p) => (
                  <input
                    {...p}
                    type="email"
                    required
                    value={to}
                    onChange={(e) => {
                      const nextTo = e.target.value;
                      manualToRef.current = true;
                      toFromContactRef.current = false;
                      setTo(nextTo);
                      if (contactId) {
                        const selected = visibleContacts.find((c) => c.id === contactId);
                        if (!selected || nextTo.trim().toLowerCase() !== (selected.email ?? '').trim().toLowerCase()) {
                          setContactId('');
                        }
                      }
                      if (rendering) {
                        renderSeqRef.current += 1;
                        setRendering(false);
                        setTemplateId('');
                      }
                      if ((appliedTemplateContactIdRef.current || appliedTemplateToRef.current !== null) && nextTo.trim() !== (appliedTemplateToRef.current ?? '')) {
                        const tplMsg = invalidateAppliedTemplate('changed');
                        if (tplMsg) setError(tplMsg);
                      }
                    }}
                    placeholder="customer@example.jp"
                    className={inputClass}
                  />
                )}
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
                {(p) => <input {...p} required maxLength={200} value={subject} onChange={(e) => { subjectEditGenRef.current += 1; subjectFromTemplateRef.current = false; setSubject(e.target.value); }} className={inputClass} />}
              </Field>
              <Field label="本文" error="本文を入力してください（最大8,000文字）。">
                {(p) => <textarea {...p} required maxLength={8000} rows={7} value={body} onChange={(e) => { bodyEditGenRef.current += 1; bodyFromTemplateRef.current = false; setBody(e.target.value); }} className={cn(inputClass, 'h-auto py-2 text-sm')} />}
              </Field>
              <div className="mt-2 flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={onClose} disabled={sending}>キャンセル</Button>
                <Button type="submit" variant="primary" disabled={sending || rendering || Boolean(warning) || sendUnknown || templateContactInvalidated}>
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
