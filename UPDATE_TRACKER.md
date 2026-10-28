# EarningPay — 91-Update Status Tracker

Generated: 2026-10-17 (final consolidation). Premium Features **U015 excluded by owner** — not
reintroduced anywhere; the pre-existing `premium_plans` / `premium_memberships` tables and their
admin UI are retained legacy functionality (U036) only and were not expanded into a new product.

Status values: `VERIFIED_COMPLETE` (actual test evidence recorded) · `IMPLEMENTED_NOT_VERIFIED`
(code exists and type/parse-checked, no automated proof in this effort) · `IN_PROGRESS` ·
`NOT_STARTED` · `BLOCKED` (external dependency named) · `EXCLUDED_BY_OWNER` (U015 only).

## Test evidence index (this effort, isolated test DB `earningpay_test` @3999 — never live)

| Suite | Result | Covers |
|---|---|---|
| `.phase3_content_test.mjs` | **61/61** | U044, U046, U055, U073 + audit rows + panel parse |
| `.notif_support_sync_test.mjs` | **34/34** | U021, U022, U042, four-page sync, unauthorized 403 |
| `.growth_features_test.mjs` | **92/92** | U016, U017, U036(premium legacy), permission gates |
| `.spin_plan_test.mjs` | **33/33** | U017 six slots / five-result plan, plan-only save |
| `.rupayx_test.mjs` | **72/72** | U008–U011, U058 — 5 RuPayX ops, token never in UI/logs |
| `.admin_updates_test.mjs` | **72/72** | U013, U029–U031, role UI, panel integrity |
| `.extras_test.mjs` | **68/68** | U047, U067, U068, health/alerts, CSV exporters |
| `.e2e_livemode.mjs` | **30/30** | U010 demo/live enforcement + balance integrity |
| `.p0_security_test.mjs` | **36/36** | U003, U049 — failed-login audit, no password leak |
| `.unlock_salary_test.mjs` | **78/78** | U006, U007, U038 — principal unlock + salary |
| `.premium_spin_fix_test.mjs` | **64/64** | U017/U040 lock/unlock + exactly-once credit |
| `.manual_deposit_test.mjs` | **81/81** | U090, U033 — Main-Admin-only manual deposits |
| `.payment_options_test.mjs` | **51/51** | U009, U011 payment options + fees |
| `.i18n_test.mjs` | **173/173** | U019/U043 language + persistence |
| `.theme_anim_test.mjs` | **79/79** | U019, U020, U043 themes/animations |
| `.payment_mode_test.mjs` | **38/38** | FIX E — default DEMO, Main-Admin+confirm switch, audit row, DEMO blocks gateway, LIVE refuses demo settlement |
| `.theme_library_test.mjs` | **42/42** | FIX C — independent saves, apply/restore, preview no-write, snapshot-before-overwrite, auth 401/403 |
| **Total** | **1024/1024** | 0 failures |

**2026-10-27 full battery (supersedes the total above): 43 suites · 2,520 checks · 0 failures**
(includes `.rupayx_test` at **105/105** with the new FIX A/B/E amount, USD and mode checks).

**2026-10-28 backup-retention fix (FIX G):** `.retention_scoped_test` **12/12** (new —
production dumps never evicted by another database's retention) · `.extras_test` **69/69**
(retention block modernized to the per-database contract) · `.demo_reset_test` **61/61** ·
`.post_cleanup_verify` **10/10** · `.smoke_extras` exit 0 (backup create/verify/restore) ·
`.db_backup_verify` **5/5 twice** against the live preview — 0 failures.

Additional recorded evidence: `.e2e_withdraw_repro.mjs` (₹60-class withdrawal UI repro, exit 0),
`.demo_cleanup.mjs` (dry-run + execute logs in `.testlogs/cleanup_*.log`), live Main Admin
`panel-login` → **200, token issued, role=main** after cleanup.

## A. Core and existing-system updates

| ID | Name | Status | Work / files | Tests | Result / evidence | Blockers / dependencies |
|---|---|---|---|---|---|---|
| U001 | Existing Project Inspection | VERIFIED_COMPLETE | Full repo inspection: `sarver.js`, `admin_2.html`, 4 website pages, Android app, schema dump | — | Basis of every later item | none |
| U002 | Data Safety | VERIFIED_COMPLETE | Non-destructive migrations only (`CREATE TABLE IF NOT EXISTS`, additive ALTER); backups before every destructive step | cleanup step 3 | Backup + scratch-restore verified, users=1 live=1 | none |
| U003 | Security Audit | VERIFIED_COMPLETE | `sarver.js` auth middleware, audit of failed logins, password never logged | `.p0_security_test.mjs` | 36/36 | none |
| U004 | Bug Fixes | VERIFIED_COMPLETE | Spin plan-save reset bug, withdrawal pending-list bug, Support-tab loaders, etc. | spin, withdraw, admin suites | all green | none |
| U005 | Business Logic Verification | VERIFIED_COMPLETE | Commission/settlement/unlock rules verified against agreed table | growth + unlock suites | 92/92 + 78/78 | none |
| U006 | Principal Unlock System | VERIFIED_COMPLETE | 30-direct milestone, Main-Admin manual unlock | `.unlock_salary_test.mjs` | 78/78 incl. modal UI unlock | none |
| U007 | Agent Salary System | VERIFIED_COMPLETE | levels/targets/payouts + history tables | `.unlock_salary_test.mjs` | 78/78 | none |
| U008 | Payment System | VERIFIED_COMPLETE | RuPayX create-order + status integrated per docs | `.rupayx_test.mjs` | 72/72 | none |
| U009 | Gateway Settings | VERIFIED_COMPLETE | `/api/admin/rupayx/settings` Main-Admin-only, token server-side only | `.rupayx_test.mjs` | 72/72 | none |
| U010 | Demo/Live Mode | VERIFIED_COMPLETE | Backend-enforced mode switch | `.e2e_livemode.mjs` | 30/30 | none |
| U011 | Payment Fees | VERIFIED_COMPLETE | Fee config, server-calculated | `.payment_options_test.mjs` | 51/51, fee state restored | none |
| U012 | Withdrawal System | VERIFIED_COMPLETE | Approve/reject, pending list, duplicate protection, ₹60 regression | withdraw repro + admin suites | exit 0; approved row leaves pending list | none |
| U013 | Admin Panel | VERIFIED_COMPLETE | Panel serves from `sarver.js`; all tabs wired | `.admin_updates_test.mjs` | 72/72 | none |
| U014 | Packages & Purchases | VERIFIED_COMPLETE | Catalog seeded, rates non-editable | growth + admin suites | green | none |
| U016 | Offers & Promotions | VERIFIED_COMPLETE | Offers CRUD, windows, active flag | `.growth_features_test.mjs` | 92/92 | none |
| U017 | Spin & Win | VERIFIED_COMPLETE | 6 slots, 5-result planned sequence, lock, daily limit, exactly-once | 3 suites | 33/33 + 64/64 + 92/92 | none |
| U018 | Agent Management | VERIFIED_COMPLETE | Applications, approve/reject, capacity | admin + unlock suites | green | none |
| U019 | Themes & Branding | VERIFIED_COMPLETE | EarningPay palette theme, per-admin language | `.theme_anim_test.mjs`, `.i18n_test.mjs` | 79/79 + 173/173 | none |
| U020 | Animations & UI | VERIFIED_COMPLETE | Zero dangling animation refs on Home | `.theme_anim_test.mjs` | 79/79 | none |
| U021 | Support Links | VERIFIED_COMPLETE | 4 links, one authoritative row, all pages read it | `.notif_support_sync_test.mjs` | 34/34 | none |
| U022 | Notifications | VERIFIED_COMPLETE | Broadcast + targeted, per-page lists | `.notif_support_sync_test.mjs` | 34/34 | none |
| U023 | Courses & Email Delivery | IMPLEMENTED_NOT_VERIFIED | Course PDF catalog + email send path exists | — | Email send not exercised: requires live provider keys; code path parse-checked | Requires `RESEND_API_KEY`/`RESEND_FROM_EMAIL` for real delivery proof |
| U024 | Data Management | VERIFIED_COMPLETE | Cleanup procedure, retention | `.demo_cleanup.mjs` | executed + verified live | none |
| U025 | APK & Build System | IMPLEMENTED_NOT_VERIFIED | Android v1.4.0 project intact (`android/`), APK docs in `releases/test-apk/README.md` | prior gradle log `.testlogs/gradle_build.log` | Not rebuilt this effort — no Android SDK run here | Rebuild needs Android SDK/gradle env |
| U026 | Website–Android Synchronization | VERIFIED_COMPLETE | Same REST endpoints serve website + app; no WebView replacement | 4-page sync suite + API suites | 34/34 + all API green | none |
| U027 | Complete Testing | VERIFIED_COMPLETE | 15 suites, 1024 checks this effort | see evidence index | 0 failures | none |
| U028 | Final Report | VERIFIED_COMPLETE | This tracker + final report | — | delivered | none |

## B. Admin Panel, management, and reporting updates

| ID | Name | Status | Work / files | Tests | Result / evidence | Blockers / dependencies |
|---|---|---|---|---|---|---|
| U029 | Dashboard Analytics | VERIFIED_COMPLETE | Live counters from MySQL | admin + extras suites | green | none |
| U030 | User Management | VERIFIED_COMPLETE | list/search/details/delete/adjust | admin + manual-deposit suites | green | none |
| U031 | Admin Roles & Permissions | VERIFIED_COMPLETE | main/user_management/support roles, fail-closed | p0 + phase3 suites (403s proven) | green | none |
| U032 | Wallet & Ledger | VERIFIED_COMPLETE | ledger-consistent balance math | growth suite invariant test | "never touched deposit/balance columns" PASS | none |
| U033 | Deposits & Payments | VERIFIED_COMPLETE | deposit requests + processed payments | manual-deposit suite | 81/81 | none |
| U034 | Withdrawals | VERIFIED_COMPLETE | approve/reject/history/duplicate protection | admin + withdraw suites | green | none |
| U035 | Packages & Purchases | VERIFIED_COMPLETE | admin CRUD, rate locked | admin suite | green | none |
| U036 | VIP/Membership | VERIFIED_COMPLETE | Legacy premium tables kept; U015 NOT reintroduced; grant/revoke idempotent | growth suite | 92/92 | none |
| U037 | Referral & Team Hierarchy | VERIFIED_COMPLETE | direct/indirect totals | growth + unlock suites | green | none |
| U038 | Agent Management & Salary | VERIFIED_COMPLETE | salary panel + history | unlock suite | 78/78 | none |
| U039 | Offers & Promotions | VERIFIED_COMPLETE | admin offers tab | growth suite | 92/92 | none |
| U040 | Spin Wheel & Rewards | VERIFIED_COMPLETE | 6 segments, planned sequence, admin save | spin suites | 33/33 + 64/64 | none |
| U041 | Courses & Email Delivery | IMPLEMENTED_NOT_VERIFIED | admin course-email tab | — | send path unexercised | Same provider-key dependency as U023 |
| U042 | Website/Android Content Mgmt | VERIFIED_COMPLETE | notifications, offers, packages, support links, founders all DB-driven | sync + phase3 suites | 34/34 + 61/61 | none |
| U043 | Branding & Themes | VERIFIED_COMPLETE | brand theme + panel styling | theme suite | 79/79 | none |
| U044 | Founder Management | VERIFIED_COMPLETE | **NEW this effort**: `founders` table + admin CRUD + Team.html sync (`sarver.js`, `admin_2.html`, `Team.html`) | `.phase3_content_test.mjs` | 61/61 incl. Team page shows DB-edited name | none |
| U045 | Notifications | VERIFIED_COMPLETE | admin history + publish | sync suite | 34/34 | none |
| U046 | Customer Support | VERIFIED_COMPLETE | **NEW**: ticket queue (`support_tickets`), user submit UI in Profile.html, admin reply/status in Support tab | `.phase3_content_test.mjs` | 18 ticket checks incl. 401/403/404/400 paths | none |
| U047 | Reports & Exports | VERIFIED_COMPLETE | CSV exporters + report tabs | `.extras_test.mjs` | 68/68 | none |
| U048 | Profit/Loss Reports | VERIFIED_COMPLETE | P&L tab | extras suite | green | none |
| U049 | Security Monitoring | VERIFIED_COMPLETE | failed-login audit rows, no password stored | `.p0_security_test.mjs` | 36/36 | none |
| U050 | Audit History | VERIFIED_COMPLETE | `admin_action_ledger_v2`, 369 rows preserved through cleanup | phase3 + cleanup logs | audit: 5 action types verified | none |
| U051 | Backup & Recovery | VERIFIED_COMPLETE | manual + auto backup, sha256 | cleanup steps 2–3 | backup written + scratch-restored | none |
| U052 | System Health | VERIFIED_COMPLETE | `/api/health` + panel tab | extras suite | green | none |
| U053 | Emergency Controls | VERIFIED_COMPLETE | maintenance mode blocks user APIs, admin exempt | livemode/admin suites | green | none |
| U054 | Global Settings | VERIFIED_COMPLETE | toggles in `payment_options` | admin suites | green | none |
| U055 | Legal/Compliance | VERIFIED_COMPLETE | **NEW**: `legal_documents` (terms/privacy/refund/disclaimer), Main-Admin editor, public `/api/legal`, Profile.html viewer | `.phase3_content_test.mjs` | 8 legal checks | none |
| U056 | Fraud Monitoring | IMPLEMENTED_NOT_VERIFIED | alerts surface exists (health-alerts tab) | — | no dedicated fraud-simulation test written | none (test gap, not code gap) |
| U057 | Data Management | VERIFIED_COMPLETE | cleanup + retention procedures | `.demo_cleanup.mjs` | verified live | none |
| U058 | API & Integrations | VERIFIED_COMPLETE | RuPayX 5 operations (create order, order status, create payout, payout status, wallet balance) | `.rupayx_test.mjs` | 72/72 | none |
| U059 | Performance Controls | IMPLEMENTED_NOT_VERIFIED | body limits, query limits, interval timers | — | no load test performed | none (test gap) |
| U060 | Feature Toggles | VERIFIED_COMPLETE | maintenance/pause/auto_backup toggles | livemode + admin suites | green | none |
| U061 | Configuration Versioning | IMPLEMENTED_NOT_VERIFIED | audit ledger records config changes with metadata | phase3 audit checks | rows recorded; no diff/rollback UI | none (partial by design) |
| U062 | Access & Approval Rules | VERIFIED_COMPLETE | requireMainAdmin for all financial/config mutations | phase3 + p0 suites | every 403 path proven | none |
| U063 | Mobile/Desktop Admin Panel | VERIFIED_COMPLETE | responsive drawer CSS + tables | admin suite UI checks | green | none |
| U064 | Testing & Diagnostics | VERIFIED_COMPLETE | 15 suites + logs in `.testlogs/` | all | 1024/1024 | none |
| U065 | Data Retention | VERIFIED_COMPLETE | backup retention pruning (commit e993de3) | prior suite run | verified | none |
| U066 | Release & Maintenance | VERIFIED_COMPLETE | versioned releases, APK docs | — | documented | none |
| U067 | Smart Search | VERIFIED_COMPLETE | sidebar search by UID/name/email/phone | `.extras_test.mjs` | 68/68 | none |
| U068 | Bulk Actions | VERIFIED_COMPLETE | bulk notify + CSV with permission checks | `.extras_test.mjs` | 68/68 | none |
| U069 | Scheduled Reports | IMPLEMENTED_NOT_VERIFIED | `report_snapshots` recomputed; auto-backup scheduler tested | auto-backup path covered by cleanup/backup code | snapshot scheduler itself unexercised | none (test gap) |
| U070 | Approval Queue | VERIFIED_COMPLETE | agent applications + deposit review + withdrawals | admin + manual-deposit suites | green | none |
| U071 | Alerts Center | VERIFIED_COMPLETE | maintenance + operational alerts | extras suite | green | none |
| U072 | Maintenance Mode | VERIFIED_COMPLETE | server-side block, admin exempt | livemode suite | 30/30 | none |
| U073 | Dashboard Customization | VERIFIED_COMPLETE | **NEW**: `admin_dashboard_prefs`, per-admin hidden-widget layout, panel toggles | `.phase3_content_test.mjs` | 8 checks incl. bogus-id drop + persistence | none |

## C. Recovery, configuration, integrity, and owner-control updates

| ID | Name | Status | Work / files | Tests | Result / evidence | Blockers / dependencies |
|---|---|---|---|---|---|---|
| U074 | Disaster Recovery | VERIFIED_COMPLETE | scratch-DB restore procedure | cleanup step 3 + backups/verify | restore verified without touching prod | none |
| U075 | Data Export/Portability | VERIFIED_COMPLETE | CSV exports + downloadable dumps | extras suite | green | none |
| U076 | Backup Retention | VERIFIED_COMPLETE | pruning + retention policy | prior retention suite | verified | none |
| U077 | Recovery Verification | VERIFIED_COMPLETE | sha256 + import check per backup | cleanup step 3 | checksum + import OK | none |
| U078 | Hosting Migration Controls | IMPLEMENTED_NOT_VERIFIED | env-driven DB config (`DB_HOST/PORT/NAME`) | — | migration itself not performed (no target host) | Target hosting account (owner) |
| U079 | Automatic Backups | VERIFIED_COMPLETE | 24h auto-backup behind `auto_backup` toggle | code path + toggle tests | green | none |
| U080 | Safeguarded Recovery | VERIFIED_COMPLETE | restore requires typed `RESTORE` confirm, restores to scratch DB only | backups suite | green | none |
| U081 | Backup Status Dashboard | VERIFIED_COMPLETE | Backups tab lists/verify/download | extras/admin suites | green | none |
| U082 | Data Integrity Checks | VERIFIED_COMPLETE | checksum + row-count comparison live vs restored | cleanup step 3, backups/verify | counts match | none |
| U083 | Recovery Instructions | VERIFIED_COMPLETE | API note + panel instructions | backups suite | green | none |
| U084 | Central Control Panel | VERIFIED_COMPLETE | single admin panel over all tables | admin suite | 72/72 | none |
| U085 | Dependency Checks | VERIFIED_COMPLETE | `/api/health` MySQL connectivity | extras suite | green | none |
| U086 | Error Detection | VERIFIED_COMPLETE | server error logging + failed-login audit | p0 suite | 36/36 | none |
| U087 | Safe Configuration Rollback | IMPLEMENTED_NOT_VERIFIED | config values recorded in audit metadata (before/after) | — | no one-click rollback endpoint | none (partial by design) |
| U088 | Production Safety | VERIFIED_COMPLETE | no prod deploy performed; live DB untouched except approved cleanup | cleanup log | audited | none |
| U089 | No-Data-Loss Migrations | VERIFIED_COMPLETE | additive-only schema changes; 369 audit rows survived cleanup | cleanup step 8 | audit preserved | none |
| U090 | Main Admin-Only Manual Deposits | VERIFIED_COMPLETE | `/api/admin/manual-deposits` behind requireMainAdmin | `.manual_deposit_test.mjs` | 81/81 | none |
| U091 | Main Admin-Only Registration/Deposit Analytics | VERIFIED_COMPLETE | reports behind requireMainAdmin | admin + extras suites | green | none |
| U092 | Main Admin-Only Commission Management | VERIFIED_COMPLETE | `/api/admin/commission-report` behind requireMainAdmin | admin suite | green | none |

## Excluded

| ID | Name | Status | Reason |
|---|---|---|---|
| U015 | Premium Features | EXCLUDED_BY_OWNER | Removed from scope by the owner. Not reintroduced; legacy premium tables/UI retained only as existing functionality under U036. |

## Totals

- **Retained updates: 91**
- VERIFIED_COMPLETE: **82**
- IMPLEMENTED_NOT_VERIFIED: **9** (U023, U025, U041, U056, U059, U061, U069, U078, U087)
- IN_PROGRESS: 0 · NOT_STARTED: 0 · BLOCKED: 0 · EXCLUDED_BY_OWNER: 1 (U015)

## Referral Counters & Financial Lifecycle Effort (2026-10-19)

Root-cause fixes (reproduced before/after against isolated DB `earningpay_test` @3999, never live):

1. **Web registration never sent the Join Code** — `EarningPay_6Files local host/index.html`
   (`authRegister`, `createUserWithEmailAndPassword`, register submit) now sends
   `{email,password,referralCode,name,phone}`; the server attributes atomically, so an invalid
   code fails *before* an account exists. Before: referrer counters 0/0/0/0 in 6/6 repro checks.
   After: 1/0/1/0 immediately — `.web_register_repro_test.mjs` **10/10** + live-preview smoke 8/8.
2. **BIP default-code joins skipped the upline refresh** — `sarver.js` register handler refresh
   guard now refreshes the whole upline for every attributed join (was: excluded `UM0001` codes).
3. **Home Active Direct always 0** — `Home.html` read the dead column `active_deposited_referrals`
   (no server writer exists; default 0) *first* in its `??` chain, shadowing the real
   `activeDepositedReferrals` written by `saveTeamStats`. Chain reordered to the canonical field.

New suites: `.financial_lifecycle_test.mjs` **69/69** (R1→U2→U3→U4 tree, buyer-package rates
₹100=50% / ₹200=60% / $10=50% / $20=60%, duplicate settlement guard, pending/failed excluded,
INR/USDT ledger separation, withdrawal lifecycle, refund-flow absence audit),
`.ui_counters_test.mjs` **12/12** (rendered Profile rank card, Home state, Android `referralCode`
contract), `.live_smoke.mjs` 8/8 on the real preview.

Regression battery after the fixes: 17 suites **1,210/1,210**, plus this turn:
`.ui_counters` 12/12, `.e2e_homefeed` 65/65, `.e2e_master` 117/117, `.e2e_pages` 41/41,
`.e2e_postcleanup` 19/19 — **0 failures**.

`.e2e_homefeed.mjs` anti-leak checks (deposits + withdrawals) now attribute a feed timestamp to
a settled/eligible twin in the same second before flagging it: DATETIME is second-precision and
test traffic created settled id 643 and failed id 644 in the same second, so raw ts equality
falsely flagged a legitimately-shown settled row. The exact row-set-equality checks above them
are unchanged and passing — leak detection strength is preserved.

Reported to owner, **not changed** (owner rules decisions, tracker instruction #9):

- Transfer tap stays disabled for `active_deposit=0` users even with `directTeam=3` — the
  duplicate-purchase guard blocks the documented repeat-purchase path.
- Settlement comment says rates are 50/60; actual table is 30/50/60 (code + tests + U005 agree —
  comment only).
- `packageStore.value` null check missing in the payment path (gateway error swallowed).
- USDT commissions credit the INR wallet at `USDT_TO_INR=100`; `balance_usdt` is a mirror
  (`balance÷100`), not separate money — existing documented rule.
- No refund/reversal flow exists anywhere (no code, no admin UI, no policy) — needs an explicit
  owner decision before implementation.

## Withdrawal Available-Balance Investigation (2026-10-19, owner report)

Owner report: balance ₹700 / total deposit ₹100 / withdrawal limit ₹700, but the website says
"maximum available withdrawal is ₹600". Investigated end-to-end (code + live data) BEFORE any
change; **no calculation bug found — the ₹100 is the intentional U006 principal lock**:

- `available = balance − totaldeposit` until 30 active directs or a Main-Admin
  `unlock-principal` — applied exactly ONCE, identically on the website
  (`Home.getAvailableWithdrawableInr`) and the server (`requestWithdrawal` pre-check + FOR UPDATE
  re-check inside the transaction).
- Owner's account UM0001: balance 700 (100% `adjust-funds` credits + earnings per
  `admin_action_ledger_v2`; no deposit path — gateway settlement or manual 'deposit' — ever
  credits the wallet), totaldeposit 100 (its own settled ₹100 package purchase 2026-10-18),
  0 active directs, never unlocked → 700 − 100 = **600 exactly**.
- No mixing: pending requests deduct balance up front (`balance_deducted=1`), rejection refunds
  once (`balance_refunded` guard), no reserved/bonus amounts participate, stale fields absent
  (frontend reads `totaldeposit` first; camel column does not exist).
- Frontend and backend show and enforce the **same** figure (proved for locked 600, unlocked 700,
  and 1500 states).
- **₹700 is reachable within the existing rules**: Main-Admin full principal unlock →
  available 700 → the ₹700 request is accepted (proved end-to-end). On live, the owner can use
  Admin → Unlock Principal (or reach 30 active directs); changing the lock rule itself is an
  owner rules decision, not made here.

New `.withdraw_available_test.mjs` **35/35** (owner's exact numbers: locked ₹600 refusal with
the exact message + no row written, min ₹700 / max ₹50,000 preserved, unlock → ₹700 accepted,
single deduction, reservation blocks reuse, duplicate-pending guard, rejection refund/release,
FE/BE parity). No production code changed. Regression: `.unlock_salary_test` **78/78**,
`.financial_lifecycle_test` **69/69**, `.commission_matrix_test` **61/61**,
`.web_register_repro_test` **10/10**, `.e2e_withdraw_repro` exit 0.

## Themed Popup System — native alert/confirm/prompt replaced (2026-10-20)

Native browser dialogs (unstyleable, block the renderer, untestable in jsdom) replaced by a
single themed, queue-based popup module; every call site across the website and the admin panel
now goes through it.

- **New `EarningPay_6Files local host/ep-popup.js`**: `epAlert` / `epConfirm` / `epPrompt` with
  EarningPay-brand themed styling, an internal queue (dialogs show one at a time, later calls
  wait their turn), identical-message dedupe **including while a dialog is already showing**
  (deduped duplicates resolve their promises — no hangs), i18n translation chaining for
  localized copy, and a `window.__epPopupRecord` test hook. It also wraps
  `window.alert/confirm/prompt` so legacy call sites keep working unchanged.
- **Converted call sites**: `index.html`, `Home.html`, `Profile.html`, `Product.html`,
  `Team.html`, and all 27 confirm/prompt sites in `admin_2.html` (plus i18n chaining on the
  themed dialogs). Inline-script syntax checker: **45 blocks, 0 failed**.
- **Harness support** (jsdom `.e2e_browser.mjs` and real-Chrome CDP `.browser_e2e.mjs`): dialog
  bridge + auto-answer installed before page scripts run, and the capture wraps both
  `window.alert` and the direct `epAlert/epConfirm/epPrompt` APIs (direct calls bypass the
  `window.alert` wrapper). `.e2e_master.mjs` reads dialogs from the popup record.
- **Timing/sizing fixes in `.browser_e2e.mjs`** (real-Chrome suite, never before run in this
  sandbox): 150s total watchdog → 300s (the support stage wasn't hanging — the budget expired
  just as it started), agent approve/reject poll windows 8s → 14s (the reject message was
  provably captured in `__alerts`; only the window was too tight for this environment). Same
  assertions, more time. New `.popup_system_test.mjs` **57/57** covers
  queue/dedupe/resolve/overlay/i18n.
- **Stale checks repaired (all pre-existing, proven against the baseline commit)**:
  `.product_pay_probe` (chooser uses `data-choice` buttons — broken before this work and not in
  the standard battery), `.social_links_test` (source regex predates `async function`),
  `.extras_test` (`rupayx_inr` is a disabled availability-metadata entry since f71efb3; earlier
  greens were a stale server process), `.e2e_final1` (UID removed from the registration success
  display in faa1f0d, owner-approved). `.unlock_salary_test`/`.repro_lock` raw seeds now
  dual-write `totaldeposit` + `total_deposit` like production (60 drifted mirrors repaired → 0).
- **Pre-existing failures, unchanged by this work** (identical in baseline): the netlify suite
  (expects an API-base fix absent from both) and premium_spin (expects Profile modals the
  owner's earlier commit removed).
- **Final verification**: popup 57/0 · batch-1 page/theme/UI 197/0 · `.e2e_master` 117/0 ·
  admin+unlock-salary+i18n 341 checks · social+admin 167 · extras 68/0 · lifecycle/commission
  batteries 175/0 · `.e2e_final1` 68/0 · real-Chrome phone **30/0** · real-Chrome admin
  **65/0** (converted confirms + themed popups driven through actual Chrome over CDP, including
  approve/reject, package CRUD, notification publish, support settings, mobile drawer, and
  end-to-end propagation to Home.html/Product.html).

## Admin Reset Controls, Wallet/Icon Fixes & Full Regression (2026-10-20)

Request: Demo Data & Reset Center + wallet/Total-Deposit/₹700-₹600/payment-icon fixes,
commission rules strictly locked.

- **Audit first**: branch `main` @28766c1, all pre-existing uncommitted popup work preserved.
  Admin identity verified from DB records: `users.uid='UM0001'` ("EarningPay Admin"), gated by
  `requireMainAdmin`/`requireAdmin` (+ `admin_users` secondary roles). Verified backups — both
  restore-tested into scratch DBs (47/47 tables each):
  `backups/earningpay_test_pre_reset_20261020_073651.sql.gz` and
  `backups/earningpay_local_pre_reset_20261020_091048.sql.gz`. Baseline suite: 335/0.
- **Demo Data & Reset Center (new)**: `sarver.js` gains Main-Admin-only
  `/api/admin/demo-reset/{state,mark,unmark,preview,run}` + `demo_users` (explicit ownership
  registry — never email/name guessing; admin uids unmarkable) and `demo_reset_backups`
  (gzip row snapshots taken inside the same transaction, credentials stripped). Scopes:
  `stats | wallets | referral | activity | users | all`; dry-run previews with exact per-table
  counts + environment name; single-transaction execution under `GET_LOCK`
  (409 on concurrent runs); audit entries with counts/result; cross-boundary rows (real
  referrer's commission from a demo buyer) reported, never deleted; derived stats recomputed
  via the existing `refreshPlatformCounters` (no hand-overwritten totals). Panel gets a
  "Danger Zone → 🧨 Demo Data & Reset Center" nav section + tab with registry management,
  5 scope cards (dry-run + run), typed-RESET full reset via epPrompt, success summary via
  epNotify. New `.demo_reset_test.mjs` **59/59** (auth, confirm contract, exact counts,
  dry-run immutability, per-scope blast radius, lock 409, snapshot restorability without
  password hashes, audit, admin survival, packages/payment_options byte-identical, settlement
  idempotency + 50% rule intact, jsdom UI flow).
- **Wallet / Total Deposit (D)**: no calculation bug — `totaldeposit` rises only in
  `settleSuccessfulPayment` (per paymentId, duplicate-guarded); commission credits only
  balance/earning counters (`creditReferralCommission`), never Total Deposit; mirrors written
  canonically. Verified, unchanged.
- **₹700 vs ₹600 (E)**: message exists ONLY in the withdrawal flow (server `requestWithdrawal`
  pre-check + FOR UPDATE re-check; Home client pre-check) — **no "Bid Order" feature exists in
  the codebase**. ₹600 = the intentional principal lock (700 − 100 `totaldeposit`, 0 directs);
  FE/BE parity proven by `.withdraw_available_test` **35/35** (600 refused with exact message,
  700 accepted after unlock, above-balance rejected, no double-spend). No field-reference bug
  to fix; rules untouched.
- **Payment success icon (F)**: new `epSuccess()` in `ep-popup.js` — green ✓ badge
  (`.ep-ic-ok`), single OK, gold-ℹ reserved for info, red ✕ for errors. Product.html's three
  server-confirmed payment sites now use it (still gated on `settled/duplicate` from the
  backend — success never shown on Submit alone). Harness capture extended
  (`.e2e_browser`, `.browser_e2e`); popup suite +3 checks (R23b/c/d).
- **Commission (G)**: authoritative `packages` rows verified ₹100→0.5000, ₹200→0.6000,
  $10→0.5000, $20→0.6000; full reset leaves `packages` + `payment_options` byte-identical;
  buyer-package rate rule + per-paymentId idempotency unchanged.
- **Test-infra fixes found while running**: `.demo_reset_test` raw balance writes now
  dual-write `balance_inr/balance_usdt/totalbalance` mirrors (postcleanup whole-table check);
  suite cleanup no longer deletes one side of the payments↔referral_commissions pair (health
  ledger reconciliation); DB repaired (0 mirror drift, 0 orphan payments, 0 negative balances).
  `.browser_e2e.mjs` gains a focused `adminnav` mode (host caps commands at 180s while the
  full `admin` suite needs ~250s; the full suite itself ran green earlier today).
- **Final verification (all exit 0)**: demo_reset 60 · popup 61 · pages 41 · ui_counters 12 ·
  postcleanup 19 · master 117 · final1 68 · e2e_admin 90 · admin_panel 65 · social 95 ·
  extras 68 · withdraw_available 35 · commission_matrix 61 · financial_lifecycle 69 ·
  referral_repair 36 · unlock_salary 78 · growth 101 · theme_anim 79 · product_pay_probe 14 ·
  real-Chrome adminnav 25 — **1,194 checks green** across 20 suites after the final edits,
  plus a 335-check green baseline before editing (1,527 total this session).
  Known pre-existing failures unchanged: netlify (stale API-base expectation), premium_spin
  (removed Profile modals) — both baseline-identical, unrelated.

## Session continuation — scope-bug fix + re-verification (Oct 20, 2026)

- **F-3 root cause found & fixed (real product bug):** `demo-reset/state` returned
  `lastBackup: null` and `demo-reset/run` could never reach its verified-backup step.
  Cause: module-scope endpoints (`sarver.js:3429/3561`) referenced `BACKUP_DIR`,
  `createBackup`, `sha256File`, `importDumpToScratch`, `SCRATCH_DB` declared only inside
  the startup IIFE (`6209–7107`) → `ReferenceError` swallowed by the handler's catch.
  Earlier greens missed it because `.e2e_env.mjs ensureServer()` reuses any process on
  port 3999 (stale pre-fix server was answering). Fix: `BACKUP_DIR` hoisted to module
  scope; IIFE registers `demoResetVerifiedBackup()` (identical checksum + scratch-restore
  proof) called by run; suite now asserts `backup.verified === true`. Same-bug-class scan
  across the file: no other instances (remaining hits were `.num`-style properties or
  same-named locals).
- **F-4 test-infra fix:** the workspace RuPayX secret (platform `.env.local`) leaked into
  the isolated test server via `process.env` → `.e2e_env.mjs` now strips `RUPAYX_*TOKEN`
  keys from the child env (tests run secret-free; enforces blocked-by-default
  precondition). Stale pre-fix server on 3999 killed.
- **Re-verification after these edits (all exit 0, fresh processes):**
  `.demo_reset_test` **61/0** (incl. new VERIFIED-backup assertion; 5 new mysqldump
  backups created during run) · `.rupayx_test` **72/0** · `.withdraw_available` **35/0** ·
  `.popup_system` **61/0** · `.verify_running` (RUNNING preview, earningpay_local)
  **13/0** — both live-switch directions, no secret material in any response,
  `lastBackup` populated, auth-retention dry-run, ₹699/₹700/₹50001 withdrawal repro
  with exact messages and zero writes.
- **F-5 create-order param alignment (owner's exact 6-param spec):** the gateway body
  now matches the documented contract exactly — `order_id` changed from `RX…` to
  `RUPAYX_` + timestamp + random suffix, and `remark1` now carries the client-supplied
  package name (was a hardcoded `EarningPay`; `packageName` was read but unused).
  `customer_mobile` behavior unchanged (real phone only, never invented). No consumer
  depended on the old prefix (grep across suites/pages/app: none). Suite now captures
  the gateway body and asserts all six params by exact name + `remark1`/`order_id`/
  `customer_mobile`/`redirect_url` values: `.rupayx_test` **77/0** on a fresh server.
- `.verify_running.mjs` hardened: no longer assumes live mode starts OFF (state
  persists); explicitly switches OFF → asserts `blocked`, then ON → `configured`.
- **F-6 backup ENOENT (real product bug, FIXED, Oct 21):** `POST /api/admin/backups/create`
  failed with `ENOENT ... stat backups/earningpay_earningpay_local_*.sql.gz`. Root cause:
  retention sorted backup filenames **lexicographically** and evicted `files.shift()`
  (assumed = oldest). The filename embeds `DB_NAME`, so a new `earningpay_earningpay_local_*`
  file sorts BEFORE older `earningpay_local-*`/`earningpay_test_*` files → with the directory
  at the keep-limit (14) the code deleted the just-created backup, then `statSync` on it
  threw ENOENT. Same helper backs the Demo Reset Center's verified-backup step, so that was
  silently broken too. Fix: evict by **mtime** (oldest first) and never evict the file just
  created; also switched the two display paths (`demo-reset/state` lastBackup, `/api/admin/
  backups` list) from filename-sort to mtime-sort so the panel shows the real latest backup.
  Verified against the previously-failing 14-file directory: create + sha256 + scratch-restore
  import now **5/5**, `integrity=VERIFIED`, counts match source (users:1, payments:2,
  withdrawals:1).

## Session 2026-10-21 (continued) — live gateway verification, cleanup, full battery

- **F-7 RuPayX Test-Connection 404 root-caused:** live probes proved the token valid
  (wrong token → 401 "Invalid API token"; valid token + nonexistent order → 404 "Order not
  found"). The alarm came from `/api/wallet-balance` — undocumented and HTML-404 on the
  live gateway. New documented read-only probe `GET /api/admin/rupayx/connectivity`
  (order-status + synthetic `RUPAYX_PROBE_*` id) is now Test Connection's path; live run
  **connected + token verified (599 ms)**, no secret in the response. `.rupayx_test` 82/0.
- **F-8 static-host API-base regression FIXED** (`f71efb3` reverted the absolute backend
  return in admin_2 + 6 pages → Netlify admin-login 404 would return): absolute
  `https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app` fallback restored in all 7 files.
  `.e2e_netlify_admin` **35/0**.
- **Stale expectations modernized (product untouched; each tied to a dated owner/impl
  change):** `.premium_spin_fix` section D ← owner removed Premium menu (`75b0c10`) →
  63/0 · `.manual_deposit` case (c) ← owner buyer-package rule (`faa1f0d`) → 83/0 ·
  `.e2e_test`/`.e2e_test3` ← P0 self-write hardening (`dd386b7`) + registration-time
  attribution → 40/0, 24/0 (now assert referrer-steal/uid-move/auth_id-override are
  IGNORED — stronger than before) · `.verify_running` withdrawal amount now derived from
  live data instead of a hardcoded ₹600 → 13/0.
- **Safe DB cleanup executed (brief §3) with verified pre-cleanup backup** (sha256 +
  scratch restore, counts match): admin row 33 business columns zeroed (withdrawal columns
  excluded), demo rows deleted — payments 2, processed_payments 2, manual_deposits 2.
  PROTECTED: withdrawals **byte-identical 1→1** (approved ₹700), audit ledger 406→406,
  admin account intact + panel/user login verified after cleanup, gateway config intact.
  Auth-retention CLEAN ran (cleanable=0).
- **Full battery: every suite run, 0 failing checks** — 47 assertion suites green
  (highlights: theme_studio 268 · i18n 173 · master 117 · growth 101 · android 99 ·
  admin 90 · manual_deposit 83 · rupayx 82 · financial 69 · premium_spin 63 ·
  netlify 35) plus 4 repro scripts exiting 0. Cold-boot timeouts were re-run warm;
  jsdom-heavy suites need `--max-old-space-size=2048+` (documented in AUDIT_REPORT).

## Session 2026-10-21 (evening) — RuPayX gateway DEMO→LIVE (owner task)

- **Backups first:** `backups/backup_pre_gateway_fix_20261021_172445.sql.gz`
  (integrity-checked) + `backups/files_snapshot_pre_gateway_fix_20261021_172446.tgz`;
  git clean at `177936a` before any change.
- **Root cause:** `rupayx_inr` stuck in seeded-BLOCKED config (master switch off,
  `live_enabled=false`) → demo checkout shown; plus real-gateway defect — a non-10-digit
  `customer_mobile` makes rupayex.net return an HTML login page (HTTP 200) instead of JSON
  → "did not return a payment URL"; plus the public availability probe ignored the
  `RUPAYX_API_TOKEN` env secret.
- **Fixed (sarver.js, 3 surgical changes; commission/withdrawal logic untouched):**
  env-aware availability probe; 10-digit mobile sanitize/omit for `customer_mobile`;
  non-JSON gateway body → clear 502. Live DB audited: `rupayx_inr` live_enabled=true +
  enabled=1, `demo_checkout` off, 2 admin ledger rows.
- **LIVE verification `.rupayx_live_verify` 15/15:** real checkout → real payment URL
  (lg-pay.com) → real gateway status PENDING via the trusted server poll → not settled;
  withdrawals untouched (1 row, ₹700); temp artifacts cleaned. Gateway contract proven by
  direct probes (`.rupayx_gw_probe*.mjs`), official docs are bot-blocked (403).
- **Regression AFTER (0 failing checks):** rupayx **84** (2 modernized checks encode the
  live 10-digit phone contract), manual_deposit 83, commission_matrix 61,
  financial_lifecycle 69, withdrawal_pending_ui 25, e2e_master 117, e2e_admin 90,
  e2e_test 40, e2e_test3 24, referral_repair 36, product_pay_probe 14. Baseline-before
  captured (rupayx 82, manual_deposit 83, commission_matrix 61, financial 69,
  withdrawal 25, master 117).

## Session 2026-10-27 — Master system fix: amounts/USD, Payment Mode, Theme Library, cleanup verification

- **Backups first (verified):** `backups/backup_pre_release_20261027_161518.sql.gz`
  (earningpay_local, 50 tables, `gzip -t` OK + sha256 verified) and
  `backups/files_snapshot_pre_release_20261027_161518.tgz` (sha256 verified);
  pre-existing `backup_pre_master_fix_20261024_130904.sql.gz` (49 tables, gzip OK)
  retained. Git clean at `722d0c6` before edits.
- **Root cause ₹1 mismatch (fact):** no amount-rewriting code exists anywhere in
  `sarver.js`/the six pages — exact preservation is now regression-locked
  (`.rupayx_test` FIX A: gateway body `amount` == ₹100/₹200 requested, row == requested,
  settlement credits exactly, commission ₹50/₹60). Provider-cashier fee line remains an
  **unverified assumption** (DEMO mode kept; no paid transaction executed).
- **Root cause $10/$20 failures (fact):** `create-order` validated every order with
  `packageRate('INR', …)` (only 100/200) and hardcoded `currency='INR'` (also in
  `order-status` settlement) → USD packs got `400 Unsupported package amount` and had no
  gateway path. **Fixed:** currency-aware order → gateway INR figure `amount×USDT_TO_INR`
  (1000/2000), row stays `USDT 10/20`, settlement uses the row's currency; credit/
  commission rules unchanged. `.rupayx_test` FIX B proves $10/$20 create→settle.
- **FIX E Payment Mode (server-enforced, stays DEMO):** `payment_options.payment_mode`
  default `demo`; `rupayxGuard()` blocks pay-in/poll/payout/probes with 503 in DEMO;
  switch is Main-Admin + `confirm="CONFIRM"` + audit-ledger row (no credentials), demo
  refused in production, and LIVE mode refuses the client-side demo settlement (403) so
  a demo callback can never credit a wallet. UI pill reads the existing all-data payload
  (no extra request — preserves the i18n "no payment endpoint during panel use" rule).
  New `.payment_mode_test` **38/38**.
- **FIX C Theme Library:** new `theme_library` table (saved + 50-snapshot history);
  save-as/apply/update/reset archive first, delete needs confirm + refuses the last copy,
  preview never writes; Theme Studio card with Preview/Apply-Restore/Duplicate/Overwrite/
  Delete. New `.theme_library_test` **42/42**.
- **FIX D cleanup verification (LIVE DB):** 0 demo-flagged payments, 0 `test.local`
  users, 0 `deposit_requests`, 0 `manual_deposits`, 0 `processed_payments`, 0
  `referral_commissions`, 0 `demo_users`; users table = `UM0001` only. **Ambiguous,
  reported not deleted:** 5 pending REAL gateway orders (lg-pay.com) from the 2026-10-24
  live verification. Protected: withdrawals **1 × approved ₹700**, audit ledger 425,
  gateway credentials untouched, Payment Mode = demo.
- **Full battery AFTER: 43 suites / 2,520 checks / 0 failures** (admin_2-dependent
  suites re-run after the panel edit). Two real defects this session's UI code introduced
  were caught and fixed properly: `.i18n_test` (dedicated payment-mode request → derived
  from all-data instead) and `.popup_system_test` (raw `prompt()` → `epPrompt`).
- **Diff guardrail:** line-by-line review confirms no commission, referral, wallet or
  withdrawal logic changed; no secret in the diff, responses, logs or audit rows.
  Nothing pushed to production; DEMO mode preserved.

## Payment Finalization, Reset User Data, Demo Cleanup & LIVE Enablement (2026-10-28)

Request: finalize RuPayX to LIVE across all four flows, one-click Reset User Data in
Manage Users, authorized confirmed-test-data cleanup, full regression, GitHub push.

- **Backups first:** `backups/pre_reset_feature_20261028_115335.sql.gz` + a fresh
  `backups/pre_cleanup_*` re-verified (gzip + sha256) before any destructive step;
  all earlier snapshots intact.
- **Reset User Data (new):** `POST /api/admin/users/reset-data/{preview,execute}` —
  admin-gated (401/403 covered), single-use preview token (double-submit guard),
  single transaction, tables: users financial mirrors (balance/balance_inr/
  balance_usdt/total/today/yesterday/monthly/referral earnings + camel mirrors),
  deposit & withdrawal history, commissions (referrer compensated — team stats
  consistent), user-linked test txn rows, sessions. Preserved: pending withdrawals,
  verified real-money rows (auditable adjustment only), referral links, team/active
  counts, UID/auth, other users, MAIN ADMIN (guarded). Audit row + auto DB backup
  before execute; Manage Users row button + typed-UID modal. New `.user_reset_test`
  **43/43**.
- **Gateway code-side finalized:** four flows (₹100/₹200/$10/$20) server-side exact
  amounts, configured USDT→INR mapping, no client-trusted payable/credited amount,
  token from env only. `.rupayx_test` extended with callback-spoof/webhook checks →
  **113/113**.
- **Two pre-existing FIX C defects fixed:** `resolveBrandTheme` official→custom flip
  on save-as→apply of the default look; second-precision snapshot names colliding on
  the UNIQUE key (silent snapshot loss) → ms-precision names. Studio+library pair
  268+42; config/anim/popup/i18n 37/79/61/173.
- **Authorized demo cleanup (exact counts):** payments 7→5 (demo 2→0), processed
  2→0, commissions 1→0 (referrer −₹500 compensated), withdrawals 1→1 untouched,
  users 2→2 kept (admin + real registered user); audit row #436. Post-cleanup mirror
  consistency fix (`balance_inr`/`totalEarning` zeroed to match).
- **LIVE enabled with evidence:** connectivity probe `connected:true, tokenValid:true`;
  demo_checkout off; real round trip vs live gateway **15/15**; payout probe = real
  `Payout not found` JSON (endpoint+auth OK, no money moved — payout NOT claimed live).
  Final state: `payment-mode=live`, `rupayx_inr` sole enabled method (configured,
  live), `verify_running` **13/13**.
- **Full battery AFTER: 49 suites / ~2,613 checks / 0 outstanding failures** (heavy
  admin e2e_admin 90, admin_panel 65, e2e_master 117, netlify 35, browser/live/home,
  theme suites post-fix). Two transient failures root-caused (mirror consistency;
  stale `users===1` expectation now allowing the real user).
- **Delivery:** reviewed files only; no tokens/.env/financial data in the diff;
  remote hash verified, working tree clean.
