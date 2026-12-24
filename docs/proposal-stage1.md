# ADR-0007 段階1: 保存済み提案（プレビュー専用・合成データ限定）

ADR-0007 v3.3（accepted、2026-12-25）に対応する**段階1**の実装と、2026-12-25に反映した段階2a準備（生成ルールv2・F1〜F6修正）およびG1のWP1（D6旧議事録アシスタント停止）をまとめます。段階1は保存済み提案のDB・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・パージを提供し、**業務データへ適用するAPIとUIはまだありません**。LLM・外部AI・外部ネットワークは使用しません。

## 1. 位置づけとゲート

- 実装日：2026-12-24（段階1本体）、2026-12-25（生成ルールv2、D5生成時ガード、F1〜F6修正、G1・WP1旧議事録アシスタント停止）。
- **2026-12-25 PO判断D1〜D30**（[PO判断記録](</Users/jp.infra/Library/Mobile Documents/com~apple~CloudDocs/ObsidianVault/Dev/Rock/adr/ADR-0007_PO判断事項.md>) 5章・6章）により、段階2aを次の二段ゲートに分けています。
  - **G1（実装着手）**：D1〜D7の記録済みで**G1開始条件は充足**。**適用専用フラグをOFFのまま**、WP1〜WP7を実装して `main` へ統合できる段階。パイロット開始ではない。**WP1は実装済み、WP2〜WP7は未着手。**
  - **G2（合成データでのパイロット開始）**：WP2〜WP7の実装と自動テスト、旧アシスタント全停止の検証、利用者5アカウント・管理者2名・調査の申請者と承認者・セキュリティ確認者・受入確認者の指名（D27の兼務ルール）、調査・訂正手順の文書化とD26調査CLIを使った訓練、専用DB・合成データ1テナント・mock-idp OIDC・延長分を含む合成データ宣言・外部AI/MCP OFF・外部Webhookなしの確認、A7確認依頼の記録を満たし、**POが証拠を確認してG2開始を承認・記録したときだけ**開始する。
- **現状（2026-12-25）**：段階1本体、ルールv2、D5の生成時重複ガード、F1〜F6、WP1（D6旧議事録アシスタント停止）は実装・テスト済み。**WP2以降（D25のルール補正、020移行・D14・修正版ロック順序、適用入口・適用API・適用UI、突合・D26調査CLI・パージCLI改善、F7/F9）は未実装**。G2は未承認・未開始。
- **MVP 30分見極めは実施しない方針（2026-12-24 PO追加決定）**。仮説は未検証であり、段階2a・2bの開始条件から除外されています（D21により代替検証も追加しない）。
- 旧ルールベース議事録アシスタントは、段階1では候補の初期選択を「なし」に変更して維持していましたが、**G1のWP1（D6）で環境全体の専用フラグ既定OFFにより停止しました**。`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`が厳密に`true`のときだけ再有効化されます。旧 `/assistant/suggestions` と `/assistant/apply` は410 `LEGACY_ASSISTANT_DISABLED`、旧カードは非表示、停止中の試行は`deal.assistant_blocked`（detailは理由固定コードのみ・本文なし）として監査されます。詳細は7章末尾。
- タスク案の生成ルールはD3で `task_line_v2` に改定・PO確認済み。**D25（2026-12-25）でD3〜D5の仕様を補正し、WP2でルール版v3へ実装予定です**（明示期限行優先・不採用なら次の日付へ進まない、独立した日付だけ除去、NFKC＋空白正規化、提案中は保存済みopenを含む）。D3・D5が未達なら `task.create` を初期許可から外す条件（D2）は維持し、生成時D5は実装済み、適用時D5は適用API実装時に必須です。
- **段階2aでは根拠ダイジェスト再確認（A3）を実装しない（D13・D24）**。根拠記録を追加する段階へ移し、段階2aの適用APIは根拠記録を参照する提案を拒否します。2bでは根拠記録を追加せず、将来追加する場合も根拠変更は拒否・再生成を既定とし、警告＋再確認は別途POが認めた場合だけとします（D24）。
- 実データ投入、実データの外部LLM送信、MCP、実運用のゲートは緩和していません。

## 2. 有効化（段階1・既定OFF）

1. 環境変数 `ROCK_P0_3_PROPOSALS_ENABLED=true`（前後空白・大文字小文字を含め厳密に `true`）。未設定・その他の値では提案APIは404、UIは何も表示しません。`GET /api/proposals/availability` だけは200で `{ available: false, … }` を返します。
2. 管理者が `PUT /api/proposal-control` でテナント制御を有効化します（初期状態は無効）。**生成・修正には環境変数とテナント制御の両方が必要**です。
3. 停止中（テナント制御OFF）でも、既存提案の閲覧・却下、期限切れ処理、管理者によるHTTPパージ／ローカルCLIパージは継続します。生成・修正は `409 PROPOSALS_TENANT_DISABLED` になります。
4. **適用専用フラグ（例：`ROCK_P0_3_APPLY_ENABLED`、既定OFF、D10）はG1/G2で新設予定であり、現時点では存在しません。**

### 管理者向けAPI・ローカルCLI

| 入口 | 内容 |
|---|---|
| `GET /api/proposal-control` | テナント制御の状態（管理者のみ。非管理者は403 `NOT_ADMIN` と拒否監査） |
| `PUT /api/proposal-control` | body `{ enabled: boolean, reasonCode?: string }`。`reasonCode` は英大文字始まりの英大文字・数字・アンダースコア64文字以内。監査 `ai_proposal.control_enabled` / `control_disabled` を同一Txで記録。**現状は通常停止・再開のみで、D14の事故停止区分・PO承認番号・2人目の管理者強制は未実装（G2前）** |
| `POST /api/proposals/purge` | body `{ confirm: true }`。管理者HTTPセッションのみ。`{ expired, purged }` を返す。監査 `ai_proposal.expired` / `ai_proposal.purged`。冪等 |
| `pnpm --filter @rock/server proposals:purge -- --tenant-id <テナントUUID> --actor-id <管理者UUID>` | **F6で追加したローカル専用CLI**。HTTP・管理者セッション不要。最小権限のアプリロール＋テナントRLSで動作し、指定actorがそのテナントの管理者であることを検証。テナント制御OFFでも実行可。標準出力に `{ tenantId, actorId, expired, purged }` をJSONで出す。監査actor_idは指定管理者。日次運用はホストのcron等から実行し、結果を記録する（自動監視・アラートは2b前） |

環境変数 `ROCK_P0_3_PROPOSALS_ENABLED` がOFFのときはHTTPの管理者APIも404です。ローカルCLIはHTTPフラグに依存せず保持期限処理を実行できます。

## 3. 提供API（通常のログイン必須）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/proposals/availability` | `{ available, tenantEnabled, stage: 'preview-only', maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 }` |
| `GET /api/deals/:id/proposals` | 自分が作成した提案一覧（最大50件、作成日時降順）。対象商談が見えない・アーカイブ済みは404。他作成者の提案は返さない。レスポンスは `{ dealId, version, currentValues: { next_step, next_step_due_date }, proposals }`。**`currentValues` はこの一覧を読み取った時点の商談の値**（F2） |
| `POST /api/deals/:id/proposals` | body `{ text: string }`（trim後1〜5000文字）。ルールv2で抽出し最大2件（`deal.update`・`task.create` 各1件）を保存。201で `{ result: { created, replaced, unchanged }, openProposals }` |
| `GET /api/proposals/:id` | 自分の提案のみ。対象商談が現在見えない・アーカイブ済みなら404 |
| `POST /api/proposals/:id/reject` | body `{}`。自分の `open` 提案を `rejected`（`decisionReasonCode: HUMAN_REJECTED`）へ。期限切れは同一Txで `expired` にしてから410 `PROPOSAL_EXPIRED` を返す（監査は残る） |
| `POST /api/proposals/:id/revision` | body `{ proposedValues }`。元提案と同一の項目集合だけを受け付け、allow-list・型・日付を再検証。修正版を子提案として保存し、元提案を `superseded` にする |

**適用API・適用操作は存在しません。** `POST /api/proposals/:id/apply` などは404です。APIエラーは `{ error, code? }` で、UIは `code` を保持します。

### ProposalDto

`{ id, dealId, effectKind, originKind: 'rule', status, decisionReasonCode, baseVersion, fieldNames, baseValues, proposedValues, reasons, derivedFromId, humanEditedFields, expiresAt, createdAt, updatedAt, payloadPurgedAt, isExpired }`

- `status`：`open` / `applied` / `rejected` / `expired` / `conflict` / `superseded`。段階1でAPIから作れるのは `open`、`rejected`、`expired`、`superseded` のみ（`applied`・`conflict` は将来の段階用にスキーマのみ）。
- `baseValues` は**生成時点の基準値**であり、現在の商談値ではありません。UIは一覧の `currentValues` を「現在値」、`baseValues` を「生成時の値」として別列で表示します。
- `proposedValues` の項目は `next_step`・`next_step_due_date`・`title`・`kind`・`priority`・`due_date` のallow-listのみ。金額・ステージ・`close_date`・`lost_reason`・`notes`・`management_note`・カスタム項目等は含まれません。
- パージ後は `baseValues`・`proposedValues` が `null`、`payloadPurgedAt` が設定されます。UIは生成時の値・提案値・理由を表示せず「パージ済み」と表示します。
- `isExpired` は `open` かつ期限超過ならtrue。管理パージ、却下、修正時にDB状態が `expired` になります。

## 4. ルール生成v2（決定的、LLM・外部送信なし）

入力：対象商談の現在の許可フィールド（次回の一手・期限・version）＋利用者が画面で貼り付けたテキスト。外部AI・埋め込み・ネットワーク呼び出しはありません。2026-12-25にルールバージョン2へ更新しました（既存提案の理由表示用にv1の定型理由ラベルは残しています）。

| ルールID | 対象 | 抽出 |
|---|---|---|
| `next_step_line_v1` | `deal.update.next_step` | NFKC正規化後の行頭 `次回:`／`次の一手:`／`next:`／`next step:`／`アクション:`／`宿題:`／`todo:`（全角コロン・ハイフン可）の最初の行。trim後1〜500文字。現在値と同じなら提案しない |
| `next_step_due_date_v2` | `deal.update.next_step_due_date` | **採用する行は、次の一手の行と `次の一手期限:`／`次回期限:` の行だけ（D4）**。その行にある実在日付（年付き、`M月D日`、今日・本日・明日・あした・明後日）の最初の候補を採用。**今日以降のみ**、過去日は提案しない。年付きの年月日（例：`2026年3月1日`）は同じ文字列の月日部分を別候補として再解釈せず、過去日なら単に採用しない（F1）。`見積有効期限:` や本文中の日付は採用しない。現在値と同じなら提案しない。`null`解除はしない |
| `task_line_v2` | `task.create`（`title`・`kind`・`priority`・任意の`due_date`） | 行頭 `タスク:`／`task:` で始まる最初の行（`次回:`等とは別）。**種別は `タスク[電話]:` 等の明示表記だけを採用**（電話/コール/call→`call`、訪問/会議/打合せ/打ち合わせ/meeting→`meeting`、メール/email→`email`、ToDo/todo/タスク・未指定→`todo`）。**優先度は `【至急】` または `優先度:高` の明示表記だけ `high`**、それ以外は `normal`。期限は同じ行の実在日付で今日以降のみ。**タイトルからは期限に採用した日付と優先度に採用した表記だけを除去**し、文中の修飾語・過去日・「来週火曜」等の相対表現は残す。150字を超える場合は切り詰めず提案自体を出さない。現在または提案中の次の一手と正規化タイトルが同じなら提案しない。相対日付の解釈は追加しない |

- **次の一手とタスクの重複**：テキストにタスク候補と `deal.update` の次の一手候補が同じ内容でも、ルールv2はタスク案を出しません。
- **既存の未完了タスクとの重複（D5・生成時）**：同じ商談・本人・同名の未完了（`open`かつ未アーカイブ）タスクが既にある場合、生成時に `task.create` を提案しません。完了済み・キャンセル済み・アーカイブ済みは妨げません。**適用時の同じ検査（409 `conflict`）は適用API実装時に追加します。**
- テキストに金額・ステージ・完了予定日・失注理由等が書かれていても、生成器はそれらを一切提案しません。
- 理由は固定の定型文だけ（`PROPOSAL_RULE_REASONS`）。貼付文の引用は含めません。
- 生成後は余分なキーやno-opを保存前に再検証します（`validateProposalValues`）。
- 生成できる提案は1回の操作で最大2件（`deal.update`・`task.create` 各1件）。同じ作成者・対象商談・`effect_kind`の`open`はDBの部分一意索引で1件に制限されます。
- 生成操作は1利用者1日50回まで（JST日付区切り、`ai_proposal.generated`監査イベントで数える）。人間修正は回数に含めません。上限到達時は429 `GENERATION_LIMIT_REACHED`。

### 保存する情報（値・本文の扱い）

- **保存しない**：貼付テキストの全文・理由引用、議事録本文、活動メモ本文、Contact／Leadレコード、構造化連絡先、管理メモ、変更履歴、カスタム項目、添付、プロンプト。
- **保存する**：`base_values`（生成時点の対象項目値）、`proposed_values`（提案値）、`evidence`（`inputSha256`・`inputChars`・`sourceDealVersion`のみ）、`field_names`、`generator`（`ruleSet`, `ruleVersion`, `inputKinds`, `ruleIds`）、`origin_kind='rule'`、状態、期限、作成者・日時。ハッシュは `evidence` にだけ置き、`generator` には置きません。
- **注意**：提案値（`next_step`やタスクの`title`等）には、貼付テキストの一部がそのまま含まれる場合があります。画面にその旨と「実際の顧客情報は貼り付けないでください」を表示します。
- 自由記述内の氏名等は完全排除を保証できません。段階1では貼付全文を保存しないこと、保持期間・閲覧権限・削除で残余リスクを管理します。
- **段階2aの根拠（D13）**：貼付テキストのハッシュと商談の値のみを根拠とし、議事録・活動メモは根拠に追加しません。根拠ダイジェスト再確認・`acknowledgeEvidenceDigest`・`stale_evidence_applied`は段階2aでは実装しません。

## 5. ライフサイクルと再生成・修正版

- **同一内容の再生成**：正規化した提案値・基準値・基準版・根拠・生成器が既存 `open` と同一なら、既存 `open` をそのまま返します（新規保存・監査追加・有効期限延長なし）。
- **内容が異なる再生成**：同一Txで既存 `open` を `rejected`（`decision_reason_code='REGENERATED'`、保持期限は終端から30日）にし、新しい `open` を作成します。`superseded` は使いません。
- **人間修正版**：元の `open` 提案と同じ項目集合だけを編集できます。`derived_from_id` 付きの子提案を `open` で作成し、元提案を `superseded` にします。基準版・基準値・有効期限は元提案から継承し、**期限は延長しません**。
  - **累積の修正項目（F3）**：`human_edited_fields` は系譜全体で人間が変更した項目の累積和です。修正版をさらに修正しても、直前の親の修正項目を引き継ぎ、今回変更した項目を加えます。
  - **基準値と同じ値の拒否（F4）**：修正版の各項目は基準値と異なる必要があります。基準値と同じ値が含まれる修正は422 `INVALID_VALUE`で拒否し、変化のない提案を作りません。
  - 根拠には元提案IDと元根拠のダイジェストを付け「元提案の根拠（人間が値を修正）」として扱います。
- **却下**：`rejected(HUMAN_REJECTED)`。取り下げ専用状態は設けません。
- **期限切れ**：`expires_at`（生成から7日）を過ぎた `open` は、操作時に `expired` へ遷移（同一Txで監査・保持期限設定）するか、管理パージ／ローカルCLIで遷移します。判定はDBの `clock_timestamp()`。
- **保持**：未適用の終端（却下・期限切れ・競合）は終端確定/期限から30日後に、`base_values`・`proposed_values`・`evidence` をNULL化。適用済みは適用から90日後（段階1では`applied`はAPIから作られません）。`superseded`は系譜の末端の期限に従い同時にパージします。`retention_until`は終端遷移時に必須です。
- **DB強制**：`rock.ai_change_proposal` は削除・切り詰め禁止、不変列の変更禁止、許可された状態遷移のみ、ペイロードはパージ時のNULL化だけ許可。`rock.ai_proposal_apply` は追記専用。RLSは3表とも明示的に有効化。`rock_app` は提案表のDELETE/TRUNCATE不可、適用表はSELECT/INSERTのみ、制御表はDELETE不可。

## 6. 監査（同一Tx、値・本文なし）

記録イベント：`ai_proposal.generated`（生成操作、日次上限カウント用）・`created`・`rejected`（`HUMAN_REJECTED`／`REGENERATED`）・`expired`・`revised`・`superseded`・`purged`・`control_enabled`／`control_disabled`。

- **拒否監査（F5・2026-12-25追加）**：生成・修正での権限不足（`NO_GRANT`）とテナント停止中（`PROPOSALS_TENANT_DISABLED`）は、業務Txのロールバック後に別Txで `ai_proposal.generate`／`ai_proposal.revise` の拒否監査を記録します。detailは `{ reason: 'NO_GRANT' }` 等の固定コードのみです。
- 現行の管理系拒否は `control_view`／`control_update`／`purge` 等の固定コードです（`ai_proposal.apply`は適用API実装後のWP5で追加予定であり、現時点では存在しません）。
- detailの許可キーは `effectKind`・`fields`（項目名のみ）・`originKind`・`result`・`decisionReasonCode`・`derivedFromId`・`humanEditedFields`・`reasonCode`・`reason` 等の固定値に限り、提案値・基準値・本文・引用・上書き前の値は入れません。成功・状態遷移の監査は状態更新と同一Txで、失敗時は全体ロールバックします。

## 7. UI（段階1・プレビュー専用）

- 商談詳細ドロワー内の専用カード「保存済み提案（プレビュー専用）」として、旧「議事録から更新案」の下に視覚的に分離して表示します。
- 環境変数OFFではUIは何も描画しません。環境変数ONでテナント制御OFFのときは、停止中メッセージを表示し、生成・修正を無効化します（閲覧・却下は可能）。
- 入力欄には保存しない範囲・提案値に貼付文が入り得る旨・実顧客情報を貼らない注意・合成データ専用・1回最大2件／1日50回を表示します。
- **入力ガイド（D3・D4・F8）**：タスクは `タスク[電話]: …` のように種別を明示すること、優先度は `【至急】` または `優先度:高` のときだけ高くなること、日付は年付きの日付・`M月D日`・「今日・明日」等を解釈し「来週火曜」等の相対表現は解釈しないことを表示します。入力例も解釈可能な形式へ更新済みです。D25・WP2でルールを補正する際に入力ガイドも合わせて更新します。
- **値の表示（F2）**：表の列は「項目」「現在値」「生成時の値」「提案値（人間修正版は修正後保存値）」。現在値は一覧取得時点の商談値（`currentValues`）、生成時の値は生成時スナップショット（`baseValues`）です。商談のversionが変わったら現在値を再取得します。タスク作成提案は現在値／生成時の値を「（新規タスク）」と表示します。
- 表示：種別・状態・人間修正版/パージ済みバッジ、作成日時・有効期限、対象版・生成元、定型理由、累積の修正項目・元提案ID、パージ済みは値・理由を非表示。
- 操作：提案を作成、再生成（入力中のテキストで同じ生成APIを呼ぶ）、却下、修正版エディタ（項目追加・削除不可、全キーを送信）。**適用ボタンはなく、適用APIも呼びません。** 送信中は二重操作を無効化します。
- **旧議事録アシスタント（D6・WP1・実装済み）**：環境変数 `ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`（厳密に`true`のときだけ有効、未設定・`1`・`TRUE`・`true `等は無効、既定OFF）で両旧APIを停止します。状態は `GET /api/assistant/status` が `{ enabled }` を返し、新提案のavailability/control APIとは独立です。UIの旧カードは状態確認まで非表示（取得失敗時も非表示）です。停止中の旧APIは、認証後に**本文を読む前・ID検証前**に410 `LEGACY_ASSISTANT_DISABLED`を直接返し（全体エラー処理は`code`を落とすため直接応答）、別Txで `deal.assistant_blocked` の拒否監査を記録します。detailは `{ reason: 'LEGACY_ASSISTANT_DISABLED' }` のみで貼付本文・値を含めず、無効なUUIDはobject_idに保存しません。既存の旧機能テストはフラグを`true`にして維持し、停止テストを追加しました。旧経路ON環境で新適用を拒否する処理はWP5で追加します。

## 8. 実装ファイル

- `packages/db/migrations/019_ai_change_proposal.sql` — 3表、RLS、権限、部分一意索引、CHECK、不変性・追記専用トリガー
- `apps/server/src/proposal-rules.ts` — ルールv2（`task_line_v2`・`next_step_due_date_v2`、F1日付修正）、静的理由、値検証、正規化JSON・ハッシュ
- `apps/server/src/modules/proposals.ts` — 生成・一覧（`currentValues`）・詳細・却下・再生成・修正版（累積修正項目・基準値同一拒否）・テナント制御・パージ・拒否監査
- `apps/server/src/proposal-purge-cli.ts` — F6ローカル専用パージCLI（`proposals:purge`スクリプト）
- `apps/server/src/features.ts` — `ROCK_P0_3_PROPOSALS_ENABLED`（既定OFF）
- `apps/web/src/ui/ProposalPanel.tsx`、`apps/web/src/views/DealDrawer.tsx`、`apps/web/src/lib/api.ts` — プレビューUI・現在値/生成時値の分離・エラーcode保持・旧アシスタント初期選択なし・WP1旧カードの状態確認まで非表示
- `apps/server/src/modules/assistant.ts`、`apps/server/src/features.ts`、`apps/server/test/assistant.test.ts` — WP1（旧アシスタント停止、フラグ、410固定コード、拒否監査、状態API、停止テスト）
- テスト：`packages/db/test/proposals.test.ts`、`apps/server/test/proposals.test.ts`

## 9. 検証（2026-12-25）

- `pnpm typecheck`（server / web / db）— 成功
- `pnpm --filter @rock/db test` — DB 10件（019の権限・RLS・制約・トリガーを含む）全合格
- `pnpm --filter @rock/server test` — 全241件合格（提案APIテスト8件。ルールv2・F1〜F6・D5生成時ガード・F6 CLIを含む。`assistant.test.ts`は3件：既存2件をフラグONで維持し、WP1停止テスト1件を追加）
- `pnpm --filter @rock/web test` — 15件全合格、`pnpm build` 成功
- `pnpm test` 合計 **266件** 全合格

## 10. 未実装・次のステップ（G1/G2）

- **実装済み（WP1）**：D6旧議事録アシスタント停止（専用フラグ既定OFF、両APIの410固定コード、本文非読取、拒否監査、状態API、旧カード非表示）。旧ON環境で新適用を拒否する処理はWP5で追加。
- **G1でこれから実装するもの（WP2〜WP7）**：
  - **WP2**：D25補正（F1残り・N1・N2・N5・N9）、N6・N10・N11、F7。ルール版をv3へ上げ、v1・v2理由ラベルを残す。
  - **WP3**：020移行（終端後の保持期限・実行者・適用日時の保護、appliedの適用日時・実行者必須化等）、D14事故停止区分・理由必須・PO承認番号（D28形式`PO-INC-YYYYMMDD-NN`）・2人目の管理者、修正版のロック順序を制御行→提案へ是正。
  - **WP4**：適用入口（SSO判定、Origin一致必須、適用専用フラグ既定OFF、合成データ宣言、旧経路OFF確認）。
  - **WP5**：適用API（提案ID＋冪等キー、内部関数切り出し、版・値CAS、D5は商談ロック後、冪等性、適用記録、停止中は再送も409（D30）、根拠記録参照・未知キー・旧v1提案の拒否）。
  - **WP6**：突合CLI、D26ローカル読み取り専用調査CLI（承認番号・対象ID・期限必須、閲覧監査）、パージCLIのN4（DB名必須・出力にDB名と実行時刻）・N8（有効な管理者のみ）。
  - **WP7**：適用UI（明示ボタン、確認文言、3列表示、未保存編集時・競合時の無効化/警告、適用後の再読込）。
- **G1/G2前に未実装の関連項目**：修正版作成のロック順序はWP3、F7はWP2、F9（パージの全件ロック順序）は2b前。
- **G2前に必要な運用・指名**：POによる利用者5アカウント・管理者2名・調査の申請者と承認者・セキュリティ確認者・受入確認者の指名（D27：申請者と承認者、管理者2名はそれぞれ別の人）、事故停止後のPO承認番号・2人目管理者による再開（D14・D28）、調査・訂正・停止・復旧手順の文書化とD26調査CLIを使った模擬誤適用訓練1回（D15・D26）、専用DB・延長分を含む合成データ宣言・mock-idp OIDCの設定（D7・D9）、A7確認依頼の記録（D20）、証拠確認とG2開始承認（D1）。
- **D22〜D24の決定（2026-12-25）**：D22＝協力チーム3組の30分検証を限定的な2bの開始条件から外し、POが残余リスクを受け入れて2b内で上長・担当者への聞き取り（2組以上）を行い、本格展開はその結果または同等の検証をPOが確認するまで行わない（実IdP等は維持）。D23＝2bは1テナント・指名利用者・ルール版・2aと同じ項目に限定し、根拠記録・LLM・外部AI・MCPは追加せず、期間・人数・目標は2a Exit後にPOが決める。D24＝2bでは根拠記録を追加せず、将来追加する場合も根拠変更は適用拒否・再生成を既定とし、警告＋再確認は別途PO承認時のみ。
- **段階2a実施量の初期参考値（D11・D29）**：最長14日または実施量達成まで。生成30回以上、効果種別ごとの適用10件以上、修正版適用5件以上、却下・期限切れ・競合・停止中各2件以上、事故停止→再開・模擬誤適用→訂正・バックアップ→復元→再パージを各1回。未達ならExitとせず、延長は1回・最長7日でPOが理由を記録。
- 実データ投入・実データの外部LLM送信・MCP・段階2b以降は引き続き未承認・制限中です。
