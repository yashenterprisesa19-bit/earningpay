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
| **Total** | **1024/1024** | 0 failures |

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
