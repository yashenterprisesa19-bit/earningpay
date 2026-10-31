// ---------------------------------------------------------------------------
// FINAL MASTER TEST — §2 (Product page), §7 (Manage Users button layout),
// §8 (traceable financial dashboard), §6/§3 (the ₹100 real payment stays
// intact and credited exactly once). Mock/sandbox only — no real money.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import fs from 'fs';
import mysql from 'mysql2/promise';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

// ===========================================================================
// 1. PRODUCT PAGE — four packages intact, testing/transparency paragraph gone,
//    required USD conversion disclosure kept, payment flow untouched
// ===========================================================================
const productHtml = fs.readFileSync(new URL('./EarningPay_6Files local host/Product.html', import.meta.url), 'utf8');
check(!/Amount transparency/i.test(productHtml), 'product: testing/amount-transparency paragraph removed');
check(!/hidden ₹1 deduction/i.test(productHtml), 'product: ₹1-deduction testing note removed');
check(/published rate \(1 USDT = ₹100\)/.test(productHtml), 'product: required USD conversion disclosure KEPT');
check(/buyPackage\('Starter Pack', 100, 'INR'\)/.test(productHtml), 'product: ₹100 package intact');
check(/buyPackage\('Basic Pack', 200, 'INR'\)/.test(productHtml), 'product: ₹200 package intact');
check(/buyPackage\('USDT Starter', 10, 'USDT'\)/.test(productHtml), 'product: $10 package intact');
check(/buyPackage\('USDT Pro', 20, 'USDT'\)/.test(productHtml), 'product: $20 package intact');
check(/api\/rupayx\/create-order|openRuPayX|rupayx/i.test(productHtml), 'product: RuPayX checkout flow still wired');
check(!/8af2af6c|SECRET_TOKEN|user_token\s*[:=]\s*['"][0-9a-f]{20,}/i.test(productHtml), 'product: no gateway token in frontend');

// ===========================================================================
// 2. MANAGE USERS — one horizontal, left-aligned row in the exact order
//    Edit Balance → Unlock Principal → Reset User Data → Delete
// ===========================================================================
const adminHtml = fs.readFileSync(new URL('./admin_2.html', import.meta.url), 'utf8');
const rowStart = adminHtml.indexOf('openEditBalanceModal');
const rowEnd = adminHtml.indexOf("deleteUserRecord('${safeUserId}', '${safeName}')", rowStart);
check(rowStart > 0 && rowEnd > rowStart, 'layout: Manage Users action row found');
const seg = adminHtml.slice(Math.max(0, rowStart - 500), rowEnd + 500);
const pos = label => seg.indexOf(label);
const pEdit = pos('Edit Balance'), pUnlock = pos('Unlock Principal'), pReset = pos('Reset User Data'), pDel = pos('Delete');
check(pEdit >= 0 && pUnlock > pEdit && pReset > pUnlock && pDel > pReset,
  'layout: exact order Edit Balance → Unlock Principal → Reset User Data → Delete', { pEdit, pUnlock, pReset, pDel });
check(/<div class="flex flex-wrap items-center justify-start gap-2">/.test(seg),
  'layout: single container — left-aligned (justify-start), consistent gap, wraps on mobile');
check(!/mt-1\.5[\s\S]{0,80}w-full/.test(seg), 'layout: buttons no longer stacked full-width vertically');
const cellStart = adminHtml.lastIndexOf('<td class="p-4">', rowStart);
const cellEnd = adminHtml.indexOf('</td>', rowEnd);
const cell = adminHtml.slice(cellStart, cellEnd);
check(cellStart > 0 && cellEnd > rowEnd &&
  (cell.match(/<td/g) || []).length === 1 &&
  ['Edit Balance', 'Unlock Principal', 'Reset User Data', 'Delete'].every(l => cell.includes(l)),
  'layout: all four buttons live in ONE action cell (Delete column merged)');
check(!adminHtml.includes('<th class="p-4">Delete</th>'), 'layout: separate Delete column header removed');
check(/colspan="9"/.test(adminHtml), 'layout: empty-state colspan matches the 9-column header');
check((seg.match(/shrink-0/g) || []).length >= 4, 'layout: every button shrinks-0 so the row stays one line until it wraps');

// ===========================================================================
// 3. TRACEABLE FINANCIAL DASHBOARD (§8) — every figure recomputed from rows
// ===========================================================================
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'pnl: admin login', al.status);
const TOK = al.d.token;
const r = await j('GET', '/api/admin/profit-loss?range=all', null, TOK);
check(r.status === 200 && r.d.success, 'pnl: endpoint responds', r.status);
const d = r.d.data || {};

const db = await mysql.createConnection(dbConfig());
const g = async (sql, p) => { const [rows] = await db.query(sql, p || []); return Number(Object.values(rows[0] || { c: 0 })[0]) || 0; };
const dbDepInr = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND currency<>'USDT'");
const dbRupayx = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND gateway_reference='rupayx' AND currency<>'USDT'");
const dbSettled = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='settled'");
const dbPending = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='pending'");
const dbFailed = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='failed'");
const dbWdPendingCnt = await g("SELECT COUNT(*) c FROM withdrawals WHERE LOWER(status)='pending'");
const dbWdPendingAmt = await g("SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE LOWER(status)='pending'");
const dbCom = await g("SELECT COALESCE(SUM(commission),0) c FROM referral_commissions WHERE currency<>'USDT'");
const dbWdPaid = await g("SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE LOWER(status) IN ('approved','completed','paid') AND currency<>'USDT'");
const dbSal = await g("SELECT COALESCE(SUM(salary),0) c FROM agent_salary_history WHERE currency<>'USDT'");

check(Number(d.deposits && d.deposits.inr) === dbDepInr, 'pnl: deposits INR reconciles to settled payment rows', { api: d.deposits && d.deposits.inr, db: dbDepInr });
check(Number(d.ruPayXVerifiedDeposits && d.ruPayXVerifiedDeposits.inr) === dbRupayx, 'pnl: RuPayX verified collection reconciles', { api: d.ruPayXVerifiedDeposits && d.ruPayXVerifiedDeposits.inr, db: dbRupayx });
check(Number(d.payments && d.payments.settled && d.payments.settled.count) === dbSettled &&
  Number(d.payments && d.payments.pending && d.payments.pending.count) === dbPending &&
  Number(d.payments && d.payments.failed && d.payments.failed.count) === dbFailed,
  'pnl: settled/pending/failed payment counts reconcile', { api: d.payments, db: { dbSettled, dbPending, dbFailed } });
check(Number(d.withdrawalsPending && d.withdrawalsPending.count) === dbWdPendingCnt &&
  Number(d.withdrawalsPending && d.withdrawalsPending.inr) === dbWdPendingAmt,
  'pnl: pending withdrawal requests reconcile (never counted as payouts)', { api: d.withdrawalsPending, db: { dbWdPendingCnt, dbWdPendingAmt } });
check(Number(d.withdrawalsPaid && d.withdrawalsPaid.inr) === dbWdPaid, 'pnl: payout total reconciles to withdrawal rows', { api: d.withdrawalsPaid && d.withdrawalsPaid.inr, db: dbWdPaid });
const expectNet = Number((dbDepInr - dbCom - dbWdPaid - dbSal).toFixed(2));
check(Number(d.netInr) === expectNet, 'pnl: NET INR = deposits − commissions − payouts − salary (recomputed)', { api: d.netInr, expectNet });
check(d.definitions && typeof d.definitions.deposits === 'string' && /not profit/i.test(d.definitions.deposits),
  'pnl: deposits defined as collected funds, NOT profit', d.definitions && d.definitions.deposits);
check(!!d.definitions && !!d.definitions.testRecords && !!d.definitions.netInr && !!d.definitions.withdrawalsPending,
  'pnl: precise definitions supplied for every displayed metric', d.definitions && Object.keys(d.definitions));
check(/NOT company profit/i.test(d.note || ''), 'pnl: note states deposits are not company profit', d.note);
await db.end();

// ===========================================================================
// 4. THE ₹100 REAL PAYMENT (live DB) — intact, credited exactly once
// ===========================================================================
const live = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.LIVE_DB_NAME || 'earningpay_local', decimalNumbers: true
});
const [settledRows] = await live.query("SELECT payment_id, package_amount, status FROM payments WHERE LOWER(status)='settled'");
check(settledRows.length === 1 && String(settledRows[0].payment_id) === 'RUPAYX_1793193823469de98ec35' && Number(settledRows[0].package_amount) === 100,
  'live: the verified ₹100 payment is intact (exactly one settled row)', settledRows);
const [[guard]] = await live.query('SELECT COUNT(*) c FROM processed_payments');
check(Number(guard.c) === 1, 'live: settlement guard = 1 (credited exactly once, never double-credited)', guard.c);
const [[adm]] = await live.query("SELECT uid, totaldeposit FROM users WHERE uid='UM0001'");
check(!!adm && Number(adm.totaldeposit) === 100, 'live: admin account preserved with the real ₹100 total deposit', adm);
const [[wdCnt]] = await live.query('SELECT COUNT(*) c FROM withdrawals');
check(Number(wdCnt.c) === 0, 'live: confirmed ₹700 test withdrawal removed', wdCnt.c);
const [[pend]] = await live.query("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='pending'");
check(Number(pend.c) === 0, 'live: no PENDING payments remain anywhere', pend.c);
const [[demoLeft]] = await live.query("SELECT COUNT(*) c FROM payments WHERE payment_id LIKE 'PAYPAL_DEMO_%' OR payment_id LIKE 'WD_PX_%'");
check(Number(demoLeft.c) === 0, 'live: no demo/test payment rows remain', demoLeft.c);
await live.end();

console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
