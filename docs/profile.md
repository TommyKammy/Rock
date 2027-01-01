# Profile：Rock（汎用 CRM/SFA プラットフォーム）

> Composable Core Standard v1.0 の Profile ひな形に基づく記録です。秘密の値、個人の名前、連絡先は書きません。

## 1. 概要

| 項目 | 記入 |
|---|---|
| 目的と利用者 | 汎用 CRM/SFA（商談・取引先・担当者・見積・承認・分析・外部連携）。利用者は営業担当（rep）、上長（manager）、管理者（admin） |
| レベルと、その理由 | 目標：**L1（社内利用）**。社内の業務データと仕事用連絡先を扱い、社員のみがログインして利用する構成。社外共有や取り消せない外部送金等は持たない |
| 本番を動かす組織 | ほかの組織にも配る（**配る製品**・公開リポジトリ） |
| 対応するレベルの上限と理由（配る製品だけ） | **L1 まで**（現時点で H-02 侵入テスト・H-03 SLO 負荷試験・H-04 不変監査外部保管が未完了のため） |
| 構成とDB、選んだ理由 | **Node.js 26 + PostgreSQL 18 + Hono + pg-boss + React + TanStack Table + ECharts**。RLS・複雑な集計・常駐ジョブ・社内ネットワーク連携に対応するため。4章標準構成との差分（既存アプリ）：raw `pg`（vs Kysely）、独自 OIDC/SAML セッション（vs Better Auth）、`node:test`（vs Vitest）、Loopo 独自移植（vs `@base-ui/react` + `CSPProvider`） |
| SQLiteの5つの条件（使う場合） | 対象外（PostgreSQL を使用） |

## 2. 環境の宣言

| 項目 | 手元 | 検証 | 本番（推奨値） |
|---|---|---|---|
| レベル | L0 | L0（未配備） | L1（推奨値・導入組織が宣言） |
| 扱うデータ | 合成データだけ | 合成データだけ | 社内の営業業務データ（推奨値） |
| 使う会社（取引先がログインするなら、それも数える） | 1社（合成） | 1社（合成） | 1顧客1環境（推奨値） |
| 使える人 | 開発と判定のエージェント | 依頼者・認めた社員・開発と判定のエージェント | 導入組織が許可した社員（推奨値） |
| ログイン | 仮ログイン（試作）、試験用IdP（結合試験） | 企業IdP（試験利用者） | 企業IdP（OIDC / SAML）（推奨値） |
| 権限の取消が効くまで（アプリの中での変更） | 次の要求から | 次の要求から | 次の要求から（推奨値） |
| 権限の取消が効くまで（IdPでの変更。無効化、割り当ての解除、所属・上長の変更） | SCIM 受信時即時（定期再照会はフェーズ B） | 未実施 | 15分以内（推奨値。SCIM 単独では Entra 約40分遅延あり） |
| ダウンロード用URLの有効時間 | 対象外（アプリ経由プロキシ） | 対象外 | 対象外（署名付きURLを直接返す場合は5分以内） |
| 復元の目標時間 | 対象外 | 未実施 | 4時間以内（推奨値） |
| 宣言した人 | 開発エージェント | 未定 | 導入組織（非公開で保管） |
| 期限 | 宣言から90日（合成専用環境変数で制御） | 未定 | 宣言から1年（推奨値） |

## 3. 一覧

**正本**（C-01a）

詳細は [docs/data-ownership.md](data-ownership.md)（全 94 表・RLS 89 / 対象外 5）。

| データ | 正本 | 受け取り元（ほかから受け取る場合） |
|---|---|---|
| 取引先・担当者・関係者ロール・リード | Rock (`rock.account` / `contact` / `deal_contact_role` / `lead`) | CSV 取込、Public API v1 |
| 商談・経緯・議事録・タスク・添付メタデータ | Rock (`rock.deal` / `deal_event` / `note_document` / `task` / `attachment`) | 画面・API（添付本体は S3 互換ストレージ） |
| 製品・見積・明細・承認 | Rock (`rock.product` / `quote` / `quote_line` / `quote_approval`) | 画面・API（承認エンジン既定 `host`） |
| 利用者・役割・組織・セッション | Rock (`rock.app_user` / `sales_role` / `user_identity` / `user_session`) | 企業 IdP（OIDC `issuer+subject` / Entra `tid+oid`、SCIM v2） |
| 監査ログ・利用量台帳・送信予定 | Rock (`rock.audit_event` / `ai_usage_ledger` / `outbox_event`) | 業務処理・事前開示監査（追記専用） |
| 外部メール・予定差分 | Rock (`rock.synced_activity`) | Google / Microsoft 365（オプトイン既定 OFF） |

**保持期間と削除方法**（推奨値。実際の値は導入組織が規程に合わせて設定）

| 対象 | 保持期間 | 削除方法 |
|---|---|---|
| 業務データ（自由記述、添付、索引を含む） | 終了後 5 年（推奨値） | `apps/server/src/modules/retention.ts` の保持ポリシー・匿名化（添付・同期メール・AI 会話・通知の自動削除網羅はフェーズ B） |
| 監査 | 5 年（推奨値） | 追記専用（`audit_event` UPDATE/DELETE 不可）。期限後はオフサイト退避＋管理者手順 |
| 動作ログ | 30 日（推奨値） | 外部ログ基盤のローテーション（Pino 構造化・秘匿マスク済み） |
| バックアップ | 30 日（推奨値） | `scripts/backup.sh` の `ROCK_BACKUP_KEEP` で世代管理（オフサイト保管は導入組織設定） |

**入口**（C-02a）

| 入口 | 認証の方法 | 呼ぶ業務処理 |
|---|---|---|
| `/api/healthz` | 認証不要（DB `select 1` のみ、業務データ非返却） | 稼働確認 |
| `/api/ops/monitor` (`mountOpsMonitor`) | `ROCK_MONITOR_TOKEN` Bearer（16文字以上、fail-closed） | 集計・ワーカー最終成功時刻 |
| `/api/auth` (`mountAuth`) | OIDC / SAML コールバック・Session Cookie + `Origin` 必須 | 認証・セッション発行・ログアウト |
| `/api/scim/v2` (`mountScim`) | SCIM Bearer トークン（テナント固定） | ユーザー／グループ同期 |
| `/api/v1` (`mountPublicApi`) | API トークン（`api:read` / `api:write`、チャネルポリシー・冪等キー） | 業務 CRUD ユースケース |
| `/api/v1/web-to-lead/:slug` (`mountWebToLead`) | フォーム専用ハッシュ化トークン＋Origin/CORS＋ハニーポット＋レート制限＋Public API ゲート（管理 API は管理者限定 Session Cookie） | Web-to-Lead 公開受付・フォーム管理 |
| `/api/mcp` (`mountTokens`) | API トークン（合成専用ゲート＋緊急停止＋事前開示監査） | 読み取り専用 MCP ツール |
| `/api/agent/v1` (`mountAgentV1`) | AI担当者専用 Bearer トークン（`rock_aw_`、人間セッション併用拒否・`ROCK_AI_WORKER_ENABLED=true` かつ段階 2/3 限定・4入口のみ・単一Tx事前開示監査） | 停滞商談一覧・経緯・下書き保存・下書き状態照会（OpenAPI: `docs/agent-v1.openapi.json`） |
| `pg-boss` | 内部ワーカー（最小権限 `rock_app`、`migrate: false`） | outbox / webhook / 外部通知配送 / 契約更新アラート（`rock.renewal.check`） |
| CLI (`proposals:purge`, `proposals:investigate`, `proposals:reconcile`, `contacts:inspect-anonymized`, `contacts:reanonymize`, `ai-worker:init`, `ai-worker:advance-stage`, `ai-worker:stop`, `deal-summary-trial:init`, `deal-summary-trial:advance-stage`, `monitor`) | ホスト実行（`ROCK_DB` 必須。`ai-worker:init` / `ai-worker:advance-stage` / `deal-summary-trial:init` / `deal-summary-trial:advance-stage` は所有者接続限定、`ai-worker:stop` は停止専用、`contacts:reanonymize` は `synthetic-only` 環境限定・既定ドライラン） | 提案保守・突合・匿名化済み担当者点検/再匿名化・AI担当者試行初期化/段階進行/緊急停止・要約試行初期化/段階進行・監視 |
| `mountAdmin`, `mountOrg`, `mountScimSettings`, `mountEgressPolicies`, `mountAccessPolicy`, `mountAiWorkers` | Session Cookie（SSO 時 `Origin` 必須）/ 管理者・上長（停止は有効責任者も可）認可。`mountAiWorkers` は `ROCK_AI_WORKER_ENABLED=true` 限定・AccessKit/動的ポリシー非依存 | 管理・組織・SCIM設定・外部送信ポリシー・動的権限ポリシー・AI担当者管理/停止 |
| `mountContacts`, `mountLeads`, `mountTasks`, `mountCommerce`, `mountContracts`, `mountCases`, `mountDocuments`, `mountTimeline` | Session Cookie + AccessKit + RLS | 顧客・リード・タスク・見積/承認・契約/資産・ケース・議事録・タイムライン |
| `mountForecast`, `mountQuotas`, `mountInsights`, `mountSemanticReports`, `mountDashboards`, `mountViews` | Session Cookie + AccessKit + RLS | 予測・予算・分析・定型レポート・保存ビュー |
| `mountData`, `mountProcess`, `mountRelations`, `mountAttachments`, `mountXlsxExport`, `mountPipelines`, `mountCustomObjects`, `mountPageLayouts` | Session Cookie + AccessKit + RLS | CSV・プロセス・関係者・添付・Excel・パイプライン・カスタムオブジェクト/数式・レイアウト |
| `mountNotifications`, `mountWebhooks`, `mountRetention`, `mountAutomation`, `mountExternalSync`, `mountEmailTemplates`, `mountSharing` | Session Cookie + AccessKit + RLS | 通知・Webhook・保持・自動化・同期・メールテンプレート・共有 |
| `mountAiGateway`, `mountAiAssistant`, `mountAssistant`, `mountRetrieval`, `mountProposals`, `mountAiGovernance`, `mountDealSummary` | Session Cookie + ADR-0006 ゲート + 事前開示監査（`mountDealSummary` は `ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true` かつ合成専用環境限定） | AI 設定・質問応答・提案・ガバナンス・商談経緯要約試行 |

**操作**（判定の範囲、C-06d）

| 操作 | できる役割と対象 | 版の扱い（必須 / 自動処理で不要 / 追記 / 前提：） | 承認の前提とする項目 |
|---|---|---|---|
| 商談作成・更新 | 担当／上長／管理者（可視範囲） | 更新は `version` 必須（CAS） | — |
| 議事録作成・更新 | 可視商談／取引先の書込権限者 | 更新は `version` 必須 | — |
| 見積作成・更新・提出・採用 | 商談書込権限者 | 更新・提出は `version` 必須 | 明細・金額・割引率・税率・有効期限・ハッシュ |
| 値引き承認・却下（1/2段階） | 上長／別管理者（自己承認・同一人2段階禁止） | 前提：対象承認が `pending`・内容ハッシュ一致・四眼原則 | 見積内容ハッシュ |
| 提案生成・修正・適用 | 権限者（既定 OFF・合成専用・厳密 `Origin`） | 適用は `base_version`・冪等キー必須 | `next_step` / `next_step_due_date` |
| 共有ルール・パイプライン設定 | 上長（配下のみ）／管理者 | 前提：使用中ステージは `409 STAGE_IN_USE`（`FOR SHARE` 直列化） | — |
| 自動化ルール実行 | システム（作成者可視範囲再判定・無効作成者スキップ） | 自動処理で不要（`UNIQUE(tenant_id, rule_id, event_id)` で重複排除） | — |
| 外部AI/MCP有効化・緊急停止 | 管理者 | 前提：`synthetic-only` 宣言・行ロック `FOR UPDATE` | — |
| 管理者保守 CLI（提案パージ等） | 有効管理者 | 前提：`ROCK_DB` 明示・全件 `order by id` ロック | — |

**監視の指標**（C-12c。監視と通知は外部監視ツールに任せる）

| 指標と取得の方法 | 意味と単位 | 推奨するしきい値と期間 | 異常のときの対応（手順の場所） |
|---|---|---|---|
| `GET /api/healthz` | HTTP 死活・DB 接続（200/503） | 非 2xx またはタイムアウト | [docs/operations.md](operations.md) §6.4 (`service_down`) |
| `errors.http5xx` / `errors.deniedAuditWriteFailures` (`GET /api/ops/monitor`) | 直近 `windowSeconds` のエラー件数 | 5xx >= 5 / 監査失敗 >= 1（300秒） | §6.4 (`error_spike`) |
| `webhook.*` (`pendingCount`, `processingCount`, `stalePendingCount`, `failedRecentCount`, `oldestPendingAgeSeconds`) | 有効宛先の滞留・失敗件数と経過秒 | 未完了 >= 10 または 300 秒超または失敗 >= 1 | §6.4 (`webhook_backlog`) |
| `draflow.*` (`pendingCount`, `unknownCount`, `conflictCount`, `staleOpenCount`, `oldestOpenAgeSeconds`) | 承認配送滞留・不明・競合件数 | 未完了 >= 1 または 300 秒超または `conflict` >= 1 | §6.4 (`draflow_backlog`) |
| `outbox.*` (`pendingCount`, `stalePendingCount`, `oldestPendingAgeSeconds`) | 未処理 outbox 件数と経過秒 | 未処理 >= 20 または 300 秒超 | §6.4 (`outbox_backlog`) |
| `workers.*LastSuccessAt` (`outbox` / `webhook` / `notification`) | 各ワーカーの最終正常完了時刻（ISO-8601 または `null`） | 稼働中に `ROCK_OUTBOX_INTERVAL_MS * 4` 以上未更新 | §6.4 (`outbox_backlog`) |
| `latency.p50Ms` / `latency.p95Ms` / `latency.maxMs` | 直近ウィンドウの HTTP 応答遅延（ms） | p95 > 1000ms 継続（L1 参考値） | ログ・DB クエリ調査 |

**そのほか**

| 一覧 | 内容 |
|---|---|
| 正本から作り直すデータ（C-01c） | ダッシュボード集計・セマンティックレポート・通知未読数・検索（正本から毎回算出）。専用再構築手順はフェーズ B で整理 |
| 業務処理を通さない更新（C-02b） | DB 移行（`packages/db/migrations/*.sql`）、合成データ投入（`packages/db/src/setup.ts`、L0 限定）、運用保守 CLI（`proposals:purge` / `investigate` / `reconcile`、`contacts:inspect-anonymized` / `contacts:reanonymize`） |
| 成功の監査を省く、途中の記録（C-06a） | なし（現時点では主要更新を監査記録） |
| 外部送信の宛先と、止める操作（C-08a、C-08d） | AI（`ROCK_EXTERNAL_AI_ENABLED` / WebUI トグル / `emergency-stop`）、MCP（`ROCK_MCP_ENABLED` / `emergency-stop`）、Public API（`ROCK_PUBLIC_API_ENABLED`）、Webhook（`ROCK_WEBHOOK_EGRESS_ENABLED`）、外部同期（`ROCK_EXTERNAL_SYNC_ENABLED`）、メール/Slack 通知（利用者別オプトイン OFF） |
| 企業IdPの通知の間隔と、利用者を結び付ける値 | Okta：`issuer + subject`（SCIM 即時）。Entra ID：`tid + oid`（`entra:<tid>:<oid>`、既存 pairwise `sub` からの自動移行対応。定期再照会 `directory-recheck` はフェーズ B） |
| 取消と削除の記録の書き出し先と間隔（C-10d） | **未実装（フェーズ B 対象）**。推奨値：15分以内 |
| 対応待ちの脆弱性（C-11b） | [security/audit-waivers.json](../security/audit-waivers.json)（現時点 **0 件**。SLA：Critical 7 日 / High 30 日、未来発見日・期限切れは `pnpm audit:deps` で拒否） |
| 障害対応の手順と、運用体制の様式の場所（C-12b） | [docs/operations.md](operations.md) §6.4（障害対応）および §6.5（未記入の運用体制様式） |

**導入組織が決めること**（配る製品）

| 対象 | 製品が用意したもの（場所） | 推奨値と、変える方法 |
|---|---|---|
| 保持期間と削除 | `apps/server/src/modules/retention.ts` | 業務・監査 5 年、ログ・バックアップ 30 日（管理画面・API で設定） |
| 復元の目標時間、バックアップ、取消と削除の記録の書き出し | `scripts/backup.sh`、`scripts/restore.sh`、[docs/operations.md](operations.md) §4 | RPO 24h / RTO 4h、保持 30 日（C-10d 書き出しはフェーズ B） |
| 企業IdP、使える人の割り当て、取消が効くまでの時間 | `apps/server/src/modules/auth.ts`、`scim.ts`、[docs/identity.md](identity.md) | 15 分以内、Entra ID 割り当て必須 |
| 本番の秘密の一覧と、作成、登録、更新、失効の手順 | [docs/operations.md](operations.md) §2（全環境変数一覧） | 導入組織の Secrets Manager 等へ登録 |
| 最初の管理者と役割 | `packages/db/src/setup.ts` / SCIM 設定（`docs/identity.md`） | 既定パスワードなし。導入組織が指定 |
| 扱うデータと使う人（レベルの上限） | 本 Profile §1（上限 L1） | 導入組織が規程に照らして判定 |
| AIなど外部への送信、IPアドレスの記録（初期設定は無効） | `ROCK_EXTERNAL_AI_ENABLED`、`ROCK_MCP_ENABLED`、`rock.egress_channel_policy` | 初期設定 OFF。IP は監査に保存しない |
| SLOと監査の保管場所（L2だけ） | 対象外（L1 まで） | — |
| 運用体制の様式と、監視ツールの設定例 | [docs/operations.md](operations.md) §6.5・§6.6 | 導入組織が非公開で記入・配備 |
| 更新の知らせ方と、取り込む手順 | GitHub Releases / Dependabot / `pnpm audit:deps` | 重大修正は 7/30 日以内目安 |

## 4. 仮決めの一覧

| # | 決めたこと | 理由 | 違った場合に直す範囲 | 依頼者の確認 |
|---|---|---|---|---|
| 1 | 開発中ライセンス例外に `pako` (`MIT AND Zlib`), `graceful-fs` / `sax` (`BlueOak-1.0.0`) を登録 | `exceljs` / `pdfme` の間接 permissive 依存で再配布リスクが低いため | `security/license-policy.json` | 確認待ち |
| 2 | 4章標準構成からの差分（raw `pg` / 独自 OIDC / `node:test` / Loopo 移植）を既存アプリとして維持 | 大規模移行コストを避けるため | ADR 追記 | 確認待ち |
| 3 | C-05c のエラー形式は既存独自 JSON（`error`, `code`, `errorId`）を維持 | 既存クライアント・UI・テストとの互換維持 | `error-response.ts`（RFC 9457 化時） | 確認待ち |

## 5. 依頼者に頼むこと

| # | 必要なもの | なぜ必要か | いつまでに | 状態 |
|---|---|---|---|---|
| 1 | 検証環境の用意（Node.js + PostgreSQL + S3 + 試験 IdP 利用者） | L1 実地検証（C-03c/d, C-06a/b/d, C-07b/d, C-10c/d, C-12a/c） | L1 正式判定前 | 未実施 |
| 2 | 更新責任者の明記（C-11d）とライセンス例外（§4 #1）の承認 | C-11c / C-11d 確定のため | 利用開始前 | 未確認 |
| 3 | 運用体制様式の記入・外部監視ツールの配備（導入環境） | 開始前の確認（C-12b/c） | 実データ投入前 | 未実施 |

## 6. 動作レビュー（V-01）

| 日付 / commit | 動かした操作 | 結果 | 不具合の扱い |
|---|---|---|---|
| — | 未実施（jsdom 実 DOM テスト 21 件のみ実施済み） | 未確認 | 検証環境またはブラウザ E2E 整備時に実施 |

## 7. 判定（フェーズ A 時点の自己評価）

対象の commit：`feat/ccs-v1-phase-a`（`main` `57dd7b9` 起点）　判定者：自己（正式判定は未実施）

| ID | 自己 | 判定1 | 判定2 | 確定 | 証拠（試験、検査、記録）と、対象外の理由 | 判定に迷った点 |
|---|---|---|---|---|---|---|
| C-01a | 合格 | — | — | 未確定 | [docs/data-ownership.md](data-ownership.md)、本 Profile §3 | — |
| C-01b | 合格 | — | — | 未確定 | `pnpm check:arch`（自己検査込み） | — |
| C-01c | 未確認 | — | — | 未確定 | 再構築手順・試験が未整理 | フェーズ B |
| C-02a | 合格 | — | — | 未確定 | 本 Profile §3「入口」表 + `pnpm check:arch` | — |
| C-02b | 合格 | — | — | 未確定 | `pnpm check:arch`（画面/入口/eval/psql 検査） | 各 `modules/*.ts` 内の `db.write` 集約は継続課題 |
| C-02c | 合格 | — | — | 未確定 | `auth-oidc.test.ts`, `auth-saml.test.ts`, `ccs-phase-a.test.ts`（Entra `tid+oid`） | — |
| C-02d | 対象外 | — | — | 未確定 | 代理操作機能なし | — |
| C-02e | 合格 | — | — | 未確定 | `security-headers.ts`（CSP `script-src 'self'`）、`request-auth.ts`（厳密 `Origin`）、`ccs-phase-a.test.ts`、添付マジックバイト/`nosniff`/`attachment` | 実ブラウザ `securitypolicyviolation` 試験は検証環境で実施 |
| C-03a | 合格 | — | — | 未確定 | `access-policy.test.ts`, `accesskit.test.ts`, `denial-audit.test.ts` | 全操作自動スイート（`access-suite.ts`）は今後検討 |
| C-03b | 合格 | — | — | 未確定 | `visibility-guard.test.ts` 他 | — |
| C-03c | 不合格 | — | — | 未確定 | RLS 60/65表は実装済みだが、複合 FK `(tenant_id, id)` 未導入 | フェーズ B |
| C-03d | 不合格 | — | — | 未確定 | SCIM 受信失効はあるが IdP 定期再照会（`directory-recheck`）と通知直前再確認が未実装 | フェーズ B |
| C-04a | 合格 | — | — | 未確定 | `visibility-guard.test.ts` | — |
| C-04b | 合格 | — | — | 未確定 | `access-policy.test.ts`（SQL 先絞り） | — |
| C-04c | 合格 | — | — | 未確定 | SQL 共通述語（fail-closed） | — |
| C-05a | 合格 | — | — | 未確定 | `response-dto-guard.test.ts` | — |
| C-05b | 合格 | — | — | 未確定 | `response-dto-guard.test.ts`, `ai-assistant.test.ts`, `external-notifications.test.ts` | — |
| C-05c | 合格 | — | — | 未確定 | `error-responses.test.ts` | RFC 9457 形式との差分は既存アプリ特例（6章） |
| C-05d | 未確認 | — | — | 未確定 | 本文は `only()` 検証済みだが、URL クエリ未定義項目拒否が未網羅 | — |
| C-06a | 合格 | — | — | 未確定 | `proposal-apply.test.ts` 等（検証環境 DB 未実施） | — |
| C-06b | 合格 | — | — | 未確定 | `pre-disclosure-audit.test.ts` | — |
| C-06c | 合格 | — | — | 未確定 | `denial-audit.test.ts` | — |
| C-06d | 未確認 | — | — | 未確定 | 商談・見積・提案・文書は実装済み。全更新入口の網羅試験は未実施 | — |
| C-06e | 合格 | — | — | 未確定 | `error-responses.test.ts`, `denial-audit.test.ts` | — |
| C-07a | 合格 | — | — | 未確定 | `pnpm check:arch`（`db.write`/`db.read` 内通信検査） | 関数呼び出し越しの完全解析は今後強化 |
| C-07b | 合格 | — | — | 未確定 | `public-api.test.ts`, `proposal-apply.test.ts`, `external-notifications.test.ts` | — |
| C-07c | 合格 | — | — | 未確定 | `draflow-delivery-state.test.ts`, `external-notifications.test.ts` | — |
| C-07d | 未確認 | — | — | 未確定 | 配送 CAS あり。IdP 定期再照会の時刻比較はフェーズ B | — |
| C-08a | 合格 | — | — | 未確定 | `outbound-destination-guard.test.ts` | — |
| C-08b | 未確認 | — | — | 未確定 | 承認ルート台帳・ポリシー 5 系統分離あり。MCP クライアント別許可リストはフェーズ B | — |
| C-08c | 合格 | — | — | 未確定 | `pre-disclosure-audit.test.ts` | — |
| C-08d | 合格 | — | — | 未確定 | `ai-policy.test.ts`, `ai-external-toggle.test.ts`, `egress-policy.test.ts` | — |
| C-08e | 合格 | — | — | 未確定 | `ai-policy.test.ts` | — |
| C-09a | 合格 | — | — | 未確定 | `pnpm check:secrets -- --require-build`（Git 全履歴＋ソース＋ビルド成果物、自己検査込み） | — |
| C-09b | 未確認 | — | — | 未確定 | 導入組織での専用基盤登録待ち | — |
| C-09c | 未確認 | — | — | 未確定 | 全秘密の更新・失効実施記録が未作成 | — |
| C-09d | 合格 | — | — | 未確定 | `ops.test.ts`, `ccs-phase-a.test.ts`（全スキーマ表所有者検査） | — |
| C-10b | 不合格 | — | — | 未確定 | `retention.ts` が添付・同期メール・AI 会話・通知を対象外 | フェーズ B |
| C-10c | 未確認 | — | — | 未確定 | ローカル DB のみ確認（2026-12-23）。検証環境＋S3 添付の復元記録が未完 | — |
| C-10d | 不合格 | — | — | 未確定 | 取消・削除記録の DB 外定期書き出し・復元後再適用手順が未実装 | フェーズ B |
| C-11a | 合格 | — | — | 未確定 | CI `pnpm install --frozen-lockfile` | — |
| C-11b | 合格 | — | — | 未確定 | `pnpm audit:deps`（未来発見日・期限切れ拒否・Critical 7d / High 30d・`vendor/` 検査）＋日次 CI | — |
| C-11c | 合格 | — | — | 未確定 | `pnpm audit:deps`（`security/license-policy.json`・362 本番依存検査） | 例外 4 件は §4 #1 で確認待ち |
| C-11d | 未確認 | — | — | 未確定 | 依存更新責任者の明記確認待ち（§5 #2） | — |
| C-12a | 未確認 | — | — | 未確定 | 検証環境での切り戻し実地記録なし | — |
| C-12b | 未確認 | — | — | 未確定 | 障害手順・未記入様式は整備済み（`docs/operations.md` §6.4/§6.5）。導入組織の記入待ち | — |
| C-12c | 未確認 | — | — | 未確定 | 指標（`workers.*LastSuccessAt` 含む）・監視ツール設定例は整備済み（§6.6）。検証環境・実地到達は未確認 | — |
| C-12d | 合格 | — | — | 未確定 | `pnpm check:mutations`（認可・監査・起動ガード・送信ゲート・AI下書き・最低単価承認・商談履歴除外・会話 `historyVersion` 判定・商談関係者 `contactRolesToken` 判定・匿名化済み編集拒否・再匿名化識別子照合の 28 ケース全件 KILLED） | — |

## 8. 試した記録

| 内容 | 日付 | 結果と所要時間 | 記録の場所 |
|---|---|---|---|
| 試験用IdP（mock-idp）での結合試験（C-02c、C-03d、C-06c） | 2026-12-27 | CI 上で OIDC/SAML/SCIM 試験合格 | `apps/server/test/auth-oidc.test.ts`, `auth-saml.test.ts`, `scim.test.ts` |
| 本物の企業IdPでの確認（C-03d、開始前の確認） | 未実施 | — | — |
| 復元（C-10c、C-10d） | 2026-12-23 | ローカル DB のみ件数一致（検証環境＋添付は未実施） | [docs/operations.md](operations.md) §4.2 |
| 前の版への切り戻し（C-12a） | 未実施 | — | — |
| 秘密の更新と失効（C-09c） | 未実施 | — | — |
| 外からの異常と復旧の検知（C-12c、製品の部分） | 2026-12-27 | 自動テストで異常・復旧・サニタイズを確認（検証環境は未実施） | `apps/server/test/monitoring-alerts.test.ts` |
| 運用担当者への通知の到達（C-12c、導入環境の部分） | 未実施 | — | — |

## 9. 導入の手引きサマリ

Rock は「配る製品（L1 まで）」です。導入組織は以下を順に実施したうえで実データを投入してください：

1. [docs/operations.md](operations.md) §2 の全必須環境変数を Secrets Manager 等へ登録し、`ROCK_ENV=production` / `ROCK_AUTH_MODE=sso` で起動する。
2. [docs/identity.md](identity.md) に従い企業 IdP（Entra ID は割り当て必須、Okta は割り当て有効）および SCIM v2 を設定する。
3. [docs/operations.md](operations.md) §6.5 の運用体制様式を非公開で記入し、§6.6 の例を参考に外部監視ツール（`/api/healthz` + `/api/ops/monitor`）を設定して到達確認を行う。
4. `scripts/backup.sh` の定期実行とオフサイト保管を設定し、復元訓練を実施する（DB＋添付）。
5. 外部 AI / MCP を使う場合は、法務・セキュリティ確認および承認ルート台帳整備のうえで管理者が明示的に有効化する（既定 OFF）。
