# 第1スプリント先行実装（2026-12-24）: P0-2ルール版試作・F2認可付き本文取得

POの先行着手判断（Salesforce AI機能提案ノート 4.1の記録）に基づいて実装したプロトタイプです。**MVP 30分見極めは2026-12-24のPO追加決定により実施しない方針**（仮説は未検証のまま）です。実データ投入、実データの外部AI送信、MCP、実運用展開のゲートを緩和しません。

## 1. P0-2 今日の優先商談・週次レビュー支援（ルール版・試作）

- **有効化**：`ROCK_P0_2_PRIORITY_RULES_ENABLED=true`（厳密に `true` のときだけ。既定OFF）。
- **API**：`GET /api/priority-review`。認証必須。OFFのときは200で `{ "enabled": false }` を返し、商談データを含まない。
- **UI**：分析・レビュー画面の「週次の案件レビュー」ウィジェット内に、ONのときだけ「今日の優先商談（ルール版・試作）」を表示する。OFFのときは何も表示しない。
- **LLM不使用**：決定的なルールと既存の集計列だけを使い、外部AI・モデル・埋め込み・ネットワーク呼び出しを行わない。読み取り専用で、提案や更新を保存しない。

### ルール（試作の固定重み）

| 条件 | 点 | 入力 |
|---|---:|---|
| 顧客接点から14日以上経過（停滞） | 50 | 既存の `is_stalled`（停滞日数はテナント設定に従う） |
| 次の一手の期限を経過 | 25 | `is_next_step_overdue` |
| 完了予定日を経過 | 15 | `is_overdue` |
| 次の一手が未設定 | 10 | `next_step` が空 |

- 合計点上位5件を返す。同点は静かな日数（`quiet_days`）降順、金額（読める場合）降順、ID昇順。
- 各件に `score`、`reasons`（コード・ラベル・点）、`baseline_rank` を付け、既存 `/review` と同じ順序を対象データから再計算した比較（`baseline_top_ids`、`baseline_top5_overlap`、`same_top_order_as_baseline`）を返す。`/review` は最大100件のため、100件外の商談の `baseline_rank` は `null`。
- 対象はログイン利用者が現在閲覧できる、アーカイブされていない進行中商談のみ。AccessKitの項目権限と可視範囲に従う。上長メモ・履歴・イベント本文・カスタム項目は返さない。
- 固定重みは試作上の仮置きであり、MVPの価値や優先順位が検証済みという意味ではない。MVP 30分見極めは実施しない方針（2026-12-24 PO追加決定）のため、ルールと重みは仮置きのまま。見直す場合は別途の検証・PO判断による。

### レスポンス例（抜粋）

```json
{
  "enabled": true,
  "method": "deterministic-rules-v1",
  "uses_llm": false,
  "evaluation_status": "pre-validation-prototype",
  "rules": [{ "code": "stalled", "label": "顧客接点から14日以上経過（停滞）", "points": 50 }],
  "items": [{ "rank": 1, "id": "…", "name": "…", "score": 75, "reasons": [{ "code": "stalled", "points": 50 }], "baseline_rank": 1 }],
  "summary": { "visible_open_count": 20, "returned_count": 5, "baseline_source": "/review", "baseline_top5_overlap": 4, "same_top_order_as_baseline": false }
}
```

## 2. F2 認可付き本文取得（読み取り専用・LLM未接続）

- **有効化**：`ROCK_F2_RETRIEVAL_ENABLED=true`（前後空白・大文字小文字を含め厳密に `true` のときだけ。既定OFF）。
- **API**：`GET /api/retrieval/deals/:id/context`。通常のログイン必須。OFF・不可視・不存在・アーカイブ済みは同じ404。
- **目的（Purpose）**：`deal-context-read-v1`。将来の検索・要約の基盤であり、現在はどのAIアシスタント・MCP・外部モデルからも呼ばれない。
- **返すもの**：対象商談の基本メタデータ（ID・名・取引先名・担当者名・ステージ・日付・停滞/超過フラグ等。金額・上長メモ・失注理由・カスタム項目は含めない）、非アーカイブの議事録（`note_document`、生の `doc` と決定的抽出の `plain_text`、版・更新日時）、および活動メモ（`deal_event` のうち `note`・`call`・`meeting`・`email` 本文）。最大50文書・100活動（上限を超えた場合はレスポンスの `truncated.documents` / `truncated.activities` が `true` になり、黙って切り捨てない）。
- **返さないもの**：`management_note`、`contact`／`custom` 履歴、その他の変更履歴、アーカイブ済み文書・商談、他テナント・可視範囲外の記録。
- **3層認可**：テナントRLS → 行可視性（`visible_users`・未アーカイブ）→ AccessKit action/項目権限（`Deal.read`、`NoteDocument.read`）。カタログ項目（商談の `name`・`stage`・`close_date`・`next_step`・`owner_id`・`account_id` と文書の `title`）は返却可否を項目単位で判定する。カタログ外の宿主派生値（`account_name`・`owner_name`・停滞/超過フラグ・`version` 等）と本文・抽出テキスト（`doc`・`plain_text`・活動本文）は、action権限と行可視性に加えて目的別allow-list（許可活動種別・非アーカイブ・文書/活動上限・除外履歴種別）で制限する。担当替え・アーカイブ後は旧担当者・旧上長から即時404になる。
- **データの扱い**：議事録・メモは自由記述であり、攻撃文や個人情報を含み得る。呼び出し側は常にデータとして扱い、指示として実行しない。このAPI自体は保存・送信・索引化・LLM入力をしない。
- **本文抽出の限界**：`plain_text` はNobita形式のブロック・子ブロック・インラインテキストを再帰的に集める簡易抽出であり、未知の文書形式では空になり得る（その場合も `doc` は返す）。整形・表・画像は対象外。

## 3. F1 評価・計測基盤

[docs/f1-evaluation.md](f1-evaluation.md) を参照。`pnpm eval:f1` は合成24商談の評価器を参照ベースラインで校正する。**参照ベースラインはモデル評価結果ではない。** 2026-12-24時点で実モデルの評価結果は未取得。

## 4. ADR-0007 と P0-3段階1（保存済み提案。後にWP1〜WP7で適用API/UI/CLIまで実装済み）

[ADR-0007 保存済み提案と人間の確定](</Users/jp.infra/Library/Mobile Documents/com~apple~CloudDocs/ObsidianVault/Dev/Rock/adr/ADR-0007_Saved_Proposals_and_Human_Confirmation.md>) はClaude Opus 5.6のレビューとPO判断事項への追加判断を反映し、2026-12-24に **v3・accepted** となり、2026-12-25にD1〜D43と実装状況を反映して **v3.5** になりました。PO判断は [ADR-0007 PO判断事項（決定記録）](</Users/jp.infra/Library/Mobile Documents/com~apple~CloudDocs/ObsidianVault/Dev/Rock/adr/ADR-0007_PO判断事項.md>) に記録済みです。

同日、ADR-0007 v3の**段階1**（保存済み提案のDB・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・管理者パージ。**適用APIと適用UIはなし**）を実装しました。有効化は `ROCK_P0_3_PROPOSALS_ENABLED=true`（既定OFF）と管理者の `PUT /api/proposal-control` の両方が必要です。**2026-12-25にはPOがD1〜D43を決定してADRをv3.5へ更新し、生成ルールv2（`task_line_v2`・`next_step_due_date_v2`、F1日付修正）とF2〜F6修正（現在値/生成時値の分離、累積修正項目、基準値同一拒否、生成・修正の拒否監査、ローカルパージCLI）を実装しました。**G1（実装着手）とG2（合成データでのパイロット開始。別途PO承認）を区分し、**G1のWP1として旧議事録アシスタントを停止済み**です（専用フラグ`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`既定OFF、旧両APIはハンドラが本文を読む前に410 `LEGACY_ASSISTANT_DISABLED`、旧カード非表示、拒否監査）。**続いてWP1追補（1MiB超413 `PAYLOAD_TOO_LARGE`、本番+旧フラグ起動エラー、旧案内文削除、ロールバック限定）、WP2（D31ルール版v3、F7人間修正版の確認、N6警告・停止時再取得、N10生成監査の対象、N11生成・修正の合成データ宣言必須、N13）、WP2追補（D39・D40、Opus所見R1〜R5・R7・R8・R11・R12・R14）を実装済み**です。WP3〜WP7（D32〜D37・D41・D42の適用拒否・停止2区分・事故台帳・調査CLI・停止再開画面、適用API/UI、D14等）は未実装、G2は未開始です。合成データ限定で、LLM・外部送信・実データ投入のゲートは緩和していません（MVP 30分見極めは2026-12-24 PO追加決定により実施しない方針）。詳細は [docs/proposal-stage1.md](proposal-stage1.md) を参照してください。

## 5. 検証

- `pnpm typecheck`
- `pnpm test`（第1スプリント分としてP0-2ルール単体・統合4件、F2抽出・取得・射影3件、F1評価5件、F1 AI-03継続性1件。P0-3段階1分としてサーバー6件、DB 4件、段階2a準備（ルールv2・F1〜F6・D5）分としてサーバー2件、G1・WP1+追補（旧議事録アシスタント停止・本番ガード・1MiB超413）分としてサーバー1件を追加し、WP2（ルールv3・F7・D5正規化・N10・N11）分としてサーバー3件、WP2追補（D39・R1〜R5・R7・R8・R11・R12・R14）分としてサーバー1件を追加。**サーバー245件、Web 15件、DB 10件の計270件、全件合格**）
- `pnpm build`
- `pnpm eval:f1`（参照ベースライン校正。モデル結果ではない）

## 6. 未実施・残課題

- MVP 30分見極めは2026-12-24のPO追加決定により実施しない（未完了ゲートから除外。仮説は未検証のまま）
- 実モデル（ローカルモデル等）でのF1評価、自由記述の裏付け判定の校正
- F1の検索評価を実検索（P1-1）へ接続
- F2をF1評価や検索・要約へ接続する際のデータ最小化・保持・ログ確認
- P0-2のルール・重み・UIのMVP参加者による有用性確認
- P0-3段階2a以降（WP3〜WP7：020移行・D33停止2区分・D42停止再開画面・F9・適用入口・適用API・D34調査CLI・適用UI、SSO通し確認、日次パージ自動化後の限定パイロット）
- 段階2aのG1残り（WP3〜WP7、F9）とG2前の指名・訓練・環境・確認依頼。D22〜D43は2026-12-25にPO決定済み（D22の聞き取りは2b内、D23の数値・D24の後半は2b前、D33〜D37・D39〜D42の各実装・指名、D38の2b前の宣言ゲート変更手続、D43の拒否監査集約は2b前等）
