// ---------------------------------------------------------------------------
// PAYMENT OPTIONS + MANUAL USDT (TRC20) DEPOSIT REVIEW — isolated E2E
// Requirement 5: independent enable/disable of payment options, USDT TRC20
// manual review with admin approve/reject, and demo-checkout (Live/Demo)
// enforcement on the client-side settlement path.
// Runs against earningpay_test on port 3999 — NEVER the live database.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

const db = await mysql.createConnection(dbConfig());
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// ---------- setup: admin + users ----------
// Reset option rows first so this suite is re-runnable: with COUNT=0 the
// server re-seeds its documented defaults on the next request.
await db.query('DELETE FROM payment_options').catch(() => {});
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.token, 'admin panel-login -> token', al.status);
const TOK = al.d.token;

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `payopt${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `PayOpt ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register user ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// ---------- public options endpoint: defaults ----------
let r = await j('GET', '/api/payment-options');
check(r.status === 200 && r.d.success && Array.isArray(r.d.data), 'GET /api/payment-options works unauthenticated', r.status);
const byMethod = m => (r.d.data || []).find(o => o && o.method === m) || null;
check(byMethod('demo_checkout') && byMethod('demo_checkout').enabled === true, 'default: demo_checkout enabled', byMethod('demo_checkout'));
check(byMethod('usdt_trc20') && byMethod('usdt_trc20').enabled === false, 'default: usdt_trc20 disabled', byMethod('usdt_trc20'));

// ---------- admin-only guard ----------
const U = await registerUser('U');
r = await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: false }, U.token);
check(r.status === 403, 'non-admin cannot update payment options (403)', r.status);
r = await j('GET', '/api/payment-options');
check(byMethodEnabled(r, 'demo_checkout') === true, 'options unchanged after unauthorized attempt', r.d.data);
function byMethodEnabled(res, m) { const row = (res.d.data || []).find(o => o && o.method === m); return row ? row.enabled : null; }

// ---------- demo checkout gate (Live/Demo enforcement) ----------
r = await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: false }, TOK);
check(r.status === 200 && r.d.data && r.d.data.enabled === false, 'admin disables demo_checkout', r.d.data);

const B1 = await registerUser('B1');
r = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'GATE' + ts, transactionId: 'GATE' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter' } }, B1.token);
check(r.status === 403 && /disabled/i.test(r.d.error || ''), 'settle refused while demo checkout disabled (403)', r);
let ub = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [B1.uid]);
check(Number(ub.totaldeposit) === 0, 'no activation happened through the gated path', ub);

// Admin bypass: admins may still settle manually (e.g. offline arrangements).
r = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'ADM' + ts, transactionId: 'ADM' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter' } }, TOK);
check(r.status === 200 && r.d.data && r.d.data.settled === true, 'admin bypasses the gate (manual arrangements)', r.d);

r = await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: true }, TOK);
check(r.status === 200 && r.d.data.enabled === true, 'admin re-enables demo_checkout', r.d.data);
r = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'REOPEN' + ts, transactionId: 'REOPEN' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter' } }, B1.token);
check(r.status === 200 && r.d.data && r.d.data.settled === true, 'settle works again after re-enable', r.d);

// ---------- enable USDT TRC20 + wallet config ----------
r = await j('POST', '/api/admin/payment-options/update',
  { method: 'usdt_trc20', enabled: true, config: { usdtAddress: 'TXYZtestWalletAddress1234567890' } }, TOK);
check(r.status === 200 && r.d.data.enabled === true, 'admin enables usdt_trc20', r.d.data);
r = await j('GET', '/api/payment-options');
check(byMethodEnabled(r, 'usdt_trc20') === true, 'public options reflect enabled usdt_trc20', r.d.data);
check((byMethod('usdt_trc20').config || {}).usdtAddress === 'TXYZtestWalletAddress1234567890', 'public options expose the TRC20 wallet address', byMethod('usdt_trc20'));
check(byMethodEnabled(r, 'demo_checkout') === true, 'demo_checkout stayed independently enabled', r.d.data);

// ---------- validation on submit ----------
const B2 = await registerUser('B2');
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 555, packageName: 'Weird', txHash: 'aabbccddeeff00112233', amountSent: 5 } }, B2.token);
check(r.status === 400 && /unsupported/i.test(r.d.error || ''), 'unsupported USDT package rejected (400)', r.d);
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 10, packageName: 'Starter', txHash: 'abc', amountSent: 10 } }, B2.token);
check(r.status === 400 && /transaction hash/i.test(r.d.error || ''), 'short tx hash rejected (400)', r.d);

const TX1 = '0xUSDTTX' + ts;
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 10, packageName: 'Starter Pack', txHash: TX1, amountSent: 10 } }, B2.token);
check(r.status === 200 && r.d.data && r.d.data.requestId && r.d.data.status === 'pending', 'valid deposit request -> pending', r.d);
const REQ1 = r.d.data.requestId;
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 10, packageName: 'Starter Pack', txHash: TX1, amountSent: 10 } }, B2.token);
check(r.status === 409 && /already submitted/i.test(r.d.error || ''), 'same tx hash cannot be reused (409)', r.d);

// ---------- admin reject ----------
const B3 = await registerUser('B3');
const TX3 = '0xUSDTTXR' + ts;
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 20, packageName: 'Pro Pack', txHash: TX3, amountSent: 20 } }, B3.token);
check(r.status === 200 && r.d.data.requestId, 'third request submitted', r.d);
const REQ3 = r.d.data.requestId;
r = await j('POST', '/api/admin/deposit-request/review', { requestId: REQ3, action: 'reject', note: 'tx not found on chain' }, TOK);
check(r.status === 200 && r.d.data.status === 'rejected', 'admin rejects request -> status rejected', r.d.data);
ub = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [B3.uid]);
check(Number(ub.totaldeposit) === 0 && Number(ub.balance) === 0, 'rejected request credits nothing', ub);
r = await j('POST', '/api/admin/deposit-request/review', { requestId: REQ3, action: 'approve' }, TOK);
check(r.status === 409, 'cannot approve an already-rejected request (409)', r.status);

// ---------- admin approve + exactly-once settlement ----------
r = await j('POST', '/api/admin/deposit-request/review', { requestId: REQ1, action: 'approve' }, TOK);
check(r.status === 200 && r.d.data.status === 'approved', 'admin approves request -> status approved', r.d.data);
check(r.d.settlement && (r.d.settlement.settled === true || r.d.settlement.duplicate === true), 'approval triggers settlement', r.d.settlement);
ub = await one('SELECT `balance`, `totaldeposit`, `activation_status`, `activation_currency` FROM users WHERE uid=?', [B2.uid]);
check(Number(ub.totaldeposit) === 1000 && String(ub.activation_status) === 'active' && String(ub.activation_currency) === 'USDT',
  'approved USDT deposit activates package (10 USDT = 1000 INR value)', ub);
const pp = await one('SELECT payment_id, status FROM processed_payments WHERE payment_id=?', ['USDTDEP_' + REQ1]);
check(!!pp && String(pp.status) === 'settled', 'processed_payments row exists with deterministic payment id', pp);

// Replay safety: approving again must not double-credit.
r = await j('POST', '/api/admin/deposit-request/review', { requestId: REQ1, action: 'approve' }, TOK);
check(r.status === 200 && r.d.settlement && r.d.settlement.duplicate === true, 're-approve replays as duplicate (idempotent)', r.d.settlement);
ub = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [B2.uid]);
check(Number(ub.totaldeposit) === 1000, 'balance NOT double-credited after re-approve', ub);

// Pending guard: a pending request cannot be flipped twice concurrently —
// sequential second reject on an approved row must 409.
r = await j('POST', '/api/admin/deposit-request/review', { requestId: REQ1, action: 'reject' }, TOK);
check(r.status === 409, 'cannot reject an approved request (409)', r);

// ---------- independence: disabling USDT leaves demo checkout working ----------
r = await j('POST', '/api/admin/payment-options/update', { method: 'usdt_trc20', enabled: false }, TOK);
check(r.status === 200 && r.d.data.enabled === false, 'admin disables usdt_trc20 only', r.d.data);
const B4 = await registerUser('B4');
r = await j('POST', '/api/callable/submitDepositRequest',
  { data: { packageAmount: 10, packageName: 'Starter', txHash: '0xNOPE' + ts } }, B4.token);
check(r.status === 403 && /disabled/i.test(r.d.error || ''), 'deposit submit refused while USDT option off (403)', r.d);
r = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'STILL' + ts, transactionId: 'STILL' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter' } }, B4.token);
check(r.status === 200 && r.d.data && r.d.data.settled === true, 'demo checkout unaffected by USDT toggle (independent)', r.d);
r = await j('GET', '/api/payment-options');
check(byMethodEnabled(r, 'demo_checkout') === true && byMethodEnabled(r, 'usdt_trc20') === false, 'public options: demo on, USDT off', r.d.data);

// ---------- audit trail ----------
const aud1 = await one("SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE action='payment_option_updated'");
check(Number(aud1.c) >= 4, 'payment option changes written to audit ledger', aud1.c);
const aud2 = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='deposit_request_approved' AND reference_id=? LIMIT 1", [REQ1]);
check(!!aud2 && Number(aud2.amount) === 10, 'deposit approval written to audit ledger', aud2 && aud2.amount);

// ---------- withdrawal fee (default OFF, admin-controlled) ----------
r = await j('GET', '/api/payment-options');
const feeRow0 = (r.d.data || []).find(o => o && o.method === 'withdrawal_fee');
check(!!feeRow0 && feeRow0.enabled === false && Number((feeRow0.config || {}).percent || 0) === 0,
  'withdrawal fee seeded default OFF (0%)', feeRow0);

const W = await registerUser('W');
await j('POST', '/api/admin/adjust-funds', { uid: W.uid, field: 'balance', currency: 'INR', action: 'add', amount: 5000 }, TOK);

// Fee OFF: full amount paid out, fee 0.
r = await j('POST', '/api/callable/requestWithdrawal',
  { data: { amount: 800, currency: 'INR', method: 'UPI', upiId: 'feeoff@ybl' } }, W.token);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'fee OFF: withdrawal submitted', r.d);
check(Number(r.d.data.fee || 0) === 0 && Number(r.d.data.netAmount) === 800, 'fee OFF: fee=0, net=amount', r.d.data);
let wr = await one('SELECT fee_amount, net_amount FROM withdrawals WHERE id=?', [r.d.data.withdrawalId]);
check(!!wr && Number(wr.fee_amount) === 0 && Number(wr.net_amount) === 800, 'fee OFF: row records fee=0/net=800', wr);

// Validation: percent must be 0..100.
r = await j('POST', '/api/admin/payment-options/update', { method: 'withdrawal_fee', enabled: true, config: { percent: 150 } }, TOK);
check(r.status === 400 && /percent/i.test(r.d.error || ''), 'fee percent > 100 rejected (400)', r.d);

// Enable 5%.
r = await j('POST', '/api/admin/payment-options/update', { method: 'withdrawal_fee', enabled: true, config: { percent: 5 } }, TOK);
check(r.status === 200 && r.d.data.enabled === true && Number(r.d.data.config.percent) === 5, 'fee enabled at 5%', r.d.data);

r = await j('POST', '/api/callable/requestWithdrawal',
  { data: { amount: 1000, currency: 'INR', method: 'UPI', upiId: 'feeon@ybl' } }, W.token);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'fee ON: withdrawal submitted', r.d);
check(Number(r.d.data.fee) === 50 && Number(r.d.data.netAmount) === 950 && Number(r.d.data.feePercent) === 5,
  'fee ON: fee=50, net=950, percent=5', r.d.data);
wr = await one('SELECT fee_amount, net_amount FROM withdrawals WHERE id=?', [r.d.data.withdrawalId]);
check(!!wr && Number(wr.fee_amount) === 50 && Number(wr.net_amount) === 950, 'fee ON: row records fee=50/net=950', wr);
check(/fee/i.test(String(r.d.data.message)) && /950/.test(String(r.d.data.message)),
  'response message discloses fee + payout', r.d.data.message);
const uw = await one('SELECT `balance` FROM users WHERE uid=?', [W.uid]);
check(Number(uw.balance) === 3200, 'balance debited FULL amount (5000 - 800 - 1000 = 3200)', uw.balance);

// Public options expose the fee so clients can disclose it.
r = await j('GET', '/api/payment-options');
const feeRow1 = (r.d.data || []).find(o => o && o.method === 'withdrawal_fee');
check(!!feeRow1 && feeRow1.enabled === true && Number(feeRow1.config.percent) === 5, 'public options expose enabled 5% fee', feeRow1);

// Disable again → historic behaviour resumes, AND restore the pristine
// 0% default so downstream suites (admin_updates P8) see a clean baseline.
r = await j('POST', '/api/admin/payment-options/update', { method: 'withdrawal_fee', enabled: false, config: { percent: 0 } }, TOK);
check(r.status === 200 && r.d.data.enabled === false, 'fee disabled again (back to OFF)', r.d.data);
check(Number((r.d.data.config || {}).percent || 0) === 0, 'fee config restored to 0% (no state leak to other suites)', r.d.data.config);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
