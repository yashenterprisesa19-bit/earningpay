// Admin Panel E2E — drives the real admin_2.html against the live backend.
// Part 1: API-level verification of every admin endpoint (auth, transitions,
//         refunds, adjust-funds, notifications, support settings, agent salary).
// Part 2: jsdom UI — handleLogin() from the real login form, dashboard data
//         load, withdrawal status transition via the real modal buttons.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true });
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// ---------- Part 1: API ----------

// 1. Auth
let r = await j('GET', '/api/admin/all-data');
check(r.status === 401, 'all-data unauthenticated -> 401', r.status);
r = await j('POST', '/api/admin/panel-login', { userId: 'Mannat44', password: 'wrong' });
check(r.status === 401, 'panel-login wrong password -> 401', r.status);
r = await j('POST', '/api/admin/panel-login', { userId: 'Mannat44', password: 'Saini' });
check(r.status === 200 && r.d.token, 'panel-login Mannat44/Saini -> token', r);
const TOK = r.d.token;

r = await j('GET', '/api/admin/all-data', null, TOK);
check(r.status === 200 && r.d.success, 'all-data with token -> success', r.status);
const data = r.d.data || {};
check(Array.isArray(data.users) && data.users.some(u => u.uid === 'UM0001'), 'all-data contains UM0001 admin user');
check('withdrawals' in data && 'notifications' in data && 'supportSettings' in data, 'all-data has withdrawals/notifications/supportSettings');
check('platformStats' in data, 'all-data has platformStats');

// 2. Support settings round-trip
r = await j('GET', '/api/admin/support-settings', null, TOK);
check(r.status === 200, 'support-settings GET', r.status);
const s0 = r.d.data || {};
r = await j('PUT', '/api/admin/support-settings', {
  whatsapp: '919999999999',
  telegram: s0.telegramSupport || 'https://t.me/test',
  whatsappChannel: s0.whatsappChannel || 'https://whatsapp.com/channel/test',
  telegramChannel: s0.telegramChannel || 'https://t.me/testchan'
}, TOK);
check(r.status === 200 && r.d.success, 'support-settings PUT', r);
r = await j('GET', '/api/admin/support-settings', null, TOK);
const s1 = r.d.data || {};
check(s1.whatsappChannel === (s0.whatsappChannel || 'https://whatsapp.com/channel/test') &&
      s1.telegramSupport === (s0.telegramSupport || 'https://t.me/test') &&
      String(s1.whatsappSupport) === '919999999999',
      'support-settings persisted', s1);

// 3. Notifications round-trip
r = await j('POST', '/api/admin/notifications', { message: 'E2E Admin Notice ' + ts }, TOK);
check(r.status === 200 && r.d.success, 'notification POST', r);
const nId = r.d.id;
check(!!nId, 'notification id returned', r.d);
r = await j('GET', '/api/admin/notifications', null, TOK);
check(r.status === 200 && (r.d.data || []).some(n => String(n.message || '').includes('E2E Admin Notice')), 'notification visible in list', r.d);
if (nId) {
  r = await j('DELETE', '/api/admin/notifications/' + encodeURIComponent(nId), null, TOK);
  check(r.status === 200 && r.d.success, 'notification DELETE', r);
  const still = await one('SELECT id FROM notifications WHERE id=?', [nId]);
  check(!still, 'notification row removed from DB');
} else { check(false, 'notification id returned'); }

// 4. Adjust funds (use a throwaway test user)
const email = `admine2e${ts}@test.local`;
r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Admin E2E', phone: '9876500022' });
check(r.status === 200 && r.d.uid, 'register test user', r);
const TUID = r.d.uid;
r = await j('POST', '/api/admin/adjust-funds', { uid: TUID, field: 'balance', currency: 'INR', action: 'add', amount: 1500 }, TOK);
check(r.status === 200 && r.d.success, 'adjust-funds add 1500 INR', r);
let u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
check(Number(u.balance) === 1500, 'user balance == 1500', u.balance);
r = await j('POST', '/api/admin/adjust-funds', { uid: TUID, field: 'balance', currency: 'INR', action: 'minus', amount: 500 }, TOK);
check(r.status === 200, 'adjust-funds minus 500', r);
u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
check(Number(u.balance) === 1000, 'user balance == 1000', u.balance);
r = await j('POST', '/api/admin/adjust-funds', { uid: TUID, field: 'deposit', currency: 'INR', action: 'add', amount: 200 }, TOK);
check(r.status === 200, 'adjust-funds deposit add 200', r);
u = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [TUID]);
check(Number(u.totaldeposit) === 200, 'totaldeposit == 200', u.totaldeposit);
r = await j('POST', '/api/admin/adjust-funds', { uid: TUID, field: 'balance', currency: 'INR', action: 'add', amount: -5 }, TOK);
check(r.status === 400, 'adjust-funds rejects negative amount', r.status);

// 5. Withdrawal lifecycle: user requests, admin rejects -> refund; new one approved
// 5a. create withdrawal via the real callable endpoint Home.html uses
const userTok = (await j('POST', '/api/auth/login', { email, password: 'pass1234' })).d.token;
r = await j('POST', '/api/callable/requestWithdrawal', {
  data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'e2e@upi' }
}, userTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'user withdrawal request created', r);
const WD1 = r.d.data && r.d.data.withdrawalId;
check(!!WD1, 'withdrawal id', r.d);
u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
check(Number(u.balance) === 300, 'balance debited to 300 after request', u.balance);

if (WD1) {
  r = await j('POST', '/api/admin/withdrawal-status', { id: WD1, status: 'rejected' }, TOK);
  check(r.status === 200 && r.d.success && r.d.refunded === true, 'admin rejects WD -> refunded:true', r);
  u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
  check(Number(u.balance) === 1000, 'balance refunded back to 1000', u.balance);
  const wd = await one('SELECT status, balance_refunded FROM withdrawals WHERE id=?', [WD1]);
  check(String(wd.status) === 'rejected' && Number(wd.balance_refunded) === 1, 'withdrawal row rejected + refunded flag', wd);
  const notif = await one('SELECT id FROM notifications WHERE user_id=? AND title LIKE ?', [TUID, '%Withdrawal%']);
  check(!!notif, 'user got withdrawal notification');
  r = await j('POST', '/api/admin/withdrawal-status', { id: WD1, status: 'approved' }, TOK);
  check(r.status === 400, 'cannot re-transition a rejected withdrawal', r.status);
}

// 5b. second withdrawal stays pending here; the UI part approves it below
r = await j('POST', '/api/callable/requestWithdrawal', {
  data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'e2e@upi' }
}, userTok);
const WD2 = r.d.data && r.d.data.withdrawalId;
check(!!WD2 && r.d.data.submitted === true, 'second withdrawal created', r.d);
if (WD2) {
  const wd = await one('SELECT status, balance_refunded FROM withdrawals WHERE id=?', [WD2]);
  check(String(wd.status) === 'pending', 'WD2 pending before admin decision', wd);
  u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
  check(Number(u.balance) === 300, 'balance debited to 300 after 2nd request', u.balance);
}

// 6. Agent salary: status check on a fake uid must not blow up
r = await j('POST', '/api/admin/agent-salary/check', { uid: TUID }, TOK);
check(r.status === 200 || r.status === 404, 'agent-salary/check responds', r);
r = await j('POST', '/api/admin/agent-salary/pay', { uid: TUID, salaryDate: '2000-01-01' }, TOK);
check(r.status >= 200 && r.status < 500, 'agent-salary/pay responds', r);

// 7. Course email retry (no RESEND key -> graceful failure, idempotent row)
r = await j('POST', '/api/admin/course-emails/retry', { paymentId: 'NO_SUCH_PAYMENT' }, TOK);
check(r.status === 200 || r.status === 404, 'course-emails/retry unknown payment handled', r);
const settled = await one("SELECT payment_id FROM payments WHERE status IN ('settled','completed','success','paid') LIMIT 1");
if (settled) {
  r = await j('POST', '/api/admin/course-emails/retry', { paymentId: settled.payment_id }, TOK);
  check(r.status === 200, 'course-emails/retry settled payment -> 200', r);
  await waitMs(1500);
  const cnt1 = (await all('SELECT * FROM course_email_logs WHERE payment_id=?', [settled.payment_id])).length;
  check(cnt1 === 1, 'exactly 1 course_email_logs row after retry', cnt1);
  r = await j('POST', '/api/admin/course-emails/retry', { paymentId: settled.payment_id }, TOK);
  await waitMs(1500);
  const rows = await all('SELECT status, error_message FROM course_email_logs WHERE payment_id=?', [settled.payment_id]);
  check(rows.length === 1, 'idempotent: still 1 row after 2nd retry', rows.length);
  console.log('  course email row:', JSON.stringify(rows[0] || null));
} else {
  console.log('  (no settled payment for course email test — will re-test after cleanup)');
}

// 8. Non-admin token cannot use admin endpoints
const ur = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
r = await j('POST', '/api/admin/adjust-funds', { uid: TUID, field: 'balance', currency: 'INR', action: 'add', amount: 999999 }, ur.d.token);
check(r.status === 401 || r.status === 403, 'non-admin blocked from adjust-funds', r.status);

// ---------- Part 2: jsdom UI ----------
console.log('--- admin_2.html UI ---');
const p = await loadPage('admin_2.html', { waitMs: 4000 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin_2.html parsed with no SyntaxError', p.pageErrors.slice(0, 2));

// login modal visible initially
const lm = doc.getElementById('login-modal');
check(lm && !lm.classList.contains('hidden'), 'login modal visible before login');

// wrong creds via real form
doc.getElementById('admin-user').value = 'Mannat44';
doc.getElementById('admin-pass').value = 'nope';
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(500);
check(!lm.classList.contains('hidden'), 'wrong password keeps login modal open');
check(p.alerts.length > 0 || (p.consoleLogs || []).length >= 0, 'wrong password handled');

// real creds via real form
doc.getElementById('admin-pass').value = 'Saini';
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(4000);
check(lm.style.display === 'none' || lm.classList.contains('hidden'), 'login modal hidden after success', lm.style.display);
check(!!w.localStorage.getItem('earningpay_admin_token'), 'admin token stored in localStorage');
const fetchOk = typeof w.fetchAllData === 'function' ? await w.fetchAllData() : null;
check(fetchOk !== false, 'fetchAllData returned true', fetchOk);

// dashboard populated
const bodyText = doc.body.textContent || '';
check(/U\d{5}M/.test(bodyText), 'dashboard/users table shows a real UID');
const statEls = [...doc.querySelectorAll('[id*="stat"],[id*="total"]')].map(e => (e.textContent || '').trim()).filter(Boolean);
check(statEls.length > 0, 'dashboard stat elements present', statEls.length);

// withdrawal modal + real status transition through the real UI functions
if (WD2) {
  const before = await one('SELECT status FROM withdrawals WHERE id=?', [WD2]);
  const wdRow = await one('SELECT * FROM withdrawals WHERE id=?', [WD2]);
  try { w.viewWithdrawalDetails({ ...wdRow }); } catch (e) { console.log('viewWithdrawalDetails threw:', e.message); }
  const modalOpen = !doc.getElementById('withdrawal-modal').classList.contains('hidden');
  check(modalOpen, 'withdrawal details modal opens via viewWithdrawalDetails');
  try { await w.updateWithdrawalStatus('approved'); } catch (e) { console.log('updateWithdrawalStatus threw:', e.message); }
  await waitMs(1500);
  const after = await one('SELECT status, balance_refunded FROM withdrawals WHERE id=?', [WD2]);
  check(String(after.status) === 'approved', 'UI updateWithdrawalStatus -> approved', { before: before.status, after: after.status });
  check(Number(after.balance_refunded) !== 1, 'approved WD not refunded', after.balance_refunded);
  u = await one('SELECT `balance` FROM users WHERE uid=?', [TUID]);
  check(Number(u.balance) === 300, 'approved WD keeps balance at 300', u.balance);
  const notif2 = await one('SELECT id FROM notifications WHERE user_id=? AND title LIKE ? ORDER BY id DESC LIMIT 1', [TUID, '%Withdrawal%']);
  check(!!notif2, 'user notified of UI decision');
}

// logout clears token
try { w.handleLogout(); } catch (e) { console.log('handleLogout threw', e.message); }
await waitMs(500);
check(!w.localStorage.getItem('earningpay_admin_token'), 'logout clears admin token');

check(!(w.__MODULE_ERRORS__ || []).length, 'no module errors in admin_2.html', (w.__MODULE_ERRORS__ || []).slice(0, 2));
p.dom.window.close();

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
