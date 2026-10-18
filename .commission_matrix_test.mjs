// ---------------------------------------------------------------------------
// COMMISSION MATRIX — dedicated, repeatable referral/commission E2E suite.
// Runs against the ISOLATED test DB (earningpay_test @3999 — NEVER live) and
// proves the OWNER'S documented rule end-to-end through the real settlement
// API (/api/callable/settleSuccessfulPayment), not by reading code:
//
//   ₹100 package  = 50%  → ₹50       $10 USDT = 50%  → ₹500 (= $10×100 INR)
//   ₹200 package  = 60%  → ₹120      $20 USDT = 60%  → ₹1200 (= $20×100 INR)
//
// The rate ALWAYS follows the REFERRRED user's purchased package — never the
// referrer's own locked tier (regression case: a 60%-tier referrer referring
// a ₹100 buyer must still earn exactly ₹50).
//
// Also proves: referral-code attribution, exactly-once commission recording,
// duplicate-settlement idempotency, buyer receives NO self-commission, INR and
// USDT accounting stay separate (currency column + INR deposit value), and
// referrer earnings counters accumulate.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';

const BASE = process.env.BASE || await ensureServer();
const USDT_TO_INR = 100;

let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const one = async (sql, args) => { const [r] = await db.query(sql, args); return r[0]; };
const all = async (sql, args) => { const [r] = await db.query(sql, args); return r; };

const ts = String(Date.now()).slice(-10);
async function register(tag, referralCode) {
  const email = `cmx${tag}${ts}@test.local`;
  const r = await j('POST', '/api/auth/register', {
    email, password: 'pass1234', name: 'CMX ' + tag,
    phone: ts + String(Math.floor(Math.random() * 9000) + 1000),
    ...(referralCode ? { referralCode } : {})
  });
  if (!(r.status === 200 && r.d.uid)) { check(false, 'register ' + tag, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}
async function settle(user, { paymentId, currency, packageAmount, packageName }) {
  return j('POST', '/api/callable/settleSuccessfulPayment',
    { data: { paymentId, transactionId: paymentId, currency, packageAmount, packageName }, uid: user.uid },
    user.token);
}
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

try {
  // ---- referrer R: fresh user, no locked tier ------------------------------
  const R = await register('R');
  const rRow = await one('SELECT referral_code, balance, total_earning FROM users WHERE uid=?', [R.uid]);
  const rCode = String(rRow.referral_code || '');
  check(!!rCode, 'referrer has a referral code (attribution source)', rCode);

  // ---- the four required packages, each through a referred buyer ----------
  const MATRIX = [
    { tag: 'A', currency: 'INR',  packageAmount: 100, rate: 0.5, depositInr: 100,  commission: 50 },
    { tag: 'B', currency: 'INR',  packageAmount: 200, rate: 0.6, depositInr: 200,  commission: 120 },
    { tag: 'C', currency: 'USDT', packageAmount: 10,  rate: 0.5, depositInr: 1000, commission: 500 },
    { tag: 'D', currency: 'USDT', packageAmount: 20,  rate: 0.6, depositInr: 2000, commission: 1200 }
  ];
  let cumulative = 0;
  const rows = [];
  const buyers = {};
  for (const m of MATRIX) {
    const B = await register(m.tag, rCode);
    const bRow = await one('SELECT referred_by, balance, totaldeposit FROM users WHERE uid=?', [B.uid]);
    check(String(bRow.referred_by || '') === rCode || String(bRow.referred_by || '') === R.uid,
      `buyer ${m.tag}: referred_by resolves to the referrer (code or uid)`, { got: bRow.referred_by, code: rCode, uid: R.uid });

    const payId = `CMX_${m.tag}_${Date.now()}`;
    buyers[m.tag] = { user: B, payId, m };
    const res = await settle(B, { paymentId: payId, currency: m.currency, packageAmount: m.packageAmount, packageName: `CMX ${m.currency} ${m.packageAmount}` });
    check(res.status === 200 && !res.d.error, `buyer ${m.tag}: settlement accepted (demo)`, res);

    const pay = await one('SELECT * FROM payments WHERE payment_id=?', [payId]);
    check(pay && String(pay.status) === 'settled' && Number(pay.deposit_value_inr) === m.depositInr,
      `buyer ${m.tag}: payment settled, deposit_value_inr = ${m.depositInr}`, pay && { s: pay.status, v: pay.deposit_value_inr });

    const bAfter = await one('SELECT balance, totaldeposit, activation_status, activation_currency FROM users WHERE uid=?', [B.uid]);
    check(Number(bAfter.totaldeposit) === m.depositInr, `buyer ${m.tag}: totaldeposit = ${m.depositInr}`, bAfter.totaldeposit);
    check(Number(bAfter.balance) === 0, `buyer ${m.tag}: NO self-commission credited`, bAfter.balance);
    check(String(bAfter.activation_status).toLowerCase() === 'active' && String(bAfter.activation_currency).toUpperCase() === m.currency,
      `buyer ${m.tag}: active in OWN currency (${m.currency})`, { s: bAfter.activation_status, c: bAfter.activation_currency });

    const rcs = await all('SELECT * FROM referral_commissions WHERE payment_id=?', [payId]);
    check(rcs.length === 1, `buyer ${m.tag}: EXACTLY ONE commission row (idempotency)`, rcs.length);
    const rc = rcs[0] || {};
    check(near(rc.commission_rate, m.rate), `buyer ${m.tag}: rate = BUYER package rate ${m.rate} (expected ${m.rate}, actual ${rc.commission_rate})`, rc.commission_rate);
    check(near(rc.commission, m.commission), `buyer ${m.tag}: commission = ${m.commission} (expected ${m.commission}, actual ${rc.commission})`, rc.commission);
    check(rc.referrer_uid === R.uid, `buyer ${m.tag}: credited to the real referrer`, rc.referrer_uid);
    check(String(rc.currency).toUpperCase() === m.currency, `buyer ${m.tag}: commission row keeps own currency (${m.currency})`, rc.currency);

    cumulative += m.commission;
    const rAfter = await one('SELECT balance, balance_inr, total_earning, today_earning FROM users WHERE uid=?', [R.uid]);
    check(near(rAfter.balance, cumulative) && near(rAfter.balance_inr, cumulative),
      `referrer after ${m.tag}: balance (+mirror) = ${cumulative}`, { balance: rAfter.balance, balance_inr: rAfter.balance_inr });
    check(Number(rAfter.total_earning) >= cumulative && Number(rAfter.today_earning) >= m.commission,
      `referrer after ${m.tag}: total/today earnings accumulate`, { total: rAfter.total_earning, today: rAfter.today_earning });
    rows.push({ pkg: `${m.currency} ${m.packageAmount}`, rate: m.rate, expected: m.commission, actual: rc.commission, ok: near(rc.commission, m.commission) });
  }

  // ---- duplicate settlement of the SAME payment id ------------------------
  const A0 = buyers.A;
  const beforeDup = await one('SELECT balance FROM users WHERE uid=?', [R.uid]);
  const dupRes = await settle(A0.user, { paymentId: A0.payId, currency: A0.m.currency, packageAmount: A0.m.packageAmount, packageName: 'CMX INR 100' });
  check(dupRes.status === 200 && /duplicate/i.test(JSON.stringify(dupRes.d)),
    'duplicate settle of the SAME payment id is detected as duplicate (no reprocessing)', dupRes.d);
  const rcCountA = await all('SELECT * FROM referral_commissions WHERE payment_id=?', [A0.payId]);
  check(rcCountA.length === 1, 'duplicate settle: STILL exactly one commission row', rcCountA.length);
  const afterDup = await one('SELECT balance FROM users WHERE uid=?', [R.uid]);
  check(near(afterDup.balance, beforeDup.balance), 'duplicate settle: referrer balance UNCHANGED (no double credit)', { before: beforeDup.balance, after: afterDup.balance });
  const bADup = await one('SELECT totaldeposit, balance FROM users WHERE uid=?', [A0.user.uid]);
  check(Number(bADup.totaldeposit) === A0.m.depositInr && Number(bADup.balance) === 0, 'duplicate settle: buyer totals unchanged', bADup);
  check(!!(await one('SELECT * FROM company_settlements WHERE buyer_uid=?', [A0.user.uid])), 'settlement record exists exactly for the first buyer', null);

  // ---- REGRESSION: referrer's 60% tier must NOT override a ₹100 referral --
  const T = await register('T');
  const tCode = String((await one('SELECT referral_code FROM users WHERE uid=?', [T.uid])).referral_code || '');
  const tPay = `CMX_T_${Date.now()}`;
  await settle(T, { paymentId: tPay, currency: 'INR', packageAmount: 200, packageName: 'CMX Tier 200' });
  const tRow = await one('SELECT permanent_commission_rate, balance FROM users WHERE uid=?', [T.uid]);
  check(Number(tRow.permanent_commission_rate) === 0.6, 'referrer T locked the 60% tier via her own ₹200 purchase', tRow.permanent_commission_rate);
  check(Number(tRow.balance) === 0, 'referrer T got NO self-commission on her own purchase', tRow.balance);

  const B5 = await register('E', tCode);
  const payB5 = `CMX_E_${Date.now()}`;
  await settle(B5, { paymentId: payB5, currency: 'INR', packageAmount: 100, packageName: 'CMX INR 100' });
  const rcB5 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [payB5]);
  check(near(rcB5.commission_rate, 0.5) && near(rcB5.commission, 50),
    'REGRESSION: 60%-tier referrer referring a ₹100 buyer earns exactly ₹50 at 50% (tier does NOT override)',
    { rate: rcB5.commission_rate, commission: rcB5.commission });
  rows.push({ pkg: 'INR 100 via 60% tier referrer', rate: 0.5, expected: 50, actual: rcB5.commission, ok: near(rcB5.commission, 50) });

  console.log('\n=== COMMISSION MATRIX (expected vs actual) ===');
  for (const r of rows) console.log(`${r.ok ? 'OK  ' : 'BAD '} ${r.pkg.padEnd(28)} rate=${r.rate}  expected ₹${r.expected}  actual ₹${r.actual}`);
} finally {
  await db.end();
}
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);