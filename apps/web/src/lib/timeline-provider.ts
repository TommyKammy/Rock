// TimelineKit provider adapter for Rock's deal activity feed.
// Only this adapter knows the HTTP routes and the dev-auth header; the
// <timeline-kit> element receives a plain CommentingTimelineProvider.
import type { Scope, SubmissionStatus, TimelinePage } from '@timelinekit/core';
import type {
  CommentingTimelineProvider,
  GetSubmissionStatusRequest,
  ProviderErrorCode,
  SubmitCommentRequest,
  TimelineListRequest,
} from '@timelinekit/core/controller';
import { currentUser } from './api';

export type TimelineCapabilities = { commentAudiences: string[]; maxCommentBytes: number };
export type TimelineContextResponse = {
  scope: Scope;
  viewerKey: string;
  capabilities: TimelineCapabilities;
};

/** Fixed, disclosure-safe messages for the UI. Raw response bodies are never shown. */
export const TIMELINE_MESSAGES = {
  unauthorized: '利用者を選んでください。',
  forbidden: 'この商談の履歴を表示する権限がありません。',
  notFound: '商談が見つかりません。',
  cursorExpired: '続きの履歴の有効期限が切れました。最新の履歴を読み直してください。',
  invalidInput: '入力内容を確認してください。',
  conflict: '同じ投稿 ID で異なる内容は送信できません。',
  rateLimited: '操作が多すぎます。少し待ってから再試行してください。',
  unavailable: '履歴を読み込めませんでした。時間をおいて再試行してください。',
  network: 'サーバーに接続できませんでした。通信状態を確認して、もう一度お試しください。',
  badResponse: '履歴の応答を読み取れませんでした。',
} as const;

export function timelineMessageForStatus(status: number): string {
  if (status === 401) return TIMELINE_MESSAGES.unauthorized;
  if (status === 403) return TIMELINE_MESSAGES.forbidden;
  if (status === 404) return TIMELINE_MESSAGES.notFound;
  if (status === 409) return TIMELINE_MESSAGES.conflict;
  if (status === 410) return TIMELINE_MESSAGES.cursorExpired;
  if (status === 429) return TIMELINE_MESSAGES.rateLimited;
  if (status === 400 || status === 422) return TIMELINE_MESSAGES.invalidInput;
  return TIMELINE_MESSAGES.unavailable;
}

/** Error thrown while loading the context metadata before the element mounts. */
export class TimelineContextError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'TimelineContextError';
    this.status = status;
  }
}

/** The shape TimelineKit normalizes: name === 'TimelineProviderError', code, safe message. */
export class RockTimelineProviderError extends Error {
  readonly code: ProviderErrorCode;
  constructor(code: ProviderErrorCode, message: string) {
    super(message);
    this.name = 'TimelineProviderError';
    this.code = code;
  }
}

function codeForStatus(status: number): ProviderErrorCode {
  if (status === 401) return 'SESSION_EXPIRED';
  if (status === 403 || status === 404) return 'ACCESS_DENIED';
  if (status === 409) return 'IDEMPOTENCY_CONFLICT';
  if (status === 410) return 'CURSOR_EXPIRED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 400 || status === 422) return 'CONTRACT_INVALID';
  return 'UNAVAILABLE';
}

function authHeaders(): Record<string, string> {
  // Same dev-auth convention as lib/api.ts: the selected synthetic user travels in x-rock-user.
  return { 'x-rock-user': currentUser() ?? '' };
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function isContextResponse(value: unknown): value is TimelineContextResponse {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const scope = v.scope as Record<string, unknown> | null | undefined;
  const subject = scope?.subject as Record<string, unknown> | null | undefined;
  const capabilities = v.capabilities as Record<string, unknown> | null | undefined;
  return typeof v.viewerKey === 'string' && scope?.tenantId !== undefined && typeof scope.tenantId === 'string' &&
    subject !== null && typeof subject === 'object' && subject.type === 'deal' && typeof subject.id === 'string' &&
    capabilities !== null && typeof capabilities === 'object' && Array.isArray(capabilities.commentAudiences) &&
    typeof capabilities.maxCommentBytes === 'number';
}

/** Loads the opaque server scope (tenant + canonical deal id), viewer key and posting capabilities. */
export async function fetchTimelineContext(dealId: string, signal: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<TimelineContextResponse> {
  let response: Response;
  try {
    response = await fetchImpl('/api/deals/' + encodeURIComponent(dealId) + '/timeline/context', {
      method: 'GET',
      headers: { accept: 'application/json', ...authHeaders() },
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new TimelineContextError(0, TIMELINE_MESSAGES.network);
  }
  if (!response.ok) throw new TimelineContextError(response.status, timelineMessageForStatus(response.status));
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new TimelineContextError(response.status, TIMELINE_MESSAGES.badResponse);
  }
  if (!isContextResponse(data)) throw new TimelineContextError(response.status, TIMELINE_MESSAGES.badResponse);
  return data;
}

/** Builds a TimelineKit CommentingTimelineProvider bound to one deal. */
export function createRockTimelineProvider(dealId: string, fetchImpl: typeof fetch = globalThis.fetch): CommentingTimelineProvider {
  const basePath = '/api/deals/' + encodeURIComponent(dealId) + '/timeline';

  async function requestJson<T>(method: 'GET' | 'POST', path: string, body: unknown, signal: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...authHeaders() };
    if (method === 'POST') headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw error;
      throw new RockTimelineProviderError('UNAVAILABLE', TIMELINE_MESSAGES.network);
    }
    if (!response.ok) {
      throw new RockTimelineProviderError(codeForStatus(response.status), timelineMessageForStatus(response.status));
    }
    try {
      return await response.json() as T;
    } catch {
      throw new RockTimelineProviderError('CONTRACT_INVALID', TIMELINE_MESSAGES.badResponse);
    }
  }

  return {
    async list(request: TimelineListRequest): Promise<TimelinePage> {
      const params = new URLSearchParams();
      params.set('limit', String(request.limit));
      if (request.cursor !== undefined) params.set('cursor', request.cursor);
      for (const eventType of request.filter.eventTypes ?? []) params.append('eventType', eventType);
      return await requestJson<TimelinePage>('GET', basePath + '?' + params.toString(), undefined, request.signal);
    },
    async submitComment(request: SubmitCommentRequest): Promise<SubmissionStatus> {
      // Closed DTO expected by the server; the actor is always derived from x-rock-user on the server.
      return await requestJson<SubmissionStatus>('POST', basePath + '/comments', {
        scope: request.scope,
        submissionId: request.submissionId,
        audience: request.audience,
        body: request.body,
      }, request.signal);
    },
    async getSubmissionStatus(request: GetSubmissionStatusRequest): Promise<SubmissionStatus> {
      return await requestJson<SubmissionStatus>('GET', basePath + '/submissions/' + encodeURIComponent(request.submissionId), undefined, request.signal);
    },
  };
}
