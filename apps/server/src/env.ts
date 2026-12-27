import type { Ctx } from './access.ts';
export type AppEnv = { Variables: { ctx: Ctx; parsedBody?: unknown } };
