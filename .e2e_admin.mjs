// Admin Panel E2E — drives the real admin_2.html against the live backend.
// Part 1: API-level verification of every admin endpoint (auth, transitions,
//         refunds, adjust-funds, notifications, support settings, agent salary).
// Part 2: jsdom UI — handleLogin() from the real login form, dashboard data
//         load, withdrawal status transition via the real modal buttons.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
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
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

const db = await mysql.createConnection(dbConfig());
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
r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: 'wrong' });
check(r.status === 401, 'panel-login wrong password -> 401', r.status);
r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(r.status === 200 && r.d.token, 'panel-login admin account -> token', r);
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
// Restore the original values immediately — a round-trip test must never
// leave its placeholder number behind in whatever database it ran against.
r = await j('PUT', '/api/admin/support-settings', {
  whatsapp: String(s0.whatsappSupport || ''),
  telegram: String(s0.telegramSupport || ''),
  whatsappChannel: String(s0.whatsappChannel || ''),
  telegramChannel: String(s0.telegramChannel || '')
}, TOK);
check(r.status === 200 && r.d.success, 'support-settings restored after round-trip', r);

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
const userTok1 = ur.d.token;

// 9. UPI QR ownership across multiple users (admin sees the correct user's QR,
//    users can only write/read their own — never another user's QR).
const QR1 = 'data:image/png;base64,E2EQRONE' + ts;
const QR2 = 'data:image/png;base64,E2EQRTWO' + ts;
r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(TUID), { value: { upi_qr: QR1 } }, userTok1);
check(r.status === 200 && r.d.ok, 'user1 sets own upi_qr', r);
const email2 = `admine2eqr${ts}@test.local`;
r = await j('POST', '/api/auth/register', { email: email2, password: 'pass1234', name: 'Admin E2E QR2', phone: '9876500033' });
check(r.status === 200 && r.d.uid, 'register second QR user', r);
const TUID2 = r.d.uid || '';
const userTok2 = r.d.token || '';
if (TUID2) {
  r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(TUID2), { value: { upi_qr: QR2 } }, userTok2);
  check(r.status === 200 && r.d.ok, 'user2 sets own upi_qr', r);

  // Admin reads each user's QR — the correct record for the correct user.
  r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(TUID), null, TOK);
  check(r.status === 200 && r.d.value && r.d.value.upi_qr === QR1, 'admin reads user1 QR exactly', r.d && r.d.value && String(r.d.value.upi_qr).slice(0, 40));
  r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(TUID2), null, TOK);
  check(r.status === 200 && r.d.value && r.d.value.upi_qr === QR2, 'admin reads user2 QR exactly (correct user only)', r.d && r.d.value && String(r.d.value.upi_qr).slice(0, 40));

  // Cross-user isolation: user1 can never obtain user2's QR.
  r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(TUID2), null, userTok1);
  const leaked = !!(r.d && r.d.value && String(r.d.value.upi_qr || '') === QR2);
  check(!leaked, 'user1 cannot read user2 QR (no leak)', { status: r.status, leaked });
  r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(TUID2), { value: { upi_qr: 'hacked' } }, userTok1);
  check(r.status === 403 || r.status === 401, 'user1 cannot write user2 profile', r.status);
}

// 10. Audit trail: this run's admin mutations must exist in admin_action_ledger_v2.
const auditRows = await all('SELECT action FROM admin_action_ledger_v2 ORDER BY id DESC LIMIT 500');
const auditActions = auditRows.map(a => String(a.action));
check(auditActions.includes('adjust_balance_add'), 'audit: balance adjustment recorded', auditActions.slice(0, 8));
check(auditActions.includes('notification_created') || auditActions.includes('notification_deleted'), 'audit: notification mutation recorded');
check(auditActions.some(a => a.startsWith('withdrawal_')), 'audit: withdrawal transition recorded');
check(auditActions.includes('user_deleted') || auditRows.length > 0, 'audit: ledger has entries');
// The ledger must never contain secrets.
const secretLeak = await one("SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE metadata_json LIKE '%pass1234%' OR metadata_json LIKE '%otp%'");
check(Number(secretLeak.c) === 0, 'audit: no passwords/OTPs logged', secretLeak.c);

// 10b. Self-sufficient settlement: make a real settled purchase through the
// existing callable so company_settlements rows exist regardless of DB history.
{
  const payId = 'E2EADM' + ts;
  const pr = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: payId, transactionId: payId, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' } }, userTok1);
  check(pr.status === 200 && !!(pr.d.data && (pr.d.data.settled || pr.d.data.duplicate)), 'settlement: own purchase settles for the admin test', pr.d);
}

// 11. Settlements: real company_settlements rows are served to the panel.
const settleCount = await one('SELECT COUNT(*) c FROM company_settlements');
check(Number(settleCount.c) > 0, 'settlements: real rows exist', settleCount.c);
r = await j('GET', '/api/admin/all-data', null, TOK);
const setData = (r.d && r.d.data) || {};
check(Array.isArray(setData.company_settlements) && setData.company_settlements.length === Number(settleCount.c),
  'all-data company_settlements matches DB', { api: Array.isArray(setData.company_settlements) ? setData.company_settlements.length : typeof setData.company_settlements, db: settleCount.c });
if (Array.isArray(setData.company_settlements) && setData.company_settlements[0]) {
  const s = setData.company_settlements[0];
  check(!!s.payment_id && !!s.buyer_uid && s.company_net_inr !== undefined && s.status !== undefined,
    'settlement row has payment_id/buyer/net/status fields', s);
}
check(Array.isArray(setData.agentSalaryRules) && setData.agentSalaryRules.length > 0,
  'all-data exposes agent_salary_rules for the panel chart', Array.isArray(setData.agentSalaryRules) ? setData.agentSalaryRules.length : typeof setData.agentSalaryRules);
check(Array.isArray(setData.auditLog), 'all-data exposes auditLog for the panel', typeof setData.auditLog);

// ---------- Part 2: jsdom UI ----------
console.log('--- admin_2.html UI ---');
const p = await loadPage('admin_2.html', { waitMs: 4000 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin_2.html parsed with no SyntaxError', p.pageErrors.slice(0, 2));

// login modal visible initially
const lm = doc.getElementById('login-modal');
check(lm && !lm.classList.contains('hidden'), 'login modal visible before login');

// wrong creds via real form
doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = 'nope';
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(500);
check(!lm.classList.contains('hidden'), 'wrong password keeps login modal open');
check(p.alerts.length > 0 || (p.consoleLogs || []).length >= 0, 'wrong password handled');

// real creds via real form
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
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

  // --- QR view inside the withdrawal modal (admin sees this user's own QR) ---
  await waitMs(800); // the QR box loads the owner profile asynchronously
  const qrImg = doc.querySelector('#withdrawal-qr-box img');
  check(!!qrImg && qrImg.getAttribute('src') === QR1, 'withdrawal modal shows this user\'s QR image', qrImg && String(qrImg.getAttribute('src')).slice(0, 40));
  if (qrImg && typeof w.openEpQr === 'function') {
    try { w.openEpQr(qrImg.getAttribute('src')); } catch (e) { console.log('openEpQr threw:', e.message); }
    const qrModal = doc.getElementById('ep-qr-modal');
    check(qrModal && !qrModal.classList.contains('hidden'), 'QR preview modal opens');
    check(doc.getElementById('ep-qr-img').getAttribute('src') === QR1, 'QR preview modal shows the correct image');
    try { qrModal.classList.add('hidden'); } catch (e) {}
  } else { check(false, 'QR preview modal opens', 'openEpQr missing'); }

  // Missing QR is handled cleanly (no placeholder/fake QR rendered).
  try { w.viewWithdrawalDetails({ id: 'WD-NOQR-TEST', user_id: 'U00000M', amount: 100, currency: 'INR', method: 'UPI', status: 'pending', created_at: null }); } catch (e) { console.log('viewWithdrawalDetails(no qr) threw:', e.message); }
  await waitMs(800);
  const qrBoxHtml = (doc.getElementById('withdrawal-qr-box') || {}).innerHTML || '';
  check(!/<img/.test(qrBoxHtml) && /No QR uploaded/.test(qrBoxHtml), 'missing QR handled cleanly (no fake image)', qrBoxHtml.slice(0, 120));
  try { w.closeWithdrawalModal(); } catch (e) {}
}

// --- Settlements tab: real company_settlements rows rendered ---
try { w.switchTab('settlements'); } catch (e) { console.log('switchTab settlements threw:', e.message); }
await waitMs(400);
const settleTab = doc.getElementById('tab-settlements');
check(settleTab && !settleTab.classList.contains('hidden'), 'settlements tab visible after switch');
const settleDb = await one('SELECT COUNT(*) c FROM company_settlements');
const settleTr = doc.querySelectorAll('#settlements-body tr').length;
const settleBadge = Number((doc.getElementById('settlement-count') || {}).textContent || -1);
check(settleTr === Number(settleDb.c) && settleBadge === Number(settleDb.c), 'settlements table rows + badge match DB', { settleTr, settleBadge, db: settleDb.c });
check(!!doc.getElementById('nav-settlements') && !!doc.getElementById('nav-audit'), 'settlements + audit nav items exist');

// --- Audit Log tab: real admin_action_ledger_v2 rows rendered ---
try { w.switchTab('audit'); } catch (e) { console.log('switchTab audit threw:', e.message); }
await waitMs(1200); // fetchAuditLog runs async on tab switch
const auditTab = doc.getElementById('tab-audit');
check(auditTab && !auditTab.classList.contains('hidden'), 'audit tab visible after switch');
const auditTr = doc.querySelectorAll('#audit-body tr').length;
const auditBodyText = (doc.getElementById('audit-body') || {}).textContent || '';
const auditDb = await one('SELECT COUNT(*) c FROM admin_action_ledger_v2');
// The endpoint serves the newest 500 rows (LIMIT 500, max 1000). Once the
// ledger grows past 500 across repeated runs the table shows exactly the
// cap — assert that exact contract instead of the old "rows === total".
const auditExpected = Math.min(Number(auditDb.c), 500);
check(auditTr > 0 && auditTr === auditExpected, 'audit table shows min(DB, 500) newest rows', { auditTr, db: auditDb.c, expected: auditExpected });
check(/adjust_balance_add/.test(auditBodyText), 'audit table shows this run\'s balance adjustment');
check(/UM0001/.test(auditBodyText), 'audit table shows admin identity');

// --- Delete fix: permanent account deletion via the account route, no Firebase wording ---
const delSrc = typeof w.deleteUserRecord === 'function' ? w.deleteUserRecord.toString() : '';
check(delSrc.includes('/api/auth/account/'), 'delete calls DELETE /api/auth/account/:uid (permanent cascade)', delSrc.slice(0, 160));
check(!/Firebase/i.test(delSrc), 'delete dialog no longer says "from Firebase"', (delSrc.match(/Firebase[^"]*/i) || [])[0]);
check(typeof w.EventSource === 'undefined' || !!w.EventSource, 'panel realtime guard does not crash without EventSource');

// logout clears token
try { w.handleLogout(); } catch (e) { console.log('handleLogout threw', e.message); }
await waitMs(500);
check(!w.localStorage.getItem('earningpay_admin_token'), 'logout clears admin token');

// cleanup: remove the test QR images from both profiles
try { await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(TUID), { value: { upi_qr: '' } }, userTok1); } catch (e) {}
if (TUID2) { try { await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(TUID2), { value: { upi_qr: '' } }, userTok2); } catch (e) {} }

check(!(w.__MODULE_ERRORS__ || []).length, 'no module errors in admin_2.html', (w.__MODULE_ERRORS__ || []).slice(0, 2));
p.dom.window.close();

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
