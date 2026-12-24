# ADR-0007 段階1: 保存済み提案（プレビュー専用・合成データ限定）

ADR-0007 v3（accepted、2026-12-24）の**段階1**を実装したものです。保存済み提案のDB・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・パージだけを提供し、**業務データへ適用するAPIとUIはありません**（段階2a以降）。LLM・外部AI・外部ネットワークは使用しません。

## 1. 位置づけとゲート

- 実装日：2026-12-24。ADR-0007 v3の「段階1」の範囲。P0-3の段階2a・2bは未着手です。
- 対象は合成データのみ。実データ投入、実データの外部LLM送信、MCP、有効化のゲートは緩和していません。
- **MVP 30分見極めは、実現が難しいため実施しない方針です（2026-12-24 PO追加決定）。**仮説が検証済み・支持されたという意味ではなく、段階2a（合成データの限定パイロット）・2bの開始条件から当該見極めを外しました。段階2aは、旧アシスタントの全停止、タスク案生成ルールのPO確認、誤適用調査・訂正手順等と別途のPO着手判断が揃った後に開始します。
- 旧ルールベース議事録アシスタントは段階1では維持します（PO決定#8）。ただし候補の**初期選択を「なし」**にする独立小修正を入れました。旧経路の全停止は段階2a開始前で、まだ行っていません。
- タスク案の生成ルール（`task_line_v1`）は段階1の試作ルールです。**段階2a開始前にPOが有用性を確認**し、有用な重複回避ルールとして認められなければ `task.create` を初期許可から外します（PO決定#1）。
- パージ処理は冪等な管理API `POST /api/proposals/purge` として実装しています。日次実行の自動スケジューラと本番運用への組み込みは未実施で、段階2a前に運用ジョブから呼び出す必要があります。

## 2. 有効化（既定OFF）

1. 環境変数 `ROCK_P0_3_PROPOSALS_ENABLED=true`（前後空白・大文字小文字を含め厳密に `true` のときだけ）。未設定・その他の値では提案APIは404、UIは何も表示しません。`GET /api/proposals/availability` だけは200で `{ available: false, … }` を返します。
2. 管理者が `PUT /api/proposal-control` でテナント制御を有効化します（初期状態は無効）。**生成・修正には環境変数とテナント制御の両方が必要**です。既定はテナント制御なし＝停止中です。
3. 停止中（テナント制御OFF）でも、既存提案の閲覧・却下、期限切れ処理、管理者によるパージは継続します。生成・修正は `409 PROPOSALS_TENANT_DISABLED` になります。

### 管理者向けAPI

| メソッド・パス | 内容 |
|---|---|
| `GET /api/proposal-control` | テナント制御の状態（管理者のみ。非管理者は403 `NOT_ADMIN` と拒否監査） |
| `PUT /api/proposal-control` | body `{ enabled: boolean, reasonCode?: string }`。`reasonCode` は英大文字始まりの英大文字・数字・アンダースコア64文字以内。監査 `ai_proposal.control_enabled` / `control_disabled` を同一Txで記録 |
| `POST /api/proposals/purge` | body `{ confirm: true }`。管理者のみ。期限切れ遷移と保持期限到来分のパージを実行し `{ expired, purged }` を返す。監査 `ai_proposal.expired` / `ai_proposal.purged`。冪等 |

環境変数 `ROCK_P0_3_PROPOSALS_ENABLED` がOFFのときは管理者APIも404です。

## 3. 提供API（通常のログイン必須）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/proposals/availability` | `{ available, tenantEnabled, stage: 'preview-only', maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 }` |
| `GET /api/deals/:id/proposals` | 自分が作成した提案一覧（最大50件。作成日時降順）。対象商談が見えない・アーカイブ済みは404。他作成者の提案は返さない |
| `POST /api/deals/:id/proposals` | body `{ text: string }`（trim後1〜5000文字）。ルールで抽出し、最大2件（`deal.update`・`task.create` 各1件）を保存。201で `{ result: { created, replaced, unchanged }, openProposals }` |
| `GET /api/proposals/:id` | 自分の提案のみ。対象商談が現在見えない・アーカイブ済みなら404 |
| `POST /api/proposals/:id/reject` | body `{}`。自分の `open` 提案を `rejected`（`decisionReasonCode: HUMAN_REJECTED`）へ。期限切れは同一Txで `expired` にしてから410 `PROPOSAL_EXPIRED` を返す（監査は残る） |
| `POST /api/proposals/:id/revision` | body `{ proposedValues }`。元提案と同一の項目集合だけを受け付け、allow-list・型・日付を再検証。修正版を子提案として保存し、元提案を `superseded` にする |

**適用API・適用操作は存在しません。** `POST /api/proposals/:id/apply` などは404です。APIエラーは `{ error, code? }` で、UIは `code` を保持します。

### ProposalDto

`{ id, dealId, effectKind, originKind: 'rule', status, decisionReasonCode, baseVersion, fieldNames, baseValues, proposedValues, reasons, derivedFromId, humanEditedFields, expiresAt, createdAt, updatedAt, payloadPurgedAt, isExpired }`

- `status`：`open` / `applied` / `rejected` / `expired` / `conflict` / `superseded`。段階1でAPIから作れるのは `open`、`rejected`、`expired`、`superseded` のみ（`applied`・`conflict` は将来の段階用にスキーマのみ）。
- `proposedValues` の項目は `next_step`・`next_step_due_date`・`title`・`kind`・`priority`・`due_date` のallow-listのみ。金額・ステージ・`close_date`・`lost_reason`・`notes`・`management_note`・カスタム項目等は含まれません。
- パージ後は `baseValues`・`proposedValues` が `null`、`payloadPurgedAt` が設定されます。UIは理由・値を表示せず「パージ済み」と表示します。
- `isExpired` は `open` かつ期限超過ならtrue。管理パージまたは却下・修正時にDB状態が `expired` になります。

## 4. ルール生成（決定的、LLM・外部送信なし）

入力：対象商談の現在の許可フィールド（次回の一手・期限・version）＋利用者が画面で貼り付けたテキスト。外部AI・埋め込み・ネットワーク呼び出しはありません。

| ルールID | 対象 | 抽出 |
|---|---|---|
| `next_step_line_v1` | `deal.update.next_step` | NFKC正規化後の行頭 `次回:`／`次の一手:`／`next:`／`next step:`／`アクション:`／`宿題:`／`todo:`（全角コロン・ハイフン可）の最初の行。trim後1〜500文字。現在値と同じなら提案しない |
| `next_step_due_date_v1` | `deal.update.next_step_due_date` | 次回・次の一手・期限等の文脈にある日付（年付き、`M月D日`、今日・本日・明日・あした・明後日）の最初の候補。**今日以降のみ**。過去日は提案しない。現在値と同じなら提案しない。`null`で期限を消す提案はしない |
| `task_line_v1` | `task.create`（`title`・`kind`・`priority`・任意の`due_date`） | 行頭 `タスク:`／`task:` の最初の行（`次回:`等の次の一手マーカーとは別）。タイトルはtrim後1〜150文字。種別は行内に「電話／コール／call」→`call`、「訪問／会議／打合せ／meeting」→`meeting`、「メール／email」→`email`、それ以外→`todo`。優先度は「至急／重要／優先度高／高優先」→`high`、それ以外→`normal`。日付は同じ行にあり今日以降なら`due_date`へ。過去日は`due_date`を付けない（タスク提案自体は作る） |

- 次の一手の期限候補を集める際、`タスク:`行の日付は使いません（タスク期限と混線させない）。
- テキストに金額・ステージ・完了予定日・失注理由等が書かれていても、生成器はそれらを一切提案しません。
- 理由は固定の定型文だけ（`PROPOSAL_RULE_REASONS`）。貼付文の引用は含めません。
- 生成後は余分なキーやno-opを保存前に再検証します（`validateProposalValues`）。
- 生成できる提案は1回の操作で最大2件（`deal.update`・`task.create` 各1件）。同じ作成者・対象商談・`effect_kind`の`open`はDBの部分一意索引で1件に制限されます。
- 生成操作は1利用者1日50回まで（JST日付区切り、`ai_proposal.generated`監査イベントで数える）。人間修正は回数に含めません。上限到達時は429 `GENERATION_LIMIT_REACHED`。

### 保存する情報（値・本文の扱い）

- **保存しない**：貼付テキストの全文・理由引用、議事録本文、活動メモ本文、Contact／Leadレコード、構造化連絡先、管理メモ、変更履歴、カスタム項目、添付、プロンプト。
- **保存する**：`base_values`（対象項目の現在値）、`proposed_values`（提案値）、`evidence`（`inputSha256`・`inputChars`・`sourceDealVersion`のみ）、`field_names`、`generator`（`ruleSet`, `ruleVersion`, `inputKinds`, `ruleIds`）、`origin_kind='rule'`、状態、期限、作成者・日時。ハッシュは `evidence` にだけ置き、`generator` には置きません。
- **注意**：提案値（`next_step`やタスクの`title`等）には、貼付テキストの一部がそのまま含まれる場合があります。画面にその旨と「実際の顧客情報は貼り付けないでください」を表示します。
- 自由記述内の氏名等は完全排除を保証できません。段階1では貼付全文を保存しないこと、保持期間・閲覧権限・削除で残余リスクを管理します。

## 5. ライフサイクルと再生成・修正版

- **同一内容の再生成**：正規化した提案値・基準値・基準版・根拠・生成器が既存 `open` と同一なら、既存 `open` をそのまま返します（新規保存・監査追加・有効期限延長なし）。
- **内容が異なる再生成**：同一Txで既存 `open` を `rejected`（`decision_reason_code='REGENERATED'`、保持期限は終端から30日）にし、新しい `open` を作成します。`superseded` は使いません。
- **人間修正版**：元の `open` 提案と同じ項目集合だけを編集できます。`derived_from_id` 付きの子提案を `open` で作成し、元提案を `superseded` にします。基準版・基準値・有効期限は元提案から継承し、**期限は延長しません**。`human_edited_fields` に変更項目を記録し、根拠には元提案IDと元根拠のダイジェストを付けて「元提案の根拠（人間が値を修正）」として扱います。
- **却下**：`rejected(HUMAN_REJECTED)`。取り下げ専用状態は設けません。
- **期限切れ**：`expires_at`（生成から7日）を過ぎた `open` は、操作時に `expired` へ遷移（同一Txで監査・保持期限設定）するか、管理パージで遷移します。期限判定はDBの `clock_timestamp()` で判定します。
- **保持**：未適用の終端（却下・期限切れ・競合）は終端確定/期限から30日後に、`base_values`・`proposed_values`・`evidence` をNULL化。適用済みは適用から90日後（段階1では `applied` はAPIから作られません）。`superseded` は系譜の末端の期限に従い同時にパージします。`retention_until` は終端遷移時に必須で、監査・適用記録には値を残しません。
- **DB強制**：`rock.ai_change_proposal` は削除・切り詰め禁止、不変列の変更禁止、許可された状態遷移（`open` から終端/`superseded`）のみ、ペイロードはパージ時のNULL化だけ許可。`rock.ai_proposal_apply` は追記専用（UPDATE/DELETE/TRUNCATE拒否）。RLSは3表とも明示的に有効化。`rock_app` は提案表のDELETE/TRUNCATE不可、適用表はSELECT/INSERTのみ、制御表はDELETE不可。

## 6. 監査（同一Tx、値・本文なし）

記録イベント：`ai_proposal.generated`（生成操作、日次上限カウント用）・`created`・`rejected`（`HUMAN_REJECTED`／`REGENERATED`）・`expired`・`revised`・`superseded`・`purged`・`control_enabled`／`control_disabled`。拒否は `ai_proposal.apply`／`control_view`／`control_update`／`purge` 等の固定コード（`NOT_ADMIN`等）。

detailの許可キーは `effectKind`・`fields`（項目名のみ）・`originKind`・`result`・`decisionReasonCode`・`derivedFromId`・`humanEditedFields`・`reasonCode` 等の固定値に限り、提案値・基準値・本文・引用・上書き前の値は入れません。成功・状態遷移の監査は状態更新と同一Txで、失敗時は全体ロールバックします。

## 7. UI（段階1）

- 商談詳細ドロワー内の専用カード「保存済み提案（プレビュー専用）」として、旧「議事録から更新案」の下に視覚的に分離して表示します。
- 環境変数OFFではUIは何も描画しません。環境変数ONでテナント制御OFFのときは、停止中メッセージを表示し、生成・修正を無効化します（閲覧・却下は可能）。
- 入力欄には保存しない範囲・提案値に貼付文が入り得る旨・実顧客情報を貼らない注意・合成データ専用・1回最大2件／1日50回を表示します。
- 表示：種別・状態・人間修正版/パージ済みバッジ、作成日時・有効期限、対象版・生成元、定型理由、項目ごとの現在値→提案値（修正版は修正後保存値と元提案の根拠である旨・修正項目・元提案ID）。パージ済みは理由・値を表示しません。
- 操作：提案を作成、再生成（入力中のテキストで同じ生成APIを呼ぶ）、却下、修正版エディタ（項目追加・削除不可、全キーを送信）。**適用ボタンはなく、適用APIも呼びません。** 二重操作は送信中無効化で防ぎます。
- 旧アシスタント：候補の初期選択を空（なし）に変更。旧機能自体は維持し、全停止は段階2a開始前に行います（まだ未実施）。

## 8. 実装ファイル

- `packages/db/migrations/019_ai_change_proposal.sql` — 3表、RLS、権限、部分一意索引、CHECK、不変性・追記専用トリガー
- `apps/server/src/proposal-rules.ts` — 決定的抽出、静的理由、値検証、正規化JSON・ハッシュ
- `apps/server/src/modules/proposals.ts` — 生成・一覧・詳細・却下・再生成・修正版・テナント制御・パージ・監査
- `apps/server/src/features.ts` — `ROCK_P0_3_PROPOSALS_ENABLED`（既定OFF）
- `apps/web/src/ui/ProposalPanel.tsx`、`apps/web/src/views/DealDrawer.tsx`、`apps/web/src/lib/api.ts` — プレビューUI・旧アシスタント初期選択修正・エラーcode保持
- テスト：`packages/db/test/proposals.test.ts`、`apps/server/test/proposals.test.ts`

## 9. 検証

- `pnpm typecheck`（server / web / db）
- `pnpm --filter @rock/db test`（DB 10件。019の権限・RLS・制約・トリガー5件を含む）
- `pnpm --filter @rock/server test`（既存＋提案API 6件）
- `pnpm --filter @rock/web test`、`pnpm build`

## 10. 未実装・次のゲート（段階1では行わない）

- 業務データへの適用API・UI（`updateDeal`／`createTask`との同一Tx統合、SSOの対話セッション限定、冪等キー、競合・監査・ロールバック）— 段階2a以降。
- 外部LLM・LLM提案・提案用評価データセット・LLM用テナント制御 — 段階2b ExitとPO・セキュリティ承認後（PO決定#6）。
- 日次パージの自動実行・監視アラート、復元後の自動再パージ手順の 完全自動化（管理APIは実装済み）。
- 旧アシスタントの全停止・移行手順、実IdP通し確認、バックアップ最長日数、実データ前の法務・セキュリティ確認、段階2bの範囲・期間・有効性目標の記録（MVP 30分見極めは2026-12-24 PO追加決定により実施しない）。
- 実データ投入・実データの外部LLM送信・MCPは引き続き禁止/制限中。
