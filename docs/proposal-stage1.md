# ADR-0007 段階1〜WP7: 保存済み提案（合成データ限定・実装済み）

ADR-0007 v3.10（accepted、2026-12-25）に対応する**P0-3段階1〜WP7**の実装（保存済み提案のDB・決定的ルール生成・プレビュー・却下・再生成・人間修正版・テナント制御・パージ・適用入口・原子的適用API・調査/突合/パージCLI・明示適用UI）と、段階2a準備、G1のWP1〜WP7、Opusレビュー指摘修正をまとめます。**適用API（WP5）・調査/突合CLI（WP6）・適用UI（WP7）まで実装済みです。**入口検査と原子適用パイプラインは `POST /api/proposals/:id/apply` で利用できます（リポジトリ既定はOFF）。LLM・外部AI・外部ネットワークは使用しません。

## 1. 位置づけとゲート

- 実装日：2026-12-24（段階1本体）、2026-12-25（生成ルールv2、D5生成時ガード、F1〜F6修正、G1・WP1旧議事録アシスタント停止、WP1追補、WP2ルールv3・F7・N6・N10・N11・N13）。
- **2026-12-25 PO判断D1〜D43**（[PO判断記録](</Users/jp.infra/Library/Mobile Documents/com~apple~CloudDocs/ObsidianVault/Dev/Rock/adr/ADR-0007_PO判断事項.md>) 5章・6章）により、段階2aを次の二段ゲートに分けています。
  - **G1（実装着手）**：D1〜D7の記録済みで**G1開始条件は充足**。**適用専用フラグをOFFのまま**、WP1〜WP7を実装して `main` へ統合できる段階。パイロット開始ではない。**WP1〜WP7はすべて実装済み（G1実装完了）。リポジトリ既定の適用専用フラグはOFFのまま。**2026-12-25のPO指示D44・D45により、自然人指名・訓練・A7をローカル合成検証に限りスキップし、専用DB`rock_mvp_test_g2_20261225`・mock-idp OIDC・合成データ宣言を用いた**G2-localを開始・実測確認済み**（[docs/g2-readiness.md](g2-readiness.md) 7章）。本番・実データ・2bには適用しない。
  - **G2（合成データでのパイロット開始）**：WP3〜WP7の実装と自動テスト、旧アシスタント全停止の検証、利用者5アカウント・管理者2名・調査の申請者と承認者・セキュリティ確認者・受入確認者の指名（D27・D36の自然人としての兼務ルール）、調査・訂正手順の文書化とD26・D34調査CLIを使った訓練、専用DB・合成データ1テナント・mock-idp OIDC・21日と訓練/調査期間を覆う合成データ宣言（D37）・外部AI/MCP OFF・外部Webhookなしの確認、A7確認依頼の記録を満たし、**POが証拠を確認してG2開始を承認・記録したときだけ**開始する。
- **現状（2026-12-25）**：段階1本体、ルールv2、D5の生成時重複ガード、F1〜F6、WP1（D6旧議事録アシスタント停止）、**WP1追補（W1 1MiB超413・W2本番+旧フラグ起動エラー・W3案内文削除・W7ロールバック限定）、WP2（D31ルールv3・F7・N6・N10・N11・N13）、WP2追補（D39・D40、R1〜R5・R7・R8・R11・R12・R14）、WP3（020移行、D14/D28/D33/D36/D42の停止2区分・事故台帳・別の指名管理者による再開・最小管理画面、修正版とパージのロック順序）、WP4（適用専用フラグ`ROCK_P0_3_APPLY_ENABLED`、全環境の起動検査、対話型SSOセッション限定・APIトークン/dev認証拒否、Origin完全一致必須、旧経路OFF、有効な合成データ宣言、テナント制御、固定コードの409拒否監査）、WP5（原子適用API：制御行FOR SHARE→提案FOR UPDATE→商談FOR UPDATE、冪等再送、CAS・D5・D32・D13、`updateDealInTx`/`createTaskInTx`再利用、適用記録・監査・outboxの同一Tx確定）、WP6（D26/D34調査CLI・突合CLI・パージCLIのN4/N8改善）、WP7（明示的な適用ボタン・確認ダイアログ・冪等キー再利用・未保存編集時の無効化・R9状態再確認・R10通知/フォーカス・N12）**は実装・テスト済み。**G2は未承認・未開始**。
- **MVP 30分見極めは実施しない方針（2026-12-24 PO追加決定）**。仮説は未検証であり、段階2a・2bの開始条件から除外されています（D21により代替検証も追加しない）。
- 旧ルールベース議事録アシスタントは、段階1では候補の初期選択を「なし」に変更して維持していましたが、**G1のWP1（D6）で環境全体の専用フラグ既定OFFにより停止しました**。`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`が厳密に`true`のときだけ再有効化されますが、**本番構成（`ROCK_ENV=production`または`NODE_ENV=production`）では`true`のとき起動時エラー（W2）**になります。旧 `/assistant/suggestions` と `/assistant/apply` はハンドラが本文を読む前・ID検証前に410 `LEGACY_ASSISTANT_DISABLED`、旧カードは非表示、停止中の試行は`deal.assistant_blocked`（detailは理由固定コードのみ・本文なし）として監査されます。**1MiBを超えるリクエストは共通の本文サイズ制限がルートより先に働き、413 `PAYLOAD_TOO_LARGE`を返して監査しません（W1）。**詳細は7章末尾。
- タスク案の生成ルールはD3で `task_line_v2` に改定・PO確認済み。**D25・D31（2026-12-25）でD3〜D5の仕様を補正し、WP2でルール版v3として実装済みです**（明示期限行優先・最初の候補が不採用なら後続へ進まない・独立した日付と直前ラベルだけ除去・NFKC＋空白正規化・提案中は保存済みopenを含む・500字超の次の一手は提案しない）。D3・D5が未達なら `task.create` を初期許可から外す条件（D2）は維持し、生成時D5は実装済み、適用時D5は適用API実装時に必須です。
- **段階2aでは根拠ダイジェスト再確認（A3）を実装しない（D13・D24）**。根拠記録を追加する段階へ移し、段階2aの適用APIは根拠記録を参照する提案を拒否します。2bでは根拠記録を追加せず、将来追加する場合も根拠変更は拒否・再生成を既定とし、警告＋再確認は別途POが認めた場合だけとします（D24）。
- 実データ投入、実データの外部LLM送信、MCP、実運用のゲートは緩和していません。

## 2. 有効化（段階1・既定OFF）

1. 環境変数 `ROCK_P0_3_PROPOSALS_ENABLED=true`（前後空白・大文字小文字を含め厳密に `true`）。未設定・その他の値では提案APIは404、UIは何も表示しません。`GET /api/proposals/availability` だけは200で `{ available: false, … }` を返します。
2. 管理者が `PUT /api/proposal-control` でテナント制御を有効化します（初期状態は無効）。**生成・修正には環境変数とテナント制御の両方が必要**です。
3. 停止中（テナント制御OFF）でも、既存提案の閲覧・却下、期限切れ処理、管理者によるHTTPパージ／ローカルCLIパージは継続します。生成・修正は `409 PROPOSALS_TENANT_DISABLED` になり、拒否監査が残ります。
4. **生成・修正は、毎回 `resolveDataPolicy` で合成データ専用宣言の有効性を確認します（N11・D7）。**未設定・実データ・承認者/用途なし・期限切れの場合は `403 SYNTHETIC_ONLY_REQUIRED` と固定コードのみの拒否監査（`reason`）を記録し、生成・修正は行いません。閲覧・却下・期限切れ処理・パージは継続します。
5. **WP4/D10・D35・D41で適用専用フラグ `ROCK_P0_3_APPLY_ENABLED`（既定OFF、厳密に`true`のときだけ有効）を追加しました。**適用API `POST /api/proposals/:id/apply` は提案フラグの404ゲートの外にマウントし、認証後に次の入口検査を行います（認証済みの試行だけ固定コードの拒否監査`ai_proposal.apply`を拒否Txとは別に記録）。
   - 提案フラグOFF → `409 PROPOSALS_ENV_DISABLED`、提案フラグON・適用フラグOFF → `409 APPLY_DISABLED`（両方OFFは提案フラグを先に判定し`PROPOSALS_ENV_DISABLED`）。既存の提案APIは従来どおり提案フラグOFFで404（監査なし）。
   - 環境変数`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=true` → `409 LEGACY_ASSISTANT_ENABLED`。
   - 適用フラグONの要件は**全環境の起動検査**（`validateRuntimeConfig`）でも強制し、SSO認証モード以外・提案フラグOFF・旧フラグON・有効な合成データ専用宣言なしのいずれかなら起動エラー。本番+旧フラグの禁止（W2）は維持。**L6：本番構成（`ROCK_ENV=production`または`NODE_ENV=production`）では、他の前提が揃っていても`ROCK_P0_3_APPLY_ENABLED=true`は起動エラー**とし、2b用の別途PO承認・変更まで本番では適用機能を起動できません。
   - `Authorization: Bearer ...` → `403 API_TOKEN_NOT_ALLOWED`、SSO対話セッション（`resolveSession`が返す`authMethod`が`oidc`または`saml`、セッションID付き）以外（devヘッダー等）→ `403 SSO_SESSION_REQUIRED`。SSOミドルウェアはx-rock-userを無視し、未認証は401。
   - `Origin`ヘッダーなし（`X-Rock-CSRF: 1`で認証ミドルウェアを通過した場合）→適用入口が `403 ORIGIN_REQUIRED`。`X-Rock-CSRF: 1`だけでは適用できない（Originなし・CSRFヘッダーなしは認証ミドルウェアが先に403。L1）。**別オリジン（例：`http://evil.example`・別ポート・`null`）は認証ミドルウェアの共通CSRF検査が先に403で拒否し、応答に固定コード`ORIGIN_MISMATCH`は付きません。** `ORIGIN_MISMATCH`はミドルウェアを通過した非厳密なOrigin値（末尾スラッシュ・パス付き等）に対する適用入口の多層防御で、いずれも403です。
   - 合成データ専用宣言が無効・期限切れ等 → `403 SYNTHETIC_ONLY_REQUIRED`（毎回判定）。テナント制御がOFF・未設定 → `409 PROPOSALS_TENANT_DISABLED`。
   - 全入口検査を通過した後は、WP5の原子適用パイプライン（6. 適用API）へ進みます。WP4単独時点の仮実装 `409 APPLY_NOT_IMPLEMENTED` はWP5で置き換え済みです。
6. **適用API `POST /api/proposals/:id/apply`（WP5・2026-12-25実装済み）**：bodyは `{ idempotencyKey: string }` のみ（trim後1〜200文字、それ以外のキー・`acknowledgeEvidenceDigest`・値の上書きは422 `INVALID_VALUE`）。処理順は、入口検査→トランザクション内の制御行`FOR SHARE`（停止中は既存適用の再送も409 `PROPOSALS_TENANT_DISABLED`、D30）→提案行`FOR UPDATE`（作成者本人・対象商談の可視性/未アーカイブ。見えなければ404）→既存の適用記録確認→期限（`clock_timestamp()`で判定し、期限切れは`expired`・保持期限・監査をコミットして410 `PROPOSAL_EXPIRED`）→進行中ステージ・AccessKit権限（403 `NO_GRANT`。D32・値検証・競合判定より前に判定し、権限のない利用者で提案を`conflict`終端化しない）→D32（`generator.ruleVersion === 3`かつ全`ruleIds`が`_v3`。不一致は409 `UNSUPPORTED_RULE_VERSION`で提案は`open`のまま）→根拠の許可キー（`inputSha256`・`inputChars`・`sourceDealVersion`・`inheritedFromProposalId`・`originalEvidenceDigest`・`basis`のみ。それ以外は422 `INVALID_EVIDENCE`）→値のallow-list・型・長さ・日付の再検証→商談行`FOR UPDATE`→版/値CAS（`next_step`は共通正規化、期限は実日付）・D5（商談ロック後に同名未完了タスクをNFKC＋空白正規化で確認）→`updateDealInTx`または`createTaskInTx`→適用記録INSERT→提案を`applied`へ（`applied_at=now()`・`applied_by`必須）→成功監査`ai_proposal.applied`。競合・D5・期限日の過去日・受注/失注等は、業務データを変えずに提案を`conflict`・保持期限・監査`ai_proposal.conflict`へ同一Txで確定し、409 `conflict`を返します（監査書込み失敗時は全体ロールバック）。
   - **冪等性**：同じ提案・同じ冪等キーの再送は、現在の可視性・権限を再検証したうえで保存済みの適用結果を200で返し（`idempotentReplay:true`）、業務データ・`deal_event`・outbox・適用記録・監査を増やしません。同じ提案・別キーは409 `PROPOSAL_ALREADY_APPLIED`、別の提案に使用済みのキーは409 `IDEMPOTENCY_KEY_CONFLICT`。並行再送でも適用記録・タスク・成功監査は各1件です。
   - **成功レスポンス（200）**：`{ applied:true, status:'applied', proposalId, effectKind, appliedAt, appliedBy, resultVersion, resultRef, result, idempotentReplay, proposal }`。`deal.update`は`resultVersion`が更新後商談版、`task.create`は`resultRef`が作成タスクID（`resultVersion:null`）。`result`と適用監査にはID・版・状態だけを入れ、値・本文を含めません。
   - **失敗時監査**：入口拒否・権限不足・422・409・410は、拒否理由の固定コードだけを `ai_proposal.apply`（outcome `denied`、`detail:{reason}`）へ別Txでbest-effort記録します。`conflict`/`expired`の状態遷移監査は同一Txで確実に記録します。**DBのデッドロック・直列化失敗・ロック/ステートメントタイムアウト（SQLSTATE `40P01`・`40001`・`55P03`・`57014`）は503 `APPLY_RETRY_REQUIRED`と拒否監査（`reason:'APPLY_RETRY_REQUIRED'`）を返し、全変更をロールバックして再試行可能にします（L2）。**

### 管理者向けAPI・ローカルCLI

| 入口 | 内容 |
|---|---|
| `GET /api/proposal-control` | テナント制御の状態（管理者のみ。非管理者は403 `NOT_ADMIN` と拒否監査）。`{ enabled, updatedAt, reasonCode, stopKind, stoppedAt, stoppedBy, incidentRef }` を返す。`stopKind`は`normal`／`incident`（稼働中は`null`） |
| `PUT /api/proposal-control` | 通常の停止・再開は `{ enabled: boolean, reasonCode?: string }`（状態を変える停止・再開には`reasonCode`必須。初回の有効化・通常停止・通常再開）。**WP3/D14・D28・D33・D36・D42**：停止時は`stopKind: 'normal' \| 'incident'`（省略時は`normal`）。事故停止は番号なしで即時可。**事故停止から通常停止への変更・通常停止への格下げは409 `INCIDENT_DOWNGRADE_NOT_ALLOWED`**（同じ管理者による事故停止の再送は冪等）。事故停止の再開は`{ enabled: true, reasonCode, incidentRef: 'PO-INC-YYYYMMDD-NN', ledgerAcknowledged: true }`が必要。停止した管理者と同じアカウントは403 `INCIDENT_RESUME_DIFFERENT_ADMIN_REQUIRED`、台帳確認未入力は422 `LEDGER_ACKNOWLEDGEMENT_REQUIRED`、番号なしは422 `INCIDENT_APPROVAL_REQUIRED`、形式・実在日・未来日でないJST日付・01〜99の不正は422 `INVALID_APPROVAL_REF`、使用済み番号は409 `INCIDENT_REF_ALREADY_USED`（状態不変）。使用番号は`rock.ai_proposal_incident_ref`へ同一Txで追記し再利用不可（PK重複・トリガー・FK、DBトリガーでも事故停止の格下げと台帳未記録の再開を拒否）。監査 `ai_proposal.control_enabled` / `control_disabled` は同一Txで記録し、detailに`reasonCode`と必要に応じ`stopKind`/`incidentRef`を含める（本文・承認者名は含めない）。**システムが確認できるのはアカウントの別・番号・台帳確認の入力有無であり、自然人として別人かどうかと実際の台帳照合はPOの指名・運用で担保する（D36・D33）。** |
| `POST /api/proposals/purge` | body `{ confirm: true }`。管理者HTTPセッションのみ。`{ expired, purged }` を返す。監査 `ai_proposal.expired` / `ai_proposal.purged`。冪等 |
| `pnpm --filter @rock/server proposals:purge -- --tenant-id <テナントUUID> --actor-id <管理者UUID>` | **F6で追加したローカル専用CLI**。HTTP・管理者セッション不要。最小権限のアプリロール＋テナントRLSで動作し、指定actorがそのテナントの管理者であることを検証。テナント制御OFFでも実行可。標準出力に `{ tenantId, actorId, expired, purged }` をJSONで出す。監査actor_idは指定管理者。日次運用はホストのcron等から実行し、結果を記録する（自動監視・アラートは2b前） |

環境変数 `ROCK_P0_3_PROPOSALS_ENABLED` がOFFのときはHTTPの管理者APIも404です。ローカルCLIはHTTPフラグに依存せず保持期限処理を実行できます。

## 3. 提供API（通常のログイン必須）

| メソッド・パス | 内容 |
|---|---|
| `GET /api/proposals/availability` | `{ available, tenantEnabled, syntheticDeclarationValid, applyEnabled, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 }`（L4対応で旧`stage:'preview-only'`は撤去）。`syntheticDeclarationValid`は合成データ専用宣言が現在有効か（R8・N11）、`applyEnabled`は適用専用フラグがONか（WP7 UIが適用ボタンを事前無効化） |
| `GET /api/deals/:id/proposals` | 自分が作成した提案一覧（最大50件、作成日時降順）。対象商談が見えない・アーカイブ済みは404。他作成者の提案は返さない。レスポンスは `{ dealId, version, currentValues: { next_step, next_step_due_date }, proposals }`。**`currentValues` はこの一覧を読み取った時点の商談の値**（F2） |
| `POST /api/deals/:id/proposals` | body `{ text: string, replaceRevisionIds?: string[] }`（textはtrim後1〜5000文字、replaceRevisionIdsは重複なしUUID最大2件）。ルールv3で抽出し最大2件（`deal.update`・`task.create` 各1件）を保存。**人間修正版がopenで残る場合は、内容が同じでも409 `HUMAN_REVISION_EXISTS`**（全体不変・日次回数非消費。`details.conflictingRevisionIds`に対象IDを返す）。確認後、画面で見た修正版IDを `replaceRevisionIds` に付けて再要求する（UUIDは小文字正規化）。合成データ宣言が無効なら403 `SYNTHETIC_ONLY_REQUIRED`。201で `{ result: { created, replaced, unchanged }, openProposals }` |
| `GET /api/proposals/:id` | 自分の提案のみ。対象商談が現在見えない・アーカイブ済みなら404 |
| `POST /api/proposals/:id/reject` | body `{}`。自分の `open` 提案を `rejected`（`decisionReasonCode: HUMAN_REJECTED`）へ。期限切れは同一Txで `expired` にしてから410 `PROPOSAL_EXPIRED` を返す（監査は残る） |
| `POST /api/proposals/:id/revision` | body `{ proposedValues }`。元提案と同一の項目集合だけを受け付け、allow-list・型・日付を再検証。修正版を子提案として保存し、元提案を `superseded` にする。合成データ宣言が無効なら403 `SYNTHETIC_ONLY_REQUIRED` |

**WP4・WP5で `POST /api/proposals/:id/apply` を実装済みです。** 入口検査（フラグ・SSO・Origin・旧経路・合成データ宣言・テナント停止）通過後、WP5の原子的適用パイプラインが実行されます。APIエラーは `{ error, code }` で、UIは `code` を保持します。

### ProposalDto

`{ id, dealId, effectKind, originKind: 'rule', status, decisionReasonCode, baseVersion, fieldNames, baseValues, proposedValues, reasons, derivedFromId, humanEditedFields, expiresAt, createdAt, updatedAt, payloadPurgedAt, isExpired }`

- `status`：`open` / `applied` / `rejected` / `expired` / `conflict` / `superseded`。生成・修正等で作れるのは `open`・`rejected`・`expired`・`superseded`、WP5の原子的適用APIが `applied`・`conflict`・`expired` を操作時に確定します。
- `baseValues` は**生成時点の基準値**であり、現在の商談値ではありません。UIは一覧の `currentValues` を「現在値」、`baseValues` を「生成時の値」として別列で表示します。
- `proposedValues` の項目は `next_step`・`next_step_due_date`・`title`・`kind`・`priority`・`due_date` のallow-listのみ。金額・ステージ・`close_date`・`lost_reason`・`notes`・`management_note`・カスタム項目等は含まれません。
- パージ後は `baseValues`・`proposedValues` が `null`、`payloadPurgedAt` が設定されます。UIは生成時の値・提案値・理由を表示せず「パージ済み」と表示します。
- `isExpired` は `open` かつ期限超過ならtrue。管理パージ、却下、修正時にDB状態が `expired` になります。

## 4. ルール生成v3（決定的、LLM・外部送信なし）

入力：対象商談の現在の許可フィールド（次回の一手・期限・version）＋利用者が画面で貼り付けたテキスト。外部AI・埋め込み・ネットワーク呼び出しはありません。2026-12-25のWP2で**ルールバージョン3（`PROPOSAL_RULE_VERSION=3`）**へ更新しました。v1・v2の定型理由ラベルは既存提案の表示用に残しています。

| ルールID | 対象 | 抽出 |
|---|---|---|
| `next_step_line_v3` | `deal.update.next_step` | NFKC正規化後の行頭 `次回:`／`次の一手:`／`next:`／`next step:`／`アクション:`／`宿題:`／`todo:`（全角コロン可。ハイフン区切りは前後空白必須）の最初の行。trim後1文字以上**500文字以内**（501文字以上は切り詰めず提案しない）。現在値とNFKC＋連続空白1つ＋前後trimで同じなら提案しない。`Next-generation`等や`TODO-リスト`は誤認しない（v3・R11・R12） |
| `next_step_due_date_v3` | `deal.update.next_step_due_date` | **明示期限行は`次の一手期限:`／`次回期限:`を優先し、汎用`期限:`は固有ラベルの行も`タスク:`行もない場合だけ採用する（D4・D25・D31・D39）。**いずれも最初の1行だけを判定し、不採用でも後続行・次の一手行へ移らない。明示期限行がなければ採用した次の一手の行だけを見る。ただし`next_step`が500字を超える行は期限の参照元にもしない（R5）。その行の日付らしい表記を出現順に抽出し、**最初の候補だけ**を判定。実在する西暦4桁の日付、`M月D日`（年なしは従来の31日超で翌年扱い）、今日・本日・明日・あした・明後日を対象とし、**変換できた日付で、今日以降・「の」が直後に続かず・現在値と同じでない**場合だけ採用。過去日、無効日（`2027-02-30`等）、和暦（`令和9年…`・`R9.1.20`等）、1〜3桁年（`26年…`・`27/1/20`等）、年が離れた月日（`来年の12月28日`・`2026年(令和8年)3月1日`・`2026年の1月20日`等）、`M/D`（`1/20`）・日のない月日（`1月20`）は変換せず不採用とし、**後続の日付候補へ進まない**。今日・明日等の相対語は語境界を確認し、`明日香`等の固有名詞内では日付にしない（R3）。`見積有効期限:`等の複合ラベル、本文・他行の日付は採用しない。`null`解除はしない |
| `task_line_v3` | `task.create`（`title`・`kind`・`priority`・任意の`due_date`） | 行頭 `タスク:`／`task:` で始まる最初の行（`タスク [電話]:`等の空白許容、`次回:`等とは別。ハイフン区切りは前後空白必須で`task-force:`は対象外）。**種別は `タスク[電話]:` 等の明示表記だけを採用**（電話/コール/call→`call`、訪問/会議/打合せ/打ち合わせ/meeting→`meeting`、メール/email→`email`、ToDo/todo/タスク・未指定→`todo`）。`constructor`等の未知表記も安全に`todo`（`Object.hasOwn`）。**優先度は `【至急】` または `優先度:高` の明示表記だけ `high`**、それ以外は`normal`。期限は同じ行の日付候補のうち**最初の候補だけ**を同じ規則で判定。**タイトルから除くのは、採用した日付が独立している場合（両側が行頭・行末・空白・括弧・読点）だけ**で、直前の独立した`期限:`等のラベルもまとめて除く。`見積有効期限:`のような複合ラベルは期限として採用せず、日付も除去しない（R12）。曜日の`(水)`・`(水曜)`・`(水曜日)`・`(水・祝)`等は日付の一部。`2027-01-20(水)までに見積送付`のように付随語が続く場合は日付を残し、`2027-01-15までに見積書を送る`を「までに…」に壊さない。`の`が続く日付は期限にせず、タイトルも変えない。優先度表記は除去。150字超は切り詰めず提案しない。タイトルが現在または提案中の次の一手と一致すれば提案しない（下記D5）。相対日付の解釈は追加しない |

- **比較の正規化（D25・N5）**：タスク名・次の一手の重複判定は、NFKC→連続空白を半角1つ→前後trimの共通関数 `normalizeComparableText` で行います。空白の完全除去・大文字小文字変換はしません。
- **次の一手とタスクの重複（D3・D25）**：今回の生成で次の一手を提案するならその値と、提案しないなら現在の次の一手および保存済みで期限内の`open`な`deal.update`提案の`next_step`と比較し、一致するタスク案を出しません。
- **既存の未完了タスクとの重複（D5・生成時）**：同じ商談・本人の未完了（`open`かつ未アーカイブ）タスク名を取得し、同じ `normalizeComparableText` で比較します。全角/半角・連続空白違いも同名として扱い、`task.create`を提案しません。完了済み・キャンセル済み・アーカイブ済みは妨げません。**適用時の同じ検査（409 `conflict`）はWP5で実装済みです。**
- テキストに金額・ステージ・完了予定日・失注理由等が書かれていても、生成器はそれらを一切提案しません。
- 理由は固定の定型文だけ（`PROPOSAL_RULE_REASONS`）。貼付文の引用は含めません。
- 生成後は余分なキーやno-opを保存前に再検証します（`validateProposalValues`）。
- 生成できる提案は1回の操作で最大2件（`deal.update`・`task.create` 各1件）。同じ作成者・対象商談・`effect_kind`の`open`はDBの部分一意索引で1件に制限されます。
- 生成操作は1利用者1日50回まで（JST日付区切り、`ai_proposal.generated`監査イベントで数える）。人間修正は回数に含めません。上限到達時は429 `GENERATION_LIMIT_REACHED`。

### 保存する情報（値・本文の扱い）

- **保存しない**：貼付テキストの全文・理由引用、議事録本文、活動メモ本文、Contact／Leadレコード、構造化連絡先、管理メモ、変更履歴、カスタム項目、添付、プロンプト。
- **保存する**：`base_values`（生成時点の対象項目値）、`proposed_values`（提案値）、`evidence`（生成提案は`inputSha256`・`inputChars`・`sourceDealVersion`のみ。人間修正版は元提案の根拠を引き継ぎ、`inheritedFromProposalId`・`originalEvidenceDigest`・`basis`を追加）、`field_names`、`generator`（`ruleSet`, `ruleVersion`, `inputKinds`, `ruleIds`）、`origin_kind='rule'`、状態、期限、作成者・日時。ハッシュは `evidence` にだけ置き、`generator` には置きません。
- **`origin_kind='agent'` との分離（移行 `050` / `052`・ADR-0008 段階2・3）**：AI 担当者が `/api/agent/v1/drafts` で保存した下書きは `origin_kind='agent'`・`ai_worker_id` 必須（AI 作成行は `created_by IS NULL`、人間修正版は `created_by`・`derived_from_id` とも非 NULL）として格納します。部分一意索引は `rule`（`tenant_id, created_by, target_id, effect_kind`）と `agent`（`tenant_id, target_id, effect_kind`）に分離し、DB トリガーで親子間の対象・基準版・期限・AI 担当者・根拠メタデータ一致と `ai_worker_id` の不変性を強制します。`rule` の一覧・生成・詳細・修正・却下・適用・重複確認の各クエリはすべて `origin_kind = 'rule'` を必須条件としており、人が修正した `agent` 行が `rule` 側へ混入することはありません。段階3（移行 `052`）では商談担当者本人専用の確認/修正/却下/確定 UI と API（`GET /api/agent-drafts/counts`・`GET /api/deals/:id/agent-drafts`・既存 `/api/proposals/:id*` の `agent` 分岐）、事故停止時の確定/修正ブロック、専用履歴種別 `ai_draft`（指紋対象外）、および突合/調査 CLI 対応を追加しました。`purgeProposals` はペイロード消去時に紐づく `rock.ai_worker_idempotency` と期限切れの `rock.ai_worker_context` も同時に削除します。
- **注意**：提案値（`next_step`やタスクの`title`等）には、貼付テキストの一部がそのまま含まれる場合があります。画面にその旨と「実際の顧客情報は貼り付けないでください」を表示します。
- 自由記述内の氏名等は完全排除を保証できません。段階1では貼付全文を保存しないこと、保持期間・閲覧権限・削除で残余リスクを管理します。
- **段階2aの根拠（D13）**：貼付テキストのハッシュと商談の値のみを根拠とし、議事録・活動メモは根拠に追加しません。根拠ダイジェスト再確認・`acknowledgeEvidenceDigest`・`stale_evidence_applied`は段階2aでは実装しません。

## 5. ライフサイクルと再生成・修正版

- **同一内容の再生成**：正規化した提案値・基準値・基準版・根拠・生成器が既存 `open` と同一なら、既存 `open` をそのまま返します（新規保存・監査追加・有効期限延長なし）。
- **内容が異なる再生成**：同一Txで既存 `open` を `rejected`（`decision_reason_code='REGENERATED'`、保持期限は終端から30日）にし、新しい `open` を作成します。`superseded` は使いません。**人間修正版が`open`の場合は、値が同じでも利用者の確認が必要です（F7）。**
  - **F7 人間修正版の保護（2026-12-25実装済み）**：対象効果種別に内容の異なる人間修正版（`derived_from_id`ありまたは`human_edited_fields`が非空）が`open`で存在する場合、書き込み・期限切れ処理・日次回数カウント（`ai_proposal.generated`）の前に **409 `HUMAN_REVISION_EXISTS`** を返します。全体が変更されず、日次回数も消費しません。確認後の再生成リクエストに、画面で見た修正版IDを `replaceRevisionIds`（UUID最大2件・重複不可）として付け、その版だけを `rejected(REGENERATED)` にして新しいルール提案を作成します。その間に別の修正版が作られていればIDが一致せず再び409になります。置換時の `ai_proposal.rejected` 監査detailには `decisionReasonCode: 'REGENERATED'` と累積 `humanEditedFields`（項目名のみ）を記録します。
- **人間修正版**：元の `open` 提案と同じ項目集合だけを編集できます。`derived_from_id` 付きの子提案を `open` で作成し、元提案を `superseded` にします。基準版・基準値・有効期限は元提案から継承し、**期限は延長しません**。
  - **累積の修正項目（F3）**：`human_edited_fields` は系譜全体で人間が変更した項目の累積和です。修正版をさらに修正しても、直前の親の修正項目を引き継ぎ、今回変更した項目を加えます。
  - **基準値と同じ値の拒否（F4）**：修正版の各項目は基準値と異なる必要があります。基準値と同じ値が含まれる修正は422 `INVALID_VALUE`で拒否し、変化のない提案を作りません。
  - 根拠には元提案IDと元根拠のダイジェストを付け「元提案の根拠（人間が値を修正）」として扱います。
- **却下**：`rejected(HUMAN_REJECTED)`。取り下げ専用状態は設けません。
- **期限切れ**：`expires_at`（生成から7日）を過ぎた `open` は、操作時に `expired` へ遷移（同一Txで監査・保持期限設定）するか、管理パージ／ローカルCLIで遷移します。判定はDBの `clock_timestamp()`。
- **保持**：未適用の終端（却下・期限切れ・競合）は終端確定/期限から30日後に、`base_values`・`proposed_values`・`evidence` をNULL化。適用済みは適用から90日後（`applied`はWP5の適用APIで作成）。`superseded`は系譜の末端の期限に従い同時にパージします。`retention_until`は終端遷移時に必須です。
- **DB強制**：`rock.ai_change_proposal` は削除・切り詰め禁止、不変列の変更禁止、許可された状態遷移のみ、ペイロードはパージ時のNULL化だけ許可。**021 CHECK（`ai_change_proposal_applied_actor_time_check`）がINSERT・UPDATE共通で`applied`⇔`applied_at`・`applied_by`の対応を強制**します。**DBとAPIの保証範囲**：DBが保証するのは終端不変、適用状態と実行者/日時の対応、事故参照番号の追記専用性・一意性・制御行との参照整合です。**停止者と別の管理者アカウントであること、事故番号が実際のPO台帳に記載され訓練ではないこと、番号の利用履歴の運用確認はAPI・運用が保証し、DBだけでは保証しません。**`rock.ai_proposal_apply` は追記専用。RLSは3表とも明示的に有効化。`rock_app` は提案表のDELETE/TRUNCATE不可、適用表はSELECT/INSERTのみ、制御表はDELETE不可。

## 6. 監査（同一Tx、値・本文なし）

記録イベント：`ai_proposal.generated`（生成操作、日次上限カウント用）・`created`・`rejected`（`HUMAN_REJECTED`／`REGENERATED`）・`expired`・`revised`・`superseded`・`purged`・`control_enabled`／`control_disabled`。

- **拒否監査（F5・N11・2026-12-25追加）**：生成・修正での権限不足（`NO_GRANT`）、テナント停止中（`PROPOSALS_TENANT_DISABLED`）、合成データ専用宣言が無効・期限切れ等（`SYNTHETIC_ONLY_REQUIRED`）は、別Txで `ai_proposal.generate`／`ai_proposal.revise` の拒否監査を記録します。detailは `{ reason: 'NO_GRANT' }` 等の固定コードのみです。
- **生成監査の対象（N10・2026-12-25修正済み）**：`ai_proposal.generated` は `object_type='deal'`・`object_id=商談ID` で記録します（日次回数はこの監査イベントで数えます）。
- 管理系拒否は `control_view`／`control_update`／`purge` 等の固定コードです。`ai_proposal.apply` の拒否監査（認証済み試行、`detail: { reason: 固定コード }` のみ）はWP4・WP5で実装済みです。
- detailの許可キーは `effectKind`・`fields`（項目名のみ）・`originKind`・`result`・`decisionReasonCode`・`derivedFromId`・`humanEditedFields`・`reasonCode`・`reason` 等の固定値に限り、提案値・基準値・本文・引用・上書き前の値は入れません。成功・状態遷移の監査は状態更新と同一Txで、失敗時は全体ロールバックします。

## 7. UI（WP7適用UIを含む）

- 商談詳細ドロワー内の専用カード「保存済み提案（確認・適用）」として、商談・タスク等と視覚的に区別して表示します（旧「議事録から更新案」カードはD6・WP1で非表示）。
- **WP7（2026-12-25実装済み）**：カードに明示的な「適用」ボタンを追加。①未保存の貼付テキスト・修正版エディタ・適用確認がある間は適用不可（N12としてDealDrawerの未保存終了確認にも反映）、②テナント停止中・合成データ宣言無効・適用専用フラグOFF・処理中は適用不可（理由を表示）、③「適用」押下後は確認ダイアログを表示し、「やめる」を初期フォーカス、「この内容で適用する」を明示的に押した場合だけ `POST /api/proposals/:id/apply` を呼ぶ。④冪等キーは確認開始時に生成して確認中保持し、再試行・二重送信でも同じキーを使う。⑤成功後は「提案を適用しました。」と一覧を再読込し、既存の版変更検知で現在値を更新。⑥`PROPOSAL_ALREADY_APPLIED`・`conflict`・期限切れ・旧ルール版などはエラーを表示して一覧を再読込し、適用不可の確定した提案はボタンが消える。⑦停止・宣言エラー時はavailabilityを再取得し、停止バナーに「停止・再開の状態を再確認」ボタンを追加（R9）。再生成確認は`key`更新で再409時に「やめる」へ再フォーカス（R10の一部）。⑧カード下に旧ルール版・D5同名タスク・版競合の注意を表示。
- 環境変数OFFではUIは何も描画しません。環境変数ONでテナント制御OFFのときは、停止中メッセージを表示し、生成・修正を無効化します（閲覧・却下は可能）。
- 入力欄には保存しない範囲・提案値に貼付文が入り得る旨・実顧客情報を貼らない注意・合成データ専用・1回最大2件／1日50回を表示します。
- **入力ガイド（D3・D4・F8）**：タスクは `タスク[電話]: …` のように種別を明示すること、優先度は `【至急】` または `優先度:高` のときだけ高くなること、日付は年付きの日付・`M月D日`・「今日・明日」等を解釈し、和暦・2桁年・「1/20」や年の離れた月日等は解釈しないこと、最初の日付候補が過去日・無効日等なら期限を提案しないことを表示します（画面文言と一致）。入力例も解釈可能な形式へ更新済みです（D31・D39・WP2追補）。
- **値の表示（F2）**：表の列は「項目」「現在値」「生成時の値」「提案値（人間修正版は修正後保存値）」。現在値は一覧取得時点の商談値（`currentValues`）、生成時の値は生成時スナップショット（`baseValues`）です。商談のversionが変わったら現在値を再取得します。タスク作成提案は現在値／生成時の値を「（新規タスク）」と表示します。
- 表示：種別・状態・人間修正版/パージ済みバッジ、作成日時・有効期限、対象版・生成元、定型理由、累積の修正項目・元提案ID、パージ済みは値・理由を非表示。
- 操作：提案を作成、再生成（入力中のテキストで同じ生成APIを呼ぶ）、却下、修正版エディタ（項目追加・削除不可、全キーを送信）、**明示確認後の適用（WP7）**。適用は提案カードの「適用」→確認ダイアログの「この内容で適用する」の明示操作でのみ実行し、確認中は他の操作を無効化します。送信中は二重操作を無効化します。
- **F7の確認UI（2026-12-25実装済み、WP2追補でR7対応）**：再生成で409 `HUMAN_REVISION_EXISTS`を受けたら最新一覧を再取得し、レスポンスの`details.conflictingRevisionIds`に含まれる置換対象の人間修正版だけ（効果種別・修正項目・提案値の概要）を表示して確認します。ボタンは「やめる」を初期フォーカスにし（初期選択）、確認した場合だけ画面に表示した修正版IDを `replaceRevisionIds` に付けて再生成します。確認後にも別の修正版へ変わっていれば再び409となり、最新の版を表示して再確認します（確認欄のkeyを更新して初期フォーカスを戻す）。入力文を変更すると確認は破棄されます。
- **合成データ宣言の事前表示（R8・2026-12-25 WP2追補実装済み）**：availabilityの`syntheticDeclarationValid`が偽の間は、画面で生成・修正を事前に無効化し、閲覧・却下は継続できる旨を表示します。送信中に宣言が無効になった場合（403 `SYNTHETIC_ONLY_REQUIRED`）もavailabilityを再取得します。
- **N6の警告・再取得（2026-12-25実装済み）**：停止エラー（`PROPOSALS_TENANT_DISABLED`）を受けたら利用可否APIを再取得し、停止表示・入力無効化へ切り替えます。商談の版が変わったら通知を表示して現在値を再読み込みし、`deal.update`の生成時の版が現在の版と異なる提案カードには版不一致の警告を表示します。「次の一手」だけの提案では現在の次の一手期限も表示します。
- **提案機能の停止・再開（D42・WP3・実装済み）**：管理画面「設定・管理 > AI・モデル > 提案機能の停止・再開」（`ProposalControlPanel`）で、現在状態（稼働中／通常停止中／事故停止中）、停止者ID、使用済みPO承認番号を確認し、理由コード付きで通常停止・事故停止・通常停止へのエスカレーション・通常再開ができます。事故停止中の再開欄では、別の指名管理者向けにPO承認番号・台帳確認チェック・理由コードを入力します。環境フラグ`ROCK_P0_3_PROPOSALS_ENABLED`がOFFで制御APIが404の場合は、その旨を表示します（フラグをOFFにすると本画面もAPIも使えなくなるため、停止状態を残す場合は先に操作するかHTTP APIを使う）。
- **旧議事録アシスタント（D6・WP1・実装済み）**：環境変数 `ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`（厳密に`true`のときだけ有効、未設定・`1`・`TRUE`・`true `等は無効、既定OFF）で両旧APIを停止します。状態は `GET /api/assistant/status` が `{ enabled }` を返し、新提案のavailability/control APIとは独立です。UIの旧カードは状態確認まで非表示（取得失敗時も非表示）です。停止中の旧APIは、認証後に**本文を読む前・ID検証前**に410 `LEGACY_ASSISTANT_DISABLED`を直接返し（全体エラー処理は`code`を落とすため直接応答）、別Txで `deal.assistant_blocked` の拒否監査を記録します。detailは `{ reason: 'LEGACY_ASSISTANT_DISABLED' }` のみで貼付本文・値を含めず、無効なUUIDはobject_idに保存しません。既存の旧機能テストはフラグを`true`にして維持し、停止テストを追加しました。**WP1追補（2026-12-25実装済み）**：1MiB超は共通の本文サイズ制限が先に働き `413 PAYLOAD_TOO_LARGE`（監査なし）。本番構成で旧フラグが厳密に`true`なら起動時エラー。旧カードを「既存の」と案内する文は削除。ロールバックは**WP1を含む版の範囲**で、G2では戻せる最古の版を`bcf91b7`以降とします（それより前へ戻すと旧経路が復活するため禁止）。旧経路ON環境で新適用を拒否する処理はWP4の判定・起動時エラー、WP5の適用APIで追加します。

## 8. 実装ファイル

- `packages/db/migrations/019_ai_change_proposal.sql` — 3表、RLS、権限、部分一意索引、CHECK、不変性・追記専用トリガー
- `packages/db/migrations/021_ai_proposal_applied_check.sql` — M3：`applied`なら`applied_at`・`applied_by`必須、非`applied`なら両方NULLをINSERT・UPDATE共通のCHECK制約で強制
- `packages/db/migrations/020_ai_proposal_stop_and_apply_guards.sql` — WP3：`ai_change_proposal.applied_by`追加、適用済みの`applied_at`/`applied_by`必須・非適用時はNULL、終端後の`decided_by`/`decided_at`/`applied_at`/`applied_by`/`retention_until`/`decision_reason_code`不変（ペイロードのNULL化と`updated_at`更新はパージ遷移のみ許可）、`ai_proposal_control`へ`stop_kind`/`stopped_at`/`stopped_by`/`incident_ref`追加、追記専用の`ai_proposal_incident_ref`（RLS・`rock_app`はSELECT/INSERTのみ・更新/削除/TRUNCATE拒否）、事故停止の格下げと台帳未記録の再開を拒否する制御トリガー
- `apps/server/src/proposal-rules.ts` — ルールv3（`task_line_v3`・`next_step_due_date_v3`・`next_step_line_v3`、位置付き日付候補、年の離れた月日・未変換候補・相対語境界、独立日付のみのタイトル整形、`normalizeComparableText`）、v1/v2理由ラベル、静的理由、値検証、正規化JSON・ハッシュ
- `apps/server/src/modules/proposals.ts` — 生成・一覧（`currentValues`）・詳細・却下・再生成（F7 `HUMAN_REVISION_EXISTS`・`replaceRevisionIds`）・修正版（累積修正項目・基準値同一拒否）・テナント制御・パージ・拒否監査・合成データ宣言ゲート（N11）
- `apps/server/src/proposal-purge-cli.ts` — F6ローカル専用パージCLI（`proposals:purge`スクリプト）。WP6/N4・N8：`ROCK_DB`必須（既定DBへ接続しない）、出力に`db`・`executedAt`を含め、`u.active`の管理者だけを許す。
- `apps/server/src/proposal-investigate-cli.ts` — WP6/D26・D34 読み取り専用調査CLI（`proposals:investigate`。`--tenant-id --requested-by --approval-ref PO-INV-YYYYMMDD-NN --target-id --expires-at`。**N2：出力はADR 2.10に従い、提案値・基準値・適用記録・対象2項目（`next_step`・`next_step_due_date`）の現在値 `currentValues`・関連履歴 `historyEvents`（適用者/適用時刻が一致する`next_step`のIDと種別のみ）・監査ID `auditEventIds`・作成タスクIDに限定し、金額・上長メモ・連絡先・失注理由・カスタム項目・履歴の旧新値・全商談行を選択/出力しません。提案出力からもevidence/generatorの生列を除外**）。期限は未来かつ最長72h、有効な申請者のみ、閲覧監査`ai_proposal.investigation_viewed`を別Txで先にコミットしてから値を返す。監査detailは承認番号・期限のみ。**N4：UUID引数は入口で小文字正規化**。
- `apps/server/src/proposal-reconcile-cli.ts` — WP6 突合CLI（`proposals:reconcile --tenant-id ...`、読み取り専用。適用済み提案と適用記録・結果・イベント・タスク・成功監査の不一致を固定コードで列挙し、**`discrepancies`（error）**があれば`ok:false`・終了コード2。**`infos`はタスク名変更・タスク付け替え・アーカイブ等の正当な事後編集で、終了コード0**。**N3：全クエリを単一のrepeatable-read読み取り専用トランザクションで実行し、稼働中適用の途中状態で誤検知しない**）
- `apps/web/src/ui/ProposalPanel.tsx`、`apps/web/src/views/DealDrawer.tsx` — WP7適用UI（明示ボタン・確認ダイアログ・冪等キー保持・未保存時無効化・N12・R9状態再確認・R10フォーカス）
- `apps/server/src/modules/proposals.ts` — WP5：`applyProposal`（原子的適用・冪等性・CAS・D5・D32・D13・競合/期限の状態遷移）、`updateDealInTx`/`createTaskInTx`を既存業務コマンドから切り出して同一Txで再利用（通常の`updateDeal`/`createTask`も同じ内部入口を呼ぶ）。
- `apps/server/src/modules/tasks.ts`、`apps/server/src/usecases.ts` — `createTaskInTx`・`updateDealInTx`の内部入口抽出（`STALE_DEAL_VERSION`固定コード付与を含む）。
- `apps/server/src/proposal-apply-entry.ts`、`apps/server/src/features.ts`、`apps/server/src/runtime-config.ts`、`apps/server/src/request-auth.ts`、`apps/server/src/access.ts` — WP4/D10・D35・D41：`ROCK_P0_3_APPLY_ENABLED`、全環境の適用フラグ起動検査、適用入口の固定コード拒否と拒否監査、`resolveSession`の認証方式・セッションID受け渡し、dev/APIトークン拒否、厳密なOrigin確認
- `apps/server/src/features.ts`、`apps/server/src/runtime-config.ts` — `ROCK_P0_3_PROPOSALS_ENABLED`、`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`（既定OFF、本番ONは起動エラー）、`apps/server/src/app.ts`の本文サイズ上限413
- `apps/web/src/ui/ProposalPanel.tsx`、`apps/web/src/views/DealDrawer.tsx`、`apps/web/src/lib/api.ts` — プレビューUI・現在値/生成時値の分離・エラーcode保持・旧アシスタント初期選択なし・WP1旧カードの状態確認まで非表示・F7確認UI・N6警告/停止時再取得
- `apps/web/src/views/ProposalControlPanel.tsx`、`apps/web/src/views/Settings.tsx` — WP3/D42 管理者用の提案機能の停止・再開最小画面
- `apps/server/src/modules/proposals.ts` — WP3：制御APIの停止区分・事故台帳検証、修正版のロック順序を制御行`FOR SHARE`→提案`FOR UPDATE`へ変更（見えない提案は停止中も404を優先）、パージの全件ロックを`order by id`で固定（F9）
- `apps/server/src/modules/assistant.ts`、`apps/server/src/features.ts`、`apps/server/test/assistant.test.ts` — WP1（旧アシスタント停止、フラグ、410固定コード、拒否監査、状態API、停止テスト）
- テスト：`packages/db/test/proposals.test.ts`、`apps/server/test/proposals.test.ts`

## 9. 検証（2026-12-27 更新）

- `pnpm typecheck`（server / web / db）— 成功
- `pnpm --filter @rock/db test` — DB 12件（019の権限・RLS・制約・トリガー、020の終端不変・applied必須・事故台帳追記専用/RLS・格下げ拒否、021のapplied CHECK・rock_app不正INSERT拒否を含む）全合格
- `pnpm --filter @rock/server test` — 全273件合格（提案APIテスト13件（`stage` 不在確認を含む）・WP4適用入口テスト1件・WP5適用テスト13件（L2のデッドロック/タイムアウト503固定コード・拒否監査、L5/H1/M1の不正データ・不正基準日付・基準項目集合不一致422/非終端化、担当替え後の初回適用・再送拒否（`deal.update`・`task.create`、担当替え後スナップショット比較）、実ハンドラと `pg_blocking_pids` 待機確認による適用vs却下/修正版/期限切れパージ両勝敗順序と未期限切れパージ並行の検証を含む）・WP6 CLIテスト6件・外部AI送信WebUIトグル統合テスト4件・data-policy単体テスト6件、その他既存テスト）。WP5はdeal.update/task.createの原子的適用、イベント・監査・outbox・適用記録、同一キー再送の無書き込み、別キー/別提案の409、停止・フラグOFF・旧経路ON・宣言無効の優越、版/値CAS・受注済み・アーカイブ404・D5・過去日・期限切れ410・D32・D13・不正キー、並行同一キー適用・M4権限順・M1失敗注入/並行/再送・M2生成前ロックを含む。
- `pnpm --filter @rock/web test` — Web 37件全合格（既存22件＋実DOMテスト15件：`dealDrawerDom` 10件＋`aiPolicyPanelDom` 5件）、`pnpm build` 成功
- `pnpm test` 合計 **322件** 全合格（server 273・web 37・DB 12）

- **Opus 5.6再レビュー指摘修正（2026-12-25、N1〜N8・L2）**：N1（主担当者・カスタム項目の遅延取得による未保存誤検知を、連絡先/定義取得後にフォームをマウント・候補外の主担当者を保持・未保存判定を`useLayoutEffect`で描画後計算して解消）、N2（調査CLI出力を許可された項目だけに制限）、N3（突合CLIを単一repeatable-readトランザクション化）、N4（調査CLIのUUID小文字正規化）、N5（適用中の親フォーム無効化）、N6（`PROPOSAL_ALREADY_APPLIED`・`conflict`時の親商談再読込と読み直しボタン表示）、N7（確認表を現在値/生成時の値/提案値のカード同様の列に）、N8（文書・Vault・コメント整合）、L2（DBのデッドロック・直列化失敗・ロック/ステートメントタイムアウトを503 `APPLY_RETRY_REQUIRED`と拒否監査へ）を修正し回帰テストを追加しました。**当時の実DOMテスト4件（jsdom＋Vite SSR）を含む全302件合格（server 264・web 26・DB 12）。** 未対応はL4（`stage:'preview-only'`互換表記）・L5（一部不正データのconflict終端化）と、2b前までの並行テスト範囲です。

- **Opus 5.6再々レビュー指摘修正（2026-12-25、Q1〜Q7）**：Q1（適用後の親再読込で`auxReady`を落とさず、連絡先・定義・商談を取得後に一括反映して ProposalPanel をアンマウントしない。成功通知・`conflict`・`PROPOSAL_ALREADY_APPLIED`の文言を保持）、Q2（カスタム項目の廃止済み選択値をselectに残し、`changedCustomValues`で変更したキーだけ送信。次の一手だけの保存で`custom`を送らない）、Q3（適用中は上長メモ・カスタム複数行・活動メモのNobita入力を`disabled`。コメント欄はQ1で書きかけ保持）、Q3b（適用中は`parentFormDirty`をfalseにし、閉じる操作で「提案を適用しています」と案内）、Q4（再読込失敗を`needsReload` stateで保持し「読み直す」ボタンを表示）、Q5（文書・Vault整合）、Q6（補助取得中の読込表示と連絡先/カスタム定義取得失敗の警告。失敗してもフォームは利用可能）、Q7（DOMテストのViteを`hmr:false`・`watch:null`に）を修正しました。実DOMテストを4件から10件へ増やし、**全308件合格（server 264・web 32・DB 12）**。G2-localの実ブラウザでも成功通知が1.5秒後も残ること、競合エラーが再読込後も残ることを実測済みです。
- **残実装（2026-12-25、L4・L5・並行回帰）**：**L4**として`GET /api/proposals/availability`から旧`stage:'preview-only'`を撤去し、API・テスト・DOMテストmock・文書を整合。**L5**として適用パイプラインの静的検証を競合遷移より前に移動。**並行回帰**を追加。当時**全311件合格（server 267・web 32・DB 12）**（コミット`3019281`、CI run `51718345940`）。
- **外部AI送信WebUIトグルとCodex GPT-6.3 Astra Mediumレビュー修正（2026-12-27）**：`ad0560d` で管理者限定の外部AI送信WebUIトグルを追加（当時313件合格、CI run `52030189027`）。その後の`7bd1bff..7dd6c92`に対する独立静的レビュー（Codex `gpt-6.3-astra` / `medium`、`REQUEST_CHANGES`）および再レビュー1〜3回目の指摘項目（`H1`/`H2`/`M1〜M6`/`L1〜L3`/`M3-R`/`M4-R`/`L3-R`/`N1`/`N2`/`N3`/`N4`）をローカル修正・検証し、**全322件合格（server 273・web 37（実DOM15件）・DB 12）**（未コミット・未push）。残アクションは再レビュー確認、正式G2の組織的前提・D43拒否監査集約のPO方式決定・日次パージ監視・実ブラウザE2E自動化等の2b前以降の運用整備です。

## 10. 実装状況・次のステップ（G1完了・G2前）

- **WP6（2026-12-25実装済み、D26・D34・N2〜N4・N8）**：調査CLI `proposals:investigate`（読み取り専用・`ROCK_DB`必須・申請者本人の有効ユーザー・`PO-INV-YYYYMMDD-NN`形式と実在日・未来日拒否・初回監査で対象/期限固定・閲覧期限は未来かつ最長72h・監査`ai_proposal.investigation_viewed`を別Txで先にコミットしてから値を返す。値はstdoutのみで監査は承認番号・期限だけ。**N2：出力は提案値・基準値・適用記録・対象2項目の現在値・関連履歴ID/種別・監査ID・作成タスクIDに限定し、金額・上長メモ・連絡先・履歴の旧新値・全商談行を返さない。N4：UUID引数は入口で小文字正規化**）。突合CLI `proposals:reconcile`（適用記録・結果・イベント・タスク・成功監査の不一致を`discrepancies`に固定コードで列挙、正当な事後編集は`infos`で終了コード0、**N3：単一repeatable-readトランザクションで読み取り専用**）。パージCLIは`ROCK_DB`必須・出力に`db`/`executedAt`・有効な管理者のみ（N4・N8）。
