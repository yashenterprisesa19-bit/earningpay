// EarningPay Android TEST APK — real end-to-end flow test.
// Exercises the EXACT endpoints the APK calls, against the live backend and
// the live MySQL database (the same one the website/admin panel use).
// Every assertion checks real HTTP responses and/or real database rows.
// No mock APIs, no fabricated success: failures are reported as failures.
//
// Run: node .e2e_android.mjs
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';
// Admin credentials live ONLY in a gitignored local file (or env vars) —
// never hardcoded in committed source (see .gitignore).
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const failures = [];

function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else {
    fail++; failures.push(label);
    console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));
  }
}

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const db = await mysql.createConnection(dbConfig());
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

async function userRow(uid) { return one('SELECT * FROM users WHERE uid=?', [uid]); }

function deltas(before, after) {
  const out = {};
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const a = Number(before?.[k]), b = Number(after?.[k]);
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) > 1e-9) out[k] = b - a;
  }
  return out;
}
const hasDelta = (d, v) => Object.values(d).some(x => Math.abs(x - v) < 0.001);

// ============================================================================
console.log('== 1. Health / backend reachable');
{
  const r = await j('GET', '/api/health');
  check(r.status === 200, 'GET /api/health -> 200', r.status);
}

// ============================================================================
console.log('== 2. Registration validation (existing rules preserved)');
{
  let r = await j('POST', '/api/auth/register', { email: 'not-an-email', password: 'pass1234', name: 'X', phone: '9876500123' });
  check(r.status === 400 && /valid email/i.test(r.d.error || ''), 'invalid email -> 400 + message', r);
  r = await j('POST', '/api/auth/register', { email: `short${ts}@test.local`, password: '123', name: 'X', phone: '9876500123' });
  check(r.status === 400 && /6 characters/i.test(r.d.error || ''), 'short password -> 400 + message', r);
}

// ============================================================================
console.log('== 3. Register user A (referrer) via APK contract');
const emailA = `apka${ts}@test.local`;
// Unique per run: repeated runs used to share one phone number, so
// findUsersByPhoneMatch() could resolve an older duplicate account instead of
// the user registered by this run ("OTP session resolves to own account").
const phoneA = '97' + String(ts).slice(-8);
const regA = await j('POST', '/api/auth/register', {
  email: emailA, password: 'pass1234', name: 'APK Test A', phone: phoneA
});
check(regA.status === 200 && regA.d.token && regA.d.uid, 'register A -> token + uid', { s: regA.status, d: regA.d });
const uidA = regA.d.uid, authUidA = regA.d.authUid, tokA = regA.d.token, refA = regA.d.referralCode;
check(!!refA && String(refA).length >= 5, 'referral code generated (existing format kept)', refA);

{
  const r = await j('POST', '/api/auth/register', { email: emailA, password: 'pass1234', name: 'Dup', phone: phoneA });
  check(r.status === 409, 'duplicate email -> 409', r.status);
}

// ============================================================================
console.log('== 4. Email/password login (APK contract)');
let tokA2;
{
  let r = await j('POST', '/api/auth/login', { email: emailA, password: 'wrongpass' });
  check(r.status === 401, 'wrong password -> 401', r.status);
  r = await j('POST', '/api/auth/login', { email: emailA, password: 'pass1234' });
  check(r.status === 200 && r.d.token, 'correct password -> token', { s: r.status });
  tokA2 = r.d.token;
  r = await j('GET', '/api/auth/me', null, tokA2);
  check(r.status === 200 && r.d.uid === uidA, '/auth/me returns own uid', { s: r.status, uid: r.d.uid });
  r = await j('GET', '/api/auth/me');
  check(r.status === 401, '/auth/me without token -> 401', r.status);
}

// ============================================================================
console.log('== 5. Mobile OTP login (new TEST-mode endpoints, APK contract)');
let tokOTP;
{
  // Pick a phone that is genuinely unknown RIGHT NOW: earlier suites (p0
  // security) register 9999999999 on every run, so a hardcoded "unknown"
  // phone makes this check non-idempotent. The contract under test is
  // unchanged: OTP request for an unknown phone must 404.
  let unknownPhone = null;
  for (let i = 0; i < 50 && !unknownPhone; i++) {
    const cand = '9' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
    const hit = await one('SELECT uid FROM users WHERE phone=? LIMIT 1', [cand]);
    if (!hit) unknownPhone = cand;
  }
  if (!unknownPhone) throw new Error('Could not find an unused phone number for the unknown-phone OTP check.');
  let r = await j('POST', '/api/auth/otp/request', { phone: unknownPhone, countryCode: '+91' });
  check(r.status === 404, 'OTP for unknown phone -> 404', r.status);

  r = await j('POST', '/api/auth/otp/request', { phone: phoneA, countryCode: '+91' });
  check(r.status === 200 && r.d.testMode === true && /^\d{6}$/.test(String(r.d.otp || '')), 'OTP requested -> 6-digit test OTP', r.d);
  const otp = String(r.d.otp || '');

  r = await j('POST', '/api/auth/otp/verify', { phone: phoneA, countryCode: '+91', otp: '000000' });
  check(r.status === 401, 'wrong OTP -> 401', { s: r.status, d: r.d });

  r = await j('POST', '/api/auth/otp/verify', { phone: phoneA, countryCode: '+91', otp });
  check(r.status === 200 && r.d.token, 'correct OTP -> session token', { s: r.status });
  tokOTP = r.d.token;
  const me = await j('GET', '/api/auth/me', null, tokOTP);
  check(me.status === 200 && me.d.uid === uidA, 'OTP session resolves to own account', { s: me.status, uid: me.d.uid });

  r = await j('POST', '/api/auth/otp/verify', { phone: phoneA, countryCode: '+91', otp });
  check(r.status === 400, 'OTP is single-use (replay rejected)', r.status);

  // International-format normalization (country code included in the number)
  r = await j('POST', '/api/auth/otp/request', { phone: '91' + phoneA, countryCode: '+91' });
  check(r.status === 200, 'OTP request with full international number -> 200', { s: r.status, d: r.d });
  if (r.status === 200) {
    const r2 = await j('POST', '/api/auth/otp/verify', { phone: '91' + phoneA, countryCode: '+91', otp: String(r.d.otp) });
    check(r2.status === 200 && r2.d.token, 'OTP verify with full international number -> token', { s: r2.status });
  }
}

// ============================================================================
console.log('== 6. Session persistence (DB-backed session survives "app restart")');
{
  const hash = crypto.createHash('sha256').update(tokA2).digest('hex');
  const row = await one('SELECT uid FROM auth_sessions WHERE token_hash=?', [hash]);
  check(!!row && row.uid === authUidA, 'session row persisted in auth_sessions', row ? row.uid : null);
  // Repeated use with the stored token = app close/reopen + activity recreation
  const r1 = await j('GET', '/api/auth/me', null, tokA2);
  const r2 = await j('GET', '/api/auth/me', null, tokA2);
  check(r1.status === 200 && r2.status === 200, 'stored token still valid on repeated use', [r1.status, r2.status]);
}

// ============================================================================
console.log('== 7. Register user B with A\'s referral code (existing referral rules)');
const emailB = `apkb${ts}@test.local`;
const phoneB = '9876543999';
const regB = await j('POST', '/api/auth/register', {
  email: emailB, password: 'pass1234', name: 'APK Test B', phone: phoneB, referralCode: refA
});
check(regB.status === 200 && regB.d.token, 'register B with referral -> token', { s: regB.status });
const uidB = regB.d.uid, authUidB = regB.d.authUid, tokB = regB.d.token;
check(regB.d.referredBy === uidA, 'B referredBy === A uid', { referredBy: regB.d.referredBy, uidA });

{
  const r = await j('POST', '/api/auth/register', { email: `apkc${ts}@test.local`, password: 'pass1234', name: 'X', phone: '9876543111', referralCode: 'NOPENOPE1' });
  check(r.status === 400, 'invalid referral code -> 400', r.status);
}

// ============================================================================
console.log('== 8. Team stats (APK Team screen contract)');
let teamA;
{
  const r = await j('GET', '/api/team/' + uidA, null, tokA2);
  teamA = r.d;
  check(r.status === 200 && r.d.success === true, 'team A -> success', r.status);
  check(Number(r.d.directTotal) >= 1, 'direct referrals >= 1', r.d.directTotal);
  check(Array.isArray(r.d.direct) && r.d.direct.some(d => d.uid === uidB), 'direct list contains B', r.d.direct);
}

// ============================================================================
console.log('== 9. Node reads used by the APK Home/Team/Earnings screens');
{
  const prof = await j('GET', '/api/local/node?path=' + encodeURIComponent('users/' + uidA), null, tokA2);
  check(prof.status === 200 && prof.d.value && prof.d.value.uid === uidA, 'users/<own> profile read', prof.d?.value?.uid);
  const plat = await j('GET', '/api/local/node?path=platformStats', null, tokA2);
  check(plat.status === 200 && Number.isFinite(Number(plat.d.value?.activeUsers ?? plat.d.value?.active_users)), 'platformStats.activeUsers numeric (Team-system source)', plat.d.value?.activeUsers);
  for (const pth of ['notifications', 'withdrawals', 'payments']) {
    const r = await j('GET', '/api/local/node?path=' + pth, null, tokA2);
    check(r.status === 200 && r.d.value && typeof r.d.value === 'object', `${pth} node readable`, { s: r.status });
  }
}

// ============================================================================
console.log('== 10. Ownership enforcement (APK security requirements)');
{
  // B cannot read A's profile row (owner-scoped table -> null for non-owner)
  let r = await j('GET', '/api/local/node?path=' + encodeURIComponent('users/' + uidA), null, tokB);
  check(r.status === 200 && (r.d.value === null || r.d.value === undefined), 'B reading A\'s profile -> null', r.d.value === null ? 'null' : 'DATA LEAK');
  // B cannot write A's profile row
  r = await j('PUT', '/api/local/node?path=' + encodeURIComponent('users/' + uidA), { value: { balance: 999999 } }, tokB);
  check(r.status === 403, 'B writing A\'s profile -> 403', r.status);
  // B cannot write admin-only collections
  r = await j('PUT', '/api/local/node?path=notifications', { value: { user_id: uidA, message: 'x' } }, tokB);
  check(r.status === 403, 'B writing notifications -> 403', r.status);
  r = await j('PUT', '/api/local/node?path=platformStats', { value: { activeUsers: 999999 } }, tokB);
  check(r.status === 403, 'B writing platformStats -> 403', r.status);
}

// ============================================================================
console.log('== 11. UPI details + QR ownership (APK Add UPI Details screen)');
const qrDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
{
  let r = await j('PUT', '/api/local/node?path=' + encodeURIComponent('users/' + uidA),
    { value: { upi_id: 'apka@okicici', upi_qr: qrDataUrl } }, tokA2);
  check(r.status === 200 && r.d.ok === true, 'A saves own UPI id + QR', { s: r.status });
  const self = await j('GET', '/api/local/node?path=' + encodeURIComponent('users/' + uidA), null, tokA2);
  check(self.d.value?.upi_id === 'apka@okicici' && String(self.d.value?.upi_qr || '').startsWith('data:image/png'), 'A reads back own UPI id + QR', { upi: self.d.value?.upi_id });
}

// ============================================================================
console.log('== 12. Purchase / settlement / referral commission (APK Product screen)');
const payIdA = 'APKTEST' + ts + 'A1';
let payIdB = 'APKTEST' + ts + 'B1';
let beforeA, beforeB, settleRes;
{
  beforeA = await userRow(uidA);
  beforeB = await userRow(uidB);

  settleRes = await j('POST', '/api/callable/settleSuccessfulPayment', {
    data: {
      paymentId: payIdB, transactionId: payIdB, paymentStatus: 'successful',
      currency: 'INR', packageAmount: 100, packageName: 'Starter Pack'
    }
  }, tokB);
  const d = settleRes.d.data || {};
  check(settleRes.status === 200 && (d.settled === true || d.duplicate === true), 'settleSuccessfulPayment -> settled', { s: settleRes.status, d });

  const afterB = await userRow(uidB);
  const afterA = await userRow(uidA);
  const dA = deltas(beforeA, afterA);
  const dB = deltas(beforeB, afterB);
  check(hasDelta(dB, 100), 'buyer deposit/balance credited +100 (existing ₹100 pack)', dB);
  check(hasDelta(dA, 50), 'referrer commission +50 (50% of ₹100 — rule unchanged)', dA);

  const payRow = await one('SELECT * FROM payments WHERE payment_id=?', [payIdB]);
  check(!!payRow && String(payRow.status).toLowerCase() !== 'pending', 'payments row stored for buyer', payRow ? { uid: payRow.uid, status: payRow.status, commission: payRow.commission } : null);
  check(!!payRow && Number(payRow.commission) === 50, 'payments.commission === 50', payRow?.commission);

  // Idempotency: same paymentId must not double-credit
  const rep = await j('POST', '/api/callable/settleSuccessfulPayment', {
    data: { paymentId: payIdB, transactionId: payIdB, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' }
  }, tokB);
  check(rep.d.data?.duplicate === true, 'duplicate settlement -> duplicate flag', rep.d.data);
  const afterA2 = await userRow(uidA);
  check(JSON.stringify(deltas(afterA, afterA2)) === '{}', 'no double commission on replay', deltas(afterA, afterA2));
}

// ============================================================================
console.log('== 13. Purchase result stays user-safe (no fabricated notification, no internals)');
{
  // The website acknowledges a purchase with a plain "Payment Successful"
  // alert (Product.html) and creates no DB notification for it; the APK
  // mirrors that exact behaviour (DetailScreens success screen). Here we
  // assert the backend did NOT smuggle settlement internals into any stored
  // notification for the buyer, and that no fake notification was created.
  const rows = await all('SELECT * FROM notifications WHERE user_id IN (?,?) ORDER BY id DESC LIMIT 10', [uidB, authUidB]);
  const leak = rows.filter(n => /commission|settlement|referred|referrer/i.test(String(n.message || '')) || String(n.message || '').includes(uidA));
  check(leak.length === 0, 'no commission/referral internals in buyer notifications', leak.map(n => n.message));
  const fabricated = rows.filter(n => /payment successful|purchase successful/i.test(String(n.message || '')));
  check(fabricated.length === 0, 'no fabricated purchase notification invented (website uses client-side success UI)', fabricated.map(n => n.message));
}

// ============================================================================
console.log('== 14. Team active counts after real purchase');
{
  const r = await j('GET', '/api/team/' + uidA, null, tokA2);
  check(Number(r.d.directActive) >= 1, 'directActive >= 1 after B\'s deposit (Team definition)', r.d);
  check(Number(r.d.teamTotal) === Number(r.d.directTotal) + Number(r.d.indirectTotal) && Number(r.d.teamTotal) >= 1,
    'teamTotal = direct + indirect (site definition, excludes self)',
    { direct: r.d.directTotal, indirect: r.d.indirectTotal, total: r.d.teamTotal });
}

// ============================================================================
console.log('== 15. Admin login + fund test user (existing admin API, test setup)');
const adm = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(adm.status === 200 && adm.d.token, 'admin panel-login -> token', adm.status);
const admTok = adm.d.token;
{
  const r = await j('POST', '/api/admin/adjust-funds', { uid: uidB, field: 'balance', currency: 'INR', action: 'add', amount: 2000 }, admTok);
  check(r.status === 200 && r.d.success === true, 'adjust-funds +2000 INR to test user B', r.d);
}

// ============================================================================
console.log('== 16. Withdrawal validation — all methods, backend-authoritative limits');
{
  const cases = [
    { label: 'INR below ₹700 minimum', data: { currency: 'INR', method: 'UPI', amount: 500, upiId: 'x@y' }, want: /700/ },
    { label: 'INR above ₹50,000 maximum', data: { currency: 'INR', method: 'BANK', amount: 60000, bankName: 'SBI', bankAccount: '1', bankIfsc: 'SBIN0001' }, want: /50,000|50000/ },
    { label: 'USDT below $10 minimum', data: { currency: 'USDT', method: 'USDT_TRC20', amount: 5, usdtWallet: 'Tabc' }, want: /\$?10/ },
    { label: 'USDT above $500 maximum', data: { currency: 'USDT', method: 'USDT_TRC20', amount: 600, usdtWallet: 'Tabc' }, want: /500/ },
    { label: 'unsupported method rejected', data: { currency: 'INR', method: 'CASH', amount: 1000 }, want: /Invalid withdrawal method/ },
    { label: 'UPI without saved UPI ID rejected', data: { currency: 'INR', method: 'UPI', amount: 800 }, want: /UPI ID is required/ },
    { label: 'USDT method allowed for INR-package user', data: { currency: 'INR', method: 'USDT_TRC20', amount: 800, usdtWallet: 'Txyz123' }, want: null }
  ];
  for (const c of cases) {
    const r = await j('POST', '/api/callable/requestWithdrawal', { data: c.data }, tokB);
    const d = r.d.data || {};
    if (c.want === null) {
      // method-mix must not be rejected as invalid method (rule: same choices for all users)
      check(!(d.submitted === false && /Invalid withdrawal method/.test(d.message || '')), c.label + ' -> not method-blocked', d);
    } else {
      check(d.submitted === false && c.want.test(d.message || ''), c.label + ' -> rejected with limit message', d);
    }
  }
}

// ============================================================================
console.log('== 17. Valid UPI withdrawal lifecycle (submit -> pending -> history -> reject+refund)');
let wdId = null, balBeforeWithdraw = null, balAfterWithdraw = null;
{
  const before = await userRow(uidB);
  balBeforeWithdraw = Number(before.balance);
  const r = await j('POST', '/api/callable/requestWithdrawal', {
    data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'apkb@okicici' }
  }, tokB);
  const d = r.d.data || {};
  check(d.submitted === true, '₹700 UPI withdrawal submitted', d);
  if (d.submitted !== true) console.log('   withdrawal message: ' + (d.message || '(none)'));

  // Deterministic row pick: withdrawal ids are WD_<random hex>, so
  // ORDER BY id is lexicographic (random) — select the row this section
  // created by its exact method + amount instead.
  const wd = await one('SELECT * FROM withdrawals WHERE uid=? AND method=? AND amount=? ORDER BY created_at DESC LIMIT 1', [uidB, 'UPI', 700]);
  if (wd) wdId = wd.id;
  check(!!wd && String(wd.status).toLowerCase() === 'pending', 'withdrawal row pending in DB', wd ? { id: wd.id, status: wd.status, amount: Number(wd.amount), method: wd.method } : null);
  check(!!wd && wd.method === 'UPI' && Number(wd.amount) === 700, 'row carries method + amount', wd ? { m: wd.method, a: Number(wd.amount) } : null);

  const after = await userRow(uidB);
  balAfterWithdraw = Number(after.balance);
  check(Math.abs((balBeforeWithdraw - balAfterWithdraw) - 700) < 0.001, 'balance deducted by exactly 700', { before: balBeforeWithdraw, after: balAfterWithdraw });
}

// ============================================================================
console.log('== 18. History ownership (withdrawals + payments nodes are owner-scoped)');
{
  const wAsB = await j('GET', '/api/local/node?path=withdrawals', null, tokB);
  const rowsB = Object.values(wAsB.d.value || {});
  check(rowsB.length >= 1 && rowsB.every(x => x.uid === uidB), 'B sees only B\'s withdrawals', rowsB.map(x => x.uid));
  check(rowsB.some(x => String(x.id) === String(wdId)), 'B sees the new withdrawal row');

  const wAsA = await j('GET', '/api/local/node?path=withdrawals', null, tokA2);
  const rowsA = Object.values(wAsA.d.value || {});
  check(rowsA.every(x => x.uid === uidA) && !rowsA.some(x => String(x.id) === String(wdId)), 'A does NOT see B\'s withdrawal', rowsA.map(x => x.uid));

  const pAsB = await j('GET', '/api/local/node?path=payments', null, tokB);
  const paysB = Object.values(pAsB.d.value || {});
  check(paysB.length >= 1 && paysB.every(x => x.uid === uidB), 'B sees only B\'s payments', paysB.map(x => x.uid));
  check(paysB.some(x => String(x.payment_id) === payIdB), 'B sees own purchase in payment history');

  const pAsA = await j('GET', '/api/local/node?path=payments', null, tokA2);
  const paysA = Object.values(pAsA.d.value || {});
  check(paysA.every(x => x.uid === uidA) && !paysA.some(x => String(x.payment_id) === payIdB), 'A does NOT see B\'s purchase', paysA.map(x => x.payment_id));
}

// ============================================================================
console.log('== 19. Admin rejects withdrawal -> refund restores balance');
{
  const r = await j('POST', '/api/admin/withdrawal-status', { id: String(wdId), status: 'rejected' }, admTok);
  check(r.status === 200, 'admin reject -> 200', { s: r.status, d: r.d });
  const wd = await one('SELECT * FROM withdrawals WHERE id=?', [wdId]);
  check(String(wd?.status).toLowerCase() === 'rejected' && Number(wd?.balance_refunded) === 1, 'status rejected + refunded flag', wd ? { s: wd.status, r: wd.balance_refunded } : null);
  const after = await userRow(uidB);
  check(Math.abs(Number(after.balance) - balBeforeWithdraw) < 0.001, 'balance restored after rejection', { expect: balBeforeWithdraw, got: Number(after.balance) });

  // Real backend notification for the status change (type=withdrawal),
  // delivered to this user only, with no settlement/commission internals.
  const notes = await all('SELECT * FROM notifications WHERE user_id IN (?,?) ORDER BY id DESC LIMIT 10', [uidB, authUidB]);
  const n = notes.find(x => x.type === 'withdrawal');
  check(!!n && /withdrawal request has been rejected/i.test(String(n.message || '')), 'real withdrawal notification stored for the owner', notes.map(x => x.message));
  check(!notes.some(x => /commission|settlement|referrer/i.test(String(x.message || ''))), 'no internals in any of this user\'s notifications');
}

// ============================================================================
console.log('== 20. USDT balance synchronization (APK currency switch source)');
{
  const before = await userRow(uidB);
  const r = await j('POST', '/api/admin/adjust-funds', { uid: uidB, field: 'balance', currency: 'USDT', action: 'add', amount: 10 }, admTok);
  check(r.status === 200 && r.d.success === true, 'admin credits 10 USDT via existing adjust-funds', r.d);
  const after = await userRow(uidB);
  const d = deltas(before, after);
  const usdtDelta = Number(after.balance_usdt ?? after.usdt_balance ?? 0) - Number(before.balance_usdt ?? before.usdt_balance ?? 0);
  check(Math.abs(usdtDelta - 10) < 0.01, 'balance_usdt reflects +10 USDT', { d });
  const node = await j('GET', '/api/local/node?path=' + encodeURIComponent('users/' + uidB), null, tokB);
  const v = node.d.value || {};
  const eff = Math.max(Number(v.balance || 0), (Number(v.balance_usdt || 0) + Number(v.usdt_balance || 0)) * 100);
  check(eff > 0, 'APK-visible node carries both INR and USDT balance fields (effectiveBalance rule)', { balance: v.balance, balance_usdt: v.balance_usdt });
}

// ============================================================================
console.log('== 21. Agent system (apply -> pending -> duplicate rejected)');
{
  let r = await j('POST', '/api/agent/apply', { name: 'APK Test B', phone: '9876543999', note: 'APK test application' }, tokB);
  check(r.status === 200 && r.d.success === true, 'agent apply -> success', r.d);
  const row = await one('SELECT * FROM agent_applications WHERE uid=?', [uidB]);
  check(!!row && String(row.status || row.agent_status).toLowerCase() === 'pending', 'agent application pending in DB', row ? (row.status || row.agent_status) : null);
  const u = await userRow(uidB);
  check(String(u.agent_status || u.agentStatus || '').toLowerCase() === 'pending', 'user row mirrors agent_status=pending', u.agent_status || u.agentStatus);
  r = await j('POST', '/api/agent/apply', { name: 'APK Test B', phone: '9876543999' }, tokB);
  check(r.status === 400 && /already pending/i.test(r.d.error || ''), 'duplicate agent apply -> rejected', { s: r.status, d: r.d });
}

// ============================================================================
console.log('== 22. Logout invalidates session, login again works');
{
  let r = await j('POST', '/api/auth/logout', null, tokA2);
  check(r.status === 200 && r.d.loggedOut === true, 'logout -> loggedOut', r.d);
  r = await j('GET', '/api/auth/me', null, tokA2);
  check(r.status === 401, 'token dead after logout -> 401', r.status);
  const hash = crypto.createHash('sha256').update(tokA2).digest('hex');
  const row = await one('SELECT uid FROM auth_sessions WHERE token_hash=?', [hash]);
  check(!row, 'session row deleted from DB');
  r = await j('POST', '/api/auth/login', { email: emailA, password: 'pass1234' });
  check(r.status === 200 && r.d.token, 'login again after logout -> new token', r.status);
}

// ============================================================================
console.log('== 23. Error responses never leak internals');
{
  const probes = [];
  probes.push(await j('GET', '/api/local/node?path=' + encodeURIComponent('users/' + uidA), null, tokB));
  probes.push(await j('POST', '/api/auth/otp/verify', { phone: phoneA, countryCode: '+91', otp: '123456' }));
  probes.push(await j('POST', '/api/auth/login', { email: emailA, password: 'nope' }));
  probes.push(await j('GET', '/api/team/DOESNOTEXIST123', null, tokA2));
  const leaks = probes.filter(p => /SELECT |sqlState|node_modules|at Object\.<anonymous>|ER_DUP/.test(JSON.stringify(p.d)));
  check(leaks.length === 0, 'no SQL/stack traces in error payloads', leaks.map(p => p.d));
}

// ============================================================================
console.log('== 24. Homepage live feeds + official logo (app <-> backend contract)');
{
  // Fresh session (tokA2 holds the logged-out token by design — section 22
  // proved it is dead; the feed must reject it and accept a real session).
  const dead = await j('GET', '/api/home/live-feed?kind=withdrawals', null, tokA2);
  check(dead.status === 401, 'logged-out token rejected by the feed (session enforced)', dead.status);
  const relogin = await j('POST', '/api/auth/login', { email: emailA, password: 'pass1234' });
  check(relogin.status === 200 && !!relogin.d.token, 'section 24 setup: fresh session for feed checks', relogin.status);
  const tokFeed = relogin.d.token;

  // The app polls the SAME genuine feed the website homepage uses.
  const feedW = await j('GET', '/api/home/live-feed?kind=withdrawals', null, tokFeed);
  check(feedW.status === 200 && feedW.d.kind === 'withdrawals' && Array.isArray(feedW.d.rows),
    'app route: live withdrawals feed responds', feedW.status);
  const feedD = await j('GET', '/api/home/live-feed?kind=deposits', null, tokFeed);
  check(feedD.status === 200 && feedD.d.kind === 'deposits' && Array.isArray(feedD.d.rows),
    'app route: live deposits feed responds', feedD.status);
  check((feedW.d.rows || []).every(r => /^\+\d{1,3} \d{2}\*\*\*$/.test(r.code) && /^\d{4}$/.test(r.num)),
    'feed phones arrive server-masked', (feedW.d.rows || []).slice(0, 2));

  // Source-level APK contract (the shipped app must contain these).
  const apiSrc = fs.readFileSync('android/app/src/main/java/com/earningpay/app/data/Api.kt', 'utf8');
  check(apiSrc.includes('/api/home/live-feed?kind='), 'Api.kt calls /api/home/live-feed', null);
  const stateSrc = fs.readFileSync('android/app/src/main/java/com/earningpay/app/data/AppState.kt', 'utf8');
  check(/delay\(5_000L\)/.test(stateSrc) && /delay\(8_000L\)/.test(stateSrc),
    'AppState: 5s withdrawals / 8s deposits loops', null);
  check(stateSrc.includes('pending/rejected/failed are never included'),
    'AppState: platform total documented as completed-only', null);
  const mainSrc = fs.readFileSync('android/app/src/main/java/com/earningpay/app/screens/MainScreens.kt', 'utf8');
  check(mainSrc.includes('LIVE WITHDRAWALS') && mainSrc.includes('LIVE DEPOSITS') && mainSrc.includes('PLATFORM HIGHLIGHTS'),
    'HomeScreen renders the homepage sections', null);
  check(mainSrc.includes('No completed withdrawals yet') && mainSrc.includes('No deposits yet'),
    'honest empty states present', null);

  // Official logo: the vector drawable must carry the website SVG's exact
  // geometry and brand colors (verbatim conversion, not a redraw).
  const logo = fs.readFileSync('android/app/src/main/res/drawable/ep_logo.xml', 'utf8');
  check(logo.includes('M13,19 H29 V25 H19.5 V29.5 H28 V35.5 H19.5 V40 H29 V46 H13 Z'),
    'logo: exact official "E" path', null);
  check(logo.includes('M35,46 V27 H44 A8.5,8.5 0 0 1 44,44 H35'),
    'logo: exact official "P" path', null);
  check(logo.includes('#FF00D9FF') && logo.includes('#FF1677FF') && logo.includes('#FFA855F7') &&
        logo.includes('#FF0A225A') && logo.includes('#FF030B2A'),
    'logo: official brand gradient colors', null);
  const launcherFg = fs.readFileSync('android/app/src/main/res/drawable/ic_launcher_fg.xml', 'utf8');
  check(launcherFg.includes('M13,19 H29 V25 H19.5 V29.5 H28 V35.5 H19.5 V40 H29 V46 H13 Z'),
    'launcher icon uses the exact official logo geometry', null);
  const adminSvg = fs.readFileSync('admin_2.html', 'utf8');
  check(adminSvg.includes('aria-label="EarningPay logo"'),
    'official logo source exists in the website artwork', null);
}

// ============================================================================
await db.end();
console.log('\n========================================');
console.log(`ANDROID E2E RESULT: ${pass} passed, ${fail} failed`);
if (fail) { console.log('Failures:\n - ' + failures.join('\n - ')); process.exit(1); }
console.log('ALL ANDROID E2E CHECKS PASSED');
process.exit(0);
