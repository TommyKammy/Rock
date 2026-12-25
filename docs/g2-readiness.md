# G2（合成データでの限定パイロット）準備手順・訓練計画・証跡台帳

> **状態（2026-12-25更新）：PO指示D44・D45により、ローカル・合成データ専用のG2-local検証を開始済み（formalな自然人指名・模擬誤適用訓練・A7確認はPO判断でスキップ・未実施）。本番・実データ・2bには適用しません。**
> 実装側（G1）はWP1〜WP7まで完了し、最終実装`7306ad0`は全279件合格・CI成功済みです（下表#1完了）。D44に基づき、下表#2〜#7・#12の指名・訓練・A7は**未実施のままスキップ**し、実施記録を装いません。D45に基づき、専用DB・mock-idp OIDC・合成データ宣言を推奨値で作成し、ローカルサーバーで実測検証しました（詳細は7章）。記録テンプレートは将来の正式運用・2b用に残します。

## 1. G2開始チェックリスト（PO記録用）

| # | 条件 | 根拠 | 記録すべき証拠 | 完了日・記録者 |
|---|---|---|---|---|
| 1 | WP1〜WP7の実装と自動テスト合格、G1コミットのCI成功 | D1・ADR 2.12 | `main`のコミットID、テスト結果、CIのrun URL | **完了（2026-12-25）**：最終実装`7306ad0`、全279件合格・typecheck・build・CI成功（run 51693771656）。後の突合CLI修正でserverテストは254件になる（コミット・CIは履歴参照） |
| 8〜11・14 | 専用DB・mock-idp OIDC・合成データ宣言・ローカル起動、G2-local開始 | D7・D9・D10・D37・D44・D45 | 7章の実測記録（秘密情報は`.local/g2-local.env`のみ） | **ローカル合成検証に限り完了（2026-12-25）**：専用DB`rock_mvp_test_g2_20261225`、mock-idpテナント`rock-g2-20261225`、宣言有効期限`2027-03-31T23:59:59+09:00`、ローカルサーバーでOIDCログイン・生成・適用・冪等再送・停止/再開・突合・調査CLIを実測。**本番・実データ・2bには適用しない** |
| 2 | 利用者5アカウント（担当者2・上長1・管理者2）の指名。操作は作成者本人のみ | D8 | 2章の指名記録（アカウントID・氏名・ロール） | 未完了（PO指名待ち） |
| 3 | 管理者2名・調査の申請者と承認者が**それぞれ別の自然人**。1人の複数アカウントを別人と数えない。誤適用した本人はその件の承認者になれない。事故再開は停止者と別の指名管理者 | D27・D36・D42 | 2章の自然人別確認・兼務なしの確認 | 未完了（PO指名待ち） |
| 4 | セキュリティ確認者・受入確認者をPOが指名 | D19 | 指名記録 | 未完了（PO指名待ち） |
| 5 | PO事故台帳の管理者と代行者1名を指定。承認者・承認日時を台帳に残す | D28・D33 | 事故台帳の管理者・代行者記録、台帳様式 | 未完了 |
| 6 | 調査申請・承認の台帳（申請者と承認者の別、対象提案ID、閲覧範囲、閲覧期限最長72h、終了時の権限解除） | D15・D26・D34 | 調査台帳の記入、権限付与・解除記録 | 未完了 |
| 7 | 誤適用の調査・訂正・停止・復旧手順の文書化と、模擬誤適用訓練1回の完了 | D15・D34 | 4章の訓練記録、監査ID、`proposals:investigate`／`proposals:reconcile`／`proposals:purge`の実行記録 | 未完了（指名後に実施） |
| 8 | 専用DB・合成データ1テナント・mock-idp OIDC（SSO対話セッション）環境 | D7・D9 | 環境構築記録（接続先は秘密情報を除く）、専用DB名、`ROCK_AUTH_MODE=sso`確認 | 未完了 |
| 9 | 合成データ専用宣言が21日と訓練・調査期間を覆う | D7・D37 | 承認者・用途・有効期限・対象期間の写し（画面・設定記録） | 未完了 |
| 10 | 外部AI・MCP・外部WebhookがOFF、旧議事録アシスタントがOFF | D7・D6・D23 | 環境変数確認、起動ログ、`GET /api/assistant/status`、旧APIの410確認 | 未完了 |
| 11 | 適用専用フラグはG2開始までOFF。開始時にPO承認の下でONにする | D10・D1 | 起動前後の設定記録、起動検査の成功記録 | 未完了 |
| 12 | A7法務・セキュリティ確認の依頼日・宛先・論点を記録（完了は2b前） | D20 | 依頼文面の写し・送付記録 | 未完了（PO/担当者） |
| 13 | D38：2b用の合成データ宣言ゲート変更は2a Exit後・2b承認前にPO承認とセキュリティ確認を付けた独立変更（G2では行わない） | D38 | G2では変更しない旨の確認 | 対象外（G2は既存ゲートのまま） |
| 14 | POが証拠を確認し、G2開始を承認・記録 | D1 | 6章のG2承認記録 | 未完了 |

## 2. 指名記録（PO記入用テンプレート・未記入）

個人情報は最小限（氏名・社内アカウントID）とし、自然人としての同一性確認はPOが行います。1人が複数アカウントを持つ場合、別人として数えません。

| 役割 | 氏名 | アカウントID（UUID） | ロール | 同一自然人でないことの確認相手 | 兼務・誤適用時の除外確認 |
|---|---|---|---|---|---|
| 担当者A | （未記入） | | 担当者 | — | 自分の提案のみ生成・適用可 |
| 担当者B | （未記入） | | 担当者 | — | 同上 |
| 上長 | （未記入） | | 上長 | — | 代理適用は行わない |
| 管理者A（事故停止・通常再開の実施者） | （未記入） | | 管理者 | 管理者Bと別人 | 事故停止後は同じアカウントで再開不可 |
| 管理者B（事故再開の指名管理者） | （未記入） | | 管理者 | 管理者Aと別人 | 停止者と別アカウントで再開 |
| 調査申請者 | （未記入） | | 指定ロール | 調査承認者と別人 | 申請者本人だけが調査CLIを実行 |
| 調査承認者 | （未記入） | | 指定ロール | 調査申請者と別人 | 誤適用した本人はその件の承認者になれない |
| セキュリティ確認者 | （未記入） | | 指定 | — | D19 |
| 受入確認者 | （未記入） | | 指定 | — | D19 |
| PO事故台帳 管理者 | （未記入） | — | PO | — | 台帳で承認番号を採番 |
| PO事故台帳 代行者（1名） | （未記入） | — | 指名 | — | D33 |

- PO指名日（JST）：（未記入）／PO署名：（未記入）
- 調査申請者・承認者と管理者A/Bの兼務の有無（ある場合はPOがD27・D36に照らして適否を確認）：（未記入）

## 3. 台帳テンプレート

### 3.1 事故台帳（PO管理・番号は1事故1つ・再利用不可）

| 事故番号 `PO-INC-YYYYMMDD-NN` | 発生日時（JST） | 対象テナント・対象提案・対象商談／タスク | 停止区分・停止者・停止日時 | 承認者（PO） | 承認日時 | 再開者（別の指名管理者） | 再開日時 | 備考 |
|---|---|---|---|---|---|---|---|---|
| （未記入） | | | | | | | | |

### 3.2 調査台帳（申請者と承認者は別の自然人）

| 調査番号 `PO-INV-YYYYMMDD-NN` | 申請者 | 承認者 | 承認日時 | 対象提案ID（必要なら適用記録・商談・タスク・イベント・監査ID） | 閲覧範囲 | 閲覧期限（JST・最長72h） | 終了時の権限解除日時 | 備考 |
|---|---|---|---|---|---|---|---|---|
| （未記入） | | | | | | | | |

**番号の形式**：事故は`PO-INC-YYYYMMDD-NN`、調査は`PO-INV-YYYYMMDD-NN`。いずれもJSTの実在日付と01〜99の連番。システムは事故番号の形式・実在日・未来日でないこと・未使用であることを検証しますが、台帳の内容（承認者・承認日時）が正しいかは証明できません。**台帳との照合はPO・運用で行います。**

## 4. 模擬誤適用訓練（D15・D34。指名と環境準備の完了後に1回実施）

**目的**：合成データの専用DBで、①誤適用を検知し、②事故停止し、③適用記録・提案・履歴・監査を突合して影響範囲を特定し、④調査CLIで承認番号付きの閲覧監査を行い、⑤通常コマンドで訂正し、⑥別の指名管理者がPO承認番号で再開する、までの一連を記録付きで確認する。**本番・実データ・共有検証環境では実施しません。**

### 4.0 事前確認（実施者：指名管理者A、立会：受入確認者）

- [ ] 専用DB名（例：`rock_mvp_g2_<日付>`）を記録。`ROCK_ENV=development`かつ`ROCK_AUTH_MODE=sso`、`ROCK_PUBLIC_URL`は合成環境のURL。
- [ ] `ROCK_P0_3_PROPOSALS_ENABLED=true`、`ROCK_P0_3_APPLY_ENABLED=true`、`ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED`は未設定または`false`。
- [ ] `ROCK_DATA_MODE=synthetic-only`、`ROCK_SYNTHETIC_ONLY_APPROVER`・`ROCK_SYNTHETIC_ONLY_PURPOSE`・`ROCK_SYNTHETIC_ONLY_EXPIRES_AT`が設定され、有効期限内。**有効期限が21日＋訓練・調査期間を覆うことをPOが確認**。
- [ ] `ROCK_EXTERNAL_AI_ENABLED=false`、`ROCK_MCP_ENABLED=false`。外部Webhook購読なし。
- [ ] mock-idp OIDCで担当者A・管理者A・管理者Bがログインできる。旧`/api/assistant/suggestions`・`/api/assistant/apply`が410 `LEGACY_ASSISTANT_DISABLED`。
- [ ] 開始前のテナント制御が無効（`GET /api/proposal-control`が`enabled:false`）であることを確認。管理者Aが管理画面から理由コード`G2_TRAINING_SETUP`で有効化する。
- [ ] 訓練で使う合成商談ID・合成タスク候補を記録。実在の顧客・社員情報を使わない。

### 4.1 誤適用の発生（模擬）

1. 担当者Aが自分のSSOセッションで合成商談を開き、「保存済み提案（確認・適用）」から次の一手変更の提案を生成する。提案ID・対象商談ID・生成時の版を記録する。
2. 担当者Aが提案カードの「適用」→確認ダイアログの「この内容で適用する」を明示的に押す。**この時点では正常な適用として成立させ、その後「模擬誤適用として扱う」ことを記録に残す。** 成功レスポンスの`resultVersion`・`appliedAt`、提案ID、`ai_proposal.applied`監査ID、`ai_proposal_apply`の行を記録する。
3. 通常の商談詳細・履歴・タスク画面で反映を確認し、誤適用であることを記録する（値そのものは証跡に転記せず、ID・版・状態・時刻のみ）。

### 4.2 事故停止（管理者A）

1. 管理者Aが「設定・管理 > AI・モデル > 提案機能の停止・再開」を開き、**事故停止**を選択、理由コード`TRAINING_INCIDENT_STOP`を入力して「事故停止を実行」→確認する。
2. 状態が**事故停止中**となり、`stopKind='incident'`・`stoppedBy=管理者A`・`stoppedAt`が記録されたことを確認する。
3. 担当者Aの画面から提案の再適用・再送・生成・修正が409（停止）で拒否され、監査`ai_proposal.apply`の拒否理由が固定コードのみであることを確認する。事故停止中に通常停止へ切り替えられないこと（409 `INCIDENT_DOWNGRADE_NOT_ALLOWED`）を管理画面またはAPIで確認してもよい。

### 4.3 調査申請・承認・閲覧（調査申請者・調査承認者・PO）

1. 調査申請者がPO・調査承認者へ、対象提案ID・対象商談ID・閲覧したい範囲・理由・希望期限を申請する（申請者と承認者は別の自然人）。
2. 調査承認者が承認し、POが調査台帳へ`PO-INV-YYYYMMDD-NN`・閲覧期限（最長72時間）を記録する。POが実在日と重複なしを確認する。
3. 調査申請者本人が、専用DBを指定して調査CLIを実行する（値はstdoutのみに出し、証跡には値ではなく実行日時・番号・対象ID・終了コード・出力のハッシュだけを残す）：

```bash
ROCK_DB=<専用DB名> pnpm --filter @rock/server proposals:investigate -- \
  --tenant-id <テナントUUID> --requested-by <調査申請者UUID> \
  --approval-ref PO-INV-YYYYMMDD-NN --target-id <提案UUID> \
  --expires-at <未来かつ最長72時間以内のISO-8601>
```

4. 表示された提案の値・適用記録のID等を確認し、監査`ai_proposal.investigation_viewed`が`actor_id=申請者`で記録され、detailが`approvalRef`と`expiresAt`だけであること（値が入っていないこと）を確認する。
5. 承認番号の形式不正・実在しない日付・期限が未来でない・72時間超・無効な申請者では、監査が増えず何も表示されないことを確認する（自動テスト済みの項目はテスト結果で代替可）。

### 4.4 突合・影響範囲の特定（管理者Aまたは調査申請者・読み取り専用）

```bash
ROCK_DB=<専用DB名> pnpm --filter @rock/server proposals:reconcile -- --tenant-id <テナントUUID>
```

- 終了コード0で`appliedChecked >= 1`・`ok: true`であること、または検出された差分コード（例：後続の手動修正による`TASK_TITLE_DIFFERS_FROM_APPLIED_VALUE`）を記録する。
- 対象提案IDについて、`ai_change_proposal`の`status='applied'`・`applied_by`・`applied_at`・`result_version`／`result_ref`、`ai_proposal_apply`の内容、`ai_proposal.applied`監査、`deal_event`（`next_step`等）または`task`、`outbox_event`を申請者・承認者・POの閲覧順で確認する。**監査detailに提案値・本文が混入していないこと**を確認する。
- 影響範囲（誤適用された商談1件、作成されたタスクがあればそのID、通知・Webhookは送信済みなら取り消せない旨）を調査記録に列挙する。

### 4.5 通常コマンドによる訂正（担当者Aまたは上長・管理者）

1. 商談の誤った次の一手・期限は、通常の商談編集画面（または通常の`PATCH /api/deals/:id`）で正しい値へ戻す。直接SQLで書き換えない。
2. 誤って作成されたタスクがある場合は、通常のタスク画面のアーカイブで無効化する（削除・履歴改変はしない）。
3. 訂正後の商談・タスクの版・状態と、通常コマンドによる監査（`deal.update`／`task.archive`等）を記録する。
4. 再度`proposals:reconcile`を実行し、適用記録・履歴・監査が残っていることと、必要に応じて残る差分コードを記録する。

### 4.6 PO承認番号による事故停止の再開（管理者B・PO）

1. 管理者Aは事故停止を解除しない。POが事故台帳に**承認者・承認日時**と`PO-INC-YYYYMMDD-NN`を記録し、再開者として管理者B（停止した管理者Aとは別の指名管理者）を指定する。
2. 管理者Bが「設定・管理 > AI・モデル > 提案機能の停止・再開」で、PO承認番号・「PO事故台帳で確認済み」・理由コード`TRAINING_INCIDENT_RESUMED`を入力して再開する。
3. 状態が稼働中（`enabled:true`・`stopKind:null`・`incidentRef`に番号）となり、監査`ai_proposal.control_enabled`に実行者管理者B・`incidentRef`・`reasonCode`が記録されたことを確認する。
4. 同じ番号を別の事故で再利用しようとすると409 `INCIDENT_REF_ALREADY_USED`で拒否され、事故停止状態が維持されることを確認する（2回目の事故を意図的に起こさず、自動テストの結果で代替してもよい）。

### 4.7 訓練記録（実施後に記入。値・本文は記載しない）

| 項目 | 記録内容 |
|---|---|
| 実施日時（JST）・専用DB名 | （未記入） |
| 立会者（受入確認者・PO） | （未記入） |
| 模擬誤適用：提案ID・商談ID・結果版・適用日時・`ai_proposal_apply`確認 | （未記入） |
| 事故停止：停止者（管理者A）・日時・`stopKind`・監査ID | （未記入） |
| 調査：調査番号・申請者・承認者・閲覧期限・CLI終了コード・監査ID | （未記入） |
| 突合：実行日時・終了コード・`appliedChecked`・検出差分コード | （未記入） |
| 訂正：訂正日時・実施者・通常コマンド監査ID・再突合結果 | （未記入） |
| 再開：承認番号・承認者・承認日時・再開者（管理者B）・再開日時・監査ID | （未記入） |
| 権限解除・一時資料の廃棄・調査終了日時 | （未記入） |
| 訓練で見つかった問題と再発防止（なければ「なし」） | （未記入） |
| 受入確認者の確認日・署名 | （未記入） |

## 5. 2a本番（合成データパイロット）前の補足

- D43（拒否監査の集約方針・間隔）は2b前にPOが決定し、実装する。2a中は拒否監査の件数を監視する。
- D24により根拠記録は追加せず、根拠変更の警告＋再確認は実装しない。将来追加する場合も拒否・再生成が既定。
- D29・D37：期間は最長14日（JST暦日・停止期間も算入）。未達ならExitとせず、延長は期限前にPOが未達件数・理由・新しい終了日を記録して1回・最長7日。
- 2b用のD23宣言ゲート変更は、2a Exit後・2b承認前にPO承認とセキュリティ確認を付けた独立変更として行う（D38）。**G2開始時に変更しない。**

## 6. G2開始の承認記録（PO記入用・未記入）

- 対象テナント・専用DB名：（未記入）
- 適用するルール版：v3（`PROPOSAL_RULE_VERSION=3`、D40）
- 利用者5アカウント・管理者2名・調査申請者/承認者・確認者の指名記録の参照：（未記入）
- 訓練記録の参照日・訓練番号・結果：合格／不合格（未記入）
- 合成データ宣言の期間・承認者・用途の確認：（未記入）
- 外部AI・MCP・外部Webhook・旧アシスタントOFFの確認：（未記入）
- G2開始の承認：承認／却下（未記入）／PO署名：（未記入）／承認日時（JST）：（未記入）
- 承認後の適用専用フラグONの実施者・日時・起動確認：（未記入）

（本書は準備手順と記録様式のみを定めます。記入がない項目は未実施・未承認として扱い、G2を開始しないでください。）

## 7. G2-local実測記録（2026-12-25・PO指示D44・D45）

### 7.1 PO判断（未実施の記録を装わない）

- 本プロジェクトはPOとAIエージェントのみで開発する実験プロジェクトである。POは自然人による役割指名（D8・D19・D27・D36）、模擬誤適用訓練1回（D15）、A7法務・セキュリティ確認依頼と記録（D20）を、**ローカル合成データ検証に限りスキップ**した（D44）。2章の指名記録、3章の事故・調査台帳、4章の訓練記録、6章の承認記録は**未記入・未実施のまま**であり、実施済みとして扱わない。
- D44の代替統制：専用DB・合成データのみ／外部AI・MCP・外部Webhook OFF／旧議事録アシスタントOFF／mock-idp OIDC（SSOモード）／操作監査・適用記録・冪等性・停止制御は本番と同じコード／適用専用フラグはローカル専用プロセスのみON。**本番・実データ・2bには適用しない。**

### 7.2 作成したローカル環境（推奨値）

| 項目 | 値 |
|---|---|
| 専用DB | `rock_mvp_test_g2_20261225`（ホストの`rock-mvp-pg`上。新規作成・seed・最新移行適用済み） |
| mock-idpテナント／OIDC issuer | `rock-g2-20261225`／`http://127.0.0.1:7070/t/rock-g2-20261225`（Okta型、OIDCアプリ登録済み） |
| Rockの公開URL | `http://127.0.0.1:8790` |
| ローカル設定ファイル | `.local/g2-local.env`（chmod 600・gitignore済み。OIDCクライアントシークレットを含むため値を本書・コミット・チャットに記載しない） |
| 起動ヘルパー | `.local/g2-start.sh`（同じくgitignore済み。envを読み込み`node apps/server/src/main.ts`をexec） |
| 認証・環境 | `ROCK_ENV=development`、`ROCK_AUTH_MODE=sso`、`ROCK_PUBLIC_URL=http://127.0.0.1:8790`、`ROCK_TENANT_ID=00000000-0000-4000-8000-000100000001`、`ROCK_SESSION_COOKIE_SECURE=false`（ループバックHTTP） |
| 提案・適用 | `ROCK_P0_3_PROPOSALS_ENABLED=true`、`ROCK_P0_3_APPLY_ENABLED=true`（ローカル専用プロセスのみ。リポジトリ既定はOFFのまま） |
| 旧アシスタント・外部送信 | `ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=false`、`ROCK_EXTERNAL_AI_ENABLED=false`、`ROCK_MCP_ENABLED=false` |
| 合成データ専用宣言 | `ROCK_DATA_MODE=synthetic-only`、承認者=`PO (Rock solo-development project owner instruction 2026-12-25)`、用途=`Rock G2 synthetic-only local engineering validation (no real data)`、有効期限=`2027-03-31T23:59:59+09:00`（21日と調査期間を十分に覆う） |

### 7.3 合成アカウントの便宜対応（自然人の別人性は主張しない）

| 役割（D44により便宜上） | Rockアカウント | mock-idp利用者 | 実測ログイン |
|---|---|---|---|
| 管理者A（seed 営業部長・森川 玲） | `00000000-0000-4000-8000-000300000001` | `zoe@rock-g2-20261225.example` | 200・isAdmin=true |
| 管理者B（合成「G2 管理者B（合成）」） | `00000000-0000-4000-8000-000000000201` | `sam@partner.example` | 200・isAdmin=true |
| 上長（seed 白石 悠） | `00000000-0000-4000-8000-000300000002` | `dave@rock-g2-20261225.example`（mock-idpのemailVerifiedをtrueへ調整） | 200・isAdmin=false |
| 担当者A（seed 青木 陽） | `00000000-0000-4000-8000-000300000004` | `alice@rock-g2-20261225.example` | 200・isAdmin=false |
| 担当者B（seed 藤野 澪） | `00000000-0000-4000-8000-000300000005` | `bob@rock-g2-20261225.example` | 200・isAdmin=false |

### 7.4 実測結果（すべて専用DB・合成データ上）

- **起動・公開設定**：ローカルサーバーが`http://127.0.0.1:8790`で起動。`GET /api/healthz`は`{ok:true, db:'ok'}`、`GET /api/auth/providers`は`{mode:'sso', oidc:true, saml:false}`。未認証の`GET /api/proposal-control`は401。認証済み`GET /api/assistant/status`は`{enabled:false}`。
- **OIDCログイン**：mock-idp経由のAuthorization Code＋PKCEで上表5アカウントすべてが`GET /api/me` 200を確認。
- **テナント制御**：管理者Aが`PUT /api/proposal-control` `{enabled:true, reasonCode:'G2_LOCAL_SYNTHETIC_SETUP'}`→200、`enabled:true, stopKind:null`。取得したavailabilityは`{available:true, tenantEnabled:true, syntheticDeclarationValid:true, applyEnabled:true, stage:'preview-only', maxProposalsPerGeneration:2, dailyGenerationLimit:50}`。
- **生成〜原子的適用**：担当者Aが合成商談`00000000-0000-4000-8000-000500000004`（version 1、次の一手「現場ヒアリングの実施」）に対し提案生成→201、提案`4c47f561-7b9e-40ba-8bd7-061f257f71c3`（deal.update・open）を作成。担当者AがOrigin付きで`POST /api/proposals/:id/apply` `{idempotencyKey:'g2-local-smoke-1798159579854'}`→200、`applied:true, resultVersion:2, idempotentReplay:false, proposal.status:'applied'`。再取得した商談はversion 2・次の一手が提案値と一致。
- **冪等再送**：同じキー・同じ提案で再送→200、`idempotentReplay:true, resultVersion:2`、商談versionは2のまま（追加書き込みなし）。
- **突合CLI**：初回実行で`DEAL_EVENT_MISSING`を検出した。原因はCLIが`applied_at`をJS Date（ミリ秒精度）経由で`deal_event.created_at`（マイクロ秒精度）と比較していたこと。実DBでは適用記録の`applied_at`と履歴2件の`created_at`が完全一致していた。比較をPostgreSQL内のサブクエリに変更し、回帰テスト「WP6 reconcile matches deal_event by exact PostgreSQL timestamps (microseconds)」を追加。再実行は`{db:'rock_mvp_test_g2_20261225', appliedChecked:1, ok:true, discrepancies:[]}`。
- **調査CLI**：調査申請者（担当者A）として`proposals:investigate --approval-ref PO-INV-20261225-01`を実行→終了コード0、対象の適用済み提案を取得。監査`ai_proposal.investigation_viewed`に申請者・承認番号・期限だけを記録し、提案値は監査に入れないことを確認。
- **停止・事故・再開のエンジニアリング・スモーク（訓練記録ではない）**：管理者A（zoe）が管理APIで事故停止`{enabled:false, stopKind:'incident', reasonCode:'G2_LOCAL_INCIDENT_SMOKE'}`→200、`stoppedBy=管理者A`。停止中に担当者Aが同じ冪等キーで再送→409 `PROPOSALS_TENANT_DISABLED`。管理者A自身が承認番号`PO-INC-20261225-01`で再開しようとすると403 `INCIDENT_RESUME_DIFFERENT_ADMIN_REQUIRED`。別の管理者B（sam）が同じ番号・`ledgerAcknowledged:true`・理由コード付きで再開→200、`enabled:true, stopKind:null, incidentRef:'PO-INC-20261225-01'`。再開後、同じ冪等キーの再送は200 `idempotentReplay:true`。これはD44でスキップした模擬誤適用訓練の実施記録ではなく、コードのローカル実測証跡である。

### 7.5 再起動・確認方法

```bash
# ローカル合成G2サーバーを起動（既に起動中の場合は不要）
.local/g2-start.sh
# ヘルス確認
curl -sS http://127.0.0.1:8790/api/healthz
# 突合（読み取り専用・合成DBを明示）
ROCK_DB=rock_mvp_test_g2_20261225 pnpm --filter @rock/server proposals:reconcile -- \
  --tenant-id 00000000-0000-4000-8000-000100000001
```

- ブラウザでは`http://127.0.0.1:8790`を開き、mock-idpのログイン画面から上表の利用者を選ぶ（パスワード等はローカルmock-idpの既定のまま。値は本書に記載しない）。
- `.local/g2-local.env`はgitignore済み。秘密情報を含むためコミット・外部共有しないでください。
- サーバーを通常の`./scripts/start.sh`で起動すると、リポジトリ既定どおり適用フラグOFF・認証dev・既定DB`rock_mvp`になる。G2-local検証時だけ`.local/g2-start.sh`を使い、終了後はフラグOFFへ戻してください。
