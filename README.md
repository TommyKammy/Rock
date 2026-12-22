# Rock

営業担当者が商談を更新するだけで、マネージャーは報告を集めなくても、案件の現状と停滞が分かる。それが本当かを、動くもので確かめるための小さな CRM＋SFA です。

*Rock is a small CRM/SFA experiment (UI and docs in Japanese). It runs on synthetic data only by default and is not production-hardened.*

> [!WARNING]
> **合成データ専用です。既定の `dev` 認証は、ブラウザが名乗った利用者をそのまま信じる仮のログインです。** `ROCK_AUTH_MODE=sso` で OIDC / SAML の本物のセッション認証と SCIM プロビジョニングを使えますが、まだ本番運用向けではありません（SAML 暗号化 Assertion 未対応、SSO は単一テナント、監査の追記専用 DB ロール未分離など）。実際の顧客データを入れたり、ネットワークに公開したりしないでください。サーバーは 127.0.0.1 で待ち受けます。

## できること

- **案件の状況・ボード・商談一覧・予測**：停滞・期限超過・加重予測（ステージ確率）、月別／担当者別の見込み、予測スナップショット
- **商談**：次の一手、金額、完了予定日、担当者、主な担当者、失注理由、上長メモ（上長だけが読み書き）。変更はすべて経緯に残る
- **取引先・担当者**：取引先のプロフィール（Web、電話、住所、説明、従業員数などのカスタム項目）、担当者名簿、取引先詳細ドロワー、アーカイブ
- **リード**：見込み客の評価・検索、取引先＋担当者＋商談への1トランザクション変換（再送しても重複しない）
- **タスク**：ToDo・電話・打合せ・メール。完了すると商談の活動履歴に残り、停滞を解除する
- **見積（CPQ-lite）**：商品カタログ、スナップショット定価、明細、値引き率・金額のサーバー計算。基準（既定10%）を超える値引きや自由明細は上長承認が必要
- **活動と議事録**：[TimelineKit](https://github.com/TommyKammy/TimelineKit) の活動フィード、[Nobita](https://github.com/TommyKammy/Nobita) のリッチ文書エディタによる議事録
- **権限**：[AccessKit](https://github.com/TommyKammy/AccessKit) による層①の機能・項目権限（部下に上長メモを見せない）と、SQL の可視範囲（層②）
- **設定・管理**：カスタム項目の定義、監査ログ、利用者一覧、CSV エクスポート（商談・取引先・担当者・リード・見積）とリード CSV 取込
- **ID 連携**：OIDC（Authorization Code + PKCE）、SAML（SP-initiated）、SCIM 2.0 Users / Groups（[mock-idp](https://github.com/ssojet/mock-idp) で検証）

自作 OSS の組み込み方、API、デモ手順、制限は [docs/oss-integration.md](docs/oss-integration.md)、権限は [docs/access-control.md](docs/access-control.md)、認証・SCIM は [docs/identity.md](docs/identity.md) にあります。仮説と割り切りは [docs/mvp.md](docs/mvp.md) です。

## 起動

必要なものは [mise](https://mise.jdx.dev/) と Docker です。Node.js と pnpm は `mise.toml` の版を mise が入れます。

```bash
mise trust && mise install
./scripts/start.sh
```

http://127.0.0.1:8790 を開き、使う人を選びます（`dev` モード）。初回だけ、データベース（PostgreSQL のコンテナ `rock-mvp-pg`）と合成データを作ります。

### SSO / SCIM を使う

`ROCK_AUTH_MODE=sso` と `ROCK_PUBLIC_URL`、プロバイダー別の環境変数を設定します。例（mock-idp の Okta テナントを使う場合は [docs/identity.md](docs/identity.md) の設定例を参照）：

```bash
ROCK_AUTH_MODE=sso ROCK_PUBLIC_URL=http://127.0.0.1:8790 \
ROCK_OIDC_ISSUER=http://127.0.0.1:7070/t/okta ROCK_OIDC_CLIENT_ID=... \
node apps/server/src/main.ts
```

`sso` では `x-rock-user` は無視され、`/api/auth/providers` が返すログイン手段（OIDC / SAML）がログイン画面に表示されます。SCIM は `/api/scim/v2/*` に Bearer トークンで受け付けます。設定・対応範囲・残リスクは [docs/identity.md](docs/identity.md) を必ず確認してください。

### 値引き承認エンジン

- `ROCK_APPROVAL_ENGINE=draflow`（既定）：[Draflow](https://github.com/TommyKammy/Draflow) v0.1.0 の NodeHost をプロセス内で実行。台帳は `ROCK_DRAFLOW_LEDGER`（既定 `.local/draflow/ledger.sqlite`）。Draflow が停止しても見積は削除されず、`pending_dispatch` として再試行できます。
- `ROCK_APPROVAL_ENGINE=host`：組み込みの簡易エンジン（テスト・障害時の比較用）。
- 値引き閾値：`ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP`（既定 `1000` = 10%）。承認の正本は常に Rock の `quote_approval` で、確定時に内容ハッシュ・版・ポリシー版を再検証します。

## 開発

| すること | コマンド |
|---|---|
| 全テスト（DB と mock-idp が必要） | `pnpm test` |
| 型検査 | `pnpm typecheck` |
| 画面のビルド | `pnpm build` |
| 画面を編集しながら確認（サーバーは別に起動） | `pnpm dev:web` |
| データベースだけ起動 | `./scripts/db.sh` |
| 合成データを初期状態に戻す（入力した内容は消えます） | `pnpm db:reset` |
| mock-idp を起動（ID 連携テスト用） | `docker run --rm -d --name rock-mock-idp -p 127.0.0.1:7070:7070 --add-host=host.docker.internal:host-gateway -e MOCKIDP_BASE_URL=http://127.0.0.1:7070 ghcr.io/ssojet/mock-idp@sha256:d92068e81b94fe465953dc198080ce9005a53518a3e1637bb953349deab76f14` |

`pnpm test` は `apps/server/test/*.test.ts` を順に実行します（133 テスト）。OIDC / SAML / SCIM のテストは `127.0.0.1:7070` の mock-idp に接続します。Docker Desktop では mock-idp コンテナからホストの SCIM 受信サーバーへ `host.docker.internal` で届くよう `--add-host=host.docker.internal:host-gateway` を付けます。CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）でも同じイメージを digest 固定でサービスとして起動します。

mise をシェルで有効にしていない場合は、`pnpm` の前に `mise exec --` を付けます。テストを並列で走らせる場合は `ROCK_DB=rock_mvp_test_<slug>` を指定すると専用 DB を使えます。

## 構成

| 場所 | 中身 |
|---|---|
| `apps/server` | API（Hono）。`src/usecases.ts`（商談・取引先）、`src/modules/*`（担当者・リード・タスク・商品/見積・文書・タイムライン・予測・管理・認証・SCIM）、`src/authz.ts`（AccessKit 層①）、`src/draflow.ts`（Draflow 承認） |
| `apps/web` | 画面（React、Tailwind CSS、Loopo のデザイントークン）。`src/views/*`、`src/ui/{TimelineFeed,NobitaEditor,DocumentsDialog,CustomFields}.tsx` |
| `packages/db` | 表の定義・RLS なしの `tenant_id` 分離、`visible_users` 関数、合成データ |
| `vendor` | AccessKit / TimelineKit / Nobita / Draflow のビルド成果物・ライセンス・SHA-256（[vendor/README.md](vendor/README.md)、[vendor/draflow/README.md](vendor/draflow/README.md)） |
| `docs` | 仮説、権限、ID 連携、OSS 組み込み、残リスク |
| `scripts` | 起動 |

## 主な割り切り（詳細は各ドキュメント）

- 既定の `dev` 認証は仮ログイン。本番・公開には `sso` と HTTPS が必須。
- `outbox_event` は記録のみで、配送ワーカー（pg-boss 等）は未実装。
- 監査ログはアプリから追記のみだが、DB ロール分離による追記専用保証はない。
- 行レベルセキュリティ（RLS）は未実装。テナント分離は `tenant_id` 条件。
- Draflow の既定台帳は SQLite。複数インスタンス運用では PostgreSQL 台帳を推奨。
- カスタム項目・検索・CSV 取込・監査 API・SSO は本バージョンで追加したが、本番向けの総合的な監査・ペネトレーションテストは未実施。

## ライセンス

[MIT](LICENSE)。使用している第三者の素材・依存関係は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。安全上の問題は [SECURITY.md](SECURITY.md) の方法で知らせてください。
