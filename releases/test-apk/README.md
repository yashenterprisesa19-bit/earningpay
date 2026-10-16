# EarningPay Android TEST APK — v1.4.0 (current)

| Field | Value |
| --- | --- |
| APK version | 1.4.0 (versionCode 6) |
| Build type | **TEST build** — debug-signed, not for Play Store |
| Build date | 2026-10-12 |
| Package | `com.earningpay.app` |
| Min / target SDK | Android 8.0 (API 26) / API 34 |
| File | `EarningPay-TEST-v1.4.0.apk` (17,471,239 bytes ≈ 16.7 MB) |
| SHA-256 | `b40593b982fb98d9e83234fb2a6afeacd8e613ed921c5bc874bf13481f16f612` |

## What's new in v1.4.0 (2026-10-12)

- **Admin-managed package catalog** — Product and Purchase now read the
  authoritative `GET /api/packages` rows (the exact catalog the Admin Panel
  → Packages tab edits) instead of a bundled list, so a price, name or
  availability change made in the panel reaches the app on its next
  refresh. The bundled list remains only as the offline/error fallback.
  The purchase, settlement, commission and course-delivery rules are
  untouched — the app submits the same payment payload it always did.
- **Support contacts from the backend** — Settings now renders the
  WhatsApp / WhatsApp-channel / Telegram / Telegram-channel links from the
  public `GET /api/support-settings` row the Admin Panel edits, so support
  changes propagate to the app without a new APK and no support number is
  hardcoded in the app.
- Verified: `assembleDebug` **BUILD SUCCESSFUL**; `output-metadata.json`
  reports versionCode 6 / versionName 1.4.0; dex strings contain
  `TEST-v1.4.0` and zero stale `TEST-v1.3.0`; Android endpoint-contract
  suite 99/99; full regression battery green (admin-panel API 65, admin
  browser 64, master 116, final1/2/3 68/43/78, homefeed 65, pages 41,
  admin 89, admin-login 20, netlify-admin 35, phone 64, country 35,
  browser phone/pages/sse 30/7/14, Android contract 99).

## What's new in v1.3.0 (2026-10-12)

- **Real-time updates** — the app now listens to the SAME backend
  Server-Sent Events stream the website and Admin Panel use
  (`GET /api/realtime/stream`). A confirmed database change (registration,
  package settlement, commission, withdrawal request/approval/rejection/
  completion, team/status changes, notifications) triggers a debounced
  re-fetch of authoritative data within ~150 ms instead of waiting for the
  next periodic refresh.
- **Reliability first** — events are only a notification: no figure is ever
  taken from an event payload; the app always re-reads the API. Duplicate or
  burst events collapse into one refresh. A dropped stream reconnects with
  capped exponential backoff (1s → 30s max), the connectivity observer
  restarts the stream the moment the network returns, and the existing
  periodic refresh stays as a fallback so a dead stream can never leave
  stale figures on screen.
- **Website parity** — Home.html received the same wiring (instant
  listener refetch on event + unchanged 2s fallback polling), verified
  end-to-end in a real headless Chrome: a real `user.created` broadcast
  produced immediate authoritative re-reads, and a simulated connection
  drop re-handshaked through the backoff path (14/14 checks).
- **Loop fix** — removed the legacy client-side earnings rollover that
  wrote Firebase-era keys no longer present as DB columns; those writes
  were silently discarded yet re-fired on every snapshot, causing a
  constant no-op write/broadcast storm. The backend remains the sole owner
  of daily/monthly earnings rollover. No financial value was ever affected.
- Verified: `assembleDebug` green, dex contains the `realtime/stream`
  client and the `TEST-v1.3.0` label; regression battery green (21 backend/
  frontend suites + 3 real-browser suites, 0 failures) including
  `.e2e_android.mjs` 99/99 and `.e2e_master.mjs` 116/116.

## What's new in v1.2.0 (2026-10-10) (previous)

- **Live offline handling** — a connectivity observer watches the network
  the whole session: the moment the internet drops, the app flips to its
  custom offline state (no raw connection/404 errors anywhere), and when it
  returns the stored session's data refreshes automatically. Feed failures
  caused by a dropped connection also raise the offline state. Friendly,
  localized messages come from the API layer for every request failure.
- **Password visibility toggles** — an eye icon on every password field of
  the app (login "Password", register "Password" / "Create" and "Confirm
  Password"), switching show/hide in place. The website's Login and
  registration (index) pages got the same toggles in this release.
- **Persistent session** (unchanged, verified): tokens live in
  EncryptedSharedPreferences (Android Keystore, AES-256), a restart keeps
  the user signed in until they explicitly log out, and only a real
  401/403 from the backend ever clears the session — going offline never
  logs the user out.
- Platform fixes shipped with this build: homepage runs the **genuine**
  live feeds (no simulated rows ever displayed), admin-panel API base no
  longer resolves to a static host (fixes the HTTP 404 admin login), and
  the database was reset to admin-only with zeroed dashboard metrics.
- Verified: `assembleDebug` green, `aapt` badging reports versionCode 4 /
  versionName 1.2.0.

## What's new in v1.1.1 (2026-10-10)

- **Exactly 5 rows per live section** — LIVE WITHDRAWALS and LIVE DEPOSITS
  now display at most 5 rows (website parity: the homepage slices at 5).
  Rows remain genuine `/api/home/live-feed` records — when fewer than 5
  exist (or none), the section shows exactly what the database holds;
  entries are never fabricated to fill the list.
- Cadence unchanged and asserted: withdrawals refresh every **5 seconds**,
  deposits every **8 seconds**.
- No DEMO/simulation labels in the app (the app only ever renders genuine
  records); the homepage's unlabelled simulated feed is website-side only.
- Verified this build: `assembleDebug` green, `aapt dump badging` reports
  `com.earningpay.app` versionCode 3 / versionName 1.1.1, and the regression
  suites pass — `.e2e_android.mjs` 99/99, `.e2e_homefeed.mjs` 39/39,
  `.e2e_master.mjs` 114/114 (17 suites, 871 assertions, 0 failures).

## What's new in v1.1.0 (2026-10-10)

- **Official logo everywhere** — the website's own SVG artwork (the exact
  `aria-label="EarningPay logo"` vector from the site) converted path-for-path
  and color-for-color: launcher icon, splash screen and in-app branding.
- **Live Withdrawals restored** — genuine completed-withdrawal records from
  `/api/home/live-feed`, refreshed every **5 seconds**, with server-masked
  phones, loading / empty / error states. No fabricated or duplicate rows.
- **Live Deposits restored** — genuine settled deposits from the same
  endpoint, refreshed every **8 seconds**, per-row currency (INR stays ₹,
  USDT stays $ USDT — never converted or mixed).
- **Platform Highlights** — Active Users and Total Withdrawals straight from
  the authoritative `platform_stats` row (completed withdrawals only;
  pending/rejected/failed are never counted).
- API contract suite extended (`.e2e_android.mjs` section 24) — live-feed
  routes, 5s/8s timings, homepage sections and exact logo geometry are
  asserted on every run.

## Backend / test environment

- Native Kotlin + Jetpack Compose app connected to the **same backend/API/MySQL
  database the website and Admin Panel use** (no separate Android database).
- Backend base URL is built into the app (`Api.DEFAULT_BASE_URL`) and points at
  the EarningPay Node.js backend (`sarver.js`) used by the website.
- Test data lives in the local test database (`earningpay_local`); production
  data, admin records, package prices, commission/referral/settlement rules
  and the website UI were not changed.

## Installation

1. Copy the APK to an Android device (Android 8.0+).
2. Open the file and allow installation from unknown sources when prompted,
   **or** install via adb: `adb install EarningPay-TEST-v1.3.0.apk`
3. Open **EarningPay**, register a new account (or use the test login below).

## Test login information (test environment only)

- Email: `apka1791448760608@test.local`
- Password: `pass1234`

You can also register any new account from the app or website. Mobile OTP
login works in TEST mode: no SMS is sent — the backend returns the OTP and
the test build displays it on the verify screen.

## What changed in this build (2026-10-09)

- Exact EarningPay brand palette applied app-wide (Midnight Navy `#030B2A`,
  Electric Blue `#1677FF`, Cyan `#00D9FF`, Royal Purple `#6A1BFF`, Success
  Green `#20D6A3`, white/muted text tokens) plus the exact supplied EarningPay
  logo reproduced on the splash screen, login screen, and adaptive launcher
  icon.
- Bottom navigation is exactly four tabs: **Home / Team / Earnings / Profile**
  (Product is reached from Home; Home stays highlighted there).
- Agent screen now shows the full salary section from the existing backend
  rules: approved daily capacity, today's target (users + deposit), today's
  achievement, remaining target, eligibility, today's salary, the existing
  salary chart, and salary history (`POST /api/agent/status`).
- Backend hardening this build depends on: permanent admin user deletion
  (auth + profile + user rows cascade), admin audit log, settlement status
  column, and the agent capacity/level columns (all idempotent migrations).

## Verification performed (2026-10-09)

- Android contract E2E against the live backend: **84/84 checks passed**
  (run twice in a row): registration, email/password login, mobile OTP login,
  session persistence, team/referral, purchase → settlement → 50%/60%
  commission, withdrawal limits and lifecycle for UPI/Bank/USDT, history
  ownership, UPI/QR ownership, agent apply/approval, notifications,
  logout/login, error hygiene.
- New final master E2E: **78/78 passed** — permanent delete cascade (deleted
  user cannot log in, OTP 404), multi-user QR ownership incl. withdrawal QR,
  settlements data + status, audit-log writes (no secrets), realtime SSE
  (connect + live event), agent salary eligibility → pay → duplicate-payment
  prevention.
- Admin Panel headless E2E: **88/88 passed** (login, live data, withdrawal
  modal + QR viewer, Settlements tab, Audit Log tab, permanent-delete wiring).
- Regression suites all green: website business E2E 68/68 + 41/41, phone UI
  64/64 + browser phone 30/30, country validation 35/35, page smoke 29/29 +
  browser pages 7/7.
- APK: `apksigner` verify OK (v2 scheme, Android Debug certificate),
  `aapt dump badging` reports `com.earningpay.app` v1.0.0 / minSdk 26 /
  launchable `MainActivity`, launcher resources resolve (adaptive icon
  background `#030B2A`), and a DEX string scan found **0 embedded secrets**
  (no admin panel credentials, no passwords, no API keys — only the public
  backend base URL).

## Known limitations

- TEST build only: debug-signed, no production payment/SMS credentials in the
  APK, no Play Store signing.
- OTP is TEST-mode (code returned to the app); a real SMS gateway is not
  wired in this test environment.
- Course-PDF delivery emails require `RESEND_API_KEY` on the backend; without
  it, course emails log as "Email service not configured" (website behaviour
  unchanged).
- Android instrumentation tests were not executed on a physical device in the
  build sandbox (no emulator/device available); all API flows the app calls
  were verified end-to-end over HTTP against the live backend instead, and
  the app itself compiles and packages cleanly (`assembleDebug` → signed APK).
