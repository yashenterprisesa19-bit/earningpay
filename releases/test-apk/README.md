# EarningPay Android TEST APK — v1.0.0

| Field | Value |
| --- | --- |
| APK version | 1.0.0 (versionCode 1) |
| Build type | **TEST build** — debug-signed, not for Play Store |
| Build date | 2026-10-08 |
| Package | `com.earningpay.app` |
| Min / target SDK | Android 8.0 (API 26) / API 34 |
| File | `EarningPay-TEST-v1.0.0.apk` (17,417,544 bytes ≈ 16.6 MB) |
| SHA-256 | `c42cb8fe1bdb9e917466f23e8b120fecf4e3608d4fec527b69c7051204b68e62` |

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
   **or** install via adb: `adb install EarningPay-TEST-v1.0.0.apk`
3. Open **EarningPay**, register a new account (or use the test login below).

## Test login information (test environment only)

- Email: `apka1791448760608@test.local`
- Password: `pass1234`

You can also register any new account from the app or website. Mobile OTP
login works in TEST mode: no SMS is sent — the backend returns the OTP and
the test build displays it on the verify screen.

## Verification performed (2026-10-08)

- Android E2E against the live backend: **84/84 checks passed**
  (registration, email/password login, mobile OTP login, session persistence,
  team/referral, purchase → settlement → 50%/60% commission, withdrawal limits
  and lifecycle for UPI/Bank/USDT, history ownership, UPI/QR ownership, agent
  apply, notifications, logout/login, error hygiene).
- Website/backend regression after backend changes: **94/94 checks passed**
  (admin API + Admin Panel UI 57/57, country phone validation 30/30,
  page render smoke 7/7).
- APK: ZIP integrity OK, `apksigner` verify OK (Android Debug certificate),
  `aapt dump badging` reports `com.earningpay.app` v1.0.0.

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
  were verified end-to-end over HTTP against the live backend instead.
