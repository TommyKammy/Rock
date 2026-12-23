# 運用ガイド（Phase 0 改善版）

Rock を「1顧客1環境」の独立クラウド環境で限定パイロット運用するための設定・移行・バックアップ・復元手順です。対象は v0.2 に Phase 0 の土台改善（移行、権限分離、テナント RLS、監査追記専用、本番ガード、ヘルスチェック、バックアップ/復元）を加えた版です。

## 1. 変更の要約

| 項目 | 変更内容 |
|---|---|
| DB 移行 | `packages/db/src/schema.sql` を v0.2 の凍結ベースライン（001）とし、以降は `packages/db/migrations/NNN_name.sql` を番号順に一度だけ適用。適用履歴と SHA-256 を `rock.schema_migration` に記録し、改変された移行を検出したら停止 |
| 既存 DB の更新 | `pnpm db:setup` または `pnpm db:migrate` は既存データを消さずに未適用の移行だけを適用（`--reset` は従来どおり破壊的。開発専用） |
| 実行時ロール分離 | HTTP アプリは `rock_app`（非所有者・非スーパーユーザー）で接続。`openDb()` の所有者接続は setup・移行・テスト専用で、`apps/server/src/main.ts` は `openAppDb()` のみを使う |
| テナント RLS | `tenant_id` を持つ業務テーブル22表に `tenant_isolation` ポリシーを強制。認証済みコンテキストの `tenant_id` を `AsyncLocalStorage` で伝播し、各トランザクションの先頭で `set_config('rock.tenant_id', ..., true)` を設定。コンテキストなしでは0行。クロステナント INSERT は WITH CHECK で拒否 |
| RLS の対象外 | ログイン解決に必要な `rock.tenant` / `rock.sales_role` / `rock.app_user` は RLS 対象外（ディレクトリ表）。アプリコード側のテナント条件と最小権限で保護する。残リスクとして明記 |
| 監査の追記専用 | `rock_app` から `audit_event` の UPDATE/DELETE/TRUNCATE 権限を剥奪。さらに所有者を含む全ロール向けに UPDATE/DELETE/TRUNCATE を拒否するトリガーを追加。INSERT と SELECT はテナント内のみ |
| 実行時設定ガード | `ROCK_ENV=production` または `NODE_ENV=production` では、SSO必須・HTTPS公開URL・明示テナントID・rock_app 接続・強固なパスワード・安全なCookie・カーソル署名鍵・OIDC/SAML設定を検証し、不備があれば起動前に終了 |
| ヘルスチェック | `GET /api/healthz`（認証不要、DB へ `select 1`、テナントデータは返さない） |
| バックアップ/復元 | [scripts/backup.sh](</Users/jp.infra/Dev/Rock/scripts/backup.sh>) と [scripts/restore.sh](</Users/jp.infra/Dev/Rock/scripts/restore.sh>)。SHA-256 検証、復元後の移行適用・件数確認、既存DBの上書き保護あり |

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
| `ROCK_AI_ALLOWED_HOSTS` | AIゲートウェイの接続先（LiteLLMおよびAIプロバイダーの接続先URL）として許可する内部ホストのカンマ区切りリスト（ホスト名またはhost:port、例: `litellm.internal:4000,10.0.0.5`）。単一ラベル名・プライベートIP・内部アドレスへ解決されるホスト名は、LiteLLMの管理通信・接続確認を含めDNS解決時に拒否されるため、社内DNS名やプライベートIPのLiteLLM・社内OpenAI互換APIへ接続する場合は本番・開発を問わず明示が必要（`localhost`・`127.0.0.1`・`::1` の明示loopbackが許可リスト不要なのは開発環境のみで、本番ではloopbackも許可リストへの明示が必要）。 |
| `ROCK_AI_REMOTE_TIMEOUT_MS` | 任意。LiteLLM管理API（接続確認・モデル一覧・仮想キー発行/失効・利用量取得）のタイムアウト（ミリ秒、100〜30,000、既定8,000）。通常は変更不要 |
| `ROCK_AI_ASSISTANT_TIMEOUT_MS` | 任意。Rock内AIアシスタントの1回のモデル呼び出しタイムアウトを固定する上書き（ミリ秒、1,000〜300,000）。未設定時はEffort別の既定値（auto/minimal/low 60,000、medium 90,000、high 180,000、xhigh 240,000、max 300,000）。通常は変更不要 |
| `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS` | 任意。1回のAIアシスタント質問に対する全体の制限時間（ミリ秒、1,000〜900,000、既定360,000）。残り時間は各モデル呼び出しのタイムアウトに反映され、不足した場合は追加のモデル呼び出しを行わず504を返す。通常は変更不要 |
| `ROCK_AI_PROVIDER_TIMEOUT_MS` | 任意。AIプロバイダー接続の登録・更新・再確認時のモデル一覧取得タイムアウト（ミリ秒、1,000〜60,000、既定15,000）。チャット呼び出しは Effort別の既定値または `ROCK_AI_ASSISTANT_TIMEOUT_MS` を使用 |
| `ROCK_OIDC_*` または `ROCK_SAML_*` | いずれか一方以上。設定項目は [docs/identity.md](</Users/jp.infra/Dev/Rock/docs/identity.md>) を参照 |
| `ROCK_HOST` / `PORT` | 例: `0.0.0.0` / `8790`。TLS終端プロキシの背後に置き、DBポートは公開しない |
| `ROCK_SCIM_TOKENS` など | SCIM を使う場合のみ。必要最小限のトークンとロールを設定 |

- AIアシスタントの応答は完成するまで一括で送信され、全体の制限時間は既定で最長360秒です。リバースプロキシの読み取り（無通信）タイムアウトを `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS` より長く設定してください。プロキシ側で先に切断されると、Rockは上流呼び出しも中断するため高いEffortの回答を取得できません。
- `ROCK_ADMIN_URL`（所有者接続）は**実行時プロセスには渡さない**のが基本です。`pnpm db:migrate` / `pnpm db:setup` を実行する移行ジョブだけが持ちます。
- 初回のみ、所有者ロールに `CREATEROLE` 相当の権限が必要です（`rock_app` ロールの作成・パスワード同期のため）。2回目以降のアプリ起動には不要です。
- `ROCK_APP_PASSWORD` をローテーションする場合は、新しい値で `pnpm db:migrate` を実行して `rock_app` のパスワードを同期してから、新しい値でアプリを再起動します。旧パスワードのアプリを残さないよう、ローリングではなく一時停止を推奨します。
- アプリのヘルスチェックは `GET /api/healthz` が `200 {"ok":true,"db":"ok",...}` を返すこと。ロードバランサー/監視からこの URL を監視し、`503` やタイムアウトで通知します。
- SIGINT/SIGTERM で HTTP サーバーを閉じて DB プールを閉じます。強制終了しないでください。

## 3. スキーマ移行の運用

```bash
# 既存DBに未適用の移行だけを適用（データ保持）
pnpm db:migrate
# setup も既存DBでは移行のみ（新規DBではベースライン+合成データ+全移行）
pnpm db:setup
```

- リリース済みの移行ファイルは**編集しない**でください。チェックサム不一致で `pnpm db:migrate` が停止します。変更は新しい番号のファイルで追加します。
- 新規DBは `schema.sql`（001）→ `002_contact_timestamps` → `003_least_privilege_rls_audit` の順に適用されます。
- デプロイ手順は「移行ジョブ（所有者）→ ヘルスチェック → 新コードのアプリ起動」の順。移行は前方互換（旧アプリでも動く追加変更）を原則とします。
- 移行履歴は `select version, checksum, applied_at from rock.schema_migration order by version;` で確認できます（所有者接続）。

## 4. バックアップと復元

### 4.1 バックアップ

```bash
./scripts/backup.sh
```

- `pg_dump -Fc` のカスタム形式で `.local/backups/rock_mvp-<UTC時刻>.dump` と `.sha256` を作成します。`ROCK_BACKUP_DIR` で保存先、`ROCK_BACKUP_KEEP` で保持件数（既定14）を変更できます。
- **オフサイト保管**は別途設定してください（例: 生成ファイルを暗号化してオブジェクトストレージへ日次転送）。このローカルスクリプトだけでは、ホスト障害時にバックアップを失います。
- パイロット開始時の目標: **RPO 24時間 / RTO 4時間**。日次バックアップを別世代・別ロケーションに保管し、月1回は復元訓練を実施します。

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
- 2026-12-23 にローカルで「バックアップ→件数一致（商談54・取引先18・利用者9・最新移行003）の復元」を実施済みです。

## 5. セキュリティ上の保証と残リスク

**今回の DB 層で強化された保証**

- 通常の HTTP リクエストは所有者・スーパーユーザーではなく `rock_app` で実行され、テナント RLS の対象表は他テナントの行を参照・更新できない。
- リクエストのテナントコンテキストがない場合、RLS 対象表は0行になる（フェイルクローズ）。SCIM は Bearer トークンから解決したテナントに固定される。
- `audit_event` は追記専用（アプリロールの権限剥奪＋トリガーで所有者の変更も拒否）。

**残るリスク・未実施（実顧客データ投入前に判断）**

- RLS 対象外のディレクトリ表（`tenant` / `sales_role` / `app_user`）は、アプリ層のテナント条件に依存する。SQL インジェクション等で DB 接続を奪われた場合の追加の壁にはならない。
- 実行時の `rock_app` パスワード管理、TLS 証明書、リバースプロキシ、ネットワーク分離、WAF、秘密管理は本リポジトリ外。クラウド環境での実地検証は未実施。
- GitHub Actions 実機・実 IdP（Entra ID / Okta 本番テナント）での SSO 通し確認、OIDC/SAML の本番ブラウザ E2E は未実施。
- 監視・アラート・ログ集約・オフサイトバックアップの自動化は未実装。ヘルスチェックはあるが、業務メトリクスや p95 の計測はない。
- Rock の DB 権限変更と読み取りの直列化（固定 epoch 方式）はアプリ層のまま。RLS はテナント境界であり、同一テナント内のロール間の整合性は保証しない。
- 動的共有・項目グループ権限・マルチテナント共有 SaaS は対象外。1 顧客 1 環境を前提とする。

### 外部LLM等へのデータ送出（ADR-0006、2026-12-24制定）

- 2026-12-24のPO判断B（方針改訂）により、Obsidian Vaultの `Dev/Rock/adr/ADR-0006_External_LLM_Data_Transmission.md` を正本として制定した。外部LLM（AIゲートウェイ、LiteLLM経由の外部プロバイダー、外部埋め込み等）、MCP／APIトークン経由の外部クライアント、AIサービス宛てWebhookへのデータ送出は**デフォルト拒否**とし、承認済みルート・Purpose・データ区分・テナント有効化・DLP・送信前監査・上限・緊急停止を条件とする。
- **実データ投入前の必須条件（外部LLMを使わない場合も必要）**：Rock内の環境単位外部送信スイッチ（実データ環境は既定OFF、未宣言環境は実データ扱い、起動時・投入時に検証）と、実データ環境でのMCPトークン発行・`/api/mcp`無効化を実装・検証する。加えて登録済みWebhookの宛先を棚卸しし、AIサービス宛てがないことを確認する。
- **実データで外部LLMを使う前の受入条件**：承認済みルート台帳（契約主体・組織／プロジェクト・キー識別子・上流・URL・モデル・リージョン・保持条件）、経路の `local / external / unknown` 判定（unknownは外部扱い）、Purpose別allow-list、local-only（上長メモ本体・履歴、`contact`／`custom`／`management_note`履歴、Contact／Lead等）の除外、段階1の構造化allow-list、DLP、送信前監査（書けなければ送らない）、Rock内で完結する緊急停止、ユーザー別・テナント別の回数／トークン上限、会話履歴の束縛。段階1はP-AI-01・構造化項目・承認済み直接ルート1本に限定し、自由記述・要約・下書きは段階2の評価・残余リスク承認後。
- **現行実装とのギャップ**：上記の承認ルート台帳・Purpose別allow-list・DLP・送信前監査・緊急停止・上限は未実装。現行のAIアシスタントは管理者が設定したプロバイダーへ質問文と閲覧可能なCRMデータを送信し、プロバイダー直結の利用量はLiteLLM集計外である。**受入条件を満たすまで実顧客データを外部LLM等へ送信しないこと。** 詳細は [SECURITY.md](../SECURITY.md)、[docs/oss-integration.md](oss-integration.md) 第30章、およびADR-0006を参照。
