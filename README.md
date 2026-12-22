# Rock

営業担当者が商談を更新するだけで、マネージャーは報告を集めなくても、案件の現状と停滞が分かる。それが本当かを、動くもので確かめるための小さな CRM＋SFA です。

*Rock is a small CRM/SFA experiment (UI and docs in Japanese). It runs on synthetic data only and has no real login.*

> [!WARNING]
> **合成データ専用です。ログインは仮のもので、選んだ利用者をそのまま信じます。** 実際の顧客データを入れたり、ネットワークに公開したりしないでください。サーバーは起動した PC の中（127.0.0.1）からしか開けません。

## できること

- **案件の状況**：止まっている商談、完了予定日を過ぎた商談、担当者とステージごとの金額、この7日間の動き
- **ボード**：カードを動かしてステージを変える
- **商談**：次の一手、金額、完了予定日、担当者の変更と、メモ・電話・面談の記録。変更はすべて経緯に残る
- **見える範囲**：自分の商談と、自分より下の役職の人の商談だけ

確かめたい仮説、割り切り、試し方は [docs/mvp.md](docs/mvp.md) にあります。

## 起動

必要なものは [mise](https://mise.jdx.dev/) と Docker です。Node.js と pnpm は、`mise.toml` の版を mise が入れます。

```bash
mise trust && mise install
./scripts/start.sh
```

http://127.0.0.1:8790 を開き、使う人を選びます。初回だけ、データベース（PostgreSQL のコンテナ `rock-mvp-pg`）と合成データを作ります。

## 開発

| すること | コマンド |
|---|---|
| 試験（データベースの起動が必要） | `pnpm test` |
| 型検査 | `pnpm typecheck` |
| 画面のビルド | `pnpm build` |
| 画面を編集しながら確認（サーバーは別に起動） | `pnpm dev:web` |
| データベースだけ起動 | `./scripts/db.sh` |
| 合成データを初期状態に戻す（入力した内容は消えます） | `pnpm db:reset` |

mise をシェルで有効にしていない場合は、`pnpm` の前に `mise exec --` を付けます。

## 構成

| 場所 | 中身 |
|---|---|
| `apps/server` | API（Hono）。商談の読み書きは必ず `src/access.ts` を通る |
| `apps/web` | 画面（React、Tailwind CSS） |
| `packages/db` | 表の定義、接続、合成データ。見える範囲の規則は `src/schema.sql` の `visible_users` の1か所だけ |
| `docs` | 仮説と割り切り |
| `scripts` | 起動 |

試験は対象のアプリの中に置きます。実行結果や画面の記録は `.local/` に出し、コミットしません。

## ライセンス

[MIT](LICENSE)。使用している第三者の素材は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。安全上の問題は [SECURITY.md](SECURITY.md) の方法で知らせてください。
