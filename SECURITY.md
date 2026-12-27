# 安全上の問題の知らせ方

**[GitHub の非公開フォーム](https://github.com/TommyKammy/Rock/security/advisories/new)から知らせてください。** フォームが開けない場合は、詳細を書かずに「安全上の問題について連絡したい」とだけ Issue に書いてください。

公開の Issue、Pull Request、コメントには、問題の詳細や再現例を書かないでください。鍵、個人情報、実際の業務データも送らないでください。再現は合成データだけで足ります。

## すでに分かっている制限

Rock は合成データで試すための実験プロジェクトです。次は不具合ではなく、[割り切り](docs/mvp.md)として公開しています。Phase 0（2026-12-23）で下記の一部（版付き DB 移行、実行時ロール分離、テナント RLS、監査の追記専用化、本番設定ガード、バックアップ/復元）を改善しましたが、実顧客データでの限定パイロット前に残る条件は [docs/operations.md](docs/operations.md) に記載しています。

 - **既定の認証（`ROCK_AUTH_MODE=dev`）は仮ログイン。** ブラウザが名乗った `x-rock-user` をそのまま信じます。`ROCK_ENV=production`（または `NODE_ENV=production`）では `dev` を拒否し、`sso`・HTTPS の `ROCK_PUBLIC_URL`・明示 `ROCK_TENANT_ID`・`ROCK_APP_URL`/強固な `ROCK_APP_PASSWORD`・`ROCK_TIMELINE_CURSOR_SECRET`・`ROCK_AI_ENCRYPTION_KEY`（16文字以上）・OIDC/SAML のいずれかを必須にします。ローカルのデモ以外では必ずこの本番モードを使ってください。それでも下記の制限は残ります。
- **SSO / SCIM は本番硬化前。** OIDC 初回のメール一致は IdP のクレーム依存（Entra は `email_verified` 欠落を許容）、SAML の暗号化 Assertion 未対応、SSO は単一テナント、SCIM tombstone 後の同一メール再作成は 409 などです（[docs/identity.md](docs/identity.md)）。
- **認可は障壁型。** 層① AccessKit（機能・項目）と層② SQL 可視範囲の二重化ですが、権限変更と読み取りの厳密な直列化・返却直前の再確認はありません。`custom` 値や概要集計には AccessKit の項目単位保護が及びません（[docs/access-control.md](docs/access-control.md)）。
 - **テナント分離は二重化したが、ディレクトリ表は RLS 対象外。** HTTP アプリは非所有者ロール `rock_app` で接続し、`tenant_id` を持つ業務22表には `tenant_isolation` RLS を適用します。コンテキストなしは0行、越境 INSERT/UPDATE/DELETE は拒否されます。一方、`tenant` / `sales_role` / `app_user` はログイン解決に必要なディレクトリ表として RLS 対象外で、アプリ層のテナント条件に依存します。DB への直接接続を許す権限をアプリ利用者に与えないでください。
 - **監査は追記専用にしたが best-effort の拒否記録は残る。** `audit_event` は `rock_app` の UPDATE/DELETE/TRUNCATE 権限を剥奪し、所有者を含む変更をトリガーで拒否します（INSERT/SELECT はテナント内のみ）。ただし拒否監査は本体ロールバック後の別トランザクションで、失敗時は元の拒否を優先して記録を諦めます。監査の網羅性・改ざん検知チェーン・保持/削除手順は未整備です。
- **outbox は配送しない。** `outbox_event` は記録するだけで、外部通知・ワーカーは実装していません。
- **Draflow の既定台帳はローカルの SQLite。** プロセス内 NodeHost の単一プロセス運用が前提です。本番は PostgreSQL 共有台帳の設計・検証が必要です（[vendor/draflow/README.md](vendor/draflow/README.md)）。
- **Nobita はビルド済みファイルを同梱。** source map は除去し bare import を相対化していますが、npm の依存監査とは別管理です。実行時ネットワークや CDN は使いません。
- **外部LLM等へのデータ送出はADR-0006（2026-12-24制定）でデフォルト拒否。** PO判断Bにより、Obsidian Vaultの `Dev/Rock/adr/ADR-0006_External_LLM_Data_Transmission.md` を正本として、承認済みルート・Purpose・データ区分（段階1は構造化allow-listのみ）・テナント有効化・DLP・送信前監査・上限・緊急停止を条件とする方針を制定しました。MCP／APIトークン経由の外部クライアントとAIサービス宛てWebhookも外部送出として扱います。**環境ゲート（Issue #1/#2）および事前監査 fail-closed（Issue #12）を実装済み**です：`ROCK_DATA_MODE=synthetic-only` と用途・承認者・有効期限の完全な宣言がない環境（未宣言・不正・期限切れを含む）は実データ環境として扱い、`ROCK_EXTERNAL_AI_ENABLED=true`（既定OFF）と `ROCK_MCP_ENABLED=true`（既定OFF）は有効な合成データ専用宣言がある環境でのみ許可されます。実データ環境でこれらを有効にすると起動検証で拒否されます。AIアシスタントのモデル呼び出しは毎回Rockのゲートを確認し、実データ環境・スイッチOFF・環境単位の緊急停止（`POST /api/ai-gateway/emergency-stop`、RockのDBに永続化し、再開は `POST /api/ai-gateway/emergency-resume`）ではLiteLLM経由を含めて送信しません。MCPは実データ環境・スイッチOFF・緊急停止中にトークン発行と `/api/mcp` が拒否され、拒否は監査に記録されます。MCP返却前（応答を求めない通知を含む）とAIアシスタントの各送信前（初回・ツール結果再送信・再実行・接続先切替）には、操作者・対象・目的・送信先を短い独立トランザクションで確定し、書けなければ返却・送信せず `503 AUDIT_WRITE_FAILED` を返します。**ただし承認ルート台帳・Purpose別allow-list・local-only除外・DLP・ユーザー別の回数／トークン上限などは未実装であり、実データを外部へ送信しないでください。** 既存のAIアシスタントは管理者が設定したプロバイダーへ質問文と閲覧可能なCRMデータ（上長メモ・履歴を含み得る）を送信し、プロバイダー直結の利用状況はLiteLLM集計外です。ツールは既存のRLS・AccessKit可視範囲で実行し書き込み系は提供しませんが、プロンプトインジェクション・モデル提供者のデータ取扱いは完全には対策していません（[docs/oss-integration.md](docs/oss-integration.md) 第28・29・30章）。
- **AIプロバイダーAPIキーはRock側で暗号化保存。** 管理者専用のAIゲートウェイから入力したChatGPT/OpenCode等のAPIキーは、`ROCK_AI_ENCRYPTION_KEY`でAES-256-GCM暗号化してサーバー側にのみ保存し、画面・API応答・監査ログには末尾4文字だけを返します。LiteLLM仮想キーは発行時に一度だけ平文を返し、Rockには平文を保存しません。アシスタント用の仮想キーはRockがAES-256-GCMで暗号化して保存し、サーバーが復号して利用します。キーはRockサーバーが設定済みプロバイダーへのリクエストにだけ使用し、接続先URLの変更時はAPIキーの再入力を必須としているため、保存済みキーが新しいURLへ送信されることはありません。プロバイダーへのHTTP接続は接続時にDNS解決結果を検証して公開アドレスへ固定し、loopback・プライベート・リンクローカル等への名前解決を拒否します（リダイレクトは追跡しません）。`http://`はloopbackのみ、本番で内部ホストへ接続する場合は`ROCK_AI_ALLOWED_HOSTS`の明示が必要です（これは内部ホスト例外の設定で、公開プロバイダーの承認リストではありません）。OpenAIの推論対応モデルではResponses APIを`store:false`で利用しますが、`store:false`はAPIパラメータであり契約上のZDRを意味しません。プロバイダーAPIキーも本物の秘密として管理し、ログ・リポジトリ・チャットへ貼らないでください。
- `scripts/db.sh` と CI にあるデータベースのパスワードは、手元の 127.0.0.1 と CI の使い捨てサービスだけで使う固定値で、秘密ではありません。SCIM の Bearer トークン、OIDC のクライアントシークレット、SAML の秘密鍵、`ROCK_TIMELINE_CURSOR_SECRET`、`ROCK_AI_ENCRYPTION_KEY`、LiteLLMの管理者キー、Rockに登録したAIプロバイダーAPIキーは本物の秘密として管理し、リポジトリやログに出さないでください。

ローカル開発ではサーバーとデータベースを 127.0.0.1 の外に公開しないでください。限定パイロットでは顧客ごとに独立した環境を用意し、TLS 終端リバースプロキシの背後に置いて DB ポートを公開しない構成を前提とします（[docs/operations.md](docs/operations.md)）。対応するのは `main` の最新版だけです。残課題の全体像は [docs/oss-integration.md](docs/oss-integration.md) の第 6〜8 章にあります。
