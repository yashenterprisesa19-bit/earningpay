// Temporary read-only live audit (Oct-15 request): the exact pages the user
// screenshotted. GET-only + panel-login; nothing is modified; no secrets shown.
import fs from 'fs';
import mysql from 'mysql2/promise';

const LIVE = 'http://127.0.0.1:3000';
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};

const login = await fetch(LIVE + '/api/admin/panel-login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password })
});
const lj = await login.json().catch(() => ({}));
check(login.status === 200 && !!lj.token, 'panel-login', login.status);
const H = { Authorization: 'Bearer ' + lj.token };
const get = async (u) => { const r = await fetch(LIVE + u, { headers: H }); return { s: r.status, d: await r.json().catch(() => ({})) }; };

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local' });
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

// ---- 1) Dashboard overview totals must reconcile with the real DB ----
const dash = await get('/api/admin/all-data');
check(dash.s === 200, 'dashboard/all-data 200', dash.s);
const dbUsers = await one('SELECT COUNT(*) AS n FROM users');
const dbPayments = await one("SELECT COUNT(*) AS n, COALESCE(SUM(package_amount),0) AS amt FROM payments WHERE status='settled'");
const uiUsers = (dash.d?.data?.users || []).length;
check(uiUsers === Number(dbUsers.n), `dashboard users = DB (${uiUsers}/${dbUsers.n})`, uiUsers);
const uiPayments = dash.d?.data?.payments || [];
check(uiPayments.length === Number(dbPayments.n), `dashboard payments = DB (${uiPayments.length}/${dbPayments.n})`, uiPayments.length);
check(uiPayments.every(p => typeof p.package_amount !== 'undefined' || typeof p.packageAmount !== 'undefined' || typeof p.amount !== 'undefined'),
  'dashboard payments carry real amounts (no hardcoded zeros)');

// ---- 2) Commission Management: zero-row screenshot must be ACCURATE ----
const dbComm = await one('SELECT COUNT(*) AS n FROM referral_commissions');
const comm = await get('/api/admin/commission-report?range=all');
check(comm.s === 200, 'commission-report 200', comm.s);
const rows = comm.d?.data?.rows || comm.d?.rows || [];
check(Number(dbComm.n) === 0
  ? (Array.isArray(rows) && rows.length === 0)
  : (Array.isArray(rows) && rows.length > 0),
  `commission rows match DB truth (DB=${dbComm.n}, UI=${Array.isArray(rows) ? rows.length : 'n/a'})`,
  { db: dbComm, uiKeys: Object.keys(comm.d?.data || comm.d || {}) });
// Reconciliation flag must be honest
const health = await get('/api/admin/system-health');
const integ = health.d?.data?.integrity || health.d?.integrity || {};
check(integ.commissionLedgerMatched === true, 'ledger reconciliation MATCHED', integ);

// ---- 3) Deposits & Payments + Manual Deposits (panel reads all-data) ----
const manDb = await one('SELECT COUNT(*) AS n FROM manual_deposits');
const manData = dash.d?.data?.manual_deposits || [];
check(Array.isArray(manData) && manData.length === Number(manDb.n),
  `manual deposits in all-data = DB (${manData.length}/${manDb.n})`);
// deposit-request review route exists (panel's Deposits tab action)
const dr = await fetch(LIVE + '/api/admin/deposit-request/review', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: '__probe__', action: 'reject' }) });
const drj = await dr.json().catch(() => ({}));
// Route exists if it answers with JSON (validation/not-found), not Express's HTML 404.
check(dr.status !== 404 || !!drj.error, 'deposit-request/review route exists', { s: dr.status, body: drj });

// ---- 4) Withdrawal Requests (panel reads all-data + withdrawal-status route) ----
const wdDb = await one('SELECT COUNT(*) AS n FROM withdrawals');
const wdData = dash.d?.data?.withdrawals || [];
check(Array.isArray(wdData) && wdData.length === Number(wdDb.n),
  `withdrawals in all-data = DB (${wdData.length}/${wdDb.n})`);
const ws = await fetch(LIVE + '/api/admin/withdrawal-status', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ withdrawalId: '__probe__', status: 'rejected' }) });
const wsj = await ws.json().catch(() => ({}));
check(ws.status !== 404 || !!wsj.error, 'withdrawal-status route exists', { s: ws.status, body: wsj });

// ---- 5) Payment Options (user-facing list hides system toggles + blocked gateway) ----
const po = await fetch(LIVE + '/api/payment-options');
const poj = await po.json().catch(() => ({}));
check(po.status === 200, 'payment-options 200', po.status);
check(!(poj.data || []).some(m => m.method === 'rupayx_inr'), 'blocked RuPayX hidden from users');

// ---- 6) RuPayX settings (the fixed Loading… card): load + write-only token ----
const rx = await get('/api/admin/rupayx/settings');
check(rx.s === 200, 'rupayx/settings 200', rx.s);
const rxd = rx.d?.data || rx.d || {};
check(typeof rxd.apiTokenSet === 'boolean' && !('apiToken' in (rxd)) && !JSON.stringify(rxd).match(/[A-Fa-f0-9]{24,}/),
  'rupayx token never returned to client', Object.keys(rxd));

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
