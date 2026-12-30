// Japanese-aware tokenizer for the final serialized Responses API payload (ADR-0009 §2.5).
// Uses gpt-tokenizer (MIT, o200k_base) with a conservative safety multiplier.
// Fails closed with 503 TOKENIZER_FAILED if tokenization cannot run.
import { encode } from 'gpt-tokenizer';
import { HttpError } from '../access.ts';

export const TOKENIZER_MULTIPLIER = 1.15;
export const TOKENIZER_ENCODING = 'o200k_base';

export function countTokensStrict(text: string): number {
  try {
    if (typeof text !== 'string') throw new Error('Input must be a string');
    const tokens = encode(text);
    if (!Array.isArray(tokens) || !Number.isSafeInteger(tokens.length)) {
      throw new Error('Unexpected tokenizer output');
    }
    return tokens.length;
  } catch {
    throw new HttpError(503, '送信トークン数を計算できないため処理を中止しました。', 'TOKENIZER_FAILED');
  }
}

/** Estimates tokens over the full serialized payload (instructions, schema, metadata, records, escapes). */
export function estimateFinalPayloadTokens(payload: unknown): number {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
    if (typeof serialized !== 'string') throw new Error('Serialization returned non-string');
  } catch {
    throw new HttpError(503, '送信データを直列化できないため処理を中止しました。', 'TOKENIZER_FAILED');
  }
  const rawCount = countTokensStrict(serialized);
  // Small fixed overhead for message framing on top of the conservative 1.15x multiplier.
  return Math.ceil(rawCount * TOKENIZER_MULTIPLIER) + 16;
}
