# Draflow 0.1.0 (vendor)

Rock bundles Draflow v0.1.0 (Developer Preview, MIT) to run the quote discount approval workflow.

- Source: https://github.com/TommyKammy/Draflow
- Pinned commit: `028e57c` (tag `v0.1.0`, `TommyKammy/Draflow`)
- Licence: MIT (see `LICENSE`; Copyright (c) 2026 Tomoaki Kawada)
- Built and packed from a local checkout of that commit: `pnpm install`, `pnpm build`, `pnpm pack:packages` (Node v26.13.0, pnpm 10.34.9).

## Contents

- `tarballs/`: the six public `@draflow/*` packages needed by Rock: `core`, `nodes`, `human-task`, `runtime`, `storage`, `host-command` (0.1.0).
- `server/dist/`: the private NodeHost build from Draflow's `apps/server/dist` (`.js` + `.d.ts`). Upstream does not publish the Node server in its release tarballs (the docs say it runs from the source checkout), so Rock vendors this build together with `server/package.json`.
- `SHA256SUMS`: checksums of the vendored files.

## Why not only the release tarballs?

Upstream `packages-dist/` contains 12 public packages and a private conformance kit, but **not** `apps/server`, which holds `NodeHost`, the SQLite/PostgreSQL execution ledger and the approval binding (`approval_bindings`). `@draflow/human-task` only defines the approval node/port; a durable host is required to execute it. Hence `server/dist` is vendored separately.

## Runtime notes

- Rock uses the SQLite ledger (`node:sqlite`, built into Node >= 22.13). Path: `ROCK_DRAFLOW_LEDGER`, default `.local/draflow/ledger.sqlite` (tests use temporary files).
- PostgreSQL shared ledger is upstream's recommended production topology; Draflow's Postgres adapter creates an organisation schema (`df_*`, 43 tables) plus `draflow_coord` (2 tables) in the target database. Use a dedicated database/role, not Rock's business tables. Rock's default integration uses SQLite; switch to a separate PostgreSQL database before multi-worker production use.
- The approval record of truth is Rock's `rock.quote_approval` table. Draflow is dispatched with the approval id as `operationId`/`requestId`, `approvalStepId='discount'`, `policyId='rock-quote-discount'`, `policyRevision=1`, and `recordRef='rock-quote-approval:<approvalId>'`. Rock verifies its own approval record and quote content before confirming a quote; Draflow's `Approved` branch or `json.approval` is never treated as authority.
- `ROCK_APPROVAL_ENGINE=draflow|host` selects the approval engine (default `draflow`). `ROCK_DRAFLOW_DISABLED=1` injects Draflow unavailability for tests (submissions stay `pending_dispatch`); `stopDraflowHost()` closes the singleton host for stop/retry tests.
- Upgrading Draflow: rebuild from a new pinned commit, replace `tarballs/`, `server/dist/` and `LICENSE`, regenerate `SHA256SUMS`, and run the Draflow integration tests. The ledger schema version of this build is 13.
