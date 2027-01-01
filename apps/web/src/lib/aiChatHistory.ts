export type ChatHistoryMessage = { role: 'user' | 'assistant'; content: string };

// Keep these in sync with apps/server/src/modules/ai-assistant.ts request validation.
export const CHAT_MAX_MESSAGES = 20;
export const CHAT_MAX_MESSAGE_CHARS = 4_000;
export const CHAT_MAX_TOTAL_CHARS = 20_000;
export const CHAT_HISTORY_ASSISTANT_CHARS = 3_900;
export const CHAT_HISTORY_VERSION = 2;
const OMITTED_SUFFIX = '…（省略）';

function truncateText(text: string, maxChars: number): string {
  let out = text.slice(0, maxChars);
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1);
  }
  return out;
}

/**
 * Builds a bounded request history that the server accepts even after a long assistant answer or many turns.
 * Assistant history is shortened first; older turns are dropped from the oldest side to keep the newest context.
 */
export function buildChatHistory(messages: ChatHistoryMessage[], prompt: string): ChatHistoryMessage[] {
  const newest: ChatHistoryMessage = { role: 'user', content: truncateText(prompt.trim(), CHAT_MAX_MESSAGE_CHARS) };
  let total = newest.content.length;
  const picked: ChatHistoryMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && picked.length < CHAT_MAX_MESSAGES - 1; i--) {
    const m = messages[i];
    if (!m) continue;
    let content = m.content;
    if (m.role === 'assistant' && content.length > CHAT_HISTORY_ASSISTANT_CHARS) content = truncateText(content, CHAT_HISTORY_ASSISTANT_CHARS) + OMITTED_SUFFIX;
    else if (content.length > CHAT_MAX_MESSAGE_CHARS) content = truncateText(content, CHAT_MAX_MESSAGE_CHARS);
    if (!content.trim()) continue;
    if (total + content.length > CHAT_MAX_TOTAL_CHARS) break;
    picked.unshift({ role: m.role, content });
    total += content.length;
  }
  while (picked.length > 0 && picked[0].role === 'assistant') picked.shift();
  return [...picked, newest];
}
