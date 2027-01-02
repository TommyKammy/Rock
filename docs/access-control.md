# Rock のアクセス制御 — 層① AccessKit 統合と Architecture_Plan/ADR-0002 との差分

最終更新: 2026-12-27（JST・Step 0 共有SQL共通述語一本化反映）

> **Step 0 追記（2026-12-27）**：層②の商談可視性は `apps/server/src/access.ts` の共通述語（`dealReadablePredicate` / `dealWritablePredicate` / `ownerVisiblePredicate` / `visibleUserIds`）へ一本化し、**OpenFGA は撤去**しました。`access.ts` 以外での `visible_users` 直書きは `apps/server/test/visibility-guard.test.ts` で禁止されます。商談の共有メンバー（`rock.deal_team_member` / `rock.sharing_rule`）は、既定で紐づく見積（原価除く）・議事録・タスク・添付・タイムライン・セマンティック集計・検索にも同じ `read` / `write` 可視性が伝播します（`management_note` 等の項目権限は引き続き層① AccessKit で遮断。承認判断は階層可視性 `ownerVisiblePredicate` のみ）。
対象実装: `3b4c7e1`（層①導入）＋ `d3f44b4`（QA 指摘の tenant/空 patch 修正）、0.1.0 Developer Preview 取り込み時点
関連コード: `apps/server/src/authz.ts`（AccessKit 接続）, `access.ts`, `usecases.ts`, `validation.ts`, `audit.ts`, `app.ts`, `request-auth.ts`, `modules/auth.ts`, `modules/scim.ts`, `packages/db/src/{schema.sql,seed.ts,index.ts,setup.ts}`, `vendor/README.md`, `apps/server/test/access-policy.test.ts`

> **位置付け**: 本書は「現行実装が実際に何を保証し、何を保証しないか」を ADR-0002 の設計と照合した正直な記録である。Rock は現時点で**合成データ・ローカル試用限定**であり、実顧客データや本番運用の認可保証を主張しない。Architecture_Plan 原本は本リポジトリに同梱されていないため、ADR-0002 の要点はリポジトリ内の要件分析（`.local/research/requirements.md` §2.1 の抽出）と `docs/mvp.md` に基づく。

---

## 1. 二層認可の境界

Rock の認可は **層①（機能・項目権限）と層②（行の可視性）の AND** で成立する。どちらか一方だけでは許可しない。

| | 層① 機能・項目の権限 | 層② 行の可視性 |
|---|---|---|
| 問い | この主体はこの action を実行できるか。この項目を読める／書けるか | この主体にこの行は見えるか。編集・所有者変更できるか |
| 条件 | **行条件なし**の role × action × field ルールのみ | 行に依存する条件（所有者、上位ロール等）をすべてここに置く |
| 実装 | AccessKit 0.1.0 strict/1 相当（`authz.ts`） | Rock の PostgreSQL SQL 共通述語（`access.ts`：`VISIBLE_DEALS`, `dealReadablePredicate`, `dealWritablePredicate`, `ownerVisiblePredicate`, `visibleUserIds`, `dealForUpdate` 等） |
| 入力 | `Ctx`（tenantId / userId / サーバーが解決した roles）＋ resource type/action ＋ 行 id/version/tenant_id | `ctx.tenantId`, `ctx.userId`、SQL の WHERE / JOIN / FOR UPDATE |
| 出力 | allow/deny と許可 field 一覧、`projectRow` の DTO、`validatePatch` の検証済み changes | 可視行集合。不可視行は不存在と同じ 404（商談の GET/PATCH/メモ追加） |
| やらないこと | 所有者・部下・チーム等の行条件をルールに押し込まない | 項目の allow-list 投影は行わない（層①に委ねる） |

- AccessKit の判定は `ResourceSnapshot.attributes: {}`（条件属性なし）で呼ぶ。条件なし grant `conditions: []` のみを使う。
- AccessKit が行を守るのは「policy の tenantId = 主体の tenantId = resource の tenantId」の一致まで。**行の可視性（誰の商談か）は一切判定しない**。
- エラー: 層①の項目拒否・action 拒否は 403/422、層②の不可視・不存在は 404（商談）。詳細は §5・§8。

---

## 2. AccessKit の取り込み（vendor）

- 配布元: `https://github.com/TommyKammy/AccessKit`、**0.1.0 Developer Preview**、**npm 未公開**。
- 固定 commit: `137178f55415426d365abeb79863312156222232`
- 取り込みパッケージ（`apps/server/package.json` の `file:` 依存、`vendor/accesskit/` に tarball 配置）:
  - `@accesskit/contract@0.1.0` — `accesskit-contract-0.1.0.tgz` — SHA-256 `a02e3c052c263e79a2f46f40cf7c02f11be020426bd3fff6fea7e563a30b937d`
  - `@accesskit/core@0.1.0` — `accesskit-core-0.1.0.tgz` — SHA-256 `3dda237b813c10c6d1b27541afc1afd52f34004568f9988bccc6a2a6f11b03ba`
  - `@accesskit/provider-casl@0.1.0` — `accesskit-provider-casl-0.1.0.tgz` — SHA-256 `470ee6e651afe32fb87ff8d5ba6bbad582c59afd254e6fa78a0be6aebc8c99e2`
  - `@accesskit/protector-json@0.1.0` — `accesskit-protector-json-0.1.0.tgz` — SHA-256 `6394bc58607f942f32ed9db40cd8e7e0f0818193902b4815851c9590e5cea25b`
- ビルド手順（`vendor/README.md）: AccessKit の固定 commit で `pnpm install --frozen-lockfile --ignore-scripts && pnpm run build` し、各 `packages/<name>` で `pnpm pack --ignore-scripts --pack-destination <dir>`。tarball には dist・package.json・LICENSE のみが入る。git 依存は不可（dist 未追跡・peer が workspace:）。
- ライセンス: AccessKit は **MIT**（Copyright (c) 2026 Tomoaki Kawada）。直接・peer 依存の `@sinclair/typebox@0.34.52`（MIT）、`@casl/ability@7.1.3`（MIT）、`@ucast/*`（Apache-2.0 + NOTICE）の表示は `THIRD_PARTY_NOTICES.md` に置く。
- `@accesskit/enforcement`・`@accesskit/dlp`・`@accesskit/plan-kysely`・`@accesskit/gateway` は**使っていない**。層①で使う公開入口は `@accesskit/core` の `compilePolicy` / `authorize`、`@accesskit/provider-casl` の `createCaslProvider`、`@accesskit/protector-json` の `projectRead` / `validateWrite`、`@accesskit/contract` の `akField` / `defineResourceContract`。深い import はしない。
- `@accesskit/core` は pnpm の peer 解決で 1 実体。`CompiledPolicy` は core モジュール内の registry に紐付くため、重複コピーにすると `INVALID_POLICY` になる。

### 2.1 ポリシーの実体（`authz.ts`）

| 項目 | 値 |
|---|---|
| semanticsVersion | `strict/1` |
| catalogId / catalogRevision | `rock-crm-catalog` / `1` |
| policyId / policyRevision | `rock-crm-policy` / `1` |
| roles | `rep`, `manager`, `admin` |
| resourceTypes | `Deal`, `Account`, `Contact`, `Quote`, `Lead`, `Task`, `Product`, `NoteDocument`（8種） |
| grantCount | 121（各 resource × role × action の明示 grant。`mandatoryDenies` は空） |
| providerVersion（compiled） | `@accesskit/provider-casl@0.1.0+@casl/ability@7.1.3` |
| catalogDigest | `sha256:9a7a45cfd16c033af24b3171208199146fdefa8b154b7bfcabd4728a2bde3f71` |
| policyDigest | テナントごとに `sha256(JSON.stringify({ policy, tenantId }))` を計算（テナント間で異なる） |
| accessEpoch | 定数 `rock-access-v1`（全主体・全テナント共通） |

- `policyFor(tenantId)` が**テナントごとに初回利用時コンパイル**し、`compiledByTenant` Map にキャッシュする。政策・catalog はコード内固定で、管理 API や動的再コンパイルはない。
- `compilePolicy` の入力 `policyRef` / `catalogRef` の digest 正当性を AccessKit が検証するわけではない（AccessKit は与えられた ref を運ぶだけ）。ここではホストが `node:crypto` の SHA-256 を計算して渡しているが、外部の信頼済みダイジェストとの照合や旧 revision 拒否はない。
- 失敗時は fail-closed: `compilePolicy` が `ok` でなければ `policyFor` は例外を投げ、`check` / `allowed` / `projectRow` / `capabilitiesFor` は拒否（`ACCESSKIT_ERROR` / `null` / 全 false）、`assertAllowed` / `validatePatch` は 403 `ACCESSKIT_ERROR` を返す。許可へフォールバックしない。

---

## 3. catalog と role / grant 表

### 3.1 ロールと実効ロール

- AccessKit の catalog role は `rep` / `manager` / `admin` の 3 つ。`Grant.roles` は 1 grant に 1 ロールで定義し、**複数ロールの許可は単純な和集合**。
- 認証経路は `request-auth.ts` の `authMiddleware` が `ROCK_AUTH_MODE` で切り替える。**dev モード（既定）**は `x-rock-user` ヘッダのユーザー ID を `usecases.resolveUser` が `app_user` + `sales_role` から解決し、`active` なユーザーだけを `Ctx` にする。**sso モード**は `x-rock-user` を無視し、不透明セッショントークンの SHA-256 を `rock.user_session` で照合（`revoked_at is null`, `expires_at > now()`, 紐付く `app_user.active` を要求）して `resolveSession` が `Ctx` を返す。どちらの経路でも実効ロールは DB の現在値から次式で求める:
  - `roles = ['rep', ...(その sales_role に子ロールが存在する ? ['manager'] : []), ...(sales_role.is_admin ? ['admin'] : [])]`
  - すなわち **rep** は `['rep']`、**manager** は `['rep','manager']`、**admin** は `['rep','manager','admin']`（seed の管理職ロールは子ロールを持つため）。階層の「部下」判定は層②の `rock.visible_users`（`parent_id` 再帰、深さ<10）が別途行う。
- `Ctx.roles` が未設定の場合 `principalOf` は `['rep']` にフォールバックする（ローカル呼び出し用）。`principalKinds` は `['human']` のみで service 主体の grant はない。
- ロール階層・`is_admin` を変更すると、次リクエストの `resolveUser` / `resolveSession` から実効ロールが変わる。AccessKit の policy 自体は固定なので再コンパイル不要だが、**進行中リクエストの `Ctx` は変わらず、accessEpoch も一定のため失効しない**（§8・§9）。`modules/auth.ts`（OIDC/SAML ログイン・ログアウト）と `modules/scim.ts`（Users/Groups のプロビジョニング）は並行実装中であり、本書の QA テストは **dev モード**で実行している。

### 3.2 catalog: resource type × field × action

AccessKit の catalog field はすべて `sensitivity: 'INTERNAL'`、`writable: true` の field だけが write action の field になる（`authz.ts` の `SPECS` / `ACTIONS` から生成）。ID はすべて ASCII identifier で、複合アクションは `Deal.archive` ではなく resource `Deal` + action `archive` に分ける。

| resource | 全 field（`catalogFields`） | actions（`direction` / 対象 field） |
|---|---|---|
| `Deal` | `id, name, stage, amount, close_date, next_step, owner_id, account_id, primary_contact_id, lost_reason, management_note` | `read` (read: 全11), `create`/`update` (write: `name, stage, amount, close_date, next_step, owner_id, primary_contact_id, lost_reason, management_note`), `archive` (write: `[]`), `export` (read: `[]`) |
| `Account` | `id, name, industry, website, phone, address, description, owner_id` | `read` (read: 全8), `create`/`update` (write: `name, industry, website, phone, address, description, owner_id`), `archive` (write: `[]`), `export` (read: `[]`) |
| `Contact` | `id, account_id, name, title, department, email, phone, mobile, is_primary, owner_id, reports_to_contact_id` | `read` (read: 全11。`reports_to_contact_id` は専用 API のみ), `create` (write: `account_id, name, title, department, email, phone, mobile, is_primary, owner_id`), `update` (write: `name, title, department, email, phone, mobile, is_primary, owner_id, reports_to_contact_id`。`reports_to_contact_id` は専用 API `PUT /api/contacts/:id/reports-to` のみ), `archive` (write: `[]`), `export` (read: `[]`) |
| `Quote` | `id, deal_id, quote_number, title, status, valid_until, notes, subtotal, discount_total, total, requires_approval, content_revision, created_by` | `read` (全13), `create` (write: `deal_id, title, valid_until, notes`), `update` (write: `title, valid_until, notes`), `submit`/`approve`/`reject`/`withdraw_approval`/`confirm`/`cancel` (write: `[]`), `export` (read: `[]`) |
| `Lead` | `id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id` | `read` (全11), `create`/`update` (write: `company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id`), `convert`/`archive`/`import` (write: `[]`), `export` (read: `[]`) |
| `Task` | `id, title, kind, status, priority, due_date, notes, assignee_id, deal_id, account_id, contact_id, lead_id` | `read` (全12), `create`/`update` (write: `title, kind, status, priority, due_date, notes, assignee_id, deal_id, account_id, contact_id, lead_id`), `complete`/`archive` (write: `[]`) |
| `Product` | `id, code, name, category, unit, unit_price, description, active` | `read` (全8), `create`/`update` (write: `code, name, category, unit, unit_price, description, active`), `archive` (write: `[]`) |
| `NoteDocument` | `id, deal_id, account_id, title, created_by` | `read` (全5), `create` (write: `deal_id, account_id, title`), `update` (write: `title`), `archive` (write: `[]`) |

※ `export`/`import` や `submit`/`approve` 等は field を持たない機能 action（permission gate）として catalog に定義されている。対応する HTTP ルート／ユースケースが実装済みとは限らない（§8・§9）。

### 3.3 action 許可表（role × resource × action）

`all` = rep / manager / admin 全員許可、`manager+` = manager と admin、`admin only` = admin のみ。**表にない action は catalog に未登録で、AccessKit は `error INVALID_INPUT`（禁止）を返す。**

| resource | actions |
|---|---|
| `Deal` | `read` all、`create` all、`update` all、`archive` all、`export` manager+ |
| `Account` | `read` all、`create` all、`update` all、`archive` all、`export` manager+ |
| `Contact` | `read` all、`create` all、`update` all、`archive` all、`export` manager+ |
| `Quote` | `read` all、`create` all、`update` all、`submit` all、`withdraw_approval` all、`confirm` all、`cancel` all、`approve` manager+、`reject` manager+、`export` manager+ |
| `Lead` | `read` all、`create` all、`update` all、`convert` all、`archive` all、`import` manager+、`export` manager+ |
| `Task` | `read` all、`create` all、`update` all、`complete` all、`archive` all |
| `Product` | `read` all、`create` admin only、`update` admin only、`archive` admin only |
| `NoteDocument` | `read` all、`create` all、`update` all、`archive` all |

### 3.4 field grant 表（許可される field）

`[]` は action 許可・field なし（`archive` 等の機能 action）、`—` は action 自体が拒否。manager と admin の read/write field は **Deal/Account/Contact/Lead/Task/NoteDocument では同一**で、`Product` の書き込みだけ admin に限定される。

| resource.action | rep | manager / admin |
|---|---|---|
| `Deal.read` | `id, name, stage, amount, close_date, next_step, owner_id, account_id, primary_contact_id, lost_reason`（`management_note` なし） | 上記 + `management_note`（全11） |
| `Deal.create` / `.update` | `name, stage, amount, close_date, next_step, primary_contact_id, lost_reason` | 上記 + `owner_id, management_note`（9 field） |
| `Deal.archive` / `.export` | `[]`（export は rep 拒否: —） | `[]` |
| `Account.read` | 全8 field | 全8 field |
| `Account.create` / `.update` | `name, industry, website, phone, address, description` | 上記 + `owner_id`（7 field） |
| `Account.archive` / `.export` | `[]`（export は rep 拒否: —） | `[]` |
| `Contact.read` | 全11 field（`reports_to_contact_id` は専用 API のみ） | 全11 field（`reports_to_contact_id` は専用 API のみ） |
| `Contact.create` | `account_id, name, title, department, email, phone, mobile, is_primary` | 上記 + `owner_id` |
| `Contact.update` | `name, title, department, email, phone, mobile, is_primary, reports_to_contact_id` | 上記 + `owner_id, reports_to_contact_id` |
| `Contact.archive` / `.export` | `[]`（export は rep 拒否: —） | `[]` |
| `Quote.read` | 全13 field | 全13 field |
| `Quote.create` | `deal_id, title, valid_until, notes` | 同左 |
| `Quote.update` | `title, valid_until, notes` | 同左 |
| `Quote.submit` / `.withdraw_approval` / `.confirm` / `.cancel` | `[]` | `[]` |
| `Quote.approve` / `.reject` / `.export` | — | `[]` |
| `Lead.read` | 全11 field | 全11 field |
| `Lead.create` / `.update` | `company_name, contact_name, title, email, phone, source, status, estimated_amount, notes` | 上記 + `owner_id`（10 field） |
| `Lead.convert` / `.archive` | `[]` | `[]` |
| `Lead.import` / `.export` | — | `[]` |
| `Task.read` | 全12 field | 全12 field |
| `Task.create` | `title, kind, status, priority, due_date, notes, assignee_id, deal_id, account_id, contact_id, lead_id` | 同左 |
| `Task.update` | 左記から `assignee_id` を除く10 field | 左記11 field（`assignee_id` 含む） |
| `Task.complete` / `.archive` | `[]` | `[]` |
| `Product.read` | 全8 field | 全8 field |
| `Product.create` / `.update` | — | admin のみ: `code, name, category, unit, unit_price, description, active`（manager は —） |
| `Product.archive` | — | admin のみ `[]`（manager は —） |
| `NoteDocument.read` | 全5 field | 全5 field |
| `NoteDocument.create` | `deal_id, account_id, title` | 同左 |
| `NoteDocument.update` | `title` | 同左 |
| `NoteDocument.archive` | `[]` | `[]` |

**アクセス制御上の要点**:
- `management_note` は Deal の read/create/update すべてで **manager/admin のみ**。rep は read DTO にキーがなく、履歴イベントも表示されず、write は `FIELD_NOT_ALLOWED` で全体拒否される。
- `owner_id` は Deal/Account/Contact/Lead の **書き込みが manager/admin のみ**（rep も Deal/Account/Contact/Lead の read では `owner_id` を読める。Task の `assignee_id` は write が manager/admin のみ）。Product の書き込みは **admin のみ**。Quote の承認/却下/エクスポート、Lead の取込/エクスポート、Deal/Account/Contact のエクスポートは **manager+**。rep にも archive や Quote の提出/確定/取消などの機能 action は許可されている。
- **項目グループ・プロファイル・PII 分離は未実装**: 固定 3 ロールの直接 field リストのみ。`contact.pii` のようなグループや「金額なしプロファイル」はなく、Contact の email/phone/mobile は全ロール（admin 含む）が読み書きできる。金額 `amount` も全ロールが読める。
- **アクション分離は部分実装**: 層①は 8 resource types・45 action・121 grant を持つが、Deal の通常更新・ステージ変更・金額変更は単一 `update` にまとまり、`update_stage` / `change_owner` のような専用 action には分かれていない。`owner_id` / `management_note` は `update` 内の field grant 差で manager/admin に限定している。

---

## 4. AccessKit が供給するもの・ホストが補うもの

| 責務 | 実装主体・場所 | 内容 |
|---|---|---|
| ポリシーコンパイルと digest 計算 | ホスト（`authz.ts`）+ AccessKit `compilePolicy` | ホストが catalog/policy の JSON から SHA-256 digest を計算し、ref とともに `compilePolicy` に渡す。AccessKit は schema/semantic/provider 検証と CASL 準備を行う。テナント単位で遅延コンパイル・キャッシュ。 |
| action 判定 | AccessKit `authorize`（`check` / `assertAllowed` / `capabilitiesFor`） | role・action・resource type の許可と許可 field を返す。未登録ロールは `NO_GRANT`、未登録 action/type は `INVALID_INPUT`。失敗は fail-closed。 |
| 読取項目の投影 | AccessKit `projectRead`（`projectRow`） | 許可 field だけの新しい DTO を返す。許可外 field はコピーもされない。catalog 外 key を含む `values` は `INVALID_SOURCE` で `null`。 |
| 書込み項目の検証 | AccessKit `validateWrite`（`validatePatch`） | 更新 action の allow と行版に束縛し、許可外 field は `FIELD_NOT_ALLOWED`、未知 field は `UNKNOWN_FIELD`、catalog scalar 型違いは `INVALID_VALUE`、空 patch は `INVALID_INPUT` で全体拒否。型変換・部分適用はしない。 |
| 認証（本人確認） | **ホスト**（`request-auth.ts`, `modules/auth.ts`, `modules/scim.ts`, `app.ts`） | `ROCK_AUTH_MODE=dev`（既定）は従来の `x-rock-user` ピッカーで、UUID ヘッダを信頼し `resolveUser` で `active` な `app_user` に解決する。`GET /api/users` は dev モードでのみ無認証公開。`ROCK_AUTH_MODE=sso` はセッション Cookie（`rock.user_session`、ハッシュ照合・失効・期限・`active` を毎リクエスト確認）のみを受け付け、`x-rock-user` を無視し、状態変更メソッドに Origin 一致または `X-Rock-CSRF: 1` を要求する。OIDC/SAML ログイン・ログアウトと SCIM エンドポイントは別モジュールで実装中。**既定は dev のため、本物の認証を必須にするには sso 構成と IdP 検証が必要**。AccessKit は認証を一切提供しない。 |
| ロール解決と主体 snapshot | **ホスト**（`usecases.resolveUser` / `authz.principalOf`） | リクエストごとに DB から `tenant_id`・`role_id`・`sales_role.is_admin`・子ロール有無を読み、実効ロールを `Ctx.roles` に入れる。AccessKit の `PrincipalSnapshot` は `active: true, membershipActive: true, kind: 'human', accessEpoch: 'rock-access-v1'` 固定。 |
| epoch（鮮度）管理 | **ホスト**（`authz.ts` 定数） | `EPOCH = 'rock-access-v1'` を主体と期待値の両方に固定。現在は revocation 用の版管理や変化検知はない（§8）。 |
| ドメイン検証（enum/range/形式） | **ホスト**（`validation.ts`、`usecases.ts`） | AccessKit `validateWrite` は catalog scalar 型（string/integer/boolean）と field 許可のみを見る。`stage` の 6 値、`amount` の 0〜1e12、日付形式、UUID、文字列長・必須、失注理由必須、担当者の割当可能範囲などは `validation.ts` とユースケースが別途検証する。 |
| 作成・削除・アーカイブの入力検証 | **ホスト**（`usecases.ts`） | `validateWrite` は部分更新用。`createDeal` / `createAccount` は `assertAllowed(ctx, type, 'create')` で許可 field を取り、API key → DB field の対応を手動 allow-list で検査する（`validateWrite` は通さない）。必須項目・ドメイン検証もホスト。 |
| DB ロック・版 CAS・取引・監査・outbox | **ホスト**（`access.ts`, `usecases.ts`, `audit.ts`, `@rock/db`） | `dealForUpdate` の `SELECT ... FOR UPDATE`、`version` 一致検査（不一致 409）、更新後に `version = version + 1`。成功監査 `recordAudit` と `emitEvent`（outbox）は業務更新と同じ `db.write` 取引。拒否時は業務 Tx rollback 後、`recordDenied` が**別の `db.write` 取引**で拒否監査を記録する。 |
| 層② 可視性・404 統一 | **ホスト**（SQL） | `VISIBLE_DEALS`（`owner_id in visible_users(tenant, user)`）、`dealForUpdate`、`readDeal` は不可視・不存在・不正 UUID を同じ 404 にする。アカウントはテナント全員が読め、編集は所有者と上位ロールのみ（`can_edit` が無ければ 403）。単一の `visibilityPredicate` 一般化は未実装。 |
| 履歴・集計の項目保護 | **ホスト**（`usecases.ts`） | Deal の詳細履歴は `EVENT_FIELD` と `check(...).fields` で読めない項目の履歴を落とす。一覧・概要・口座集計は SQL 集計であり AccessKit の projectRead は通らない（§8）。 |

### 4.1 `validateWrite` が見ないもの（重要）

`validatePatch(ctx, type, row, raw)` は AccessKit `validateWrite` に渡す前に、更新 action の allow を確認し、空 `raw` を 422 `INVALID_INPUT` で拒否し、`validateWrite` の結果を返す。AccessKit が検査するのは **許可 field と catalog 型** だけである:

- `{ stage: 'not-a-stage' }` のような enum 外の値は、catalog 型が `string` であれば `validatePatch` 単体では通る（デモ的検証で確認済み）。API の `updateDeal` は `validatePatch` の前に `oneOf(stage, STAGES, 'ステージ')` を実行するため 422 になる。
- `{ amount: 1e13 }`（1e12 超）や `{ amount: 1.5 }` も、AccessKit の catalog 型 `integer`（safe integer）としては `1e13` が通る。API は `validation.amount()` が 0〜1e12 の safe integer を検査する。小数 `1.5` は AccessKit の `INVALID_VALUE` でも拒否される。
- UUID 形式、日付の実在性、文字列の trim/最大長、失注理由必須、`assertAssignable` 等は `validation.ts` / `usecases.ts` の責務。**`validatePatch` を直接呼ぶ新規コードは、ドメイン検証を自分で行わなければならない。**

### 4.2 空 patch と行 tenant の扱い（`d3f44b4` で修正済み）

- `validatePatch` は `raw` が空オブジェクトなら 422 `INVALID_INPUT` を投げる。
- HTTP の `PATCH /deals/:id` / `/accounts/:id` は `version` を必ず要求し、`version` だけ（変更 field なし）の no-op リクエストは `validatePatch` ではなく `assertAllowed(ctx, type, 'update', row)` で action 権限を確認して許可する。変更 field がある場合だけ `validatePatch` を通す。
- `snapshot()` は `row.tenant_id ?? ctx.tenantId` を使って `ResourceSnapshot.tenantId` を作る。別テナントの行（`row.tenant_id !== ctx.tenantId`）は AccessKit が `TENANT_MISMATCH` を返し、`check` は `{allow:false, reasonCode:'TENANT_MISMATCH'}`、`projectRow` は `null`、`validatePatch` は 403 `TENANT_MISMATCH` になる。テナント未指定の action 単体チェックだけ `ctx.tenantId` にフォールバックする。回帰テストは `access-policy.test.ts` にある。

---

## 5. リクエスト処理フロー（現行実装）

```text
HTTP /api/*
  ├─ bodyLimit(1 MiB)
  ├─ authMiddleware(db)（ROCK_AUTH_MODE）
  │    ├─ 公開: /api/auth/*, /api/scim/v2/*
  │    ├─ dev（既定）: x-rock-user → resolveUser(db, id)。GET /api/users も公開
  │    └─ sso: セッション Cookie → resolveSession(db, token)。x-rock-user は無視、
  │             状態変更は Origin/CSRF 検査
  │    └─ どちらも active な app_user + sales_role を DB で解決し
  │       roles = ['rep', ...(子ロールあり ? ['manager'] : []), ...(is_admin ? ['admin'] : [])]
  ├─ GET /me → me(): visible_users のチーム + capabilitiesFor(ctx)（全 resource×action の boolean）
  ├─ GET /deals → db.read(REPEATABLE READ, READ ONLY)
  │    └─ VISIBLE_DEALS で層② → 各行 readDealDto():
  │         projectRow(ctx,'Deal',row,dealAccessValues(row)) が null なら 403 NO_GRANT
  │         row の catalog field を全削除し、AccessKit の許可 DTO だけを Object.assign
  ├─ GET /deals/:id → VISIBLE_DEALS + 履歴（management_note 等は readable fields でフィルタ）
  ├─ PATCH /deals/:id → writeWithDeniedAudit(db.write)
  │    only(API keys) → dealForUpdate(FOR UPDATE) → version 一致(409)
  │    → validation.ts でドメイン検証・API key→DB field 変換
  │    → validatePatch(ctx,'Deal',cur,raw)（AccessKit validateWrite）
  │    → UPDATE + version+1 + deal_event + recordAudit(success) + emitEvent(outbox) を同一Tx
  │    → readDeal() で再投影して返す
  │    （例外時は rollback。HttpError.code が DENIAL_CODES なら recordDenied が別Txで監査）
  ├─ POST /deals → createDeal: assertAllowed('create') の field で API key を検査 → ドメイン検証 → INSERT → 同一Tx監査/outbox → readDeal()
  ├─ POST /deals/:id/notes → writeWithDeniedAudit: dealForUpdate → assertAllowed('Deal','update',cur)（field ではなく action 許可）→ deal_event → touched_at → 監査/outbox
  ├─ GET /accounts → テナント全員に公開（can_edit と可視商談からの集計付き）
  ├─ POST /accounts → createAccount: assertAllowed('create') + 手動 field allow-list → ownerId は rep には FIELD_NOT_ALLOWED → INSERT → 監査/outbox
  └─ PATCH /accounts/:id → updateAccount: FOR UPDATE → can_edit（所有者/上位）で 403 → version 一致(409)
       → ドメイン検証 → validatePatch（owner_id は rep 拒否）→ UPDATE/version+1 → 監査/outbox
```

- **エラー対応**（`authz.denyStatus`）: `FIELD_NOT_ALLOWED` / `UNKNOWN_FIELD` / `INVALID_VALUE` / `INVALID_INPUT` は **422**、`NO_GRANT` / `TENANT_MISMATCH` / `STALE_CONTEXT` / `INACTIVE` / `ACCESSKIT_ERROR` / `BINDING_MISMATCH` は **403**。HTTP 応答本文は `{ error: '日本語メッセージ' }` のみで、AccessKit の reasonCode や項目値は外部に出さない（監査 detail に reasonCode のみ残す）。`assertAllowed` の未知 action は `INVALID_INPUT` のため 422 になる。
- **404 統一（層②）**: `dealId` の不正 UUID、`dealForUpdate` で行が返らない、`readDeal` の不可視行はすべて `HttpError(404, '商談が見つかりません。')` で同一。行が可視でも層①で拒否された場合は 403/422 になる。
- **層②の範囲**: 現行で SQL 可視性が実装されているのは Deal（および Account の編集可否）が中心。`authz.ts` の catalog/grant は Contact/Quote/Lead/Task/Product/NoteDocument まで先行定義しているが、各モジュールの HTTP 実装と層② SQL は並行整備中であり、本書はそれらの完成を前提にしない。

---

## 6. `management_note` の読取投影と履歴フィルタ

- DB: `rock.deal.management_note text NOT NULL DEFAULT ''`（コメントで managers/admins only と明記）。
- AccessKit: Deal の `read` / `create` / `update` の grant で、rep の許可 field から `management_note` を除外。manager/admin は含む。catalog field 自体には存在する（`projectRead` が allow-list 外として落とす）。
- **読取投影**: `readDealDto`（`usecases.ts`）は `dealAccessValues(row)` を AccessKit に渡し、`projectRow` が返した DTO だけを row に戻す。`GET /deals`・`GET /deals/:id`・`GET /overview` の attention はすべてこの関数を通る。rep の DTO には `management_note` キー自体が現れない。manager/admin には値が入る。
- **履歴フィルタ**: `GET /deals/:id` の `readDeal` は `check(ctx,'Deal','read',raw).fields` を readable 集合にし、`EVENT_FIELD` で `deal_event.kind` → 項目名に写せる履歴（`name, stage, amount, close_date, next_step, owner, contact, lost_reason, management_note`）のうち、readable でない項目のイベントを **行ごと落とす**（マスクではなく削除）。rep では `management_note` 履歴が消え、manager/admin では `kind='management_note'` の old/new 値が見える。`owner` 履歴は `owner_id` が rep の read 許可に含まれるため rep にも残る（項目として読めるため）。
- **書込み拒否**: rep が `managementNote` や `ownerId` を PATCH すると `validatePatch` が 422 `FIELD_NOT_ALLOWED` を投げ、Tx 全体が rollback される。成功監査・outbox・履歴・version は変わらない。`POST /deals` で rep が `managementNote`/`ownerId` を指定した場合も 422 `FIELD_NOT_ALLOWED`（手動 allow-list）。
- **注意（残余）**: `deal_event` の自由記述メモ `body` は項目権限の対象外で、可視行のメモとして全ロールに返る。`overview.moves` は `stage/amount/close_date/created` のイベントを readable fields で再フィルタせず返す（現行 3 ロールはいずれもこれらの項目を読めるため現時点で漏洩はないが、将来「金額なし」等のプロファイルを足す場合は修正必須）。`readDealDto` が row から残す `account_name`, `owner_name`, `custom`, `is_open`, `is_stalled`, `quiet_days`, `version`, timestamps 等は AccessKit catalog 外のホスト項目であり、層①の field grant では保護されない。

---

## 7. 書込み拒否の別トランザクション監査

- 成功時: `recordAudit(q, ...)` と `emitEvent(q, ...)` は業務 `UPDATE`/`INSERT` と同じ `db.write` トランザクション内で実行され、commit と一致する。監査 detail は項目名・変更 field 名・stage 等の限定情報で、金額などの値そのものは入れない（既存の `deal_event` 側に履歴値がある）。
- 拒否時: `writeWithDeniedAudit(db, actor, meta, fn)` が `db.write(fn)` の例外を受け、`error.code` が `DENIAL_CODES`（`NO_GRANT`, `FIELD_NOT_ALLOWED`, `UNKNOWN_FIELD`, `INVALID_VALUE`, `STALE_CONTEXT`, `INACTIVE`, `ACCESSKIT_ERROR`）に含まれる場合、rollback 済みの業務 Tx とは別に `recordDenied` → `db.write(recordAudit(... outcome:'denied', detail:{reason: code}))` を実行する。レスポンスは元の 403/422 のまま。
- 記録例: `deal.update`/`account.update` 拒否は `object_id` に対象 ID、`account.create`/`deal.create` 拒否は `object_id=''`（作成前のため）、`detail.reason='FIELD_NOT_ALLOWED'`。テスト `access-policy.test.ts` は拒否監査が業務 Tx の rollback 後も残り、成功監査・outbox が増えず、拒否 detail に試行値が入らないことを確認する。
- **限界**: `writeWithDeniedAudit` は `code` 付きの `HttpError` だけを拾う。`validation.ts` の `bad()`（ドメイン検証エラー）や `only()` の未知キーは `code` なしのため拒否監査に残らない。`recordDenied` は監査 INSERT の失敗を `console.error` して握りつぶす（best-effort）であり、監査成功を応答の前提にはしていない。Phase 0（2026-12-23）で `rock_app` の UPDATE/DELETE/TRUNCATE 権限を剥奪し、所有者にも適用される追記専用トリガーを追加済み（本章末尾の Phase 0 追記参照）。拒否監査の best-effort とコード付きエラーのみが対象という限界は残る。

---

## 8. Architecture_Plan/ADR-0002 との差分（正直な比較）

ADR-0002 の完全形（二層認可の責務分界、不変ポリシー revision、opaque grant の束縛、完全な可視性述語、R4 返却確定点再確認、R6/R7 advisory lock・epoch/change_seq・trigger 等）と現行実装の差は以下。

| 論点 | Architecture_Plan/ADR-0002 の設計 | 現行実装（2026-12-22 時点） | 差分・リスク |
|---|---|---|---|
| 層①のエンジン | AccessKit strict/1 + CASL Provider | `authz.ts` で AccessKit 0.1.0 strict/1 相当を実装。`compilePolicy` / `authorize` / `projectRead` / `validateWrite`。条件なし・行条件なし | 基本方針は一致。ただし AccessKit は Developer Preview で API 安定保証なし |
| ポリシー revision・不変性 | 不変 policy revision を管理し、変更時は新 revision、旧 revision の書込み拒否（AC-14）、信頼済み digest 照合 | catalog/policy/grants は `authz.ts` にコード固定（revision 1）。digest は起動時計算するが外部保存値との照合なし。`compiledByTenant` に永久キャッシュ | ポリシー配布・管理・版検証・再コンパイルの仕組みがない。変更はデプロイ（コード変更）のみ |
| 主体の認証・IdentityContext | 本物のセッション／トークン検証、`x-rock-user` 廃止、`/users` 公開廃止 | 部分的に実装: `authMiddleware` が dev（既定、`x-rock-user` ピッカー＋`GET /users` 公開）と sso（`user_session` の不透明トークン、失効・期限・active 確認、CSRF 検査）を切替。OIDC/SAML（`modules/auth.ts`）と SCIM（`modules/scim.ts`）は並行実装中。テストは dev モードで実施 | **既定は dev でなりすまし可能**。sso を既定・必須にする運用と IdP 実結合の検証、`x-rock-user` の本番無効化が残る。合成データ・localhost 試用限定。AccessKit は認証を提供しない |
| ロール／プロファイル／項目グループ | `sales_role` と permission profile を分離。profile × action × 項目グループ、PII/金額分離、派生値制約 | `sales_role` の階層・`is_admin` から実効ロール rep/manager/admin を導出し、固定 grant 表で直接 field を列挙。項目グループ・profile 割当・派生値・金額なし/PII なしプロファイルなし | 管理者は全項目、全ロールが Contact PII と Deal 金額を読める。より細かい職務分離は未実装 |
| action 設計 | `update` / `update_stage` / `change_owner` の分離、Use Case ごとの許可 field の積 | 8 resource types・45 action・121 grant を定義。Deal は単一 `update` で name/stage/amount/... を更新し、owner_id/management_note を manager+ に限定。Quote 承認等の機能 action は定義済み | 同一 `update` 内の field 差で制御しており、ADR の action 分離より粗い。API・モジュールの実装範囲は進行中 |
| opaque grant と判定の真正性 | AccessKit の生 decision をホスト port の WeakMap に隠し、actor・action・row id/version に束縛。複製 decision の項目拡張・他 actor の grant を拒否（`FOREIGN_GRANT`, `OTHER_ACTOR`） | `check` は `{allow, fields, reasonCode}` を返すが、`projectRow`/`validatePatch` は呼び出しごとに `ctx` と行から `authorize` を再実行し、生 decision を引数に取らない。`Ctx` はホスト内部でのみ生成 | 外部から偽造 decision を渡す入口はない一方、opaque grant の束縛テスト（別 actor/別向き/別版）はポート設計として存在しない。`Ctx` を偽造できる内部コードは防げない |
| `validateWrite` とドメイン制約 | Write DTO は AccessKit の許可 field と Use Case の書ける field の積。enum/range はホストで検証 | AccessKit は field 許可 + catalog 型のみ。`usecases.ts` が `validation.ts` で `oneOf(stage)`, `amount(0..1e12)`, `day`, `uuid`, 文字列長等を `validatePatch` の前に検証。`validatePatch` 単体は enum/range を見ない | 直接 `validatePatch` を呼ぶコードはドメイン検証を自前で行う必要。テストにも境界を明記 |
| 層② 可視性述語 | `visibilityPredicate(ctx, objectType, mode)` を単一実装し、取引先/コンタクト/商談/活動/リードへ共通適用。404 統一 | Deal は `VISIBLE_DEALS` / `dealForUpdate` / `visible_users`。Account はテナント全員 read・所有者/上位のみ edit。他オブジェクトはモジュール実装に依存。`planAccess`/`plan-kysely` は未使用 | 単一述語の登録簿はなく、オブジェクトごとの SQL。層①の grant はあるが層②が未配線のルートは保護されない |
| R4 返却確定点の再確認 | 読取結果を返す直前に権限取消・行版変更を再確認し、取消済みなら破棄（最終確認） | 読取は `REPEATABLE READ, READ ONLY` のスナップショットで行い、返却直前の再認可・epoch/版再確認はない。`enforceRead` の `finalCheck` も未使用 | 読取中にロール変更や所有者変更が commit しても、古い権限の結果が返る残余窓がある |
| epoch / change_seq / revocation | tenant policy epoch + principal epoch、権限・共有変更で失効、STALE_CONTEXT、trigger/advisory lock で構造変更と直列化（R6/R7） | `EPOCH = 'rock-access-v1'` 固定。`resolveUser` / `resolveSession` は毎リクエスト DB を読むが epoch は変わらない（セッション失効は認証段階では効くが、認可済みリクエストの途中失効はない）。AccessKit の `STALE_CONTEXT` 分岐は通常到達不能。`compilePolicy` はキャッシュされたまま | 権限取消・ロール変更・構造変更の即時失効はない。進行中 Tx と管理変更の競合防止もなし。合成・低同時実行・固定 profile の間だけの割り切り |
| 動的共有・チーム・OWD | チーム共有、OWD 動的変更、構造変更 API、共有変更の直列化 | なし。可視性は `sales_role` 階層に固定的に従う。共有・OWD・権限管理 API は未実装 | ADR 完全形の大きな部分を意図的に見送り中。構造変更は seed/DB 直接のみ |
| 監査・outbox | 成功は同一 Tx、拒否・認証失敗は別 Tx、追記専用ロール、値は入れない | `recordAudit`/`emitEvent` は同一 Tx。`writeWithDeniedAudit` は rollback 後に別 Tx で拒否監査（best-effort、code 付きエラーのみ）。監査の追記専用 DB 権限・トリガーは Phase 0 で実装済み。outbox の配送 worker は未実装 | 成功監査と業務 commit の一致は実装済み。拒否監査の網羅性・信頼性は限定的（追記専用性は DB ロール＋トリガーで保証） |
| カスタム項目 | `custom_field` 定義・項目権限・登録済み定義のみ許可（ADR-0003） | `deal.custom` / `account.custom` は jsonb として返却されるが、AccessKit catalog に含まれず field grant 対象外。`readDealDto` は row の `custom` をそのまま残す | カスタム項目の値は層① field 権限で保護されない。金額なし/PII なし制約も未実装 |
| エラー・404/403 | 不可視と不存在は同一応答。権限不足は 403/404 をオブジェクト規則で統一 | Deal の不可視・不存在・不正 UUID は 404 同一。層①拒否は 403/422。Account の非所有者編集は 403（Account は全員 read のため）。`denyStatus` の分類は実装依存 | 既存 Deal の 404 統一はテスト済み。層①の詳細 reasonCode は外部応答に出さず日本語メッセージのみ |
| 実行環境・データ | 実データ・本番運用への拡張を見据えた統制 | 合成データ（`seed.ts` は架空の企業・人物・相対日付）、単一テナント seed、ローカル PostgreSQL。既定は dev の `x-rock-user` 選択。sso 用のセッション・OIDC/SAML・SCIM は並行実装中 | **合成データ・単一マシン試用限定**。実データ・多人数本番・外部公開前に既定 dev の廃止、sso/IdP 実結合、epoch/R4/R6/R7・権限管理・監査強化が必要 |

---

## 9. 既知の限界・残余リスク（まとめ）

1. **Developer Preview / npm 未公開**: AccessKit 0.1.0 はプレビューであり、API 安定性・本番動作は保証されない。固定 commit `137178f...` の tarball を vendor し、更新時は再検証が必要。
2. **既定の認証が dev のまま**: `ROCK_AUTH_MODE` 未設定時は `x-rock-user` ヘッダ依存で、`GET /api/users` も公開。`sso` モード（セッション Cookie・OIDC/SAML・SCIM）の実装は進んでいるが、本 QA は dev モードのみ検証しており、実 IdP・本番 cookie/TLS・鍵運用は未検証。AccessKit は認証を提供しない。実データ禁止。
3. **epoch が固定**: `rock-access-v1` のみ。ロール・階層・`is_admin` の変更、権限取消、ポリシー更新を既存セッション／進行中リクエストへ即時失効させる仕組みがない。AccessKit の `STALE_CONTEXT` は実質未使用。
4. **読取返却直前の再確認なし**: 読取スナップショット取得後に取消が commit されても旧権限の結果が返る。R4 の最終確認・行版再確認は未実装。
5. **層②の一般化なし**: 単一 `visibilityPredicate` ではなくオブジェクト別 SQL。Deal は `VISIBLE_DEALS`/`dealForUpdate` で 404 統一済みだが、全オブジェクト・全入口（一覧・集計・履歴・エクスポート・将来の MCP/Worker）での横断保証は未検証。`planAccess`/`plan-kysely` は使っていない。
6. **アクセス制御の適用範囲**: `authz.ts` の catalog/grant は 8 種を定義するが、HTTP で層①を実際に呼ぶのは現時点で `/me`（capabilities）、Deal、Account の経路が中心。他モジュールは並行実装中であり、route 追加時に `assertAllowed`/`projectRow`/`validatePatch` を通す必要がある（付け忘れは即漏洩）。`createDeal`/`createAccount` は `validateWrite` ではなく手動 allow-list。`delete`/`archive`/`export`/`approve` 等の機能 action は grant があっても対応ルートが未実装のものがある。
7. **項目保護の抜け**: 層①は Deal の `management_note` と `owner_id` 等の field grant を守るが、`readDealDto` が残す結合・計算列（`account_name`, `owner_name`, `is_open`, `is_stalled`, `quiet_days` 等）、`custom`、`overview`/`listAccounts` の集計値、`overview.moves`、`deal_event.body` は AccessKit catalog 外。Contact の PII 分離や金額なしプロファイルは未実装。`protectRead`/`enforcement`/`dlp`/`plan-kysely` は未使用で、応答は封印されていない。
8. **書き込み検証の境界**: `validatePatch` は AccessKit の field 許可と catalog 型のみ。enum/range/UUID/日付/文字列長/必須/割当可能範囲は `validation.ts` とユースケース依存で、直接 `validatePatch` を呼ぶコードはドメイン検証を自分で行う必要がある。`validateWrite` は部分更新用で、作成・削除・アーカイブ・機能 action の入力検証はホストの別コード。
9. **監査の限界**: 拒否監査は `writeWithDeniedAudit` が拾う `code` 付き AccessKit 拒否のみで、別 Tx・best-effort（失敗を握りつぶす）。`bad()` 等の入力検証拒否は監査されない。Phase 0 で DB ロールによる追記専用制約（UPDATE/DELETE/TRUNCATE 拒否）を実装済み。`audit_event` の成功監査は業務 Tx と同一だが、改ざん検知チェーン・保持削除・配送は未実装。
10. **動的共有・構造変更なし**: チーム共有・OWD・ロール割当・カスタム項目定義のオンライン変更は提供しない。`sales_role` の子ロール有無で manager 判定するため、階層変更は権限に直結する。構造変更をオンライン化する際は ADR-0002 の R4/R6/R7 一式（epoch/change_seq、advisory lock、trigger、policy 再コンパイル、旧 revision 拒否、最終確認）を先に実装する必要がある。
11. **データ型・サイズ**: AccessKit catalog は string / boolean / safe integer のみ。`amount bigint` は `@rock/db` の type parser で Number 化、`close_date` は `YYYY-MM-DD` 文字列、UUID は文字列、NULL 相当は `dealAccessValues` で空文字に正規化。AccessKit の上限（1 grant 64 field、policy 256 rule、64KB 等）は現行 121 grant で収まっているが、将来の grant/field 追加時に確認が必要。`custom` JSON や null 値は catalog の単純 scalar にそのまま乗らない。
12. **テスト・保証の範囲**: `apps/server/test/access-policy.test.ts` は層①の許可表・fail-closed・tenant mismatch・validatePatch/projectRow・/me capabilities・Deal/Account の拒否・監査・404 既存テストを専用 DB `rock_mvp_test_accesspolicy` で検証する。テストは dev 認証モード（`x-rock-user`）で実行しており、sso セッション認証・OIDC/SAML/SCIM・並行実装中の他モジュールの完成・全オブジェクトの層②統一はこのテストの対象外。実 DB ロール分離（`rock_app`）とテナント RLS は Phase 0 で追加し、HTTP テストは全てアプリロール経由で実行される。専用の DB 保証テストは `packages/db/test/rls.test.ts`。

---

## 10. 検証（再現手順と結果）

```bash
cd apps/server
ROCK_DB=rock_mvp_test_accesspolicy node --test --test-concurrency=1 --test-reporter=spec test/access-policy.test.ts
# 12 tests / 12 pass / 0 fail
```

テストの主な観点:

- 8 resource types × 全 action × 3 role の **許可・拒否表**（`check`, `allowed`, `capabilitiesFor` を独立に定義した期待表と照合）。
- 実効ロールのデフォルト rep、manager = rep+manager、admin = rep+manager+admin の加算性。
- `Deal` の `management_note` が rep の read/write/field projection に含まれず、manager/admin に含まれること。Account/Contact/Lead/Task/Product の代表 field 差。
- 未登録ロール（`NO_GRANT`）、未登録 action / resource type（`INVALID_INPUT`、fail-closed）。
- `policyFor` のメタデータ（strict/1、catalog/policy ID・revision、provider、digest、epoch、grantCount=121）、テナント別コンパイル・キャッシュ・policy digest の差、不正テナントでのコンパイル失敗と `ACCESSKIT_ERROR` fail-closed。
- 別テナント行の `TENANT_MISMATCH`（`check`/`assertAllowed`/`projectRow`/`validatePatch`）と、同一テナント・別テナントそれぞれの正常系。
- `validatePatch` の許可変更、禁止 field（`management_note`, `owner_id`, `account_id`, `id`）、未知 field、型違い、複合 patch の全体拒否、空 patch 拒否、manager/admin の許可、Account の owner_id 制御、ドメイン検証が AccessKit の外であることの確認。
- `projectRow` が許可 field のみ返し、rep から `management_note` を落とすこと、manager/admin は含むこと、未知ロール・catalog 外 key・別テナント行で `null` になること。
- `createApp(db)` 経由（dev 認証モード）: `/me` の capabilities が rep/manager/admin の実効ロールと一致すること、未認証 401、Deal の read projection と履歴フィルタ、rep の管理項目・所有者変更・作成の 422 拒否、成功監査/outbox 不変、別 Tx の拒否監査、Account の ownerId 設定拒否と manager の正常更新。

UI は本タスクの対象外（`apps/web` は変更していない）。

---

## 11. 残課題（優先順）

1. **認証の本番化**: `ROCK_AUTH_MODE=sso` を既定・必須にし、dev の `x-rock-user` と無認証 `/users` を本番経路から廃止する（ADR-0002/P0-1）。OIDC/SAML・セッション・SCIM の実 IdP 結合、cookie/TLS/鍵運用、失敗時監査を検証する。AccessKit の `PrincipalSnapshot` は認証済み主体からホストが作る。
2. **epoch / 鮮度管理**: tenant policy epoch + principal epoch を DB の権限・構造版から合成し、権限変更で失効させる。返却前再確認（R4）と構造変更の直列化（R6/R7）はオンライン権限変更を許す前に実装。
3. **層②の共通化**: `visibilityPredicate` 登録簿と全オブジェクトの 404 統一・一覧/集計/履歴/エクスポート横断保証。`planAccess`/`plan-kysely` を使うかは別途判断。
4. **項目グループ・profile・PII/金額分離**とアクション分離（`update_stage`, `change_owner` 等）。計算列・`custom`・概要集計・`overview.moves` の項目保護。
5. **書込み・監査の強化**: `validatePatch` 前のドメイン検証を共通化（直接呼び出しでも漏れない API に）、`writeWithDeniedAudit` の対象拡大と監査失敗時の扱い、監査追記専用 DB ロール。
6. **未配線モジュールへの層①適用確認**: Contact/Quote/Lead/Task/Product/NoteDocument の route 追加時に `check`/`assertAllowed`/`projectRow`/`validatePatch` を通すことのテスト。AccessKit 更新時の再検証と vendor SHA 更新。

## Phase 0 追加保証（2026-12-23）

- **実行時ロール**：HTTP アプリ（`createApp`）は `openDb().app` = 非所有者ロール `rock_app` で接続する。`apps/server/src/main.ts` は `openAppDb()` のみを開き、所有者資格情報を持たない。所有者接続は setup・移行・テストの直接検査専用。
- **テナント RLS**：`tenant_id` を持つ業務22表（`account` / `contact` / `lead` / `deal` / `deal_event` / `task` / `product` / `quote` / `quote_line` / `quote_approval` / `note_document` / `custom_field_def` / `audit_event` / `outbox_event` / `forecast_snapshot` / `forecast_snapshot_row` / `user_identity` / `user_session` / `auth_transaction` / `saml_replay` / `scim_group` / `scim_group_member`）に `tenant_isolation` ポリシーを有効化。認証コンテキストの `tenant_id` を `AsyncLocalStorage` で伝播し、アプリロールの各トランザクションで `set_config('rock.tenant_id', ..., true)` を設定する。コンテキストなしは0行、越境 INSERT は WITH CHECK で拒否、越境 UPDATE/DELETE は0行。
- **RLS 対象外**：`tenant` / `sales_role` / `app_user` はログイン解決と利用者ディレクトリに必要なため対象外。アプリ層のテナント条件と `/api/users` のテナント絞り込みに依存する残リスクである。
- **監査の追記専用**：`rock_app` から `audit_event` の UPDATE/DELETE/TRUNCATE 権限を剥奪し、所有者を含む UPDATE/DELETE/TRUNCATE を拒否するトリガーを追加。INSERT/SELECT はテナント内のみ許可。監査の完全な網羅性（`bad()` 等の入力検証拒否は対象外）と改ざん検知チェーンは未実装のまま。
- **検証**：`packages/db/test/rls.test.ts` が非所有者・非スーパーユーザー、RLS 未有効テーブルなし、コンテキストなし0行、テナント分離、越境 INSERT/UPDATE/DELETE 拒否、監査 INSERT 可・UPDATE/DELETE/TRUNCATE 拒否、移行履歴の所有者専用を検証する。`packages/db/test/migrations.test.ts` が旧 DB の保持更新、`last_contact_at` 埋戻し、チェックサム改ざん検出を検証する。

## 外部LLM等へのデータ送出との関係（ADR-0006、2026-12-24制定）

2026-12-24のPO判断Bにより、外部LLM等へのデータ送出ポリシー（ADR-0006、非公開の設計記録）を制定した。認可の観点では、AIによる外部送出を既存の二層認可＋テナントRLSの延長として扱わず、次の統制を追加で要求する。各統制の実装・検証・受入状況は次のとおり（**実データでの外部 AI 送信は人間による受入完了まで禁止**）。

| 統制項目 | 実装状況（`039` / Step 0 時点） | 機械検証 | 人間による受入 |
|---|---|---|---|
| 環境データモード・外部送信スイッチ・緊急停止（Issue #1/#2） | 実装済み（`data-policy.ts`、DB 永続 `ai_environment_control`、WebUI トグル） | テスト済み（`ai-external-toggle.test.ts` 等） | 未了（正式 G2/実データ承認前） |
| 外部送信チャネル 5 系統分離（Step 0 / P1-6） | 実装済み（`AI/MCP`・`public_api`・`webhook`・`external_sync`・`surf`、`egress_channel_policy`） | テスト済み（`egress-policy.test.ts`） | 未了 |
| 事前開示監査 fail-closed（Issue #12） | 実装済み（MCP `tools/call`・AI 各ループ・メール送信前、`503 AUDIT_WRITE_FAILED`） | テスト済み（`pre-disclosure-audit.test.ts`） | 未了 |
| 承認済みルート `endpoint_origin` 実照合・日次クォータ・台帳（Phase D3 + Step 0） | 実装済み（`/api/ai-assistant` へ統合、追記専用 `ai_usage_ledger`） | テスト済み（`ai-governance.test.ts`、`ai-assistant.test.ts`） | 未了（ZDR 契約確認・法務/PO 受入） |
| 上長メモ無条件除外・失注理由/活動本文の既定除外＋オプトイン＋DLP（Step 0 / P1-1） | 実装済み（`management_note` は本体・`deal_event` 履歴とも除外、`real` モードは Presidio 未設定時 `503 DLP_UNAVAILABLE`） | テスト済み（`ai-assistant.test.ts`、`pre-disclosure-audit.test.ts`、`ai-governance.test.ts`） | 未了（日本語評価セットでの検出率評価含む） |
| 会話履歴バインディング（権限変更・参照ID集合の再検証） | 未実装（プレビュー `/api/ai/conversations/:id/stream` は `X-Rock-Ai-Mode: governed-preview` 明示） | — | 未了 |

- **3層認可を取得前に適用**：テナントRLSだけでは同一テナント内の行の可視性を判定しない。外部送出するデータは取得・検索・集計の前に、テナントRLS、`visible_users`等の行可視性、AccessKitの項目投影の3層を通す。
- **項目カタログ外データ**：議事録本文（`doc`）、活動メモ本文、カスタム項目（`custom`）はAccessKitの項目allow-listでは守れない。action権限＋行可視性＋Purpose別allow-listで制御し、段階1ではこれら自体を外部送出しない。既存の検索索引ルール（検索actionを持つ全権限プロファイルが読める項目だけを索引化）も維持する。
- **上長メモと履歴**：上長メモは本体（`management_note`）と変更履歴（`oldValue`／`newValue`）の両方を外部送出対象から除外する。`contact`／`custom`／`management_note`の履歴も常時除外する。
- **MCP**：MCP／APIトークン経由の外部クライアントも外部送出として扱う。実データ環境ではPurpose・allow-list・承認が整うまでトークン発行と`/api/mcp`を無効化する（外部LLMを使わない場合も実データ投入前の必須条件）。
- **会話履歴の束縛**：会話履歴はサーバー発行バインディング（経路区分、プロバイダー／モデル、ポリシー版、権限状態、参照記録ID集合、履歴本文ハッシュ）に結び付け、リクエストごとに参照記録の可視性を再確認する。現行の固定`EPOCH`は権限変更検知に使えないため、これに依存しない。
- **送信前監査**：外部送出・MCP返却の前に監査を同期的に記録し、書けない場合は送出しない（fail-closed。通常のCRM操作は継続する）。監査にプロンプト本文・応答・値・秘密を入れない。
- **実データ投入前**：環境単位の外部送信スイッチ（実データ環境は既定OFF）とMCP無効化が実装・検証されるまで実データを投入しない。実データでの外部利用は、ADR-0006の受入条件をすべて満たした後とする。
