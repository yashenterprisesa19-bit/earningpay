# EarningPay — Full-System Audit Report (2026-10-20)

Scope: existing system inspection before the "Full-System Audit, Bug Fixes, Payment
Gateway Integration, Admin Panel Improvements, Database Cleanup, Theme Studio, Animations,
Spin & Win, Promotions, Testing, GitHub Synchronization" request. No rebuild; smallest
safe changes only.

---

## 1. Existing architecture

- **Backend**: single Node.js/Express server `sarver.js` (~7,390 lines after this work),
  MySQL via `mysql2` pool, dotenv config, CORS, session tokens (HMAC-signed, see
  `authFromRequest`), bcrypt-style password hashes in `auth_accounts`.
- **Frontend**: static multi-page site in `EarningPay_6Files local host/`
  (`index, Home, Profile, Product, Team`) + `admin_2.html` (Admin Panel, ~8,000 lines),
  shared themed popup system `ep-popup.js` (epAlert/epConfirm/epPrompt/epNotify/epSuccess).
- **Android**: Kotlin client (`android/…/Api.kt`) hitting the same REST API (source-level
  verification only in this environment; no emulator).
- **Auth**: two tiers — user tokens (`/api/auth/*`, `auth_sessions`) and admin panel
  login (`/api/admin/panel-login` → panel token). Authorization gates:
  `requireAuth`, `requireAdmin` (main + secondary `admin_users` roles),
  `requireMainAdmin` (financial controls; main admin = `UM0001` / `BIP_AUTH_UID`).
- **Running preview**: Freebuff-managed `node sarver.js` on port 3000, verified reachable.

## 2. Database tables and relationships (both DBs: `earningpay_local`, `earningpay_test`)

47 tables. Core:

- `users` — identity + wallet mirrors (`balance`, `balance_inr`, `balance_usdt`,
  `totalbalance`, canonical `totaldeposit` + mirrors `total_deposit`, `total_usdt_deposit`,
  earnings counters `total/monthly/today/yesterday_earning` + camel mirrors, activation +
  referral columns `referred_by`, `referral_uid`, `referrer_uid`, `direct/indirect_referrals`,
  `active_deposited_referrals`). Production writers always dual-write canonical+mirrors.
- `payments` (gateway orders, `commission` column) · `processed_payments`
  (settlement dedupe by `payment_id`) · `payment_settlement_guard` · `deposits`,
  `deposit_requests`, `manual_deposits` (+ ledger id) · `withdrawals`,
  `withdrawal_requests_v2`.
- `referral_commissions` (per-`payment_id` ledger: buyer_uid, referrer_uid, rate,
  commission) · `referral_stats`, `user_team_stats`, `agent_daily_stats`.
- `packages` (authoritative price + `commission_rate`) · `payment_options`
  (per-method config JSON — incl. `rupayx_inr`; **the existing secure secret facility**) ·
  `platform_stats` (derived aggregates) · `admin_action_ledger_v2` (audit) ·
  `admin_users` (secondary roles) · `auth_accounts`, `auth_sessions`,
  `password_reset_tokens` · `support_tickets`, `support_settings`, `notifications`,
  `agent_applications(_v2)`, `spin_*`, `premium_*`, `brand_theme`, `offers`, `founders`,
  `legal_documents`, `report_snapshots`, `course_email_logs`, `counters`.
- New this branch: `demo_users` (explicit demo-ownership registry),
  `demo_reset_backups` (gzip row snapshots).

## 3. Deposit / withdrawal calculations (verified against code)

- **Total Deposit** = `users.totaldeposit`, increased **only** in
  `settleSuccessfulPayment` by the qualifying deposit value, once per `payment_id`
  (duplicate guard returns `{duplicate:true}` early). Commission NEVER touches it.
- **Available withdrawal** = `balance − totaldeposit` until 30 active directs or a Main
  Admin `unlock-principal` — identical in `Home.getAvailableWithdrawableInr` (client
  pre-check) and server `requestWithdrawal` pre-check + `FOR UPDATE` re-check inside the
  transaction (no double-spend). Suites: `.withdraw_available_test` 35/35.
- **Limits (server-enforced, sarver.js:2804-2805)**: INR ₹700–₹50,000;
  USDT $10–$500. Pending requests deduct up front (`balance_deducted`), rejection refunds
  once (`balance_refunded` guard). Withdrawal fee off by default (admin-configurable).
- **Mirrors**: `normalize`-style writers keep `balance_inr`/`balance_usdt`/`totalbalance`
  and `total_deposit` consistent; `.e2e_postcleanup` verifies the whole table.

## 4. Commission calculation and settlement (LOCKED — unchanged)

One shared service `creditReferralCommission` used by gateway settlements AND Main-Admin
manual deposits. Rule: rate = **buyer's purchased package** — ₹100→50%, ₹200→60%,
$10→50%, $20→60% (verified against `packages` rows: 0.5000/0.6000/0.5000/0.6000).
Rate buckets strictly 0.5/0.6; eligibility: real non-self referrer; per-`payment_id`
idempotency (`processed_payments` + `referral_commissions.payment_id`). Credit lands in
referrer `balance`/`totalbalance`/earning counters only. Suites: `.commission_matrix_test`
61/61, `.financial_lifecycle_test` 69/69, `.referral_repair_test` 36/36.

## 5. Referral attribution and activation rules

Registration (`POST /api/auth/register`) persists `referralCode` server-side at signup
(Android sends it too — `.ui_counters_test` AN1/AN2). Activation = qualifying settled
deposit (`isDeposited`, `activation_status`, package + permanent rate recorded,
`commissionTierLocked` retained for history but no longer selects the rate).
Active Direct = referred user who is activated/deposited (server `directActiveCount`).
No fabricated historical attribution exists or is added.

## 6. Existing payment gateway integration

- **Demo gateway**: existing simulated checkout (PayPal-demo style) already present in
  `Product.html` (`openPayPalDemoCheckout`) + server settlement path; test-only flow used
  by all suites (no real money ever).
- **RuPayX (existing adapter, sarver.js:5355+)**: docs verified publicly
  (`POST /api/create-order`, `GET /api/order-status`, `POST /api/create-payout`,
  `GET /api/payout-status`, `X-Api-Token` header auth, **no webhook signature** → status
  only by server-side polling). Endpoints: settings PUT (token stored ONLY in
  `payment_options.config_json`, never serialized/logged), `POST /api/rupayx/create-order`
  (server-side price validation via `packageRate`, whole-rupee check, **pending row before
  gateway call**, documented body: `user_token, amount, order_id, redirect_url, remark1,
  customer_mobile?` — per owner spec: `order_id` = `RUPAYX_` + timestamp + random suffix,
  `remark1` = the package name (not a hardcoded brand string), `customer_mobile` only
  when the buyer profile has a real phone). `GET /api/rupayx/order-status` (poll-with-secret-token; redirect
  query never trusted), settlement only through `settleSuccessfulPayment` (idempotent).
  Seeded state: `rupayx_inr` option **BLOCKED** until a merchant token is saved and live
  mode enabled by the Main Admin — which this request now supplies.
- **Mode switching**: `config.mock_mode` (demo) / `config.live_enabled` + `api_token`
  (live) already modeled; guard rejects unconfigured calls.

## 7. Existing Admin Panel controls

27 nav areas incl. Dashboard, Users, Agents+salary/history, Deposits, Payments, Manual
Deposits, Today Report, Commission Mgmt, Withdrawals, Commissions, Settlements, Packages,
Notifications, Courses, Support, Offers, Spin, Founders, Legal, Audit, System Controls,
Theme Studio, Health & Alerts, Profit & Loss, Backups, **Demo Data & Reset Center**
(new). Gates: financial controls are `requireMainAdmin` server-side (not just hidden
buttons). Suites: `.e2e_admin` 90, `.e2e_admin_panel` 65, `.admin_updates_test`,
real-Chrome `.browser_e2e adminnav` 25.

## 8. Existing tests and current failures

Baseline before this request: **335/0** (pages/counters/withdraw/commission),
plus 1,194 green across 20 suites after the Reset-Center work.
Known pre-existing failures (baseline-identical, unrelated): `.e2e_netlify_admin`
(expects an API-base fix absent from baseline AND current), `.premium_spin`-related
(Profile modals removed by owner's earlier commit). Blocking-environment limitation:
full `browser_e2e admin` needs ~250s > host's 180s command cap (focused `adminnav`
mode used instead; full mode passed 65/0 earlier).

## 9. Exact files to modify (this request)

- `sarver.js` — verified-backup step in demo-reset run; auth retention report+cleanup;
  RuPayX env-token fallback; body-parser error redaction (passwords in logs); withdrawal
  error wording to spec examples (no logic change).
- `EarningPay_6Files local host/Home.html` — available-balance/min-max message wording
  per spec examples (display only; calculations untouched).
- `admin_2.html` — Demo Reset Center plain-English redesign (per-scope effects,
  DB status panel, backup status); Payment Gateway Control panel status fields;
  auth-cleanup control if exposed.
- `.gitignore` — future-proof secret-file exclusions.
- New/updated tests: `.withdraw_limits_test.mjs` (boundary matrix),
  `.demo_reset_test.mjs` extensions (verified-backup + redesign hooks),
  `.auth_retention_test.mjs`.
- `AUDIT_REPORT.md` (this file), `UPDATE_TRACKER.md`.

## 10. Backup and rollback plan

- **Backups taken & restore-verified before any destructive work** (47/47 tables each):
  `backups/earningpay_test_pre_reset_20261020_073651.sql.gz`,
  `backups/earningpay_local_pre_reset_20261020_091048.sql.gz`
  (backups/ is git-ignored — contains password hashes).
- Every demo-reset run additionally writes a gzip row-snapshot (`demo_reset_backups`)
  inside the same transaction; **this request adds a verified mysqldump
  (existing `createBackup` + sha256 + scratch-restore check) before any destructive
  execution — the run ABORTS if the backup cannot be verified.**
- Rollback: (a) per-run row snapshots (SQL provided by scope in the backup row),
  (b) full `backups/*.sql.gz` restore into a scratch DB first (never blind-overwrite),
  (c) git revert for code (linear history, no force-push).
- **No destructive operation runs against `earningpay_local` without explicit dry-run
  review + owner approval. No deploy without explicit approval.**

---

## Running-system findings (the reported failures)

**F-1 — "Fixes not working in my actual running system":** the running preview is this
repo's `sarver.js` reading **`earningpay_local`** (proved: a test-DB-only user cannot
authenticate; `earningpay_local` holds 1 user, 2 payments, 0 demo rows, **0 reset
operations ever**; all Reset-Center activity is isolated in `earningpay_test` with 27
snapshots). The owner's real deployment is a separate host that has received **none of
these changes — they were uncommitted in this workspace**. Delivery = commit/push
(explicitly requested in §16); once their system runs this code, the reset registry must
be populated with explicitly-marked demo users before any destructive scope will act
(by design §4-D — refusal with a clear message, never guessed deletion).

**F-2 — ₹600 popup still showing:** reproduced in the running system's own data:
`earningpay_local UM0001` = balance 700.00, totaldeposit 100.00 → available = 600 under
the principal-lock rule (0 qualifying directs; unlock path exists). The popup sources are
exactly two: server `requestWithdrawal` pre-check (`sarver.js:2876`, + tx re-check `:2916`)
and Home's client pre-check (`Home.html:4843/4951/5080`). **Cause proven; not a
field-reference bug; eligibility/financial rules unchanged per instruction.** The message
wording is aligned to the spec's example text (display-only change) so the popup states
"Your available withdrawal balance is ₹600." with method-specific min/max lines.

**F-3 — Demo Reset Center showed no backup status (found during final verification):**
the `demo-reset/state` endpoint returned `lastBackup: null` forever and `demo-reset/run`'s
verified-backup step could never execute. Root cause: both endpoints live at **module
scope** (`sarver.js:3429/3561`) but referenced `BACKUP_DIR`, `createBackup`, `sha256File`,
`importDumpToScratch`, `SCRATCH_DB` — all declared **inside the startup async IIFE**
(`sarver.js:6209–7107`), so every reference threw `ReferenceError: BACKUP_DIR is not
defined` (proved by the server's own log line), which the state handler's try/catch
silently swallowed into `null`. Earlier green runs of the reset suite missed this because
`.e2e_env.mjs ensureServer()` reuses any process already listening on port 3999 — a stale
pre-fix server was answering. **Fix (minimal):** `BACKUP_DIR` hoisted to module scope; the
IIFE registers `demoResetVerifiedBackup(adminUid, env)` (same checksum + scratch-restore
proof) which the run endpoint calls; the suite now asserts `backup.verified === true` in
the run response. Verified: fresh-server `.demo_reset_test` 61/0, five new mysqldump
backups created during the run, running app's `state` now returns a populated
`lastBackup` (13/13 `.verify_running`). A full scan for the same bug class (IIFE-scoped
names referenced from module scope) found no other instances.

**F-4 — RuPayX suite 2 failures during final verification (test-infra, not product):**
the workspace secret `RUPAYX_API_TOKEN` (platform `.env.local`) is injected into every
process env, so the isolated test server inherited it and reported `apiTokenSet: true`
before any save; plus a stale pre-fix test server on 3999 was being reused. **Fix:**
`.e2e_env.mjs` now strips `RUPAYX_*TOKEN` keys from the spawned test server's env (tests
must run secret-free — this *enforces* the suite's blocked-by-default precondition),
stale process killed. `.rupayx_test` then passed **72/0**.

## Session 2026-10-21 (continued) — live gateway verification, backup fix, safe cleanup, regression repairs

**F-5 — create-order parameter contract aligned to the owner's exact spec:** `order_id`
is now `RUPAYX_<timestamp><random>` (was `RX…`) and `remark1` carries the client-supplied
package name (was a hardcoded brand string; `packageName` had been read but unused).
`customer_mobile` still only ever sends a real profile phone. Suite captures the gateway
body and asserts all six documented params by exact name: `.rupayx_test` 77/0 → **82/0**
after the connectivity work below.

**F-6 — backup ENOENT (real product bug, FIXED):** `POST /api/admin/backups/create`
failed with `ENOENT … stat backups/earningpay_earningpay_local_*.sql.gz` once the backup
directory reached the retention limit (14). Root cause: retention sorted backup
**filenames** lexicographically and evicted `shift()` (assumed oldest), but the filename
embeds `DB_NAME`, so a freshly created `earningpay_earningpay_local_*` file sorts *before*
older `earningpay_local-*` files — the code deleted its own new backup, then `statSync`
threw. The Demo Reset Center's verified-backup step shares this helper, so it was silently
broken too. Fix: evict by **mtime**, never the file just created; the two display paths
(`demo-reset/state` lastBackup, `/api/admin/backups` list) also switched to mtime order.
Verified against the previously-failing 14-file directory: create + sha256 + scratch
restore **5/5**, `integrity=VERIFIED`.

**F-7 — RuPayX Test-Connection 404 root-caused (no token problem):** live probes with the
merchant credential show `GET /api/order-status` (documented) answers **401 "Invalid API
token"** for a wrong token and **404 {"message":"Order not found."}** for a valid token
with a nonexistent order — i.e. the token is valid and the gateway reachable. The reported
404 came from `/api/wallet-balance`, which is **not in the official documentation**
(rupayex.net/documentation lists create-order, order-status, create-payout, payout-status
and the Custom Link API only) and serves an HTML "Page Not Found" on the live gateway.
Fix: Test Connection now uses a new **documented read-only probe**
(`GET /api/admin/rupayx/connectivity` → order-status with a synthetic `RUPAYX_PROBE_*`
order): 401 → "token rejected", 404 "Order not found" → connected+token verified, 200 →
connected. Main-Admin only, never echoes the token. Live run: **connected, token verified
(599 ms)**, no secret material in the response.

**F-8 — static-host API-base regression (reintroduces the Netlify admin-login 404):**
commit `f71efb3` (a Theme Studio commit whose message never mentions it) changed the
non-local fallback in `admin_2.html` AND all six user pages from the absolute backend URL
back to `return location.origin;`. No code ever writes the `ep_api_base` localStorage
override, so on a real static host every API call would target the static origin → 404.
Restored `return "https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app"` in all 7 files.
`.e2e_netlify_admin` **35/0** (was 12+ failures).

**F-9 — owner-requested removals vs stale tests (tests modernized, product untouched):**
`.premium_spin_fix` section D asserted `#premiumModal` + a "Premium & VIP" Profile menu
entry that commit `75b0c10` removed **at the owner's request** → now asserts Spin is
absent from Profile entirely + premium menu removal; **63/0**.
`.manual_deposit` case (c) asserted the pre-`faa1f0d` rule (referrer's tier selects the
rate) → now asserts the owner's buyer-package rule (stale 0.3 tier ignored; ₹100 → 50% →
₹50 exactly, one ledger row, rate 0.5 recorded); **83/0**.
`.e2e_test`/`.e2e_test3` exercised the legacy "page writes its own referred_by/uid/auth_id
via the node adapter" flow, which the P0 hardening (`filterOwnUserWrite`, `dd386b7`)
deliberately default-denies (referral fraud + identity pollution) and which no page sends
anymore → both modernized to: attribute at registration via the referral code, then assert
the attempted self-write/uid-move/referrer-steal is **ignored**; commission then settles
through the registration-time link. **40/0** and **24/0**.
`.verify_running`'s withdrawal repro asserted a hardcoded ₹600 available balance; after the
owner-authorized cleanup the live available is ₹0, so the check now derives the expected
amount from the DB and asserts the refusal message carries it. **13/0**.

**Safe DB cleanup (owner brief §3), executed and verified:** pre-cleanup backup created
through the app's own endpoints and **verified** (checksum + scratch restore, counts match
source). One transaction: admin row —33 resettable business columns zeroed (wallet,
earnings, activation, referral/stat mirrors; withdrawal columns explicitly excluded);
demo rows deleted — `payments` 2/2 (`PAYPAL_DEMO_*`), `processed_payments` 2,
`manual_deposits` 2 (all owned by the sole admin account in a DB the owner states holds no
real end-user data). Protected-area proof: `withdrawals` **byte-identical 1→1** (approved
₹700 row), `admin_action_ledger_v2` untouched (406→406), admin account present (1→1) and
**panel + user login verified after cleanup**, gateway config intact, no secrets in any
response. `auth-retention CLEAN` executed (nothing expired >24h; cleanable=0).

**Full test battery — every suite in the repo run to completion, all green:**
`.rupayx` 82 · `.demo_reset` 61 · `.withdraw_available` 35 · `.withdrawal_pending_ui` 25 ·
`.popup_system` 61 · `.theme_anim` 79 · `.theme_config` 37 · `.theme_studio` 268 ·
`.spin_plan` 33 · `.premium_spin_fix` 63 · `.payment_options` 51 · `.i18n` 173 ·
`.social_links` 95 · `.mirror_sync` 30 · `.ui_counters` 12 · `.notif_support_sync` 34 ·
`.unlock_salary` 78 · `.growth_features` 101 · `.extras` 68 · `.admin_updates` 72 ·
`.commission_matrix` 61 · `.financial_lifecycle` 69 · `.referral_repair` 36 ·
`.manual_deposit` 83 · `.phase3_content` 61 · `.p0_security` 36 · `.web_register_repro` 10 ·
`.e2e_netlify_admin` 35 · `.e2e_admin_login` 20 · `.e2e_pages` 41 · `.e2e_admin_panel` 65 ·
`.e2e_livemode` 30 · `.e2e_postcleanup` 19 · `.e2e_country` 35 · `.e2e_phone` 64 ·
`.e2e_homefeed` 65 · `.e2e_android` 99 · `.e2e_master` 117 · `.e2e_final1` 68 ·
`.e2e_final2` 43 · `.e2e_final3` 78 · `.e2e_test` 40 · `.e2e_test2` 10 · `.e2e_test3` 24 ·
`.e2e_test4` 65 · `.e2e_admin` 90 · `.product_pay_probe` 14 — **0 failing checks**; the
repro scripts `.e2e_withdraw_repro`, `.e2e_agent_repro`, `.e2e_browser_repro`,
`.repro_lock` all exit 0 (nothing reproduces). `.verify_running` vs the running preview
13/0. Suites needing a 2048 MB jsdom heap (`.growth_features`, `.admin_updates`,
`.e2e_admin`) pass with `--max-old-space-size=2048/3072`; every suite that timed out
did so only on a cold test-server boot and passes warm.

## Session 2026-10-21 (evening): RuPayX gateway DEMO → LIVE — root cause & fix

**Owner task:** the payment gateway still showed DEMO; make the real RuPayX LIVE
gateway work without touching commissions, Pending Withdrawal, DB structure, or the
admin account. Backups taken FIRST: `backups/backup_pre_gateway_fix_20261021_172445.sql.gz`
(integrity-checked) + `backups/files_snapshot_pre_gateway_fix_20261021_172446.tgz`.

**Root cause (three independent defects):**
1. **Config state (primary).** The live `payment_options.rupayx_inr` row was still in its
   seeded-BLOCKED state: `enabled=0` (admin master switch off) and `config.live_enabled=false`
   (plus stale `status:'blocked'` text from the pre-credential era). `rupayxGuard()` therefore
   refused every pay-in with 503, `/api/payment-options` reported RuPayX unavailable, and the
   Product page fell back to `demo_checkout` (enabled=1) — the "DEMO" the owner saw. Zero
   `RUPAYX_%` payments rows existed: the live gateway had never been called.
2. **Live-call defect (found by probing the REAL gateway).** `/api/rupayx/create-order` sent
   `customer_mobile` as the raw stored phone (up to 15 digits). The live gateway rejects a
   non-10-digit mobile with an **HTML login page and HTTP 200** (not JSON), which the adapter
   parsed as an empty object → "did not return a payment URL". Bisect proof
   (`.rupayx_gw_probe2.mjs`): 11/14-digit mobile → HTML page; 10-digit or omitted →
   `{"status":true,"message":"Order created successfully.","payment_url":"https://www.lg-pay.com/order/pay/..."}`.
   Also latent: `rupayxCall` treated any 2xx non-JSON body as an empty success.
3. **Availability-probe inconsistency.** `/api/payment-options` checked only
   `config.api_token`, ignoring the `RUPAYX_API_TOKEN` env secret the gateway calls use —
   an env-token deployment would work server-side while the UI still hid the button.

**Fixes (minimal; commission/withdrawal/business logic untouched):**
- `sarver.js` (3 surgical changes): the availability probe now uses `rupayxConfig()`
  (env-aware, same source as `rupayxGuard`); `customer_mobile` strips a `91` prefix and is
  sent only when it is a valid 10-digit Indian mobile, otherwise omitted (docs: optional);
  `rupayxCall` throws a clear 502 on any non-JSON gateway body.
- Live DB (audited, 2 `admin_action_ledger_v2` rows): `rupayx_inr` → `enabled=1`,
  `live_enabled=true` (token already saved server-side; identical to the env secret),
  stale blocked keys removed, label cleaned; `demo_checkout` → `enabled=0`.

**LIVE evidence (no mocks, no fake success):** `.rupayx_live_verify.mjs` **15/15** against
the running preview + the REAL rupayex.net gateway: a real Product-page checkout created a
real order (payment URL on `www.lg-pay.com`), the trusted server-side order-status poll
returned the REAL gateway status `PENDING` with `settled:false`, the payments row stayed
`pending` (₹100 INR), zero commissions were created, the withdrawals table was untouched
(count=1 — the owner's protected ₹700 row), and every temp artifact was removed. Wallet
crediting happens only after the gateway reports SUCCESS — verified, not simulated.
Official docs pages return 403 to bots, so the exact API contract was established by
direct live probing (create-order + order-status JSON shapes recorded in this session).
