// ---------------------------------------------------------------------------
// RENDERED-UI COUNTER VERIFICATION — Phase 7 Step 10 (Home, Profile, Android).
// Team.html rendered checks live in .referral_repair_test (E2-E5) and
// .financial_lifecycle_test (UI1-UI4); this suite covers the remaining
// interfaces: Profile's rank card, Home's own fetched state, and the Android
// registration contract (source-level — no emulator in this sandbox).
// Isolated DB: earningpay_test @3999 (NEVER live).
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

try {
  const ts = String(Date.now()).slice(-9);
  // R with one qualifying direct referral (U active via ₹100 DEMO settlement).
  const r1 = await j('POST', '/api/auth/register', { email: `uiR${ts}@test.local`, password: 'pass1234', name: 'UI R', phone: '96' + ts });
  check(r1.status === 200, 'setup: referrer registered', r1.status);
  const R1 = { uid: r1.d.uid, token: r1.d.token, email: `uiR${ts}@test.local` };
  const r1Code = String((await one('SELECT referral_code FROM users WHERE uid=?', [R1.uid])).referral_code);
  const u2 = await j('POST', '/api/auth/register', { email: `ui2${ts}@test.local`, password: 'pass1234', referralCode: r1Code, name: 'UI Two', phone: '97' + ts });
  check(u2.status === 200, 'setup: referred registered with join code', u2.status);
  const U2 = { uid: u2.d.uid, token: u2.d.token };
  const payId = 'UI_' + Date.now();
  const s = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: payId, transactionId: payId, currency: 'INR', packageAmount: 100, packageName: 'UI pkg' }, uid: U2.uid }, U2.token);
  check(s.status === 200 && !s.d.error, 'setup: qualifying deposit settled', s.d);

  // ===== Profile.html rendered =============================================
  const pp = await loadPage('Profile.html', { token: R1.token, user: { uid: R1.uid, email: R1.email, name: 'UI R' }, waitMs: 4500 });
  check((pp.pageErrors || []).length === 0, 'PF1 Profile.html executes with no page errors', (pp.pageErrors || []).slice(0, 2));
  const rankTxt = ((pp.window.document.getElementById('rankReferral') || {}).textContent || '').trim();
  check(rankTxt.includes('1'), 'PF2 Profile rank card renders "1 referrals" (Active Direct from /api/auth/me)', rankTxt);

  // ===== Home.html rendered ================================================
  const hp = await loadPage('Home.html', { token: R1.token, user: { uid: R1.uid, email: R1.email, name: 'UI R' }, waitMs: 5000 });
  check((hp.pageErrors || []).length === 0, 'HM1 Home.html executes with no page errors', (hp.pageErrors || []).slice(0, 2));
  check((hp.window.__MODULE_ERRORS__ || []).length === 0, 'HM2 Home.html module block clean', (hp.window.__MODULE_ERRORS__ || []).slice(0, 1));
  // Home's own fetched state (let-declared at script top level, reachable via
  // the window's global lexical environment) must carry the live counters.
  let hb = null;
  try { hb = hp.window.eval('userBalances'); } catch (e) { hb = null; }
  check(!!hb, 'HM3 Home userBalances state reachable after its own data fetch', hb === null ? 'eval failed' : 'ok');
  if (hb) {
    check(Number(hb.activeDepositedReferrals) === 1, 'HM4 Home state Active Direct = 1 (source: users/<uid> read)', hb.activeDepositedReferrals);
    check(Number(hb.totalEarning) >= 50, 'HM5 Home state Total Earning >= 50 (settlement credited)', hb.totalEarning);
  }

  // ===== Android contract (source) =========================================
  const kt = fs.readFileSync(new URL('./android/app/src/main/java/com/earningpay/app/data/Api.kt', import.meta.url), 'utf8');
  check(/body\.put\("referralCode", referral\)/.test(kt), 'AN1 Android register() sends referralCode in the POST body', null);
  check(/post\("\/api\/auth\/register", body\)/.test(kt), 'AN2 Android register() targets /api/auth/register', null);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} finally {
  await db.end();
}
process.exit(fail ? 1 : 0);
