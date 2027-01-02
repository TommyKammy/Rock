# 運用ガイド（Phase 0 改善版）

Rock を「1顧客1環境」の独立クラウド環境で限定パイロット運用するための設定・移行・バックアップ・復元手順です。対象は v0.2 に Phase 0 の土台改善（移行、権限分離、テナント RLS、監査追記専用、本番ガード、ヘルスチェック、バックアップ/復元）を加えた版です。

## 1. 変更の要約

| 項目 | 変更内容 |
|---|---|
| DB 移行 | `packages/db/src/schema.sql` を v0.2 の凍結ベースライン（001）とし、以降は `packages/db/migrations/NNN_name.sql` を番号順に一度だけ適用。適用履歴と SHA-256 を `rock.schema_migration` に記録し、改変された移行を検出したら停止 |
| 既存 DB の更新 | `pnpm db:setup` または `pnpm db:migrate` は既存データを消さずに未適用の移行だけを適用（`--reset` は従来どおり破壊的。開発専用） |
| 実行時ロール分離 | HTTP アプリは `rock_app`（非所有者・非スーパーユーザー）で接続。`openDb()` の所有者接続は setup・移行・テスト専用で、`apps/server/src/main.ts` は `openAppDb()` のみを使う |
| テナント RLS | Phase 0 時点の業務22表に加え、以降に追加したテナント単位の表を含め **全89表**（移行 `056` 時点、`rock` 全94表）に `tenant_isolation` ポリシーを強制。認証済みコンテキストの `tenant_id` を `AsyncLocalStorage` で伝播し、各トランザクションの先頭で `set_config('rock.tenant_id', ..., true)` を設定。コンテキストなしでは0行。クロステナント INSERT は WITH CHECK で拒否（全表の分類は [docs/data-ownership.md](data-ownership.md)） |
| RLS の対象外 | ログイン解決に必要な `rock.tenant` / `rock.sales_role` / `rock.app_user`、環境全体1行の `rock.ai_environment_control`、移行履歴 `rock.schema_migration`（所有者専用）の5表は RLS 対象外。ディレクトリ表はアプリコード側のテナント条件と最小権限で保護する。残リスクとして明記 |
| 監査の追記専用 | `rock_app` から `audit_event` の UPDATE/DELETE/TRUNCATE 権限を剥奪。さらに所有者を含む全ロール向けに UPDATE/DELETE/TRUNCATE を拒否するトリガーを追加。INSERT と SELECT はテナント内のみ |
| 実行時設定ガード | `ROCK_ENV` / `NODE_ENV` が両方未設定またはどちらかが `production` の場合は本番として扱い、不明・不正な環境名は設定エラーとして起動を拒否する。本番では SSO必須・HTTPS公開URL・明示テナントID・`rock_app` 接続・強固な秘密（DB/カーソル/暗号化/OIDC/SAML/SCIM）・開発用/試作用/RLS回避設定の1つ以上の残存拒否・試験用IdPの結合試験環境（`ROCK_ENV=test` 明示）限定を検証。起動時には実行用DBロールが SUPERUSER / BYPASSRLS / CREATEROLE / 表所有者およびその一員でないことと `row_security=on` を確認し、不備があればポートを開く前に終了。仮ログイン（`ROCK_AUTH_MODE=dev`）は `development` / `test` かつ有効な合成データ専用宣言とループバック限定ホスト/URLの両方がある場合のみ許可 |
| ヘルスチェック・監視/通知 | `GET /api/healthz`（認証不要、DB へ `select 1`、テナントデータは返さない）、`GET /api/ops/monitor`（`ROCK_MONITOR_TOKEN` Bearer 必須、集計値のみ）、および別プロセス実行の外部監視 CLI（`pnpm monitor`）で停止・エラー増加・配送滞留を検知・通知（詳細は第6章） |
| バックアップ/復元 | [scripts/backup.sh](../scripts/backup.sh) と [scripts/restore.sh](../scripts/restore.sh)。SHA-256 検証、復元後の移行適用・件数確認、既存DBの上書き保護あり |

## 2. 本番（限定パイロット）設定

`ROCK_ENV=production` で起動する前に、少なくとも以下を環境変数で設定します。秘密値は環境変数ファイルやシークレットマネージャーから渡し、リポジトリにコミットしません。

| 変数 | 例・要件 |
|---|---|
| `ROCK_ENV` | `production` |
| `ROCK_AUTH_MODE` | `sso`（`dev` は本番で起動拒否） |
| `ROCK_PUBLIC_URL` | `https://rock.example.jp`（HTTPS必須。TLS終端はリバースプロキシ） |
| `ROCK_TENANT_ID` | ログイン先テナントの UUID（単一テナント SSO） |
| `ROCK_APP_URL` | `postgres://rock_app@<db-host>:5432/rock_mvp`（ユーザー名は `rock_app` 固定。パスワードは下の変数が使われる） |
| `ROCK_APP_PASSWORD` | 16文字以上・既定値以外。実行時のほか、初回移行・ローテーション・復元時にも渡す |
| `ROCK_SESSION_COOKIE_SECURE` | 未設定（HTTPSなら true）または `true`。`false` は起動拒否 |
| `ROCK_TIMELINE_CURSOR_SECRET` | 32文字以上のランダム秘密値 |
| `ROCK_AI_ENCRYPTION_KEY` | 16文字以上のランダム秘密値。AIゲートウェイのLiteLLM管理者キー、Rock内AIアシスタント用の仮想キー（平文・トークン）、およびRockに登録したAIプロバイダーAPIキー（ChatGPT/OpenAI・OpenCode・OpenCode Go・OpenAI互換）をAES-256-GCMで暗号化する鍵。本番は必須（未設定・16文字未満は起動拒否）。変更すると保存済みの鍵は復号不能になるため、変更後は設定画面でLiteLLM管理者キーの再入力、プロバイダーAPIキーの再入力、アシスタント用仮想キーの再発行を行う |
| `ROCK_DATA_MODE` | 任意。`synthetic-only` または `real`（大文字小文字は区別しない）。未設定・不正値は実データ環境として扱う。`synthetic-only` は下記3つの合成データ専用宣言がすべて揃い、有効期限内のときだけ成立する |
| `ROCK_SYNTHETIC_ONLY_APPROVER` | `ROCK_DATA_MODE=synthetic-only` のとき必須。合成データ専用環境の承認者（1〜200文字） |
| `ROCK_SYNTHETIC_ONLY_PURPOSE` | 同上。評価・デモの用途（1〜500文字） |
| `ROCK_SYNTHETIC_ONLY_EXPIRES_AT` | 同上。タイムゾーン付きISO-8601（例: `2026-12-31T23:59:59+09:00`）。期限切れは実データ環境として扱い、起動検証でも拒否する |
| `ROCK_EXTERNAL_AI_ENABLED` | 任意・既定 `false`。外部AI送信スイッチの既定値。管理者がWebUI（AIゲートウェイ > 外部送信ポリシー）で有効/無効を切り替えると、その設定（`rock.ai_environment_control.external_ai_enabled`）が優先され、未設定（NULL）のときだけこの環境変数が使われる。`true` は有効な合成データ専用宣言がある環境でのみ許可され、実データ環境で `true` にすると起動検証エラー。OFF（WebUI設定または既定値）ではLiteLLM経由を含むすべてのAIモデル呼び出しを拒否する（通常のCRM操作は継続） |
| `ROCK_MCP_ENABLED` | 任意・既定 `false`。`true` は有効な合成データ専用宣言がある評価環境でのみ許可。実データ環境では常に無効で、`true` にすると起動検証エラー。MCPのトークン発行と `/api/mcp` を制御する |
| `ROCK_P0_2_PRIORITY_RULES_ENABLED` | 任意・既定 `false`。厳密に `true` のときだけ、P0-2ルール版試作（`GET /api/priority-review` と週次レビュー画面のTop5・理由表示）を有効化する。LLM・外部AI・書き込みは使わない。ルール版試作であり、テナント設定でAIを有効化するものではない（MVP 30分見極めは2026-12-24 PO追加決定で実施しない） |
| `ROCK_F2_RETRIEVAL_ENABLED` | 任意・既定 `false`。厳密に `true` のときだけ、F2認可付き本文取得（`GET /api/retrieval/deals/:id/context`）を有効化する。通常のログイン・3層認可・Purpose allow-listを必須とし、LLM未接続の読み取り専用基盤。試作（MVP 30分見極めは2026-12-24 PO追加決定で実施しない） |
| `ROCK_P0_3_PROPOSALS_ENABLED` | 任意・既定 `false`。厳密に `true` のときだけ、ADR-0007 v3.10の保存済み提案（一覧・生成・却下・再生成・修正版・管理API）を公開する。生成・修正・適用にはさらに `PUT /api/proposal-control` のテナント制御（既定OFF）と有効な合成データ専用宣言（N11）が必要。合成データ限定で、LLM／外部送信はない。2026-12-25のPO判断D1〜D43ではG1（実装着手）とG2（パイロット開始）を区分する |
| `ROCK_P0_3_APPLY_ENABLED` | 任意・既定 `false`（D10・D35・D41・WP4）。**厳密に `true` のときだけ**適用APIの入口を開く。適用には提案フラグON・SSO認証モード（`ROCK_AUTH_MODE=sso`）・旧議事録アシスタントフラグOFF・有効な合成データ専用宣言・テナント制御ONが必要。適用フラグONではこれらを**全環境で起動時に検証**し、満たさなければ起動エラー。フラグOFFの適用APIは認証済み試行に409固定コード（提案フラグOFFは`PROPOSALS_ENV_DISABLED`、提案フラグONなら`APPLY_DISABLED`）を返し拒否監査を残す。全入口通過後はWP5の原子適用APIへ進む（既定OFFのまま） |
| `ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED` | 任意・既定 `false`（D6・WP1）。旧議事録アシスタントを再有効化する隔離環境専用のスイッチ。**厳密に `true` のときだけ有効**で、未設定・`1`・`TRUE`・`true `等は無効。**本番構成（`ROCK_ENV=production`または`NODE_ENV=production`）で`true`の場合は起動時エラー（W2）**。無効時は旧 `POST /api/deals/:id/assistant/suggestions`・`POST /api/deals/:id/assistant/apply` が、**ハンドラが本文を読む前・ID検証前**に `410 LEGACY_ASSISTANT_DISABLED` を返し、`GET /api/assistant/status` は `{ enabled: false }`、**商談ドロワー**は旧カードを表示しない。**なお1MiBを超える要求は共通の本文サイズ制限がルートより先に動き、`413 PAYLOAD_TOO_LARGE`（監査なし）になる（W1）**。新提案の環境フラグ・テナント制御とは独立。**ロールバックしても旧経路は再開しないのはWP1を含む版の範囲**で、G2では戻せる最古の版を`bcf91b7`以降と定める（W7。それより前へ戻すと旧経路が復活するため禁止）。旧経路がONの環境では新適用API（WP5以降）が適用を拒否し、**WP4で判定・旧+新適用フラグ同時ONの起動時エラー**も追加する（D6） |
| `ROCK_AI_WORKER_ENABLED` | 任意・既定 `false`（ADR-0008 段階1〜3）。厳密に `true` のときだけ AI 担当者（合成データ専用・`rock.app_user` と別主体）の管理 API（`/api/admin/ai-worker*`）および専用 4 入口（`/api/agent/v1/*`、OpenAPI: `docs/agent-v1.openapi.json`、段階 2/3 のみ稼働）を有効化する。段階3の商談担当者向け既存下書きの閲覧・却下/クローズ（`/api/agent-drafts/counts`・`/api/deals/:id/agent-drafts`・`reject`）はフラグ OFF でも提案機能が有効な間は継続利用でき、下書きの修正・確定には `ROCK_AI_WORKER_ENABLED=true`（かつ段階 3・有効な試行期間・非事故停止）を必須とする。`true` の場合は全環境で「非本番・`ROCK_TENANT_ID`（UUID）明示・`ROCK_WEBHOOK_EGRESS_ENABLED=false`・`ROCK_EXTERNAL_SYNC_ENABLED=false`・`ROCK_SMTP_HOST`/`ROCK_SLACK_BOT_TOKEN`/`ROCK_SLACK_WEBHOOK_URL` 空」を起動時に強制。`rock.ai_worker_control` 行がある DB ではフラグ OFF でも `rule` 提案の適用を拒否する。事故停止（`stop_kind='incident'`）中は `agent` 下書きの確定・修正・再送応答を拒否（閉じる操作は許可）し、通常停止中は人間による確定を許可する。開始は `pnpm ai-worker:init`（所有者接続・提案 0 件 DB 限定）、段階進行は `pnpm ai-worker:advance-stage`（所有者接続・`1 -> 2 -> 3 -> awaiting_report` 1 段階ずつ・監査記録）、SSO 障害時でも停止できる停止専用 CLI は `pnpm ai-worker:stop`（`rock_app` は段階・期限の更新不可） |
| `ROCK_AI_ALLOWED_HOSTS` | AIゲートウェイの接続先（LiteLLMおよびAIプロバイダーの接続先URL）として許可する内部ホストのカンマ区切りリスト（ホスト名またはhost:port、例: `litellm.internal:4000,10.0.0.5`）。単一ラベル名・プライベートIP・内部アドレスへ解決されるホスト名は、LiteLLMの管理通信・接続確認を含めDNS解決時に拒否されるため、社内DNS名やプライベートIPのLiteLLM・社内OpenAI互換APIへ接続する場合は本番・開発を問わず明示が必要（`localhost`・`127.0.0.1`・`::1` の明示loopbackが許可リスト不要なのは開発環境のみで、本番ではloopbackも許可リストへの明示が必要）。 |
| `ROCK_WEBHOOK_ALLOWED_HOSTS` | 任意。Webhook送信先として許可する内部ホストのカンマ区切りリスト（ホスト名またはhost:port）。未指定時、全環境でプライベートIP・単一ラベル名・内部ドメイン・DNS解決先が非パブリックIPになるホストを拒否する（非本番の明示loopbackのみ例外）。 |
| `ROCK_OIDC_ALLOWED_HOSTS` | 任意。OIDCディスカバリ／トークン通信で、設定済み `ROCK_OIDC_ISSUER` のホスト以外に追加許可する内部ホストのカンマ区切りリスト（ホスト名またはhost:port）。 |
| `ROCK_MONITOR_TOKEN` | 任意（監視利用時は必須・16文字以上）。`GET /api/ops/monitor` の Bearer 認証トークン。未設定または16文字未満は fail-closed（`503 MONITOR_NOT_CONFIGURED`）。 |
| `ROCK_MONITOR_TARGET_URL` | 外部監視 CLI が死活・メトリクス確認する Rock のベースURL（例: `https://rock.example.jp`）。未指定時は `ROCK_PUBLIC_URL`。 |
| `ROCK_MONITOR_ALERT_WEBHOOK_URL` | 外部監視 CLI のアラート通知先 Webhook URL（HTTPS 必須。非本番の明示 loopback のみ例外）。 |
| `ROCK_MONITOR_ALERT_SECRET` | 任意。アラート通知に HMAC-SHA256 署名（`X-Rock-Monitor-Signature`）を付与する秘密値。 |
| `ROCK_MONITOR_ALLOWED_HOSTS` | 任意。外部監視 CLI の接続先／通知先として許可する内部ホストのカンマ区切りリスト。 |
| `ROCK_MONITOR_OWNER_ROLE` | 任意・既定 `ops-primary`。通知先担当者の小文字ロール識別子（`^[a-z0-9][a-z0-9_-]{0,47}$`。メールアドレス・URL・人名・空白は指定不可）。 |
| `ROCK_MONITOR_*_THRESHOLD` / `*_SECONDS` | 任意。エラー・滞留のしきい値および再通知クールダウン秒数（既定値は第6章）。 |
| `ROCK_AI_REMOTE_TIMEOUT_MS` | 任意。LiteLLM管理API（接続確認・モデル一覧・仮想キー発行/失効・利用量取得）のタイムアウト（ミリ秒、100〜30,000、既定8,000）。通常は変更不要 |
| `ROCK_AI_ASSISTANT_TIMEOUT_MS` | 任意。Rock内AIアシスタントの1回のモデル呼び出しタイムアウトを固定する上書き（ミリ秒、1,000〜300,000）。未設定時はEffort別の既定値（auto/minimal/low 60,000、medium 90,000、high 180,000、xhigh 240,000、max 300,000）。通常は変更不要 |
| `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS` | 任意。1回のAIアシスタント質問に対する全体の制限時間（ミリ秒、1,000〜900,000、既定360,000）。残り時間は各モデル呼び出しのタイムアウトに反映され、不足した場合は追加のモデル呼び出しを行わず504を返す。通常は変更不要 |
| `ROCK_AI_PROVIDER_TIMEOUT_MS` | 任意。AIプロバイダー接続の登録・更新・再確認時のモデル一覧取得タイムアウト（ミリ秒、1,000〜60,000、既定15,000）。チャット呼び出しは Effort別の既定値または `ROCK_AI_ASSISTANT_TIMEOUT_MS` を使用 |
| `ROCK_OIDC_*` または `ROCK_SAML_*` | いずれか一方以上。設定項目は [docs/identity.md](identity.md) を参照 |
| `ROCK_HOST` / `PORT` | 例: `0.0.0.0` / `8790`。TLS終端プロキシの背後に置き、DBポートは公開しない |
| `ROCK_JOB_RUNNER` | 任意・既定 `pg-boss`（MIT、`pgboss` スキーマを所有者移行で作成し、実行時は `rock_app` で `migrate: false` 接続）。`interval` を指定すると従来のインプロセス定期ポーリングへフォールバック |
| `ROCK_SMTP_HOST` / `ROCK_SMTP_FROM` | 任意（メール通知を有効にする場合は両方必須）。Nodemailer の SMTP ホストと差出人アドレス。未設定時は `SMTP_NOT_CONFIGURED` で `skipped`（fail-closed） |
| `ROCK_SMTP_PORT` / `ROCK_SMTP_SECURE` | 任意。SMTP ポート（既定 `587`、1〜65535）と TLS 接続フラグ（`1`/`true`/`yes` で有効、既定 `false`） |
| `ROCK_SMTP_USER` / `ROCK_SMTP_PASS` | 任意。SMTP 認証ユーザー名とパスワード（`ROCK_SMTP_USER` 設定時のみ認証を使用） |
| `ROCK_SLACK_BOT_TOKEN` | 任意。Slack Bot トークン（`@slack/web-api` 使用時は優先され、利用者設定の `slackChannel` 入力が必須） |
| `ROCK_SLACK_WEBHOOK_URL` | 任意。Slack Incoming Webhook URL（Bot 未設定時に使用、`safeRequest` で DNS ピン止め・リダイレクト拒否） |
| `ROCK_NOTIFICATION_ALLOWED_HOSTS` | 任意。外部通知 Webhook の内部ホスト許可リスト（カンマ区切り）。許可リストに一致するホスト以外は非パブリック IP を拒否（非本番の明示 loopback のみ例外） |
| `ROCK_PDF_FONT_PATH` | 任意。見積 PDF で使用する日本語 TTF/OTF フォントパス。未設定時は OS 既定候補を探索し、日本語本文を含みフォントが見つからない場合は `503 PDF_FONT_UNAVAILABLE` で fail-closed |
| `ROCK_S3_BUCKET` / `ROCK_S3_REGION` / `ROCK_S3_ENDPOINT` | 任意（添付ファイル利用時は `ROCK_S3_BUCKET` 必須）。S3 互換ストレージ（SeaweedFS / R2 / AWS S3 等）の設定。`ROCK_S3_REGION` 既定 `us-east-1`。未設定時は `503 ATTACHMENT_STORAGE_NOT_CONFIGURED` で fail-closed |
| `ROCK_S3_ACCESS_KEY_ID` / `ROCK_S3_SECRET_ACCESS_KEY` / `ROCK_S3_FORCE_PATH_STYLE` | 任意。S3 認証情報と path-style 指定（`1`/`true`/`yes`）。未指定時は AWS SDK 標準認証チェーンを利用 |
| `ROCK_ATTACHMENT_LOCAL_DIR` | 非本番環境専用（本番では拒否）。開発・テスト用のローカル添付保存先ディレクトリ |
| `ROCK_SCIM_TOKENS` など | SCIM を使う場合のみ。必要最小限のトークンとロールを設定 |
| `ROCK_PUBLIC_API_ENABLED` | 任意（`true`/`false`）。業務 Public API v1（`/api/v1/*`）の環境スイッチ（MCP ゲートから独立）。`false` は全環境で拒否。`synthetic-only` は未設定でも許可。`real` モードは `true` かつテナント別 `rock.egress_channel_policy`（`channel='public_api'`、有効・未期限切れ）が必須。環境単位の緊急停止が常に優先 |
| `ROCK_WEBHOOK_EGRESS_ENABLED` | 任意（`true`/`false`）。Webhook 配信ワーカーの環境スイッチ。`false` は全環境で配信停止（配送行は `pending` 維持）。`synthetic-only` は未設定でも許可。`real` モードはテナント別 `rock.egress_channel_policy`（`channel='webhook'`、有効・未期限切れ）が必須。緊急停止が常に優先 |
| `ROCK_EXTERNAL_SYNC_ENABLED` | 任意（`true`/`false`）。Google / Microsoft 365 同期・送信の環境スイッチ。`false` は全環境で拒否。`real` モードはテナント別 `rock.egress_channel_policy`（`channel='external_sync'`、有効・未期限切れ）が必須。送信前は fail-closed 事前監査を実施。緊急停止が常に優先 |
| `ROCK_EXTERNAL_SYNC_ALLOW_IN_SYNTHETIC` | 任意・既定 `false`。`synthetic-only` 環境で実メール／カレンダー API へ接続する明示オプトイン（未設定時はテスト用アダプター以外を `403` で遮断し、実メール誤取込を防止） |
| `ROCK_GOOGLE_OAUTH_CLIENT_ID` / `ROCK_GOOGLE_OAUTH_CLIENT_SECRET` / `ROCK_GOOGLE_OAUTH_REDIRECT_URI` | 任意（Google Workspace OAuth 連携利用時は3つすべて必須）。未設定時は `503 SYNC_OAUTH_NOT_CONFIGURED` で fail-closed。本番環境では手動トークン登録を禁止し OAuth のみ許可（`POST /api/sync/oauth/google/start`・`callback`・`revoke`） |
| `ROCK_MICROSOFT_OAUTH_CLIENT_ID` / `ROCK_MICROSOFT_OAUTH_CLIENT_SECRET` / `ROCK_MICROSOFT_OAUTH_REDIRECT_URI` / `ROCK_MICROSOFT_OAUTH_TENANT` | 任意（Microsoft 365 OAuth 連携利用時は client ID / secret / redirect URI 必須、`TENANT` 既定 `common`）。定期同期は `pg-boss` キュー `rock.sync.poll`（および `interval` フォールバック）で有効な利用者のみ処理し、エラー時は `next_retry_at` バックオフを適用。AI ガバナンス管理（承認ルート・用途別ポリシー・利用台帳・DLP 状態）は設定画面「AI・モデル > AIガバナンス管理」から操作 |

- **チャネル別外部送信ポリシー管理 API（管理者専用・Step 0）**：`GET /api/admin/egress-policies` で一覧確認、`PUT /api/admin/egress-policies/:channel`（`:channel` は `public_api` / `webhook` / `external_sync` / `surf`）で有効化・`allowedHosts`・`allowedFields`・`ownerUserId`・`purpose`・`expiresAt` を登録・更新（監査 `egress_policy.upsert`）。緊急停止（`POST /api/ai-gateway/emergency-stop`）中は全チャネルの承認ポリシーより停止が優先され、再開（`emergency-resume`）後に有効・未期限切れポリシーが復帰する。

- **ADR-0006 環境ゲート（Issue #1/#2、2026-12-24実装）**：環境は `ROCK_DATA_MODE` と合成データ専用宣言（承認者・用途・有効期限）で判定します。宣言が未設定・不正・期限切れの環境は実データ環境として扱い、`ROCK_EXTERNAL_AI_ENABLED` と `ROCK_MCP_ENABLED` は既定OFFです。AIアシスタントのモデル呼び出しは初回だけでなく各ループの直前にRockのゲートを確認し、外部AI送信が無効（WebUI設定または環境既定値OFF）・緊急停止中・実データ環境ではLiteLLM経由を含めて送信しません。外部AI送信は管理者がWebUIのAIゲートウェイ画面から有効/無効を切り替えられます（合成データ専用宣言が有効で緊急停止中でない環境でのみ有効化可能）。MCPは有効な合成データ専用宣言と `ROCK_MCP_ENABLED=true` の両方が揃い、緊急停止中でないときだけトークン発行と `/api/mcp` を許可します。
- **緊急停止・状態確認（管理者専用）**：`GET /api/ai-gateway/policy` で環境の判定・スイッチ・停止状態を確認できます。`POST /api/ai-gateway/emergency-stop` はRockのDB（`rock.ai_environment_control`）に環境単位の停止を即時記録し、次のモデル呼び出しとMCP応答を拒否します。`POST /api/ai-gateway/emergency-resume` で再開します。停止・再開は同じトランザクションで監査ログ（`ai_policy.emergency_stop` / `ai_policy.emergency_resume`）に記録され、LiteLLMやプロバイダーのキー削除APIの成否には依存しません。緊急停止は全テナントに適用されます。
- **外部AI送信の有効/無効（管理者専用・WebUI）**：AIゲートウェイ画面の「外部送信ポリシー（環境ゲート）」から切り替えます（`PUT /api/ai-gateway/external-ai` `{enabled:true|false}`、環境全体・全テナント共通。現行SSOは単一テナント構成のため `ctx.isAdmin` を環境管理者と同一視し、将来の複数テナント共有時は権限分離が必要）。設定は `rock.ai_environment_control.external_ai_enabled`（NULLは環境変数既定値、true/falseはWebUI管理者設定）に環境単位で永続化され、成功監査は `ai_policy.external_ai_enabled` / `ai_policy.external_ai_disabled`、非管理者・実データ/未宣言/期限切れ環境・緊急停止中の有効化試行は `ai_policy.external_ai_update`（outcome=denied）に記録されます。有効化は有効な合成データ専用宣言があり緊急停止中でない環境に限定され、実データ・未宣言・期限切れ環境では409 `EXTERNAL_AI_NOT_ALLOWED`、緊急停止中では409 `EMERGENCY_STOPPED` で拒否されます。ポリシーDB障害時は `policyStoreAvailable=false`（`policy_store_unavailable`）として安全側に停止し、WebUIでは緊急停止中と区別して切替・停止解除を抑止します。無効化は実データ環境・緊急停止中でも可能です。
- **第1スプリント先行実装（2026-12-24、PO判断）**：MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針（仮説は未検証のまま）とし、P0-2ルール版試作（`ROCK_P0_2_PRIORITY_RULES_ENABLED=true`）、F2認可付き本文取得（`ROCK_F2_RETRIEVAL_ENABLED=true`）、F1評価基盤（`pnpm eval:f1`）を実装しました。P0-2は決定的な固定点ルール（停滞50・次の一手期限切れ25・完了予定日超過15・次の一手未設定10）でTop5と理由を示し、既存 `/review` の順位と比較します。F2は議事録本文（`note_document`）と活動メモ（`activity kind` が note/call/meeting/email）だけを返し、上長メモ・contact/custom履歴・アーカイブ済みは除外します。いずれも既定OFFで、実データ・外部AIのゲートを緩和しません。F1は合成24商談の評価用コードで、参照ベースラインは評価器の校正専用（モデル結果ではない）です。詳細は [docs/f1-evaluation.md](f1-evaluation.md)。
- **P0-3段階1（保存済み提案、2026-12-24）／G1完了（WP1〜WP7、2026-12-25）**：ADR-0007 v3.10に基づき、提案3表・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・管理者パージ・原子的適用API・調査/突合CLI・適用UIを実装しました。有効化は環境変数 `ROCK_P0_3_PROPOSALS_ENABLED=true`（既定OFF）と管理者による `PUT /api/proposal-control`、適用にはさらに `ROCK_P0_3_APPLY_ENABLED=true`（既定OFF）と対話型SSOセッション・厳密なOriginが必要です。**G2の指名・訓練・宣言・承認は未了**（[docs/g2-readiness.md](g2-readiness.md)）。2026-12-25にPOがD1〜D43を決定し、G1（実装着手。適用専用フラグOFFのまま）とG2（合成データでのパイロット開始。別途PO承認）を区分しました。生成ルールv2（`task_line_v2`・`next_step_due_date_v2`、F1の日付不具合修正）とF2〜F6修正（現在値/生成時値の分離表示、累積の修正項目、基準値同一拒否、生成・修正の拒否監査、ローカルパージCLI）に続き、**G1のWP1として旧議事録アシスタントを停止済み**です。さらに**WP1追補（W1 413 `PAYLOAD_TOO_LARGE`・W2本番+旧フラグ起動エラー・W3案内文削除・W7ロールバック限定）とWP2（D31ルール版v3、F7人間修正版の確認・`replaceRevisionIds`、N6版変更・停止警告、N10生成監査の`object_type='deal'`、N11生成・修正の合成データ宣言必須`403 SYNTHETIC_ONLY_REQUIRED`、N13）に続き、**WP2追補（D39・D40、Opus所見R1〜R5・R7・R8・R11・R12・R14：汎用`期限:`の条件化、年の離れた月日・未変換候補の停止、F7 409の対象ID返却とUI限定表示、availabilityの`syntheticDeclarationValid`等）、WP3（020移行：終端の判断・保持期限・適用日時/実行者を不変化、`applied`の`applied_at`/`applied_by`必須、通常/事故停止2区分・事故→通常不可、追記専用の事故台帳`ai_proposal_incident_ref`によるPO承認番号`PO-INC-YYYYMMDD-NN`の形式・実在日・未来日でないJST日・01〜99・未使用検証、停止した管理者とは別の管理者による再開、管理画面「設定・管理 > AI・モデル > 提案機能の停止・再開」、修正版のロック順序制御行→提案・見えない提案は停止中も404、パージの全件`order by id`ロックF9）を実装済み**です。**続いてWP4（D10・D35・D41：適用専用フラグ`ROCK_P0_3_APPLY_ENABLED`、全環境の起動検査、適用ルートの提案フラグ404ゲート外へのマウント、認証済み試行のみの固定コード拒否監査、対話型SSOセッション限定・APIトークン/dev認証拒否、Origin存在・完全一致必須、旧経路OFF確認、合成データ宣言確認、テナント停止時409、入口通過後は409 `APPLY_NOT_IMPLEMENTED`の仮実装）を実装済み**です。**続いてWP5（原子適用API `POST /api/proposals/:id/apply`：入口検査、制御行`FOR SHARE`→提案→商談のロック順序、冪等キー再送、CAS・D5・D32・D13再検証、`updateDealInTx`/`createTaskInTx`再利用による業務データ・`deal_event`・outbox・適用記録・監査の同一Tx確定、競合/期限の状態確定と拒否監査）を実装済み**です。**続いてWP6（調査CLI`proposals:investigate`：監査を先に別Txで記録してから値を表示、承認番号・実在日・未来かつ最長72hの閲覧期限・有効な申請者、stdoutのみへ値を出力。突合CLI`proposals:reconcile`：読み取り専用で適用記録・結果・イベント・タスク・成功監査の不一致を列挙。パージCLIは`ROCK_DB`必須・有効な管理者のみ・`db`/`executedAt`を出力）とWP7（提案カードの明示適用ボタン・確認ダイアログ・冪等キー保持・未保存編集時無効化・N12・停止/宣言/適用フラグの事前表示・applyEnabled・R9状態再確認・成功後再読込）を実装済み**です。**G1のコード実装（WP1〜WP7）は完了し、G2は指名・訓練・環境・PO承認待ちで未開始**です。合成データ限定で、MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針（仮説は未検証）。実データおよび外部AI/MCPのゲートは維持です。詳細は [docs/proposal-stage1.md](proposal-stage1.md)。
- **旧議事録アシスタント停止（D6・WP1・2026-12-25実装済み）**：両旧APIは認証後に停止を判定し、本文を読む前・ID検証前に `410` と固定コード `LEGACY_ASSISTANT_DISABLED` を直接返します（未設定・`1`・`TRUE`・`true `等）。停止中の認証済み試行は別トランザクションで `deal.assistant_blocked` の拒否監査を記録し、detailは `{ reason: 'LEGACY_ASSISTANT_DISABLED' }` のみで貼付本文・値を含めません（無効なUUIDはobject_idに保存しない）。状態確認は `GET /api/assistant/status`（`{ enabled }`）で、新提案のavailability/control APIとは別です。旧カードは状態取得まで非表示（取得失敗時も非表示）。旧機能を検証する隔離テストはフラグを `true` に設定して既存動作を維持しています。**WP1追補（W1〜W3・W7）を反映済み**：1MiB超は共通の本文サイズ制限がハンドラより先に働きますが、`413 PAYLOAD_TOO_LARGE`を返して監査しません。本番構成で旧フラグが厳密に`true`の場合は起動時エラーです。旧カードを「既存の」と案内する文言は削除しました。**ロールバックしても旧経路は再開しないのはWP1を含む版の範囲**で、G2では戻せる最古の版を`bcf91b7`以降と定めます。旧経路がONの環境で新適用を拒否する処理は、WP4の判定・起動時エラーとWP5の適用APIで追加します。
- **段階1提案のローカルパージCLI（F6・2026-12-25、WP6のN4・N8対応済み）**：管理者HTTPセッションを要しない日次パージ用コマンド `ROCK_DB=<対象DB名> pnpm --filter @rock/server proposals:purge -- --tenant-id <テナントUUID> --actor-id <そのテナントの管理者UUID>` を追加しました。対象DBは環境変数 `ROCK_DB` を**必須で明示的に指定**します（未指定時はエラーになり、既定DBへは接続しません。例：`ROCK_DB=rock_mvp`）。結果JSONには`db`と`executedAt`を含めます。接続は最小権限のアプリロールを使います。`--actor-id` はテナントの有効な管理者（`u.active=true`）である必要があり、監査actor_idに記録されます。テナント制御がOFFでも実行でき、冪等です。標準出力に `{tenantId, actorId, expired, purged}` のJSONを出します。段階2aではホストのcron等で日次実行し結果を記録し、自動監視・アラートの整備は2b前に完了します。管理者向けHTTP `POST /api/proposals/purge` も残っています。
- **合成データ評価の設定例**（開発・評価環境のみ。実データを入れない）：`ROCK_DATA_MODE=synthetic-only`、`ROCK_SYNTHETIC_ONLY_APPROVER=...`、`ROCK_SYNTHETIC_ONLY_PURPOSE=...`、`ROCK_SYNTHETIC_ONLY_EXPIRES_AT=2027-03-31T23:59:59+09:00`（終了予定日と延長分より後の日時を指定）、AI評価時は管理者がWebUIの「AIゲートウェイ > 外部送信ポリシー」で外部AI送信を有効化するか、未設定時の既定値として `ROCK_EXTERNAL_AI_ENABLED=true` を設定します（WebUI設定が優先）。MCP評価時のみ `ROCK_MCP_ENABLED=true`。プロバイダー接続・アシスタント有効化のテナント設定は従来どおり別途必要です。
- AIアシスタントの応答は完成するまで一括で送信され、全体の制限時間は既定で最長360秒です。リバースプロキシの読み取り（無通信）タイムアウトを `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS` より長く設定してください。プロキシ側で先に切断されると、Rockは上流呼び出しも中断するため高いEffortの回答を取得できません。
- `ROCK_ADMIN_URL`（所有者接続）は**実行時プロセスには渡さない**のが基本です。`pnpm db:migrate` / `pnpm db:setup` を実行する移行ジョブだけが持ちます。
- 初回のみ、所有者ロールに `CREATEROLE` 相当の権限が必要です（`rock_app` ロールの作成・パスワード同期のため）。2回目以降のアプリ起動には不要です。
- `ROCK_APP_PASSWORD` をローテーションする場合は、新しい値で `pnpm db:migrate` を実行して `rock_app` のパスワードを同期してから、新しい値でアプリを再起動します。旧パスワードのアプリを残さないよう、ローリングではなく一時停止を推奨します。
- アプリのヘルスチェックは `GET /api/healthz` が `200 {"ok":true,"db":"ok",...}` を返すこと。ロードバランサー/監視からこの URL を監視し、`503` やタイムアウトで通知します。
- **外部通知の滞留・結果不明行（`sending` / `unknown`）の照合**：プロセス停止や送信成功後の DB 更新障害で `sending` に残った行は、300秒経過後に自動処理が `status='unknown'`（`last_error_code='STALE_SENDING_RECOVERED'`）へ収束させます。自動再送は行わないため、運用者は `rock.notification_delivery` の `status in ('unknown', 'failed')` を確認し、SMTP/Slack 側の到達有無を照合してください。
- SIGINT/SIGTERM で HTTP サーバーを閉じ、ワーカー（`pg-boss` / `interval` ともに実行中ジョブ完了を期限付き待機）を停止してから DB プールを閉じます。強制終了しないでください。

## 3. スキーマ移行の運用

```bash
# 既存DBに未適用の移行だけを適用（データ保持）
pnpm db:migrate
# setup も既存DBでは移行のみ（新規DBではベースライン+合成データ+全移行）
pnpm db:setup
```

- リリース済みの移行ファイルは**編集しない**でください。チェックサム不一致で `pnpm db:migrate` が停止します。変更は新しい番号のファイルで追加します。
- 新規DBは `schema.sql`（001）→ `002_contact_timestamps` → `003_least_privilege_rls_audit` → … → 最新の番号付き移行（移行 `056_contact_reports_to` 時点）の順に適用されます。
- デプロイ手順は「移行ジョブ（所有者）→ ヘルスチェック → 新コードのアプリ起動」の順。移行は前方互換（旧アプリでも動く追加変更）を原則とします。
- 移行履歴は `select version, checksum, applied_at from rock.schema_migration order by version;` で確認できます（所有者接続）。
- **商談経緯要約試行（`rock.deal_summary_verification`）の削除・完了確認手順**：試行終了（`stage='ended'`）時に `delete_after = ended_at + 30 days` が自動設定されます。PO の明示指示後、所有者接続で対象試行の検証行を削除し `select count(*) from rock.deal_summary_verification where tenant_id = '<tenant-uuid>' and trial_id = '<trial-id>';` が `0` 件であることを確認して運用記録に日時・実行者・残存件数を残します。使い捨て DB 全体を廃棄する場合は、廃棄コマンド実行日時・対象 DB 名・DB 一覧から消えたことの確認結果を完了証跡として記録します。段階進行 CLI（`deal-summary-trial:advance-stage`）は評価報告参照・データセット版・選定モデル・評価実行者・独立 3 回合格指定・PO 承認参照の機械的な一致と DB 状態を検査し、外部保存された評価報告書本文の内容妥当性と PO 意思決定の真正性は運用者および PO が確認します。
- 新規テーブルを追加・変更・廃止する場合は、[docs/data-ownership.md](data-ownership.md) の更新手順（第7章）に従い、全テーブル分類・RLS 有無・総件数・検証ベースラインを同じ PR で更新します。

## 4. バックアップと復元

### 4.1 バックアップ

- **添付ファイル本体（S3 互換ストレージ）**：`scripts/backup.sh` は PostgreSQL のみを対象とします。添付ファイルを利用する環境では、バケットのバージョニング／レプリケーション（または定期同期）を別途実施し、復元後は `rock.attachment`（`status='ready'`）の `storage_key` とサイズ・SHA-256 を対象バケットと照合してください。論理削除済み（`status='deleted'`）かつ物理削除に失敗した孤立キーは運用ログ `attachment.delete_storage` で確認・清掃してください。

```bash
./scripts/backup.sh
```

- `pg_dump -Fc` のカスタム形式で `.local/backups/rock_mvp-<UTC時刻>.dump` と `.sha256` を作成します。`ROCK_BACKUP_DIR` で保存先、`ROCK_BACKUP_KEEP` で保持件数（既定14）を変更できます。
- **オフサイト保管**は別途設定してください（例: 生成ファイルを暗号化してオブジェクトストレージへ日次転送）。このローカルスクリプトだけでは、ホスト障害時にバックアップを失います。
- パイロット開始時の推奨値: **RPO 24時間 / RTO 4時間**。日次バックアップを別世代・別ロケーションに保管し、月1回は復元訓練を実施します。実際の目標、バックアップの間隔、保管場所、訓練の頻度は、Rockを導入する組織が、自組織の規程に合わせて決めます。

### 4.2 復元（訓練・災害復旧）

```bash
# 安全な訓練: 存在しない検証用DBへ復元し、元の本番DBには触れない
./scripts/restore.sh .local/backups/rock_mvp-YYYYMMDDTHHMMSSZ.dump rock_mvp_test_restore_check

# 本番DBを上書きする場合のみ（破壊的。MSを止めてから）
ROCK_RESTORE_FORCE=1 ./scripts/restore.sh .local/backups/rock_mvp-YYYYMMDDTHHMMSSZ.dump rock_mvp
```

- 復元先は `rock_mvp` または `rock_mvp_test_<slug>` のみ許可。既存 DB は `ROCK_RESTORE_FORCE=1` なしでは上書き拒否します。
- `.sha256` があれば復元前に検証します。復元後は `pg_restore --exit-on-error` で失敗を検出し、`pnpm db:migrate` 相当で最新移行を適用・チェックサム確認し、件数を表示します。
- ダンプにはロール定義自体は含まれないため、`rock_app` ロールが無ければ作成します。`ROCK_APP_PASSWORD` を渡して実行してください。
- 復元訓練後は検証用DBを削除し、実データがテスト用DBに残らないようにします。
- **調査・突合CLI（WP6）**：`ROCK_DB=<対象DB名> pnpm --filter @rock/server proposals:investigate -- --tenant-id <UUID> --requested-by <申請者UUID> --approval-ref PO-INV-YYYYMMDD-NN --target-id <提案UUID> --expires-at <ISO8601>`. `--expires-at`は未来かつ最長72時間。承認番号の日付は未来日不可。同じ承認番号は初回の閲覧監査で対象提案・期限に固定され、期限延長や別提案への転用はできません。UUID引数は小文字へ正規化されます。CLIは申請者本人の操作であることを証明できないため、運用で申請者本人が実行し監査の`actor_id`と照合してください。監査を先に記録できなければ何も表示しません。**出力はADR 2.10に従い、提案値・基準値・適用記録・対象2項目（`next_step`・`next_step_due_date`）の現在値`currentValues`・関連履歴`historyEvents`（適用者/適用時刻が一致する`next_step`のIDと種別のみ）・監査ID`auditEventIds`・作成タスクIDに限定され、金額・上長メモ・連絡先・履歴の旧新値・全商談行は含みません。** 突合は `pnpm --filter @rock/server proposals:reconcile -- --tenant-id <UUID>`（`ROCK_DB`必須・読み取り専用・全クエリを単一のrepeatable-readトランザクションで実行）。`discrepancies`（error）があれば`ok:false`・終了コード2、`infos`は正当なタスク事後編集（名前変更・付け替え・アーカイブ）で終了コード0です。
- **提案3表を復元した後は、保持期限を過ぎた終端提案のペイロードが復元された状態に戻ります。本番復旧でバックアップから復元した場合は、サービス公開前に `ROCK_DB=<対象DB名> pnpm --filter @rock/server proposals:purge -- --tenant-id <テナントUUID> --actor-id <管理者UUID>` を再実行し、期限切れ処理とパージをやり直して墓標・監査・適用記録を壊さずにペイロードを再削除してください（§4.2・F6・ADR 2.10・WP6で自動化を検討）。**
- 2026-12-23 にローカルで「バックアップ→件数一致（商談54・取引先18・利用者9・最新移行003）の復元」を実施済みです。

## 5. セキュリティ上の保証と残リスク

### 外向き通信の棚卸し（Issue #9）

| 経路 | 実装箇所 | 接続時DNS検証（IPピン止め） | リダイレクト処理 | 許可リスト環境変数 |
|---|---|---|---|---|
| Webhook 配信 | `apps/server/src/modules/webhooks.ts` | `safeRequest`（全環境で非パブリックIP拒否） | 3xx即時破棄・拒否（`WEBHOOK_REDIRECT_REJECTED`） | `ROCK_WEBHOOK_ALLOWED_HOSTS`（非本番の明示loopbackのみ例外） |
| AI ゲートウェイ（LiteLLM管理・プロバイダー登録） | `apps/server/src/modules/ai-gateway.ts` | `safeRequest` | 3xx即時破棄・拒否（502） | `ROCK_AI_ALLOWED_HOSTS`（非本番の明示loopbackのみ例外） |
| AI アシスタント／プロバイダー推論 | `apps/server/src/modules/ai-assistant.ts` | `safeRequest` | 3xx即時破棄・拒否（502） | `ROCK_AI_ALLOWED_HOSTS`（非本番の明示loopbackのみ例外） |
| OIDC IdP（Discovery / Token / JWKS） | `apps/server/src/modules/auth.ts`（`buildOidcSafeFetch`） | `safeRequest`（`openid-client` `customFetch`） | 3xx即時破棄・拒否 | 固定 `ROCK_OIDC_ISSUER` ホスト + `ROCK_OIDC_ALLOWED_HOSTS` |
| 外部監視・アラート通知 | `apps/server/src/monitor.ts`（`monitor-cli.ts`） | `safeRequest`（全環境で非パブリックIP拒否） | 3xx即時破棄・拒否 | `ROCK_MONITOR_ALLOWED_HOSTS`（非本番の明示loopbackのみ例外） |
| 外部通知 Webhook（Slack） | `apps/server/src/external-notifications.ts` | `safeRequest`（全環境で非パブリックIP拒否） | 3xx即時破棄・拒否 | `ROCK_NOTIFICATION_ALLOWED_HOSTS`（非本番の明示loopbackのみ例外） |
| SAML IdP | `apps/server/src/modules/auth.ts` | ブラウザリダイレクトのみ（サーバー発外向きHTTPなし） | — | — |
| Draflow ワークフロー実行 | `apps/server/src/draflow.ts` | インプロセス実行（SQLite台帳） | — | — |
| PostgreSQL | `packages/db/src` | 運用設定のDB接続URL（`ROCK_APP_URL` / `ROCK_ADMIN_URL`） | — | — |

**今回の DB 層で強化された保証**

- 通常の HTTP リクエストは所有者・スーパーユーザーではなく `rock_app` で実行され、テナント RLS の対象表は他テナントの行を参照・更新できない。
- リクエストのテナントコンテキストがない場合、RLS 対象表は0行になる（フェイルクローズ）。SCIM は Bearer トークンから解決したテナントに固定される。
- `audit_event` は追記専用（アプリロールの権限剥奪＋トリガーで所有者の変更も拒否）。

**残るリスク・未実施（実顧客データ投入前に判断）**

- RLS 対象外のディレクトリ表（`tenant` / `sales_role` / `app_user`）は、アプリ層のテナント条件に依存する。SQL インジェクション等で DB 接続を奪われた場合の追加の壁にはならない。
- 実行時の `rock_app` パスワード管理、TLS 証明書、リバースプロキシ、ネットワーク分離、WAF、秘密管理は本リポジトリ外。クラウド環境での実地検証は未実施。
- GitHub Actions 実機・実 IdP（Entra ID / Okta 本番テナント）での SSO 通し確認、OIDC/SAML の本番ブラウザ E2E は未実施。
- 監視・通知のコード基盤（`GET /api/ops/monitor`・外部監視 CLI `pnpm monitor`）と対応手順（第6章）は実装済みだが、ログ集約・オフサイトバックアップの自動化、クラウド側のスケジューラ配備、および本番運用担当者への実地到達確認は未実施（実データ投入前に完了すること）。p95 等の業務パフォーマンス計測は未実装。
- Rock の DB 権限変更と読み取りの直列化（固定 epoch 方式）はアプリ層のまま。RLS はテナント境界であり、同一テナント内のロール間の整合性は保証しない。
- 動的共有・項目グループ権限・マルチテナント共有 SaaS は対象外。1 顧客 1 環境を前提とする。

- **取引先・担当者参照の行ロックと `LOCK_CONFLICT` 応答・過去取り残し点検**：取引先・担当者への参照を作成する主な書込経路では、参照先の未アーカイブ行に `FOR KEY SHARE` ロックを取ってから書き込みます（見積からの契約作成・契約更新でも、対象取引先がアーカイブ済みの場合は `422` で拒否）。CSV 取込の確定時は 500 件単位の分割登録より前に、その要求内の対象取引先を ID 順でまとめてロックし、アーカイブ済みの行のみエラーとします。重複統合（`POST /api/duplicates/merge`）は `lock_timeout = 3000ms` を設定し、取引先統合では商談→担当者の順に ID 順ロックの上で更新します。指定した書込経路（商談・取引先・担当者・関係者・契約作成/更新・導入資産作成・ケース作成/更新・タスク作成/更新/復元・リード変換・添付登録の DB 書込・カスタムレコード作成/更新・取引先/担当者/商談の CSV 確定・重複統合・一括引き継ぎ・Public API v1 の新規冪等予約成立後の業務書込）で PostgreSQL のデッドロック（`40P01`）またはロック待ちタイムアウト（`55P03`）が発生した場合は、`409` / `LOCK_CONFLICT`（`errorId` と元の SQLSTATE をログ記録）を返します（`57014` や上記以外の経路は従来どおり）。ID は値として大文字・小文字を区別せず比較します（統合済みレコードの復元拒否を含む）。過去の統合で取り残された参照を件数確認するための読み取り専用 CLI として `ROCK_DB=<DB名> pnpm --filter @rock/server merge:inspect-orphans [--write-snapshot <path>] [--compare-with <baseline>]` を提供します（テナントごとにトランザクションと `rock.tenant_id` を検証し、未完了・接続先違い・テナント範囲違いでは `verified: false`・非ゼロ終了）。
- **商談関係者 API の競合制御（`contactRolesToken`）**：`GET /api/deals/:id/contacts` は商談を編集できる利用者にのみ、商談単位の競合確認トークン `contactRolesToken`（`rock.deal.contact_roles_token`）を返します（閲覧のみの利用者・動的権限で `Deal.update` 拒否の利用者、および通常の商談 DTO / Public API / MCP / AI / 監査 / イベントには出しません）。`POST /api/deals/:id/contacts`（新規登録専用、登録済みは `409 CONTACT_ROLE_EXISTS`）、`PATCH /api/deals/:id/contacts/:contactId`（省略項目は維持）、`DELETE /api/deals/:id/contacts/:contactId`（JSON 本文必須、本文なし・空白のみは `422`、壊れた JSON は `400`、`Content-Type` に依らず JSON 解析）はすべて `contactRolesToken` が必須です。判定順は「（壊れた JSON の `400` を除き）商談の閲覧/更新権限 → 入力形式・未知キー・トークン検証 → 担当者の可視性 → トークン比較（不一致は `409 STALE_CONTACT_ROLES`）→ 重複/存在確認」です。成功時および連絡先統合で関係者の行が移動・統合された商談のみ `contact_roles_token` を新しい乱数に更新し、商談の `version` / `updated_at` / `touched_at` は関係者の変更を理由には進めません。初回切り替え時は新旧混在を防ぎ、「旧版と関連書込処理を停止 → 実行中トランザクションの完了確認 → 移行 `054` 適用 → 新版起動」の順で切り替えてください。この変更より前の版へ一時的に戻して再び新しい版へ切り替える場合は、古い版がトークンを更新しないため、全商談の `contact_roles_token` を新しい乱数へ置き換えてから再開してください。
- **匿名化済み担当者の CHECK 制約（移行 `055_contact_anonymized_check`）**：移行 `055` はデータを削除・変更せず、①トランザクション分離レベルが `read committed` かつ `row_security_active('rock.contact')` / `row_security_active('rock.deal_contact_role')` が無効であること、②`NOWAIT` で `deal_contact_role`（SHARE）→ `contact`（ACCESS EXCLUSIVE）のロックを取得し、全テナント（クロステナント不整合行を含む）で匿名化済み担当者の再入力行および関係者のメモ・主担当指定の残りが `0` 件であること（1 件でも残存すれば件数のみを例外に含めて同時適用中の他移行ごと全体を取り消し）、③`rock.contact` への NULL 安全な CHECK 制約 `contact_anonymized_invariants`（`name = '匿名化済み担当者'`・`title`/`department`/`email`/`phone`/`mobile = ''`・`custom = '{}'`・`is_primary = false`）の追加を 1 つの移行トランザクションで実行します。**DB 制約が防がない範囲**：`anonymized_at` を NULL に戻す操作および `rock.deal_contact_role` へのメモ・主担当指定の再入力は CHECK 制約の対象外であり、API 層の検証で防ぎます。適用手順は「①旧版と関連書込処理を停止し、実行中トランザクションの完了を確認 → ②アプリ接続で `ROCK_DB=<DB名> pnpm --filter @rock/server contacts:inspect-anonymized -- --all-tenants` の `verified: true`・全件 `0` を確認 → ③所有者接続で `ROCK_DB=<DB名> pnpm --filter @rock/db migrate -- --print-identity` の出力（`database` / `oid` / `serverAddr` / `serverPort`）が点検出力の `connection.db` と一致することを確認 → ④同じ 4 値を `--expected-db` / `--expected-oid` / `--expected-server-addr` / `--expected-server-port` に渡して移行を実行（不一致時・ロック競合時は変更ゼロで停止） → ⑤移行後にもう一度全テナント点検 `0` 件と制約の存在を確認」とします。移行 `054` 未適用かつ匿名化済み担当者の関係者残存がある環境では、`054` と `055` を同時適用すると全体がロールバックされる一方、再匿名化 CLI は `contact_roles_token` 列を必要とするため、先に `054` までを適用できる検証済みリリースで先行移行 → 点検・承認付き是正・残存 `0` 件確認 → `055` 適用の順で進めてください。また、アプリ点検が `0` 件にもかかわらず `055` が残存件数を検出した場合は、テナント不整合行の可能性があるため移行を停止し、所有者接続でテナント整合性を調査してください。なお、移行コミット後の `ensurePgBossSchema` が失敗しても確定した移行は取り消されないため、適用途中でエラーが出た場合は先に `rock.schema_migration` と制約の確定有無を確認してから復旧してください。
- **担当者の上司参照・人脈マップ API／UI（移行 `056_contact_reports_to`）**：`rock.contact.reports_to_contact_id`（同一取引先の複合 FK `ON UPDATE NO ACTION NOT DEFERRABLE`、自己参照 CHECK、部分インデックス）を追加し、`contact_anonymized_invariants` に `reports_to_contact_id IS NULL` を加えます。変更は `PUT /api/contacts/:id/reports-to`（`version` と `reportsToContactId` 必須）のみで行い、通常の担当者作成・更新 API では受け付けません。読取は `GET /api/accounts/:id/relation-map`（任意の `?dealId=`）および `GET /api/deals/:id/relation-map` に限定し、通常 API・Public API・MCP（`get_current_user` の `contactUpdateFields` 含む）・AI・一般 CSV/Excel・検索・outbox・Webhook・自動化・商談履歴には出しません。取引先詳細・商談詳細の「人脈マップ」タブは外部ライブラリ・外部通信なしの SVG/HTML 描画とキーボード・読み上げ対応の一覧テーブルを提供し、商談選択による役割重ね合わせ・他社関係者の別枠表示・`contactRolesToken` を用いた登録/編集/削除（`409 STALE_CONTACT_ROLES` / `CONTACT_ROLE_EXISTS` 時の入力保持・再読込［ただし対象が匿名化・不可視化・編集不可になった場合は入力を破棄して編集欄を閉じる］、`409 LOCK_CONFLICT` 時の入力保持・再試行案内［自動再読込なし］、直接 `403` / `404` / `422`（`CONTACT_ANONYMIZED` / `FIELD_NOT_ALLOWED`）時の対象ドラフト破棄・旧表示無効化・再同期（`INVALID_REPORTS_TO` 等の通常入力検証失敗は入力を保持）、一時的な読込失敗時の再試行ボタン）に対応します。監査には `fields: ['reports_to_contact_id']` のみ記録し、旧値・新値・付け替え件数は残しません。設定不可の全理由（存在しない・不可視・別取引先・アーカイブ・匿名化済み候補・自己参照・循環・20 段超）は同一の `422 INVALID_REPORTS_TO` を返し、見えない上司に対する `null` 解除は何も変更せず（監査・イベント・`version` 更新なし）未設定解除と同一応答を返します。排他制御はテナント単位の `rock.contact_hierarchy` advisory lock を「取引先統合では `account_hierarchy` の直後」「連絡先統合・保持実行（連絡先を含む場合）・再匿名化 CLI・上司設定では商談/担当者の行ロックより前」に取得し、統合・匿名化時の部下更新では `updated_at` を変更せず `version` のみ進めます。連絡先統合で循環または 20 段超が生じる場合は `422 CONTACT_MERGE_HIERARCHY` で全体を取り消します。`contacts:inspect-anonymized` / `contacts:reanonymize` も `reports_to_contact_id IS NOT NULL` の検出・消去および部下参照の解除に対応します。
- **匿名化済み担当者の保護・保持実行照合・点検/再匿名化 CLI**：匿名化済みの担当者に対する通常編集、関係者の登録・変更、商談の主な担当者/タスク/ケースへの新規設定、リード変換での再利用、添付追加は `422 CONTACT_ANONYMIZED` で拒否します（表示・アーカイブ・復元・一括引き継ぎ・取引先統合による移動・関係者削除・添付閲覧/削除・参照を変えない編集［ID は大小文字を区別せず比較］・タスク復元は継続可能）。タスクで担当者を新しく設定する際は、割当先と操作者の両方から可視かつ未アーカイブであることを先に検査します（不可視・アーカイブ済みの場合は従来どおり `422`、その後に `CONTACT_ANONYMIZED`）。商談のステージ変更時は、変更しない主な担当者であっても `FOR KEY SHARE` ロックのみ取得して保持処理との競合を防ぎます（不可視・アーカイブ・匿名化を理由に拒否しません）。`GET /api/retention` は同じ実行でアーカイブされる完了商談を除いた `preview.contactsWithDeals` を返し、`POST /api/retention/run` は `kinds` 必須とし、連絡先を含む実行では `confirmedKinds`（集合一致）・`confirmedPolicy`（4 項目一致）・`confirmedContacts`（上限照合）を照合して不一致時に `409 RETENTION_CONFLICT` で全体を取り消します（ロック競合は `409 LOCK_CONFLICT`）。保持実行では対象担当者の関係者メモと主担当指定を消去し（役割は保持）、実際に変わった商談のみ `contact_roles_token` を更新します。画面用担当者 API は `anonymized` フラグを返しますが、Public API / MCP の応答は変えません。点検および承認付き再匿名化には `ROCK_DB=<DB名> pnpm --filter @rock/server contacts:inspect-anonymized [--tenant-id <uuid> | --all-tenants]` および `ROCK_DB=<DB名> pnpm --filter @rock/server contacts:reanonymize --tenant-id <uuid> --actor-id <uuid> --approval-id <id> --expected-host <host> --expected-port <port> --expected-db <db> --fingerprint <sha256> --reason <pre_pr_c_remediation|post_incident_remediation> [--apply]` を提供します（既定は確認のみ、`synthetic-only` 環境限定、各トランザクションで接続先とテナント設定を再検証し不一致時は無書込停止［失敗監査も記録しない］、ロック後の管理者権限・宣言・識別子再検証、更新集合完全一致と残 0 件確認、失敗監査は `--apply` 時のみ別トランザクション記録。`--approval-id` は形式検証と監査記録の紐付け用途であり、承認の有効性そのものは CLI 側で判定しないため実行直前に運用記録で確認してください）。匿名化禁止より前の版へ一時的に戻した場合は、識別子が同じでもそれまでの承認をすべて無効扱いとし、再切り替え後に点検と承認からやり直してください。

### 外部LLM等へのデータ送出（ADR-0006、2026-12-24制定）

- 2026-12-24のPO判断B（方針改訂）により、非公開の設計記録（ADR-0006）を正本として制定した。外部LLM（AIゲートウェイ、LiteLLM経由の外部プロバイダー、外部埋め込み等）、MCP／APIトークン経由の外部クライアント、AIサービス宛てWebhookへのデータ送出は**デフォルト拒否**とし、承認済みルート・Purpose・データ区分・テナント有効化・DLP・送信前監査・上限・緊急停止を条件とする。
- **実データ投入前の必須条件（外部LLMを使わない場合も必要）**：Rock内の環境単位外部送信スイッチ（実データ環境は既定OFF、未宣言環境は実データ扱い、起動時・投入時に検証）と、実データ環境でのMCPトークン発行・`/api/mcp`無効化を実装・検証する。加えて登録済みWebhookの宛先を棚卸しし、AIサービス宛てがないことを確認する。
- **実データで外部LLMを使う前の受入条件**：承認済みルート台帳（契約主体・組織／プロジェクト・キー識別子・上流・URL・モデル・リージョン・保持条件）、経路の `local / external / unknown` 判定（unknownは外部扱い）、Purpose別allow-list、local-only（上長メモ本体・履歴、`contact`／`custom`／`management_note`履歴、Contact／Lead等）の除外、段階1の構造化allow-list、DLP、送信前監査（書けなければ送らない）、Rock内で完結する緊急停止、ユーザー別・テナント別の回数／トークン上限、会話履歴の束縛。段階1はP-AI-01・構造化項目・承認済み直接ルート1本に限定し、自由記述・要約・下書きは段階2の評価・残余リスク承認後。
- **実装済み（Issue #1/#2、2026-12-24／Issue #12、2026-12-27）**：環境データモードの判定（未宣言・不正・期限切れは実データ扱い）、合成データ専用宣言（承認者・用途・有効期限）、環境単位の外部送信スイッチ（既定OFF。管理者限定WebUIトグルとDB永続化、環境変数は未設定時の既定値）、Rock DBに永続化する環境単位の緊急停止・再開と監査、AIモデル呼び出し前のゲート（LiteLLM経由・プロバイダー直結・実行中ループの次呼び出し前）、実データ環境・スイッチOFF・緊急停止中のMCPトークン発行および `/api/mcp` の拒否と拒否監査、およびMCPの成功した `tools/call` 返却前（応答を求めない通知を含む）とAIアシスタント送信前（初回・ツール結果再送信・再実行・接続先切替の各回、Chat Completions・Responses API 両経路）の fail-closed 事前監査（操作者・対象［累積・今回分・集計/明細件数を分離］・目的［MCPは定義済みツール名または `unknown`、AIは `initial_prompt` / `tool_results`］・送信先［任意のヘッダー全文・トークン名・プロバイダーラベル・上流応答モデル名は記録せず］の4項目を短い独立トランザクションで確定し、書けなければ返却・送信せず `503 AUDIT_WRITE_FAILED` を返す）を実装した。
- **AIアシスタント・MCPの履歴除外と切り替え・ロールバック手順**：AIアシスタントの `get_deal_details` と MCP の `get_deal` は、商談履歴のうち `contact`・`custom`・`management_note` の3種類を件数上限の前にSQLで常に除外します（MCPが返す現在のカスタム項目値と権限保持者への現在の上長メモ、画面・タイムライン・Public APIの履歴は従来どおり）。また `POST /api/ai-assistant/chat` は `historyVersion: 2` が厳密に一致しない要求では最新の質問1件だけをモデルへ送り、`x-opencode-session` も引き継ぎません。切り替え後は、開いたままのAIアシスタント画面を読み直すよう利用者に案内してください。この変更より前の版へ戻す作業は、**AIアシスタント（管理者設定で無効化）と MCP（`ROCK_MCP_ENABLED=false`）の両方を止めている間だけ**実施し、再開は除外が入った版のみが稼働していることを確認してから行ってください（両方を止める → 停止を確認 → 戻す → 除外を含む版へ切り替える → 稼働版を確認 → 再開）。
- **未実装（実データ外部利用の受入条件）**：承認済みルート台帳（契約主体・キー・上流・保持/ZDR）、経路のローカル／外部判定（現行は全経路を `unknown` として扱う）、Purpose別allow-list、local-only除外・利用者氏名の除去、DLP、ユーザー別・テナント別の回数／トークン上限と概算費用記録、会話履歴バインディング、AI宛てWebhookの承認制、プロンプトインジェクション回帰試験。実データ環境では環境設定でも外部AI・MCPを有効化できない。現行のAIアシスタントは管理者が設定したプロバイダーへ質問文と閲覧可能なCRMデータを送信し、プロバイダー直結の利用量はLiteLLM集計外である。**受入条件を満たすまで実顧客データを外部LLM等へ送信しないこと。** 詳細は [SECURITY.md](../SECURITY.md)、[docs/oss-integration.md](oss-integration.md) 第30章、およびADR-0006を参照。

## 6. 監視・アラート・障害対応手順（Issue #10）

### 6.1 構成（Rock 本体停止時の検知）

- **位置づけ**：外部監視 CLI（`pnpm monitor`）は任意で使える見本です。本番の監視と通知には、導入組織が選ぶ外部の監視ツールを使い、`GET /api/healthz` と `GET /api/ops/monitor` を読み取ります。
- 外部監視 CLI（`apps/server/src/monitor-cli.ts`、`pnpm monitor`）は Rock HTTP サーバーとは**別プロセス・別ホスト**（cron / systemd timer / 外部スケジューラ）で実行します。
- Rock 本体が停止・応答不能・DB 切断になっても、`GET /api/healthz` 失敗を検知して `service_down` 通知を送信できます。
- 稼働中は続けて `GET /api/ops/monitor`（`ROCK_MONITOR_TOKEN` Bearer 認証必須）から**数値集計のみ**を取得し、エラー増加と配送滞留を判定します。
- 通知ペイロードは `schemaVersion` / `service` / `environment` / `event`（`alert` | `resolved` | `test`）/ `severity` / `alertKey` / `summary` / `ownerRole` / `observedAt` / `metrics`（数値のみ）に限定され、業務データ・個人情報・レコードID・URL・エラー全文を含みません。`ownerRole` もメールアドレス形式（`@` を含む値）を拒否します。

### 6.2 監視項目・既定しきい値・通知先担当ロール

| `alertKey` | 重要度 | 既定しきい値（環境変数で上書き可） | 通知先担当ロール（既定） |
|---|---|---|---|
| `service_down` | `critical` | `/api/healthz` または `/api/ops/monitor` が非 2xx / 接続不能 / タイムアウト | `ROCK_MONITOR_OWNER_ROLE`（`ops-primary`） |
| `error_spike` | `warning`（監査書込失敗時は `critical`） | 直近 `300` 秒（`ROCK_MONITOR_ERROR_WINDOW_SECONDS`）の HTTP 5xx が `5` 件以上（`ROCK_MONITOR_ERROR_5XX_THRESHOLD`）、または `deniedAuditWriteFailures > 0`（拒否監査・事前開示監査の書込失敗を含む） | 同上 |
| `webhook_backlog` | `warning` | 有効宛先（`active = true`）の未完了 `10` 件以上（`ROCK_MONITOR_WEBHOOK_PENDING_THRESHOLD`）、作成から `300` 秒超の未完了あり（`ROCK_MONITOR_WEBHOOK_STALE_SECONDS`）、または直近の恒久失敗 `1` 件以上（`ROCK_MONITOR_WEBHOOK_FAILED_THRESHOLD`） | 同上 |
| `draflow_backlog` | `warning`（競合時は `critical`） | 未完了（`pending`/`unknown`）`1` 件以上（`ROCK_MONITOR_DRAFLOW_OPEN_THRESHOLD`）、作成から `300` 秒超あり（`ROCK_MONITOR_DRAFLOW_STALE_SECONDS`）、`unknown` あり、または `DRAFLOW_DECISION_CONFLICT` あり | 同上 |
| `outbox_backlog` | `warning` | 未処理 `20` 件以上（`ROCK_MONITOR_OUTBOX_PENDING_THRESHOLD`）、または作成から `300` 秒超あり（`ROCK_MONITOR_OUTBOX_STALE_SECONDS`） | 同上 |

- 再通知クールダウンは既定 `900` 秒（`ROCK_MONITOR_COOLDOWN_SECONDS`）。状態解消時は `event: "resolved"` を送信します。

### 6.3 本番投入前の到達確認

```bash
# 試験通知を送信（運用担当者が実際に受信できることを本番開始前に確認）
pnpm monitor -- --test-alert

# 単発チェック（終了コード: 0=正常, 2=有効なアラートあり［クールダウン中の未送信アラートを含む］, 1=設定/送信エラー）
pnpm monitor -- --once --state-file .local/monitor/state.json
```

### 6.4 通知受信後の対応手順

1. **`service_down`（`critical`）**: プロセス稼働状態・リバースプロキシ・PostgreSQL 接続を確認。起動時エラー（設定不備・ロール検証失敗）はログを確認し、復旧後は `pnpm monitor -- --once` で `resolved` 通知を確認。
2. **`error_spike`（`warning` / `critical`）**: サーバーログの `[rock-error]` と `[rock-audit-alert]` を `errorId` で追跡。`deniedAuditWriteFailures > 0` の場合は監査テーブル／DB 容量・権限障害として最優先で切り分け、必要時は外部AI・MCP の緊急停止を検討。
3. **`webhook_backlog`（`warning`）**: 管理者画面または `GET /api/webhooks/:id/deliveries` で `WEBHOOK_DESTINATION_BLOCKED` / `WEBHOOK_REDIRECT_REJECTED` / `WEBHOOK_TIMEOUT` を確認。相手先障害か設定ミスかを切り分け、不要な宛先は無効化。
4. **`draflow_backlog`（`warning` / `critical`）**: `GET /api/approvals/deliveries`（上長以上）で `pending` / `unknown` / `DRAFLOW_DECISION_CONFLICT` を確認。`pending` は復旧後に `POST /api/approvals/deliveries/:id/retry` で再試行し、`DRAFLOW_DECISION_CONFLICT` は Rock の `quote_approval`（正本）と Draflow 台帳を運用担当者が手動照合する。
5. **`outbox_backlog`（`warning`）**: インプロセスワーカー（`ROCK_OUTBOX_INTERVAL_MS`）の停止・例外ログ（`outbox.worker`）と DB ロック状況を確認。プロセス再起動後に滞留件数が減少することを確認。

### 6.5 運用体制の様式（C-12b・未記入テンプレート）

> [!important]
> 配る製品では本様式に個人名・連絡先をコミットしません。導入組織が非公開の場所（アプリ停止中でも読める場所）に複製・記入して保管してください。

| 項目 | 記入欄（導入組織が非公開で記入） |
|---|---|
| 運用担当者（一次対応） | （未記入） |
| 代理担当者（置かない場合はその扱い） | （未記入） |
| 復旧・再開を判断する責任者 | （未記入） |
| 利用者への窓口・案内担当 | （未記入） |
| 連絡先の保管場所 | （未記入） |
| アプリ停止時の連絡手段 | （未記入） |
| 対応時間・エスカレーション基準 | （未記入） |

### 6.6 外部監視ツールの設定例（C-12c）

`/api/ops/monitor` は数値集計および `workers.{outbox,webhook,notification}LastSuccessAt`（各ワーカー最終正常完了時刻 ISO-8601 または `null`）のみを返します。

```bash
# 1. 死活・DB 接続確認（認証不要、30〜60秒間隔）
curl -fsS --max-time 5 https://rock.example.jp/api/healthz

# 2. 集計指標・ワーカー鮮度取得（ROCK_MONITOR_TOKEN は監視ツールのシークレットから注入）
curl -fsS --max-time 10 \
  -H "Authorization: Bearer ${ROCK_MONITOR_TOKEN}" \
  "https://rock.example.jp/api/ops/monitor?windowSeconds=300"
```

- 推奨アラート条件：`/api/healthz` 非 2xx、`errors.deniedAuditWriteFailures > 0`（critical）、`errors.http5xx >= 5`（warning）、`webhook.pendingCount + webhook.processingCount >= 10` または `stalePendingCount > 0`、`draflow.conflictCount > 0`（critical）、`outbox.pendingCount >= 20`、`workers.*LastSuccessAt` が稼働中に `ROCK_OUTBOX_INTERVAL_MS * 4` 以上更新されない場合。
- Uptime Kuma / Datadog / CloudWatch Synthetics / Grafana Synthetic Monitoring 等から上記 2 エンドポイントを監視し、通知重複抑制・エスカレーションは監視ツール側で設定してください（`pnpm monitor` は任意の見本 CLI）。

## 7. Step 1a 機能（商談チーム・共有ルール・パイプライン設定・定型レポート）の権限と運用手順

### 7.1 役割別の操作可否

| 機能・画面 | 営業担当（rep） | 上長（manager） | 管理者（admin） |
|---|---|---|---|
| 商談チームの参照（`DealDrawer`） | 閲覧可能な商談のみ | 閲覧可能な商談のみ | 全商談 |
| 商談チームの追加・削除 | 自分が担当する商談のみ | 自分・配下担当者の商談 | 全商談 |
| 共有ルール管理（`設定 → 共有ルール`） | 不可（403） | 配下担当者を対象元とするルールのみ作成・参照・更新・削除 | 全社ルール・全ルール管理可 |
| パイプライン・ステージ設定（`設定 → パイプライン設定`） | 不可（403） | 作成・編集・既定変更・アーカイブ可 | 同左 |
| 定型レポート実行・個人保存（`分析・レビュー → 定型レポート`） | 可（閲覧範囲＋金額権限に限定） | 可 | 可 |
| 定型レポートのチーム共有保存 | 不可（403） | 可 | 可 |

### 7.2 運用手順

1. **共有ルール無効化・商談チーム外し時の即時反映確認**:
   - SQL 共通述語（`apps/server/src/access.ts`）が唯一の正本であり、二次投影キャッシュはありません（OpenFGA は Step 0 で撤去済み）。
   - 他に担当者階層や別の共有経路による閲覧権限がない場合、`設定 → 共有ルール` で「停止」または「削除」、あるいは商談詳細の「商談チーム・共有」で「外す」を実行した直後から、対象ユーザーの商談・見積・議事録・タスク・添付・セマンティック集計は即座に 404 / 除外へ切り替わります。
   - 共有されても `management_note`（上長メモ）等の項目権限は AccessKit により引き続き遮断されます。
2. **パイプライン設定で使用中ステージを除外しようとした場合（`409 STAGE_IN_USE`）**:
   - 既存（未アーカイブ）の商談が使用しているステージキーを無効化して保存すると、サーバーは `409 STAGE_IN_USE` と該当ステージ・件数を返して拒否します。
   - 該当パイプラインの商談を別の有効ステージへ移動してから、再度ステージ設定を保存してください。
   - ステージキーは標準 6 種（`contact` / `discovery` / `proposal` / `negotiation` / `won` / `lost`）固定で、`won`（カテゴリ `won`・確率 `100%`）と `lost`（カテゴリ `lost`・確率 `0%`）の区分・確率は変更できません。
3. **定型レポートの可視性・金額権限・定期配信**:
   - 取引先別・業種別・製品別（`quote_lines`）・製品カテゴリ別を含むすべての定型レポートは、`VISIBLE_DEALS`・RLS・AccessKit の金額読取権限を強制します。金額項目（`sum_amount` / `sum_total` / `sum_net_amount` 等）は権限のないロールに対して `403 NO_GRANT` で拒否されます。
   - 定期配信（`scheduleCron`）は未実装のため画面には表示しません。必要な場合は手動再実行または保存済みレポートの「実行」を使用してください。

## 8. 依存 OSS の保守・脆弱性監査（Issue #26）

### 8.1 `nodemailer` `7.0.13` → `11.4.1`

- **更新理由**：7.x 系に残っていた複数の High/Moderate 脆弱性（`addressparser` の DoS・誤解釈系、OAuth2 TLS 検証不備、`raw` オプションによる任意ファイル読取・SSRF 等）を解消。
- **主なメジャー変更点（v8〜v11 公式変更履歴の確認事項）**：
  - Node.js 20 以上必須（Rock 実行環境は Node 20+）。
  - 公式 TypeScript 型定義が本体同梱（v10+）されたため、`@types/nodemailer` を削除。
  - エラーコードの標準化（`NoAuth` → `ENOAUTH`、不正アドレス時の `EENVELOPE`）。
  - v11 の厳密アドレスパースに合わせ、Rock 側（`apps/server/src/external-notifications.ts`）でも `isValidEmailAddress` と `sanitizeEmailSubject` により単一メールアドレス・制御文字除去済みの宛先／差出人／件名のみを渡す。不正な宛先は SMTP 送信前に `skipped`（`EMAIL_RECIPIENT_INVALID`）、不正な `ROCK_SMTP_FROM` は fail-closed（`SMTP_NOT_CONFIGURED`）。
  - 試験用ループバック SMTP サーバー（`apps/server/test/external-notifications.test.ts`）で、正常送信・接続失敗再試行・送信後 DB 障害時の `unknown`（重複送信防止）・不正宛先/差出人拒否を検証済み。

### 8.2 `cel-js` `0.8.2` → `@marcbachmann/cel-js` `8.0.1`

- **選定比較**：
  | 候補 | 保守状況 | ライセンス / 依存 | Rock との適合性 |
  |---|---|---|---|
  | 旧 `cel-js` `0.8.2` | 更新終了（アーカイブ済み） | MIT / `chevrotain -> lodash-es`（High/Moderate 脆弱性あり） | 不適（プロトタイプ参照・入れ子深さ無制限） |
  | `@marcbachmann/cel-js` `8.0.1` | 活発に更新 | MIT / **ランタイム依存ゼロ** / `eval`・`Function` 不使用 | **採用**（既存保存済み CEL 構文との互換性が高く、純 JS でネイティブバイナリ不要、`limits.maxDepth` 等を標準装備） |
  | GoRules ZEN（`@gorules/zen-engine`） | 活発に更新 | MIT / Rust ネイティブバイナリ（N-API）＋別 DSL（JDM/ZEN） | 不採用（既存保存済み CEL 条件式の再設計・移行コストとネイティブ配布負荷が大きい） |
- **安全ガード**：`MAX_CEL_LEN = 500`、`MAX_CEL_DEPTH = 32`、`MAX_CEL_AST_NODES = 200`、リスト/マップ要素数 50、関数引数 16。評価例外は `CEL_EVAL_ERROR`、非 Boolean 結果は `CEL_NON_BOOLEAN` として fail-closed（アクション不実行・後続ルール継続）。保存済みルール互換確認用の `checkAutomationRulesCompatibility()` を実装。
- **旧 `cel-js` `0.8.2` との差異一覧（切替前コーパス実測）**：
  | 項目・式 | 旧 `cel-js` `0.8.2` | 新 `@marcbachmann/cel-js` `8.0.1` | 扱い |
  |---|---|---|---|
  | 数値変数と整数／小数リテラルの演算・比較（`deal.amount + 1`、`deal.amount * 0.9 >= 500000` 等） | JS `number` で成功 | 既定では `int` / `double` の暗黙混在不可 | `deal.amount` / `quote.total` は有限 JS `number`（`double`）のまま保持し、`celEnv.registerOperator()` で `int ⇄ double`（`+`/`-`/`*`/`/`/`%`）と `double % double` を登録して互換維持 |
  | 除算・剰余の小数保持（`deal.amount / 2 > 400000`、`deal.amount % 2 == 1` 等） | JS `number` 除算（`800001 / 2 = 400000.5`） | `bigint` 化すると `int / int` で小数切捨て | 上記の `double` 保持と演算子登録により小数結果を維持（`/ 0`・`% 0` は例外 → `CEL_EVAL_ERROR` で fail-closed） |
  | `startsWith` / `contains` / `endsWith` | `Unknown method` で失敗 | 標準 CEL どおり評価成功 | 互換改善として許容 |
  | `deal.__proto__` / `deal.constructor` | `{}` / `undefined` を返す | `EvaluationError: No such key` で拒否 | セキュリティ改善として fail-closed |
  | 40 段の括弧入れ子 `((((...true...))))` | 評価成功 | `ParseError: Exceeded maxDepth (32)` で拒否 | DoS 対策として 422 拒否 |
  | 未定義キー（`deal.nonexistent == "x"`） | 評価エラー | `EvaluationError: No such key` | 従来どおり fail-closed |

### 8.3 依存脆弱性・ライセンス・`vendor/` 監査ゲート（`pnpm audit:deps`）

- `scripts/audit-deps.mjs` が以下を検査し、1 件でも違反があれば終了コード `1` で失敗します。
  1. `pnpm audit --json` の結果から **Critical / High** を直接依存・間接依存・`vendor/` 由来を含め全件抽出。
  2. `security/audit-waivers.json` に記載のない重大脆弱性、**未来の発見日（UTC 基準 +1 日超）**、**期限切れの項目（該当脆弱性が消えていても不合格）**、SLA 超過（発見日から **Critical 7 日以内 / High 30 日以内**）、理由空欄を拒否。
  3. `vendor/` 配下の全 `SHA256SUMS` 整合性、`.tgz` 内 `node_modules` / `bundledDependencies` 不在、全外部依存・`vendor/**/package.json` の `pnpm-lock.yaml` 登録有無、`apps/web/vendor/nobita/LICENSE` 存在を検証。
  4. `pnpm -r licenses list --prod --json` の全本番依存（間接含む）が `security/license-policy.json` の許可リスト（`MIT` / `MIT-0` / `Apache-2.0` / `BSD*` / `0BSD` / `ISC`）または理由付き例外（フォント `OFL-1.1`、`pako`、`graceful-fs`、`sax`）に適合することを検証（`C-11c`）。
- `exceljs@4.4.0` の間接依存 `unzipper`（High `GHSA-2756-j7rr-9464`）は `pnpm-workspace.yaml` の `overrides: { unzipper: '>=0.12.5' }` で解消済み（現時点の `pnpm audit:deps`：Critical 0 / High 0 / Moderate 1 [`uuid`] / Low 0、waiver 0 件）。

## 9. 承認条件および起動時検証する設定（Issue #38）

起動時の `validateRuntimeConfig()` は、以下の設定が明示されている場合に形式と範囲を厳密に検査し、不正値・空文字があれば起動を停止します（`undefined`＝未設定時のみ既定値を使用）。

| 環境変数 | 既定値（未設定時） | 許容形式・範囲 | 空文字の扱い | 起動後の異常値フォールバック |
|---|---|---|---|---|
| `ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP` | `1000`（10%） | `0〜10000` の半角整数（桁区切り・単位・符号不可） | 起動エラー | `0`（全値引きを要承認にする安全側） |
| `ROCK_TWO_STEP_APPROVAL_AMOUNT` | `50000000`（5,000万円） | `1〜1000000000000` の半角整数（桁区切り・単位・符号不可） | 起動エラー | `0`（要承認の全見積を2段階にする安全側） |
| `ROCK_MIN_GROSS_MARGIN_BP` | 未設定（廃止） | 未設定または `0` のみ許容（商品ごとの `min_unit_price` へ移行済み） | 起動エラー | 起動時検証で非 `0`・空文字を拒否 |
| `ROCK_APPROVAL_ENGINE` | `host` | `host` / `draflow` | 起動エラー | 既定 `host`（ただし2段階が必要な金額を `draflow` で申請した場合は `422 APPROVAL_ENGINE_TWO_STEP_UNSUPPORTED` で拒否し、1段階には落とさない） |
| `ROCK_JOB_RUNNER` | `pgboss` | `pgboss` / `interval` | 起動エラー | 既定 `pgboss` |
| `ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN` | `60` | `1〜10000` の半角整数 | 起動エラー | 既定 `60` |
| `ROCK_OUTBOX_INTERVAL_MS` | `15000` | `1000〜3600000` の半角整数 | 起動エラー | 既定 `15000` |
| `ROCK_DRAFLOW_APPROVAL_QUERY_MS` | `86400000` | `1000〜604800000` の半角整数 | 起動エラー | 既定 `86400000` |
| `ROCK_SMTP_PORT` | `587` | `1〜65535` の半角整数 | 起動エラー | 既定 `587` |
| `PORT` | `8790` | `1〜65535` の半角整数 | 起動エラー | 既定 `8790` |

## 10. API / MCP トークンの名義運用（Issue #37）

- 外部連携・バッチ・MCP エージェント用の API トークンには、**個人の利用者アカウントではなく、連携専用の利用者アカウント（サービス用アカウント）** を名義として割り当てることを推奨します。
- 管理者がほかの利用者名義でトークンを発行すると、名義本人にアプリ内通知が届き、本人は `設定 → 自分名義のAPIトークン` から一覧参照および即時失効が可能です。
- API トークン経由の操作は、公開 API・MCP の成功／拒否ともに `authMethod: "api_token"` と `tokenId` が監査ログに記録されます（トークン平文・SHA-256 ハッシュ・末尾プレフィックスは記録されません）。失効後も `GET /api/audit?tokenId=<UUID>`・`GET /api/audit/export?tokenId=<UUID>`・`GET /api/tokens/:id` から発行者・名義人・スコープ・有効期限を追跡できます。

## 11. Step 2a 機能（顧客・製品マスタ、税率既定値、CSV 移行、チェックリスト）（移行 `042`）

- **顧客マスタ拡張（`rock.account`）**：`account_code`（顧客コード）・`corporate_number`（13桁法人番号、国税庁チェックデジット検証）・`customer_type`・`account_status`・`billing_address`・`payment_terms` を追加。アーカイブされていない同一テナント内の `account_code`（大小文字無視）と `corporate_number` は一意制約で保護され、重複は `409` で拒否されます。
- **製品マスタ UI・既定税率（`rock.product`）**：`設定 → 製品マスタ` から管理者が登録・編集・アーカイブ可能。`default_tax_rate_bp`（0 / 800 / 1000、既存移行データ既定 0・UI 新規登録既定 10%）を備え、見積明細作成時に税率未指定の場合は製品既定税率を引き継ぎます。
- **CSV 移行・名寄せ**：取引先 CSV 取込で上記 6 項目に対応。管理者専用の `POST /api/imports/products` を追加（`manager` / `rep` は `403`＋拒否監査）。名寄せ（`GET /api/duplicates`）は取引先の `corporate_number` および `account_code` 一致も検出します。
- **ステージ別チェックリスト（`rock.deal_checklist_item`）**：パイプライン設定でステージごとにチェック項目を定義し、商談ドロワーから更新可能（閲覧は `READABLE_DEAL_PREDICATE`、更新は `dealForUpdate`＋`Deal.update` 権限＋監査 `deal.checklist_update`）。

## 12. Step 2b 機能（価格表・原価・最低単価承認・ハッシュ版管理）（移行 `043` / `051`）

- **価格表（`rock.price_book` / `rock.price_book_entry`）**：管理者が価格表と製品別適用単価を管理（`GET /api/price-books` は全ロール、`POST` / `PATCH` / `PUT .../entries` は管理者限定＋非管理者拒否監査）。
- **原価・課金周期（`rock.product.cost_price` / `billing_cycle`）**：`cost_price` は Layer-1 権限（`Product.read` / `Quote` DTO）により一般営業（`rep`）および `cost_price` 閲覧制限付きの上長へ非表示とし、閲覧権限保持者のみ返却します。`content_hash`・`policy_version`・`source_quote_hash` も同じく `cost_price` 閲覧権限保持者のみに返却します。
- **値引き承認回避防止・最低単価承認（`min_unit_price`、移行 `051`）**：価格表を適用しても基準定価（`base_list_unit_price`）との差で値引き判定を行い、さらに商品明細ごとに `net_amount < min_unit_price * quantity`（最低単価未設定の商品は `net_amount < gross_amount`）を満たす場合に承認理由 `below_min_price` で承認必須とします。従来の `ROCK_MIN_GROSS_MARGIN_BP` は廃止し、非 `0` 設定時は起動を停止します。原価合計が 1 兆円を超える見積も保存可能とし、`cost_total_overflow = true` として扱います（`cost_total` / `gross_profit` / `gross_margin_bp` は `null`）。
- **ハッシュ v3・受注後の採用見積固定**：価格表・最低単価・課金周期を含めた `hash_version = 3` を導入し（既存の確定済み v1 / v2 見積は後方互換で契約化可能）、商談が `won` の状態では採用見積の変更（`POST /api/quotes/:id/adopt`・`confirm` の `adopt: true`）を `409 DEAL_ALREADY_WON` で拒否します。
- **移行 `051` の適用前確認と移行後運用**：適用前に未確定の承認待ち・承認済み見積の件数を確認します（`select status, count(*) from rock.quote where status in ('pending_approval', 'approved') group by status;`）。移行 `051` は `draft` 見積のみを実行時の `ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP`（未設定時 `1000`）で再計算し、承認待ち・承認済み・確定済みの見積および既存契約は書き換えません。移行ジョブ（`pnpm db:migrate` / `setup`）とアプリケーション実行時で同一の `ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP`（`0〜10000` の半角数字のみ・空文字や空白不可）を指定してください。移行前に作成された承認待ち・承認済み見積は取り下げ（`POST /api/quotes/:id/withdraw`）を実行すると現行規則で承認要否・理由・ハッシュ v3 が再計算され、編集なしでそのまま直接確定または再申請へ進めます。

## 13. Step 2c 機能（契約・導入資産・更新アラート）（移行 `044`）

- **標準オブジェクト登録簿（`apps/server/src/object-registry.ts`）**：固定テーブル型の標準オブジェクト（`contract`, `installed_asset` を含む 10 種）の可視性モデル・提供機能を宣言的に管理します。
- **契約・明細スナップショット（`rock.contract` / `rock.contract_line`）**：確定済み見積からの作成時（`fromQuoteId`）に `source_quote_id` / `source_quote_revision` / `source_quote_hash` と明細の写しを固定保存します。全テーブルに `(tenant_id, id)` 複合外部キーを適用しています。
- **導入資産（`rock.installed_asset`）**：契約化時の自動登録（`createAssets: true`）および手動 CRUD に対応し、担当者階層または契約可視性（共有商談含む）で二層認可を行います。
- **更新アラート（`rock.renewal_alert_log` / `rock.renewal.check`）**：`pg-boss`（既定 1 時間間隔）およびフォールバック `interval` ワーカーが期限到来（`pending_renewal`）と期限切れ（`expired`）を自動遷移し、べき等ログ記録の上で `contract_renewal` 通知を作成します。管理者専用 `POST /api/contracts/renewal-alerts/run` からの手動実行も可能で、通知表示時は `contractReadablePredicate` で可視性を再判定します。

## 14. Step 3a 機能（Rock 単体ケース・製品クレーム管理）（移行 `045`）

- **ケース・履歴（`rock."case"` / `rock.case_event`）**：問い合わせ・製品クレーム・不具合・RMA・請求相談を Rock 単体で受付〜クローズまで管理。CAPA/RMA 用の原因・是正対策・対策期限・返品番号項目を標準保持し、全参照は `(tenant_id, id)` 複合外部キーで保護します。
- **二層認可・通知可視性**：`Case` リソースを AccessKit（`rep` は `owner_id` 変更不可）と `caseReadablePredicate` / `caseWritablePredicate`（担当者階層または共有契約の可視性伝播）で保護。担当者割当時は `case_assigned` 通知を生成し、通知表示・配信時は `caseReadablePredicate` で可視性を再判定します。

## 15. Step 4a 機能（Web-to-Lead・メールテンプレート送信 UI）（移行 `047`）

- **Web-to-Lead（`rock.web_to_lead_form` / `POST /api/v1/web-to-lead/:slug`）**：管理者専用 CRUD（既定 OFF）。公開受付は Step 0 `evaluatePublicApiGate`（緊急停止含む）、ハッシュ化トークン（`rock_w2l_<tenantId>.<random>`、`timingSafeEqual`）、レート制限、許可オリジン検証＋CORS preflight（`OPTIONS`）、予約項目衝突を拒否するハニーポット、書込トランザクション内 `FOR UPDATE` 再確認、`actor_label = 'web_to_lead'` 監査・`lead.created` outbox 記録を強制します。
- **メールテンプレート・送信 UI（`rock.email_template` / `SendEmailModal`）**：共有テンプレート作成・共有化は上長・管理者限定（個人テンプレートは作成者本人と管理者のみ編集・削除可、スコープ別一意制約）。`POST /api/email-templates/:id/render` は商談/担当者の可視性と `Deal.amount` 閲覧権限を再検証したうえで `$` 解釈なしの関数リテラル置換を行います。送信は既存の `POST /api/sync/send-email`（事前監査 fail-closed＋外部同期ゲート）を経由し、`recorded: false` 時は警告を表示して重複送信を防ぎます。

## 16. Step 4b 機能（動的権限ポリシー・カスタムオブジェクト・CEL 数式・ページレイアウト）（移行 `048`）

- **動的権限ポリシー（`rock.access_policy_override` / `AccessPolicyPanel`）**：制限専用（`denyActions` / `denyFields`）の版管理・epoch ローテーション。`admin` 不可変（締め出し防止）、ベースラインを超える権限拡大（自己昇格）拒否、複合ロール（`rep + manager`）に対する最上位ロール単一評価、初回行確保＋`FOR UPDATE`、保存前コンパイル検証、読込失敗時 fail-closed（`503 ACCESS_POLICY_UNAVAILABLE`）を強制し、セッション・Public API v1・MCP の全経路へ適用します。
- **カスタムオブジェクト・数式（`rock.custom_object_def` / `custom_object_field` / `custom_object_record`）**：管理者専用 DDL（標準オブジェクト名衝突拒否、上限 20 定義 / 40 項目をアドバイザリロック・親行ロックで直列化）。数式項目は `@marcbachmann/cel-js` 専用サンドボックス（循環・ブラケット・反復マクロ拒否、ゼロ除算/非有限値は `FORMULA_EVAL_ERROR` で fail-soft）で読み取り専用評価します。`lookup_deal` は書込・読取および数式入力の両方で `dealReadablePredicate` を再検証し、削除/無効項目の旧値は返却しません。
- **ページレイアウト（`rock.page_layout` / `PageLayoutsPanel`）**：標準・カスタムオブジェクト別のセクション構成（1〜2 列、最大 12 セクション、楽観的 `revision`・`23505` → `409`）。カスタムデータ画面（`CustomObjects.tsx`）に即時反映されます。




### 8.4 Composable Core Standard v1.0 自動検査・Profile（フェーズ A）

- `docs/profile.md`：環境宣言・正本・保持期間・全入口・操作・監視指標・導入組織が決めること・全 38 項目自己評価を記録。
- `pnpm check:arch`（`scripts/check-architecture.mjs`）：`C-01b`（他 DB 禁止）、`C-02a`（`app.ts` 入口と `docs/profile.md` 突き合わせ）、`C-02b`（画面→サーバー/DB 参照・入口直書き SQL・`eval`/`Function`・無許可 `psql`）、`C-07a`（`db.write`/`db.read` 内外部通信）を自己検査付きで検証。
- `pnpm check:secrets`（`scripts/check-secrets.mjs`）：`C-09a` として Git 全履歴（shallow clone 拒否）・追跡ファイル・`apps/web/dist` の秘密（非ローカル DB URL 埋め込み認証情報含む）を自己検査付きで検出（テスト用ダミーのみ `security/secrets-allowlist.json` に SHA-256 と理由を登録）。
- `pnpm check:mutations`（`scripts/check-mutations.mjs`）：`C-12d` として認可・CSRF・監査・事前開示監査・DB ロール検査・Webhook 送信ゲート・AI 担当者ガード・最低単価承認/ハッシュ秘匿/取下げ再計算/契約ハッシュ版整合・AI 下書き（所有者限定/根拠非表示/指紋不一致/事故停止/ロック後期限切れ）・AI/MCP 商談履歴除外・会話 `historyVersion` 判定・商談関係者 `contactRolesToken` 判定・匿名化済み編集拒否・再匿名化識別子照合・上司参照（不可視解除の無変更・MCP `get_current_user` 除外・循環検査）の 31 箇所を 1 件ずつ破壊し、事前ベースライン合格を確認したうえで対象テストが正常な失敗（タイムアウト／実行エラーを除く）を返すことを検証。
- Web UI の CSP（`apps/server/src/security-headers.ts`）は `script-src 'self'`（`'unsafe-inline'`・`'unsafe-eval'` 禁止）としつつ、Nobita 議事録のリモート画像互換のため `img-src 'self' data: blob: https:` を許可（平文 `http:` の混在コンテンツは遮断）。
- **CI・定期実行**：
  - `.github/workflows/ci.yml`：`fetch-depth: 0` で全履歴を取得し、`pnpm audit:deps`・`pnpm check:arch`・`pnpm typecheck`・`pnpm test`・`pnpm build`・`pnpm check:secrets -- --require-build` を必須実行。
  - `.github/workflows/dependency-audit.yml`：毎日 `00:00 UTC`（`09:00 JST`）および手動実行で再監査。
  - `.github/dependabot.yml`：`npm` と `github-actions` の週次更新 PR を設定。
