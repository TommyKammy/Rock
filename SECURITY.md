# 安全上の問題の知らせ方

**[GitHub の非公開フォーム](https://github.com/TommyKammy/Rock/security/advisories/new)から知らせてください。** フォームが開けない場合は、詳細を書かずに「安全上の問題について連絡したい」とだけ Issue に書いてください。

公開の Issue、Pull Request、コメントには、問題の詳細や再現例を書かないでください。鍵、個人情報、実際の業務データも送らないでください。再現は合成データだけで足ります。

## すでに分かっている制限

Rock は合成データで試すための実験プロジェクトです。次は不具合ではなく、[割り切り](docs/mvp.md)として公開しています。実際の顧客データを入れる前・公開する前に直す必要があります。

- **既定の認証（`ROCK_AUTH_MODE=dev`）は仮ログイン。** ブラウザが名乗った `x-rock-user` をそのまま信じます。ローカルのデモ以外では `ROCK_AUTH_MODE=sso` と HTTPS を使い、`ROCK_PUBLIC_URL`・各 IdP/SCIM の設定を正しく行ってください。それでも下記の制限は残ります。
- **SSO / SCIM は本番硬化前。** OIDC 初回のメール一致は IdP のクレーム依存（Entra は `email_verified` 欠落を許容）、SAML の暗号化 Assertion 未対応、SSO は単一テナント、SCIM tombstone 後の同一メール再作成は 409 などです（[docs/identity.md](docs/identity.md)）。
- **認可は障壁型。** 層① AccessKit（機能・項目）と層② SQL 可視範囲の二重化ですが、権限変更と読み取りの厳密な直列化・返却直前の再確認はありません。`custom` 値や概要集計には AccessKit の項目単位保護が及びません（[docs/access-control.md](docs/access-control.md)）。
- **テナント分離は `tenant_id` と SQL 条件のみ。** PostgreSQL の RLS は未実装です。DB への直接接続を許す権限をアプリ利用者に与えないでください。
- **監査は best-effort。** 拒否監査は本体ロールバック後の別トランザクションで、失敗時は元の拒否を優先して記録を諦めます。DB ロールによる追記専用保証・改ざん検知はありません。
- **outbox は配送しない。** `outbox_event` は記録するだけで、外部通知・ワーカーは実装していません。
- **Draflow の既定台帳はローカルの SQLite。** プロセス内 NodeHost の単一プロセス運用が前提です。本番は PostgreSQL 共有台帳の設計・検証が必要です（[vendor/draflow/README.md](vendor/draflow/README.md)）。
- **Nobita はビルド済みファイルを同梱。** source map は除去し bare import を相対化していますが、npm の依存監査とは別管理です。実行時ネットワークや CDN は使いません。
- `scripts/db.sh` と CI にあるデータベースのパスワードは、手元の 127.0.0.1 と CI の使い捨てサービスだけで使う固定値で、秘密ではありません。SCIM の Bearer トークン、OIDC のクライアントシークレット、SAML の秘密鍵、`ROCK_TIMELINE_CURSOR_SECRET` は本物の秘密として管理し、リポジトリやログに出さないでください。

サーバーとデータベースを 127.0.0.1 の外に公開しないでください。対応するのは `main` の最新版だけです。残課題の全体像は [docs/oss-integration.md](docs/oss-integration.md) の第 6 章にあります。
