# Rock 開発引き継ぎ・実装履歴（2026-12-27 時点・Step 0）

別の開発者・AIエージェントがRockの開発を引き継ぐための入口です。**実装の現況はこの文書と [docs/g2-readiness.md](g2-readiness.md)、仕様の正本は各機能のdocs/ADR** を参照してください。非公開の設計記録側にも入口ノート・時系列の実装履歴・次期計画があります。

## 0. いまのスナップショット

| 項目 | 最新値（2026-12-27） |
|---|---|
| ブランチ / 基点 | `feat/step0-foundation-hardening`（`main` **`5929ccd`** 起点、PR #14〜#21 Phase A〜D squash merge 済み） |
| CI（直近 `main`） | `main` `5929ccd` push CI run **`52118334663`** 成功（PR #21 最終ヘッド `ad63516` run `52117450263` 成功） |
| テスト | **全436件合格**（`packages/db` 12・`apps/web` 37［jsdom実DOMテスト15件含む］・`apps/server` 387、fail 0、skip 0。Step 0 ローカル実測） |
| 静的検証 | `pnpm typecheck`・`pnpm build`・`git diff --check` |
| DB移行 | 2027-01-02 追記：最新は **`packages/db/migrations/056_contact_reports_to.sql`**（次は `057`）、`rock` スキーマ **全94テーブル（RLS有効 89 / 対象外 5）**＋`pgboss`。移行 `056` で `rock.contact.reports_to_contact_id`（同一取引先複合 FK・自己参照 CHECK・索引）を追加し、`contact_anonymized_invariants` CHECK に `reports_to_contact_id IS NULL` を追加（テーブル数変更なし） |
| Open Issue | **0件**（標準試行指摘 Issues #3〜#13 すべて完了・クローズ済み） |
| 位置づけ | 合成データ専用の実験開発。**G2-localは正式G2・2a Exit・実データ利用の承認ではない** |

> **重要**：実顧客データ・本番環境は未整備・未承認です。実データ投入条件（実IdP、法務・セキュリティ確認、バックアップ、PO承認等）は `docs/g2-readiness.md` と ADR-0006/0007 を参照し、この文書の「動く」を本番可否と読み替えないでください。

## 1. 最初に読む順番

1. [README.md](../README.md) — 機能一覧・起動方法・環境変数・テスト
2. この文書 — 現況、安全境界、直近の変更、残課題
3. [docs/g2-readiness.md](g2-readiness.md) — G1/G2の受入条件、G2-localの位置づけ・実測記録・未実施事項
4. 作業対象に応じた正本
   - AIアシスタント／ゲートウェイ／外部送信: [docs/oss-integration.md](oss-integration.md) 第27〜32章、[docs/operations.md](operations.md) 第2章、非公開の設計記録（ADR-0006）
   - 保存済み提案・人間確定（P0-3）: [docs/proposal-stage1.md](proposal-stage1.md)、非公開の設計記録・PO判断記録（ADR-0007）
   - 認証・権限: [docs/access-control.md](access-control.md)、[docs/identity.md](identity.md)
   - データ正本・全テーブル分類: [docs/data-ownership.md](data-ownership.md)
   - 運用・バックアップ・環境変数: [docs/operations.md](operations.md)
   - 評価・試作: [docs/f1-evaluation.md](f1-evaluation.md)、[docs/first-sprint-prototypes.md](first-sprint-prototypes.md)
5. 非公開の設計記録（索引・未解決事項・秘密情報の扱い・時系列履歴）

## 2. 実装済みの機能（現時点で何ができるか）

### 2.1 コアCRM/SFA

- 商談・取引先・担当者・リード・タスク・活動履歴・議事録（Nobita）・見積（CPQ-lite）・値引き承認（Draflow）・予測／分析レビュー／ダッシュボード（取引先・担当者への参照登録時は `FOR KEY SHARE` ロック、見積からの契約作成・契約更新でのアーカイブ済み取引先拒否、指定書込経路の `40P01`/`55P03` → `409 LOCK_CONFLICT`、UUID 大文字小文字の値比較、読み取り専用 CLI `merge:inspect-orphans`、取引先・商談詳細の「人脈マップ」タブ［外部ライブラリ・外部通信なしの SVG/HTML 描画とアクセシブル一覧・役割編集］を含む）
- 二層認可（AccessKit）、テナントRLS、監査の追記専用化、版付き移行、outbox/通知、CSV入出力、重複統合、Webhook、SCIM、APIトークン、バックアップ/復元手順
- 詳細と既知の制約は README と各docsを正本とする。古い非公開の計画書・アーカイブは作成時点の記録であり、現況はこの文書を優先する。

### 2.2 AIゲートウェイ・AIアシスタント

- **読み取り専用AIアシスタント**（サイドバー「AIアシスタント」）：閲覧権限のある商談・タスク・取引先に対し、LLMが5つの読み取り専用ツール（`get_pipeline_overview` / `search_deals` / `get_deal_details` / `list_tasks` / `search_accounts`）をマルチステップで呼び出して回答。`get_deal_details` は商談履歴のうち `contact`・`custom`・`management_note` を件数上限の前にSQLで除外。応答は一括返却、会話履歴はブラウザ内のみ・サーバー保存なし（`historyVersion: 2` 不一致・省略時は最新質問のみ送信しセッションを引き継がない）。
- **プロバイダー／モデル管理**：LiteLLM経由（仮想キー・利用量・予算）と、ChatGPT（OpenAI API）・OpenCode API・OpenCode Go・OpenAI互換APIへの直接接続。APIキーはAES-256-GCM暗号化、末尾4文字のみ表示。モデル・Effort選択、OpenAI推論モデルはResponses APIを使う。
- **外部送信の環境ゲート（ADR-0006）**：未宣言・期限切れ・実データ環境は実データ扱いで外部AI/MCPを拒否。合成データ専用宣言（承認者・用途・有効期限）が有効な環境のみ、管理者がWebUIから外部AI送信を有効/無効にできる（下記 3章）。緊急停止はRockのDBで完結し、常に最優先。
- **MCP／APIトークン**：管理者発行の読み取り専用APIトークン＋`POST /api/mcp`（JSON-RPC 2.0）と `scripts/rock-mcp-stdio.mjs`。ツールは読み取り専用6種（`get_deal` は商談履歴のうち `contact`・`custom`・`management_note` を件数上限の前にSQLで除外し、現在のカスタム項目値と権限保持者への現在の上長メモは従来どおり返却）。`ROCK_MCP_ENABLED` は環境変数ゲートのまま（G2-localはOFF）。
- **旧議事録アシスタント**：ルールベースの更新案抽出は実装済みだがD6で既定停止（`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=true` の隔離環境のみ、通常は410）。
- **未実装／未承認**：AIによる自律的な書き戻し、LLMによる提案生成・要約・下書き、RAG／埋め込み検索、エージェントビルダー、外部カレンダー・メール連携、会話のサーバー保存、ストリーミング、実データでの外部送信の本承認（承認ルート台帳・Purpose別allow-list・DLP・送信前監査fail-closed等）。

### 2.3 保存済み提案・人間確定（P0-3 / ADR-0007）

- 決定的ルールv3による提案生成、プレビュー、却下、再生成、人間修正版、テナント制御（停止・再開）、パージ、原子的適用API、調査・突合・パージCLI、適用UIを実装済み。
- 適用は人間の明示操作と冪等キー必須。版/値CAS、D5重複、期限、権限再検証、監査・履歴・outbox・適用記録を同一Txで扱い、失敗時の部分書込みなし。L2のデッドロック等は固定コードの503、L5の不正データは422で提案をopen維持。
- 既定OFF。G2-localではD45に基づきローカル合成用にONにしている（リポジトリ既定はOFF、本番ではL6ガードで起動不可）。
- 並行回帰：適用vs却下／人間修正版／パージ、担当替え後の再送、生成vsパージ、停止vs適用はテスト済み。
- P0-2優先商談ルール版・F2本文取得・F1評価基盤は試作／評価基盤であり、それぞれ既定OFF。F1評価や実LLMでの有用性検証は未完了・仮説未検証。

## 3. 外部AI送信のWebUIトグル（2026-12-27追加）

- 画面：**設定・管理 > AI・モデル > AIゲートウェイ > 外部送信ポリシー（環境ゲート）** の「外部AI送信を有効にする／無効にする」（確認ダイアログあり）。
- API：`PUT /api/ai-gateway/external-ai`、本文 `{"enabled": true|false}`。**管理者のみ**（非管理者は403＋拒否監査）。入力は真偽値のみで余分なキーは422。
- 永続化：migration 022の `rock.ai_environment_control.external_ai_enabled boolean`（NULL可）。
  - `NULL`：従来の `ROCK_EXTERNAL_AI_ENABLED` が既定値（後方互換）。
  - `true/false`：管理者のWebUI設定が環境変数より優先。再起動後も保持。
- 安全ガード：
  - 有効化できるのは有効な合成データ専用宣言がある環境のみ。実データ・未宣言・期限切れ環境では409で拒否し、拒否監査を記録。DBにtrueが残っていてもゲートは `real_data_policy_not_ready` で拒否し続ける。
  - 緊急停止（`ai_policy.emergency_stop`）は常にWebUI設定より優先。
  - 実データ環境でも無効化は可能。MCPの `ROCK_MCP_ENABLED` は対象外（環境変数のまま）。
- 監査：成功時 `ai_policy.external_ai_enabled` / `ai_policy.external_ai_disabled`、拒否時 `ai_policy.external_ai_update`（denied）。
- ローカルG2での有効化後の注意：AIアシスタントのステータスが `not_configured` の場合は、AIゲートウェイ画面でプロバイダー接続・モデル・Effortを選んでアシスタントを有効化する。OpenCode Go等の実プロバイダーへ送信する前に、合成データ専用DBであることを確認する。

## 4. 直近の実装履歴（詳細は非公開の実装履歴を参照）

| 日付 | コミット | 内容 | テスト件数 | CI run |
|---|---|---|---|---:|
| 2026-12-25 | `7306ad0` | WP1〜WP7（P0-3保存済み提案・原子的適用・CLI・UI） | 279 | `51693771656` |
| 2026-12-25 | `dee80be` | 突合CLIのマイクロ秒精度修正 | 280 | `51697064578` |
| 2026-12-25 | `0a68b6c` | Opus 1回目レビュー指摘（H/M/L）修正 | 295 | `51705773369` |
| 2026-12-25 | `bfd5209` | Opus 2回目レビュー（N1〜N8・L2）修正 | 302 | `51712868702` |
| 2026-12-25 | `694d934` | Opus 3回目レビュー（Q1〜Q7）修正＋jsdom実DOMテスト拡充 | 308 | `51715823473` |
| 2026-12-25 | `7bd1bff` | Q1〜Q7・G2-local画面スモーク・CI記録 | 308 | 成功 |
| 2026-12-25 | `3019281` | 残実装：L4旧stage撤去、L5不正データ422/非終端化、適用vs却下/修正版/パージ・担当替え回帰 | 311 | `51718345940` |
| 2026-12-25 | `252d662` | 残実装・CI記録 | 311 | `51718582763` |
| 2026-12-27 | `ad0560d` | 管理者限定 外部AI送信WebUIトグル（DB永続化・監査・安全ガード） | 313 | `52030189027` |
| 2026-12-27 | `d6d76e3` | トグル実装・CI記録 | 313 | `52030422097` |

（テスト件数は各コミット時点。最新は server 269 + web 32 + DB 12 = 313件。）

### 4.1 最新の変更で特に注意すること

- **最新修正（2026-12-27・未コミット・最終再レビュー待ち）**：`7bd1bff..7dd6c92` に対する Codex（`gpt-6.3-astra` / `medium`）独立レビュー・再レビュー1〜3回目の指摘 `H1`・`H2`・`M1〜M6`・`L1〜L3`・`M3-R`・`M4-R`・`L3-R`・`N1`・`N2`・`N3`・`N4` を修正。
  - **L4（L1）**：`ProposalPanel.tsx` の `ProposalAvailability` 型から旧 `stage:'preview-only'` を削除し、`proposals.test.ts` で不在を検証。
  - **L5（H1・M1）**：`applyProposal` の静的検証で `deal.update` の `base_values` キー集合完全一致と `next_step_due_date` の厳密 `isRealDay` 検証、`task.create` の `base_values` 空オブジェクト強制を過去日期限判定より前に実施。
  - **外部AI送信WebUIトグル（H2・M2・M3・M3-R・M6・L2・N1）**：`setExternalAiEnabled` / `setEmergencyStop` のトランザクション先頭で `INSERT ... ON CONFLICT DO NOTHING`＋`FOR UPDATE` により行を確保・ロック。ロック取得後に宣言有効性を最新時刻で再確認（`N1`）し、`runtime_stopped` 中の有効化PUTを409 `EMERGENCY_STOPPED`＋拒否監査、初回並行更新の `previousOverride` を厳密化。`readAiPolicyStatus` に `policyStoreAvailable` と `externalAiSource: 'unavailable'` を追加し、WebUIではDB障害応答（HTTP 200）で切替・停止解除を抑止し、**再取得時のHTTP/通信エラー時**は「状態未確認（再取得失敗）」として旧宣言情報・旧成功通知・操作ボタンを非表示化（`M3-R`）。確認ダイアログに全テナント共通の影響を明示。`PUT /api/ai-gateway/external-ai` は公開エラーコード（`NOT_ADMIN` / `INVALID_VALUE` / `EXTERNAL_AI_NOT_ALLOWED` / `EMERGENCY_STOPPED`）を返却。
  - **テスト追加（M4-R・M5・M3-R・N1・N2・N3・L3-R）**：実ハンドラ（`applyProposal` / `rejectProposal` / `reviseProposal` / `purgeProposals`）と `pg_blocking_pids` 待機確認（`try/finally` で解放・回収を保証）による適用vs却下/修正版/期限切れパージ両勝敗順・未期限切れパージ並行の副作用/対象ID別監査（`revised` は子IDおよび `derivedFromId`）検証、担当替え後スナップショット比較と `task.create` 担当替え検証、DB障害単体テスト、空テーブル未コミットINSERTに対する `pg_blocking_pids` 待機2件確認付き初回並行更新・ロック待ち中宣言失効409・未宣言/期限切れ/緊急停止中・SSO/Origin/CSRF検証、テスト独立化（`N2`）、`aiPolicyPanelDom.test.ts`（jsdom実DOM5件：再取得HTTP500時の旧宣言/通知/ボタン非表示と復旧を含む）。
- **レビュー**：Codex（`gpt-6.3-astra` / `medium`）初回レビュー・再レビュー1〜3回目の記録を非公開のレビュー記録へ保存。本修正の再確認はpush/PR前。

## 5. 開発・検証コマンド

```bash
cd <repo-root>
pnpm typecheck
pnpm test          # DB + Web + server、フル（数分）。serverはDB共有のため --test-concurrency=1 で実行される
pnpm build
git diff --check
# 個別例
pnpm --filter @rock/server exec node --test --test-concurrency=1 --test-reporter=spec test/ai-external-toggle.test.ts
pnpm --filter @rock/server exec node --test --test-concurrency=1 --test-reporter=spec test/proposal-apply.test.ts
```

- テストにはローカルPostgreSQL（コンテナ `rock-mvp-pg`、`127.0.0.1:55440`）と、OIDC/SAML/SCIM系は mock-idp（`127.0.0.1:7070`）を使う。テスト用DBは `rock_mvp_test_*` 命名で、本番・実データには触れない。
- E2Eの一部はローカルChromeをCDPで操作するスモークとして `.local/` に置く（未追跡・コミット禁止）。CIには含まれない。

### 5.1 ローカルG2-localの再起動・移行

```bash
# .local/g2-start.sh は .local/g2-local.env を読み込み node apps/server/src/main.ts を起動する（gitignore対象）
# 秘密情報を含む .local/g2-local.env / .local/g2-ui-fixture.json / .local/g2-*.mjs 等は表示・共有・コミットしない
(set -a; source .local/g2-local.env; set +a; ROCK_DB=rock_mvp_test_g2_20261225 pnpm db:migrate)
pnpm build
# 既存のローカルサーバーを停止してから
.local/g2-start.sh
curl -sS -m 5 http://127.0.0.1:8790/api/healthz
```

- G2-localのSSOログインはmock-idp経由。既定の自動サインインは `alice@rock-g2-20261225.example`（青木 陽）。管理者Aは `zoe@rock-g2-20261225.example`（森川 玲・isAdmin=true）。mock-idpの自動サインイン設定はローカル合成環境の操作であり、認証コードの変更ではない。
- G2-localの起動フラグ（提案・適用ON、外部AI/MCP OFF等）は `.local/g2-local.env` のみ。リポジトリ既定はOFFのまま。詳細は `docs/g2-readiness.md` 7章。

## 6. 秘密情報・安全境界（必ず守る）

- 読み取り・出力・コミット禁止：`.local/g2-local.env`、`.local/g2-ui-fixture.json`、`.local/g2-ui-browser-*.mjs`、`.local/g2-cdp-session.mjs`、`.local/claude-consult-profile`、Keychainの値。`.local/` はgitignore済み。
- 文書・監査に秘密情報（APIキー、セッションCookie、パスワード、OIDCクライアントシークレット等）を書かない。テストやデモ用の固定モック値と実シークレットを混同しない。
- 外部送信はデフォルト拒否。`resolveDataPolicy` / `evaluateExternalAiGate` / `mcpGateForPolicy` のfail-closed（未宣言・期限切れ・実データ拒否、緊急停止優先、監査失敗時停止）を緩めない。実データで外部AIを有効にする変更はADR-0006の受入条件とPO・法務確認なしに行わない。
- G2-localでの動作確認を「正式G2開始」「指名完了」「訓練完了」「A7完了」「実データ検証済み」と記録しない（D44/D45）。正式G2の前提は未実施のまま。
- 公開リポジトリのIssue・PR・コミットに、非公開の設計・引き継ぎ記録にある内部詳細（該当箇所・再現方法・設定名）を転記しない。

## 7. 残課題・次のアクション

### 7.1 コード・レビュー上

- **標準試行指摘 Issues #3〜#13**：PR #15〜#20 で**全件実装・レビュー通過・`main` マージ完了（Open Issue 0件）**。
- **Phase A〜D（PR #21）**：`main` `5929ccd` でマージ完了（`pg-boss`・既定 `host` 承認・見積PDF/消費税・外部通知・保存ビュー・関係者ロール/階層・S3添付・Excel・マルチパイプライン・Public API v1・`cel-js` 自動化［Issue #26 で `@marcbachmann/cel-js` へ置換］・Google/M365同期・商談チーム/共有ルール・セマンティック分析・AIガバナンス基盤・OTel/Pino/i18n）。
- **Composable Core Standard v1.0 フェーズ A（ブランチ `feat/ccs-v1-phase-a`）**：[docs/profile.md](profile.md) 作成、CSP ヘッダー（`script-src 'self'`）・厳密 `Origin` 必須化（`X-Rock-CSRF` フォールバック廃止）・Entra ID `tid+oid` 安定識別子・全スキーマ DB ロール検証・ワーカー最終成功時刻、`pnpm audit:deps`（未来日拒否＋ライセンス自動検査）・`pnpm check:arch`・`pnpm check:secrets`（全履歴）・`pnpm check:mutations` を追加。
- **Step 0（本ブランチ `feat/step0-foundation-hardening`）**：Claude Opus 5.6 独立レビュー（`APPROVE_WITH_CHANGES`）を踏まえ、SQL 可視性共通述語一本化＋`visible_users` 禁止ガード＋OpenFGA 撤去、自動化スコープ/可視性再判定/無効作成者停止/`deal_event`+監査、`/api/ai-assistant` の D3 ガバナンス統合（`endpoint_origin` 照合・`management_note` 無条件除外・失注理由/活動本文の既定除外+オプトイン+DLP・`real` モード Presidio fail-closed）、外部送信ポリシー 5 系統分離（`rock.egress_channel_policy`）、正本ドキュメント同期＋整合性自動テストを実施。
- **次期工程（Step 1a → 2a → 1b → 2b → 2c → 3a → 3b［SURF 疎結合連携・合意後］→ 4a → 4b）**：非公開の次期開発計画を参照。

### 7.2 組織・運用（コードだけでは完了しない）

- 正式G2開始前の未実施事項：D8・D19・D27・D36の自然人指名、D28・D33事故台帳管理者、D15模擬誤適用訓練、D20 A7法務・セキュリティ確認、D40専用DB初期化・宣言期限見直し、D1 PO証拠確認・開始承認。
- 2b前の整備：D43拒否監査集約の方式・間隔のPO決定と実装、日次パージの監視・アラートと事故時の保留、実IdP通し確認、バックアップ最長残存日数の確定、D38宣言ゲート変更手続、L6本番起動禁止解除の独立承認、実データ外部AIの承認ルート台帳・Purpose別allow-list・DLP・送信前監査fail-closedの実装・評価。
- 運用上の既知の制約：プロバイダー直結の利用量・コストはLiteLLM集計外。実OpenAI Responses APIは実機確認済みだが、実OpenCode/OpenCode Goはモック・契約ベース検証が中心（詳細は docs/oss-integration.md 第29章）。F1評価・P0-2仮説・有用性は未検証。

## 8. 引き継ぎ時の更新ルール

1. 実装・修正をしたら、関連する `docs/*.md` と `README.md` の件数・履歴を更新する。
2. 実装コミットをpushし、GitHub Actionsの成功を確認する。docsのみのコミットもCIを確認する。
3. 非公開の設計記録・スナップショット・実装履歴・必要ならADR/PO記録を更新する（コミットID・CI run・テスト件数・未実施事項を最新化）。
4. 古い非公開ノートは削除せず保管し、現況を索引から辿れるようにする。ADR・PO判断・クローズしたセキュリティ判断を書き換えて履歴を消さない。
5. 秘密情報が混入していないか `git diff` と文書を確認してからコミットする。
