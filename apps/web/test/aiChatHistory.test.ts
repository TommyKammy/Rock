import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildChatHistory, CHAT_MAX_MESSAGE_CHARS, CHAT_MAX_MESSAGES, CHAT_MAX_TOTAL_CHARS, CHAT_HISTORY_ASSISTANT_CHARS, type ChatHistoryMessage } from '../src/lib/aiChatHistory.ts';

function assertServerRequestValid(msgs: ChatHistoryMessage[]) {
  assert.ok(msgs.length >= 1 && msgs.length <= CHAT_MAX_MESSAGES, 'message count within server limit');
  let total = 0;
  for (const m of msgs) {
    assert.ok(m.role === 'user' || m.role === 'assistant');
    const content = m.content.trim();
    assert.ok(content.length >= 1 && content.length <= CHAT_MAX_MESSAGE_CHARS, 'each message within 4000 chars');
    total += content.length;
  }
  assert.ok(total <= CHAT_MAX_TOTAL_CHARS, 'total chars within 20000');
  assert.equal(msgs[msgs.length - 1].role, 'user', 'last message is the new user question');
  assert.equal(msgs[0].role, 'user', 'history begins with a user message');
}

test('long assistant answers are truncated in the request history so a follow-up is accepted', () => {
  const huge = 'あ'.repeat(4_500);
  const built = buildChatHistory([{ role: 'user', content: '最初の質問' }, { role: 'assistant', content: huge }], '続きの質問');
  assert.equal(built.length, 3);
  assert.equal(built[1].content.length, CHAT_HISTORY_ASSISTANT_CHARS + 5);
  assert.ok(built[1].content.endsWith('…（省略）'));
  assert.ok(built[1].content.length <= CHAT_MAX_MESSAGE_CHARS);
  assert.equal(built[2].content, '続きの質問');
  assertServerRequestValid(built);
});

test('more than ten turns are trimmed to twenty messages without exceeding the validation limits', () => {
  const history: ChatHistoryMessage[] = [];
  for (let i = 0; i < 14; i++) {
    history.push({ role: 'user', content: '質問' + i + ':' + 'q'.repeat(300) });
    history.push({ role: 'assistant', content: '回答' + i + ':' + 'a'.repeat(3_500) });
  }
  const built = buildChatHistory(history, '最新の質問');
  assert.ok(built.length <= CHAT_MAX_MESSAGES && built.length < history.length + 1);
  assert.equal(built[built.length - 1].content, '最新の質問');
  assert.equal(built[0].role, 'user');
  assert.ok(built.some((m) => m.content.startsWith('回答13:')), 'newest previous turn is retained');
  assert.ok(!built.some((m) => m.content.includes('質問0:')), 'oldest turn is dropped');
  assertServerRequestValid(built);
});

test('exactly twenty messages are kept, starting with the user side of the oldest retained turn', () => {
  const history: ChatHistoryMessage[] = [];
  for (let i = 0; i < 15; i++) { history.push({ role: 'user', content: 'Q' + i }, { role: 'assistant', content: 'A' + i }); }
  const built = buildChatHistory(history, 'new question');
  assert.ok(built.length <= CHAT_MAX_MESSAGES && built.length >= CHAT_MAX_MESSAGES - 1);
  assert.equal(built[0].role, 'user');
  assert.equal(built[0].content, 'Q6');
  assert.equal(built[built.length - 1].content, 'new question');
  assertServerRequestValid(built);
});

test('short conversations are preserved, and long prompts still fit the total character budget', () => {
  const history: ChatHistoryMessage[] = [
    { role: 'user', content: 'こんにちは' },
    { role: 'assistant', content: 'こんにちは。ご質問をどうぞ。' },
    { role: 'user', content: '今月の商談は？' },
    { role: 'assistant', content: '確認します。' },
  ];
  assert.deepEqual(buildChatHistory(history, ' 続けて '), [...history, { role: 'user', content: '続けて' }]);
  const longHistory: ChatHistoryMessage[] = [];
  for (let i = 0; i < 12; i++) longHistory.push({ role: 'user', content: '長文' + i + 'u'.repeat(3_900) }, { role: 'assistant', content: '回答' + i + 'a'.repeat(3_900) });
  const prompt = '最後の質問' + 'z'.repeat(CHAT_MAX_MESSAGE_CHARS - '最後の質問'.length);
  const built = buildChatHistory(longHistory, prompt);
  assertServerRequestValid(built);
  assert.ok(built.length < CHAT_MAX_MESSAGES);
  assert.equal(built[built.length - 1].content.length, CHAT_MAX_MESSAGE_CHARS);
});

test('truncation never leaves a lone surrogate when an emoji spans the limit', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const assistant = 'a'.repeat(CHAT_HISTORY_ASSISTANT_CHARS - 1) + '😀' + 'b'.repeat(100);
  const built = buildChatHistory([{ role: 'user', content: '質問' }, { role: 'assistant', content: assistant }], '次');
  assert.ok(!lone.test(built[1].content), 'assistant truncation is surrogate-safe');
  assert.equal(built[1].content, 'a'.repeat(CHAT_HISTORY_ASSISTANT_CHARS - 1) + '…（省略）');
  const prompt = 'x'.repeat(CHAT_MAX_MESSAGE_CHARS - 1) + '😀' + 'tail';
  const builtPrompt = buildChatHistory([], prompt);
  assert.ok(!lone.test(builtPrompt[0].content), 'prompt truncation is surrogate-safe');
  assert.equal(builtPrompt[0].content.length, CHAT_MAX_MESSAGE_CHARS - 1);
  assertServerRequestValid(builtPrompt);
});
