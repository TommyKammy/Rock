# Rock

営業担当者が商談を更新するだけで、マネージャーは報告を集めなくても、案件の現状と停滞が分かる。それが本当かを、動くもので確かめるための小さな CRM＋SFA です。

*Rock is a small CRM/SFA experiment (UI and docs in Japanese). It runs on synthetic data only by default and is not production-hardened.*

> [!WARNING]
 > **合成データ専用です。既定の `dev` 認証は、ブラウザが名乗った利用者をそのまま信じる仮のログインです。** `ROCK_ENV` / `NODE_ENV` が両方未設定またはどちらかが `production` の場合は本番として扱われ、不明・不正な環境名は設定エラーとして起動を拒否します（本番では `dev` 認証・開発用設定・弱い秘密・試験用IdPで起動しません）。`NODE_ENV=development` / `test` 単独でも開発・試験扱いになりますが、試験用 IdP（`mock-idp` 等）は `ROCK_ENV=test` の明示が必要です。`dev` 認証は `development` / `test` に加えて、**有効な合成データ専用宣言（承認者・用途・有効期限）と手元のループバック限定（`ROCK_HOST=127.0.0.1` / `localhost` / `::1`、`ROCK_PUBLIC_URL` もループバック）** の両方を満たすときだけ利用できます（`./scripts/start.sh` が手元用の既定値を設定します）。共有の試用環境では `dev` 認証を使わず、`ROCK_AUTH_MODE=sso`（企業 IdP、または結合試験なら `ROCK_ENV=test` + `mock-idp`）を使用してください。実顧客データの投入は、実 IdP での通し確認、クラウド環境での運用検証、オフサイトバックアップ等を終えるまで行わないでください（[docs/operations.md](docs/operations.md)）。

## できること

- **案件の状況・ボード・商談一覧・予測**：停滞・期限超過・加重予測（ステージ確率）、月別／担当者別の見込み（EChartsのグラフと表で確認可能）、予測スナップショット。商談一覧の担当者名から、閲覧範囲内の社内メンバーのプロフィールと担当商談を読み取り専用ドロワーで確認可能
 - **商談**：次の一手、金額、完了予定日、担当者、主な担当者、失注理由、上長メモ（上長だけが読み書き）。変更はすべて経緯に残る。停滞は最終顧客接点（電話・面談・メールの活動または該当タスク完了）から14日で判定し、管理編集や社内メモでは解除しない
- **取引先・担当者**：取引先のプロフィール（Web、電話、住所、説明、従業員数などのカスタム項目）、担当者名簿、取引先詳細ドロワー、アーカイブ
 - **リード**：見込み客の評価・検索、取引先＋担当者＋商談への1トランザクション変換（再送しても重複しない）。既存の取引先・担当者を選んで再利用でき、重複作成を防ぐ
 - **タスク**：ToDo・電話・打合せ・メール。完了すると商談の活動履歴に残る。電話・打合せ・メールは顧客接点として停滞を解除し、社内 ToDo は解除しない
- **見積（CPQ-lite）**：商品カタログ、スナップショット定価、明細、値引き率・金額のサーバー計算。基準（既定10%）を超える値引きや自由明細は上長承認が必要
- **活動と議事録**：[TimelineKit](https://github.com/TommyKammy/TimelineKit) の活動フィード、[Nobita](https://github.com/TommyKammy/Nobita) のリッチ文書エディタによる議事録
 - **権限・監査・テナント分離**：[AccessKit](https://github.com/TommyKammy/AccessKit) による層①の機能・項目権限（部下に上長メモを見せない）と SQL の可視範囲（層②）。HTTP アプリは非所有者ロール `rock_app` で接続し、Phase 0 時点の業務22表に加え以降に追加したテナント単位の表を含め **全38表**（`rock` スキーマ全43表）に PostgreSQL のテナント RLS を適用（全表の分類は [docs/data-ownership.md](docs/data-ownership.md)）。監査テーブルは追記専用（権限剥奪＋トリガー）
- **設定・管理・検索**：Proodの管理画面を参考にしたグループ化ナビゲーション（営業設定／AI・モデル／データ・連携／組織・監査）で、営業プロセス、カスタム項目、データ保持、AIゲートウェイ（LiteLLM／ローカル互換API）、CSV入出力、重複統合、Webhook、APIトークン、SCIMロール同期、利用者・ロール、担当の一括移管、監査ログを1カテゴリずつ表示。横断検索（ヘッダーの「検索」から商談・取引先・担当者・リードを検索）
 - **組織管理・通知・予実・分析**：管理者による利用者追加・編集・ロール変更（最後の管理者保護、セッション失効）と担当の一括移管。承認依頼/結果・タスク割当/期限・移管の通知センターと再試行付き outbox ワーカー。月別目標と着地見込み（予測画面）、次の一手の期限と超過表示。分析・レビュー画面（週次案件レビュー、受注率・失注理由・滞留・活動の定型レポート、予測ブリッジ。EChartsグラフの選択と、GridStack.jsによるウィジェットのドラッグ・リサイズ・ユーザー別レイアウト保存に対応）
- **ID 連携**：OIDC（Authorization Code + PKCE）、SAML（SP-initiated）、SCIM 2.0 Users / Groups（[mock-idp](https://github.com/ssojet/mock-idp) で検証）

引き継ぎ用の現況・実装履歴・コマンド・残課題は [docs/handoff.md](docs/handoff.md) を参照してください。

自作 OSS の組み込み方、API、デモ手順、制限は [docs/oss-integration.md](docs/oss-integration.md)、権限は [docs/access-control.md](docs/access-control.md)、認証・SCIM は [docs/identity.md](docs/identity.md)、データ正本・全テーブル分類は [docs/data-ownership.md](docs/data-ownership.md)、移行・本番設定・バックアップ/復元は [docs/operations.md](docs/operations.md)、評価基盤は [docs/f1-evaluation.md](docs/f1-evaluation.md)、第1スプリントの試作APIは [docs/first-sprint-prototypes.md](docs/first-sprint-prototypes.md)、ADR-0007段階1の保存済み提案は [docs/proposal-stage1.md](docs/proposal-stage1.md) にあります。仮説と割り切りは [docs/mvp.md](docs/mvp.md) です。

## 起動

必要なものは [mise](https://mise.jdx.dev/) と Docker です。Node.js と pnpm は `mise.toml` の版を mise が入れます。

```bash
mise trust && mise install
./scripts/start.sh
```

http://127.0.0.1:8790 を開き、使う人を選びます（`dev` モード）。`scripts/start.sh` は手元開発用に `ROCK_ENV=development`、`ROCK_HOST=127.0.0.1`、`ROCK_AUTH_MODE=dev`、および 30 日間有効な合成データ専用宣言（`ROCK_DATA_MODE=synthetic-only`・`ROCK_SYNTHETIC_ONLY_APPROVER`・`ROCK_SYNTHETIC_ONLY_PURPOSE`・`ROCK_SYNTHETIC_ONLY_EXPIRES_AT`）を未設定時だけ補完します。`node apps/server/src/main.ts` を直接起動する場合は、`ROCK_ENV` と `NODE_ENV` の両方が未設定だと本番扱いとなるため、手元開発ならこれらを明示してください（`NODE_ENV=development` / `test` 単独でも非本番扱いになりますが、試験用IdPには `ROCK_ENV=test` の明示が必要です）。初回だけ、データベース（PostgreSQL のコンテナ `rock-mvp-pg`）と合成データを作ります。

すでに DB がある場合は、起動時に `pnpm db:setup` が未適用の移行だけを適用します（データは保持）。実行時は最小権限ロール `rock_app` で接続し、所有者資格情報は移行・テスト時だけ使います。手動で移行だけ適用する場合は `pnpm db:migrate` です。

### SSO / SCIM を使う

`ROCK_AUTH_MODE=sso` と `ROCK_PUBLIC_URL`、プロバイダー別の環境変数を設定します。例（mock-idp の Okta テナントを使う場合は [docs/identity.md](docs/identity.md) の設定例を参照）：

```bash
ROCK_ENV=test ROCK_AUTH_MODE=sso ROCK_PUBLIC_URL=http://127.0.0.1:8790 \
ROCK_OIDC_ISSUER=http://127.0.0.1:7070/t/okta ROCK_OIDC_CLIENT_ID=... \
node apps/server/src/main.ts
```

`sso` では `x-rock-user` は無視され、`/api/auth/providers` が返すログイン手段（OIDC / SAML）がログイン画面に表示されます。SCIM は `/api/scim/v2/*` に Bearer トークンで受け付けます。設定・対応範囲・残リスクは [docs/identity.md](docs/identity.md) を必ず確認してください。

### 値引き承認エンジン

- `ROCK_APPROVAL_ENGINE=host`（既定）：組み込みの承認エンジン（新規申請の既定。`rock.quote_approval` が常に正本）。
- `ROCK_APPROVAL_ENGINE=draflow`（オプトイン）：[Draflow](https://github.com/TommyKammy/Draflow) v0.1.0 の NodeHost をプロセス内で実行。台帳は `ROCK_DRAFLOW_LEDGER`（既定 `.local/draflow/ledger.sqlite`）。Draflow が停止しても見積は削除されず、`pending_dispatch` として再試行できます。
- 既存の承認申請は保存済みの `engine` に従って判断・取消・再配送・確定します。管理者限定の `GET /api/approvals/engine-status` で未完了 Draflow 申請・未配送件数を確認できます。
- 値引き閾値：`ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP`（既定 `1000` = 10%）。承認の正本は常に Rock の `quote_approval` で、確定時に内容ハッシュ・版・ポリシー版を再検証します。

### AIゲートウェイ（プロバイダー接続／LiteLLM／ローカル互換API）

> [!IMPORTANT]
> **外部LLM等へのデータ送出ポリシー（ADR-0006、2026-12-24制定）**：PO判断B（方針改訂）を採用し、Obsidian Vaultの `Dev/Rock/adr/ADR-0006_External_LLM_Data_Transmission.md` を正本として制定しました。外部LLM・外部MCPクライアント・AIサービス宛てWebhook等へのデータ送出は**デフォルト拒否**で、承認済みルート・Purpose・データ区分（段階1は構造化allow-listのみ）・テナント有効化・DLP・送信前監査・上限・緊急停止を受入条件とします。**環境ゲート（Issue #1/#2）として、環境未宣言・期限切れの合成データ専用宣言を実データ扱いにし、環境単位の外部送信スイッチ（既定OFF）とRock DBに永続化する緊急停止を実装しました。実データ環境では外部AI・MCPは許可されず、実データを外部へ送信しないでください。** 承認済みルート台帳・Purpose別allow-list・DLP・送信前監査fail-closed・ユーザー別上限などは未実装で、実データでの外部利用は引き続き行えません。MCPは有効な合成データ専用宣言と `ROCK_MCP_ENABLED=true` の両方が揃った評価時だけ利用できます。

- 設定・管理 > **AI・モデル > AIゲートウェイ**（管理者のみ）：LiteLLM Proxyの接続先URL・管理者キー（Master Key）・月間予算を保存し、接続モデル一覧、仮想キーの発行／失効（対象モデル・最大予算・予算期間・有効日数・RPM/TPM上限）、今月の利用量と予算（モデル別・キー別・最近のログ）を確認できます。
- 管理者キーは `ROCK_AI_ENCRYPTION_KEY`（16文字以上、`ROCK_ENV=production` または `NODE_ENV=production` では起動時必須・未設定時は保存/復号を拒否）でAES-256-GCM暗号化して保存します。仮想キーの平文は発行直後に一度だけ表示し、Rockには保存しません。接続先のオリジンを変更する場合は管理者キーの再入力が必要で、`http://` は loopback のみ、本番の内部ホストは `ROCK_AI_ALLOWED_HOSTS` で明示許可します。
- 利用量はLiteLLMのページング対応 `/spend/logs/v2` から当月分を最大2,000件取得して集計します（v1 `/spend/logs` の既定日別集計はローカル互換APIで再現・テスト）。
- ローカルで試す場合：別ターミナルで `pnpm ai:local` を起動（既定 `http://127.0.0.1:4010`、既定の管理者キー `sk-rock-local-admin`、状態は環境変数 `ROCK_LITELLM_LOCAL_STATE_FILE` 指定時のみ永続化）。設定画面には上記URLと管理者キーを入力します。ローカル互換APIはLiteLLM Admin APIとOpenAI互換チャット完了のサブセットを同じHTTP契約で提供する開発・デモ用モックで、RPM/TPM制限と予算期間のリセットも実装しています。詳細と契約の一覧は [docs/oss-integration.md](docs/oss-integration.md) 第27章。
- **AIプロバイダー接続**：「AIゲートウェイ」から **ChatGPT（OpenAI API）**、**OpenCode API（従量課金）**、**OpenCode Go**、**OpenAI互換API** のAPIキーをパスワード入力で登録できます。APIキーは `ROCK_AI_ENCRYPTION_KEY` でAES-256-GCM暗号化してRockサーバー側に保存し、画面には末尾4文字だけを表示します（再表示・DOM・監査ログへの平文出力なし）。登録時に各プロバイダーのモデル一覧を取得してキャッシュし、接続確認・モデル更新・APIキー更新・削除が可能です（使用中の接続は削除不可）。
- **モデルとEffortの選択**：AIアシスタントの設定で「プロバイダー接続」を選び、接続先プロバイダー・モデル・Effort（おまかせ／Minimal／Low／Medium／High／XHigh／Max。モデルの対応範囲に応じて選択肢を表示）を指定します。OpenCode／OpenCode Go／OpenAI互換APIおよびOpenAIの非推論モデルはChat Completionsへ `reasoning_effort` を送信し、「おまかせ」では送信しません。**OpenAIの推論対応モデル（o系・gpt-5以降・codex系）は、Chat CompletionsでツールとEffortが競合するため、自動的にOpenAI Responses API（`/v1/responses`、`store:false`）を使用**し、Effortは `reasoning:{effort}` として送信します。OpenCode／OpenCode Goには専用User-Agentと会話ごとに安定した `x-opencode-session` を送信します。既存のLiteLLM経由の設定も「LiteLLMゲートウェイ」タブから引き続き利用できます。
- 接続先の既定値：ChatGPTは `https://api.openai.com/v1`、OpenCode（従量課金）は `https://opencode.ai/inference`、OpenCode Goは `https://opencode.ai/inference/go`。OpenAIのEffort選択肢は推論対応ファミリー（o1以降・gpt-5以降・codex系）をモデルIDから判定し、非対応モデルは「おまかせ」のみ表示します。OpenCodeはモデル一覧の `capabilities.reasoning.effort` を使用します。プロバイダー接続先も `http://` はloopbackのみ、本番の内部ホストは `ROCK_AI_ALLOWED_HOSTS` で明示許可します。
- **AIアシスタント（Rock内）**：サイドバーの「AIアシスタント」から、閲覧権限のある商談・タスク・取引先について質問できます。管理者が有効化すると、選んだプロバイダーへRockサーバーから読み取り専用ツール付きで問い合わせます（LiteLLM経由の場合はRock専用の仮想キーを自動発行して暗号化保存）。プロバイダー直結の利用状況はLiteLLMの利用量・予算画面には集計されません（監査ログ `ai_assistant.chat` にモデル・Effort・ツール名等を記録）。**外部送信は環境ゲート（後述）を満たす合成データの評価・デモに限定**され、実データを外部へ送信するための承認ルート台帳・Purpose別allow-list・local-only除外・DLP・送信前監査fail-closed・ユーザー別上限は未実装です。残るリスクは [SECURITY.md](SECURITY.md) を参照してください。
- ローカル開発用モック：`pnpm ai:local` はLiteLLM互換APIに加えて、ChatGPTモック（`/mock/openai/v1`、キー `sk-local-openai-demo-key`）、OpenCodeモック（`/mock/opencode`、キー `oc_sk_local_opencode_demo_key`）、OpenCode Goモック（`/mock/opencode-go`、キー `oc_sk_local_go_demo_key`）を提供します。いずれも接続先ルートは `http://127.0.0.1:4010`。これらは開発・デモ専用の固定値で、本物のAPIキーを入力しないでください。詳細は [docs/oss-integration.md](docs/oss-integration.md) 第29章。
- **第1スプリント先行実装（2026-12-24、PO判断で着手）**：F1評価・計測基盤（`pnpm eval:f1`、[docs/f1-evaluation.md](docs/f1-evaluation.md)）、P0-2今日の優先商談ルール版試作（固定ルールTop5＋理由、既存レビュー順との比較、LLMなし）、F2認可付き本文取得API（議事録・活動メモのみ、上長メモ／履歴除外、LLMなし）を追加しました。P0-2は `ROCK_P0_2_PRIORITY_RULES_ENABLED=true`、F2は `ROCK_F2_RETRIEVAL_ENABLED=true` のときだけ有効で、既定OFFです。MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針（仮説は未検証）です。実データ・外部AI/MCPのゲートは緩和していません。F1の参照ベースラインは評価器の校正専用で、モデル評価結果ではありません。
- **P0-3 段階1〜WP7（保存済み提案・適用API/UI/CLI、2026-12-24〜25）**：ADR-0007 v3.10に基づく段階1として、保存済み提案のDB・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・パージを実装しました（[docs/proposal-stage1.md](docs/proposal-stage1.md)）。`ROCK_P0_3_PROPOSALS_ENABLED=true`、管理者が `PUT /api/proposal-control` でテナント制御を有効、かつ合成データ専用宣言が有効なときだけ生成・修正できます（既定OFF。N11）。**WP4〜WP7で適用入口・原子的適用API・調査/突合CLI・明示適用UIまで実装済みです（リポジトリ既定はOFF）。**2026-12-25にPOがD1〜D43を決定し、G1（実装着手。適用専用フラグOFFのまま）とG2（合成データでのパイロット開始。別途PO承認）を区分しました。生成ルールv2・F1〜F6修正に続き、**G1のWP1として旧議事録アシスタントを停止しました**：`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`は既定OFF（厳密に`true`のときだけ旧機能を再有効化。ただし本番構成では起動時エラー）、旧`/assistant/suggestions`・`/assistant/apply`はハンドラが本文を読む前に410 `LEGACY_ASSISTANT_DISABLED`を返し、旧カードは表示されません（1MiB超は共通の本文上限が先に働き413 `PAYLOAD_TOO_LARGE`・監査なし）。**続いてWP1追補、WP2、WP2追補を実装済み**です：D31ルール版v3（明示期限行の最初の1行・最初の日付候補で停止・独立日付のみ除去・NFKC空白正規化・和暦/2桁年不採用等）、F7人間修正版の確認（409 `HUMAN_REVISION_EXISTS`＋`details.conflictingRevisionIds`・`replaceRevisionIds`）、N6版変更/停止警告、N10生成監査の`object_type='deal'`、N11の宣言確認（403 `SYNTHETIC_ONLY_REQUIRED`・availabilityの`syntheticDeclarationValid`）、N13修正。WP2追補でD39・D40（固有ラベル優先・汎用`期限:`の条件化、年の離れた月日・`M/D`・日のない月日の停止、固有名詞内の相対語除外、500字超の次の一手行の期限不使用、R7対象ID限定表示、R11ハイフン空白境界、R12曜日/複合ラベル/同値正規化、R14大文字UUID正規化）を反映しました。**さらにWP3を実装済み**です：020移行（終端の判断・保持期限・適用日時/実行者の不変化、`applied`の`applied_at`/`applied_by`必須）、通常/事故停止2区分・事故→通常不可・追記専用台帳による`PO-INC-YYYYMMDD-NN`の検証と再利用防止・停止管理者とは別の管理者による再開（D33・D36・D42）、管理画面「設定・管理 > AI・モデル > 提案機能の停止・再開」、修正版のロック順序（制御行→提案、存在しない提案は停止中も404）、パージの`order by id`ロック（F9）。**WP4も実装済み**です：適用専用フラグ`ROCK_P0_3_APPLY_ENABLED`（既定OFF）、全環境の起動検査（SSO・提案フラグON・旧フラグOFF・有効な合成データ宣言）、適用ルートを提案フラグの404ゲート外に置き認証済み試行のみ固定コード409（`PROPOSALS_ENV_DISABLED`／`APPLY_DISABLED`）と拒否監査、対話型SSOセッション（OIDC/SAML）限定・APIトークン/dev認証拒否、Origin存在・完全一致必須、旧経路OFF、合成データ宣言、テナント停止時409。**WP5も実装済み**です：原子適用API `POST /api/proposals/:id/apply`（`idempotencyKey`のみ受付、制御行→提案→商談のロック順序、同一キー再送は無書き込みで保存結果を返却、別キー/別提案・停止中は409、版/値CAS・受注済み・同名未完了タスクD5・過去日は提案を`conflict`に確定して409 `conflict`、期限切れは410 `PROPOSAL_EXPIRED`、旧ルール版D32・未知根拠D13を拒否、`updateDealInTx`/`createTaskInTx`で業務データ・イベント・outbox・適用記録・監査を同一Tx確定）。**WP6・WP7も実装済み**です：ローカル調査CLI（`proposals:investigate`、閲覧監査を値取得前に別Txで確定、承認番号・有効な申請者・閲覧期限最長72h）、読み取り専用の突合CLI（`proposals:reconcile`）、パージCLIの`ROCK_DB`必須・有効管理者限定・`db`/`executedAt`出力、提案カードの明示「適用」ボタンと確認ダイアログ・冪等キー保持・未保存/停止/宣言/適用フラグOFF時の無効化・availabilityの`applyEnabled`・R9状態再確認・R10フォーカス・N12未保存終了確認。**G1のコード実装（WP1〜WP7）は完了。G2は指名・訓練・環境準備・PO承認待ちで未承認・未開始です。**G2前のチェックリスト・指名記録・事故/調査台帳・模擬誤適用訓練手順・承認記録の様式は [docs/g2-readiness.md](docs/g2-readiness.md) にあります（未記入・未実施）。合成データ限定で、実データ・外部AI/MCPのゲートは緩和していません。MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針（仮説は未検証）です。
- **G2-local（2026-12-25、PO指示D44・D45）**：実験開発体制のため、自然人指名・模擬誤適用訓練・A7確認はローカル合成検証に限りPO判断でスキップ（未実施のまま記録）。専用DB`rock_mvp_test_g2_20261225`・mock-idp OIDCテナント`rock-g2-20261225`・合成データ専用宣言（有効期限2027-03-31）を作成し、ローカルサーバー（`http://127.0.0.1:8790`、SSO・提案/適用フラグONは当該ローカルプロセスのみ）でOIDCログイン→生成→原子的適用→冪等再送→事故停止/別管理者再開→突合/調査CLIを実測しました。詳細・実測値・再起動方法・停止/再開の扱いは [docs/g2-readiness.md](docs/g2-readiness.md) 7章。秘密情報はgitignore済み`.local/g2-local.env`のみにあり、リポジトリ既定のフラグはOFFのままです。本番・実データ・2bには適用しません。
- **合成データ評価で外部AI/MCPを有効にする場合（開発・評価のみ）**：未宣言の環境は実データ環境として扱われ、外部AIとMCPは無効です。合成データだけの評価環境では、用途・承認者・有効期限を宣言し、必要なスイッチを明示します（例：`ROCK_DATA_MODE=synthetic-only`、`ROCK_SYNTHETIC_ONLY_APPROVER=...`、`ROCK_SYNTHETIC_ONLY_PURPOSE=...`、`ROCK_SYNTHETIC_ONLY_EXPIRES_AT=2027-03-31T23:59:59+09:00`（終了予定日と延長分より後の日時を設定）、外部AI送信は管理者が「設定・管理 > AI・モデル > AIゲートウェイ > 外部送信ポリシー」の**「外部AI送信を有効にする／無効にする」**から切り替えます（`PUT /api/ai-gateway/external-ai`）。WebUIの設定はRockのDB（`rock.ai_environment_control.external_ai_enabled`）に環境単位で永続化され、未設定時のみ `ROCK_EXTERNAL_AI_ENABLED` が既定値として使われます（WebUI設定が環境変数より優先）。MCP評価時のみ `ROCK_MCP_ENABLED=true`。期限切れ・未宣言・不正値は実データ環境として扱われ、WebUIからも有効化できません。緊急停止は管理者が画面または `POST /api/ai-gateway/emergency-stop`、再開は `POST /api/ai-gateway/emergency-resume`、状態確認は `GET /api/ai-gateway/policy` で行い、有効/無効の切替・停止・再開は監査ログに記録されます。詳細は [docs/operations.md](docs/operations.md) 第2章を参照してください。

## 開発

| すること | コマンド |
|---|---|
| 全テスト（DB と mock-idp が必要） | `pnpm test` |
| 型検査 | `pnpm typecheck` |
| 画面のビルド | `pnpm build` |
| 画面を編集しながら確認（サーバーは別に起動） | `pnpm dev:web` |
| データベースだけ起動 | `./scripts/db.sh` |
| 合成データを初期状態に戻す（入力した内容は消えます） | `pnpm db:reset` |
| 既存 DB に未適用の移行だけ適用 | `pnpm db:migrate` |
| バックアップ作成（既定 `.local/backups`） | `./scripts/backup.sh` |
| バックアップ復元（訓練は検証用 DB へ） | `./scripts/restore.sh <backup.dump> rock_mvp_test_restore_check` |
| mock-idp を起動（ID 連携テスト用） | `docker run --rm -d --name rock-mock-idp -p 127.0.0.1:7070:7070 --add-host=host.docker.internal:host-gateway -e MOCKIDP_BASE_URL=http://127.0.0.1:7070 ghcr.io/ssojet/mock-idp@sha256:d92068e81b94fe465953dc198080ce9005a53518a3e1637bb953349deab76f14` |

 `pnpm test` は `packages/db/test/*.test.ts`（移行・RLS・監査追記専用・020の提案終端/事故台帳ガード・021の適用実行者CHECKを含む12テスト）、`apps/web/test/*.test.ts`（Nobitaの10テスト・AIアシスタント会話履歴の5テスト・提案UI/停止画面の7テスト・jsdom実DOMテスト15件（`dealDrawerDom` 10件・`aiPolicyPanelDom` 5件））、`apps/server/test/*.test.ts`（273テスト。AIアシスタントの設定・権限・ツール・エラー処理・並行実行、外部AI送信WebUIトグル（管理者限定・緊急停止中409拒否・空テーブルからの`pg_blocking_pids`待機2件確認付き初回並行更新監査整合・ロック待ち中の宣言失効409拒否・未宣言/期限切れ409・エラーコード・SSO/Origin/CSRF）、ポリシーDB障害時状態、プロバイダーAPIキー登録・モデル別Effort対応・OpenCodeセッション・OpenAI Responses API・タイムアウト・中断、P0-3提案（ルールv3・F7・N10・N11・D39/R1〜R5/R7/R8/R11/R12/R14・WP3の停止2区分/事故台帳/番号検証・WP4の適用入口/起動検査・WP5の原子的適用/冪等性/競合/D5/D32/D13/L5基準日付・項目集合厳密検証/実ハンドラ＋`pg_blocking_pids`待機確認による適用vs却下・修正版・期限切れパージ両勝敗順・未期限切れパージ並行・担当替え無書き込み・WP6の調査/突合CLIを含む）、旧議事録アシスタント停止・本番ガードのテストを含む）を順に実行します（合計 **322テスト**）。OIDC / SAML / SCIM のテストは `127.0.0.1:7070` の mock-idp に接続します。Docker Desktop では mock-idp コンテナからホストの SCIM 受信サーバーへ `host.docker.internal` で届くよう `--add-host=host.docker.internal:host-gateway` を付けます。CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)）でも同じイメージを digest 固定でサービスとして起動します。

mise をシェルで有効にしていない場合は、`pnpm` の前に `mise exec --` を付けます。テストを並列で走らせる場合は `ROCK_DB=rock_mvp_test_<slug>` を指定すると専用 DB を使えます。

## 構成

| 場所 | 中身 |
|---|---|
 | `apps/server` | API（Hono）。`src/usecases.ts`（商談・取引先）、`src/modules/*`（担当者・リード・タスク・商品/見積・文書・タイムライン・予測・管理・認証・SCIM）、`src/authz.ts`（AccessKit 層①）、`src/draflow.ts`（Draflow 承認）、`src/runtime-config.ts`（本番起動ガード） |
 | `apps/web` | 画面（React、Tailwind CSS、Loopo のデザイントークン）。`src/views/*`、`src/ui/{TimelineFeed,NobitaEditor,DocumentsDialog,CustomFields,GlobalSearch,DashboardGrid,EChart}.tsx`（分析・予測の可視化にECharts、レイアウトにGridStack.js） |
 | `packages/db` | 凍結ベースライン `schema.sql` と番号付き移行 `migrations/*.sql`、移行ランナー、`rock_app` 最小権限、テナント RLS、追記専用監査、`visible_users` 関数、合成データ |
| `vendor` | AccessKit / TimelineKit / Nobita / Draflow のビルド成果物・ライセンス・SHA-256（[vendor/README.md](vendor/README.md)、[vendor/draflow/README.md](vendor/draflow/README.md)） |
 | `docs` | 仮説、権限、ID 連携、データ正本・テーブル分類（`data-ownership.md`）、OSS 組み込み、運用（移行・バックアップ/復元）、残リスク |
 | `scripts` | 起動、DB 起動、バックアップ（`backup.sh`）、復元（`restore.sh`） |

## 主な割り切り（詳細は各ドキュメント）

 - 既定の `dev` 認証は仮ログイン。本番・公開には `sso` と HTTPS が必須で、`ROCK_ENV=production` では設定不備や `dev` 認証を起動時に拒否。
- `outbox_event` は通知・Webhookの配送ワーカーが処理します（イベントごとの再試行・指数バックオフあり）。
 - 監査ログは `rock_app` の UPDATE/DELETE/TRUNCATE 権限剥奪＋トリガーで追記専用。ただし同一テナント内の権限変更と読み取りの直列化（固定 epoch）や監査の完全網羅性・改ざん検知は未実装。
 - テナント RLS はテナント単位の **43表**に適用（コンテキストなしは0行、越境書込み拒否）。対象外の5表（`tenant` / `sales_role` / `app_user` / `ai_environment_control` / `schema_migration`）を含め全48表の分類は [docs/data-ownership.md](docs/data-ownership.md)。
- 限定パイロット前の残課題：実 IdP でのブラウザ E2E、クラウド環境での TLS/リバースプロキシ/監視、オフサイトバックアップ自動化、ペネトレーションテスト。仮説は未実施・未検証で、D22により30分検証を限定的な2bの開始条件から外し、2b内の上長・担当者への聞き取り（2組以上）と本格展開前のPO確認に置き換えた（仮説が支持されたという意味ではない）。詳細は [docs/operations.md](docs/operations.md)。
 - Phase 1〜3 および Phase A として、組織管理・通知（外部メール/Slack オプトイン配送含む）・予実・分析レビュー（ECharts＋GridStack.jsによるカスタマイズ可能なダッシュボードを含む）・CSV移行（取引先/担当者/商談）・重複検知/統合・Excel向けCSV出力・見積PDF/消費税/採用見積/有効期限確定ガード・`pg-boss` 非同期ジョブ基盤・承認エンジン既定 `host` 化・確率/停滞日数の設定化・保持/匿名化・Webhook・読み取り専用APIトークン/MCP・議事録からのルールベース更新案（旧アシスタント経路はD6で既定停止中）・保存済み提案のルールv3プレビュー・SCIMグループのオプトインロール同期まで実装済み。外部カレンダー/メール双方向同期、外部LLMによるAI更新案、業種テンプレートは未実装または顧客・同意待ちで見送り。詳細と残リスクは [docs/oss-integration.md](docs/oss-integration.md) 第8章以降。
- Draflow の既定台帳は SQLite。複数インスタンス運用では PostgreSQL 台帳を推奨。
- カスタム項目・検索・CSV 取込・監査 API・SSO は本バージョンで追加したが、本番向けの総合的な監査・ペネトレーションテストは未実施。

## ライセンス

[MIT](LICENSE)。使用している第三者の素材・依存関係は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。安全上の問題は [SECURITY.md](SECURITY.md) の方法で知らせてください。
