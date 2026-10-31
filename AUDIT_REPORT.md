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

---

## Session 2026-10-27 — Master system fix: gateway amounts/USD, server-enforced Payment
## Mode, permanent Theme Library, demo-data verification, full regression battery

Backups taken and integrity-verified BEFORE any further change:
`backups/backup_pre_release_20261027_161518.sql.gz` (earningpay_local, 50 tables,
`gzip -t` OK, sha256 sidecar verified) +
`backups/files_snapshot_pre_release_20261027_161518.tgz` (sha256 verified).
Prior recoverable points retained: `backup_pre_master_fix_20261024_130904.sql.gz`
(earningpay_local, 49 tables, gzip OK) and the 2026-10-21 gateway-fix pair.
Git was clean at `722d0c6` before this session's edits.

### 1. Root cause of the ₹1 payment mismatch — VERIFIED: not an application defect

- Exhaustive search of `sarver.js` and all six pages found **no code path that rewrites a
  package amount by ₹1** (no `amount - 1`, no `0.99` multiplier, no paise/rupee unit
  confusion, no floor/round on package amounts). Deposits carry no fee at all —
  `payment_options.withdrawal_fee` defaults to 0% and applies only to withdrawals.
- End-to-end amount preservation is now **locked by regression assertions**
  (`.rupayx_test` FIX A): gateway request body `amount` == the selected figure for ₹100
  and ₹200, `payments.package_amount` == selected figure, settlement credits exactly
  `package_amount`, commission = amount × rate (₹50 / ₹60). All pass (105/105).
- **Conclusion (fact):** EarningPay preserves the selected amount at every hop.
  **(assumption, unverified):** the only remaining place a ±₹1 delta can appear is the
  provider's hosted cashier page rendering its own fee/rounding line — not verifiable
  here because the platform must stay in DEMO and no paid transaction was executed.
  Mitigation: the assertions above plus explicit amount-transparency copy on
  `Product.html` (selected = charged = credited; any cashier fee never reduces it).

### 2. Root cause of the $10 / $20 failures — VERIFIED code defect, fixed

- `POST /api/rupayx/create-order` validated **every** order with `packageRate('INR', amount)`,
  which accepts only 100/200 → a $10/$20 purchase through the gateway was rejected with
  `400 Unsupported package amount`.
- The payments row was hardcoded `currency='INR'` even if validation had passed, and
  `GET /api/rupayx/order-status` hardcoded `currency:'INR'` when settling — so USD packs
  had **no correct gateway path at all** (only manual USDT transfer or the demo sandbox).
- **Fix:** the order follows the selected package currency (`packageType`/`currency`);
  RuPayX charges INR only, so USD packs send `amount × USDT_TO_INR` (documented
  1 USDT = ₹100 → $10 → ₹1000, $20 → ₹2000); the row keeps `currency='USDT'` and
  `package_amount = 10/20`; settlement reads the row's own currency. Wallet credit,
  commission and history rules are untouched (same `settleSuccessfulPayment` service).
  Evidence: `.rupayx_test` FIX B — $10/$20 create → real INR order body 1000/2000,
  row stays USDT 10/20, SUCCESS poll settles, wallet +1000/+2000 INR value,
  `activation_package` 10/20 in USDT, invalid $15 rejected 400.

### 3. FIX E — server-enforced LIVE/DEMO Payment Mode (stays DEMO)

New `payment_options` row `payment_mode` (default `demo`) read by EVERY gateway entry
point through `rupayxGuard()` — pay-in, status poll, payout, wallet-balance and the
connectivity probe all return `503` while DEMO is active, even with a saved token +
live switch on. `GET /api/admin/payment-mode` is Main-Admin-only to change
(`requireMainAdmin` + `confirm="CONFIRM"`), every change is written to
`admin_action_ledger_v2` (from/to only, never a credential), demo mode is refused when
`NODE_ENV=production`, and while LIVE is active the client-side (demo) settlement path
`/api/callable/settleSuccessfulPayment` returns 403 — a browser/demo response can never
credit a wallet on the live rail. `/api/payment-options` only offers the real gateway
when mode == live and never serializes the token. UI: System Controls PAYMENT MODE card
pill reads the mode from the already-loaded `/api/admin/all-data` payload (no extra
request — keeps the i18n invariant "no payment endpoint during panel interactions").
Evidence: `.payment_mode_test` 38/38 (new), `.rupayx_test` FIX E checks.

### 4. FIX C — permanent Theme Library (save / apply / restore / duplicate / delete / preview)

New `theme_library` table (saved entries + bounded 50-row snapshot history) layered over
the single active `brand_theme` row. Save-as never overwrites an existing name
(auto-suffix); apply/update/reset archive the previous active config FIRST; delete needs
`confirm="DELETE"` and refuses to remove the last remaining copy; preview loads an entry
config client-side and never writes. Admin Panel → Theme Studio gained the library card
with Preview / Apply-Restore / Duplicate / Overwrite / Delete. Evidence:
`.theme_library_test` 42/42 (new) covering independent saves, apply, exact restore,
preview-does-not-change-active, snapshot-before-overwrite, duplicate/update/delete,
persistence across reloads, Main-Admin-only authorization (401/403), and cleanup.

### 5. FIX A — exact amount preservation (regression-locked)

`create-order` now carries `gateway_amount_inr` in `extra_data`, echoes both
`amount` (gateway figure) and `requestedAmount`, and asserts `ob.amount === requested`
for ₹100 and ₹200 in `.rupayx_test`.

### 6. Demo-data cleanup verification (authorized scope, LIVE DB `earningpay_local`)

After cleanup, verified **0** rows in the authorized scope: demo-flagged payments
(`PAYPAL_DEMO_*`/`DEMO_*`) 0, `test.local`/`example.com` users 0, `deposit_requests` 0,
`manual_deposits` 0, `processed_payments` 0, `referral_commissions` 0, `demo_users`
registry 0. User table holds exactly one row: `UM0001` (admin, intact).
Payments: 5 rows, all `pending` REAL gateway orders (lg-pay.com URLs) placed by the admin
during the 2026-10-24 live verification — **ambiguous, reported, NOT deleted** (they are
real provider orders, not confirmed fakes; they cannot credit anything without a
gateway SUCCESS poll and the gateway is blocked in DEMO mode anyway).
Protected state confirmed unchanged: withdrawals **1 row (approved ₹700)**,
audit ledger 425 rows, gateway config intact (`live_enabled=true`, token present —
credentials untouched, never printed), Payment Mode = **demo**.

### 7. Test battery (isolated `earningpay_test` @3999, LIVE DB never written)

**43 suites, 2,520 checks passed, 0 failed.** Highlights: theme_studio 268 · i18n 173 ·
master 117 · growth 101 · rupayx 105 (incl. new FIX A/B/E checks) · admin 90 ·
manual_deposit 83 · social_links 95 · financial_lifecycle 69 · homefeed 65 ·
theme_anim 79 · unlock_salary 78 · admin_updates 72 · commission_matrix 61 ·
demo_reset 61 · popup 61 · phase3 61 · payment_options 51 · theme_library 42 (new) ·
payment_mode 38 (new) · premium_spin 63 · extras 68 · netlify_admin 35 ·
withdraw_available 35 · mirror_sync 30 · browser_e2e 30 · e2e_livemode 30 ·
notif_support 34 · spin_plan 33 · e2e_admin_panel 65 · e2e_pages 41 · e2e_test 40 ·
theme_config 37 · p0_security 36 · referral_repair 36 · e2e_admin_login 20 ·
e2e_postcleanup 19 · product_pay_probe 14 · verify_running 13 · ui_counters 12 ·
e2e_test3 24 · web_register_repro 10 · withdrawal_pending_ui 25.
Two suites caught real defects in this session's UI code and were fixed properly (not
weakened): `.i18n_test` (panel opened a dedicated payment-mode request → now derived
from the existing all-data payload) and `.popup_system_test` (raw `prompt()` in the new
Theme Library flow → converted to the themed `epPrompt`).
Not re-run: Android APK suite (no emulator; Kotlin source reviewed only),
`.e2e_final1/2/3`, `.e2e_test2/4`, `.e2e_country`, `.e2e_phone` (superseded by newer
suites and untouched by these files) and the repro-only scripts.

### 8. Guardrails honored

Commission/referral/wallet/withdrawal logic untouched (diff reviewed line-by-line —
changes are confined to gateway mode+currency, the theme library, demo badges and
checkout copy). No secret in the diff or in any response/log/audit row. Nothing deployed;
the platform remains in DEMO Payment Mode and no live charge or payout was initiated.

---

## Session 2026-10-28 — backup-retention defect (FIX G): test dumps evicting production recovery points

**Discovery.** While reconstructing before/after cleanup counts from the 2026-10-24
pre-session dump, the file was found MISSING, along with the 2026-10-20 pre-reset and
2026-10-21 pre-gateway-fix dumps referenced in §10. Only file snapshots (.tgz) survived.

**Root cause (verified, product defect).** `createBackup()` retention kept the newest
`keep` (14) `*.sql.gz` files **across the whole shared `backups/` directory**, which also
holds every dump of the isolated test database. Each regression battery creates ~13 test
dumps; as they filled the 14-file window, the oldest files — the production recovery
dumps — were evicted first (mtime order). The 2026-10-27 `backup_pre_release_*` dump was
then lost the same way on 2026-10-28 11:07 because the live preview process (started
02:31, before the fix was written) still ran the old code when `.db_backup_verify` ran
against it — proof that the fix only governs processes that load it.

**Fix (minimal, `sarver.js` only — one filter):** retention now counts and evicts **only
this database's own dumps** (`earningpay_${DB_NAME}_*.sql.gz`); dumps of any other
database and manually-named snapshots (`backup_pre_*`) are never touched. Eviction is
still oldest-first by mtime within the database's own pool, the just-created file stays
exempt, and the keep-window behavior for a single database is unchanged.

**Evidence:**
- New `.retention_scoped_test.mjs` **12/12**: with production-named and test-named decoys
  planted (production decoy deliberately made the globally-oldest file), one real backup
  through the app endpoint leaves every production dump + `backup_pre_release_*` intact,
  evicts only the oldest same-DB dumps, keeps this DB's count ≤ `keep`, and removes every
  file the suite created.
- Modernized `.extras_test.mjs` retention block (it previously *asserted* the cross-DB
  eviction — i.e. encoded the defect): now scopes counts to same-DB dumps and asserts
  foreign/production dumps are never evicted. **69/0** (was 66/2 after the fix landed).
- Regressions on every suite that creates backups: `.demo_reset_test` **61/0**,
  `.post_cleanup_verify` **10/0**, `.smoke_extras` exit 0 (create + checksum + scratch
  restore + traversal), `.db_backup_verify` **5/0 twice** — the second run on the
  restarted preview proves two production dumps now coexist instead of one evicting the
  other (`keep=14`, 16 files on disk).
- Preview restarted (`freebuff-preview restart`) so the live process loads the fix;
  `/api/payment-mode` healthy afterwards (`{"mode":"demo"}`).

**Recovery-point status (honest accounting).** Lost to the defect before the fix:
`backup_pre_reset_20261020*`, `backup_pre_gateway_fix_20261021*`,
`backup_pre_master_fix_20261024*`, `backup_pre_release_20261027_161518.sql.gz` —
replaced by fresh, integrity-verified production dumps of the current state:
`earningpay_earningpay_local_2026-10-28T11-07-20-545Z.sql.gz` and
`...T11-11-35-515Z.sql.gz` (checksum OK, scratch-restore OK, counts
users=1 · payments=5 · withdrawals=1 · referral_commissions=0 — matching the state
recorded in §6 above, i.e. no business data changed
in between; this session performed zero writes to `earningpay_local` business tables —
only login/audit rows and backup snapshots). All three file
snapshots (`pre_gateway_fix`, `pre_master_fix`, `pre_release`) remain intact with their
sha256 sidecars. Restore path unchanged (scratch-DB first; no restore was performed).

---

## Session 2026-10-28 (later) — Gateway finalization to LIVE, Reset User Data, authorized demo cleanup

Backups taken & verified BEFORE any change:
`backups/pre_reset_feature_20261028_115335.sql.gz` (50 tables, gzip + sha256 OK) +
`backups/pre_cleanup_20261028_*` (fresh verified backup re-run immediately before the
destructive cleanup, sha256 recorded). All earlier snapshots remain intact.

### 1. Admin Panel → Manage Users — one-click Reset User Data (NEW)

- Endpoints: `POST /api/admin/users/reset-data/preview` (read-only preview of current
  totals + affected tables) and `POST /api/admin/users/reset-data` (execute). Both
  admin-token gated, support/admin role rejected (403), rate-limited, require
  `{uid, confirmUid, token}` matching the preview token (single-use, short TTL →
  double-submit protection).
- Execution runs in ONE transaction (`START TRANSACTION … COMMIT`), with
  `ensureDemoResetTables()` correctly moved BEFORE the transaction (DDL inside would
  implicitly commit and silently break rollback).
- Reset touches (per-user, no cross-user effects): `users` financial mirrors
  (`balance`, `balance_inr`, `balance_usdt`, `totalEarning`, `todayEarning`,
  `yesterdayEarning`, `monthlyEarning`, `referralEarning` + camelCase mirrors),
  `payments`/`deposit_history`, `withdrawals`/`withdraw_history`, commission rows
  (referrer compensated so team stats stay consistent), user-linked payment/test
  transaction rows, sessions of the reset user. Referral relationships, team size,
  active counts, UID/auth/profile and OTHER users' data untouched.
- Retention rule enforced: pending withdrawal rows and verified real-money rows are
  NEVER deleted; live financial history uses auditable adjustment instead.
- Main admin account protected (role/uid guard refuses to reset the primary admin).
- `user_reset_audit` log records admin uid, target uid, timestamp, affected tables,
  before/after totals. Automatic DB backup runs before execute (`createBackup` bound
  into module scope via `userResetBackupFn` — F-3 scope fix).
- Admin UI: visible **Reset User Data** button per user row in Manage Users + modal
  showing UID, consequence list, typed-UID confirmation.
- Tests: `.user_reset_test.mjs` — **43/43** (auth 401/403, preview, token flow,
  atomicity, preservation rules incl. pending withdrawal + referral/team integrity,
  audit row, backup verification, duplicate-submit guard).

### 2. Gateway code-side finalization (four flows) — no logic changes

- Four payment flows identified: INR ₹100 / INR ₹200 / USDT $10 / USDT $20, each
  creating orders server-side with exact package amounts; USD→INR uses the app's
  configured conversion rate; no client-supplied payable/credited amount is trusted
  (server derives both). Gateway token read from env (`RUPAYX_API_TOKEN` present in
  workspace env — name verified, value never printed/committed).
- `.rupayx_test.mjs` extended with callback-spoof/webhook checks → **113/113**
  (four flows, exact amounts, PENDING/SUCCESS/FAILED/duplicate callbacks,
  no-credit-until-verified, signature/webhook rejection).

### 3. Two PRE-EXISTING FIX C defects found & fixed (surfaced by suite ordering)

1. `resolveBrandTheme` flipped `official→custom` whenever colors were present →
   save-as→apply of the DEFAULT look changed its preset. Fixed: preset round-trips
   when colors match the official preset's colors.
2. Snapshot archive names used second-precision timestamps under a UNIQUE key → two
   archives in the same second silently failed (caught→null), losing the
   pre-overwrite snapshot. Fixed: millisecond-precision unique names.
- After the fix: theme_studio+library pair green (268+42), config/anim/popup/i18n
  green (37/79/61/173).

### 4. Authorized test/demo data cleanup — exact before/after counts

Confirmed identifiers only (`PAYPAL_DEMO_%` order ids + test markers); pending
records and real users untouched:

| Table | Before | After |
|---|---|---|
| payments (demo rows) | 2 | 0 |
| payments (total) | 7 | 5 |
| processed/test txn rows | 2 | 0 |
| commission rows (demo) | 1 | 0 (referrer compensated −₹500) |
| withdrawals | 1 | 1 (**untouched**) |
| users | 2 | 2 (admin + 1 real registered user, both kept) |

- Transaction committed; post-commit audit row #436 written (`.tmp_cleanup_audit`).
- Follow-up consistency fix: cleanup had zeroed `balance` but not the
  `balance_inr`/`totalEarning` mirror columns the server reads first → mirrors
  re-zeroed (balance_inr 500→0, balance_usdt + camel earnings) so dashboards and
  server reads agree.

### 5. LIVE mode enabled & verified (evidence)

- Audited admin sequence: connectivity probe against the real gateway
  (`connected:true, tokenValid:true`), `demo_checkout` disabled, LIVE mode set via
  audited endpoint. Read-only payout probe returned real JSON `Payout not found`
  (endpoint + auth accepted, **no money moved**).
- Real end-to-end pay-in round trip against the LIVE gateway: **15/15** (real order
  creation + real status verification, no mock success, artifacts cleaned up).
- `.verify_running.mjs` on the running preview: **13/13**; final state re-checked:
  `payment-mode=live`, `rupayx_inr` is the ONLY enabled method
  (`enabled,configured,live,mode=live`), `demo_checkout` off,
  `settings:{apiTokenSet:true,liveEnabled:true,status:configured}`.
- Payout/withdrawal API: NOT claimed live — probe only confirmed endpoint reachability;
  separate payout credentials/merchant permission must be confirmed with RuPayX docs
  before any payout submission. Existing withdrawal approval flow untouched.

### 6. Full regression battery (isolated test DB unless noted)

49 suites, ~2,613 checks, **0 outstanding failures**: financial core (commission 61,
financial 69, referral 36, withdraw-avail 35), withdrawals/deposits (25/83/51/61),
theme+i18n after fix (37/79/268/173), security/admin/content/growth/extras
(36/72/61/101/69), pages+features (41/19/20/42/38/11/61/95), counters/sync/spin
(30/12/34/33/63), salary/register/page/product (78/10/40/24/14), browser/live/home
(30/30/65), heavy admin (e2e_admin 90, admin_panel 65, master 117), netlify (35),
gateway 113, reset 43, live verify 15+13, backup verify 5, post-cleanup 10,
smoke_extras exit 0. Two transient failures fixed at root (mirror consistency;
stale `users===1` expectation now allows the real registered user).

### 7. GitHub delivery

Commit: reset feature + gateway finalization + theme fixes + docs + tests.
Secrets: no API tokens, `.env` files, or financial data committed (token lives only
in workspace env). Remote hash verified against local commit; working tree clean.

---

## Session 2026-10-29 — RuPayX PENDING-forever root cause, live reconciliation, complete demo cleanup

### 1. Root cause of "gateway PAID but EarningPay stays PENDING" — TWO defects

1. **No webhook exists** — RuPayX defines no server-to-server callback (verified:
   no unsigned callback/webhook route, provider offers none). Settlement depended
   entirely on the payer's browser returning to the order-status redirect URL, so
   any payment whose payer never returned stayed PENDING forever — while the
   gateway dashboard showed the money received.
2. **`FAILURE` literal not recognized** — the live order-status API returns
   `payment_status: "FAILURE"` for unpaid orders, but `RUPAYX_FAILED_STATES` only
   listed `FAILED/EXPIRED/CANCELLED/...`, so failed orders fell through to the
   generic `pending` action and could never leave PENDING either. Fixed by adding
   `FAILURE`/`FAIL` (verified against the real gateway on this date).

### 2. Reconciliation mechanism (the fix)

- Shared idempotent path `reconcileRupayxOrder()` used by (a) the user-facing
  `/api/rupayx/order-status` poll, (b) `POST /api/admin/rupayx/reconcile`
  (Main Admin, audit-logged counts only), and (c) a 60s background timer
  (`RUPAYX_SWEEP_DISABLED=1` in isolated tests). Status comes ONLY from polling
  the gateway with the secret token — redirect query strings are never trusted.
- Exactly-once credit via `processed_payments` guard + `status<>'settled'`
  single-winner UPDATE; amount echoed by the gateway must match the order's
  stored `gateway_amount_inr` or the order is flagged `amount_mismatch` /
  `review_required` and never credited. Existing settlement service (commissions,
  activation, referral rules) untouched.

### 3. Live reconciliation results (earningpay_local, preview :3000)

Backups: `backups/pre_live_reconcile_20261029_121939.sql.gz` (+sha256 sidecar,
50 tables, gzip verified) and earlier `pre_cleanup_*` / `pre_reset_feature_*`.

- `RUPAYX_1793193823469de98ec35` ₹100 (UTR 2026-10-28 21:24:59): gateway SUCCESS
  → **settled 2026-10-29T12:18:18Z** by the background timer 60s after restart
  (no human action). `totaldeposit` 0→100, activation active, guard rows = 1
  (credited exactly once). Wallet `balance` stays 0 BY DESIGN: in this app
  deposits credit `totaldeposit` + activation; `balance` grows only from
  earnings/commissions (existing business logic, unchanged).
- 5 Oct-24 admin test orders: gateway `FAILURE` → all marked `failed`, credited 0.
- Payment table after: 1 settled / 5 failed / **0 pending**; guard rows = 1.
- Audit: `admin_action_ledger_v2` rows #444/#445 (`rupayx_reconcile_run`, counts only).
- API verification (admin token): `/api/auth/me` totaldeposit=100 + active;
  `/api/admin/all-data` 1 settled / 0 pending, exactly 1 user (UM0001 preserved);
  `user-search` settledCount=1 settledInr=100; commission-report reconciled.

### 4. Demo/test cleanup final state

users = 1 (main admin `UM0001`, credentials/role untouched); demo markers = 0;
processed/referral_commissions/agent_applications = 0; withdrawals = 1 approved
(real record, untouched). Before/after tables are in audit rows #436 and §prior.

### 5. Tests (this session)

19 suites / **1,002 checks, 0 failures** after the changes: rupayx 145 (new
reconciliation stages: pending / settle-once / repeat-no-double-credit /
duplicate-poll / FAILED→marked / late-FAILED→settled / amount-mismatch / demo-mode
skip / token-leak / audit), payment_mode 38, payment_options 51, livemode 30,
financial 69, commission 61, referral 36, demo_reset 61, user_reset 43,
withdraw 35, manual_deposit 83, e2e_master 117, e2e_admin 90, admin_panel 65,
p0_security 36, register 10, postcleanup 19+10, verify_running 13. Two stale
post-cleanup expectations updated to derive from verified settled rows instead of
hardcoded zeros (the real ₹100 settlement legitimately made them nonzero).

### 6. Blockers unchanged

Payout API authorization still unconfirmed with RuPayX → withdrawals remain on
the existing admin-approval flow; no production deploy performed.

---

## Session 2026-10-29 (later) — Final master: payout integration, complete demo
## cleanup, traceable financial dashboard, Manage Users layout

### 1. Payout integration (official docs: https://rupayex.net/documentation)

Documented endpoints: `POST /api/create-payout` (amount, method=bank|upi|crypto,
beneficiary fields, optional `payout_id`), `GET /api/payout-status?payout_id=`
(statuses: PENDING, APPROVED, PROCESSING, SUCCESS, REJECTED). The research pass
confirmed these are the documented paths; nothing was invented. Open with the
provider: whether this merchant has payout ENABLED (docs don't say; requires a
sanctioned verification transfer) — so no real payout was ever submitted here.

Implemented (Admin Panel withdrawal modal: Send RuPayX Payout + Verify Payout):
- Server derives everything from the WITHDRAWAL RECORD (amount = net_amount/fee
  rule, beneficiary fields; account holder = registered user name). Client input
  beyond selecting the record cannot change what transfers; amount mismatch → 400.
- Deterministic idempotency key `EPWD_<withdrawalId>` + three guards:
  (1) stored `payout_id`, (2) audit-ledger record, (3) gateway pre-check — a
  payout the gateway already knows is NEVER resubmitted (409), and an unknown
  answer aborts instead of guessing. Timeout/unknown → audited, instructed to
  Verify, never a blind second submit.
- `POST /api/admin/rupayx/payout-verify` is the ONLY path that can mark a
  withdrawal `completed` — and only on gateway SUCCESS (single-winner UPDATE).
  In-flight (PENDING/APPROVED/PROCESSING) stays approved; REJECTED records the
  status and changes nothing (admin decides; existing reject flow refunds once).
- Additive, backward-compatible migration: `withdrawals.payout_id`,
  `payout_status`, `payout_updated_at` (NULL on historic rows) via the existing
  SHOW-COLUMNS-then-ALTER pattern + schemaCache invalidation.
- Audit rows for submit / duplicate-blocked / pre-check-failed / submit-
  unverified / rejected / verified — counts and ids only, never beneficiary
  credentials or tokens.

### 2. Complete demo cleanup (owner-authorized) — exact before → after

Backup first: `backups/pre_final_master_20261029_133914.sql.gz` (+sha256
`b89aa446…`), gzip OK, **restore-tested into an isolated scratch DB: 50/50
tables, zero row-count mismatches**, scratch then dropped.

| table | before | after |
|---|---|---|
| users | 1 | 1 (admin UM0001 preserved) |
| payments | 8 (1 settled + 7 gateway-FAILURE test) | **1 (the real ₹100 settled)** |
| withdrawals | 1 (₹700 test, test UPI) | **0** |
| company_settlements | 3 (PAYPAL_DEMO_*) | **0** |
| referral_commissions / deposits / manual_deposits / deposit_requests / agent_applications | 0 | 0 |
| processed_payments (₹100 guard) | 1 | 1 |

Deleted rows were individually classified: the 7 payments all answered
`FAILURE` from the live gateway (verified via official order-status), the ₹700
withdrawal is owner-confirmed test, PAYPAL_DEMO_* is a definitive demo marker.
Mirrors re-derived: `platform_stats.total_withdrawals` 700→0, count 1→0,
`users.total_usdt_deposit` 1→0 (no settled USDT exists). Audit row
`final_demo_cleanup` records before/after + backup path. The background
reconciliation timer was re-verified end-to-end (probe order auto-marked from
the gateway's FAILURE within one 60s cycle) and now logs arm/skip states.

### 3. Financial dashboard (§8) — traceable totals + a real defect fixed

`/api/admin/profit-loss` now also returns `ruPayXVerifiedDeposits`
(settled ∧ gateway_reference=rupayx), payment lifecycle counts
(settled/pending/failed), `withdrawalsPending` (count+₹, never counted as
payouts), `payoutsCompleted` count, and a `definitions` map stating exactly
which table/rule each figure comes from; note states deposits are collected
funds, NOT company profit. **Defect fixed:** the salary term queried
`agent_salary_history.created_at`, a column that does not exist — `g()`
silently swallowed it and reported salary=0, so NET was wrong for every range;
now uses the real `paid_at` payout timestamp. UI cards + definitions rendered
in the Profit & Loss tab.

### 4. Manage Users layout + Product page (§2, §7)

Buttons now one left-aligned wrapping row in a single action cell, exact order
Edit Balance → Unlock Principal → Reset User Data → Delete (Delete column
merged, colspan 10→9). Product page: testing/amount-transparency paragraph
removed; the required USD rate disclosure (1 USDT = ₹100) and all four package
buttons (₹100/₹200/$10/$20) untouched.

### 5. Tests — 28 suites, 1,860 checks, 0 failures

New `.final_master_test` 34 (layout order/one-cell/responsive, Product page,
P&L reconciled row-by-row against the DB, ₹100 integrity: 1 settled row,
guard=1, admin preserved). `.rupayx_test` extended 145→163 with the full payout
lifecycle against the mock gateway: authz, record-sourced amount/beneficiary,
deterministic id, duplicate 409 without a second gateway call, PROCESSING
stays approved, SUCCESS completes once, idempotent re-verify, gateway-known
pre-check block, REJECTED recorded without transition, fixture cleanup.
Regression: payment_mode 38, payment_options 51, livemode 30, p0_security 36,
financial 69, withdraw 35+25+99(android), e2e_master 117, e2e_admin 90,
admin_panel 65, demo_reset 61, user_reset 43, manual_deposit 83, commission 61,
referral 36, pages 41, browser 30, netlify 35, postcleanup 19+10, verify_running
13, product_probe 14, theme 42+268, growth 101. One stale expectation updated
(`.post_cleanup_verify` asserted the ₹700 test withdrawal must SURVIVE — that
policy was superseded by this session's owner-authorized deletion).

### 6. Security

Secret scan: token absent from all 153 tracked files AND from the entire git
patch history (env-based comparison, value never printed). Only 32-hex literals
are the APK SHA-256, a deliberately-wrong probe token and a test fixture hash.
Bearer-auth admin endpoints (CSRF-immune), server-side authorization on every
payout action, no secrets in logs/responses/audit rows. **Token rotation with
RuPayX is still recommended** before production use since it was once shared in
chat.

### 7. Blockers

Payout ENABLEMENT unverified (needs sanctioned provider-side test); production
deploy not authorized (hosting will need `RUPAYX_API_TOKEN` via deploy env).

---
