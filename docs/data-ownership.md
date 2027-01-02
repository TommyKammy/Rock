# データ正本・所有権カタログ

Rock が扱う業務データ・ID連携データ・派生データおよび全 DB テーブルの「正本（System of Record）」「受け取り元」「再生成可否」を一覧にした公開文書です。

- **検証ベースライン**：DB 移行 `056_contact_reports_to.sql`（2027-01-02 時点）
- **スキーマ規模**：`rock` スキーマ全 **94 テーブル**（テナント RLS 有効 **89** / 対象外 **5**）。これとは別に非同期ジョブキュー用に `pg-boss`（MIT）管理スキーマ `pgboss`（キュー 5 系統：`rock.outbox.dispatch` / `rock.webhook.deliver` / `rock.notification.send` / `rock.renewal.check` / `rock.sync.poll`）を所有者移行で作成し、実行時ロール `rock_app` には最小権限 DML/EXECUTE のみを付与します（業務正本は引き続き `rock` スキーマ）。
- **前提**：Rock は合成データ限定の実験開発アプリです。この文書はデータ所有権と設計境界の整理であり、実顧客データの投入承認や本番適合を意味しません。

---

## 1. 業務データ種別ごとの正本一覧

画面・API・CSV 取込・内部処理で作成／更新される主な業務データの一覧です。業務データの正本はすべて Rock の PostgreSQL（`rock` スキーマ）に置かれます。

| 業務データ | 正本テーブル | 正本を持つアプリ / 責務 | 更新・認可の確定点 | 主な派生・公開契約 |
|---|---|---|---|---|
| 取引先（Account） | `rock.account` | Rock（PostgreSQL） | Use Case 内二層認可（AccessKit＋可視性）＋業務トランザクション commit | HTTP API、CSV 入出力、横断検索、MCP `list_accounts`、AI ツール |
| 担当者（Contact） | `rock.contact` | Rock（PostgreSQL） | 同上（所有者・上長スコープ） | HTTP API、CSV 入出力、横断検索、重複統合、保持/匿名化 |
| リード（Lead） | `rock.lead` | Rock（PostgreSQL） | 同上（1Tx 変換で取引先・担当者・商談を作成） | HTTP API、CSV 入出力、横断検索、重複統合 |
| 商談（Deal） | `rock.deal` | Rock（PostgreSQL） | 同上（版 CAS・二層認可・`deal_event` / `outbox_event` / `audit_event` 同一Tx） | HTTP API、CSV 入出力、横断検索、予測、レポート、MCP、AI ツール |
| 活動・変更履歴（Deal Event） | `rock.deal_event` | Rock（PostgreSQL） | 商談操作・活動投稿・タスク完了・文書作成・見積確定と同一Tx | 商談詳細履歴、TimelineKit 活動フィード、週次レビュー、レポート |
| 商品（Product） | `rock.product` | Rock（PostgreSQL） | 管理者権限（AccessKit `Product`）＋業務Tx commit | HTTP API、見積明細作成時のスナップショット元 |
| 営業目標（Quota） | `rock.quota` | Rock（PostgreSQL） | 上長・管理者権限（可視チーム内・金額閲覧権限）＋業務Tx commit | 月別目標・着地見込み（`GET /api/quotas`） |
| ToDo／タスク（Task） | `rock.task` | Rock（PostgreSQL） | 可視性・担当者割当検証＋業務Tx commit（完了時は `deal_event` 追加） | HTTP API、AI ツール `list_tasks`、期限通知（outbox） |
| 見積・明細（Quote） | `rock.quote`, `rock.quote_line` | Rock（PostgreSQL） | サーバー側再計算・定価スナップショット・版 CAS＋業務Tx commit | HTTP API、CSV 出力 |
| 契約・契約明細（Contract） | `rock.contract`, `rock.contract_line` | Rock（PostgreSQL） | 確定済み見積の版・ハッシュ・明細写し固定・版 CAS＋業務Tx commit | HTTP API、契約・資産画面、更新アラート通知 |
| 導入資産（Installed Asset） | `rock.installed_asset` | Rock（PostgreSQL） | 所有者/契約可視性＋版 CAS＋業務Tx commit | HTTP API、契約・資産画面 |
| ケース・クレーム（Case） | `rock."case"`, `rock.case_event` | Rock（PostgreSQL） | 所有者/契約可視性＋版 CAS＋業務Tx commit（Rock 単体完結、SURF 連携は任意 Step 3b） | HTTP API、ケース・クレーム画面、`case_assigned` 通知 |
| 値引き承認（Quote Approval） | `rock.quote_approval` | Rock（PostgreSQL） | 承認申請・判断・内容ハッシュ・版・ポリシー版検証＋業務Tx commit（詳細は第2章） | HTTP API、Draflow への進行通知 |
| メモ・議事録文書（Note Document） | `rock.note_document` | Rock（PostgreSQL）。本文 JSON 形式は Nobita 仕様 | 文書 ID・版・権限は Rock が管理し、商談/取引先可視性＋版 CAS で更新 | HTTP API、Nobita エディタ表示、F2 本文取得（試作） |
| 予測スナップショット | `rock.forecast_snapshot`, `rock.forecast_snapshot_row` | Rock（PostgreSQL） | 撮影者の可視範囲を時点値として保存（再生成不可） | 予測比較・ブリッジ（閲覧時に現在の可視性・金額権限を再適用） |
| 保存済み変更提案・適用記録 | `rock.ai_change_proposal`, `rock.ai_proposal_apply`, `rock.ai_proposal_incident_ref` | Rock（PostgreSQL） | 決定的ルールv3生成／人間修正版／原子的適用（冪等キー・CAS・監査同一Tx）。事故台帳は追記専用 | HTTP API、提案カード UI、調査・突合・パージ CLI |
| カスタムオブジェクト（Custom Object） | `rock.custom_object_def`, `rock.custom_object_field`, `rock.custom_object_record` | Rock（PostgreSQL） | 定義/項目は管理者権限、レコードは `visibility_mode`（`owner_hierarchy` / `tenant_wide`）＋Lookup商談可視性＋版 CAS＋業務Tx commit | HTTP API、カスタムオブジェクト画面、設定管理画面、CEL数式評価 |
| 監査ログ（Audit Event） | `rock.audit_event` | Rock（PostgreSQL） | 追記専用（`rock_app` の UPDATE/DELETE/TRUNCATE 権限剥奪＋トリガーで全ロール拒否） | 管理者向け監査ログ API・調査/突合 CLI |

---

## 2. 値引き承認における Rock と Draflow の役割分担

| 観点 | Rock（`rock.quote_approval` / `rock.quote`） | Draflow（プロセス内 `NodeHost` / 既定台帳 `.local/draflow/ledger.sqlite`） |
|---|---|---|
| 正本か | **はい（常に正本）** | いいえ（待ち合わせ・再開の進行役） |
| 保持するもの | 承認申請・承認/却下判断・判断者・判断時刻・対象版（`content_revision`）・内容ハッシュ（`content_hash`）・ポリシー版（`policy_version`） | 承認ワークフロー実行状態、ノード遷移履歴、承認待機バインディング |
| 見積確定の権限 | Rock が内容ハッシュ・版・ポリシー版・合計金額を再検証して確定 | なし |
| 食い違ったとき | **Rock の `quote_approval` と見積再計算結果を正とする** | Rock 側の確定済み状態から再配送・照合する（新規申請の既定は `ROCK_APPROVAL_ENGINE=host`、`draflow` はオプトイン。既存の `draflow` 申請は保存済みの `engine` に従う） |

- `engine = 'draflow'` の承認申請では、承認判断および取下げ・取消を Rock の DB に確定する同一トランザクションで `rock.quote_approval_delivery`（`status='pending'`、`attempt_seq` / `attempts`、`event_id`）を記録し、commit 後に Draflow へ配送します（決定的な `eventId` による二重実行防止あり）。既定の `engine = 'host'` ではこの配送行は作成しません。
- タイムアウトや接続断など結果が曖昧な失敗は `status='unknown'` として保持し、再試行時には Draflow 台帳の照合を先に行ってから配送または `delivered` へ収束させます。完了時は `attempt_seq` による CAS 更新で遅延・古い試行の上書きや `unknown` の `pending` 降格を防ぎます（一覧 `GET /api/approvals/deliveries`・再試行 `POST /api/approvals/deliveries/:id/retry`）。

---

## 3. IdP / SCIM から受け取るデータと Rock で変更可能な項目

Rock は **Better Auth を使用していません**。認証セッションは Rock の PostgreSQL（`rock.user_session`、トークンの SHA-256 ハッシュのみ保存）で管理し、`ROCK_AUTH_MODE=sso` では OIDC / SAML ログインと SCIM 2.0 Users / Groups を受け付けます。

| テーブル / 区分 | 受け取り元（SSO / SCIM モード） | Rock 側で変更・管理する項目 | 備考 |
|---|---|---|---|
| `rock.user_identity` | IdP（OIDC / SAML の `provider`, `issuer`, `subject`） | 初回リンク時の `user_id` / `tenant_id` 紐付け、`last_login_at` | `(provider, issuer, subject)` が一意（`(user_id, provider, issuer)` も一意） |
| `rock.app_user` | IdP / SCIM（`external_id`, `user_name`, `name`, `email`, `title`, `active`） | 管理者画面/API から `name`, `title`, `active`, `role_id` を編集可能（`sort` は初期登録/DB 管理）。手動ロール変更時は `scim_role_override=true`（`scim_role_synced=false`）に更新 | `name`, `title`, `active` は SCIM と Rock の共有属性で、SCIM 更新（PUT/PATCH）は `name`, `email`, `title`, `active`, `external_id`, `user_name` を上書きし得る（管理者の無効化は SCIM が拒否）。`scim_role_synced` は現在ロールが SCIM 同期由来か、`scim_role_override` は手動変更で SCIM 同期から保護中かを示す。`dev` 認証・非 SCIM 環境では Rock が正本 |
| `rock.scim_group` | IdP / SCIM（`external_id`, `display_name`） | `role_id`（非管理者の `sales_role` への紐付け） | 同名一致によるオプトイン同期 |
| `rock.scim_group_member` | IdP / SCIM（グループ所属メンバー） | Rock 画面からの直接編集はなし | 同期有効時は所属変化で `app_user.role_id` を再計算 |
| `rock.sales_role` | Rock（正本・階層定義） | 名前・親子階層（`parent_id`）・`is_admin`・`sort` | 可視範囲 `visible_users` とロール判定の根拠 |
| `rock.scim_settings` | Rock（テナント設定） | `role_sync_enabled`（既定 OFF） | 管理者が明示的に有効化 |
| `rock.user_session` | Rock（ログイン成功時に発行） | `revoked_at`（ログアウト・ロール変更・無効化時） | 生トークンは保存せず SHA-256 ハッシュのみ |

---

## 4. 作り直せる派生データ vs. 過去の値を持つため作り直せないデータ

| 区分 | 対象 | 再生成 | 保持・変更 / 理由 |
|---|---|---|---|
| **作り直せるもの**（派生・都度計算・キャッシュ） | ダッシュボード集計、ライブ予測（`GET /api/forecast`）、定型レポート・週次レビュー（`GET /api/reports`, `/review`, `/priority-review`）、横断検索（`GET /api/search`）、活動フィード表示（TimelineKit 表示 DTO） | 可 | 専用テーブルは持たず、正本テーブルから閲覧時点の可視性・項目権限を適用して都度計算・合成する |
| **作り直せるもの**（テーブル内キャッシュ列） | `rock.ai_provider_connection.models_cache` | 可 | プロバイダーのモデル一覧 API から再取得可能 |
| **作り直せないもの**（時点値・スナップショット） | `rock.forecast_snapshot` / `rock.forecast_snapshot_row` | 不可 | 撮影時点の商談金額・確度・担当者を保持するため、後から再計算しても同値にならない |
| **作り直せないもの**（スナップショット価格・ハッシュ） | `rock.quote_line`（定価スナップショット・計算結果）、`rock.quote_approval`（申請時の `content_hash` / `content_revision` / `policy_version`） | 不可 | 当時の価格表や承認ポリシーに依存するため再生成不可 |
| **作り直せないもの**（提案生成時 payload） | `rock.ai_change_proposal` の `base_values` / `proposed_values` / `evidence` | 不可 | **保持期限後にパージ（NULL 化）可能**（`payload_purged_at` を記録） |
| **作り直せないもの**（終端墓標・適用記録） | `rock.ai_change_proposal` の終端状態・墓標列、`rock.ai_proposal_apply` | 不可 | payload 消去後も保持。適用記録は冪等キー・結果の根拠 |
| **作り直せないもの**（追記専用証跡・台帳） | `rock.audit_event`、`rock.ai_proposal_incident_ref` | 不可 | **追記専用**（変更・削除不可） |

---

## 5. 全 DB テーブル分類（全 94 テーブル）

分類は Issue #13 の 4 区分（**正本** / **ほかから受け取った写し** / **作り直せるもの** / **それ以外**）に従います。

**作り直せるもの**に該当する独立テーブルは現時点で **0 表**です（都度計算および `models_cache` 列は第4章を参照）。

### 5.1 正本（25 テーブル）

| テーブル | RLS | 用途 |
|---|---|---|
| `rock.account` | 有効 | 取引先 |
| `rock.contact` | 有効 | 担当者（連絡先） |
| `rock.lead` | 有効 | リード（見込み客） |
| `rock.deal` | 有効 | 商談 |
| `rock.deal_event` | 有効 | 商談の活動・変更履歴 |
| `rock.task` | 有効 | ToDo／活動タスク |
| `rock.product` | 有効 | 商品カタログ |
| `rock.quote` | 有効 | 見積ヘッダー |
| `rock.quote_line` | 有効 | 見積明細（定価スナップショット含む） |
| `rock.contract` | 有効 | 契約ヘッダー（確定済み見積スナップショット参照・Step 2c） |
| `rock.contract_line` | 有効 | 契約明細スナップショット（Step 2c） |
| `rock.installed_asset` | 有効 | 導入資産（契約・製品・取引先紐付け・Step 2c） |
| `rock."case"` | 有効 | 問い合わせ・製品クレーム・CAPA/RMA 情報（Step 3a） |
| `rock.case_event` | 有効 | ケース対応履歴・状態変更・メモ（Step 3a） |
| `rock.custom_object_record` | 有効 | カスタムオブジェクトのレコード（可視性・数式計算・Step 4b） |
| `rock.quote_approval` | 有効 | 値引き承認（承認の正本） |
| `rock.note_document` | 有効 | 議事録・メモ文書（Nobita JSON） |
| `rock.quota` | 有効 | 営業目標（月別・担当者別） |
| `rock.forecast_snapshot` | 有効 | 予測スナップショット（ヘッダー・再生成不可） |
| `rock.forecast_snapshot_row` | 有効 | 予測スナップショット（商談行・再生成不可） |
| `rock.audit_event` | 有効 | 監査ログ（追記専用） |
| `rock.ai_change_proposal` | 有効 | 保存済み変更提案・墓標（ADR-0007） |
| `rock.ai_proposal_apply` | 有効 | 提案の原子的適用記録・冪等結果 |
| `rock.ai_proposal_incident_ref` | 有効 | 提案機能の事故停止参照台帳（追記専用） |
| `rock.ai_worker_incident_ref` | 有効 | AI 担当者事故停止の承認参照台帳（追記専用・提案機能とは別台帳、ADR-0008 Q8） |

### 5.2 ほかから受け取った写し（4 テーブル）

| テーブル | RLS | 受け取り元 / 備考 |
|---|---|---|
| `rock.app_user` | **対象外**（ログイン解決ディレクトリ） | SSO/SCIM 時は IdP 由来属性（`external_id`, `user_name`, `name`, `email`, `title`, `active`）の写しと、Rock 管理画面から編集可能な項目（`name`, `title`, `active`, `role_id`）が混在。SCIM 再同期で共有属性が上書きされ得る（管理者の無効化は拒否）。`scim_role_synced` / `scim_role_override` でロール同期状態を管理。非 SCIM/`dev` 時は Rock が正本 |
| `rock.user_identity` | 有効 | IdP（OIDC/SAML）の `(provider, issuer, subject)` 識別子と Rock 利用者の紐付け |
| `rock.scim_group` | 有効 | IdP/SCIM グループの写し＋Rock `role_id` 紐付け |
| `rock.scim_group_member` | 有効 | IdP/SCIM グループ所属関係の写し |

### 5.3 作り直せるもの（0 テーブル）

独立したマテリアライズドビュー・集計キャッシュ表・専用検索索引表は存在しません（第4章参照）。

### 5.4 それ以外（送信予定・設定・セッション・制御・移行履歴など：60 テーブル）

| テーブル | RLS | 区分・用途 |
|---|---|---|
| `rock.tenant` | **対象外**（ディレクトリ） | テナント定義 |
| `rock.sales_role` | **対象外**（ログイン解決ディレクトリ） | 営業ロール階層・管理者フラグ定義 |
| `rock.user_session` | 有効 | 認証セッション（トークンハッシュのみ） |
| `rock.auth_transaction` | 有効 | OIDC/SAML ログイン中の一時状態（PKCE/state/nonce） |
| `rock.saml_replay` | 有効 | SAML アサーション ID のリプレイ防止記録 |
| `rock.api_token` | 有効 | MCP / Public API v1 Bearer トークン（`mcp:read` / `api:read` / `api:write`、ハッシュのみ） |
| `rock.outbox_event` | 有効 | トランザクション送信予定キュー（通知・Webhook） |
| `rock.notification` | 有効 | アプリ内通知（宛先利用者向け） |
| `rock.notification_preference` | 有効 | 利用者別の外部通知設定（メール / Slack / 通知種別、既定 OFF） |
| `rock.notification_delivery` | 有効 | 外部通知のチャネル別配送予定・結果・エラーコード |
| `rock.webhook_endpoint` | 有効 | テナント別 Webhook 送信先設定 |
| `rock.webhook_delivery` | 有効 | Webhook 配送予定・試行結果・再試行履歴 |
| `rock.quote_approval_delivery` | 有効 | Draflow 承認結果・取消の配送状態・照合・再試行履歴（Issue #7） |
| `rock.custom_field_def` | 有効 | カスタム項目定義 |
| `rock.sales_process` | 有効 | ステージ確率・停滞日数設定 |
| `rock.retention_policy` | 有効 | データ保持・匿名化ポリシー設定 |
| `rock.scim_settings` | 有効 | SCIM グループ→ロール同期設定（既定 OFF） |
| `rock.dashboard_layout` | 有効 | 利用者別ダッシュボードレイアウト設定 |
| `rock.saved_view` | 有効 | 保存ビュー（個人／チーム共有、ホワイトリスト条件・並び順・表示列） |
| `rock.deal_contact_role` | 有効 | 商談の複数関係者・役割（Buying Committee）。競合制御は `rock.deal.contact_roles_token` で商談単位に管理。担当者側の上司参照 `rock.contact.reports_to_contact_id` は専用 API のみで扱い、通常 API / Public API / MCP / AI / CSV・Excel / 検索 / 履歴 / Webhook には非開示 |
| `rock.attachment` | 有効 | 添付ファイルメタデータ（本体は S3 互換ストレージ、最大 20MB・MIME 許可リスト制） |
| `rock.pipeline` | 有効 | テナント別マルチパイプライン定義 |
| `rock.pipeline_stage` | 有効 | パイプライン別ステージ設定・確率・停滞日数・Exit Criteria・チェックリスト項目 |
| `rock.deal_checklist_item` | 有効 | 商談ごとのステージ別チェックリスト完了状態（Step 2a） |
| `rock.price_book` | 有効 | テナント別価格表マスタ（既定価格表は有効行で1件一意、Step 2b） |
| `rock.price_book_entry` | 有効 | 価格表×製品ごとの適用単価オーバーライド（複合外部キーでテナント境界強制、Step 2b） |
| `rock.renewal_alert_log` | 有効 | 契約更新アラートの重複送信防止ログ（Step 2c） |
| `rock.api_idempotency_key` | 有効 | Public API v1 書込時の Idempotency-Key 結果キャッシュ（24時間再送有効期限、期限切れ行は再利用時に遅延削除） |
| `rock.automation_rule` | 有効 | ノーコード業務自動化ルール定義（`scope`: `'tenant'` / `'team'`、`@marcbachmann/cel-js` 条件式・許可済みアクション） |
| `rock.egress_channel_policy` | 有効 | テナント別外部送信チャネルポリシー（`public_api` / `webhook` / `external_sync` / `surf` の承認・許可ホスト・項目・責任者・有効期限） |
| `rock.automation_run` | 有効 | 自動化ルール実行履歴・重複防止・再帰深さガード |
| `rock.external_sync_connection` | 有効 | ユーザー別メール・カレンダー同期接続（AES-256-GCM 暗号化トークン・更新トークン・アカウント識別子・世代番号・既定 OFF・既知連絡先限定） |
| `rock.external_sync_oauth_state` | 有効 | OAuth 2.0 PKCE 認可 state と暗号化 code_verifier（単回消費・期限切れ削除、`rock_app` は UPDATE 権限剥奪、Step 1b） |
| `rock.synced_activity` | 有効 | 外部メール・予定の差分同期データ（選択記録前は本人のみ参照可・未記録行のみ保持ポリシー対象） |
| `rock.deal_team_member` | 有効 | 商談チームによる動的共有（`read` / `write`、PG RLS と二重防御） |
| `rock.sharing_rule` | 有効 | 部門横断の共有ルール（上長・管理者管理、PG RLS と二重防御） |
| `rock.custom_report` | 有効 | 保存済みカスタムレポート（Cube 互換ホワイトリスト集計・個人/チーム共有） |
| `rock.ai_approved_route` | 有効 | ADR-0006 承認済み外部 AI ルート台帳（ZDR 確認・有効期限） |
| `rock.ai_purpose_policy` | 有効 | 用途別 AI 送信許可項目・自由記述・トークン上限ポリシー |
| `rock.ai_usage_ledger` | 有効 | AI 利用量・コスト台帳（追記専用、`rock_app` の更新/削除不可） |
| `rock.ai_conversation` | 有効 | 利用者別の保存済み AI 会話ヘッダー |
| `rock.ai_message` | 有効 | DLP マスク済み AI 会話メッセージ履歴 |
| `rock.ai_gateway_settings` | 有効 | LiteLLM 接続設定（暗号化キー・予算） |
| `rock.ai_provider_connection` | 有効 | AI プロバイダー接続設定（暗号化キー＋再取得可能な `models_cache` 列） |
| `rock.ai_assistant_config` | 有効 | テナント別 AI アシスタント設定（モデル・Effort・有効化） |
| `rock.ai_environment_control` | **対象外**（環境全体 1 行） | 環境単位の外部 AI/MCP 緊急停止・外部 AI 送信スイッチ（ADR-0006） |
| `rock.ai_proposal_control` | 有効 | テナント別の提案機能有効/停止制御（ADR-0007） |
| `rock.web_to_lead_form` | 有効 | Web-to-Lead 公開フォーム定義（ハッシュ化トークン・許可オリジン・ハニーポット・既定 OFF、Step 4a） |
| `rock.email_template` | 有効 | 再利用メールテンプレート（共有/個人スコープ別一意名、Step 4a） |
| `rock.access_policy_override` | 有効 | テナント別動的権限ポリシー上書き（制限専用・版/epoch 管理・admin 不可変、Step 4b） |
| `rock.custom_object_def` | 有効 | カスタムオブジェクト定義（最大 20 件/テナント、Step 4b） |
| `rock.custom_object_field` | 有効 | カスタムオブジェクト項目定義（参照・CEL 数式含む、最大 40 件/定義、Step 4b） |
| `rock.page_layout` | 有効 | 標準/カスタムオブジェクトのページレイアウト設定（Step 4b） |
| `rock.ai_worker_control` | 有効 | AI 担当者試行の単一行制御表（段階・期限・停止/再開/終了、`rock_app` は INSERT 不可、ADR-0008） |
| `rock.ai_worker` | 有効 | AI 担当者主体（`rock.app_user` とは別表・有効 1 体/有効トークン 1 つ、ADR-0008） |
| `rock.ai_worker_assignment` | 有効 | AI 担当者への営業担当割り当て（可視範囲限定、ADR-0008） |
| `rock.ai_worker_usage` | 有効 | AI 担当者試行の利用回数カウンタ（再登録後も保持、ADR-0008） |
| `rock.ai_worker_context` | 有効 | AI 担当者へ返した経緯スナップショットの番号・指紋（本文は非保存・24h TTL、ADR-0008 段階2） |
| `rock.ai_worker_idempotency` | 有効 | AI 担当者の下書き送信の冪等キー記録（トークン再発行後も維持・パージ連動削除、ADR-0008 段階2） |
| `rock.deal_summary_trial_control` | 有効 | 合成データ専用・商談経緯要約試行の単一行制御表（段階・期限・停止・予算上限、`rock_app` は INSERT/DELETE 不可） |
| `rock.deal_summary_trial_permit` | 有効 | 合成データ専用の非 ZDR 試行許可表（既存 `ai_approved_route` とは分離、鍵版一致・自動失効） |
| `rock.deal_summary_manifest` | 有効 | 承認済み合成データセットの商談・議事録・活動の版とハッシュ表（送信対象限定） |
| `rock.deal_summary_reservation` | 有効 | 要約送信の永続予約・整数ナノドル精算表（JST 帰属日・`ai_usage_ledger` 一意参照） |
| `rock.deal_summary_verification` | 有効 | 追記専用 `audit_event` から分離した削除可能な送信対象ハッシュ検証表（終了時に `delete_after = ended_at + 30 days` を設定、PO 指示に基づき所有者ロールで削除し残存 0 件を確認・記録） |
| `rock.schema_migration` | **対象外**（移行管理・所有者専用） | DB 移行の適用履歴・SHA-256 チェックサム |

---

## 6. 未実装（計画）のデータ・外部ストア

以下は設計・計画段階であり、現行リポジトリには実装されていません。

- **計画**：外部監査ログ保管・検索（Retraced 等）への配送
- **計画**：専用の全文検索索引・RAG／埋め込みベクトルストア

---

## 7. スキーマ変更時の更新手順

`packages/db/migrations/NNN_*.sql` でテーブルを追加・変更・廃止する場合は、同じ PR で以下を実施します。

1. テナント境界テーブルには `tenant_isolation` RLS ポリシーを設定し、`packages/db/test/rls.test.ts` で検証する（ディレクトリ表・環境全体表・移行管理表として対象外にする場合は理由を明記）。
2. この文書（`docs/data-ownership.md`）を更新する。
   - 業務データなら第1章に追加。
   - IdP/SCIM 連携項目が変わるなら第3章を更新。
   - 派生・キャッシュや再生成不可データが変わるなら第4章を更新。
   - 第5章の該当区分にテーブル・RLS 有無・用途を追加し、冒頭の総テーブル数・RLS 件数・検証ベースライン（最新移行ファイル）を更新。
3. `README.md`・`docs/operations.md` のテーブル数や正本の記述に矛盾がないことを確認する。
