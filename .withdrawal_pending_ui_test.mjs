// ---------------------------------------------------------------------------
// WITHDRAWAL PENDING-LIST + USER MANAGER REGRESSION — isolated E2E.
// Reproduces the two reported defects and proves the fixes, against the
// isolated test DB (earningpay_test @3999) — NEVER the live database.
//
// Defect 1: after an admin approves a withdrawal, it still appeared under
//           "Pending Withdrawals" (the stat counted ALL rows and the table
//           had no status filter/column).
// Defect 2: the User Manager "Withdrawals" column always showed ₹0 because
//           it read non-existent per-user mirror columns instead of the
//           withdrawal rows.
//
// Also proves: API + DB status correctness, duplicate-approval protection
// (no second payout, no second deduction), rejection refund, and that a
// genuinely pending request stays visible.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());
const one = async (q, p = []) => { const [r] = await db.query(q, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, d: { error: String(e && e.message || e) } }; }
}

// ---------------- setup: admin + funded user ----------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login', al.status);
const TOK = al.d.token;

const email = `wdui${ts}@test.local`;
const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'WD UI Tester', phone: String(ts).slice(-10) });
check(reg.status === 200 && !!reg.d.uid, 'register test user', reg.status);
const UID = reg.d.uid;
const userTok = (await j('POST', '/api/auth/login', { email, password: 'pass1234' })).d.token;

let r = await j('POST', '/api/admin/adjust-funds', { uid: UID, field: 'balance', currency: 'INR', action: 'add', amount: 2700 }, TOK);
check(r.status === 200, 'fund test user with ₹2700', r.status);

// ---------------- WD1: request -> approve ----------------
r = await j('POST', '/api/callable/requestWithdrawal', { data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'wdtest@upi' } }, userTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'WD1 withdrawal request created', r.d);
const WD1 = r.d.data && r.d.data.withdrawalId;
check(!!WD1, 'WD1 id returned', r.d);

const wd1Row = WD1 ? await one('SELECT status, amount FROM withdrawals WHERE id=?', [WD1]) : null;
check(!!wd1Row && String(wd1Row.status).toLowerCase() === 'pending', 'WD1 stored as pending in MySQL', wd1Row);

r = await j('POST', '/api/admin/withdrawal-status', { id: WD1, status: 'approved' }, TOK);
check(r.status === 200 && r.d.success === true, 'admin approves WD1 -> API success', r.d);

// Acceptance: the DATABASE holds the correct final status after approval.
const afterApprove = WD1 ? await one('SELECT status FROM withdrawals WHERE id=?', [WD1]) : null;
check(!!afterApprove && String(afterApprove.status).toLowerCase() === 'approved', 'DB status is approved after approval', afterApprove);

// Duplicate approval protection: no second payout, no second deduction.
const balBeforeDup = await one('SELECT balance FROM users WHERE uid=?', [UID]);
r = await j('POST', '/api/admin/withdrawal-status', { id: WD1, status: 'approved' }, TOK);
check(r.status === 400, 'duplicate approval rejected (400)', r.status);
const balAfterDup = await one('SELECT balance FROM users WHERE uid=?', [UID]);
check(Number(balAfterDup.balance) === Number(balBeforeDup.balance), 'duplicate approval did NOT deduct twice', { before: balBeforeDup.balance, after: balAfterDup.balance });

// ---------------- WD2: a genuinely pending request must stay visible ----------------
r = await j('POST', '/api/callable/requestWithdrawal', { data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'wdtest@upi' } }, userTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'WD2 pending request created', r.d);
const WD2 = r.d.data && r.d.data.withdrawalId;

// ---------------- Admin Panel UI ----------------
const env = await loadPage('admin_2.html', { token: TOK, user: { uid: 'UM0001' }, waitMs: 5000 });
const w = env.window;
check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), 'panel parses (no script regression)', (env.pageErrors || []).slice(0, 1));
try { await w.fetchAllData(); } catch (e) { console.log('fetchAllData:', e && e.message); }
await new Promise(res => setTimeout(res, 800));

// The shared test DB holds other suites' withdrawals too, so the expected
// pending count is read from the database itself — the panel must show EXACTLY
// the number of pending/processing rows that exist, no more (approved rows
// must not be counted).
const pendExpected = await one("SELECT COUNT(*) AS n FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN ('pending','processing')");
const stat = w.document.getElementById('stat-withdrawals');
const statText = stat ? String(stat.innerText ?? stat.textContent) : null;
check(statText === String(Number(pendExpected.n)), `Pending Withdrawals stat == DB pending count (${pendExpected.n}, not total rows)`, statText);

const tbody = () => w.document.getElementById('withdrawals-table-body');
let bodyText = tbody() ? tbody().textContent : '';
check(!bodyText.includes(WD1), 'approved WD1 is NOT in the default (pending) list', bodyText.slice(0, 160));
check(bodyText.includes(WD2), 'pending WD2 IS in the default (pending) list', bodyText.slice(0, 160));

check(typeof w.setWithdrawalFilter === 'function', 'status filter control exists');
w.setWithdrawalFilter('all');
await new Promise(res => setTimeout(res, 150));
bodyText = tbody() ? tbody().textContent : '';
check(bodyText.includes(WD1) && /approved/i.test(bodyText), 'All view shows WD1 with its APPROVED status', bodyText.slice(0, 200));
check(bodyText.includes(WD2), 'All view still shows pending WD2', null);

w.setWithdrawalFilter('approved');
await new Promise(res => setTimeout(res, 150));
bodyText = tbody() ? tbody().textContent : '';
check(bodyText.includes(WD1) && !bodyText.includes(WD2), 'Approved view lists WD1 only', bodyText.slice(0, 160));

w.setWithdrawalFilter('pending');
await new Promise(res => setTimeout(res, 150));

// User Manager: the user's withdrawal column must show the real ₹700
// (defect 2 — it always rendered ₹0 from non-existent mirror columns).
const utr = [...w.document.querySelectorAll('#users-table-body tr')]
  .find(tr => String(tr.textContent || '').includes(UID));
check(!!utr, 'user row present in User Manager', UID);
check(!!utr && /₹\s*700\b/.test(String(utr.textContent || '')), 'User Manager shows ₹700 withdrawn (not ₹0)', utr && String(utr.textContent).replace(/\s+/g, ' ').slice(0, 200));

// ---------------- rejection still works + refunds once ----------------
r = await j('POST', '/api/admin/withdrawal-status', { id: WD2, status: 'rejected' }, TOK);
check(r.status === 200 && r.d.refunded === true, 'rejecting WD2 refunds the deduction once', r.d);
const wd2Row = WD2 ? await one('SELECT status, balance_refunded FROM withdrawals WHERE id=?', [WD2]) : null;
check(!!wd2Row && String(wd2Row.status).toLowerCase() === 'rejected' && Number(wd2Row.balance_refunded) === 1, 'WD2 rejected + refunded flag in DB', wd2Row);

try { await w.fetchAllData(); } catch (e) {}
await new Promise(res => setTimeout(res, 500));
const pendExpected2 = await one("SELECT COUNT(*) AS n FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN ('pending','processing')");
const stat2 = w.document.getElementById('stat-withdrawals');
check(String(stat2 ? (stat2.innerText ?? stat2.textContent) : '') === String(Number(pendExpected2.n)), `pending stat drops after rejection (now ${pendExpected2.n})`, stat2 && stat2.textContent);
check(Number(pendExpected2.n) === Number(pendExpected.n) - 1, 'pending count decreased by exactly one', { before: Number(pendExpected.n), after: Number(pendExpected2.n) });

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
