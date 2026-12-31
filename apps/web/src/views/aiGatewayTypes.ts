export type ProviderKind = 'openai' | 'opencode' | 'opencode_go' | 'custom';
export type ProviderModel = { id: string; name: string; tools: boolean; efforts: string[] };
export type AiProvider = { id: string; provider: ProviderKind; label: string; baseUrl: string; keyLast4: string; models: ProviderModel[]; modelsFetchedAt: string | null; purposeScope?: 'general' | 'deal_summary_trial'; projectId?: string | null; createdAt: string; updatedAt: string; updatedBy: string | null; keyError: string | null; inUse: boolean };
export type AiSettings = { baseUrl: string; hasAdminKey: boolean; adminKeyLast4: string | null; monthlyBudgetUsd: number | null; updatedAt: string | null; updatedBy: string | null };
export type AiConnection = { connected: boolean; latencyMs: number | null; error: string | null; checkedAt: string };
export type AiModel = { id: string; name: string; providerModel: string; provider: string };
export type AiKey = { token: string; alias: string; keyPrefix: string; models: string[]; spendUsd: number; maxBudgetUsd: number | null; budgetDuration: string | null; expiresAt: string | null; createdAt: string | null; rpmLimit: number | null; tpmLimit: number | null; status: 'active' | 'expired' | 'blocked' };
export type UsageLog = { id: string; createdAt: string; model: string; keyToken: string; keyAlias: string; spendUsd: number; promptTokens: number; completionTokens: number; tokens: number };
export type Usage = { periodStart: string; periodEnd: string; totalSpendUsd: number; totalRequests: number; promptTokens: number; completionTokens: number; totalTokens: number; monthlyBudgetUsd: number | null; budgetRemainingUsd: number | null; budgetUsedPct: number | null; overBudget: boolean; truncated?: boolean; logLimit?: number; budgetReliable?: boolean; requestsCapped?: boolean; byModel: { model: string; requests: number; spendUsd: number; tokens: number }[]; byKey: { token: string; alias: string; requests: number; spendUsd: number; tokens: number }[]; logs: UsageLog[] };
export type AiAssistant = {
  configured: boolean; available: boolean; route: 'provider' | 'litellm' | null; model: string | null; effort: string | null;
  providerId: string | null; provider: ProviderKind | null; providerLabel: string | null;
  keyLast4: string | null; keyAlias: string | null; createdAt: string | null; updatedAt: string | null; updatedBy: string | null; error: string | null;
};
export type Overview = { configured: boolean; settings: AiSettings; connection: AiConnection; models: AiModel[]; keys: AiKey[]; keysTruncated?: boolean; keyLimit?: number; usage: Usage; providers: AiProvider[]; assistant: AiAssistant; errors: Record<string, string> };
export type CreatedKey = { key: string; token: string | null; alias: string; notice: string };
export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  openai: 'ChatGPT（OpenAI API）', opencode: 'OpenCode API（従量課金）', opencode_go: 'OpenCode Go', custom: 'OpenAI互換API',
};
export const EFFORT_LABELS: Record<string, string> = {
  auto: 'おまかせ（送信しない）', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max',
};
