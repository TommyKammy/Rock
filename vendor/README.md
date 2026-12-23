# Vendored self-made OSS

Rock bundles packages built from the author's own open-source projects, pinned to a source commit.
Each tarball or copied runtime contains only the built distribution, its source map types, package manifest and licence (where shipped). Upstream repositories are not modified.

## AccessKit 0.1.0 (Developer Preview)

- Source: https://github.com/TommyKammy/AccessKit
- Pinned commit: `137178f55415426d365abeb79863312156222232`
- Licence: MIT (Copyright (c) 2026 Tomoaki Kawada)
- Packages: `@accesskit/contract`, `@accesskit/core`, `@accesskit/provider-casl`, `@accesskit/protector-json` (all 0.1.0) in `vendor/accesskit/`
- Build: `pnpm install --frozen-lockfile --ignore-scripts && pnpm run build`, then `pnpm pack --ignore-scripts` in each `packages/<name>`.
- SHA-256:
  - `accesskit-contract-0.1.0.tgz` `a02e3c052c263e79a2f46f40cf7c02f11be020426bd3fff6fea7e563a30b937d`
  - `accesskit-core-0.1.0.tgz` `3dda237b813c10c6d1b27541afc1afd52f34004568f9988bccc6a2a6f11b03ba`
  - `accesskit-protector-json-0.1.0.tgz` `6394bc58607f942f32ed9db40cd8e7e0f0818193902b4815851c9590e5cea25b`
  - `accesskit-provider-casl-0.1.0.tgz` `470ee6e651afe32fb87ff8d5ba6bbad582c59afd254e6fa78a0be6aebc8c99e2`
- Used in: `apps/server/src/authz.ts` for layer-1 feature and field permissions. `@accesskit/core` is resolved as a single peer instance by pnpm. Direct/peer npm dependencies (@sinclair/typebox, @casl/ability, @ucast/*) are attributed in `THIRD_PARTY_NOTICES.md`.

## TimelineKit 0.5.1

- Source: https://github.com/TommyKammy/TimelineKit, commit `4f3e198` (v0.5.1)
- Licence: MIT (Copyright (c) 2026 Tomoaki Kawada)
- Packages: `@timelinekit/core`, `@timelinekit/element` 0.5.1 in `vendor/timelinekit/`; the root `pnpm-workspace.yaml` override pins the internal core dependency to the same tarball (the unrelated npm package with a similar name is never fetched).
- SHA-256 (also in `vendor/timelinekit/SHA256SUMS`):
  - `timelinekit-core-0.5.1.tgz` `a6b0f1dd442520852d4b3ddcd6fc6133d02ecffac5ef02118e7d844b5edf87fe`
  - `timelinekit-element-0.5.1.tgz` `d61af2dc2f179519f2c1fe8f874e97b9a5653180f33082459ba4dc191996d315`
- Built by the upstream v0.5.1 release build and repacked with `pnpm pack`; only dist, JSON Schema, package.json and LICENSE are included.
- Used in: `apps/server/src/modules/timeline.ts` (provider API + signed cursors) and `apps/web/src/ui/TimelineFeed.tsx` (embedded in the deal drawer).

## Nobita 0.1.1

- Source: https://github.com/TommyKammy/Nobita, commit `58eb31e` (v0.1.1)
- Release archives verified against upstream `SHA256SUMS`: `nobita-core-0.1.1.tgz` (`83ca907b8d9f79a17d1c270f7f8e942d43a2cbe2e4cb50f2af043a96d8be0e2c`), `nobita-element-0.1.1.tgz` (`0002bb277d21e16be6338ace485fd9c82286bcb0136be13787bbb03b704fcf19`), `nobita-react-0.1.1.tgz` (`6431b00cc82eef37a08e4f69d64601195bc3b8fef1d1fcd1bb2228a187c1c82b`). Includes upstream issue #63 fix (nested range deletion keeps unselected descendants in document order).
- Licence: MIT (Copyright (c) 2026 Tomoaki Kawada); copy in `apps/web/vendor/nobita/LICENSE`
- Runtime: 132 built JS/d.ts files copied to `apps/web/vendor/nobita/{core,element,react}/` (66 JS + 66 .d.ts, about 1.1 MB raw), taken from the published v0.1.1 package archives. Bare internal imports (`@nobita/core`, `@nobita/element`) were rewritten to relative paths, `sourceMappingURL` comments removed, and the bundled Japanese dictionary is loaded from the vendored element package. No external network or CDN is used at runtime.
- Used in: `apps/web/src/ui/NobitaEditor.tsx`, hosted by `apps/web/src/ui/DocumentsDialog.tsx`; Rock stores document JSON/version in `note_document` and persists it through `apps/server/src/modules/documents.ts`.

## Draflow 0.1.0 (Developer Preview)

- Source: https://github.com/TommyKammy/Draflow, commit `028e57c` (tag `v0.1.0`)
- Licence: MIT (Copyright (c) 2026 Tomoaki Kawada); `vendor/draflow/LICENSE`
- Contents: six public packages (`@draflow/core`, `nodes`, `human-task`, `runtime`, `storage`, `host-command` 0.1.0) in `vendor/draflow/tarballs/`, plus the private NodeHost build in `vendor/draflow/server/dist/` and its manifest. Upstream does not publish the Node server in release tarballs, so the digest-verified build is vendored with its provenance.
- The six tarballs are pinned by overrides in `pnpm-workspace.yaml`; `vendor/draflow/server` is a workspace package. See `vendor/draflow/SHA256SUMS` and `vendor/draflow/README.md` for package-level provenance, ledger schema version and PostgreSQL notes.
- Used in: `apps/server/src/draflow.ts` (in-process `NodeHost` + `ApprovalPort`) and `apps/server/draflow/quote-discount-approval.json` (manual trigger → approval node → Approved / Rejected / Expired / Canceled branches).
