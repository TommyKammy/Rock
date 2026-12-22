# Vendored self-made OSS

Rock bundles packages built from the author's own open-source projects, pinned to a source commit.
Each tarball contains only the built distribution, its package manifest and its licence. Upstream repositories are not modified.

## AccessKit 0.1.0 (Developer Preview)

- Source: https://github.com/TommyKammy/AccessKit
- Pinned commit: `137178f55415426d365abeb79863312156222232`
- Licence: MIT (Copyright (c) 2026 Tomoaki Kawada)
- Packages: `@accesskit/contract`, `@accesskit/core`, `@accesskit/provider-casl`, `@accesskit/protector-json` (all 0.1.0)
- Build: `pnpm install --frozen-lockfile --ignore-scripts && pnpm run build`, then `pnpm pack --ignore-scripts --pack-destination <dir>` in each `packages/<name>`.
- SHA-256:
  - `accesskit-contract-0.1.0.tgz` `a02e3c052c263e79a2f46f40cf7c02f11be020426bd3fff6fea7e563a30b937d`
  - `accesskit-core-0.1.0.tgz` `3dda237b813c10c6d1b27541afc1afd52e40...` — full: `3dda237b813c10c6d1b27541afc1afd52f34004568f9988bccc6a2a6f11b03ba`
  - `accesskit-protector-json-0.1.0.tgz` `6394bc58607f942f32ed9db40cd8e7e0f0818193902b4815851c9590e5cea25b`
  - `accesskit-provider-casl-0.1.0.tgz` `470ee6e651afe32fb87ff8d5ba6bbad582c59afd254e6fa78a0be6aebc8c99e2`
- Used in: `apps/server/src/authz.ts` for layer-1 feature and field permissions. `@accesskit/core` is resolved as a single peer instance by pnpm.
- Direct/peer dependencies installed from npm: `@sinclair/typebox@0.34.52`, `@casl/ability@7.1.3`, `@ucast/*`. Their notices are in `THIRD_PARTY_NOTICES.md`.
