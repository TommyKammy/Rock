# Rock v0.2 — 自作 OSS を組み込んだ汎用 CRM/SFA

Rock は「営業担当者が商談を更新するだけで、マネージャーが報告を集めなくても案件の現状と停滞を把握できるか」を検証する、合成データ専用の実験プロジェクトです。v0.2 では、作者の自作 OSS 4 つを組み込み、商談管理だけでなく見込み客から受注・承認までの一連の営業プロセスを扱えるようにしました。

これは実運用向けの完成品ではなく、**何ができて何が残っているかを正直に示す開発スナップショット**です。実際の顧客データを入れる前に [docs/mvp.md](mvp.md) と [SECURITY.md](../SECURITY.md) の制限を確認してください。

> **更新（2026-12-23）**：Phase 0 の土台改善と一部の日常運用機能を追加しました。最新の実装・検証件数・残課題は **第8章** を参照してください。第4章は v0.2 時点の記録です。

## 1. 自作 OSS の組み込み

| OSS | 版・固定 | 組み込んだ場所 | 役割 |
|---|---|---|---|
| [AccessKit](https://github.com/TommyKammy/AccessKit) | 0.1.0 Developer Preview, commit `137178f55415426d365abeb79863312156222232` | `apps/server/src/authz.ts`（`@accesskit/core` + provider-casl + protector-json） | 層①の機能・項目権限。`compilePolicy` / `authorize` / `projectRead` / `validateWrite`。`Deal` の `management_note`・`owner_id` を部下から隠す／書かせない |
| [TimelineKit](https://github.com/TommyKammy/TimelineKit) | 0.5.1, commit `4f3e198` | `apps/server/src/modules/timeline.ts`、`apps/web/src/ui/TimelineFeed.tsx`、`src/lib/timeline-*.ts`（`@timelinekit/core` + `element`） | 商談の活動・変更履歴を表示する標準フィード。署名付きカーソル、標準コメント投稿、日本語辞書、ホスト renderer |
| [Nobita](https://github.com/TommyKammy/Nobita) | 0.1.1, commit `58eb31e` | `apps/web/src/ui/NobitaEditor.tsx`、`DocumentsDialog.tsx`、`apps/web/vendor/nobita`（core / element / react） | 議事録・メモのリッチ文書エディタ。Rock がタイトル・文書 ID・版・権限・保存先を持つ |
| [Draflow](https://github.com/TommyKammy/Draflow) | 0.1.0 Developer Preview, commit `028e57c` | `apps/server/src/draflow.ts`、`apps/server/draflow/quote-discount-approval.json`、`vendor/draflow` | 値引き承認ワークフローの進行役（NodeHost をプロセス内実行）。承認の正本は Rock の DB |

固定 tarball の SHA-256 は [vendor/README.md](../vendor/README.md)、Draflow の詳細は [vendor/draflow/README.md](../vendor/draflow/README.md)、AccessKit の完全な権限表と差分は [docs/access-control.md](access-control.md) にあります。MIT ライセンスと第三者通知は [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) です。

### 1.1 AccessKit：層①と層②

- 層①（AccessKit）：`rep` / `manager` / `admin` の実効ロール（`rep` に `manager`・`admin` を加算）。catalog は 8 resource types・45 actions・121 grants。
- 層②（SQL）：`visible_users(tenant, user)` による担当者・上長系の可視範囲。不可視・不存在・アーカイブ済み・不正 ID は同じ 404 にします。
- `update` の管理項目（`owner_id`・`management_note`）を `rep` が送ると 422 `FIELD_NOT_ALLOWED`。拒否は本体ロールバック後に別トランザクションで監査へ best-effort 記録します。
- AccessKit は enum・範囲・動的カスタム項目まで見ないので、ホストの `validation.ts` と各モジュールでドメイン検証します。
- 詳細な保証・保証しないこと・残課題は [docs/access-control.md](access-control.md) を参照。

### 1.2 TimelineKit：活動フィード

- `GET /api/deals/:id/timeline/context` で scope・viewerKey・capabilities を取得し、`GET /api/deals/:id/timeline?limit=&cursor=&eventType=` で TimelineKit v1 のページを返します。
- `deal_event` の kind を `comment.created`・`record.created`・`record.fieldsChanged`・`rock.call` / `meeting` / `email` / `task` / `quote` / `document` に写像。`management_note` など読めない項目の変更は **LIMIT・ORDER BY の前に SQL で除外**するため、ページ境界やフィルタにも混ざりません。
- cursor は tenant・viewer・deal・eventType・TTL（900 秒）・権限版と最後のイベント ID＋時刻（マイクロ秒）を HMAC-SHA256 で束縛。改ざん・期限切れ・別利用者などは 410。`ROCK_TIMELINE_CURSOR_SECRET` 未設定時はプロセス起動ごとのランダム値です。
- コメント投稿 `POST /api/deals/:id/timeline/comments` は closed DTO、送信者を `ctx.userId` に固定、冪等（同一 submissionId・同一内容は同じ receipt、異なる内容は 409）、最大 6,000 UTF-8 bytes。投稿は `deal_event` の `note` として保存し、`touched_at` を更新（商談の version は増やさない）し、監査と outbox に記録します。本文は監査・outbox に保存しません。
- UI は `DealDrawer` 内の `<timeline-kit>`。Loopo の CSS トークンを `--timeline-*` に写像し、日本語辞書・JST 表示・内部メモ向け renderer を使います。
- 既存の「活動を記録」フォーム（メモ・電話・面談・メールを `POST /deals/:id/notes` で記録）も残しています。TimelineKit の標準 composer はコメント専用で、電話・面談・メールはクイックフォームから記録します。

### 1.3 Nobita：議事録・メモ

- `GET/POST /api/deals/:id/documents`、`GET/POST /api/accounts/:id/documents`、`GET/PATCH /api/documents/:id`、`POST /api/documents/:id/archive`。
- 文書は `note_document` に保存（`doc` はプレーンな JSON オブジェクト、最大 512KiB）。商談文書は商談の可視性、取引先文書は取引先オーナーの可視範囲に従います。不可視・不存在は同じ 404。
- 更新は `version` による楽観ロック（409）。`title` のみ更新なら AccessKit の `assertAllowed`、`doc` のみ更新なら `assertAllowed`、タイトルを変更する場合は `validatePatch` を通します。作成・更新・アーカイブは監査と outbox、商談文書は `deal_event(kind='document')` と `touched_at` 更新も行います。
- UI は商談・取引先ドロワーの「議事録」ボタン → `DocumentsDialog`。一覧、新規作成、Nobita での編集（閲覧モード切替）、保存、版競合表示、読み直し、未保存破棄確認があります。文書のアーカイブは API のみで、UI ボタンは未実装です。
- `apps/web/vendor/nobita` はビルド済み JS/d.ts 132 ファイルを同梱し、bare の内部 import を相対パスへ書き換え、`sourceMappingURL` を除去しています。実行時に外部 CDN は使いません。
- Nobita の Doc JSON 形式をそのまま保存し、Rock のタイトルを正本にします（Nobita 内蔵タイトルは非表示）。新規文書でタイトルだけ保存した場合、親（`DocumentsDialog`）が空の Doc オブジェクトを補います。

### 1.4 Draflow：値引き承認

- 商品 `GET/POST/PATCH /api/products`（作成・変更・アーカイブは admin のみ、version CAS、code 重複 409）と、見積 `GET/POST/PATCH /api/quotes`、`submit` / `confirm` / `withdraw` / `cancel` / `retry-approval`、承認 `GET /api/approvals`・`GET /api/approvals/:id`・`POST /api/approvals/:id/decide`。
- 値引き・最低単価判定：閾値は `ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP`（既定 1,000bp = 10%）。`discount_total × 10000 > subtotal × threshold_bp` で要承認です。さらに商品明細ごとに最低単価（`min_unit_price`、未設定の場合は基準定価）を下回ると `below_min_price` で要承認となります（カタログ定価を下回る `unitPrice` はその差額を値引きとして合算し、定価は明細に `list_unit_price` としてスナップショット保存）。商品を選ばない自由明細は値引き率に関係なく常に要承認です。
- 金額はサーバーで BigInt 計算し、`quotes` / `quote_lines` の合計上限 CHECK（10^12）と API 検証の両方で守ります。クライアントから `subtotal` 等を送っても 422 です。
- 状態：`draft → pending_approval → approved | rejected`、`approved → confirmed`、`draft/rejected/pending_approval/approved → canceled` など。`pending_approval` と `approved` の内容は編集禁止で、変更したい場合は取り下げて下書きに戻します。
- 承認レコード `quote_approval` は `content_revision`・`content_hash`・`policy_version`・`engine`・`run_id`・`status` を持ち、未完了の申請は見積ごとに最大 1 件（部分一意インデックス）。申請者の自己承認・別チームの上長による承認は 403。判断時は通知や Draflow の表示を信用せず、Rock の DB のハッシュ・ポリシー版・可視性を再検証します。
- Draflow は `@draflow/core` / `human-task` / `nodes` / `runtime` / `storage` / `host-command` と非公開 NodeHost ビルドを `vendor/draflow` に固定。既定の台帳は SQLite（`ROCK_DRAFLOW_LEDGER`、既定 `.local/draflow/ledger.sqlite`）、`recordRef = rock-quote-approval:<approvalId>`。`host` は新規申請の既定エンジン（`ROCK_APPROVAL_ENGINE=draflow` でオプトイン）で起動時に固定し、障害時も自動で切り替えません。既存の申請は保存済みの `engine`（`draflow` / `host`）に従って判断・取消・再配送・確定します。Draflow 停止時の `pending_dispatch` は `draflow` 選択時の申請に適用されます。テナント全体の移行前確認（未完了 Draflow 申請・未配送件数と `readyForHostOnly`）は管理者限定の `GET /api/approvals/engine-status` で取得できます。
- Draflow が停止・未起動のときの申請は `pending_dispatch` として残り、確定はできません。管理者は `retry-approval` で再送できます。承認理由が発生しない見積（値引き率が閾値以下・最低単価以上・自由明細なし）は Draflow 停止中でも通常確定できます。
- 承認後、申請者（または権限ある利用者）が `confirm` すると、再計算した内容ハッシュ・版・ポリシー版・承認状態を検証したうえで見積を `confirmed` にし、同じトランザクションで商談の金額を確定額へ同期し、`deal_event(kind='quote')` を記録します。確定は何度送っても同じ結果です。
- 本番の複数インスタンス運用では Draflow の PostgreSQL 共有台帳を推奨します（現実装の既定は SQLite）。

## 2. v0.2 で追加・拡張した CRM 機能

| 領域 | できること | 主な API（すべて `/api` 配下） |
|---|---|---|
| 取引先 | 一覧・検索、Web/電話/住所/説明/カスタム、オーナー変更、アーカイブ（進行中商談があれば 409）、詳細（可視の担当者・可視の商談のみ） | `/accounts`, `/accounts/:id`, `POST /accounts/:id/archive` |
| 担当者 | 検索（氏名・メール・部署・取引先名）、取引先フィルタ、作成・編集・アーカイブ、主担当、version CAS | `/contacts` |
| リード | 検索・状態/担当者フィルタ、作成・編集・アーカイブ、`POST /leads/:id/convert` で取引先＋担当者＋商談を同一トランザクション作成。再送・同時実行でも重複しない | `/leads` |
| タスク | ToDo / 電話 / 打合せ / メール、期限・状態・担当者・リンク先フィルタ、完了（冪等、商談に活動記録・停滞解除）、アーカイブ。担当者変更は上長以上 | `/tasks`, `POST /tasks/:id/complete` |
| 商品・見積 | 商品カタログ、見積ドラフト、明細編集、値引き承認申請・取下げ・確定、承認受信箱、却下後の再編集 | `/products`, `/quotes`, `/approvals` |
| 予測 | 可視の進行中商談からステージ確率（10/25/50/75/100/0%）で加重した金額を月別・担当者別・ステージ別に集計。上長以上はスナップショット撮影、読取時は常に現在の可視行だけで合計 | `GET /forecast`, `/forecast/snapshots` |
| カスタム項目 | 対象は deal / account / contact / lead。型は text / textarea / number / integer / date / boolean / select。admin が定義を作成・編集・無効化。既存値は項目を無効にしても保持 | `/custom-fields` |
| 監査・管理 | 監査ログ（成功・拒否・失敗、最大 500 件、admin）、利用者一覧（admin）、CSV エクスポート（商談・取引先・担当者・リード・見積。上長以上。商談・担当者・リード・見積は可視範囲のみ、取引先はテナント内の全非アーカイブ取引先）、リード CSV 取込（上長以上、RFC 4180、dry-run、行単位エラー、重複スキップ、500 行・512KiB 上限） | `/audit`, `/admin/users`, `/exports/:resource`, `POST /imports/leads`, `GET /search?q=` |
| 画面 | 左ナビに 案件の状況 / ボード / 商談一覧 / 取引先 / 担当者 / リード / タスク / 見積 / 予測 / 設定・管理。日本語 UI、Loopo デザイン、レスポンシブ | `apps/web/src/views/*` |

補足：

- カスタム項目は **deal / account / contact / lead の作成・更新 API と各フォーム**で検証・保存・編集できます。対象オブジェクトの読取権限がある人は値も見られます。項目単位の追加 ACL や PII マスキングは未実装です。
- 横断検索 API `GET /search?q=`（要ログイン）は実装済みですが、専用の検索画面は未実装です。
- 監査ログの画面は admin のみ。CSV 取込・出力は行単位の監査・outbox を記録します。
- 既存の仮説検証（停滞・ボード・商談ドロワー）の動きは維持しています。

## 3. ID 連携・SCIM

- **OIDC**：openid-client 6.9.1。Authorization Code + PKCE、state/nonce、issuer/audience/署名/nonce 検証、`enableNonRepudiationChecks`。初回は検証済みメール一致で既存 `app_user` に紐付け、以後は issuer+subject のみで解決。JIT 作成はしません。
- **SAML**：@node-saml/node-saml 5.2.0。SP-initiated の Redirect、署名・issuer・audience・Destination・Recipient・InResponseTo・期限検証、DOCTYPE/ENTITY 拒否、`saml_replay` で同一 Assertion の再送拒否。Okta（Response+Assertion 署名）と Entra（Assertion のみ署名）の両方をテスト。暗号化 Assertion は未対応です。
- **SCIM 2.0**：Bearer トークンからテナントを決定（`ROCK_SCIM_TOKENS` または `ROCK_SCIM_TOKEN`+`ROCK_SCIM_TENANT_ID`）。Users の作成・取得・一覧・フィルタ・ページング・PUT/PATCH（Entra/Okta 方言）・DELETE（論理削除）。無効化・削除で既存セッションを同一トランザクションで失効。最後の管理者の無効化は拒否。Groups は台帳で、所属変更は `app_user.role_id` を直接変えません。
- `sso` モードでは `x-rock-user` を無視し、不透明ランダムトークンの HttpOnly Cookie（DB には SHA-256 ハッシュのみ保存）を使用。状態変更は Origin 一致または `X-Rock-CSRF: 1` を要求。ログアウトでセッション失効。
- 画面：`GET /api/auth/providers` が OIDC / SAML の設定有無を返し、SSO モードの未ログイン画面にログインボタンを表示。ログイン後は `/me` でセッションを確認します。
- 詳細な環境変数・攻撃ケース・残リスクは [docs/identity.md](identity.md)。**OIDC の初回メール一致は IdP のメールクレームへの trust-on-first-use**、Entra は `email_verified` を送らないため欠落を許容します。

## 4. 検証結果（ローカル、2026-12-22）

- `pnpm typecheck`：成功（packages/db・apps/server・apps/web）。
- `pnpm build`：成功。Vite のチャンクサイズ警告（Nobita を含む main chunk が約 1MB）のみ。コード分割は今後の改善候補。
- `pnpm test`：**133 tests / 133 pass / 0 fail**（PostgreSQL 18.7、mock-idp 実コンテナ使用）。
  - 内訳の例：既存 API 7、AccessKit ポリシー回帰 12＋4、担当者 11、リード 13、タスク 16、商品・見積 5＋Draflow 統合 4、TimelineKit 6、Nobita 文書 6、予測 8、管理 17、カスタム項目統合 4、OIDC 7・SAML 5・SCIM 6・認証プロバイダー探索 2（mock-idp conformance は Entra / Okta 両方言で 24 pass / 0 fail / 0 warn）。
- 実ブラウザ受け入れ（Playwright Chromium、実サーバー＋隔離 DB＋実 Draflow SQLite 台帳、コンソールエラー 0・ページエラー 0）：
  1. 管理者が設定画面からカスタム項目 `e2e_note` を作成 → 一覧に反映。商談 CSV をダウンロードしヘッダー確認。リード CSV を確認 → 取込 → 一覧 API に反映。
  2. 担当者 青木が 15% 値引き見積を申請（Draflow が承認をバインド）→ 上長 白石が承認受信箱から確認・承認 → Rock の見積が `approved` になる。
  3. 青木が取引先をカスタム項目「従業員数 321」付きで作成 → 取引先ドロワーに表示。議事録ダイアログで Nobita に本文を入力して保存 → `GET /accounts/:id/documents` に Doc JSON（本文 1 ブロック）が保存される。
  4. 青木がリード「見込み商会1」をコンバート → 商談ドロワーが開く。追加したカスタム項目と既存の「競合」「決裁状況」を編集して保存 → API が返す `custom` と履歴イベントに反映。TimelineKit の composer からコメント投稿 → フィード先頭に表示。商談議事録を Nobita で新規保存 → 文書一覧に反映。
  5. タスクを画面から完了。承認済み見積を画面から確定 → 商談金額が確定額（85,000円）に同期。
- 各モジュール単体の専用 DB テストと、最終的な共有 `rock_mvp_test` での全 133 件実行の両方を確認。
- 仕上げ前に **Claude Code Opus 5.6 High Effort** へ2回相談しました。初回は AccessKit を先に導入する順序と quote/approval の版・内容ハッシュ設計、2回目は完成前の挑錯レビューです。2回目で見つかった P1 3件（活動記録後の楽観ロック基準のずれ、Nobita 保存中の入力上書き、SSO 時の /api/users 全テナント露出）と P2 2件（TimelineKit の未送信下書き消失、長大なカスタム履歴）を修正し、回帰テストを追加しました。
- 追加のブラウザ回帰（Playwright、最終ビルド）：上長が並行更新 → 担当者が活動記録 → 担当者が金額を保存すると **409** になり上長の値が保持されること。TimelineKit の未送信下書きが refresh 後も残り、閉じると破棄確認が出ること。Nobita は保存中にタイトル・本文が編集不可で、読み直し後は下書きが残らないこと。すべて合格し、想定した 409 以外のコンソールエラー・ページエラーは0件でした。
- **実測していないこと**：GitHub Actions 上の実行（workflow は更新済みだがローカル Docker Desktop のみ）、SSO モードでのブラウザ通しログイン（OIDC/SAML の HTTP フローは自動テストで確認）、負荷・ペネトレーションテスト、実 IdP での運用。

## 5. デモシナリオ

1. **仮説の確認**：青木（担当者）/ 白石（上長）でログインし、[docs/mvp.md](mvp.md) の手順を実施。
2. **リードから受注まで**：リード「見込み商会1」を変換 → 商談ドロワーで次の一手・カスタム項目を更新 → TimelineKit にコメント、Nobita に議事録。
3. **値引き承認**：青木で見積を作成し、値引き 15% を入力して「承認を申請」。白石の「見積」→「承認待ち・承認履歴」→「確認して判断」→「承認する」。青木の見積一覧で状態が承認済みになるのを確認し、「確定する」で商談金額が同期される。
4. **権限の確認**：青木には上長メモの項目も履歴も見えない。白石には見える。青木が担当者・商談のオーナーを変えようとすると 422 で拒否され、監査ログ（森川）には拒否が残る。
5. **管理**：森川（管理者）で「設定・管理」を開き、カスタム項目の追加・無効化、監査ログの絞り込み、CSV の出力・取込を確認。
6. **ID 連携（上級）**：`docs/identity.md` に従い mock-idp を起動し、`ROCK_AUTH_MODE=sso` で OIDC / SAML ログイン、SCIM の Users / Groups 操作、無効化の即時失効を確認。

## 6. 既知の制限・残リスク（v0.2 時点。Phase 0 での解消・更新は第8章）

**認証・テナント**

- 既定の `dev` 認証は仮ログイン。本番では `sso` と HTTPS が必須。
- SSO は `ROCK_TENANT_ID` の単一テナント。SAML の暗号化 Assertion は未対応。OIDC 初回のメール検証は IdP クレーム依存（上述）。
- SCIM は enterprise 拡張（department 等）を受理するが `app_user` に列がなく未保存。tombstone 後に同一メールで再作成すると 409（`user_name`/`external_id` を NULL にしメールは残すため）。
- SCIM Groups は台帳のみでロール・AccessKit 権限に自動反映しない。既定ロールは非 admin のみ許可。
- RLS はない。テナント分離は `tenant_id` 列とクエリ条件。DB 接続情報が漏れれば防御なし。

**権限・監査**

- AccessKit の固定 epoch `rock-access-v1` により、権限変更と読み取りの間に「返却直前の再確認」や失効の厳密な直列化はない（[docs/access-control.md](access-control.md)）。
- 拒否監査は本体トランザクションのロールバック後に別トランザクションで best-effort。拒否監査自体の失敗は元の拒否を優先して握りつぶす。すべての拒否経路を網羅する保証はない。
- 監査テーブルはアプリから追記のみだが、DB の追記専用ロール分離・改ざん検知チェーンはない。監査 detail は金額・メモ等の値そのものを保存しない方針。
- `overview.moves` など一部の集計・概要、`custom` 値、検索結果の副題には AccessKit の項目単位保護が及ばない。`custom` はオブジェクトの読取権限に従う。
- カスタム項目の定義変更・無効化は既存値を保持するが、値の暗号化・項目別マスキングは未実装。

**データ・非同期**

- `outbox_event` は同一トランザクションで記録し、通知・Webhookの配送ワーカーが処理します（イベントごとの再試行・指数バックオフあり。DLQ・pg-boss連携は未実装）。
- MCP の読み取り専用サーバー、外部カレンダー/メール同期、メール送信、見積 PDF、複数通貨は未実装。
- アーカイブ以外の削除・保持ポリシー、バックアップ手順、本格的な監査エクスポートは未整備。
- 予測はステージ確率と可視商談の金額のみ。過去の実績に基づく確率学習はしない。
- 検索 API はあるが専用画面はない。

**TimelineKit / Nobita / Draflow**

- TimelineKit の cursor secret 未設定時はプロセスごとのランダム値。複数インスタンスや再起動をまたぐ cursor 継続には `ROCK_TIMELINE_CURSOR_SECRET` の共有設定が必要。
- コメント冪等 receipt は専用テーブルではなく `audit_event.detail` に保存（本文なし・fingerprint のみ）。本格運用では専用テーブル推奨。
- TimelineKit の標準 composer と既存の簡易活動フォームは並存。コメント投稿の正規化（LF・trim なし・6,000 UTF-8 bytes）と旧 API の上限（2000 文字・trim）は異なる。
- 文書アーカイブは API のみで UI 未実装。文書の同時編集マージはなく version 競合で 409。Nobita はビルド成果物同梱のため、依存の脆弱性追跡は通常の npm 依存と別に管理が必要。バンドルサイズも大きい。
- カスタム項目変更の履歴は key: value の要約表示で、項目の日本語ラベルではなく内部キーを表示する。
- Draflow の既定台帳は SQLite で、プロセス内 NodeHost は単一プロセス前提。複数インスタンス・高可用性は要 PostgreSQL 台帳と別途設計。
- Draflow が停止中の申請は `pending_dispatch` のまま残る。再試行は上長以上が画面または API から行う。`quote_approval` が pending のまま承認エンジンを切り替えると古い申請は自動移行しない。
- 見積・商品の削除はなく、無効化・アーカイブ・キャンセルで運用する。
- Draflow NodeHost のワーカーが実行中に故障した場合、Rock は同じ故障インスタンスを保持し続けます。そのプロセスでは `retry-approval` でも回復しないため、プロセスを再起動してから再試行してください（`pending_dispatch` の申請自体は Rock の DB に残ります）。

## 7. 次にやるなら

1. 本番相当の認証・認可受入：ADR の受入、RLS または単一ビュー、AccessKit ポリシーの epoch/失効改善、追記専用監査ロール、ペネトレーションテスト。
2. outbox 配送ワーカーと失敗時再送・監視、Draflow PostgreSQL 台帳への切替。
3. SSO のブラウザ E2E を含む CI 実機確認、SAML 暗号化 Assertion、プロバイダー別メール検証ポリシー、SCIM enterprise 属性・ロール連携の設計。
4. 専用検索画面、文書アーカイブ UI、コード分割による初期ロード改善、文書共同編集。
5. 実データ投入前のデータ分類・保持削除・バックアップ・災害復旧手順。

## 8. Phase 0 改善（2026-12-23 追記）

Claude Code Opus 5.6 High Effort の評価・ロードマップ提言とレビュー指摘を受け、Phase 0（実データを入れる前の土台）と Phase 1 の一部を実装しました。第4章のテスト件数・検証は v0.2 時点（2026-12-22）の記録で、最新の状態は本章が優先します。

### 8.1 実装したこと（マイルストーン別コミット）

| コミット | 内容 |
|---|---|
| `116c5ad` | **リード変換応答の権限投影と可視性**。再送時に生SQLで `management_note` を返していた漏えい経路を修正。既存の `readDeal` / `readVisibleContact` を通し、担当替え後に不可視になった商談は404。回帰テスト追加 |
| `f0ed427` | **番号付きスキーマ移行 + 顧客接点ベースの停滞判定**。`schema.sql` を凍結ベースライン001とし、`migrations/002_contact_timestamps.sql` で `last_contact_at` を追加・旧行は `touched_at` から埋戻し。電話・面談・メールの活動記録と同一種別タスク完了だけが顧客接点。上長メモ、金額・日付・ステージ編集、社内メモ、議事録、ToDo完了では停滞は解除されない。移行履歴・SHA-256検証、旧DBからの更新テスト、`pnpm db:migrate` 追加 |
| `5b67544` | **DBロール分離・テナントRLS・監査追記専用**。HTTPアプリは非所有者 `rock_app` で接続。`tenant_id` を持つ業務22表に `tenant_isolation` RLS（コンテキストなしは0行、越境書込みは拒否）。`audit_event` はロール権限剥奪＋トリガーで UPDATE/DELETE/TRUNCATE を拒否。所有者接続は setup・移行・テスト専用 |
| `67c40a7` | **本番設定ガード・ヘルスチェック・バックアップ/復元**。`ROCK_ENV=production` では dev 認証・HTTP公開URL・既定パスワード等を起動時に拒否。`main.ts` は `openAppDb()` のみ使用。`GET /api/healthz`。`scripts/backup.sh` / `restore.sh`（SHA-256検証、上書き保護、復元後の移行・件数確認）。手順は [docs/operations.md](operations.md) |
| `f34c9ad` | **日常運用の機能改善**。リード変換で既存の取引先・担当者を選んで再利用可能（重複作成防止、担当者は層②可視性を検証、監査に再利用フラグ）。ヘッダーの「検索」から商談・取引先・担当者・リードを横断検索できる画面を追加（既存の `/api/search` を利用） |

### 8.2 検証結果（2026-12-23、最新）

- `pnpm typecheck`：成功。
- `pnpm build`：成功（Vite の約1MBチャンクサイズ警告のみ）。
- `pnpm test`：**145 tests / 145 pass / 0 fail**。
  - `packages/db` 5件：旧v0.2 DBからの移行とチェックサム検証2件、RLS・最小権限・監査追記専用3件。
  - `apps/server` 140件：既存の全テストに、停滞判定回帰2件、本番設定ガード・ヘルスチェック3件、リード変換の投影漏えい1件・既存再利用1件を追加。OIDC/SAML/SCIM の mock-idp 実コンテナ検証も継続して合格。
- **実ブラウザ確認**（隔離DB・ポート8798・Chromium）：ヘッダーの検索から商談を検索してドロワーを開けること、リード変換画面で既存の取引先・担当者を選び再利用でき、結果ダイアログとAPIに同じIDが反映されることを確認。コンソールエラー・ページエラー0。
- **既存DB移行の実地確認**：事前から存在したデモDB `rock_mvp` をデータ保持のまま移行（商談54件維持、`last_contact_at` 54件埋戻し、001〜003適用）。
- **バックアップ→復元訓練**：`rock_mvp` のダンプを復元用DBへ復元し、商談54・取引先18・利用者9・最新移行003が一致することを確認。
- 未検証：GitHub Actions 実機、クラウド環境でのデプロイ、実 IdP でのブラウザ通しログイン、負荷・ペネトレーションテスト。実際の営業チームによる30分検証は、2026-12-25のD22（ADR-0007 v3.3）で限定的な2bの開始条件から外し、2b内の上長・担当者への聞き取り（2組以上）と本格展開前のPO確認へ置き換えた。

### 8.3 残る制限・リスク（更新）

- RLS の対象外は `tenant` / `sales_role` / `app_user` のディレクトリ表。同一テナント内の権限変更と読み取りの直列化（固定 epoch）は未解決。
- 実顧客データ投入前の条件のうち、協力チーム3組の30分検証はD22（ADR-0007 v3.3）で限定的な2bの開始条件から外した（POが残余リスクを記録し、2b内で聞き取り、本格展開は結果または同等の検証をPOが確認するまで行わない）。実 IdP 通し確認、クラウド配備・TLS・監視、オフサイトバックアップ自動化は引き続き未完了。ロードマップ上の Phase 0 は一部完了であり、完了宣言ではない。
- 一覧のページング、CSV移行（取引先・担当者・商談）、重複検知・統合、見積PDF・消費税・採用見積、保持削除は未実装（outbox配送ワーカー・通知・組織管理・一括担当替え・予実管理は後続ラウンドで実装済み）。
- Phase 1 の日常運用機能は、今回はリード変換の既存先再利用と検索画面のみ実装した。

### 8.4 次にやるなら（更新）

1. **Phase 0 の残り**：実 IdP でのブラウザ E2E を通したクラウド配備、監視・オフサイトバックアップ運用、一覧ページング。協力チーム3組の30分検証はD22で限定的な2bの開始条件から外し、2b内の聞き取りと本格展開前のPO確認へ置換した。
2. **Phase 1 の日常運用**：組織管理と一括担当替え、取引先・担当者・商談のCSV移行と重複統合、承認・期限通知、予実管理、見積PDF・消費税・採用見積。
3. **Phase 2 以降**：カレンダー連携（GoogleかMicrosoftの一方）、営業プロセス設定化、保持削除、定型レポート、公開API/Webhook。差別化機能は実績データを見てから判断。

## 9. Phase 1 残り〜Phase 3 先行実装（2026-12-23、Opusレビュー反映）

Phase 1 のうち組織・通知・目標・レビュー/分析を追加し、Phase 2 の定型レポートと Phase 3 の案件会議・予測ブリッジ・次の一手構造化を先行実装しました。

| コミット | 内容 |
|---|---|
| `4371055` | **組織管理・一括担当移管**：管理者が利用者を追加/編集（氏名・役職・ロール・有効/無効）、自分自身と最後の管理者を保護、ロール変更・無効化でセッション失効。担当移管はプレビュー後に同一Txで進行中商談・取引先・担当者・リード・未完了タスクを移管。受注・失注済みは既定で残し、明示時のみ移管。移管先が参照できないリンクのタスクは移管前に拒否。監査・deal_event・outbox。 |
| `9d86743` | **通知センター＋outbox配送ワーカー**：migration 004で通知表（RLS付き）とoutbox再試行列。承認依頼・承認結果・タスク割当・今日/期限超過のタスク・担当移管を通知。ワーカーは`rock_app`/テナントRLS文脈でSKIP LOCKED処理、イベント毎savepoint、指数バックオフ、1テナントの失敗が他テナントを止めない。通知APIは本人のみ閲覧/既読。ヘッダーに通知ベル。 |
| `0cac035` | **目標と着地見込み（予実）・次の一手期限**：migration 005で月別担当者目標`quota`（RLS付き）と`deal.next_step_due_date`。GET/PUT `/quotas`、可視範囲と管理者/マネージャー権限、目標設定者だけの合計と差額。予測画面に目標・受注済み・進行中加重・着地・差額の表。次の一手期限は履歴`next_step`と要注意に反映し、顧客接点の停滞判定は解除しない。 |
| `6bd57e0` | **分析・レビュー画面**：`GET /reports`（受注率・受注/失注金額・平均営業期間・失注理由・ステージ滞留・活動量・担当者別パイプライン）、`GET /review`（進行中商談の直近変化・停滞・次の一手期限超過・完了予定日超過・要注意サマリー）、`GET /forecast/bridge`（加重額差分を新規/増加/減少/時期変更/受注/失注/対象外に分解し合計一致を検証）。新しいナビ「分析・レビュー」。 |
| `c4b5388` | **Claude Opus 5.6レビュー指摘の修正**：P0の`/review`・`/reports`の管理メモ履歴漏えいを共通の読取可能イベント種別フィルタで遮断。予測ブリッジを撮影者の可視範囲に限定し（部長が課長撮影スナップショットを比較しても西日本の商談を新規と誤認しない）、スナップショット間は撮影範囲の共通部分のみで比較。期限通知の200件 starvationを未通知フィルタで解消。手動移管の既定を進行中商談に限定し、タスクリンク可視性を事前検証。目標合計を目標設定者に限定し、実績のある無効利用者も残す。ロール変更をテナント行ロックで直列化。 |

### 9.1 検証（最新）

- `pnpm typecheck` 成功、`pnpm build` 成功。
- `pnpm test`：**158 tests / 158 pass / 0 fail**（DB 5 + サーバー153）。新規：組織管理3、通知/outbox 4、目標・次の一手3、レポート/レビュー/ブリッジ3（レビュー回帰含む）。
- 既存デモDB `rock_mvp` をデータ保持で移行（001〜005適用）。サーバーは最新ビルドで再起動済み。
- レビュー：Claude Code Opus 5.6 High Effort による差分レビュー（静的分析）。P0 1件・P1 5件の指摘を受け、上記のとおり修正。**追加4画面（組織管理・通知ベル・予実表・分析レビュー）の実ブラウザ通し確認は未実施**（今回はAPI自動テストまで）。
- 未検証：GitHub Actions実機、クラウド配備、実IdPブラウザ通し、負荷・侵入テスト。実チームでの30分検証はD22（ADR-0007 v3.3）で限定的な2bの開始条件から外し、2b内の聞き取りと本格展開前のPO確認へ置換した。

### 9.2 未実装・見送り（ロードマップとの差）

**次に実装する候補（技術的準備のみで可能）**
1. 取引先・担当者・商談のCSV移行と重複検知（統合は後続）。
2. 見積PDF・消費税・採用見積（税率・端数処理の業務決定が必要）。
3. ステージ確率・停滞日数の設定化（`forecast.ts`・`quotas.ts`・`insights.ts` に確率式が重複しているため早めに一本化）。
4. 保持削除・Webhook・SCIMグループのロール反映は、顧客の法務・IdP・配送設計の決定後。

**今回は実装しない（顧客・実データ待ち／見送り理由）**
- 外部カレンダー連携（Google/Microsoft）・メール記録・議事録からのAI更新案：接続先・同意・実績データがなく精度評価できない。
- 読み取り専用MCP：現行の権限付与は人間の利用者向けで、エージェント用の権限・監査設計が先。
- 業種テンプレート・実績ベース確率：利用実績・終了案件の蓄積後。
- 保存ビュー・一括編集・CSV出力のカスタム項目/日本語見出し/BOM、SCIM enterprise属性・グループロール連携。

**現在地**：Phase 1 は一部完了（組織管理・通知・目標・検索・既存先再利用）、Phase 2・3 は一部先行実装（定型レポート・案件レビュー・予測ブリッジ・次の一手期限）。「Phase 1〜3完了」ではない。詳細は非公開の進捗・レビュー記録を参照。

## 10. 追加実装（2026-12-23 第2ラウンド、P1-D・P2-A）

- `c3dbc27` **CSV移行・重複検知/統合・CSV出力改善**
  - 取引先・担当者・商談のCSV取込（`POST /api/imports/accounts|contacts|deals`、管理/マネージャー限定、最大500行・512KB、RFC4180、BOM除去、日本語/英語ヘッダー、dryRun、重複スキップ、行エラー、監査・outbox）。担当者メールで可視範囲の担当割当、取引先名/ID解決、金額・日付・ステージ・失注理由検証。
  - 重複候補検出（`GET /api/duplicates`：取引先は名称/Webドメイン、担当者はメール/電話、リードはメール/会社名+担当者/電話。マネージャーは担当者・リードを可視範囲に限定）。
  - 統合（`POST /api/duplicates/merge`：取引先は担当者・商談・リード変換リンク・タスク・資料・ケース・契約・導入資産・子会社・添付ファイル・カスタムオブジェクトの取引先参照（`lookup_account`）の付け替えとカスタム値補完、重複はアーカイブ。親子関係が循環または最大段数を超える統合は422で拒否。統合の途中で統合元に契約が増えた場合は409（`ACCOUNT_MERGE_CONFLICT`）で全体を取り消し、再実行を促す。担当者は同一取引先のみ許可し商談主担当・商談関係者・タスク・リード変換・ケース・添付ファイルを付け替え。同じ商談の関係者が重なる場合は1件にまとめ、統合先の役割を優先。匿名化済みの担当者を1件でも含む担当者統合は422（`CONTACT_ANONYMIZED`）で全体を拒否。統合の途中で対象の担当者が別の商談に紐づけられた場合は409（`CONTACT_MERGE_CONFLICT`）で全体を取り消し、再実行を促す。リードはタスク付け替え。監査・outboxを同一Tx）。
  - Excel向けエクスポート `GET /api/exports/:resource/enhanced`（UTF-8 BOM・日本語見出し・有効なカスタム項目列）。既存 `GET /api/exports/:resource` は互換維持。Settings画面で拡張エクスポート、4種のCSV取込切替、重複候補の選択統合UIを追加。
  - テスト: `apps/server/test/data.test.ts` 6件。
- `957522f` **営業プロセス設定・実績受注率**
  - migration 006 `rock.sales_process`（テナント単位、RLS付き）：4ステージ確率と停滞日数1〜365日。`GET/PUT /api/sales-process`（更新はマネージャー以上、検証・監査・outbox）。
  - `VISIBLE_DEALS` をテナント設定参照に統一し、予測・目標着地・予測ブリッジ・レポート・`/me.stallDays` に反映。予測スナップショット行は撮影時の確率を保持。既存デフォルト（10/25/50/75、14日）は不変。
  - 実績受注率と、履歴から到達した最高ステージに基づくステージ別実績確率（参考値、可視範囲）を返却。Settingsに確率・停滞日数の編集と実績表示を追加。
  - テスト: `apps/server/test/process.test.ts` 3件。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **167 tests / 167 pass / 0 fail**（DB 5 + サーバー162）。デモDB `rock_mvp` はデータ保持で001〜006まで移行済み。追加UI（CSV/重複/プロセス設定）の実ブラウザ通しは未実施。

**残り**：保持削除・公開API/Webhook・SCIMグループのロール反映（顧客の法務・IdP・配送先設計の決定待ち）、読み取り専用MCP・AI議事録更新案・業種テンプレート（人間向け権限モデル・実績データ・同意待ち）。

## 11. 追加実装（2026-12-23 第2ラウンド後半、P2-Bの一部: Webhook）

- `2afaacf` **HMAC署名付きWebhook（管理画面・配信履歴・再試行）**
  - migration 007: `rock.webhook_endpoint`（テナント単位、URL・署名シークレット・購読イベント・有効/無効）と `rock.webhook_delivery`（pending/delivered/failed、試行回数、レスポンスコード、最終エラー、次回試行、配信完了日時）。両表RLS＋tenant_isolationポリシー付き。
  - 管理API（管理者のみ、拒否は監査）: `GET/POST /api/webhooks`、`PATCH/DELETE /api/webhooks/:id`、`POST /api/webhooks/:id/rotate-secret`、`POST /api/webhooks/:id/test`、`GET /api/webhooks/:id/deliveries`。署名シークレットは作成時・再発行時のみ返し、一覧・監査ログには保存しない。
  - 配信: 内部outboxイベント処理と同一トランザクションで、有効かつ購読一致（`*`またはイベント名）するエンドポイントごとに配信行を作成。ワーカーが `X-Rock-Signature: sha256=<HMAC-SHA256(secret, body)>`、`X-Rock-Event-Type`、`X-Rock-Delivery-Id`、`X-Rock-Attempt` を付けてPOST。5秒タイムアウト、リダイレクト無視、HTTPS必須（非本番のみhttp://127.0.0.1/localhost許可）、本番はURLホストがプライベート/ループバックIP・localhost等の場合に拒否（DNS解決後のIP再検証・リダイレクト追跡は未実装のため、悪意あるDNS応答への対策は残課題）。失敗は最大8回まで指数バックオフ（60秒〜6時間）、8回失敗でfailed確定。
  - Settingsの管理者パネルにWebhook管理UI（追加・イベント指定・有効/無効・テスト送信・署名再発行・削除・最新配信状態）を追加。
  - テスト: `apps/server/test/webhooks.test.ts` 3件（権限/検証/シークレット非露出、署名検証とフィルタ、無効化・再試行・上限失敗・削除カスケード）。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **170 tests / 170 pass / 0 fail**（DB 5 + サーバー165）。初回実行で既存タイムラインcursorテストが1件一時的に失敗したが、単独実行および再実行では合格（新規Webhookテスト3件は常に合格）。デモDB `rock_mvp` はデータ保持で001〜007まで移行済み。Webhook管理UI・追加画面の実ブラウザ通しは未実施。

**未実装の残り**：保持削除・匿名化、公開APIトークン、SCIMグループのロール反映（顧客の法務・IdP設計待ち）、読み取り専用MCP・AI議事録更新案・業種テンプレート（エージェント権限設計・実績データ・同意待ち）。

## 12. 追加実装（2026-12-23 第3ラウンド、P2-Bの一部: データ保持・匿名化）

- `110bf92` **管理者設定のデータ保持・匿名化ポリシー（削除ではなく軟性アーカイブ／PII匿名化）**
  - migration 008: `rock.contact.anonymized_at` と `rock.retention_policy`（テナント単位、RLS付き）。既定はリード365日・担当者1095日・完了商談730日。
  - 管理API（管理者のみ、拒否は監査）: `GET /api/retention`（ポリシー＋対象件数プレビュー［`contacts` と完了商談同時アーカイブ想定の `contactsWithDeals`］、読み取り専用）、`PUT /api/retention`（4項目の日数を範囲検証・監査・outbox）、`POST /api/retention/run`（`confirm: true`・`kinds` 必須。`contacts` を含む場合は `confirmedKinds`［集合一致］・`confirmedPolicy`［4項目一致］・`confirmedContacts`［上限照合：確定件数が超過した場合のみ `409 RETENTION_CONFLICT` で全体取消、減少時は続行し実件数を返却］も必須）。
  - 実行内容：未変換リードは最終更新/接触から保持期間超過で `archived_at` 設定。受注・失注済み商談はステージ確定から保持期間超過でアーカイブ。担当者は保持期間超過かつ進行中商談の主担当・未完了タスクに紐づかない場合のみ、氏名を「匿名化済み担当者」、役職・部署・メール・電話・携帯・カスタム値を除去し `anonymized_at` を設定（進行中の取引履歴は保持）。ハード削除なし（未記録の同期メール・予定の保持期限超過削除を除く）。監査・outboxには件数・対象種別・ポリシーのみ記録しPIIを含めない。
  - Settingsの管理者パネルに保持日数の編集・対象件数プレビュー・確認ダイアログ付き実行者UIを追加（既定では自動実行しない）。
  - テスト: `apps/server/test/retention.test.ts` 2件（管理者限定・拒否監査・入力検証・confirm必須、プレビューの読み取り専用性、期限超過のみ処理・進行中保護・匿名化のPII除去・再実行の冪等性・監査にPIIなし）。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **172 tests / 172 pass / 0 fail**（DB 5 + サーバー167）。デモDB `rock_mvp` はデータ保持で001〜008まで移行済み、最新サーバーを再起動。追加UI（保持ポリシー画面）の実ブラウザ通しは未実施。

**未実装の残り**：公開APIトークン、SCIMグループのロール反映（顧客IdP設計待ち）、読み取り専用MCP・AI議事録更新案・業種テンプレート（エージェント権限設計・実績データ・同意待ち）。

## 13. 追加実装（2026-12-23 第4ラウンド、公開APIトークン＋読み取り専用MCP）

- `afda596` **管理者発行の読み取り専用APIトークンとMCP（JSON-RPC 2.0 over HTTP）**
  - migration 009: `rock.api_token`（テナント・利用者・名前・SHA-256トークンハッシュ・末尾プレフィックス・スコープ`["mcp:read"]`・有効期限・失効日時・最終使用日時・発行者）。RLS＋tenant_isolation付き。平文トークンは保存しない。
  - 管理API（管理者のみ、拒否は監査）: `GET /api/tokens`（メタデータのみ、ハッシュ/平文/シークレットは返さない）、`POST /api/tokens`（対象の有効な利用者・トークン名・有効日数1〜365日、既定90日。平文トークンは発行時のみ返却）、`DELETE /api/tokens/:id`（即時失効）。監査ログにはトークン文字列を保存しない。トークン形式は `rock_pat_<tenantId>.<秘密>`。
  - MCPエンドポイント `POST /api/mcp`（Bearerトークンのみ、セッション/x-rock-userでは認証不可、本文64KB上限）。JSON-RPC 2.0の `initialize`・`notifications/initialized`・`ping`・`tools/list`・`tools/call` に対応。ツール呼び出しはトークン紐づけ利用者のロール・可視範囲・AccessKit項目権限で実行し、監査ログ `mcp.tool_call` と `last_used_at` を記録。
  - 公開ツール（すべて読み取り専用、書き込み系ツールなし）: `get_current_user`、`list_deals`（検索・ステージ・担当者・進行中のみ・上限50件）、`get_deal`（可視性・項目権限を適用。商談履歴のうち `contact`・`custom`・`management_note` の3種類は件数上限の前にSQLで常に除外し、現在のカスタム項目値および権限のある利用者への現在の上長メモは従来どおり返却）、`get_overview`、`list_accounts`、`get_forecast`（設定済みステージ確率を反映）。
  - Settingsの管理者パネルにAPIトークン管理UI（発行・利用者選択・有効日数・ワンタイム表示・末尾表示・有効/失効状態・最終使用・失効ボタン）を追加。
  - テスト: `apps/server/test/tokens.test.ts` 2件（管理者限定・入力検証・ハッシュ保存・平文非保存・失効即時・期限切れ拒否、Bearer専用・ツール一覧が読み取り専用のみ・可視範囲・上長メモ非漏えい・監査記録・MCP応答と既存APIの数値一致）。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **174 tests / 174 pass / 0 fail**（DB 5 + サーバー169）。デモDB `rock_mvp` はデータ保持で001〜009まで移行済み、最新サーバーを再起動。トークン管理UI・MCPクライアント実機（stdioブリッジ等）のブラウザ/外部クライアント通しは未実施。

**未実装の残り**：SCIMグループのロール反映（顧客IdP設計待ち）、AI議事録更新案（同意・実績データ待ち）、業種テンプレート、MCPのstdioランチャー/本格クライアント設定例。

## 14. 追加実装（2026-12-23 第5ラウンド、議事録アシスタント＋MCP stdioブリッジ）

- `63037de` **ルールベース議事録アシスタント（外部AI送信なし・人間承認必須）**
  - **2026-12-25のG1・WP1（D6、ADR-0007 v3.3）で旧議事録アシスタントは既定停止しました。** `ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`が厳密に`true`の隔離環境だけ再有効化され、それ以外では旧APIのハンドラが本文を読む前に410 `LEGACY_ASSISTANT_DISABLED`を返し、旧カードは非表示、停止中の試行は`deal.assistant_blocked`（理由固定コードのみ・本文なし）として監査されます（1MiB超は共通の本文サイズ制限が先に働き413 `PAYLOAD_TOO_LARGE`・監査なし）。本番構成で旧フラグが厳密に`true`の場合は起動時エラーです（W2）。ロールバックで旧経路が再開しないのはWP1を含む版の範囲（G2では戻せる最古の版を`bcf91b7`以降に限定・W7）。以下は旧機能を有効にした場合の動作です。
  - `POST /api/deals/:id/assistant/suggestions`：商談の可視性・書込権限を確認し、貼り付けられた議事録（最大5000文字）からステージ・金額・完了予定日・次の一手と期限・失注理由の更新案を作成。処理はサーバー内の決定論的ルールのみで、外部AIサービスへ送信せず、議事録本文を保存・監査ログに記録しない。
  - `POST /api/deals/:id/assistant/apply`：現在のversionと、適用する項目名（accept）を明示した場合だけ、既存の `updateDeal` 経由で更新（AccessKit項目権限・楽観ロック・検証・監査・deal_event・outboxを再利用）。失注へ変更する場合は失注理由の同時適用が必要。
  - 抽出ルール：ステージは失注/受注（「受注予定」等の見込み表現は除く）/交渉/提案/ヒアリングの順に判定。金額は文脈（金額・見積・予算・契約等）のある「1,500万円」「2,000,000円」等。日付は YYYY-MM-DD・YYYY年M月D日・M月D日・今日/明日等を行単位の文脈で完了予定日と次の一手期限に分類。行頭の「次回:」「次の一手:」「失注理由:」等を抽出。
  - DealDrawerに議事録アシスタントUIを追加（貼付→更新案作成→項目選択→適用、確信度・理由表示）。
  - テスト: `apps/server/test/assistant.test.ts` 3件（既存2件はフラグONで生成は無変更・監査に本文なし、version競合・未提案項目拒否、部分適用、失注理由必須、受注判定、予定表現の非受注扱い、入力検証、可視性を維持。WP1停止テスト1件：フラグ厳密判定、410固定コード、本文読取前拒否、拒否監査に本文なし、無効UUID非保存、新提案フラグからの独立、状態API）。
- `scripts/rock-mcp-stdio.mjs` **MCP stdioブリッジ**
  - `ROCK_API_TOKEN` と任意の `ROCK_MCP_URL`（既定 http://127.0.0.1:8790/api/mcp）で、標準入出力の改行区切りJSON-RPCをRockの読み取り専用MCPへ転送。依存パッケージなし。トークン未指定時は終了コード1、無効トークン時はサーバーの401 JSON-RPCエラーを返すことを確認。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **176 tests / 176 pass / 0 fail**（DB 5 + サーバー171）。デモDBは001〜009のまま（新規移行なし）、最新サーバーを再起動。議事録アシスタントUIの実ブラウザ操作、外部MCPクライアント（Claude Desktop等）からの接続通しは未実施。

**未実装・判断待ち**：SCIMグループのロール反映（顧客IdPのグループ設計待ち）、外部LLMプロバイダを使うAI議事録要約/更新案（同意・データ越境・実績評価待ち）、業種テンプレート、外部カレンダー/メール連携。※2026-12-24追記：外部LLMはPO判断BによりADR-0006を制定し、環境ゲート（Issue #1/#2）を実装。実データでの外部利用は未承認のまま（第30章参照）。

## 15. 追加実装（2026-12-23 第6ラウンド、SCIMグループのロール同期）

- `b3a37e0` **オプトインのSCIMグループ→Rockロール同期**
  - migration 010: `rock.app_user.scim_role_synced` と `rock.scim_settings`（テナント単位、既定 `role_sync_enabled = false`、RLS付き）。
  - 既存のSCIM Groups API（作成・PUT・PATCH・削除）は維持し、管理API `GET/PUT /api/admin/scim-settings` を追加（管理者のみ、拒否は監査）。同期無効時は従来どおりグループの `role_id` 記録のみで、利用者のロールは変えない。
  - 同期有効時：SCIMグループの `displayName` と完全一致する管理者以外のロール（ロール名＝グループ名）をメンバーへ適用。対象はグループ作成・メンバー追加/削除・グループ更新/削除および同期有効化時の既存メンバー。ロール変更時はセッションを失効させ、監査ログ `scim.role_sync` と outbox `user.updated`（source=scim）を記録。
  - 複数のマッピング済みグループに所属してロールが競合する利用者は変更せず、監査ログ `scim.role_sync_conflict`（failure）を記録。同期で付与した利用者が対象グループから外れた場合はSCIM既定ロール（`ROCK_SCIM_DEFAULT_ROLE_ID`、未設定なら末端の非管理者ロール）へ戻す。
  - 管理者がUI/APIで手動ロール変更した場合は `scim_role_synced` を解除し、以後のグループ変更で自動的に上書き・戻しをしない。同期を無効化しても既存の同期済みロールは維持し、以後のイベントでは変更しない。
  - Settingsの管理者パネルにSCIMロール同期の設定UI（既定無効、確認ダイアログ付きの有効/無効切替、対応ロールと一致グループの表示）を追加。
  - テスト: `apps/server/test/scim.test.ts` に1件追加（計7件）。同期無効時の非変更、有効化時の既存メンバー適用、PATCHでの追加/削除による付与・既定ロールへの戻し・セッション失効、複数グループ競合の監査、手動ロール変更の優先、無効化後の非変更、管理者限定・拒否監査を検証。既存のEntra/Okta conformanceも全合格。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **177 tests / 177 pass / 0 fail**（DB 5 + サーバー172）。デモDB `rock_mvp` はデータ保持で001〜010まで移行済み、最新サーバーを再起動。SCIMロール同期UIの実ブラウザ通し、実IdP（Entra/Okta実環境）でのグループ同期通しは未実施（mock-idp conformanceまで）。

**判断待ちで未実装のまま**：外部カレンダー/メール連携、外部LLMプロバイダによるAI議事録要約、業種テンプレート（実顧客のアカウント・同意・実績データ待ち）。※2026-12-24追記：外部LLMはADR-0006で方針改訂済み。環境ゲート（Issue #1/#2）は実装済みだが、実データでの外部利用は未承認（第30章参照）。

## 16. 第2波 Claude Opus 5.6 High Effort レビューと修正（2026-12-23 第7ラウンド）

対象: `c3dbc27`〜`b5a6ded`（CSV移行/統合、営業プロセス設定、Webhook、保持・匿名化、APIトークン/MCP、議事録アシスタント、SCIMロール同期）。全文は非公開のレビュー記録を参照。

**判定（レビュー時点）**：P0なし。実顧客パイロットはP1修正まで不可。合成データでの社内検証は可。

### 修正したもの（コミット `87a2ab9`）
- **SCIM同期が管理者を降格し得る**：同期対象から `role_is_admin` の利用者を除外。回帰テスト追加。
- **SCIM同期が管理者の手動ロール変更を上書き**：migration 011 `app_user.scim_role_override` を追加。管理API/UIでロールを手動変更した利用者は override を立て、以後のグループ追加・更新でも同期しない。回帰テスト追加。
- **SCIMグループの並行PATCHで更新が消える**：`patchGroup` のトランザクション先頭でグループ行を `FOR UPDATE` し、メンバーを読み直してから更新するよう修正。
- **別会社の担当者を統合できる**：担当者統合のSELECTに `account_id` を含め、同一取引先チェックを実際に機能させた。回帰テスト追加（既存の同一取引先テストは通過、異取引先は422）。
- **取引先統合に編集権の検査がない**：統合対象の取引先を `visible_users` の範囲（編集可能な担当者の取引先）に限定。マネージャーが可視外の取引先を統合しようとすると404。回帰テスト追加。
- **保持・匿名化の対象選定が危険**：担当者の匿名化条件を、進行中の商談だけでなく『保持期間内に確定した受注・失注商談』の主担当も保護し、アーカイブ済みの古い担当者も対象に含めるよう修正。回帰テスト追加（最近受注の担当者は保持、アーカイブ済み旧担当者は匿名化）。
- **過去の受注・失注商談を取り込むと当月実績になる**：CSV取込で受注・失注の `stage_since` を取込時刻ではなく完了予定日（close_date）に設定するよう修正。
- **MCPツール呼び出しにトークンのテナントDB文脈がなかった**：`callTool` を `runWithTenant(token.tenantId, ...)` で実行するよう修正。
- **Webhook宛先検査**：環境変数の大文字小文字を正規化、ホスト名末尾ドット・IPv4射影IPv6表記（`::ffff:`）を正規化してプライベート判定するよう強化。

### 未修正・残課題（実顧客パイロット前に必要）
- **Webhook送信をDBトランザクション内で実行**（P1・未修正）：遅い宛先があると最大50件×5秒トランザクション/ロックを占有し、内部outbox通知を遅らせ、途中失敗で記録が戻り重複送信し得る。実顧客パイロット前に、配信行のクレームと送信・結果記録を別トランザクションに分離する必要がある。暫定運用ではWebhookを無効化する。
- **保持・匿名化のPII残存**：活動メモ本文、議事録（note_document）、アーカイブ済みリードのメール/電話等は今回の匿名化対象外。保存年限・法務判断に基づく追加設計が必要。
- **議事録アシスタントの承認整合**：適用時はサーバーが本文から提案を再計算する。悪意あるクライアントが提案後に本文を差し替えた場合に画面で見た値と異なり得るため、提案スナップショットのハッシュ照合等が望ましい。
- **取引先統合の監査に子レコードIDを保存**していない（件数のみ）。復元要件がある場合は詳細ログが必要。
- **WebhookのDNS解決後IP再検証なし**（既知の残リスク）、シークレットはDBに平文保存（配信に必要）、配信はat-least-once（受信側での重複排除が必要）。
- **ドキュメントの一部（README、docs/identity.md）が実装済みの保持・Webhook・SCIM同期等と未整合**。次回更新が必要。
- 追加画面の実ブラウザ通し、実IdP環境、負荷・侵入テストは未実施。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test` **179 tests / 179 pass / 0 fail**（DB 5 + サーバー174）。第2波修正の回帰テストを追加（SCIM管理者降格防止・手動override、統合の可視性/同一取引先、保持の最近受注保護/アーカイブ担当者匿名化）。
- デモDB `rock_mvp` をデータ保持で001〜011まで移行し、最新サーバーを再起動。

**パイロット判定**：合成データでの社内デモは可。実顧客データは、Webhookのトランザクション分離（またはWebhook無効化を強制）と残P2・実ブラウザ/実IdP確認まで不可。

## 17. 第2波レビュー残課題の追加修正（2026-12-23 第8ラウンド）

- `ccfb77d` **Webhook配信のトランザクション分離（P1対応）**
  - migration 012: `webhook_delivery.status` に `processing` を追加し `claimed_at` を新設。
  - 配信ワーカーを「クレーム（短いTxで対象行をprocessingへ更新しコミット）→ トランスアクション外でHTTP送信 → 配信結果ごとに短いTxで記録」の2段階に変更。送信中のDBトランザクション/行ロック/アドバイザリロック保持を廃止した。
  - 並行ワーカーはprocessing行をスキップし、クラッシュ等で10分以上processingのままの行は次回クレーム時にpendingへ回復。配信結果の更新はstatus=processingの行のみに限定。
  - テスト追加：送信中の並行ワーカーが二重送信しないこと、processing固定行が回復して1回だけ配信されること（webhooks.test 計4件）。
- `79007e5` **議事録アシスタントの提案スナップショット照合（P2対応）**
  - 更新案生成レスポンスに `fingerprint`（提案配列のSHA-256）を含め、適用時はサーバーが本文から再計算した提案のfingerprintと一致しなければ409で拒否。提案後に本文を差し替えた場合、画面で確認していない値を適用できない。
  - DealDrawerは本文変更時に提案をクリアし、生成時のfingerprintを付けて適用する。テスト追加（改ざんtextで409）。
- README・docs/identity.md のテスト件数と機能・SCIMロール同期の記述を最新化。

**検証**：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` **180 tests / 180 pass / 0 fail**（DB 5 + サーバー175）。デモDB `rock_mvp` を001〜012まで移行し最新サーバーを再起動。

**残る既知の制約（実顧客パイロット前の確認事項）**：保持・匿名化は活動本文・議事録・アーカイブ済みリードのPIIを対象外／取引先統合の監査は件数のみで子IDなし／WebhookはDNS解決後IP再検証なし・シークレットはHMAC用にDBへ平文保存・at-least-once配信（受信側の重複排除が必要）／追加画面の実ブラウザ通し・実IdP環境・負荷・侵入テストは未実施。外部カレンダー/メール・外部LLM・業種テンプレートは引き続き顧客・同意待ちで未実装。※2026-12-24追記：外部LLMはADR-0006で方針改訂済み。環境ゲート（Issue #1/#2）は実装済みだが、実データでの外部利用は未承認（第30章参照）。

## 18. Nobitaを全テキスト編集フィールドへ展開（2026-12-23）

- 共通コンポーネント `apps/web/src/ui/NobitaField.tsx` を追加。
  - `NobitaTextInput`: 既存の `NobitaEditor` と同じテーマ・日本語辞書で、自由記述用のコンパクトなNobita編集面を提供。既存API・タイムライン表示との互換性を保つため、保存時は `blocksToPlainText` で構造化プレーンテキスト（見出し・箇条書き・番号・チェックリスト等の行表現を含む）へ変換し、既存の `FormData` 送信には非表示のネイティブtextareaで値を引き渡す。
  - `mountNobitaComposer`: TimelineKitの `onComposerMount` フックを利用し、標準コメントtextareaを非表示にして同じフォーム内にNobita編集面を挿入。投稿ボタン・公開範囲・文字数カウント・送信状態・下書きガードはTimelineKitの状態機械をそのまま利用する。
  - Nobita内蔵タイトルは非表示（Rockの`Field`ラベルを正本とする）。
- 置換した全テキスト編集フィールド（UIソース上の可視textareaは0件）:
  - 商談ドロワー: 活動を記録（メモ/電話/面談/メール）、上長メモ、議事録アシスタントの議事録テキスト
  - 活動履歴: TimelineKitコメント composer（comment）
  - タスク: メモ
  - 見積: 備考、承認/却下の判断コメント
  - リード: メモ
  - 取引先: 説明
  - カスタム項目: 複数行テキスト（textarea型）
  - 設定: セレクト型カスタム項目の選択肢リスト
- 単一行の構造化入力（氏名・会社名・メール・電話・URL・日付・数値・選択肢等）と検索欄は、ブラウザ標準の検証・入力補助・autofillを維持するためネイティブinputのまま。
- 検証: `pnpm typecheck`・`pnpm build` 成功、`pnpm test` 180 tests / 180 pass。Playwright実ブラウザで、活動記録のNobita入力→POST内容、TimelineKitコメント投稿→フィード表示・投稿後クリア・未送信下書きガード、上長メモのFormData送信→保存を確認し、コンソール/ページエラー0件（スクリーンショットは `.local/evidence/nobita-composer-and-activity.png`、`nobita-management-note.png`）。
- 既知の制約: Nobitaのインライン装飾（太字・斜体等）は既存のプレーンテキストAPIへ保存する際に装飾としては保持されない（ブロック構造・見出し・リスト等はテキストとして保持）。リッチ書式を正本にする場合は各APIのDoc JSON保存と表示側の対応が別途必要。

## 19. 活動と経緯（TimelineKit）のモダンUI刷新（2026-12-23）

- 活動と経緯は引き続き **TimelineKit**（`<timeline-kit>` Web Component）を組み込み済み。`apps/web/src/ui/TimelineFeed.tsx` が provider（`/api/deals/:id/timeline`）・context・日本語辞書・ホストレンダラ・ページング・コメント投稿を接続している。
- `apps/web/src/lib/timeline-renderers.ts` の `HOST_CSS` を拡張し、TimelineKitのシャドウDOM内で標準スタイルの後に採用されるRock専用テーマを追加。
  - 日付グループ見出し：アクセントドット＋罫線、縦のタイムライン・レールと各エントリのノード表示。
  - コメント（内部メモ）：白〜暖色グラデーションの角丸カード、アクセント枠、オレンジの「内部メモ」バッジ、読みやすい本文タイポグラフィ。
  - 活動記録：種別（電話・面談・メール・タスク・見積・資料）を色分けした小さなチップ＋本文カード。
  - 項目変更・商談作成：カードを付けず軽やかな行表示にし、変更前後を小さなピルで表示。
  - ヘッダー：フィルタと更新を1つの丸いツールバーに統合。ステータスは控えめな補助テキストに整理。
  - コメント composer：Nobita編集面・公開範囲・文字数・送信ボタンを1つの角丸カードに統合。フォーカス時のアクセントリング、送信ボタンは既存のダークグラデーションピル。
  - 空状態・ページング・送信結果通知・エラー表示も角丸と余白を統一。
  - `controls.details: false` の詳細ボタン非表示をRockテーマで上書きしていた問題も修正。
- 検証：`pnpm typecheck`・`pnpm build` 成功。Playwright実ブラウザで活動記録（電話）・コメント・上長メモを操作し、スクリーンショットでレール／カード／チップ／composerの表示を確認、コンソール/ページエラー0件。スクリーンショットは `.local/evidence/nobita-composer-and-activity.png`。

## 20. 一覧行のどこでも詳細を開く＋編集を詳細ドロワーへ統合（2026-12-23）

- **一覧ページの行クリック統一**
  - 取引先・担当者・リード・タスク・見積の各一覧で、行の任意のセルをクリックすると詳細ドロワーが開くように変更（商談一覧と同じ挙動）。
  - 先頭列の名称ボタンはキーボード操作・直接遷移用に残し、行クリックと二重発火しないよう `stopPropagation`。担当者一覧の取引先行リンクなど、行内の別リンクは従来どおり個別の詳細（取引先ドロワー等）を開く。
- **レコード単位の編集ボタンを一覧から削除**
  - 取引先：行の「編集」ボタンを削除。`AccountDrawer` ヘッダーの「編集」から `AccountForm` を開き、保存後は詳細ドロワーを再読込して更新内容を即時反映。`AccountForm` は `AccountForm.tsx` に分離。
  - 担当者：新設の `ContactDrawer` に詳細（連絡先・担当営業・カスタム項目・取引先リンク）と「編集」「アーカイブ」を統合。行の編集・アーカイブボタンを削除。
  - リード：新設の `LeadDrawer` に詳細（見込み金額・流入元・担当営業・連絡先・メモ・カスタム項目）と「編集」「変換」「アーカイブ」「作成済みの商談を開く」を統合。行の操作ボタンを削除。
  - タスク：新設の `TaskDrawer` に詳細（状態・種類・優先度・期限・担当・メモ・リンク）と「完了にする」「編集」「アーカイブ」を統合。行の操作ボタンを削除。
  - 見積：行全体クリックで既存の `QuoteDrawer` を開くように統一（編集は従来どおり下書き・却下の詳細内ボタン）。
  - 管理画面のカスタム項目・利用者一覧は設定レコードで詳細画面を持たないため、管理用の編集ボタンを維持。
- **検証**：`pnpm typecheck`・`pnpm build` 成功。Playwright実ブラウザで、取引先行の非先頭セルクリック→取引先詳細→編集保存→詳細再読込、担当者/リード/タスクの同操作、タスク完了、見積行クリックを確認し、各一覧に行内編集ボタンがないこと・コンソール/ページエラー0件を確認。スクリーンショットは `.local/evidence/rows-account-drawer.png`、`rows-lead-drawer.png`、`rows-task-drawer.png`。

## 21. 取引先のアーカイブUIを詳細ドロワーへ追加（2026-12-23）

- バックエンドの `POST /api/accounts/:id/archive`（`apps/server/src/modules/contacts.ts` の `archiveAccount`、既存の `contacts.test.ts` で検証済み）はそのまま利用。
- `AccountDrawer` のヘッダーに、編集権がある取引先（`can_edit`）向けの「アーカイブ」ボタンを追加。
- 確認ダイアログ `AccountArchiveDialog` を追加。
  - バージョン付きでアーカイブAPIを呼び出し、成功時は通知を表示して詳細ドロワーを閉じ、一覧を更新。
  - 進行中の商談がある取引先は、確認ダイアログで対象件数を示して理由を説明し、実行ボタンを無効化（バックエンドの409と同じ条件）。
  - APIからのエラー（権限不足・競合等）はダイアログ内に表示。
- 取引先一覧・担当者詳細から開く `AccountDrawer` の両方から利用可能で、`say` 通知も親から渡すよう更新。
- 検証：`pnpm typecheck`・`pnpm build` 成功。Playwright実ブラウザで、商談のない検証用取引先を作成 → 行クリック → 詳細の「アーカイブ」→ 確認 → POST 200 → ドロワーが閉じ一覧・GET APIから消えること、進行中商談がある取引先では理由表示と実行ボタン無効化、キャンセルでドロワーに戻ることを確認。コンソール/ページエラー0件。スクリーンショットは `.local/evidence/account-archive-confirm.png`、`account-archive-blocked.png`。

## 22. アーカイブ済みレコードの確認・復元機能（2026-12-23）

### バックエンド
- 各一覧APIに `?archived=1` を追加し、ソフトアーカイブ済みレコードのみを返すようにした（通常の一覧は従来どおりアーカイブを除外）。
  - `GET /api/accounts?archived=1`（テナント共有）、`GET /api/contacts?archived=1`（担当者の可視範囲）、`GET /api/leads?archived=1`（リードの可視範囲）、`GET /api/tasks?archived=1`（担当者の可視範囲）。
  - アーカイブ済み一覧のレコードには `archived_at` を含め、通常一覧のレスポンス形状は維持。
- 復元APIを追加（すべて `version` 必須、楽観ロック、権限検査、監査ログ、outboxイベント付き）。
  - `POST /api/accounts/:id/restore`：取引先のオーナーまたは上長のみ（`can_edit`）。`account.restore` 監査・`account.restored` イベント。
  - `POST /api/contacts/:id/restore`：担当者の可視範囲内のオーナー/上長。親取引先がアーカイブ中の場合は409で復元不可。`contact.restore`・`contact.restored`。
  - `POST /api/leads/:id/restore`：リードの可視範囲内のオーナー/上長。`lead.restore`・`lead.restored`。
  - `POST /api/tasks/:id/restore`：タスクの担当者が可視範囲内の利用者。リンク先（商談・取引先・担当者・リード）がアーカイブ中または参照不可の場合は409で復元不可とし、先にリンク先を復元するよう案内。`task.restore`・`task.restored`。
  - アーカイブ中のレコードは上記一覧以外の通常の詳細・更新APIからは引き続き404。復元成功後のバージョンはインクリメントされる。
- テスト `apps/server/test/archive-restore.test.ts` 3件：アーカイブ一覧のフィルタと可視範囲、親取引先アーカイブ中の担当者復元409、権限（403/404/401）・バージョン競合409・未知キー422、復元成功・バージョン加算・通常一覧復帰・監査/outbox、リンク先アーカイブ中のタスク復元409と親復元後の成功を検証。

### フロントエンド
- 共通コンポーネント `apps/web/src/ui/ArchiveControls.tsx` を追加。
  - `ArchiveToggle`：「アーカイブ済みを表示」／「通常の一覧に戻る」の切替ボタン。
  - `RestoreDialog`：レコード名・復元後の挙動を表示する確認ダイアログ。APIエラーをダイアログ内に表示。
- **取引先・担当者・リード・タスク**の各一覧のツールバーにアーカイブ済み表示切替を追加。
  - アーカイブ済みモードでは行の「操作」列に「復元」ボタンを表示し、行にアーカイブ日時を表示。アーカイブ済み行は通常の詳細ドロワーを開かない。
  - 復元成功時は「〜を復元しました。」と通知し、アーカイブ済み一覧から除去。通常会一覧へ戻すと復元後のレコードが表示される。
- アーカイブ済みの取引先の担当者など、親がアーカイブ中の場合はAPIの409メッセージがダイアログに表示され、先に親を復元する必要がある。
- 復元は既存データを削除せず `archived_at` を `null` に戻すのみで、関連する担当者・終了済み商談・履歴・個別にアーカイブされた子レコードの状態は保持される。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 5件＋サーバー178件＝**183 tests**（新規復元テスト3件を含む。全件再実行で1件既知のflakyなTimelineKitカーソルテストが一時失敗したが、単独再実行では6件すべて合格）。
- Playwright実ブラウザ：取引先・担当者・リード・タスクそれぞれで、フィクスチャ作成→APIアーカイブ→一覧の「アーカイブ済みを表示」→「復元」→確認ダイアログ→復元POST 200→アーカイブ済み一覧から消える→「通常の一覧に戻る」で復帰、を確認。コンソール/ページエラー0件。スクリーンショットは `.local/evidence/restore-dialog-account.png`。

## 23. 見積のアーカイブ・復元（取消済み限定・ステータス保持）（2026-12-23）

- migration 013: `rock.quote.archived_at` と部分インデックスを追加。
- 方針：**取消済み（cancelled）の見積のみアーカイブ・復元可能。復元してもステータスは cancelled のまま。親商談がアーカイブ中の場合は復元不可。**
- バックエンド（`apps/server/src/modules/commerce.ts`）
  - `POST /api/quotes/:id/archive`：`version` 必須・可視範囲/委譲権限（AccessKit `Quote.archive`、担当者・上長・管理者）・`cancelled` のみ許可。監査 `quote.archive`・outbox `quote.archived`。バージョン加算。
  - `POST /api/quotes/:id/restore`：`version` 必須・可視範囲/`archive` 権限・`cancelled` のみ・親商談がアーカイブ中なら409「親商談がアーカイブされています。先に商談を復元してください。」。監査 `quote.restore`・outbox `quote.restored`。`status` は変更せず、`version` のみ加算。
  - `GET /api/quotes?archived=1`：アーカイブ済み見積のみ返し、`parent_deal_archived_at` を含める（親商談がアーカイブ中でもアーカイブ一覧には表示）。通常一覧・詳細・更新・取消・確定・承認再試行は `archived_at is null` を要求。
  - 承認一覧（`/api/approvals`）・承認詳細・判断対象からアーカイブ済み見積を除外（確定・取消を経た承認履歴は見積詳細内には保持）。
  - テスト `apps/server/test/quote-archive.test.ts` 2件：下書きのアーカイブ拒否、権限/可視範囲/バージョン/未知キー、承認履歴の除外、復元後も `cancelled` のまま・編集/確定不可、親商談アーカイブ中の復元409と復元後の成功を検証。
- フロントエンド（`apps/web/src/views/Quotes.tsx`）
  - 見積一覧ツールバーに「アーカイブ済みを表示」／「通常の一覧に戻る」を追加。アーカイブ済みモードでは行に取消済みステータス・アーカイブ日時・「復元」ボタンを表示し、行クリックでは詳細を開かない。
  - 親商談がアーカイブ中の行には「親商談がアーカイブ中のため復元不可」と表示。
  - `QuoteDrawer` の操作欄に、取消済みの見積のみ「アーカイブ」ボタンと説明文を表示。確認ダイアログ `QuoteArchiveDialog` は「復元しても取消済みのまま」「アーカイブ済み一覧から復元できる」ことを明示。
  - 復元は共通の `RestoreDialog` を利用し、成功時は「取消済みのままです。」と通知。
- 検証：`pnpm typecheck`・`pnpm build` 成功、`pnpm test` 全件合格（DB 5件＋サーバー180件＝185件）。Playwright実ブラウザで、下書き見積をAPIで取消→見積一覧の行クリック→詳細の「アーカイブ」→確認→一覧から消える→「アーカイブ済みを表示」→「復元」→通常一覧・詳細へ復帰、復元後も取消済みで確定不可・再アーカイブ可能を確認。コンソール/ページエラー0件。スクリーンショットは `.local/evidence/quote-archive-confirm.png`、`quote-archived-list.png`、`quote-restored-drawer.png`。

## 24. ECharts＋GridStack.jsによる予測・分析レビューの改善（2026-12-23）

### 方針
- **分析・レビュー**：EChartsで各分析を可視化し、GridStack.jsでウィジェットの配置・リサイズを可能にする。通常表示は固定（操作を邪魔しない）、明示的な「レイアウト編集」モードだけドラッグ・リサイズ・キーボード移動を許可し、ユーザー別にサーバー保存する。
- **予測**：ステージ別・月別・担当者別の見通しをECharts化する。目標入力・スナップショット撮影／一覧／明細は業務手順を持つUIのため固定配置のまま（グラフ領域のGridStack適用は将来の拡張）。

### 依存関係
- `apps/web` に `echarts@6.1.0`（Apache-2.0）と `gridstack@14.1.1`（MIT）を追加。いずれもRock（MIT）とライセンス互換。
- EChartsは `echarts/core` と使用モジュール（Bar/Line/Pie、Grid/Tooltip/Legend/Aria/Title、CanvasRenderer）だけを動的importで遅延登録。実行時はチャート表示時に非同期チャンクとして読み込まれ、メインバンドルには含まれない。
- GridStackのCSSは `DashboardGrid.tsx` でimport。

### バックエンド
- migration 014：`rock.dashboard_layout`（`tenant_id, user_id, page, layout jsonb, version, updated_at`、主キーは tenant/user/page、RLS `tenant_isolation` 有効）。
- `GET /api/dashboard-layouts/:page`：自分のレイアウトを返す（未保存は `layout: null, version: 0`）。
- `PUT /api/dashboard-layouts/:page`：`{ layout, version }` を保存。`version` は楽観ロック（不一致は409）、成功時はバージョンを+1。未知ページは404、未認証は401。
- サーバー側で `insights` の6ウィジェットID（`weekly-review`, `stage-aging`, `forecast-bridge`, `loss-reasons`, `activity-volume`, `owner-pipeline`）を許可リストとして検証。全ウィジェットを重複なく配置、x/y/幅/高さは整数かつ12列グリッド内、未知フィールドは422。保存するのは配置メタデータのみで内容やHTMLは保存しない。
- テスト `apps/server/test/dashboards.test.ts`：初期値、保存・取得、楽観ロック、入力検証、未認証、別ユーザーごとの独立レイアウトを検証。

### フロントエンド共通基盤
- `apps/web/src/ui/EChart.tsx`：ECharts遅延ロード、`ResizeObserver` によるリサイズ追従（GridStackカードのリサイズ対応）、アンマウント時の `dispose()`、クリック選択イベント、`role=img` と `aria-label`。
- `apps/web/src/lib/chart-theme.ts`：Loopoの色・文字・ツールチップに合わせた共通チャートテーマ（ブランドカラー、Geistフォント、リッチテキストのツールチップ、金額のコンパクト表記）。
- `apps/web/src/ui/DashboardGrid.tsx`：GridStack.jsラッパー。通常時は `staticGrid`。編集時のみヘッダーのグリップでドラッグ、カード端でリサイズ可能。フローモードで配置し、キーボード利用者向けに各ウィジェットの上下移動ボタンを提供。GridStackが `w`/`h` を省略した場合はウィジェットの最小サイズから復元して保存する。
- `apps/web/src/lib/dashboard-layout.ts`：レイアウト取得・正規化・保存のフック。保存済みに未知IDや範囲外が含まれても既定値に安全にフォールバックする。

### 分析・レビュー画面
- 既定レイアウト：週次レビュー（12×6）、ステージ別滞留／予測ブリッジ（各6×5）、失注理由／活動量（各6×5）、担当者別パイプライン（12×5）。
- ツールバー：「レイアウト編集」→編集中は「既定に戻す」「キャンセル」「保存」。保存成功で編集モードを終了し、キャンセルは保存済み配置へ戻す（API未呼び出し）。
- 4つの分析ウィジェット（滞留・失注理由・活動量・担当者別パイプライン）と予測ブリッジ（ウォーターフォール：透明の基準バー＋増減バーの積み上げ）をECharts化。棒クリックでその項目の詳細を選択表示し、「選択を解除」で戻せる。
- 各グラフには代替の数値要約（`fallbackText`）と「表で見る」で開けるデータ表を用意。EChartsのAriaコンポーネントも有効。
- 768px未満では1列に自動折り返し、編集ボタンは非表示（保存済みの12列座標は変更しない）。
- 予測ブリッジの比較元スナップショット選択・要因分解テーブル・注記は従来どおり保持。

### 予測画面
- ステージ別・月別・担当者別の見通しにEChartsの棒グラフ（担当者別は横棒）を追加。金額を閲覧できない場合は件数の棒グラフに切替。棒クリックで担当者・月・ステージの確率／件数／金額／加重額を選択表示。
- 既存の詳細表は各グラフ下の「表で見る」に保持し、数値の正確な確認とアクセシビリティを両立。
- 目標と着地見込み、予測スナップショット一覧・明細のUI・配置は変更なし。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。EChartsは別チャンク（charts/components等）に分割され、遅延読み込みされることをビルド出力で確認。
- `pnpm test`：DB 5件＋サーバー181件＝**186テスト、全件合格**（新規 `dashboards.test.ts` 1件を含む）。
- Playwright実ブラウザ E2E（`.local/research/timelinekit/scripts/rock-dashboard-e2e.mjs`、PASS）：
  - Insightsで6ウィジェット＋ECharts5グラフが描画、通常時はドラッグハンドルなし・GridStackが静的であることを確認。
  - ステージ棒クリックで選択詳細が表示され、選択解除可能。「表で見る」のアクセシブル表を確認。
  - 編集モード：各ウィジェットにハンドル表示、マウスによるリサイズ（6×5→4×9）、グリップによるドラッグ移動、キーボード（ボタン＋Enter）による上下移動を確認。
  - 保存：PUT 200・バージョン加算・編集終了・静的化、ページ再読み込み後も配置がサーバーから復元されることを確認。
  - キャンセル：API呼び出しなしで保存済み配置へ復帰。既定に戻す：全6ウィジェットが既定配置へ戻り、保存で新バージョンとして永続化。別ユーザー（藤野）は独立した既定レイアウトのまま。
  - Forecast：3つのEChartsグラフ描画、ステージ棒クリックの選択詳細（確率・件数・金額・加重額）、「表で見る」を確認。
  - モバイル幅390px：Insightsが1列に折り返し（各カード幅358px、横スクロールなし）、編集ボタン非表示、グラフ描画を確認。
  - コンソールエラー・ページエラー0件。
- スクリーンショット：`.local/evidence/insights-grid-initial.png`（初期表示）、`insights-edit-mode.png`（編集モード）、`insights-chart-selection.png`（選択）、`insights-saved-layout.png`（保存後）、`insights-mobile.png`（モバイル）、`forecast-echarts.png`・`forecast-chart-selection.png`（予測）。

### 今後の拡張余地
- Forecastのグラフ領域だけへのGridStack適用（同じ `dashboard_layout` と `DashboardGrid` を再利用可能。サーバーのページ許可リストに `forecast` とウィジェットIDを追加する）。
- ウィジェット間のクロスフィルタ（EChartsのbrush連携）、レイアウトプリセットの共有、PDF/画像出力。現時点の選択状態は各ウィジェット内のローカル状態で、レイアウトのみ永続化する。

## 25. 商談一覧の担当者名から開く社内メンバープロフィール（2026-12-23）

### 設計方針
- 商談一覧の「担当者」列は社内の営業担当（`app_user` / 商談の `owner_id`）。取引先担当者の `ContactDrawer` とは分離し、**読み取り専用の `OwnerDrawer`** を新設した。
- 既存の行クリック（商談詳細）と競合しないよう、担当者セルだけを本物の `<button>` にし、クリックイベントの伝播を止める。
- DBマイグレーションは不要。新規APIは既存の `visible_users` の可視範囲に限定し、管理用の `/api/users` は流用・拡張しない。

### バックエンド
- `GET /api/members/:id`（`apps/server/src/usecases.ts` の `getMemberProfile`、`apps/server/src/app.ts` で公開）。
  - 認証必須（未認証は401）。UUID不正・不存在・非アクティブ・可視範囲外はすべて404「担当者が見つかりません。」（存在を漏らさない）。
  - 返却項目は `id`, `name`, `title`, `email`, `role` の5つだけ。`tenant_id` / `role_id` / `is_admin` / SCIM・セッション関連は返さない。
  - 可視範囲は `u.id in (select user_id from rock.visible_users($1, $2))`。自分・上長・管理者は配下を閲覧でき、他チームの担当者は404。
  - メールアドレスは同一テナントの可視範囲内の社内ディレクトリとして表示する。
- テスト `apps/server/test/members.test.ts` 1件：本人・上長・管理者の取得、他チーム担当者／他チーム上長の404、レスポンス項目の厳格チェック、不正・不存在・未認証、非アクティブユーザーの404を検証。

### フロントエンド
- `apps/web/src/ui/OwnerLink.tsx`：担当者名ボタンの共通部品。Avatarと氏名を一体化し、`aria-label`「〜の担当者詳細を開く」、フォーカスリング、ホバー下線を付与。`e.stopPropagation()` で行クリックを抑止する。
- `apps/web/src/ui/OwnerDrawer.tsx`：既存の `Modal drawer` を使った読み取り専用プロフィールドロワー。
  - ヘッダー：アバター、氏名、ロール、役職。読み込み中も一覧で渡された氏名を即時表示。
  - プロフィール：ロール、役職、メールアドレス（`mailto:` リンク）。
  - 担当状況：**閲覧者が閲覧できる商談のみ**を対象に、進行中・停滞・次の一手期限超過の件数を表示。
  - 担当商談：進行中を優先し完了予定日順に最大6件。`開く` で担当者ドロワーを閉じて商談詳細ドロワーへ切り替え。残りは件数のみ表示。
  - 編集・保存・アーカイブ操作は置かない。氏名・ロール変更は管理者の設定画面に集約。
  - 担当状況・担当商談は親から渡された閲覧可能な `Deal[]`（未指定時は `/api/deals`）から算出し、API側で再集計しないため閲覧範囲の一貫性を保つ。
  - `AbortController` でクローズ・切替時の古いリクエストを中断。
- `apps/web/src/views/DealsTable.tsx`
  - 担当者セルを `OwnerLink` に置換。行の他セルクリックは従来どおり商談詳細を開く。
  - 担当者クリックでは担当者詳細のみが開き、商談詳細は開かない。
  - 閉じるボタン・Esc・背景クリックで閉じたときは元の担当者ボタンへフォーカスを戻す。
- 今後の横展開：Board、商談詳細のヘッダー、見積一覧・リード一覧、分析の担当者選択から同じ `OwnerLink` / `OwnerDrawer` を再利用可能（`deals` 省略時は自身で `/deals` を取得）。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 5件＋サーバー182件＝**187テスト、全件合格**（新規 `members.test.ts` 1件を含む）。
- Playwright実ブラウザ E2E（`.local/research/timelinekit/scripts/rock-owner-drawer-e2e.mjs`、PASS）：
  - 商談一覧の担当者セルが `aria-label` 付きボタンとして描画される。
  - 担当者クリックで担当者ドロワーのみ開き、商談詳細ドロワーは開かない。プロフィール（社内メンバー、氏名、ロール、役職、メールのmailtoリンク）を確認。
  - 担当状況の進行中件数が閲覧可能な `/api/deals` の実データ（17件）と一致。担当商談が一覧表示され、編集・保存ボタンがない読み取り専用画面であることを確認。
  - 閉じるボタンで元の担当者ボタンへフォーカスが戻り、Enterキーでも担当者詳細を開ける。
  - 行の別セルクリックでは従来どおり商談詳細が開く。担当者ドロワーの「開く」で担当者ドロワーが閉じ、対象商談の詳細へ切り替わる。
  - 上長（白石 悠）でログインし、部下（青木 陽）のプロフィールを商談一覧から閲覧できる。
  - モバイル幅390pxでドロワーが画面内に収まる（幅390px、横はみ出しなし）。
  - コンソールエラー・ページエラー0件。
- スクリーンショット：`.local/evidence/deals-owner-link-list.png`（一覧の担当者リンク）、`owner-drawer-profile.png`（担当者詳細ドロワー）、`owner-drawer-mobile.png`（モバイル）。

## 26. 設定・管理ページの再構成（Prood管理画面参考）（2026-12-23）

### 参考にした点（Prood）
- `apps/web/src/settings-panel.ts` と `apps/web/src/styles-views.css` の設定スタック構成を参考にした。
  - 左側にスコープ別のグループ化ナビゲーション（営業設定／データ・連携／組織・監査）を置き、選択中のカテゴリだけを右側に表示する。
  - 選択中のナビ項目はアクセント色の淡い背景＋アクセント文字色＋太字で示す（左端の強調ラインは使用しない）。
  - モバイル幅ではデスクトップのナビを隠し、`optgroup` 付きのセレクトピッカーに切り替える。
  - フォームの下書きを失わないよう、カテゴリを切り替えても訪問済みパネルはマウントしたまま `hidden` にする。Prood同様、未訪問カテゴリは初回表示時に遅延マウントする。
  - パネル上部にタイトル・説明・操作ボタンを揃えたヘッダーを置き、本文は設定行（左に説明、右にフォーム）や罫線区切りのセクションで整理する。
- Rockの既存デザイン（Loopo系の白カード・ヘアライン・丸ピルボタン、差し色のオレンジ）に合わせ、左ナビはページ背景、右コンテンツは白い角丸カードとして実装した。

### 変更内容（`apps/web/src/views/Settings.tsx`、`apps/web/src/App.tsx`）
- 旧構成：10個以上の大きなカードを1ページに縦積みしていた。
- 新構成：3グループ・11カテゴリ。管理画面のヘッダー説明も「営業プロセス・データ連携・組織と監査の設定」に更新。
  - **営業設定**：営業プロセス／カスタム項目／データ保持・匿名化
  - **データ・連携**：データの入出力／重複候補の統合／Webhook／APIトークン／SCIMロール同期
  - **組織・監査**：利用者とロール／担当の一括移管／監査ログ
- 旧 `UsersPanel` に同居していた「担当の一括移管」を `HandoverPage` として独立カテゴリに分離（利用者一覧の取得は自ページで行い、`rev` 変更時に再取得）。不要になった `AdminPanels` は削除。
- 共通部品 `SettingsHeader`（アクセント色のアイコンのタイル、タイトル、説明、右寄せの操作ボタン）と `SettingsBody` を追加し、全パネルを同じヘッダー・余白・罫線の構造に統一。
- データ入出力・Webhook・APIトークンは「左に説明、右にフォーム／操作」の設定行レイアウトに変更。
- 営業プロセス、カスタム項目、監査ログ、利用者とロールなども含め、既存の全機能・API・権限・フォーム項目・aria-label・確認ダイアログ・モーダルは維持。
- 権限別の表示
  - 管理者：全11カテゴリ。
  - 課長（管理者以外）：営業プロセス、データの入出力、重複候補の統合のみ。左ナビ下部（モバイルは本文下部）に管理者向け設定の案内を表示。
  - 権限のない担当者：空のナビは出さず、「管理者向けの設定は表示されていません」の案内カードのみ表示。
- 選択中カテゴリは `sessionStorage` の `rock-settings-category` に記憶し、再読み込み後も復元（権限外の値は自動的に既定へフォールバック）。
- モバイル：デスクトップ用ナビは非表示、`optgroup` 付きセレクト（aria-label「設定カテゴリ」）で切替。デスクトップのナビは aria-label「設定メニュー」として区別。
- CSS・依存パッケージの追加なし（Tailwind＋既存Loopoトークンのみ）。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 5件＋サーバー182件＝**187テスト、全件合格**（バックエンド変更なし）。
- Playwright実ブラウザ E2E（`.local/research/timelinekit/scripts/rock-settings-e2e.mjs`、PASS）：
  - 管理者で3グループ・11カテゴリのナビが表示され、既定は「営業プロセス」。
  - 初回表示時に未訪問カテゴリの管理API（監査・Webhook・トークン・利用者・SCIM）が呼ばれないこと、訪問時に読み込まれることを確認（遅延マウント）。
  - 全11カテゴリを順にクリックし、各ページで見出し・主要フィールド／ボタンが表示され、同時に表示されるパネルが見出し1つのみであることを確認。
  - 選択カテゴリが `sessionStorage` に記録され、再読み込み後も復元されることを確認。
  - 営業プロセスの入力途中の下書きがカテゴリ切替後も保持されること、カスタム項目追加モーダルの開閉、監査ログの結果フィルター操作を確認。
  - デスクトップでヘッダーの操作ボタンが右寄せで表示されること（カスタム項目：タイトルx≒589、操作ボタンx≒1291）。
  - モバイル幅390px：左ナビ非表示、設定カテゴリのセレクト表示、担当の一括移管へ切替、横スクロールなし（overflow 0px）を確認。
  - 課長（白石 悠）：表示カテゴリが「営業プロセス／データの入出力／重複候補の統合」の3件のみで、管理者向け案内が表示されることを確認。
  - 担当者（青木 陽）：ナビなしで管理者向け案内カードのみ表示されることを確認。
  - コンソールエラー・ページエラー0件。
- スクリーンショット：`.local/evidence/settings-before.png`（改修前）、`settings-after-sales.png`（営業プロセス）、`settings-custom-fields.png`（カスタム項目）、`settings-after-webhooks.png`（Webhook）、`settings-users.png`（利用者とロール）、`settings-scim.png`、`settings-manager.png`、`settings-rep.png`、`settings-mobile-handover.png`（モバイル）。

## 27. AIゲートウェイ設定（LiteLLM）とローカル互換API（2026-12-23）

### 目的と位置づけ
- 設定・管理画面に **AI・モデル > AIゲートウェイ（LiteLLM）** カテゴリを追加した（管理者のみ表示）。設定画面は4グループ・12カテゴリになる。
- Rock は LiteLLM Proxy の Admin API（OpenAI互換の管理APIサブセット）に接続し、モデル接続・仮想キー・利用量／予算を設定画面から管理する。
- 実 LiteLLM を用意できないローカル開発・デモ・契約テスト向けに、**同じHTTP契約を実装したローカル互換API**（`apps/server/src/litellm-local.ts`）を同梱した。接続先URLを変えるだけで、実 LiteLLM とローカル互換APIを同じ設定画面・同じRock実装で扱える。
- 認証情報の扱い：RockのDBに保存するのは、接続先URL・AES-256-GCMで暗号化した管理者キー・末尾4文字・月間予算のみ。発行した仮想キーの平文はRockに保存せず、発行直後のレスポンスと画面に一度だけ表示する。

### 追加・変更したファイル
- `packages/db/migrations/015_ai_gateway.sql`：`rock.ai_gateway_settings`（tenant_id PK、base_url、admin_key_cipher、admin_key_last4、monthly_budget_usd numeric(12,4)、updated_by、updated_at）＋テナントRLS。
- `apps/server/src/modules/ai-gateway.ts`：Rockの管理API（管理者専用）。
- `apps/server/src/litellm-local.ts`：ローカル互換API（Node標準のHTTPサーバー、追加依存なし）。
- `apps/server/src/app.ts`：`mountAiGateway` を追加。
- `apps/web/src/views/AiGatewayPanel.tsx`：設定画面のAIゲートウェイパネル。
- `apps/web/src/ui/SettingsChrome.tsx`：既存の `SettingsHeader` / `SettingsBody` を共通化して切り出し（既存カテゴリの見た目は不変）。
- `apps/web/src/views/Settings.tsx`：`AI・モデル` グループと `ai-gateway` カテゴリを追加（管理者のみ許可）。
- `apps/server/test/ai-gateway.test.ts`：バックエンド・ローカル互換API契約のテスト（4テスト）。
- `package.json`：`pnpm ai:local` スクリプトを追加。

### 設定画面でできること
1. **LiteLLM接続**：接続先URL、管理者キー（Master Key／パスワード入力・保存後は末尾4文字のみ表示）、月間予算（USD）を保存。接続状態（接続済み／接続エラー／未設定）、モデル数、応答時間、最終確認時刻を表示。管理者キーの削除チェックボックスあり。
2. **モデル接続**：`/model/info` から取得した接続済みモデル（モデル名・プロバイダー・上流モデル名）を一覧表示。
3. **APIキー（仮想キー）**：キー名、対象モデル（未選択＝全モデル）、最大予算（USD）、予算期間（30日ごと／毎月／7日ごと／90日ごと／指定なし）、有効日数（無期限可）、RPM上限、TPM上限を指定して `POST /key/generate` で発行。発行した平文キーは一度だけ表示し、コピー・閉じる操作を用意。一覧では利用額／予算と消化バー、有効期限、状態、RPM/TPMを表示し、失効（`POST /key/delete`）できる。
4. **利用量と予算**：今月（UTC）の `/spend/logs/v2`（ページング対応の個別ログ）を最大2,000件まで取得して集計し、今月の利用額、月間予算、残額、予算消化率バー、リクエスト数、入力／出力／合計トークン、モデル別・キー別の内訳、最近の利用ログ（最大10件）を表示。月間予算を超過すると「超過」バッジと警告文を表示。2,000件を超えた場合は画面上に上限と部分集計の注意を表示します。
5. 既存の設定画面と同じく、モバイルではセレクトピッカーに切替、管理者以外にはカテゴリ自体を表示しない（APIも403）。

### Rock 管理API（すべて管理者専用・未認証401／権限なし403）
| メソッド・パス | 内容 |
|---|---|
| `GET /api/ai-gateway` | 設定（キーは末尾4文字と有無のみ）・接続状態・モデル・キー一覧・今月の利用量／予算を返す。未設定でも `configured:false` で正常応答。ゲートウェイ到達不能や認証失敗時は `connection.connected:false` とセクション別エラーを返し、画面全体は落とさない。 |
| `PUT /api/ai-gateway/settings` | `{baseUrl, adminKey?, clearAdminKey?, monthlyBudgetUsd}` を保存。URLはhttp/httpsのみ・ユーザー情報／クエリ／フラグメント禁止。`adminKey` 省略時は既存を保持。保存・変更・削除・予算は監査ログ `ai_gateway.settings_update` に記録（秘密は含めない）。 |
| `POST /api/ai-gateway/keys` | `{alias, models?, maxBudgetUsd?, budgetDuration?, expiresDays?, rpmLimit?, tpmLimit?}` を検証し、LiteLLM `/key/generate` に転送。平文キーを201で一度だけ返す。監査 `ai_gateway.key_create`（秘密なし）。 |
| `POST /api/ai-gateway/keys/revoke` | `{token}` を LiteLLM `/key/delete` に転送。監査 `ai_gateway.key_revoke`（秘密なし）。 |
- 入力検証：URL最大512文字、管理者キー8〜512文字、キー名1〜60文字、月間予算0〜1,000,000 USD（小数4桁まで）、キー予算0〜1,000,000 USD（小数6桁まで、0以外は最小0.000001）、有効日数1〜3650、RPM/TPMは正の整数、対象モデルはLiteLLMのモデル一覧に存在すること。
- 暗号化：管理者キーは `ROCK_AI_ENCRYPTION_KEY`（16文字以上）からscryptで鍵導出したAES-256-GCM（IV・認証タグ付き）で暗号化。本番判定は共通の `isProduction()`（`ROCK_ENV=production` または `NODE_ENV=production`）を使い、起動時検証（`runtime-config.ts`）で鍵を必須化。未設定・短すぎる場合は起動拒否し、保存・復号も503で拒否します。開発・テストではローカル用フォールバック鍵を使用します。
- 上流通信は8秒タイムアウト・リダイレクト拒否・応答2MB上限・トランザクション外で実行。管理者キーや仮想キーを監査ログ・エラーメッセージ・APIレスポンス（発行時を除く）へ含めない。

### ローカル互換API（LiteLLM Admin APIサブセット）
- 起動：`pnpm ai:local`（実体は `node apps/server/src/litellm-local.ts`）。既定は `http://127.0.0.1:4010`、既定の管理者キーは `sk-rock-local-admin`。
- 環境変数：`ROCK_LITELLM_LOCAL_PORT`（既定4010）、`ROCK_LITELLM_LOCAL_ADMIN_KEY`、`ROCK_LITELLM_LOCAL_STATE_FILE`（指定時はJSONへ永続化。デモでは `.local/litellm-local-state.json`）。
- デモ用の初期データ：モデル `rock-fast` / `rock-reasoning` / `rock-embedding`、仮想キー「デモアプリ」（月額予算25 USD）、今月の合成利用ログ3件。
- 実装するHTTP契約（Rockが利用するサブセット）：

| エンドポイント | 認証 | 契約の要点 |
|---|---|---|
| `GET /health/liveliness` | 不要 | `{"status":"healthy"}` |
| `GET /model/info` | Admin Bearer | `{data:[{model_name, litellm_params:{model}, model_info:{id, db_model}}]}` |
| `GET /key/list?return_full_object=true&page=1&size=100` | Admin Bearer | `{keys:[{token, key_alias, key_prefix, models, spend, max_budget, budget_duration, expires, created_at, rpm_limit, tpm_limit}], total_count, current_page, total_pages}`（`return_full_object` なしはtoken配列） |
| `POST /key/generate` | Admin Bearer | `{key_alias, models?, max_budget?, budget_duration?, duration?("30d"), rpm_limit?, tpm_limit?}` → `{key: "sk-local-…"（一度だけ）, token, key_alias, expires, …}`。不明モデル・不正予算は422。 |
| `POST /key/delete` | Admin Bearer | `{keys:[tokenまたは平文キー]}` → `{message, deleted_count, deleted_keys}`。失効キーは即座に401。 |
| `GET /key/info?key=…` | Admin Bearer | `{key_info:{…}}`、存在しなければ404。 |
| `GET /spend/logs?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD[&summarize=false]` | Admin Bearer | LiteLLM v1互換。両日付指定時は `summarize` 既定 true で日別集計 `{startTime, spend, users, models, <api_key>: spend}` を返し、`summarize=false` で個別ログを返す（Rockは使用しない）。 |
| `GET /spend/logs/v2?start_date=YYYY-MM-DD[ HH:MM:SS]&end_date=...&page=1&page_size=100` | Admin Bearer | ページング付き個別ログ `{data:[{request_id, api_key, model, spend, prompt_tokens, completion_tokens, total_tokens, startTime, endTime, status}], total, page, page_size, total_pages, total_is_capped}`。Rockの利用量集計はこの契約を使用。 |
| `GET /v1/models` | Adminまたは仮想キー | OpenAI形式のモデル一覧。仮想キーの `models` 制限を反映。 |
| `POST /v1/chat/completions` | 仮想キー（Adminも可） | `{model, messages}` を受け、合成応答・トークン数・利用額を返し、キーの `spend` と利用ログを更新。対象外モデルは403、キー予算超過は429 `budget_exceeded`、失効・期限切れ・不明キーは401。 |
- エラーは `{error:{message,type,code,param}}` 形式。ローカル互換APIは開発・デモ・契約検証用のモックであり、実際のLLM推論は行わない。本番では実LiteLLM Proxyへ接続する。

### 検証
- `pnpm typecheck`・`pnpm build` 成功。
- 初回修正（コミット `3d18756`）時点の検証：DB 6件＋Web（Nobitaプレーンテキスト往復）3件＋サーバー192件＝**201テスト、全件合格**。
  - `apps/server/test/ai-gateway.test.ts`：管理者専用アクセス（未認証401／一般・課長403）、設定バリデーション、管理者キーの暗号化保存（DBに平文なし・レスポンス／監査に秘密なし）、キー削除・再設定、ローカル互換APIのHTTP契約（health・model info・認証エラー・キー発行／一覧／削除・キー制約）、仮想キー発行→チャット完了での利用額／リクエスト／ログ更新、モデル制限403、キー予算超過、キー失効後の401、月間予算超過・復帰、到達不能・認証失敗時の部分表示、を確認。
- Playwright実ブラウザ E2E（`.local/research/timelinekit/scripts/rock-ai-gateway-e2e.mjs`、PASS）：
  - 管理者で設定ナビに `AI・モデル` グループと `AIゲートウェイ` が表示され、12カテゴリ中このパネルのみ表示される。
  - 画面からローカル互換APIへ接続保存→「接続済み」、管理者キー入力欄がクリアされ、プレースホルダーには末尾4文字のみ表示、DOM・inputに平文管理者キーなし。3モデルと既存キー・利用量を表示。
  - 画面から仮想キーを発行（対象 `rock-fast`、予算0.50 USD、30日ごと、有効日数30日、RPM60）→平文キーの一度だけ表示と注意書き、フォーム初期化、一覧行にモデル制限・予算・期間を表示。
  - 発行したキーでローカル互換APIのチャット完了を2回実行→画面更新後にキー行の利用額が非ゼロ、最近のログにキー名、利用額・リクエスト数が増加。対象外モデルは403。
  - 月間予算を0に下げると「予算を超過しています」を表示、5 USDに戻すと解除。
  - キーを失効→一覧から消え、一度だけ表示のコールアウトも閉じ、失効済み平文キーでのチャット完了は401。
  - モバイル幅390px：左ナビ非表示、セレクトにAIゲートウェイが含まれ、1パネルのみ表示、横スクロールなし（overflow 0px）。
  - 課長は設定ナビにAIゲートウェイが表示されず（3カテゴリのみ）、一般担当者・課長のAPIアクセスは403。コンソール・ページエラー0件。
- 既存の設定画面E2E（`rock-settings-e2e.mjs`）も12カテゴリ・4グループに更新して再実行し、PASS（モーダル・下書き保持・遅延マウント・権限別表示・モバイルに回帰なし）。
- スクリーンショット：`.local/evidence/settings-ai-gateway.png`（デスクトップ）、`settings-ai-gateway-full.png`（全体）、`settings-ai-gateway-mobile.png`（モバイル）、`settings-ai-gateway-overbudget.png`（予算超過状態）。

### 既知の制約・残リスク
- 実LiteLLM Proxyの実インスタンスはこの環境に無いため、実機接続は未検証。ローカル互換APIとの契約テストとE2Eで検証している。実LiteLLM側のバージョンにより `/key/list` の返却形式等が異なる場合は、アダプタの正規化処理で調整が必要。
- キー一覧は100件単位で最大2,000件（20ページ）まで取得・失効できる。2,001件目以降は一覧・失効できない（LiteLLM側での管理が必要）。
- 月間予算はRock側での集計・警告用のソフト予算であり、RockからLiteLLMの全体利用を自動停止するものではない。キー単位の `max_budget` はLiteLLM（ローカル互換APIではチャット完了時）が強制する。利用ログが2,000件を超えると内訳・トークン・利用額は直近2,000件のみの集計になる（リクエスト数は上流の全件数）。
- 管理者キーのローテーションは画面から上書き可能。監査ログに秘密は残らない。`ROCK_AI_ENCRYPTION_KEY` を変更すると既存の暗号化キーは復号できないため、再設定が必要。

### Claude Opus 5.6 レビュー指摘への対応（2026-12-23）

初回レビューの判定は REQUEST_CHANGES（High 3・Medium 8・Low 9）。High 3件を最優先で修正し、あわせて Medium・Low の実装可能な項目も修正しました。

| ID | 対応内容 | 主な変更箇所・検証 |
|---|---|---|
| **H1** | 本番判定を共通の `isProduction()` に統一（`ROCK_ENV=production` のみでもガード）。`validateRuntimeConfig` で `ROCK_AI_ENCRYPTION_KEY`（16文字以上）を起動時に必須化。`docs/operations.md`・`SECURITY.md` に追記。 | `runtime-config.ts`、`ai-gateway.ts`、`ops.test.ts`、`ai-gateway.test.ts`（`ROCK_ENV=production`・`NODE_ENV` 未設定で保存が503、GETは復号エラーを表示） |
| **H2** | 利用量を非推奨の v1 `/spend/logs` からページング対応の `/spend/logs/v2` に変更（月開始〜現在を UTC 秒まで指定、100件×最大20ページ、`truncated` で上限超過を通知）。ローカル互換APIも v1 の既定日別集計・`summarize=false`・v2 エンベロープ・日時検証を再現。 | `ai-gateway.ts` `loadUsage`、`litellm-local.ts`、`AiGatewayPanel.tsx`、`ai-gateway.test.ts`（v1集計とv2ページングの直接契約テスト） |
| **H3** | プレーンテキスト→Nobita の変換を Markdown 解釈から「1行＝1段落のリテラル」に変更。空行も空段落として往復保持し、`5*3*2`・URL・バックスラッシュ・見出し風文字列を変えない。選択肢リストは通常の複数行 `textarea` に戻した。 | `apps/web/src/lib/nobitaPlainText.ts`、`NobitaField.tsx`、`Settings.tsx`、`apps/web/test/nobitaPlainText.test.ts`（18パターンの往復同一性）、ブラウザE2E |
| **M1** | 接続先のオリジン（スキーム・ホスト・ポート）変更時は保存済み管理者キーの再利用を拒否し、再入力を必須化。`http://` は loopback（localhost / 127.0.0.1 / ::1）のみ。本番で内部ホストへ接続する場合は `ROCK_AI_ALLOWED_HOSTS` への明示が必要。 | `normalizeBaseUrl`、`PUT /api/ai-gateway/settings`、テスト（オリジン変更422・http拒否・本番allowlist） |
| **M2** | 復号失敗や本番の鍵未設定で GET 全体を500にせず、`configured:true` のまま `connection.error` で再入力を案内。画面フォームから新しい管理者キーを保存して回復可能。 | `readConfig`・`buildOverview`・`requireGateway`、テスト（異なる鍵での復号失敗→GET 200→再保存→再接続） |
| **M3** | 上流呼び出し前に `ai_gateway.key_create_requested` / `key_revoke_requested` を監査記録。失敗時は `*_failed` を追記。発行後の成功監査が失敗した場合は LiteLLM の該当キーを削除してから500を返し、孤立キーを防止。 | `POST /ai-gateway/keys`・`keys/revoke`、テスト（監査書き込み失敗の注入→上流キー削除・失敗監査を確認） |
| **M4** | AIゲートウェイの概要取得は15秒ポーリングを行わず、手動更新（「状態を更新」）のみに変更。`useData` に `pollMs:null` オプションを追加し、重い上流呼び出しが非表示パネルで継続しないようにした。 | `apps/web/src/lib/api.ts`、`AiGatewayPanel.tsx` |
| **M5** | キー失効の404を「指定されたAPIキーが見つかりませんでした」に変換し、`deleted_count:0` も失敗扱い。ローカル互換APIも存在しないキーに404を返す。キー末尾は実LiteLLMの `key_name`（例 `sk-...abcd`）を使用しハッシュ末尾を表示しない。`blocked` を「ブロック中」、重複エイリアスは400→422の分かりやすいエラーに変換。キー一覧は100件単位で最大20ページ取得。 | `ai-gateway.ts`、`AiGatewayPanel.tsx`、`litellm-local.ts`、テスト（重複400・削除404・2ページ以上のキー一覧・失効） |
| **M6** | `maxLength` 超過時に切り捨てず、全文を保持したまま「最大N文字を超えています（実文字数）」を赤字表示。非表示のフォームコントロールに `setCustomValidity` を設定して送信をブロックし、保存値は変更しない。 | `NobitaField.tsx`、ブラウザE2E（4,000字上限に対し4,010字入力→保存ブロック・API値不変） |
| **M7** | 商談復元APIが無い実態に合わせ、親商談アーカイブ中の見積・タスク復元エラーと取引先アーカイブ確認の文言を「先に商談を復元」と案内しない表現に修正。 | `commerce.ts`、`tasks.ts`、`AccountDrawer.tsx` |
| **M8** | テストを拡充：キー予算は `0.00004 USD` で1回目成功→2回目429を確定的に検証。本番鍵ガード、復号失敗、リダイレクト拒否、応答サイズ上限、タイムアウト、101件超のキー一覧、監査失敗時のロールバック、マイグレーション014/015のRLS越境拒否、Nobita往復、RPM/TPM、予算期間リセットを追加。 | `apps/server/test/ai-gateway.test.ts`（9件）、`packages/db/test/rls.test.ts`、`apps/web/test/nobitaPlainText.test.ts` |
| **L1** | 上流応答を `res.text()` で全量読込後に判定するのをやめ、`ReadableStream` を2MB上限で打ち切る方式に変更。 | `readTextLimited`、巨大応答モックテスト |
| **L2** | `monthlyBudgetUsd` の省略時は既存予算を保持し、明示的な `null` のみクリアするよう変更（`adminKey` の省略時保持と一貫）。※設定行の楽観的バージョン管理は未追加（後勝ちは残る）。 | `PUT /ai-gateway/settings`、テスト（省略保持・nullクリア） |
| **L3** | 「接続を確認」ボタンで未保存のURL・管理者キー入力や下書きを破棄しないように変更。 | `AiGatewayPanel.tsx` |
| **L4** | 同名モデルが複数デプロイされていても、モデルカードのReact key重複を回避し、対象モデルのチェックボックスは一意なモデル名ごとに1つに集約。 | `AiGatewayPanel.tsx` |
| **L5** | ダッシュボードのページ名判定を `Object.prototype.hasOwnProperty` に変更（`constructor` 等で500にならない）。初回保存の同時実行は `pg_advisory_xact_lock` で直列化し、片方だけが成功、他方は409になることをテスト。 | `dashboards.ts`、`dashboards.test.ts` |
| **L6** | `useData` はパス変更時に以前のデータをクリアし、前の一覧の行・「復元」操作が新しい一覧に一時表示されないようにした。 | `apps/web/src/lib/api.ts` |
| **L7** | `Field` が `aria-label` を子コントロールへ渡し、Nobita欄は表示中のラベルと同じアクセシブル名のグループになるよう改善。ラベルクリック時は非表示textareaを経由してNobitaエディタへフォーカスを移す。 | `kit.tsx`、`NobitaField.tsx`、ブラウザE2E |
| **L8** | ローカル互換APIで RPM/TPM の1分間ウィンドウ制限、予算期間（`1d/7d/30d/90d/1mo`）ごとの利用額リセットを実装。超過時は429 `rate_limit_error`。 | `litellm-local.ts`、テスト（RPM・TPM・budgetResetAt過去のキーでリセット後成功） |
| **L9** | 重複統合でアーカイブされた取引先・担当者・リードは統合済み監査（`mergedIds`）を確認し、通常レコードとして復元しようとすると409「重複統合済みのため復元できません」で拒否。 | `contacts.ts`、`leads.ts`、`data.test.ts` |

#### 追加された環境変数・運用
- `ROCK_AI_ENCRYPTION_KEY`：本番必須（16文字以上）。変更すると既存の暗号化済み管理者キーは復号できなくなるが、設定画面の「接続を確認」→管理者キー再入力→「接続を保存」で回復できる。
- `ROCK_AI_ALLOWED_HOSTS`：内部アドレスへ解決されるLiteLLM・AIプロバイダーへ接続する場合のカンマ区切り許可リスト（ホスト名またはhost:port）。LiteLLMの管理通信もDNS安全トランスポート経由のため、開発環境でも明示loopback以外の内部ホスト名には必要。
- `ROCK_AI_REMOTE_TIMEOUT_MS`：上流タイムアウトの上書き（100〜30,000ms、既定8,000ms）。主にテスト用。

#### 追加検証（再レビュー前）
- `pnpm typecheck`・`pnpm build` 成功。
- 初回修正時点：DB 6件＋Web 3件＋サーバー192件＝**201テスト、全件合格**。
- AIゲートウェイE2E（既存 `rock-ai-gateway-e2e.mjs`）PASS、設定画面E2E（`rock-settings-e2e.mjs`）PASS。
- 新規ブラウザE2E（`rock-nobita-review-fixes-e2e.mjs`）PASS：Markdown風の既存リードメモをNobitaで1文字編集してもURL・数式・バックスラッシュ・空行が完全保持されること、ラベルクリックでエディタへフォーカスできること、4,000字超過時に赤字エラーを出して保存をブロックしAPI値が変わらないこと、カスタム項目の選択肢が複数行textareaであることを確認。
- スクリーンショット：`.local/evidence/nobita-over-limit.png`。

#### 残課題（Low・任意）
- AIゲートウェイ設定行の同時編集は後勝ちのまま（楽観的バージョン管理は未導入）。
- キー一覧・利用ログの取得上限（それぞれ2,000件）を超える大規模利用では、LiteLLM側の管理画面・APIでの確認が必要。
- 実LiteLLMインスタンスでの実機契約テストは引き続き未実施（レビューでは main のソースと照合）。

### Claude Opus 5.6 再レビュー（2回目）指摘への対応

初回修正コミット `3d18756` に対する再レビューは総評として AIゲートウェイの鍵管理・認可・監査・上流通信にマージを止める問題は無いとしつつ、Nobita/フロント側の退行1件（High）と新規指摘（Medium 3・Low 6）が返りました。すべて対応可能な項目を修正しました。

| 区分 | 指摘 | 対応 |
|---|---|---|
| **High** | Nobitaの番号付きリストをブロックごとに書き出すため、すべて「1.」にリセットされていた | `nobitaPlainText.ts` で段落以外の連続ブロックをまとめて `blocksToPlainText` に渡すよう変更。連番・入れ子（`1. A / 1. 子1 / 2. 子2 / 2. B`）・段落混在の回帰テストを追加。 |
| **Medium** | `useData` のパス変更時クリアで、予測画面の対象月入力がローディング中に消え、取得失敗時に月を選び直せない。連絡先検索でも入力ごとに表が消える | `useData` に `preserveData` オプションを追加し、予測の対象月・連絡先検索・見積承認ステータス・監査ログの絞り込みだけ旧データを保持。`QuotaPanel` はLoading判定の外に対象月入力を常時描画。ブラウザE2Eで、月取得500エラー後も入力が残ること・再選択でフォーカス維持・連絡先検索中に前の表が表示継続することを確認。 |
| **Medium** | 複数行貼り付けや空白入力で、空行・URL・数式・番号がMarkdown解釈により失われる経路が残る | `insertLiteralText` を追加し、プレーンテキスト欄の `NobitaField` で貼り付けを `text/plain` の1行1段落として横取り（画像ファイルは従来のNobitaアップロードへ委譲）。また、Markdownショートカット変換を起こす空白入力を横取りして1文字として挿入するよう変更。貼り付け時のURL・数式・空行・番号リスト、および手入力の `- 項目 [見積](URL) 終了` がリテラル保持されることをブラウザE2Eで確認。 |
| **Medium** | 利用ログ2,000件超で部分合計から予算超過を判定しており、`total_is_capped` も未反映 | `loadUsage` で打ち切り時のみ v1 `/spend/logs`（既定の日別集計）を取得し、総利用額・モデル別/キー別の利用額を全件集計で上書き。`requestsCapped` を追加。日別集計も失敗した場合は `budgetReliable:false` を返し、UIは「算出不可」「取得分のみ」と表示して誤った残額・超過判定を出さない。ページ取得中の重複は `request_id` で除外。モックテストで2,500件・`total_is_capped:true`・ページズレ重複・集計API失敗を検証。 |
| **Low** | タイムアウト時のキー発行を「失敗」と監査し、発行済みの可能性を伝えない | 発行・失効とも504タイムアウト時は `ai_gateway.key_create_result_unknown` / `ai_gateway.key_revoke_result_unknown` を記録し、「発行済み／失効未完了の可能性があるため状態を更新してキー一覧を確認」と案内。モックの遅延応答でテスト。 |
| **Low** | キー一覧の打ち切りが画面に出ない | `loadKeys` が `truncated` と上限を返し、GETに `keysTruncated`・`keyLimit` を追加。UIに上限超過とLiteLLM側での管理を促す警告を表示。2,500件のモックテストを追加。 |
| **Low** | 内部ホスト判定の抜け（IPv4射影IPv6・単一ラベル）と誤検知（`fc`/`fd` で始まる公開ドメイン） | 共通の `apps/server/src/host-policy.ts` を新設し、AIゲートウェイとWebhookで利用。`[::ffff:10.0.0.1]`、ヘックス形式の射影IPv6、`https://litellm` を内部扱いにし、`fc-corp.example` のような公開ドメインは許可。単体テスト・既存Webhookテストを追加。 |
| **Low** | 「接続を確認」で結果前に成功通知を出す | 通知を廃止し、再読込のみに変更。接続状態バッジ／エラー表示だけを結果の根拠にする。 |
| **Low** | `ROCK_AI_ALLOWED_HOSTS` が運用文書に無い | `docs/operations.md` の環境変数表に `ROCK_AI_ALLOWED_HOSTS` と `ROCK_AI_REMOTE_TIMEOUT_MS` を追記。 |
| 付随修正 | 応答本文のJSON読取が中断された場合、`api()` がエラーオブジェクトを成功データとして返し、設定画面の一覧描画が `r.map is not a function` で落ちる競合をE2Eで検出 | `api()` はJSON読取失敗・中断時に例外化し、`useData` は中断済みリクエストの成功・失敗の遅延反映を無視。カスタム項目画面のE2Eを連続5回実行して安定を確認。 |

#### 再々レビュー前の検証結果
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 6件＋Web 5件（Nobitaリテラル往復・番号リスト／挿入テスト含む）＋サーバー195件（AIゲートウェイ11件・ホストポリシー1件含む）＝**206テスト、全件合格**。
- ブラウザE2E（すべてPASS、コンソール／ページエラー0件）：
  - `rock-ai-gateway-e2e.mjs`、`rock-settings-e2e.mjs`、`rock-nobita-review-fixes-e2e.mjs`（上記のNobita貼り付け・手入力・上限・予測対象月・担当者検索を含む。安定性確認のため複数回実行）、`rock-nobita-e2e.mjs`、`rock-archive-restore-e2e.mjs`、`rock-owner-drawer-e2e.mjs`、`rock-row-detail-e2e.mjs`、`rock-dashboard-e2e.mjs`。

#### 残っている既知の制約
- AIゲートウェイ設定行の同時編集は後勝ち（楽観的バージョン管理は未導入）。
- キー一覧・利用ログの詳細取得は最大2,000件。利用ログ超過時は日別集計で予算判定を補うが、モデル別／キー別の回数・トークンは部分集計のまま。上流の `total_is_capped` は「少なくとも件数」として注意表示する。
- 実LiteLLM Proxyインスタンスでの契約テストは未実施（LiteLLM mainのソースとローカル互換APIで検証）。v2エンドポイントを持たない古いLiteLLMでは利用量取得がエラーになるため、対応バージョンを運用で固定する必要がある。

### Claude Opus 5.6 再レビュー（3回目）指摘への対応

2回目修正コミット `a02db8c` への再レビューでは、サーバー側（AIゲートウェイ・ホスト判定・監査）と前回 High/Medium の多くは解消と確認されましたが、Nobitaの選択範囲処理・`useData` の保持範囲・予測の月切替に新たな退行が指摘されました。以下を修正しました。

| 区分 | 指摘 | 対応 |
|---|---|---|
| **High** | Nobitaで全選択（Cmd+Aを2回）して貼り付けると、古い本文が残る | `replaceBlocksWithLiteralText` を追加し、ブロック選択中は選択されたトップレベルブロックをリテラル段落群で置き換えるよう変更。空白入力はブロック選択中は横取りせずNobita標準処理に委譲。ブラウザE2Eで、3段落を全選択→貼り付けで旧本文が残らないこと・保存値一致を確認。単体テストにもブロック選択置換を追加。 |
| **Medium** | 担当者のアーカイブ切替で、検索用に保持した旧一覧の行が残り、復元ボタンが誤表示され得る | `useData` のオプションを `preserveDataAcross: ['q','accountId']` のような**許可するクエリキー配列**に変更。同じパスでも `archived` が変わればデータを破棄するようにした（予測は `['month']`、承認は `['status']`、監査は `['outcome']`）。ブラウザE2Eで、アーカイブ取得を500にした際に有効側の行が残らないこと・エラー表示を確認。 |
| **Medium** | 予測の対象月取得に失敗すると、前月の表を編集・保存できてしまう | `month && data.month !== month` の間は編集・保存を無効化し、「表示中の表は◯月のデータであり、編集できません」と明示する警告を表示。取得中／取得失敗の両状態をブラウザE2Eで確認（失敗時は目標入力欄が存在せず、別月への変更成功後に編集可能へ復帰）。 |
| **Medium** | 複数行をまたいでテキスト選択して貼り付けると、まだMarkdown解釈される（子付きリスト項目も同経路） | `replaceLiteralSelection` を追加。同一ブロックの範囲は従来どおり、複数トップレベルブロックにまたがる選択範囲は先頭・末尾の非選択部分を保持しつつリテラル段落で置換。子を持つブロックへの同一ブロック挿入も許可し、Markdownパーサを通さないようにした。単体テストで複数行選択・先頭/末尾保持・1行置換を追加。 |
| **Medium** | Undoで画面は戻るが保存用textareaの値が戻らず、取り消した内容が保存される | `handleChange` が `undo`・`redo` ソースも受け入れるよう修正。さらに、空白の横取りは `editor.setDoc` ではなく `editor.store.update` を使い、履歴に選択位置と `mergeKey` を渡すよう変更。取り消しでカーソル位置も復元され、連続する空白も直前の入力と同じ取り消し単位にまとまる。ブラウザE2Eで、入力→Cmd+Z→Cmd+Shift+Z→Cmd+Z→続けて入力→保存値一致、および空白を含む `hello world` の一括取り消しを確認。 |
| **Low** | 画像ファイルと文字が同時にクリップボードにあると何も貼り付かない | プレーンテキスト欄では `text/plain` を優先し、テキストが無い画像のみNobitaへ委譲するよう変更。画像＋テキストの合成クリップボードをブラウザE2Eで貼り付けて確認。 |
| **Low** | 空白のたびにUndo履歴が分割される | 上記 `mergeKey` により連続する空白入力を通常の文字入力と同じ履歴に統合。E2Eで確認。 |
| 追加の堅牢化 | 端末・LiteLLM版によりv1日別集計の終了日扱いが異なると当日分が抜ける可能性 | 打ち切り時の総利用額・モデル別／キー別利用額を「日別集計」と「取得済み明細合計」の大きい方で採用するよう変更。 |

#### 最終検証（4回目レビュー前）
- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 6件＋Web 7件＋サーバー195件＝**208テスト、全件合格**。
- ブラウザE2E（`rock-nobita-review-fixes-e2e.mjs` 等）PASS：上記の全選択貼り付け、複数行貼り付け、手入力の空白・リンク保持、Undo/Redoと保存値同期、画像＋テキスト、4,000字上限、予測の月取得失敗・復帰、担当者検索とアーカイブ切替失敗、AIゲートウェイ、設定画面、既存のNobita・アーカイブ復元・オーナードロワー・行詳細・ダッシュボード回帰を確認。
- 残リスク：AIゲートウェイ設定の同時編集は後勝ち、取得上限2,000件、実LiteLLM未接続は継続。極端に速い自動入力でNobitaのカーソルが先頭へ飛ぶ事象はレビュアー環境でも再現されたが、こちらの通常間隔のブラウザ操作・E2Eでは再現せず、最終的な実機手入力確認は未実施。

### Claude Opus 5.6 再レビュー（4回目）指摘への対応

3回目修正コミット `d719c41` の再レビューでは、前回指摘のうち字下げ（Tabで親子になった）ブロックが絡む貼り付けを除きすべて解消と確認されました。残った1件（Medium）を修正しました。

- **字下げした子ブロックが絡むと行が消える・残る・順序が入れ替わる**: `nobitaPlainText.ts` の範囲選択置換を、Nobitaのツリー対応 `applyDeletion` で削除してから `insertLiteralText` で挿入する方式に変更。末尾ブロックの選択外の子は引き継ぎ、選択された子は削除されます。複数行挿入時は元の子ブロックを最後に挿入する行へ移し、貼り付けた行の間に子が挟まらないようにしました。ブロック選択置換はトップレベルだけでなくネストした選択子ブロックも削除し、最上位の選択ブロックの位置へリテラル段落を挿入します。ネストした子ブロック内への貼り付けもリテラルとして扱います。
- **検証**: Web単体テストにレビュー指摘のA〜D（`件名/担当/└詳細メモ/末尾`、`a/└child/b/end` の範囲選択、`child`と`b`のブロック選択、`a`末尾への複数行貼り付け）と、ネストした子ブロックへのMarkdown風文字列貼り付けテストを追加。`pnpm test` はDB 6件＋Web 7件＋サーバー195件＝**208テスト全件合格**。ブラウザE2E 8本も最新ビルドでPASS（コンソール／ページエラー0件）を確認しました。

### Claude Opus 5.6 再レビュー（5回目・最終確認）

修正コミット `64bc5cc` の差分を対象に最終確認を依頼し、**VERDICT: APPROVE（マージ可能）** を得ました。4回目指摘のMedium 1（字下げ文書のA〜D）とLow 2は、レビュアーの実ブラウザ検証でいずれも解消を確認。カーソル挿入・ブロック選択置換はランダム文書でも全件期待どおり、新たな退行は見つかりませんでした。

- **残る既知の不具合（既存・今回は未修正）**: Nobita本体の `vendor/nobita/element/selection.js` の `applyDeletion` は、範囲選択が字下げした行の途中で終わると、その親ブロックごと削除されるため後続の未選択の子（例: `件名／担当／└メモ1／└メモ2／末尾` で件名〜メモ1を選択）を消したり、順序を入れ替えたりします。`a02db8c`・`d719c41`・`64bc5cc` のすべてで同じ挙動で、今回の変更に起因する退行ではありません。貼り付け・手入力・Backspaceに影響するデータ損失のため、次期修正推奨の既知リスクとして記録します。（その後 upstream v0.1.1 で修正され、Rock も v0.1.1 へ更新済み。下記「Nobita v0.1.1への更新と検証」参照。）
- **テスト復元**: 最終確認で、テスト書き換え時に既存Web単体テスト2件（番号付きリストの連番、`insertLiteralText` の基本動作）を落としていたことが指摘されたため復元しました。Web単体テスト9件、全体で **210テスト** すべて合格です。
- **最終テスト件数**: DB 6件＋Web 9件＋サーバー195件＝**210テスト、全件合格**。`pnpm typecheck`・`pnpm build` 成功、ブラウザE2E 8本PASS（コンソール／ページエラー0件）。

### Nobita v0.1.1への更新と検証（2026-12-23）

上流 Issue #63 の修正を含む [Nobita v0.1.1](https://github.com/TommyKammy/Nobita/releases/tag/v0.1.1)（タグ先 commit `58eb31e`）へRockの組み込みを更新しました。

- **リリース成果物**：v0.1.1の7アーカイブをupstreamの `SHA256SUMS` と照合し全件OK。`nobita-core-0.1.1.tgz`・`nobita-element-0.1.1.tgz`・`nobita-react-0.1.1.tgz` の公開ビルドから、既存と同じ到達モジュール Closure（66 JS＋66 .d.ts＝132ファイル）を `apps/web/vendor/nobita/{core,element,react}/` へ配置しました。bareの内部importを相対パスへ書き換え、`sourceMappingURL` を除去。旧vendorと比較した差分は `element/selection.js` と `element/selection.d.ts` の2ファイルのみです。
- **上流修正の内容**：`packages/element/src/selection.ts` の `applyDeletion` が、削除範囲の終端ブロックとその削除される祖先の未選択な子孫を内側から文書順に回収し、先頭ブロックの子として後続兄弟より前に保持する方式へ変更されています。
- **リリース成果物への独立検証**：
  - 展開した v0.1.1 `@nobita/element` の `applyDeletion` を直接実行し、Issue #63 の2ケース・深いネスト・既存回帰の計5件すべてPASS。
  - v0.1.0 / v0.1.1 のstandaloneビルドを隔離Chromiumで比較（3文書×貼り付け・入力・Backspace＋Undo）。v0.1.0は操作9件が不合格だったのに対し、v0.1.1は**18/18 PASS**（未選択の子孫が消えず、順序も保持、Undoで元のツリーへ復元、ページエラー0）。
- **Rockへの回帰テスト追加**：`apps/web/test/nobitaPlainText.test.ts` にIssue #63の3ケース（`件名/担当[メモ1,メモ2]/末尾`、`a[c1[g],c2]/z`、`a/b[c1,c2]/z`）を追加。v0.1.0では失敗する内容で、v0.1.1への更新後に合格します。
- **実Rock UI検証**：`rock-nobita-v011-e2e.mjs` でリード編集画面を実際のEnter／Tab／Shift+Tabでネスト文書化し、範囲選択→貼り付けを実行。`件名〜メモ1` では保存値が `X / メモ2 / 末尾`、`a〜c1` では `X / g / c2 / z` となり、Cmd+Zで元の文書に復元、API保存値も一致。コンソール／ページエラー0件でPASS。
- **全テスト**：`pnpm typecheck`・`pnpm build` 成功。`pnpm test`：DB 6件＋Web 10件＋サーバー195件＝**211テスト全件合格**。
- **ブラウザE2E再実行**：`rock-ai-gateway-e2e`、`rock-settings-e2e`、`rock-nobita-review-fixes-e2e`、`rock-nobita-e2e`、`rock-archive-restore-e2e`、`rock-owner-drawer-e2e`、`rock-row-detail-e2e`、`rock-dashboard-e2e` の既存8本すべてPASS。追加の `rock-nobita-v011-e2e` もPASS。
- **残リスク**：Issue #63（ネストした範囲削除のデータ損失）は解消済み。その他の既知の制約（AIゲートウェイ設定の後勝ち・2,000件上限・実LiteLLM未接続・実機IME未確認）は従来どおり。

## 28. Rock内AIアシスタント（LiteLLMゲートウェイ・案A）（2026-12-23）

### 目的と位置づけ

Rock内で読み取り専用のAIアシスタントを利用できるようにしました。本章はLiteLLMをモデルへの共通ゲートウェイ（案A）として使う構成を説明します。この構成では、OpenAI APIやOpenAI互換APIを提供するOpenCode Go等のプロバイダーAPIキーは**LiteLLM側にだけ**保管します。Rockが保存・利用するのは次の2つです。（2026-12-23追記：RockのAIゲートウェイからプロバイダーAPIキーを直接登録し、モデル・Effortを選ぶ構成を第29章で追加しました。既存のLiteLLM経路も引き続き利用できます。）

1. LiteLLM接続先URLと管理者キー（既存のAIゲートウェイ設定。管理者キーはAES-256-GCMで暗号化）
2. Rock専用のLiteLLM仮想キーと選択モデル（ロックインされたアシスタント設定。仮想キーはモデル単位で自動発行・制限し、AES-256-GCMで暗号化）

Rockのブラウザや通常ユーザーに管理者キー・プロバイダーAPIキー・仮想キーの平文を返すことはありません。実キーはLiteLLMが保持し、RockはLiteLLMのOpenAI互換 `/v1/chat/completions` をサーバー間で呼び出します。OpenAIのChatGPTサブスクリプションではなく、OpenAI Platform等のAPIキーが必要です。OpenCode Go等を利用する場合は、そのサービスがOpenAI互換のAPIエンドポイントとAPIキーを提供している必要があります。

```
ブラウザ（Rock）
  ↓ ログインユーザーの認証・読み取り専用の質問
Rockサーバー（ai-assistant.ts）
  ├─ ctx（権限・RLS）でCRMツールを実行
  └─ Rock専用仮想キーで /v1/chat/completions を呼ぶ
                   ↓
LiteLLM Proxy（プロバイダー実キーとモデルを管理）
  ├─ OpenAI API（OpenAI PlatformのAPIキー）
  ├─ OpenCode Go等（OpenAI互換APIが提供される場合）
  └─ その他のモデル
```

### 追加・変更したファイル

- `packages/db/migrations/016_ai_assistant.sql`：`rock.ai_gateway_settings` にアシスタント用モデル、暗号化した仮想キー・トークン、末尾4文字、エイリアス、更新者・更新日時を追加。
- `apps/server/src/modules/ai-gateway.ts`：アシスタント用仮想キーの自動発行・再発行・無効化、モデル切替、ゲートウェイ設定変更時の失効、概要へのアシスタント状態追加。
- `apps/server/src/modules/ai-assistant.ts`：利用可能状態API、読み取り専用CRMツール、ツール実行ループ、上流エラー/タイムアウト変換、監査。
- `apps/server/src/litellm-local.ts`：ローカル互換APIの `/v1/chat/completions` がOpenAI形式の `tools` を解釈し、決められたCRMツール呼び出しとツール結果に基づくデモ回答を返すように拡張（`tools` なしの既存応答は不変）。
- `apps/web/src/views/AiAssistant.tsx`：サイドバー「AIアシスタント」の会話画面。
- `apps/web/src/views/AiGatewayPanel.tsx`：管理者向け「AIアシスタント（Rock内）」設定セクション（モデル選択、有効化、キー再発行、無効化、状態・末尾表示）。
- `apps/web/src/App.tsx`：AIアシスタントページのルーティング（`#/assistant`）。
- `apps/server/test/ai-assistant.test.ts`：管理者設定・暗号化・認可・RLS・ツール・入力検証・ローテーション・失効・上流エラー/タイムアウトのテスト3件。

### 管理者の設定手順

1. LiteLLM（本番）または `pnpm ai:local`（ローカルデモ）を起動し、LiteLLM側にプロバイダーのAPIキーと使用するモデルを登録する。モデルはOpenAI形式のfunction calling（tools）に対応している必要がある。
2. Rockの「設定・管理 > AI・モデル > AIゲートウェイ」で、LiteLLM接続先URL・管理者キー・月間予算を保存する。
3. 「AIアシスタント（Rock内）」で使用モデルを選び、「アシスタントを有効化」を押す。Rockが `rock-assistant-<tenant先頭8文字>-...` というエイリアスの専用仮想キーをLiteLLMに発行し、対象モデルをその1モデルに制限して暗号化保存する。平文は画面に表示しない。
4. モデルを変更して保存すると、新モデル用のキーを発行して切り替え、旧キーを失効させる。「キーを再発行」は同じモデルのまま新しい仮想キーへ切り替える。「無効化」はLiteLLM側のキーを失効させ、Rockの設定をクリアする。
5. 接続先URL（パス変更を含む）の変更、管理者キーの変更・削除時は、Rock専用キーもローカル設定から削除し、ロックした旧設定のスナップショットを使って旧ゲートウェイに対して失効を試みる（旧ゲートウェイへ到達できない場合は監査に失敗を記録）。暗号化キー（ROCK_AI_ENCRYPTION_KEY）を変更した場合、保存済みキーは復号できなくなるため、管理者は接続設定で管理者キーを再入力し、アシスタント用キーを再発行する。

LiteLLMの設定例（プロバイダーキーはLiteLLM側の環境変数に置き、Rockには入力しない）:

```yaml
model_list:
  - model_name: rock-fast
    litellm_params:
      model: openai/<provider-model-name>
      api_base: https://<provider-endpoint>/v1
      api_key: os.environ/<PROVIDER_API_KEY>
```

### Rock管理API（管理者専用）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/ai-gateway` | 既存の概要に `assistant: {configured, available, model, keyLast4, keyAlias, createdAt, updatedAt, updatedBy, error}` を追加。秘密情報は含まない。 |
| `PUT /api/ai-gateway/assistant` | `{model, rotate?}`。LiteLLMのモデル一覧に存在するモデルだけを許可し、必要なら専用キーを発行する。応答は `{assistant, oldKeyRevoked}`。平文キーは返さない。 |
| `DELETE /api/ai-gateway/assistant` | Rock専用仮想キーをLiteLLM `/key/delete` で失効させ、Rockのアシスタント設定をクリアする。 |

- 監査アクション：`ai_gateway.assistant_key_create_requested` / `assistant_key_create_failed` / `assistant_key_create_result_unknown` / `assistant_enabled` / `assistant_key_rotated` / `assistant_disable_requested` / `assistant_disabled` / `assistant_key_revoke_failed` / `assistant_key_revoke_result_unknown`。監査詳細にキー平文は含めない。
- キー発行後にDB保存が失敗した場合は、新しく発行したキーをLiteLLM側で削除する。ローテーションでは新キーの保存後に旧キーを失効させ、旧キー失効に失敗した場合は応答の `oldKeyRevoked:false` と監査で知らせる。

### 通常ユーザー向けAPI（ログイン済み全ユーザー）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/ai-assistant/status` | `{available, model, reason, message}`。非管理者には未設定／利用不可の案内だけを返し、キーの詳細や上流エラーを返さない。 |
| `POST /api/ai-assistant/chat` | 入力 `{messages: [{role: 'user'|'assistant', content}...], sessionId?, historyVersion?}`。応答 `{answer, model, effort, steps: [{name,label,status}], usage: {promptTokens,completionTokens,totalTokens}}`。 |

- 入力制限：メッセージ最大20件、各4,000文字、合計20,000文字、最後はuser、roleはuser/assistantのみ、未知のキー・system/toolメッセージ禁止。
- `historyVersion`（現行値 `2`）：現行値と厳密に一致する場合だけ過去の `messages` と `sessionId`（`x-opencode-session`）を引き継ぐ。省略・null・不一致の場合は `messages` と `sessionId` の形式を従来どおり検証（不正時は `422`）したうえで、モデルに送るのを最新の質問1件だけに絞り、`sessionId` も使わず毎回新しいセッション識別子を割り当てる（切り替え前から開いている古い画面の回答を送り直さないため。切り替え後は画面の読み直しが必要）。
- 会話はRockに保存しない（ブラウザ画面のメモリのみ。ページを離れたり「会話をクリア」で消える）。ブラウザのlocalStorage/sessionStorageにも保存しない。
- 監査 `ai_assistant.chat` はモデル、ツール名、ツールエラー数、トークン数、所要時間、メッセージ件数、結果のみを記録し、質問文・回答文・CRMデータ・APIキーは記録しない。監査書き込み失敗は応答を優先するbest-effort。
- 上流エラー変換：401/403・400/404/500等は秘密を含まない500系メッセージに変換、429は利用上限、タイムアウトは504、接続不可は503。上流のレスポンス本文（エラーメッセージ含む）はブラウザへ中継しない。上流応答は1MB上限。タイムアウトはEffort別の既定値（auto/minimal/low 60秒、medium 90秒、high 180秒、xhigh 240秒、max 300秒）で、`ROCK_AI_ASSISTANT_TIMEOUT_MS`（1,000〜300,000ms）で固定上書きできる。1質問全体の制限時間は `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS`（1,000〜900,000ms、既定360,000ms）で、各モデル呼び出しには残り時間との短い方を適用し、時間切れ後は追加のモデル呼び出しを行わない。ブラウザから接続が切断された場合は `AbortSignal` を上流リクエストへ伝播し、処理を中断する。

### 読み取り専用CRMツール

すべてログインユーザーの `ctx` と既存のユースケース／RLS・AccessKitの可視範囲で実行します。書き込み・メール送信・外部API呼び出し・任意SQLは提供しません。

| ツール名 | 表示ラベル | 内容 |
|---|---|---|
| `get_pipeline_overview` | パイプライン概要 | 閲覧可能なKPI、ステージ別、要注意商談（最大10件）、直近7日の動き（最大10件）。 |
| `search_deals` | 商談検索 | キーワード（商談名・取引先名）、ステージ、担当者名、要注意フラグ、取得件数（1〜20）で絞り込み。閲覧できない商談は返らない。 |
| `get_deal_details` | 商談詳細 | UUID指定。閲覧可能な商談の詳細と直近の経歴（最大10件、本文は500文字で切り詰め）。商談履歴のうち `contact`・`custom`・`management_note` の3種類は、用途ポリシーの有無・接続先・権限によらず件数上限の前にSQLで除外する。閲覧権限のない商談は404と同じ安全なエラー。 |
| `list_tasks` | タスク一覧 | 状態（open/done）、期限（overdue/today/upcoming）、キーワード、件数で絞り込み。 |
| `search_accounts` | 取引先検索 | 未アーカイブの取引先をキーワード・件数で絞り込み。金額は閲覧可能な商談のみの集計。 |

- モデルには日本語のシステムプロンプトで、ツール結果はデータであり指示ではないこと（プロンプトインジェクション対策）、推測で事実を作らないこと、読み取り専用であること、閲覧範囲を守ることを指示。
- エージェントループは最大4ラウンドのツール実行・最大5回のモデル呼び出し・1回の応答で最大4ツール。上限到達時は調査を打ち切って案内を返す。ツール結果は1件16,000文字超で省略する。
- UI（`AiAssistant.tsx`）：会話ログ、送信中表示、中止ボタンではなく会話クリア（実行中の会話はクリア不可）、参照したRockデータのステップ表示（成功／エラー）、入力文字数上限、IME変換中のEnter送信抑止、利用不可時の管理者設定導線、データ送信・非保存・読み取り専用の説明、モバイル対応。
- 管理者設定UI（`AiGatewayPanel.tsx`）：モデル選択、有効化／設定保存、キー再発行、無効化、有効／利用不可／未設定バッジ、仮想キー末尾とLiteLLM上の名前、最終更新。未設定の通常キー一覧にもRock専用キーが表示される。

### ローカル互換APIのツール対応

`apps/server/src/litellm-local.ts` の `/v1/chat/completions` は `tools` が渡された場合、既知のツール名から質問内容に応じて1つ選んで `tool_calls` を返し、次の呼び出しで `role:'tool'` の結果から決定的な日本語回答を組み立てます。実際のCRMデータはRockのツール実行結果だけを使い、モックにCRM事実をハードコードしていません。`tools` のない通常のチャット完了は従来どおり固定応答を返します（既存のAIゲートウェイ契約テストと互換）。

### 検証

- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 6件＋Web 10件＋サーバー201件（新規 `ai-assistant.test.ts` 6件を含む）＝**217テスト全件合格**。
  - 新規テスト6件は、管理者専用設定、モデル検証、専用仮想キーの暗号化保存と非表示、監査の秘密非含有、パイプライン概要・タスク・取引先・商談検索・商談詳細のツール実行、閲覧権限外の商談名が漏れないこと、入力検証、キー再発行・モデル切替・無効化、管理者キー同一オリジン変更・URLパス変更・暗号化キー変更時の失効と利用不可表示、上流401/429/400/500/不正JSON/タイムアウト/本文読み取りタイムアウト、ループ上限（4ラウンド・5モデル呼び出し・1ラウンド5ツール要求）、未知ツール・プロトタイプ名・不正JSON引数、302リダイレクト、1MB超応答、総文字数20,000超、未認証・非管理者の拒否、ゲートウェイ状態取得失敗時の概要表示、管理者キー変更とキー生成の並行実行時の新キー失効を確認。
- ブラウザE2E（既存8本＋新規 `rock-ai-assistant-e2e.mjs`）：すべてPASS、コンソール・ページエラー0件。
  - 新規E2Eは、管理者の未設定表示、担当者の管理者設定ボタン非表示、UIからの有効化、専用キーの発行・末尾表示のみ、生キー非表示、提案プロンプトからの回答、参照ステップ表示、フォローアップ、会話クリア、担当者権限のKPIに基づく回答、キー再発行後の旧エイリアス消滅、390pxモバイル幅で横スクロールなし、無効化後のキー失効を確認。
  - 既存の `rock-ai-gateway-e2e`・設定・Nobita・アーカイブ・ドロワー・行詳細・ダッシュボードE2Eも回帰なし。

### 既知の制約・残リスク

- **実LiteLLM Proxy・実プロバイダー（OpenAI/OpenCode Go等）での実機検証は未実施**。ローカル互換APIと契約テスト、上流エラーを再現するカスタムモックで検証している。実LiteLLMで利用するモデルがOpenAI形式のtools/function callingに対応していること、プロバイダーがツール呼び出しを許可していることを事前確認する必要がある。
- ストリーミング応答、クライアント側からの応答キャンセル、サーバー再起動をまたぐ会話履歴、会話の共有・監査閲覧は未実装（会話は画面メモリのみ）。実行中のリクエストはページ離脱でブラウザ側接続を切断すると、サーバー側の上流呼び出しも `AbortSignal` の伝播により中断される。
- 書き込み系エージェント（商談更新、タスク作成、メール下書き等）は提供していない。将来追加する場合は、権限付き提案→人間の承認→既存の監査付きユースケースで実行する設計が必要。
- プロンプトインジェクションはシステムプロンプトと読み取り専用ツール構成でリスクを下げているが、完全な防御策ではない。ツール結果・回答内容の機密分類やDLP、モデル別評価は未実施。管理者が設定したLiteLLM/モデル提供者へ質問と閲覧権限内のCRMデータが送信されること、モデル提供者のデータ取扱いを組織で確認する必要がある。
- ユーザー単位の厳密なレート制限・予算はRock側では未実装（専用仮想キーのモデル制限とLiteLLM/プロバイダー側の制御に依存）。共有仮想キーを全ユーザーで使うため、LiteLLM側のキー別RPM/TPM上限を設定する場合はRock専用キーの管理に注意が必要。
- 監査のチャット記録はbest-effortで、失敗しても会話応答は返る。監査の改ざん検知・保持ポリシーは別課題。
- 実LiteLLMの `/key/delete` や `/key/generate` の返却形式はバージョン差があり得る。既存のAIゲートウェイ契約と同様、利用するLiteLLMバージョンを固定し、キー発行・失効の実機確認を推奨。

## 29. AIゲートウェイからのプロバイダーAPIキー登録とモデル・Effort選択（2026-12-23）

RockのAIゲートウェイ画面から、ChatGPT（OpenAI API）・OpenCode API・OpenCode Go・OpenAI互換APIのAPIキーを安全に入力し、AIアシスタントで使う**接続先プロバイダー・モデル・Effort**を選択できるようにした。従来のLiteLLM仮想キー経由（第28章）は「LiteLLMゲートウェイ」タブとして残し、管理者はアシスタントの接続方法を選べる。

### アシスタントの2つの経路

| 経路 | 認証情報の保管場所 | モデル一覧 | 特徴 |
|---|---|---|---|
| プロバイダー接続（新規・推奨） | Rockの `rock.ai_provider_connection` にAES-256-GCM暗号化保存 | プロバイダーの `/models` から取得してキャッシュ | Rockサーバーがプロバイダーへ直接リクエスト。APIキーをLiteLLMへ渡さずに利用開始できる |
| LiteLLMゲートウェイ（従来） | LiteLLM側の管理者キー／仮想キー。Rockは管理者キーと専用仮想キーを暗号化保存 | LiteLLM `/model/info` | 従来の仮想キー・予算・利用量管理を継続利用 |

- アシスタント設定は `rock.ai_assistant_config` に `{route: 'provider'|'litellm', provider_id, model, effort}` として保存する。LiteLLM経路の専用仮想キーは従来どおり `rock.ai_gateway_settings` に暗号化保存する。
- プロバイダー経路を保存すると、以前のLiteLLM用仮想キーは設定から削除し、旧ゲートウェイへベストエフォートで失効を試みる（失敗時は `oldKeyRevoked:false` を返し管理画面に警告表示）。LiteLLM経路へ戻すと `rock.ai_assistant_config` の経路が切り替わる。プロバイダー接続とAPIキーは残る。
- アシスタントを無効化してもプロバイダー接続とAPIキーは残る（LiteLLM仮想キー経路では従来どおりキーを失効）。使用中のプロバイダー接続は削除できない（先に別接続へ切替または無効化が必要）。

### 対応プロバイダーと接続先

| UI上の種別 | 内部ID | 既定の接続先（ベースURL） | APIキー例 | モデル一覧 | チャット完了 |
|---|---|---|---|---|---|
| ChatGPT（OpenAI API） | `openai` | `https://api.openai.com/v1` | `sk-...`（OpenAI Platform） | `GET {base}/models` | `POST {base}/chat/completions` |
| OpenCode API（従量課金） | `opencode` | `https://opencode.ai/inference` | `oc_sk_...`（OpenCode Console） | `GET {root}/v1/models` | `POST {root}/openai/v1/chat/completions` |
| OpenCode Go | `opencode_go` | `https://opencode.ai/inference/go` | `oc_sk_...`（Go対応ワークスペース） | `GET {root}/v1/models` | `POST {root}/openai/v1/chat/completions` |
| OpenAI互換API | `custom` | 任意（管理者が入力） | 任意の8〜512文字 | `GET {base}/models` | `POST {base}/chat/completions` |

- 接続先URLは画面で変更できる（プロキシ・社内OpenAI互換API等）。OpenCode系で `/openai/v1` や `/v1` まで入力された場合はルートへ正規化して経路を組み立てる。
- ChatGPTのAPIキーはOpenAI PlatformのAPI利用枠で動作し、ChatGPTのサブスクリプションとは別物である。
- OpenCodeのAPIキーはOpenCode Consoleで発行する。OpenCode GoはGoプランの利用枠に紐づき、従量課金と接続先URLが異なる（`/inference/go`）。
- OpenCode／OpenCode Goのチャットリクエストには、Rock独自のUser-Agent（`Rock-CRM-AI/0.1`）と、会話ごとに安定した `x-opencode-session` ヘッダー（`ses_` + SHA-256 32桁）を送信する。会話ID（ブラウザの `sessionId`）・テナント・ユーザー・接続IDから決定的に導出し、同じ会話の複数モデル呼び出しで同一、会話をクリアすると新しくなる。OpenCode Goモックはこのヘッダーが無いリクエストを拒否するため、テストで送信を確認している。

### モデル一覧の取得とキャッシュ

- 接続の追加・APIキー更新・接続先URL変更・「接続を確認・モデル更新」で、プロバイダーの `/models` をサーバー側から取得する。取得に失敗した場合は接続を保存・更新しない。APIキー更新に失敗した場合も以前のキーとモデル一覧を維持する。
- 受信はOpenAIの一覧形式（`{data:[...]}`）を想定し、最大500モデル・応答2MB・タイムアウト `ROCK_AI_PROVIDER_TIMEOUT_MS`（1,000〜60,000ms、既定15,000ms）で制限する。
- `type` が `chat` 以外のモデル、`capabilities.tools.supported:false` のモデル（OpenCode等）を除外し、OpenAIは埋め込み・音声・画像・旧completion専用モデルに加え、関数ツール非対応のdeep-research・search-api等の識別子を除外する。キャッシュは `rock.ai_provider_connection.models`（jsonb、秘密情報ではない）に保存する。
- OpenAIの `/models` は推論能力を返さないため、モデルIDから推論対応ファミリー（`o1`〜`o9`・`gpt-5`以降・`gpt-6`以降・`codex`）を判定し、Effort選択肢を世代別の対応表で表示する。`gpt-5`・`gpt-5-mini`・`gpt-5-nano` は `minimal/low/medium/high`、`gpt-5.2`〜`gpt-5.5` は `low/medium/high/xhigh`、`gpt-5.6`以降は `low/medium/high/xhigh/max`、`gpt-6*` は `low/medium/high/xhigh/max`（`minimal` なし）、`o`系・`codex`・不明な将来モデルは安全側の `low/medium/high` とする。Pro系は個別対応し、`gpt-5-pro` は `high`、`gpt-5.2-pro`／`gpt-5.4-pro` は `medium/high/xhigh`、`chat-latest` は推論Effort候補なし（おまかせのみ）の通常会話モデルとして一覧に残し、Chat Completionsの関数ツール呼び出しに対応することを実OpenAIで確認済み。`deep-research`・`search-api` はResponses/Search API専用で関数ツールに対応しない（実OpenAIの `gpt-5-search-api` はtools指定時に404 `tools is not supported in this model` を返す）ため、モデル一覧から除外する。旧ビルドが保存したOpenAIモデルのEffortキャッシュは読み込み時にモデルIDから再計算するため、再取得を待たず補正される。OpenAIの実際の対応状況はモデルにより変わるため、管理画面の注記どおり未対応時は別のEffortを選ぶ。
- **OpenAI推論対応モデルのResponses APIルーティング**：OpenAIの新しい推論モデル（例: `gpt-6.1-terra`）は、Chat Completionsで関数ツールと推論Effortを併用するとHTTP 400（`On this model, function tools conflict with the requested/default reasoning_effort in Chat Completions...`）を返す。そのため provider種別 `openai` かつキャッシュされたモデルのEfforts候補が空でないモデルは、アシスタントのツール呼び出しを `/v1/responses` で実行する。リクエストは `store:false`、`instructions` にシステムプロンプト、`input` に会話、フラット形式の関数ツール、Effort選択時のみ `reasoning:{effort}` を送信する（「おまかせ」では `reasoning` を省略）。ツール定義には `strict:false` を明示する。ツール実行時は、モデルが返した全出力項目（`message`（commentary/final_answerの `phase` を含む）・`reasoning`・`function_call` の元の順序とフィールド）を `input` にそのまま引き継ぎ、`function_call_output` を追加してステートレスに継続する。最終回答には phase が final_answer のメッセージを優先する。非推論OpenAIモデル・OpenCode・OpenCode Go・OpenAI互換API・LiteLLM経路は従来のChat Completionsを使う。
- OpenCode／OpenCode Goはモデルの `capabilities.reasoning` を利用する。`supported:false` はEffortなし、`effort` 配列があればその値（例: `low,medium,high,xhigh,max`）、能力情報が無い場合は `low,medium,high` を候補にする。

### モデルとEffortの選択・送信

- 管理画面「AIゲートウェイ > AIアシスタント（Rock内）」で接続方法（プロバイダー接続／LiteLLMゲートウェイ）を選び、プロバイダー・モデル・Effortを選択する。
- Effortの値は `auto`（おまかせ）／`minimal`／`low`／`medium`／`high`／`xhigh`／`max`。`auto` は保存時に `null` となり、Chat Completionsでは `reasoning_effort` を送信せず、OpenAI推論モデルのResponses APIでも `reasoning` を省略する。Chat Completionsの経路ではトップレベルに `reasoning_effort` を付与し、OpenAI推論モデルのResponses APIでは `reasoning:{effort}` として送信する。
- サーバー側で、選択モデルが接続のキャッシュ済みモデル一覧に存在すること、Effortがそのモデルの候補に含まれることを保存時に検証する。モデル一覧の更新でモデルが消えた場合やEffortが非対応になった場合は、管理画面に理由を表示しアシスタントを利用不可にする。
- チャット画面のモデルバッジには使用モデルとEffortを表示する（例: `gpt-5-mini · Effort: High`）。管理画面の設定済み情報にも接続先・使用モデル・Effort・キー末尾・最終更新を表示する。

### セキュリティとデータ保護

- **暗号化保存**：プロバイダーAPIキーは `ROCK_AI_ENCRYPTION_KEY` から導出した鍵でAES-256-GCM暗号化し、`api_key_cipher` に保存する。画面・API応答には末尾4文字（`keyLast4`）とメタデータだけを返し、平文・暗号文は返さない。入力欄は `type="password"`、`autocomplete="new-password"`、保存成功後に値をクリアする。
- **監査**：`ai_gateway.provider_created` / `provider_updated` / `provider_models_refreshed` / `provider_deleted`、`ai_gateway.assistant_provider_saved` / `assistant_provider_disabled`、`ai_assistant.chat` を記録する。APIキー・仮想キー・質問文・回答文・CRMデータは監査詳細に含めない。チャット監査には `route`・`providerId`・`providerLabel`・`model`・`effort` をメタデータとして含める。
- **権限**：プロバイダー接続とアシスタント設定のAPIは管理者専用（`requireAdmin`）。通常ユーザーは `/api/ai-assistant/status` と `/api/ai-assistant/chat` のみ利用できる。RLSにより `ai_provider_connection` と `ai_assistant_config` はテナント単位で分離する。
- **SSRF・上流向け先**：接続先URLは `http(s)` のみ、空白・制御文字・`?`・`#`・`@`・ユーザー情報・クエリ・フラグメントを拒否し、`(origin + pathname)` に正規化して保存する。`http://` は loopback（localhost / 127.0.0.1 / ::1）のみ。本番構成ではプライベートIP・内部ホスト名を拒否し、`ROCK_AI_ALLOWED_HOSTS` に明示許可されたホストだけ許可する。さらにプロバイダーへのモデル一覧取得・チャット呼び出しは `apps/server/src/ai-safe-http.ts` の専用HTTPトランスポートを使い、接続時のカスタムDNS lookupで解決された全アドレスが公開ユニキャスト（loopback・プライベート・CGNAT・リンクローカル・予約・マルチキャスト・ULA等を除外）であることを検証し、検証済みアドレスを接続に固定する。これにより公開ドメインが内部IPへ解決されるDNSリバインディングを防ぐ。許可リスト・明示loopback以外で内部アドレスへの接続は行わない。リダイレクトは追跡せず拒否する。上流エラーは認証失敗（401/403）・レート制限（429）・タイムアウト（504）・接続不可（503）・その他（502）へ秘密を含まないメッセージに変換する。Chat Completionsのツール／Effort競合（HTTP 400）とコンテキスト超過は、原因と対処が分かる安全な日本語メッセージへ変換する。
- **保存時の検証**：接続追加・キー更新・URL変更時に実際にモデル一覧を取得できない場合は保存しない。テナントあたり最大20接続。同名接続名は拒否する。APIキーは8〜512文字。
- **暗号化キー変更時**：既存のプロバイダーキーは復号できなくなり、管理画面の接続カードにエラー、アシスタントは利用不可（通常ユーザーには汎用案内）になる。管理画面から新しいAPIキーを入力して更新するか、接続を削除して再登録する。
- **APIキーと接続先の更新保護**：接続先URLを変更する場合は新しいAPIキーの入力を必須とし、同じ正規化済みURLでのラベル変更やキー未指定リクエストはプロバイダーへ旧キーを送信しない。接続名のみの更新はキー・接続先・モデルを上書きせず、APIキー更新は更新対象列だけを書き込む。APIキーは8〜512文字のASCII表示可能文字（ヘッダー注入となる制御文字等を拒否）に限定する。プロバイダー登録はテナント単位のアドバイザリロックで最大20件を強制し、更新・再確認・削除は `RETURNING` で実際に更新された行を確認してから監査する。
- **アシスタント設定の並行更新**：プロバイダー経路の保存はトランザクション内で対象プロバイダー行を `FOR SHARE` ロックし、モデル・Effort・接続先URL・APIキー復号を再検証してから設定を書き込む。LiteLLM経路の同一設定保存もロック済み行で仮想キー・モデルの一致を再確認する。旧LiteLLM用キーの失効はトークン・生キーを独立に復号し、復号できた方を渡してベストエフォートで削除する。
- **直接送信の注意**：プロバイダー経路のリクエストはRockサーバーから選択したプロバイダーへ直接送信される。LiteLLMの予算・利用量・レート制限・利用ログの集計対象外になるため、プロバイダー側の予算・レート制限・組織のデータ取扱いポリシーを別途確認する。

### データベース移行（017）

- 新規 `rock.ai_provider_connection`：`id`, `tenant_id`, `provider`（`openai`/`opencode`/`opencode_go`/`custom`）, `label`, `base_url`, `api_key_cipher`, `api_key_last4`, `models`（jsonb）, `models_fetched_at`, `created_by`, `created_at`, `updated_by`, `updated_at`。`(tenant_id,label)` 一意、RLS有効。
- 新規 `rock.ai_assistant_config`：`tenant_id` PK、`route`（`provider`/`litellm`）、`provider_id`（`ai_provider_connection` へ `ON DELETE RESTRICT`）、`model`、`effort`、`updated_by`、`updated_at`。RLS有効。
- 既存の `rock.ai_gateway_settings` のアシスタント用カラム（LiteLLM専用仮想キー）は変更せず維持する。

### Rock管理API（管理者専用）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/ai-gateway` | 既存のLiteLLM概要に加えて `providers: [{id, provider, label, baseUrl, keyLast4, models: [{id,name,tools,efforts}], modelsFetchedAt, createdAt, updatedAt, updatedBy, keyError, inUse}]` と拡張された `assistant: {configured, available, route, model, effort, providerId, provider, providerLabel, keyLast4, keyAlias, createdAt, updatedAt, updatedBy, error}` を返す。LiteLLM未設定でもプロバイダー接続とアシスタント設定は表示される。秘密情報は含まない。 |
| `POST /api/ai-gateway/providers` | `{provider, label?, baseUrl?, apiKey}`。既定URLは種別ごとに自動設定。接続テスト（モデル一覧取得）成功後に暗号化保存し、201で `{provider}` を返す。 |
| `PUT /api/ai-gateway/providers/:id` | `{label?, baseUrl?, apiKey?}`。接続名変更、接続先URL・APIキー更新。URLまたはキー変更時はモデル一覧を再取得し、失敗時は以前の値を維持する。 |
| `POST /api/ai-gateway/providers/:id/refresh` | 保存済みキーでモデル一覧を再取得し、キャッシュを更新する。 |
| `DELETE /api/ai-gateway/providers/:id` | 接続と暗号化キーを削除する。AIアシスタントで使用中の場合は409。 |
| `PUT /api/ai-gateway/assistant` | **プロバイダー経路**：`{route:'provider', providerId, model, effort?}`。LiteLLM不要。モデル・Effortを検証して `ai_assistant_config` を保存し、旧LiteLLM仮想キーがあれば失効を試みる。**LiteLLM経路**：`{route?:'litellm', model, rotate?, effort?}`。従来のモデル検証・専用キー発行に加え、Effortを保存・早期設定変更に反映する。 |
| `DELETE /api/ai-gateway/assistant` | 現在の経路に応じて無効化する。プロバイダー経路は設定のみクリア（接続・キーは残る）。LiteLLM経路は仮想キーを失効して設定をクリアする。 |

応答例（プロバイダー経路の保存後）：`{assistant: {configured:true, available:true, route:'provider', model:'gpt-5-mini', effort:'high', providerId:'...', provider:'openai', providerLabel:'ChatGPT（OpenAI API）', keyLast4:'xxxx', ...}, oldKeyRevoked:null}`。

### 通常ユーザー向けAPIの変更

- `GET /api/ai-assistant/status`：利用可能時は `{available, model, effort, route, providerLabel, reason:null, message:null}`、利用不可時は `{available:false, model:null, effort:null, route:null, providerLabel:null, reason, message}`。キーやプロバイダーの内部エラー詳細は返さない。
- `POST /api/ai-assistant/chat`：入力に任意の `sessionId`（英数字・`_`・`-` の8〜100文字）と `historyVersion`（現行値 `2`）を持つ。ブラウザは会話開始・クリアごとにUUIDを生成して `sessionId` と `historyVersion: 2` を送信し、OpenCode／OpenCode Goの `x-opencode-session` の安定性に使用する。`historyVersion` が省略または `2` 以外の場合は、形式検査（不正時は `422`）のうえで最新の質問1件だけをモデルへ送り、`x-opencode-session` も毎回新規生成する（そのため `historyVersion` を送らない古い画面やAPI利用者では会話が継続しない）。応答には `effort` を追加。`reasoning_effort` は非auto時のみ送信する。
- 既存の入力制限・ツール上限・エラー変換・監査・読み取り専用ツールは第28章のとおり維持する。

### 管理画面UI

- `AiProvidersSection.tsx`（AIプロバイダー接続）：プロバイダー種別・接続名（任意）・接続先URL・APIキーの登録フォーム、接続カード一覧（種別、接続先、キー末尾、最終確認、モデル一覧、使用中バッジ、接続確認・モデル更新、APIキー更新、削除）。接続テスト失敗やキー更新失敗はカード内・フォーム内にエラー表示し、入力したAPIキーをエラーメッセージへ含めない。
- `AiAssistantSettings.tsx`（AIアシスタント設定）：接続方法切替（プロバイダー接続／LiteLLMゲートウェイ）、プロバイダー・モデル・Effortの選択、有効化・設定保存・無効化、LiteLLM経路のキー再発行、状態バッジ、使用中メタデータ表示。モデルのEffort候補が空の場合は「おまかせ」のみ選択可能と注記する。
- `AiGatewayPanel.tsx`：プロバイダー接続とAIアシスタント設定を画面先頭に常時表示し、LiteLLM接続・モデル接続・仮想キー・利用量と予算はその下に維持する。
- `AiAssistant.tsx`：会話ごとの `sessionId` を送信し、モデルバッジにEffortを併記する。プロバイダー／LiteLLMのどちらでもデータ取扱いの説明を実態に合わせて表示する。
- 390px幅でも管理画面・アシスタント画面ともに横スクロールなしをE2Eで確認。

### ローカル開発用モック

`pnpm ai:local`（`apps/server/src/litellm-local.ts`）は既存のLiteLLM互換APIに加えて以下を提供する。開発・デモ専用の固定値であり、実プロバイダーのキーではない。

| 種別 | ベースURL（`http://127.0.0.1:4010` から） | サンプルAPIキー |
|---|---|---|
| ChatGPT（OpenAIモック） | `/mock/openai/v1` | `sk-local-openai-demo-key` |
| OpenCode（従量課金モック） | `/mock/opencode` | `oc_sk_local_opencode_demo_key` |
| OpenCode Goモック | `/mock/opencode-go` | `oc_sk_local_go_demo_key` |

- OpenAIモックのモデル：`gpt-4.1-mini`（Effort未対応）、`gpt-5`、`gpt-5-mini`（Effort対応・選択可）、`text-embedding-3-small`（一覧から除外）。
- OpenCode系モックのモデル：`claude-sonnet-5-5`（Efforts: low/medium/high/xhigh/max）、`deepseek-v4.1-flash`、`gpt-6.1-sol`（low/medium/high）、`glm-5.3`（Effort未対応）、`no-tools-model`（ツール未対応のため除外）、`text-embedding-3-small`（除外）。
- OpenCode Goモックはチャット時に `x-opencode-session`（`ses_` で始まること）を必須とし、全モックは選択モデルが対応しない `reasoning_effort` を422で拒否する。回答文にはモック種別・モデル・Effortを含める（例: `ローカルChatGPTモック（model: gpt-5-mini / effort: high）からの回答です。`）。

### 検証

- `pnpm typecheck`・`pnpm build` 成功。
- `pnpm test`：DB 6件＋Web 15件（既存10件＋会話履歴5件）＋サーバー212件（新規 `ai-provider-assistant.test.ts` 11件を含む）＝**233テスト全件合格**。
  - 新規プロバイダーテスト11件：暗号化保存・キー非漏洩・監査非含有・モデル一覧フィルタ・接続名重複・APIキー/ラベル更新・キー更新失敗時の旧キー維持・接続確認・削除、LiteLLM未設定でのプロバイダー経路アシスタント登録・モデル/Effort検証・RLSに基づく回答・使用中削除拒否、OpenCode GoのUser-Agent・安定した `x-opencode-session`・`reasoning_effort` 送信・auto時の省略・Effort未対応モデルの拒否、暗号化キー変更時の復号不可・利用不可・鍵更新、302リダイレクト・タイムアウト・上流500の安全な変換・本番プライベートホスト拒否、LiteLLM経路とプロバイダー経路の切替時の旧仮想キー失効・Effort保持、接続先URL変更時の再キー必須・旧キー非送信・URLスマグリング拒否・ラベル部分更新でのキー保持・DNS安全検証とプライベート解決拒否（IPv6のNAT64・6to4・Teredo・ORCHID・ドキュメント用等の除外を含む）、OpenAI推論モデルのResponses API利用（全出力項目の順序保持・commentary/final_answerのphase引き継ぎ・reasoning項目の引き継ぎ・tool output送信・ツール定義のstrict:false・store:false・auto時のreasoning省略）、非推論モデルのChat Completions維持、旧completion専用OpenAIモデルの除外、モデル世代別Effort対応表・旧キャッシュ補正・将来の不明モデルの安全側フォールバック、ツール/Effort競合やコンテキスト超過の安全なメッセージ変換、Effort別タイムアウトと全体制限時間の上書き・範囲外設定のフォールバック、全体制限時間による低速プロバイダーの504中断、プロバイダー無効化の並行設定変更409と新設定保持（固定待機ではなく `pg_stat_activity` で削除処理が行ロック待ちに入ったことを確認してから更新をコミット）、クライアント切断時の上流通信中断と監査499。Pro系モデル（gpt-5-pro→high、gpt-5.2-pro/gpt-5.4-pro→medium/high/xhigh）のEffort候補、chat-latestのEffort候補なし保持、deep-research/search-apiのモデル一覧除外、IPv6 ORCHID範囲・3fff::/20の拒否も検証。
  - 新規Webテスト5件：4,000文字超のassistant回答を含む履歴の切り詰め、20メッセージ・20,000文字上限の範囲内への古い往復の削除、短い会話の保持、長文プロンプトでの文字数予算の遵守、絵文字が切り詰め境界をまたぐ場合のサロゲートペア保護。
- 既存の `ai-assistant.test.ts` 6件、AIゲートウェイ・設定等の既存テストも回帰なし。LiteLLM経由の管理通信・チャットもDNS安全トランスポートへ統一後の回帰を確認。
- ブラウザE2E：既存9本＋新規 `rock-ai-providers-e2e.mjs` の計10本すべてPASS（コンソール・ページエラー0件）。新規プロバイダーE2EとAI・設定・回帰の既存8本はユーザー設定を保護するため隔離した新規シードDBで実行し、ダッシュボードE2Eは既存デモDBでPASSを確認した。
  - 新規E2E：誤ったAPIキーの拒否と非表示、ChatGPT接続の登録とモデル一覧取得、キー末尾のみ表示・平文非表示、OpenCode Goの既定接続先とモデルフィルタ、プロバイダー／モデル／Effort選択での有効化、ChatGPTの回答へのEffort反映、担当者RLS範囲での回答、使用中接続の削除不可、APIキー更新（無効→有効）と旧キー維持、モデル再取得、OpenCode Go + Claude Sonnet 5.5 + xhigh のチャット、4,500文字超の長文回答後の追加質問が成功すること、390pxモバイル幅の横スクロールなし、無効化・接続削除を確認。

### 既知の制約・残リスク

- **実OpenAI PlatformのResponses API経路は、構成済みのOpenAIプロバイダー（`gpt-6.1-terra`、Effort low）で実リクエスト・CRMツール実行・回答取得を確認済み**。実OpenCode API／実OpenCode Goの実機検証は未実施で、公開ドキュメントのエンドポイント・APIキー形式・モデル能力情報をもとにローカルモックとキャプチャサーバーで検証している。実プロバイダーのモデル一覧・ツール呼び出し・Effortの受け付けは契約・モデルにより変わり得るため、導入時にステージング環境で確認する。OpenAIの推論対応モデルをChat Completionsでツール利用する構成（他社OpenAI互換プロキシ等）では、プロバイダーがツールとEffortの併用を拒否する場合があるため、その旨を安全なエラーメッセージで案内する。
- OpenAIのEffort対応判定はモデルIDによる世代別ヒューリスティック（`gpt-5`系はminimal〜high、`gpt-5.2`以降はxhigh、`gpt-5.6`以降はmax、`gpt-6*`はlow〜max）。OpenAIが新しいモデルやEffort値を追加した場合は対応表の更新が必要で、表にない推論モデルは安全側のlow/medium/highのみ表示する。OpenAI互換API（custom）は能力情報がないため固定候補を表示し、OpenCode系はプロバイダーのモデル一覧の能力情報に依存する。
- **Opus 5.6レビュー指摘への対応**：OpenAIのEffort候補を世代別対応表へ変更し旧キャッシュを読み込み時に補正、会話履歴を送信前に20件・20,000文字以内へ制限して長い回答後も継続可能に変更、Responses APIのツール定義に`strict:false`を明示し全出力項目（commentaryメッセージ・phase・reasoning・function_callのid等）を順序どおり引き継ぐよう修正、LiteLLM管理通信もDNS安全トランスポートへ統一、Effort別タイムアウト（60〜300秒）と全体制限時間（既定360秒）・クライアント切断時のAbortSignal伝播、旧OpenAI completion専用モデルの除外と推論対応モデルの初期選択、IPv6特殊用途アドレス（ORCHID/ORCHIDv2範囲・3fff::/20を含む）の除外、検索対象範囲の説明、プロバイダー無効化時の並行更新検出、Pro系モデルのEffort例外、履歴切り詰め時の絵文字境界保護、リバースプロキシの読み取りタイムアウトに関する運用注意を実施し、これらの回帰テストを追加。最終確認後の追加対応として、`o3-deep-research` 等のdeep-research・`gpt-5-search-api` 等のsearch-apiをモデル一覧から除外（`chat-latest` はEffort候補なしの通常会話モデルとして保持し、実OpenAIで関数ツール呼び出し対応を確認）、409テストの固定180ms待機を `pg_stat_activity` による行ロック待ち確認へ変更した。
- プロバイダー経路の利用量・コストはLiteLLMの利用量と予算画面には集計されない。コスト管理は各プロバイダーの管理画面・予算機能で行い、Rock側の監査ログとツール上限・タイムアウトを併用する。
- プロバイダーのモデル一覧は接続追加・更新・再確認時に取得したキャッシュで、プロバイダー側の変更を自動検知しない。必要時に「接続を確認・モデル更新」を実行する。
- **DNS検証と接続ピン留め**：LiteLLMの管理通信（接続確認・モデル一覧・仮想キー操作・利用量取得）とチャット呼び出し、AIプロバイダーのモデル取得・チャット呼び出しのすべてが `ai-safe-http.ts` の専用トランスポートを使う。接続時のカスタムDNS lookupで解決された全アドレスが公開ユニキャスト（IPv4のloopback・プライベート・CGNAT・リンクローカル・予約・マルチキャスト、IPv6のloopback・ULA・リンクローカル・NAT64・6to4・Teredo・ORCHID・ドキュメント用等を除外）であることを検証し、検証済みアドレスへ接続を固定する。公開アドレスへの名前解決結果だけを許可し、リダイレクトは追跡しない。管理者が設定する接続先でも、internal等の社内ホストは `ROCK_AI_ALLOWED_HOSTS` に明示する必要がある。
- 応答は完成まで一括送信され、全体の制限時間は既定で最長360秒です。リバースプロキシの読み取り（無通信）タイムアウトは `ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS` より長くしてください。
- プロバイダーAPIキーの自動ローテーション、プロバイダー側の使用量上限、ユーザー単位のレート制限は未実装。プロバイダーの仕様変更・障害時は管理画面のエラー表示と監査ログで確認する。

## 30. 外部LLM等へのデータ送出ポリシー（ADR-0006、2026-12-24）

PO判断B（方針改訂）を採用し、非公開の設計記録（ADR-0006）を正本として制定しました。Claude Opus 5.6のレビュー（v1・v2 REQUEST_CHANGES → v3 APPROVE、非ブロッキングP2 5件を反映）を経ています。本章は実装者向けの要約です。

### 30.1 方針の要点

- **適用範囲**：AIゲートウェイ（LiteLLM・プロバイダー直結）、外部埋め込み等、**MCP／APIトークン経由の外部クライアント**、**AIサービス宛てWebhook**。MCPは接続先のモデル・保存場所をRockから検証できないため既定で外部扱い。
- **デフォルト拒否**：承認済みルート＋Purpose＋データ区分・項目allow-listの3条件。ローカル→外部の自動フォールバックはしない。どれかが欠ける場合はサーバー側で拒否し監査に残す。
- **データ区分**：`prohibited`／`local-only`／`confidential`／`internal`／`public`。未分類は `local-only`、複数該当は厳しい方を優先。Contact／Lead全項目、従業員名、上長メモ本体と履歴、`contact`／`custom`／`management_note`履歴、CRMの自由記述（段階1）は外部禁止。集計値は元データの区分を継承し、`internal`へ下げる場合のみ最小件数条件を適用する。
- **承認済みルート**：契約主体・組織／プロジェクト・キー識別子・上流プロバイダー・URL・モデル・リージョン・保持／ZDR条件・ログ／フォールバック設定の単位。経路は `local / external / unknown`（`unknown`は外部扱い）。LiteLLMは自動フォールバック・本文ログ・外部コールバック無効を条件とする。
- **段階導入**：段階0は合成データ専用環境のみの評価例外（有効期限付き）。段階1は実データで **P-AI-01（読み取り専用質問応答）・構造化allow-list・1つの承認済み直接ルート**（第一候補はOpenAI API公式）・商談名／質問文／履歴のDLP・送信前監査・回数／トークン上限・Rock内緊急停止・会話履歴バインディング。段階2で自由記述・要約・下書き（P-AI-02〜04）を別途評価・承認。段階3はRAG方針のGo条件と別ADR。
- **実データ投入前の必須停止手段（外部LLMを使わない場合も必要）**：Rock内の環境単位外部送信スイッチ（実データ環境は既定OFF、未宣言環境は実データ扱い、起動時・投入時に検証）と、実データ環境でのMCPトークン発行・`/api/mcp`無効化。経路判定実装前は全経路 `unknown`、スイッチOFFではLiteLLM経由を含む全モデル呼び出しを拒否する。登録済みWebhookの宛先棚卸しも行う。
- **監査・停止**：送信およびMCP返却の前に監査を同期的に記録し、失敗したら送らない（fail-closed）。監査にプロンプト・応答・CRM値・秘密を入れない。緊急停止はRock内で完結し、LiteLLMやプロバイダーの障害に依存しない。

### 30.2 現行実装とのギャップ（実データ外部送出前）

- **実装済み（環境ゲート：Issue #1/#2、2026-12-24）**：AIゲートウェイ、AES-256-GCMでの鍵暗号化、DNS安全トランスポート、読み取り専用AIツール5種、テナントAI設定の有効化／無効化、一部監査、読み取り専用MCP・stdioブリッジに加え、次を実装した。
  - `ROCK_DATA_MODE` と合成データ専用宣言（承認者・用途・タイムゾーン付き有効期限）の解決。未設定・不正値・期限切れは実データ環境として扱い、起動検証（`validateRuntimeConfig`）で不整合を拒否する。
  - 環境単位の外部送信スイッチ（`ROCK_EXTERNAL_AI_ENABLED`、既定OFF）。実データ環境での `true` は起動エラーかつ実行時も拒否する。既存の経路はすべて `unknown`（外部扱い）として扱い、スイッチOFFではLiteLLM経由を含むすべてのAIモデル呼び出しを拒否する。
  - RockのDB（`rock.ai_environment_control`、migration 018）に永続化する環境単位の緊急停止。`POST /api/ai-gateway/emergency-stop` / `emergency-resume`（管理者専用）で操作し、監査ログ `ai_policy.emergency_stop` / `ai_policy.emergency_resume` を同一トランザクションで記録する。LiteLLMやプロバイダーのキー削除APIの状態に依存せず、実行中のAIエージェントループも次のモデル呼び出し前に停止する。
  - MCPの環境ゲート（`ROCK_MCP_ENABLED`、既定OFF）。有効な合成データ専用宣言とスイッチの両方があり、緊急停止中でない場合だけトークン発行と `/api/mcp` を許可する。実データ環境・宣言なし・期限切れ・スイッチOFF・緊急停止中はトークン発行と `/api/mcp` を拒否し、拒否監査（`api_token.create` / `mcp.request` の denied）を残す。
  - 管理者向けポリシー状態API `GET /api/ai-gateway/policy`。テストは `data-policy.test.ts`、`ai-policy.test.ts`、`mcp-policy.test.ts` で確認する。
- **未実装（実データ外部利用の受入条件）**：承認ルート台帳（契約主体・組織／プロジェクト・キー識別子・上流・URL・モデル・リージョン・保持／ZDR）、経路の `local / external / unknown` 判定（現行は全経路 `unknown`）、Purpose別allow-list、local-only除外（上長メモ本体・履歴、`contact`／`custom`／`management_note`履歴、Contact／Lead、利用者氏名の除去）、商談名・質問文・履歴のDLP、送信前監査のfail-closed（AI送信前・MCP返却前）、ユーザー別・テナント別の回数／トークン上限、プロバイダー直結の費用記録、会話履歴バインディング、AI宛てWebhookの承認制、プロンプトインジェクション回帰試験。実データ環境では環境設定でも外部AI・MCPを有効化できない。
- **操作**：`GET /api/ai-gateway/policy` で環境の判定・スイッチ・停止状態を確認する。実データ投入前の必須手順として、実データ環境では外部送信スイッチをOFF（未設定）のままにし、MCPを無効（`ROCK_MCP_ENABLED` 未設定または false）にする。合成データ評価ではプロセスの環境変数として `ROCK_DATA_MODE=synthetic-only`、`ROCK_SYNTHETIC_ONLY_APPROVER`、`ROCK_SYNTHETIC_ONLY_PURPOSE`、`ROCK_SYNTHETIC_ONLY_EXPIRES_AT` を設定し、AI評価時のみ `ROCK_EXTERNAL_AI_ENABLED=true`、MCP評価時のみ `ROCK_MCP_ENABLED=true` とする。
- **現状の注意**：既存のAIアシスタントは管理者が設定したプロバイダーへ質問文と閲覧可能なCRMデータを送信し得る。**実データでの外部LLM利用は未承認であり、環境ゲート実装後も合成データの評価・デモに限定する。**

### 30.3 先行実装（Issue #1/#2として2026-12-24実装）

環境単位の外部送信スイッチと実データ環境でのMCP無効化は、AI機能の進捗から切り離した先行Issueとして切り出し、実装した。

- [#1 環境単位の外部送信スイッチ（既定OFF）と合成データ宣言](https://github.com/TommyKammy/Rock/issues/1)
- [#2 MCPのトークン発行と `/api/mcp` の無効化](https://github.com/TommyKammy/Rock/issues/2)

未宣言の開発環境では外部AI・MCPが止まるため、評価時は合成データ専用宣言（用途・承認者・有効期限付き）と明示的なスイッチ設定を行う。

### 30.4 関連文書

- ADR-0006（非公開の設計記録）
- リポジトリ：[README.md](../README.md)、[SECURITY.md](../SECURITY.md)、[docs/operations.md](operations.md)、[docs/access-control.md](access-control.md)
- 非公開の設計・提案記録（プロファイル、アーキテクチャ計画、Salesforce AI機能分析提案）

## 31. 第1スプリント先行実装（P0-2ルール版試作・F2本文取得・F1評価基盤、2026-12-24）

MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針のまま、POの先行着手判断（Salesforce AI機能分析提案ノート 4.1に記録）に基づく試作・評価基盤（仮説は未検証）。実データ・外部AI・MCP・実運用のゲートは緩和していない。詳細は [docs/first-sprint-prototypes.md](first-sprint-prototypes.md) と [docs/f1-evaluation.md](f1-evaluation.md)。

- **P0-2 ルール版試作**：`GET /api/priority-review` と週次レビュー内のTop5・理由表示。停滞50・次の一手期限切れ25・完了予定日超過15・次の一手未設定10の固定点、既存 `/review` 順位との比較。LLM・外部送信・書込みなし。`ROCK_P0_2_PRIORITY_RULES_ENABLED=true` のときだけ有効（既定OFF）。
- **F2 認可付き本文取得**：`GET /api/retrieval/deals/:id/context`。テナントRLS・行可視性・AccessKit action/項目権限・Purpose allow-listの下で、非アーカイブ議事録（`doc` と簡易 `plain_text`）と活動メモ（`note`/`call`/`meeting`/`email`）だけを返す。上長メモ・`contact`/`custom` 履歴・アーカイブ済み・可視範囲外は除外。LLM未接続・読取り専用。`ROCK_F2_RETRIEVAL_ENABLED=true` のときだけ有効（既定OFF）。
- **F1 評価基盤**：`apps/server/src/evaluation/f1.ts` と `pnpm eval:f1`。合成商談24件・期待事実48件・攻撃文カナリア4件・日本語検索クエリ48件の評価セット、引用ID実在率100%・ラベル付き裏付け率95%以上・権限外0件・攻撃文0件などの評価器、参照ベースライン（評価器の校正専用でモデル結果ではない）、P1-1向け検索評価アダプター。
- **AI-03回帰**：外部AI・MCPが既定OFFの環境でも、通常の商談閲覧・更新・週次レビューが継続することを統合テストで確認。
- **ADR-0007（accepted v3.10）**：保存済み提案と人間の確定の境界、初期許可フィールド（次の一手・その期限、計測後のタスク作成案）、版CAS・再認可・二重適用防止・原子的適用・監査・保持・計測・停止条件を非公開の設計記録に記録し、POがD1〜D45を決定済み。2026-12-25のWP1〜WP7で適用API・適用UI・調査/突合/パージCLIまで実装済み（既定OFF。詳細は [docs/proposal-stage1.md](proposal-stage1.md)）。

## 32. 管理者向け外部AI送信のWebUIトグル（2026-12-27）

- **管理画面**：設定・管理 > AI・モデル > AIゲートウェイの「外部送信ポリシー（環境ゲート）」に「外部AI送信を有効にする／無効にする」ボタンを追加した。設定元（WebUIまたは環境変数または取得不能）と現在の外部AI状態を表示し、実行時は**環境全体（全テナント共通）への影響**を明示した確認ダイアログを出す。ポリシーDB障害応答（HTTP 200・`policyStoreAvailable=false` / `policy_store_unavailable`）時は「状態取得エラー（停止中）」「取得不能（安全のため停止）」と表示し、再取得時のHTTP/通信エラー時は「状態未確認（再取得失敗）」として旧宣言情報・旧成功通知・操作ボタンをすべて非表示にして復旧後の再取得のみ可能にする。
- **永続化と後方互換**：migration 022で `rock.ai_environment_control.external_ai_enabled boolean`（NULL可）を追加。NULLのときは従来どおり `ROCK_EXTERNAL_AI_ENABLED` が既定値として使われ、管理者がWebUIでtrue/falseを選ぶとその上書き値が優先される（環境変数を変更してもWebUI設定が優先）。既存の環境変数運用・テストは互換のまま、現在のG2-localのように環境変数がfalseでも管理者はWebUIから有効化できる。初期行未存在時の初回並行更新でも変更前監査値（`previousOverride`）が正確になるよう、同一トランザクション内で `INSERT ... ON CONFLICT DO NOTHING` 後に `FOR UPDATE` でロックする。さらにロック取得後に合成データ専用宣言の有効性を最新時刻で再評価し、ロック待ち中に期限切れになった場合も409 `EXTERNAL_AI_NOT_ALLOWED`＋拒否監査とする。
- **API・エラーコード・監査**：`PUT /api/ai-gateway/external-ai` `{enabled: boolean}`（管理者のみ、他は403 `NOT_ADMIN`＋拒否監査）。入力は真偽値のみで余分なキーは422 `INVALID_VALUE`。成功時は `ai_policy.external_ai_enabled` / `ai_policy.external_ai_disabled` を監査（対象: `ai_environment_control`、スコープ: environment、変更前の上書き値・設定元・環境区分を記録し、秘密情報は入れない）。実データ・未宣言・期限切れ環境での有効化試行は409 `EXTERNAL_AI_NOT_ALLOWED`、緊急停止中の有効化試行は409 `EMERGENCY_STOPPED` で拒否し、拒否監査 `ai_policy.external_ai_update` を記録する。レスポンスの `code` は上記4種に限定して公開する。
- **安全境界と権限前提**：有効化できるのは有効な合成データ専用宣言があり緊急停止中でない環境だけ。実データ・未宣言・期限切れ環境ではDB上trueが残っていてもゲートは `real_data_policy_not_ready` で拒否し続け、緊急停止は常にWebUI設定より優先される。無効化は実データ環境・緊急停止中でも可能。MCPの `ROCK_MCP_ENABLED` は従来の環境変数ゲートのまま。現行SSOは単一テナント構成のため `ctx.isAdmin` を環境管理者と同一視しているが、将来複数テナントで共有する場合は環境管理権限とテナント管理権限の分離が必要。
- **検証**：`data-policy.test.ts` の単体テスト（WebUI上書き優先順位・DB障害時の `policyStoreAvailable=false` / `externalAiSource='unavailable'`）、`ai-external-toggle.test.ts` の統合テスト4件（空テーブル上で未コミットINSERTに対する `pg_blocking_pids` 待機2件を確認した初回並行更新の監査チェーン、管理者限定・エラーコード403/422/409・拒否監査・入力検証・有効化/無効化の永続化と即時反映・環境変数との優先順位・緊急停止中のON拒否とOFF許可・緊急停止との並行実行・実データ/未宣言/期限切れ環境での有効化拒否・実データ環境での無効化、`pg_blocking_pids` 待機確認付きのロック待ち中宣言失効拒否、SSO/未認証/APIトークン単独/Origin/CSRF）、`apps/web/test/aiPolicyPanelDom.test.ts` のjsdom実DOMテスト5件（全テナント確認ダイアログ・緊急停止中のボタン無効化・DB障害時の表示/操作抑止と復旧・実データ環境・再取得HTTP500時の旧宣言/通知/ボタン非表示と復旧）、既存AIポリシーテスト回帰、typecheck・build。実装コミット`ad0560d`（当時313件合格、CI成功 run 52030189027）。その後のCodex GPT-6.3 Astra Mediumレビュー・再レビュー1〜3回目の指摘修正（H1/H2/M1〜M6/L1〜L3/M3-R/M4-R/L3-R/N1/N2/N3/N4）反映後のローカル検証は**全322件合格（server 273・web 37（実DOM15件）・DB 12）**（未コミット・未push）。実ブラウザ（G2-local・管理者ログイン）での有効化→有効表示→無効化→無効表示確認は `ad0560d` 時点で実施済み。
