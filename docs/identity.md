# Rock の ID 連携（OIDC / SAML / SCIM）

Rock に本物の OIDC・SAML ログインと SCIM 受信を追加した実装メモです。既定の `dev` モードは従来どおり `x-rock-user` で利用者を選びます。`ROCK_AUTH_MODE=sso` にすると、OIDC/SAML で発行した不透明セッション Cookie だけで認証します。

## 1. 認証モードと環境変数

| 環境変数 | 既定値 | 説明 |
|---|---|---|
| `ROCK_AUTH_MODE` | `dev` | `dev` は既存の `x-rock-user` 動作（`ROCK_ENV` または `NODE_ENV` が `development` / `test` で他方が本番/不正値でない場合、かつ有効な合成データ専用宣言・`ROCK_HOST`/`ROCK_PUBLIC_URL` ループバック限定の場合のみ起動可。共有の試用環境では使用不可。なお試験用IdPは `ROCK_ENV=test` 明示時のみ許可）。`sso` は `x-rock-user` を無視し、セッション Cookie のみ受理（`ROCK_ENV` / `NODE_ENV` が両方未設定・本番では必須）。それ以外の値は 500 |
| `ROCK_TENANT_ID` | シードのデモテナント | SSO ログイン・セッション・SCIM の対象テナント UUID。SSO は 1 テナント設定 |
| `ROCK_PUBLIC_URL` | `http://127.0.0.1:8790` | ブラウザから見た Rock のオリジン。OIDC/SAML のコールバック URL、Cookie の `Secure` 判定、CSRF の Origin 期待値、SCIM の `meta.location` に使用。**必ず実際の公開 URL を設定する** |
| `ROCK_SESSION_COOKIE` | `rock_session` | セッション Cookie 名 |
| `ROCK_SESSION_TTL_SECONDS` | `28800`（8 時間） | セッション有効期限（秒） |
| `ROCK_SESSION_COOKIE_SECURE` | `ROCK_PUBLIC_URL` が https なら true | `true`/`false` で Cookie の `Secure` を明示上書き |
| `ROCK_LOGIN_SUCCESS_REDIRECT` | `/` | ログイン成功後のリダイレクト先。`/` で始まる相対パスのみ許可（`//` は拒否） |
| `ROCK_OIDC_ISSUER` | なし | OIDC issuer（例: `http://127.0.0.1:7070/t/okta`）。HTTPS、またはテスト用のループバック HTTP のみ許可 |
| `ROCK_OIDC_CLIENT_ID` | なし | OIDC クライアント ID |
| `ROCK_OIDC_CLIENT_SECRET` | 空 | 機密クライアントのシークレット。空なら public client（PKCE のみ、`none` 認証） |
| `ROCK_OIDC_SCOPES` | `openid profile email` | 要求スコープ。`openid` 必須。グループが必要なら `groups` を追加、refresh が必要なら `offline_access` を追加 |
| `ROCK_OIDC_REDIRECT_URI` | `$ROCK_PUBLIC_URL/api/auth/oidc/callback` | IdP に登録するリダイレクト URI の上書き |
| `ROCK_SAML_ENTRY_POINT` | なし | IdP の SSO URL（例: `http://127.0.0.1:7070/t/okta/saml/{app}/sso`） |
| `ROCK_SAML_IDP_ISSUER` | なし | 期待する IdP issuer。Okta はアプリごとの `http://www.okta.com/exk...`、Entra は `https://sts.windows.net/{tenantId}/` |
| `ROCK_SAML_IDP_CERT` | なし | IdP 署名証明書 PEM。環境変数に改行を入れられない場合は `\n` エスケープでも可 |
| `ROCK_SAML_IDP_CERT_FILE` | なし | 上記の代わりに PEM ファイルを読むパス |
| `ROCK_SAML_ISSUER` | `$ROCK_PUBLIC_URL/api/auth/saml/metadata` | SP entityId。IdP 側アプリの Audience / SP entityId と一致させる |
| `ROCK_SAML_ACS_URL` | `$ROCK_PUBLIC_URL/api/auth/saml/acs` | ACS URL。IdP 側アプリの ACS URL と一致させる |
| `ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED` | `true` | Response 自体の署名を必須にするか。Entra は Assertion のみ署名なので `false`。Okta は `true` |
| `ROCK_SAML_ACCEPTED_CLOCK_SKEW_MS` | `0` | SAML の時刻検証に許容するずれ（ミリ秒） |
| `ROCK_SCIM_TOKENS` | なし | SCIM Bearer トークン → テナント UUID の JSON オブジェクト。複数テナント対応 |
| `ROCK_SCIM_TOKEN` + `ROCK_SCIM_TENANT_ID` | なし | 単一トークン構成の代替。`ROCK_SCIM_TOKENS` と併用可 |
| `ROCK_SCIM_DEFAULT_ROLE_ID` | なし | SCIM 作成ユーザーの既定ロール UUID。**非 admin ロールのみ許可**。未設定なら非 admin の最下位リーフロール（`sort` 降順） |

`ROCK_AUTH_MODE` を省略した場合や `dev` の場合は従来の開発用動作のままです。本番・検証で SSO を使うときは `ROCK_AUTH_MODE=sso` と `ROCK_PUBLIC_URL` を明示してください。

## 2. 公開ルートと認証ミドルウェア

`createApp(db)` は `/api` をベースに次の順で配線します。

1. `authMiddleware(db)`（`apps/server/src/request-auth.ts`）
2. `mountAuth(app, db)`（`apps/server/src/modules/auth.ts`）
3. `mountScim(app, db)`（`apps/server/src/modules/scim.ts`）
4. 既存の `/users` と各業務ルート

### 認証不要（公開）パス

- `/api/auth/*`
- `/api/scim/v2/*`

`sso` モードでは上記以外のすべての `/api/*` がセッション必須です。`GET /api/users` も閉じます。`x-rock-user` ヘッダーは完全に無視します。`dev` モードでは従来どおり `GET /api/users` は利用者選択用に公開し、それ以外は `x-rock-user` を `resolveUser` で解決します。

### セッション

- ログイン成功時に `randomBytes(32)` の base64url トークン（43 文字）を生成。
- Cookie は `HttpOnly; SameSite=Lax; Path=/; Max-Age=<TTL>`。HTTPS 公開 URL では `Secure` を付与。
- DB の `rock.user_session.token_hash` には **SHA-256 ハッシュだけ**を保存。生トークンは保存しない。
- `expires_at` と `revoked_at` を保持。ミドルウェアは毎リクエスト、ハッシュ一致・未失効・期限内・`app_user.active=true` を SQL で確認し、`resolveUser` 相当の `ctx`（`tenantId, userId, name, roleId, roleName, isAdmin, roles`）を設定する。
- ログアウトは `POST /api/auth/logout`。現在のセッションを `revoked_at=now()` にし、Cookie を `Max-Age=0` で消す。冪等に 200 `{ok:true}` を返す。

### CSRF / Origin

`sso` モードの Cookie 認証が必要な状態変更メソッド（POST/PUT/PATCH/DELETE）は、次を満たさなければ 403 です。

- `Origin` ヘッダーがある場合: その origin が `ROCK_PUBLIC_URL` の origin と完全一致すること。
- `Origin` がない場合: `X-Rock-CSRF: 1` ヘッダーがあること（クロスサイト HTML フォームからは設定できないカスタムヘッダー）。

ブラウザの同一オリジン fetch は `Origin` を送るためそのまま動作します。curl 等の非ブラウザクライアントは `Origin: $ROCK_PUBLIC_URL` または `X-Rock-CSRF: 1` を付けてください。`POST /api/auth/logout` にも同じ検査を適用します。SAML ACS の POST は IdP からのクロスオリジン POST なので対象外、SCIM は Cookie ではなく Bearer 認証なので対象外です。

## 3. OIDC フロー

実装: `apps/server/src/modules/auth.ts`、`openid-client@6.9.1`。

### ルート

- `GET /api/auth/oidc/login`: PKCE verifier / S256 challenge、state、nonce を生成。`auth_transaction` に `provider='oidc'`、`state_hash=sha256(state)`、`payload={nonce, codeVerifier, redirectUri, scope}`、`expires_at=now()+10分` を保存し、IdP の authorization endpoint に 302。
- `GET /api/auth/oidc/callback`: `state` と `code` を受け取り、`auth_transaction` を **`update ... set consumed_at=now() where state_hash=$1 and provider='oidc' and tenant_id=$2 and consumed_at is null and expires_at > now() returning ...`** の CAS で一回だけ消費。その後 openid-client で code 交換・ID トークン検証を行う。
- 成功: セッション作成、Cookie 設定、302 で `ROCK_LOGIN_SUCCESS_REDIRECT`（既定 `/`）。
- 失敗: 401（プロトコル・検証・状態不正）、403（名寄せ拒否）、503（設定/Discovery 不能）。JSON は汎用エラーメッセージのみで、トークンやクレーム詳細は返さない。

### openid-client 設定

```ts
const execute = [oidc.enableNonRepudiationChecks];
if (new URL(issuer).protocol === 'http:') execute.unshift(oidc.allowInsecureRequests);
const config = await oidc.discovery(new URL(issuer), clientId, clientSecret || undefined, clientAuth, { execute });
```

- **`enableNonRepudiationChecks` は常に有効**。ID トークンの署名・iss・aud・exp・nonce を検証する。改ざん署名・未知 kid・alg=none は拒否される（実測）。
- `allowInsecureRequests` は **ループバック HTTP の issuer に限り** 付与。それ以外の HTTP issuer は設定エラー。本番 HTTPS では付与しない。
- `authorizationCodeGrant(config, currentUrl, { pkceCodeVerifier, expectedState, expectedNonce, idTokenExpected: true })` で code 交換と state/nonce/PKCE 検証を行う。
- Discovery はログイン開始時とコールバック時の両方で行う。JWKS 取得不能・トークンエンドポイント障害・未知 kid 等はすべて失敗し、セッションも `user_identity` も作らない。

### 名寄せ（JIT 作成なし）

1. `user_identity` を `provider='oidc' AND issuer=claims.iss AND subject=claims.sub` で検索。
2. 既存あり: 紐付く `app_user` が同じテナントかつ `active=true` ならログイン成功。**以後はメールや `email_verified` を見ない**（issuer+subject のみ）。
3. 既存なし（初回）:
   - `email` クレームが空なら 403。
   - `email_verified` が明示的に false、または存在して true 以外なら 403。
   - `app_user` を `tenant_id` と `lower(email)` で検索し、**active な 1 件だけ**に一致した場合のみ `user_identity(provider='oidc', issuer, subject, email, user_id)` を作成。
   - 0 件・複数件・対象ユーザーが inactive なら 403。`user_identity` も `user_session` も作らない。
4. 成功時は同一トランザクションで `user_session` 作成、`audit_event`（`auth.login` success）、`outbox_event`（`auth.login_succeeded`）を記録。

**Entra の `email_verified` 欠落について**: mock-idp の Entra は `email_verified` クレームを送りません。Okta/Entra 両方で初回ログインを成立させるため、実装は「`email_verified` が存在して true 以外なら拒否、欠落は許可」としています。したがって初回のメール一致は IdP が署名したメールクレームへの trust-on-first-use です。明示的な false（`oidcEmailUnverified`）とメール欠落（`oidcMissingEmail`、Entra の dave）は拒否します。より厳しくする場合は、プロバイダー別に「`email_verified===true` 必須」とするか、事前プロビジョニングで `user_identity` を用意する運用にしてください。

### 実測した OIDC テスト（`apps/server/test/auth-oidc.test.ts`）

- Okta: 初回ログイン成功、`user_identity` の `subject` は Okta ユーザー ID（メールではない）、`user_session.token_hash` は Cookie の SHA-256 と一致し生トークンではない、`/api/me`・`/api/users` 成功、`x-rock-user` 無視、未認証 `/api/users` 401。
- Okta 再ログイン: `app_user.email` を変更し、`oidcEmailUnverified` / `oidcMissingEmail` を注入しても issuer+subject で成功。`user_identity` は増えない。
- Entra: pairwise `sub` で初回成功（`email_verified` 欠落を許容）。dave のメール欠落は 403。
- 初回拒否: 未登録 bob、`email_verified=false` の dave、inactive な `app_user` の sam、`oidcMissingEmail`、`oidcEmailUnverified` → 403。IdP で inactive な carol は token endpoint が拒否し 401。いずれも identity/session なし。
- 障害注入（すべて 401、identity/session なし）: `oidcExpired`, `oidcWrongIssuer`, `oidcWrongAudience`, `oidcBadSignature`, `oidcAlgNone`, `oidcUnknownKid`, `oidcWrongNonce`, `oidcWrongState`。
- コールバック再利用: 同じコールバックの再送、state B + code A の組み合わせ、期限切れ `auth_transaction` はすべて 401 でセッション増加なし。
- コールバック時の IdP 障害（`httpStatus:503`）は 401 でセッション・identity を作らない。
- CSRF: Origin なし / 不正 Origin の logout・状態変更は 403、正しい Origin の logout は 200 でセッション失効・Cookie 削除・監査記録。

## 4. SAML フロー

実装: `apps/server/src/modules/auth.ts`、`@node-saml/node-saml@5.2.0`。SP-initiated のみ対応。

### ルート

- `GET /api/auth/saml/login`: node-saml の `getAuthorizeUrlAsync` で AuthnRequest（HTTP-Redirect バインディング）を生成。node-saml の `cacheProvider.saveAsync` が `auth_transaction(provider='saml', state_hash=sha256(requestId), payload={requestId}, expires_at=now()+10分)` を保存する。IdP の SSO URL に 302。
- `POST /api/auth/saml/acs`: `application/x-www-form-urlencoded` の `SAMLResponse` を受け取り検証。成功でセッション Cookie を設定し 302。失敗は 401（プロトコル・署名・ホスト検査）、403（名寄せ拒否）、503（設定不足）。

### node-saml 設定

```ts
new SAML({
  callbackUrl: acsUrl,
  entryPoint,
  issuer: spEntityId,
  idpCert,
  audience: spEntityId,
  idpIssuer,
  validateInResponseTo: ValidateInResponseTo.always,
  requestIdExpirationPeriodMs: 10 * 60 * 1000,
  wantAssertionsSigned: true,
  wantAuthnResponseSigned: ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED !== 'false',
  acceptedClockSkewMs,
  cacheProvider, // DB-backed: auth_transaction の requestId を CAS で消費
});
```

- `cacheProvider` は `auth_transaction` を参照する DB 実装。`getAsync` は未消費・期限内の requestId を返し、`consumeAsync` は `consumed_at is null and expires_at > now()` を条件に `consumed_at=now()` を CAS 更新する。これにより node-saml の `validateInResponseTo:'always'` が DB の一回限りの取引と連動する。
- `wantAssertionsSigned` は常に true。`wantAuthnResponseSigned` は env で切替（Okta true、Entra false）。
- `idpIssuer` を必ず設定し、Assertion/Response の Issuer を検証する。

### 追加のホスト検査（node-saml の外側）

1. `SAMLResponse` を base64 デコードした生 XML に `<!DOCTYPE` または `<!ENTITY` があれば、パース前に 401 で拒否。
2. Response の `Destination` が ACS URL と URL として一致すること。
3. 検証済み Assertion の `SubjectConfirmationData` に `Recipient` があり、すべて ACS URL と一致すること。
4. `profile.issuer`、検証済み Assertion の Issuer、生 Response の Issuer が設定した `ROCK_SAML_IDP_ISSUER` と一致すること。
5. 検証済み Assertion の `Audience` に SP entityId が含まれること。
6. `InResponseTo` が存在し、Response の値と検証済み Assertion の値が一致すること（最終的な一回限り検証は node-saml の DB キャッシュ）。
7. `NameID` が空でないこと。
8. SHA-1 の SignatureMethod / DigestMethod を含む応答は 401 で拒否（node-saml 5.2.0 は SHA-1 を受理するため）。
9. NameID がメール形式で、署名済みメール属性と接尾辞/接頭辞の不一致（例: `alice@example` に対する `alice@example.evil.example`）がある場合は 401 で拒否（comment injection 対策）。

### リプレイ防止

- node-saml 検証成功後、検証済み Assertion XML から `Assertion ID` と Issuer を取り出し、`rock.saml_replay(tenant_id, issuer, assertion_id, expires_at)` に `insert ... on conflict (issuer, assertion_id) do nothing returning id` で記録。挿入できなければ 401（`assertion_replayed`）。
- 記録は名寄せ・セッション作成より前に別トランザクションでコミットするため、名寄せ拒否（403）になったアサーションも再利用できない。
- `auth_transaction` は node-saml の `consumeAsync` で CAS 消費される。同じ Response の再送は `InResponseTo is not valid` 等で 401。

### 名寄せ

- `subject` は検証済み Assertion の `NameID`。`issuer` は設定した IdP issuer。
- 初回は、署名済み Assertion の属性メール（Okta の `email`、Entra の `.../emailaddress` URI 等）またはメール形式の NameID を「検証済みメール」として扱い、active な `app_user.email` に一意一致した場合のみ `user_identity(provider='saml', issuer, subject, email, user_id)` を作成する。
- 既存の `user_identity` があれば、以後は issuer+subject のみで照合する（メール属性がなくても、変更されていても成功）。
- 一致なし・複数・inactive は 403。セッション・identity は作らない。
- SAML には `email_verified` クレームが無いため、初回のメール一致は署名済み Assertion のメール属性への trust-on-first-use です。

### 実測した SAML テスト（`apps/server/test/auth-saml.test.ts`）

- Okta: SP-initiated Redirect + autoLogin で成功。Response と Assertion の両署名を検証。`auth_transaction.consumed_at`、`saml_replay`、`user_identity`、`user_session`、監査・outbox を確認。メール変更＋`samlNoAttributes` でも再ログイン成功（issuer+subject）。
- Entra: Assertion のみ署名の応答を `ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED=false` で検証成功。同じ Entra 応答を `true`（既定）にすると 401 で拒否され、セッション増加なし。
- 障害注入（すべて 401、identity/session なし）: `samlUnsigned`, `samlBadSignature`, `samlWrongCert`, `samlSignatureWrapping`, `samlWrongIssuer`, `samlWrongAudience`, `samlWrongDestination`, `samlWrongRecipient`, `samlWrongInResponseTo`, `samlExpired`, `samlNotYetValid`, `samlMissingNameId`。追加で `samlSha1` と `samlCommentInjection` も 401（comment injection は NameID と署名済みメール属性の接尾辞不一致をホスト検査で拒否）。
- IdP-initiated（`InResponseTo` なしの有効署名応答）は 401。DOCTYPE/ENTITY 入り XML は 401。期限切れ `auth_transaction` は 401。
- 同じ署名済み SAMLResponse の再送は 401、セッション・identity・`saml_replay` 行は増えない。

## 5. SCIM 受信

実装: `apps/server/src/modules/scim.ts`。ベース URL は `$ROCK_PUBLIC_URL/api/scim/v2`。すべての応答を `application/scim+json; charset=utf-8` で返し、エラーは SCIM Error schema（`schemas:["urn:ietf:params:scim:api:messages:2.0:Error"]`, `status`, `detail`, 必要なら `scimType`）です。

### 認証とテナント分離

- `Authorization: Bearer <token>` 必須。`ROCK_SCIM_TOKENS` の JSON（`{"token":"tenant-uuid"}`）または `ROCK_SCIM_TOKEN`+`ROCK_SCIM_TENANT_ID` からトークンを解決。
- トークンが無い・不一致は 401（`WWW-Authenticate: Bearer`）。トークンから決まるテナント以外のリソース ID は 404。本文の `tenantId`/`tenant_id` やクエリのテナント指定は無視する。
- トークン比較は SHA-256 ダイジェストの定数時間比較。監査ログにトークンは入れない。

### ルート

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/api/scim/v2/ServiceProviderConfig` | SPC リソース（patch/filter 対応） |
| GET/POST | `/api/scim/v2/Users` | 一覧（filter/startIndex/count）・作成（201） |
| GET/PUT/PATCH/DELETE | `/api/scim/v2/Users/:id` | 取得・全置換・部分更新・論理削除（204） |
| GET/POST | `/api/scim/v2/Groups` | 一覧・作成（201） |
| GET/PUT/PATCH/DELETE | `/api/scim/v2/Groups/:id` | 取得・全置換・部分更新・削除（204） |

### Users のマッピング

- SCIM の `id` = `app_user.id`。SCIM から見えるのは `user_name IS NOT NULL` のユーザー（SCIM 作成・同期ユーザー）。シードのローカル利用者は `user_name` が NULL のため SCIM 一覧には出ない。
- `userName` → `app_user.user_name`（必須、テナント内で大文字小文字を無視して一意）。重複は 409。
- `externalId` → `app_user.external_id`（NULL 可、一意制約違反は 409）。
- `emails` の primary / work / 先頭の値 → `app_user.email`（小文字化、一意制約違反は 409）。`emails[type eq "work"].value` 等の PATCH パスに対応。
- `name.givenName` + `name.familyName`（無ければ `name.formatted` / `displayName` / `userName`）→ `app_user.name`。応答の `name.givenName`/`familyName` は `app_user.name` を先頭スペースで分割して返す。
- `active` → `app_user.active`。`title` → `app_user.title`。
- 作成時の `role_id` は `ROCK_SCIM_DEFAULT_ROLE_ID`（非 admin のみ）または非 admin 最下位リーフロール。**SCIM の本文から `is_admin` やロールは付与できない**。env に admin ロールを指定した場合は 503 で作成拒否。
- 作成・更新・削除は `audit_event` と `outbox_event` に記録。読み取り（list/get）も `scim.user.list` / `scim.user.read` として監査する。

### PATCH / PUT の方言

- `Operations[]` の `op` は大文字小文字を無視（`Replace`/`replace`/`Add`/`Remove` 等）。
- `active` は boolean と文字列 `"True"`/`"False"`（大文字小文字無視）の両方を受け付ける。
- path なしの `{ "op":"replace", "value": { "active": false } }`（Okta の無効化）に対応。
- `displayName`、`name.givenName`、`name.familyName`、`name.formatted`、`name` オブジェクト、`title`、`externalId`、`userName`、`emails`、`emails[...].value` に対応。
- `urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:*`（department 等）は受理するが、`app_user` に対応列が無いため **保存しない**（応答にも出さない）。`title` は保存する。
- `PUT /Users/:id` は全置換。`userName` 必須、`active` 省略時は true。`active=false` なら同一トランザクションで `user_session.revoked_at=now()`。
- `PATCH /Users/:id` で最終的な `active=false` になった場合も同一トランザクションでセッションを失効。再び `active=true` にしても失効済みセッションは復活しない。
- `DELETE /Users/:id` は論理削除。`active=false, user_name=NULL, external_id=NULL` にし、セッションを失効させる。行は残るが SCIM の GET は 404 になる。メールは tombstone に残るため、同じメールでの再作成は 409 になる。
- **admin 保護**: 対象ユーザーのロールが `sales_role.is_admin=true` の場合、`PATCH active=false`・`PUT active=false`・`DELETE` は 403 で拒否し、変更もセッション失効も行わない。監査は `outcome='denied'`。

### Groups のマッピング

- `scim_group`（`id, tenant_id, role_id, display_name, external_id, created_at, updated_at`）と `scim_group_member`（`group_id, user_id, tenant_id`）を使用。
- `members` の `value` は SCIM User の `id`（`app_user.id`）。テナント内に存在し SCIM 可視（`user_name IS NOT NULL`）でなければ 400。**inactive な SCIM ユーザーはメンバーにできる**（mock-idp conformance が無効化済みユーザーをグループに追加するため）。削除済み（`user_name IS NULL`）や未知 ID は 400。
- `role_id` は `displayName` がテナント内の **非 admin** `sales_role.name` と完全一致した場合のみ紐付け。admin ロール名（例: `営業部長`）や一致なしは `role_id=NULL`。同じ非 admin ロールに複数グループを紐付けようとすると 409。
- グループの作成・更新・削除・メンバー変更は `scim_group`/`scim_group_member` のみを変更し、**`app_user.role_id` は自動変更しない**（所属変更は台帳のみ）。Rock の権限に反映するには別途アプリ側の対応が必要。
- PATCH は `displayName`、`externalId`、`members` の add/replace/remove、`members[value eq "<id>"]` の remove に対応。PUT は全置換。DELETE はグループとメンバー行を削除（204）。
- 作成・更新・削除は監査・outbox に記録。読み取りも `scim.group.list` / `scim.group.read` として監査する。

### 実測した SCIM テスト（`apps/server/test/scim.test.ts`）

- mock-idp の `scim-targets` に Rock のテストサーバー（`0.0.0.0` 動的ポート）を `http://host.docker.internal:<port>/api/scim/v2` で登録し、`/conformance` を **entra / okta 両方言で実行 → 24 pass / 0 fail / 0 warn**（両方）。
- トークンなし・誤りは 401 SCIM Error、別テナントのトークンでは他テナントのリソースが 404、本文の `tenantId` は無視されることを確認。`ROCK_SCIM_TOKEN` + `ROCK_SCIM_TENANT_ID` の単一トークン構成も確認。
- 作成 201・Location・schemas/id/externalId/meta、重複 userName（大文字小文字無視）・externalId・email は 409、`userName eq` / `externalId eq` フィルター、ページングを確認。
- Entra 方言 PATCH（Title Case、`"True"`/`"False"`、displayName/name/emails/title、enterprise 拡張は無視）と Okta 方言 PATCH（path なし active、PUT 全置換）を確認。
- 無効化直後に既存セッションで `GET /api/me` が 401、DB の `revoked_at` が設定されることを確認。DELETE は論理 tombstone で GET 404。
- admin ロールのユーザーに対する PATCH/PUT 無効化・DELETE は 403、active とセッションは維持。既定ロールは非 admin の最下位リーフ（西日本担当）、env に admin ロールを指定すると 503。
- Groups の CRUD、非 admin ロール名一致時の `role_id` 紐付け、admin ロール名では NULL、重複ロール紐付け 409、未知メンバー 400、Entra/Okta 両方言のメンバー PATCH、PUT、DELETE、メンバー変更後も `app_user.role_id` 不変を確認。
- `audit_event` に SCIM 操作（成功・拒否）と読み取り、`outbox_event` に作成・更新・削除イベントが入り、監査詳細に Bearer トークンが含まれないことを確認。

## 6. 監査・outbox

- 認証: `auth.oidc.login_started`, `auth.saml.login_started`, `auth.login`（成功）, `auth.oidc.login_failed` / `auth.saml.login_failed`（`outcome='failure'|'denied'`）, `auth.logout`, `auth.csrf_rejected`（Origin/CSRF 拒否）。
- SCIM: `scim.user.create/update/delete/list/read`, `scim.group.create/update/delete/list/read`。拒否は `outcome='denied'`（admin 保護等）、競合等は `outcome='failure'`。
- outbox: `auth.login_succeeded`, `scim.user.created/updated/deleted`, `scim.group.created/updated/deleted`。
- 監査詳細にはトークン・Cookie・SAMLResponse/Assertion XML・PKCE verifier は入れない。OIDC は issuer/subject/errorCode、SAML は issuer/subject/assertionId/reason、SCIM は userName/externalId/active/roleId/memberIds 等のみ。
- トークン不正による SCIM 401 はテナントを特定できないため監査しない。認証前のリクエストは監査対象外。

## 7. mock-idp での起動とテスト

### mock-idp 起動

```bash
docker run -d --name rock-mock-idp \
  -p 127.0.0.1:7070:7070 \
  -e MOCKIDP_BASE_URL=http://127.0.0.1:7070 \
  ghcr.io/ssojet/mock-idp@sha256:d92068e81b94fe465953dc198080ce9005a53518a3e1637bb953349deab76f14
```

- テストは mock-idp に専用テナント（`rock-oidc-*`, `rock-saml-*`, `rock-scim-*`）を都度作成し、終了時に削除する。既存のデモテナントや他テストの状態を変更しない。
- SCIM conformance は mock-idp コンテナから Rock のテストサーバーへ到達する必要がある。Rock テストサーバーは `0.0.0.0` の動的ポートで起動し、mock-idp には `http://host.docker.internal:<port>/api/scim/v2` を登録する。macOS Docker Desktop では追加設定なしで到達した。Linux の Docker Engine では mock-idp 起動時に `--add-host=host.docker.internal:host-gateway` を付ける。
- テスト用 DB はファイルごとに一意:
  - `rock_mvp_test_auth_oidc`
  - `rock_mvp_test_auth_saml`
  - `rock_mvp_test_scim`
- 各テストファイルは単独実行できる。

```bash
cd apps/server
export ROCK_ENV=test
node --test --test-concurrency=1 --test-reporter=spec test/auth-oidc.test.ts
node --test --test-concurrency=1 --test-reporter=spec test/auth-saml.test.ts
node --test --test-concurrency=1 --test-reporter=spec test/scim.test.ts
```

実測（Node v26.13.0、mock-idp 0.1.0）: OIDC **7/7 pass**、SAML **5/5 pass**、SCIM **6/6 pass**（conformance entra/okta 各 24/24 pass）。既存の dev モードテスト `test/api.test.ts`・`test/accesskit.test.ts` も通過。

### GitHub Actions の設定案

```yaml
jobs:
  identity:
    runs-on: ubuntu-latest
    services:
      mock-idp:
        image: ghcr.io/ssojet/mock-idp@sha256:d92068e81b94fe465953dc198080ce9005a53518a3e1637bb953349deab76f14
        env:
          MOCKIDP_BASE_URL: http://127.0.0.1:7070
        ports:
          - 127.0.0.1:7070:7070
        options: >-
          --add-host=host.docker.internal:host-gateway
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: jdx/mise-action@v5
      - run: mise exec -- pnpm install --frozen-lockfile
      - name: Wait for mock-idp
        run: |
          for i in $(seq 1 30); do
            curl -fsS http://127.0.0.1:7070/api/info >/dev/null && exit 0
            sleep 1
          done
          exit 1
      - name: Identity tests
        run: |
          cd apps/server
          export ROCK_ENV=test
          node --test --test-concurrency=1 --test-reporter=spec test/auth-oidc.test.ts
          node --test --test-concurrency=1 --test-reporter=spec test/auth-saml.test.ts
          node --test --test-concurrency=1 --test-reporter=spec test/scim.test.ts
```

- mock-idp は distroless で curl が無いため、Docker healthcheck ではなくランナー側のポーリングで待つ。
- `--add-host=host.docker.internal:host-gateway` は SCIM conformance 用。GitHub-hosted Ubuntu の Docker で利用できる。Rock 自体を同じジョブの service container にする場合は、SCIM の baseUrl をサービスラベル（例: `http://rock:8790/api/scim/v2`）にする。
- テストは mock-idp のデモテナントをリセットしない。専用テナントを毎回作成・削除する。DB はテストファイルごとに専用名を使う。
- 実際の GitHub Actions 上での実行は未確認（ローカル Docker Desktop で実測）。

## 8. 残リスク・制限

- **OIDC 初回のメール検証**: Entra は `email_verified` を送らないため、欠落を許容している。初回紐付けは署名済みメールクレームへの trust-on-first-use。明示的な false とメール欠落は拒否する。より厳格な運用はプロバイダー別ポリシーまたは事前プロビジョニングで対応する。
- **OIDC `at_hash`**: openid-client 6.9.1 はコードフローで `oidcWrongAtHash` を注入しても受理した（研究時の実測）。Rock は `at_hash` をセッション判断に使っていない。必要ならアプリ側で追加検証する。
- **SAML 初回のメール検証**: SAML には `email_verified` が無いため、署名済み Assertion のメール属性/NameID を検証済みとして扱う。初回は trust-on-first-use。
- **SAML 暗号化 Assertion**: `encryptAssertion` / `samlNotEncrypted` / `samlWrongEncryptionKey` は未実装・未検証。平文の署名済み Assertion のみ対応。
- **SAML RelayState**: 現状は無視し、成功後は常に `ROCK_LOGIN_SUCCESS_REDIRECT` に遷移する。元画面への復帰が必要なら、検証済み RelayState の許可リスト対応を追加する。
- **SCIM enterprise 拡張**: `department` 等は `app_user` に列が無いため保存しない。必要ならスキーマ拡張が別途必要。
- **SCIM の氏名分割**: `app_user.name` 1 列から `givenName`/`familyName` を先頭スペースで分割している。複数語の姓などは完全なラウンドトリップにならない。
- **SCIM の `meta.lastModified`（User）**: `app_user` に更新日時列が無いため `created_at` を返す。Group は `updated_at` を返す。
- **SCIM tombstone**: DELETE 後も `app_user` 行とメールは残る。同じメールでの再作成は 409。完全削除・匿名化は未実装。
- **SCIM グループと権限**: 既定ではグループ membership は台帳のみで、`app_user.role_id` には自動反映されない。管理者が `GET/PUT /api/admin/scim-settings`（Settingsの管理者パネル）でロール同期を有効にした場合のみ、`displayName` と完全一致する管理者以外のロールをメンバーへ反映する。管理者は降格せず、管理者が手動変更したロールは `scim_role_override` により上書きしない。複数グループで競合する利用者は変更せず監査ログを残す。ロール変更時はセッションを失効する。
- **SSO のテナント**: SSO ログインは `ROCK_TENANT_ID` の単一テナント。複数テナントの IdP ルーティングは未実装。SCIM はトークンごとに複数テナント対応。
- **静的 SCIM トークン**: ローテーション・期限・スコープは未実装。環境変数で管理し、漏洩時は差し替える。
- **dev モード**: 既定の `dev` は従来の `x-rock-user` で認証しない。本番・公開環境では必ず `ROCK_AUTH_MODE=sso` と HTTPS を使う。
- **型検査・テスト**: リポジトリ全体の `pnpm typecheck`・`pnpm build` が成功し、`pnpm test` は DB 5件＋サーバー175件（合計180件）が合格する。追加画面の実ブラウザ操作と実IdP環境での通し確認は未実施のため、本番前に実施すること。
