// Test helper: tests that exercise external AI or MCP must explicitly declare a synthetic-only environment.
// Unexpired far-future expiry is intentional for deterministic offline tests; production never uses this helper.
const KEYS = [
  'ROCK_DATA_MODE', 'ROCK_SYNTHETIC_ONLY_APPROVER', 'ROCK_SYNTHETIC_ONLY_PURPOSE', 'ROCK_SYNTHETIC_ONLY_EXPIRES_AT',
  'ROCK_EXTERNAL_AI_ENABLED', 'ROCK_MCP_ENABLED',
] as const;

export function enableSyntheticTestPolicy(options: { externalAi?: boolean; mcp?: boolean } = {}): void {
  process.env.ROCK_DATA_MODE = 'synthetic-only';
  process.env.ROCK_SYNTHETIC_ONLY_APPROVER = 'automated-tests';
  process.env.ROCK_SYNTHETIC_ONLY_PURPOSE = 'automated-test-evaluation';
  process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2099-12-31T23:59:59Z';
  process.env.ROCK_EXTERNAL_AI_ENABLED = options.externalAi ? 'true' : 'false';
  process.env.ROCK_MCP_ENABLED = options.mcp ? 'true' : 'false';
}

export function clearTestPolicyEnv(): void {
  for (const key of KEYS) delete process.env[key];
}
