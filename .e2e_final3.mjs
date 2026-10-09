// Final master E2E — the six areas added in the finalization pass:
//   1) Website/API regression smoke (unchanged behaviour)
//   2) Permanent admin user deletion (login fails forever, no resurrection)
//   3) UPI QR ownership across multiple users (profile + withdrawal QR)
//   4) Settlements (real company_settlements rows + fields, incl. status)
//   5) Admin audit log (written on mutations, no secrets, access-controlled)
//   6) Realtime SSE (connect + live mutation event)
//   7) Agent salary: apply/pending/approve/reject, capacity, eligibility,
//      payment, duplicate-payment prevention, salary history
// Everything runs against the live backend + MySQL. Test rows are removed.
import mysql from 'mysql2/promise';
import fs from 'fs';
// Admin credentials live ONLY in a gitignored local file (or env vars) —
// never hardcoded in committed source (see .gitignore).
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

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

const makeEmail = tag => `final3${tag}${ts}@test.local`;
let phoneSeq = 0;
const makePhone = () => '9' + String(ts).slice(-7) + String(++phoneSeq).padStart(3, '0');

// =========================================================================
// 1. Website / API regression smoke
// =========================================================================
console.log('--- 1. website regression smoke ---');
let r = await j('GET', '/api/health');
check(r.status === 200, 'health endpoint still 200', r.status);
r = await fetch(BASE + '/index.html');
check(r.ok, 'website index.html renders', r.status);
check(r.ok && (await r.text()).length > 500, 'website index.html has content');

const regEmail = makeEmail('a');
r = await j('POST', '/api/auth/register', { email: regEmail, password: 'pass1234', name: 'Final Three A', phone: makePhone() });
check(r.status === 200 && r.d.uid && r.d.token, 'register user A', r.d);
const A = r.d.uid, A_TOKEN = r.d.token;
r = await j('GET', '/api/auth/me', null, A_TOKEN);
check(r.status === 200 && (r.d.user || r.d.uid || r.d.success), 'auth/me works for signed-in user', r.status);
r = await j('GET', '/api/team/' + encodeURIComponent(A), null, A_TOKEN);
check(r.status === 200, 'team endpoint works (website Team page contract)', r.status);

// =========================================================================
// 2. Permanent admin user deletion
// =========================================================================
console.log('--- 2. permanent delete cascade ---');
const delEmail = makeEmail('del');
const delPhone = makePhone();
r = await j('POST', '/api/auth/register', { email: delEmail, password: 'pass1234', name: 'Final Delete', phone: delPhone });
check(r.status === 200 && r.d.uid, 'register user to delete', r.d);
const D = r.d.uid, D_TOKEN = r.d.token;
r = await j('POST', '/api/auth/login', { email: delEmail, password: 'pass1234' });
check(r.status === 200 && !!r.d.token, 'pre-delete login works', r.status);

// Give the user data rows that the cascade must remove.
await db.query('INSERT INTO notifications (user_id, title, message, timestamp) VALUES (?,?,?,?)',
  [D, 'Delete Me', 'notification belonging to the deleted user', Date.now()]);

async function panelToken() {
  const lg = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
  return lg.d.token;
}
const TOK = await panelToken();
check(!!TOK, 'panel admin login');

r = await j('DELETE', '/api/auth/account/' + encodeURIComponent(D), null, TOK);
check(r.status === 200 && (r.d.deleted || r.d.success), 'admin DELETE /api/auth/account/:uid -> 200', r.d);

check(!(await one('SELECT uid FROM users WHERE uid=?', [D])), 'users row removed');
check(!(await one('SELECT uid FROM auth_accounts WHERE uid=?', [D])), 'auth_accounts row removed');
check(!(await one('SELECT token_hash FROM auth_sessions WHERE uid=?', [D])), 'auth_sessions removed');
check(!(await one('SELECT id FROM notifications WHERE user_id=?', [D])), 'user notifications removed');
check(!(await one('SELECT uid FROM user_team_stats WHERE uid=?', [D])), 'team stats removed');
check(!(await one('SELECT uid FROM agent_applications WHERE uid=?', [D])), 'agent records removed');
check(!(await one('SELECT id FROM withdrawals WHERE uid=?', [D])), 'withdrawal rows removed');
check(!(await one('SELECT id FROM deposits WHERE uid=?', [D])), 'deposit rows removed');

r = await j('POST', '/api/auth/login', { email: delEmail, password: 'pass1234' });
check(r.status !== 200, 'deleted user CANNOT log in (1st attempt)', r.status);
r = await j('POST', '/api/auth/login', { email: delEmail, password: 'pass1234' });
check(r.status !== 200, 'deleted user CANNOT log in (2nd attempt — no auto-recreation)', r.status);
r = await j('POST', '/api/auth/otp/request', { phone: delPhone, countryCode: '+91' });
check(r.status === 404, 'OTP request for deleted number -> 404', r.status);
r = await j('GET', '/api/auth/me', null, D_TOKEN);
check(r.status !== 200, 'old session token is dead', r.status);
const delAudit = await one("SELECT id FROM admin_action_ledger_v2 WHERE action='user_deleted' AND target_uid=? ORDER BY id DESC LIMIT 1", [D]);
check(!!delAudit, 'user_deleted audit row written');

// =========================================================================
// 3. UPI QR ownership (multiple users) — profile + withdrawal QR
// =========================================================================
console.log('--- 3. QR ownership (2 users) ---');
const Q1 = 'data:image/png;base64,' + Buffer.from('FINAL3-QR-ONE-' + ts).toString('base64');
const Q2 = 'data:image/png;base64,' + Buffer.from('FINAL3-QRTWO-' + ts).toString('base64');

const bEmail = makeEmail('b');
r = await j('POST', '/api/auth/register', { email: bEmail, password: 'pass1234', name: 'Final Three B', phone: makePhone() });
check(r.status === 200 && r.d.uid, 'register user B', r.d);
const B = r.d.uid, B_TOKEN = r.d.token;

r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(A), { value: { upi_qr: Q1 } }, A_TOKEN);
check(r.status === 200 && r.d.ok, 'A sets own profile QR', r.d);
r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(B), { value: { upi_qr: Q2 } }, B_TOKEN);
check(r.status === 200 && r.d.ok, 'B sets own profile QR', r.d);

r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(A), null, TOK);
check(r.status === 200 && r.d.value && r.d.value.upi_qr === Q1, 'admin reads A\'s QR exactly', r.d.value && String(r.d.value.upi_qr).slice(0, 30));
r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(B), null, TOK);
check(r.status === 200 && r.d.value && r.d.value.upi_qr === Q2, 'admin reads B\'s QR exactly (correct user only)', r.d.value && String(r.d.value.upi_qr).slice(0, 30));

r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(B), null, A_TOKEN);
check(!(r.d && r.d.value && r.d.value.upi_qr), 'A cannot read B\'s QR (cross-user read returns nothing)', { status: r.status, v: r.d && r.d.value });
r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(B), { value: { upi_qr: 'hacked' } }, A_TOKEN);
check(r.status === 403 || r.status === 401, 'A cannot write B\'s profile', r.status);

// Withdrawal carries ONLY the requesting user's saved QR (server-side attach).
await j('POST', '/api/admin/adjust-funds', { uid: A, field: 'balance', currency: 'INR', action: 'add', amount: 3000 }, TOK);
await j('POST', '/api/admin/adjust-funds', { uid: A, field: 'deposit', currency: 'INR', action: 'add', amount: 200 }, TOK);
r = await j('POST', '/api/callable/requestWithdrawal', { data: { currency: 'INR', method: 'UPI', amount: 700, upiId: 'final3@upi' } }, A_TOKEN);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'A requests UPI withdrawal', r.d);
const WDA = r.d.data && r.d.data.withdrawalId;
if (WDA) {
  const wdRow = await one('SELECT upi_qr, uid FROM withdrawals WHERE id=?', [WDA]);
  check(String(wdRow.upi_qr || '') === Q1, 'withdrawal row carries A\'s own QR (server-side)', String(wdRow.upi_qr || '').slice(0, 30));
} else check(false, 'withdrawal id returned');
r = await j('GET', '/api/local/node?path=withdrawals', null, B_TOKEN);
const bView = JSON.stringify(r.d && r.d.value ? r.d.value : {});
check(!bView.includes(Q1) && !(WDA && bView.includes(String(WDA))), 'B cannot see A\'s withdrawal or its QR', bView.slice(0, 120));
r = await j('GET', '/api/admin/all-data', null, TOK);
const adminWds = JSON.stringify((r.d.data && r.d.data.withdrawals) || []);
check(!!WDA && adminWds.includes(String(WDA)), 'admin sees the withdrawal (incl. its QR) in all-data');

// =========================================================================
// 4. Settlements (real rows)
// =========================================================================
console.log('--- 4. settlements ---');
const sCount = await one('SELECT COUNT(*) c FROM company_settlements');
check(Number(sCount.c) > 0, 'real settlement rows exist', sCount.c);
r = await j('GET', '/api/admin/all-data', null, TOK);
const settlements = (r.d.data && r.d.data.company_settlements) || [];
check(settlements.length === Number(sCount.c), 'all-data company_settlements matches DB', { api: settlements.length, db: sCount.c });
const badSettle = settlements.filter(s => !s.payment_id || !s.buyer_uid || s.company_net_inr === undefined || !s.currency || !s.status);
check(badSettle.length === 0, 'every settlement has payment_id/buyer/currency/net/status', badSettle[0]);
check(settlements.every(s => typeof s.status === 'string' && s.status.length > 0), 'settlement status present (migrated column)', settlements[0] && settlements[0].status);

// =========================================================================
// 5. Admin audit log
// =========================================================================
console.log('--- 5. audit log ---');
const auditBefore = await one('SELECT COUNT(*) c FROM admin_action_ledger_v2');
r = await j('POST', '/api/admin/adjust-funds', { uid: A, field: 'balance', currency: 'INR', action: 'add', amount: 111 }, TOK);
check(r.status === 200 && r.d.success, 'adjust-funds mutation for audit', r.d);
const auditRow = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='adjust_balance_add' AND target_uid=? ORDER BY id DESC LIMIT 1", [A]);
check(!!auditRow, 'adjust-funds wrote an audit row');
if (auditRow) {
  check(String(auditRow.admin_uid) === 'UM0001', 'audit admin identity = UM0001', auditRow.admin_uid);
  check(Number(auditRow.amount) === 111, 'audit amount recorded', auditRow.amount);
  const meta = String(auditRow.metadata_json || '');
  check(meta.includes('previousInr') && meta.includes('newInr'), 'audit metadata has previous/new value', meta.slice(0, 160));
  check(!/pass1234|"otp"/i.test(meta), 'audit metadata contains no secrets', meta.slice(0, 160));
}
const auditAfter = await one('SELECT COUNT(*) c FROM admin_action_ledger_v2');
check(Number(auditAfter.c) > Number(auditBefore.c), 'ledger grew');
r = await j('GET', '/api/admin/audit-log?limit=500', null, TOK);
check(r.status === 200 && Array.isArray(r.d.data) && r.d.data.length > 0, 'audit-log endpoint returns rows', r.status);
if (Array.isArray(r.d.data) && r.d.data.length > 1) {
  check(Number(r.d.data[0].id) > Number(r.d.data[1].id), 'audit-log is newest-first');
}
r = await j('GET', '/api/admin/audit-log', null, A_TOKEN);
check(r.status === 401 || r.status === 403, 'non-admin blocked from audit-log', r.status);

// =========================================================================
// 6. Realtime SSE
// =========================================================================
console.log('--- 6. realtime SSE ---');
{
  const ctrl = new AbortController();
  try {
    const res = await fetch(BASE + '/api/realtime/stream?token=' + encodeURIComponent(TOK), { signal: ctrl.signal });
    check(res.status === 200, 'SSE stream responds 200', res.status);
    check(String(res.headers.get('content-type') || '').includes('text/event-stream'), 'SSE content-type', res.headers.get('content-type'));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let acc = '';
    const timedRead = async (ms) => {
      let timer;
      const t = new Promise(res2 => { timer = setTimeout(() => res2('T'), ms); });
      const read = reader.read()
        .then(rr => (rr.done ? null : dec.decode(rr.value, { stream: true })))
        .catch(() => null);
      const out = await Promise.race([read, t]);
      clearTimeout(timer);
      if (out === 'T') { try { ctrl.abort(); } catch {} await read.catch(() => {}); return null; }
      return out;
    };
    const c1 = await timedRead(5000);
    if (c1 === null) {
      check(false, 'SSE connected event received', 'timeout');
    } else {
      acc += c1;
      // Fire a mutation that broadcasts while we listen.
      await j('POST', '/api/admin/notifications', { message: 'SSE live probe ' + ts }, TOK);
      const c2 = await timedRead(6000);
      if (c2 !== null) acc += c2;
      check(/"connected"/.test(acc), 'SSE connected event received', acc.slice(0, 120));
      check(/notification\.created/.test(acc), 'SSE delivers the live mutation event', acc.slice(0, 300));
    }
  } catch (e) {
    check(false, 'SSE stream works', e.message);
  } finally {
    try { ctrl.abort(); } catch {}
  }
}

// =========================================================================
// 7. Agent salary: apply -> reject/approve -> eligibility -> pay -> duplicate
// =========================================================================
console.log('--- 7. agent salary ---');
// User B applies (pending), then gets rejected.
r = await j('POST', '/api/agent/apply', { name: 'Final Three B', phone: makePhone(), note: 'final3 apply' }, B_TOKEN);
check(r.status === 200 || (r.status === 400 && /already pending/i.test(r.d.error || '')), 'agent apply works', r.d);
r = await j('POST', '/api/admin/agent-salary/check', { uid: B }, TOK);
check(r.status === 200 && r.d.data, 'salary check works for pending user', r.d);
check(r.d.data.eligible === false, 'pending user is NOT salary-eligible', r.d.data);
r = await j('POST', '/api/agent/approve', { uid: B, action: 'reject' }, TOK);
check(r.status === 200, 'admin rejects agent B', r.d);
const rejAudit = await one("SELECT id FROM admin_action_ledger_v2 WHERE action='agent_rejected' AND target_uid=? ORDER BY id DESC LIMIT 1", [B]);
check(!!rejAudit, 'agent_rejected audit row written');

// User A: activation fixture (existing INR ₹100 package), approve with capacity 10.
await db.query('UPDATE users SET activation_currency=?, activation_package=?, agent_currency=?, agent_package=? WHERE uid=?',
  ['INR', 100, 'INR', 100, A]);
r = await j('POST', '/api/agent/approve', { uid: A, action: 'approve', dailyCapacity: 10 }, TOK);
check(r.status === 200, 'admin approves agent A with capacity 10', r.d);
const apvAudit = await one("SELECT id, metadata_json FROM admin_action_ledger_v2 WHERE action='agent_approved' AND target_uid=? ORDER BY id DESC LIMIT 1", [A]);
check(!!apvAudit && String(apvAudit.metadata_json || '').includes('10'), 'agent_approved audit records capacity 10', apvAudit && apvAudit.metadata_json);

r = await j('POST', '/api/admin/agent-salary/check', { uid: A }, TOK);
let st = r.d.data || {};
check(Number(st.approvedLevel) === 10, 'approved capacity applied (level 10)', st.approvedLevel);
check(Number(st.targetMembers) > 0 && Number(st.salary) > 0, 'salary chart row found for INR:100 level 10', st);
check(st.eligible === false, 'not eligible before daily targets are met', st);

r = await j('POST', '/api/admin/agent-salary/pay', { uid: A }, TOK);
check(r.status === 400 && /not eligible/i.test(r.d.error || ''), 'pay refused while not eligible', r.d);

// Fulfil ALL daily targets for today (server's own date key).
const todayKey = st.date;
await db.query('REPLACE INTO agent_daily_stats (uid, stat_date, members, team_deposit) VALUES (?,?,?,?)',
  [A, todayKey, Number(st.targetMembers), Number(st.targetDeposit)]);
r = await j('POST', '/api/admin/agent-salary/check', { uid: A }, TOK);
st = r.d.data || {};
check(st.eligible === true, 'eligible once every daily target is met', st);
check(Number(st.members) >= Number(st.targetMembers) && Number(st.teamDeposit) >= Number(st.targetDeposit), 'achievement >= target', st);

const salaryAmount = Number(st.salary);
const balBefore = await one('SELECT `balance` FROM users WHERE uid=?', [A]);
r = await j('POST', '/api/admin/agent-salary/pay', { uid: A }, TOK);
check(r.status === 200 && r.d.success, 'salary paid', r.d);
const balAfter = await one('SELECT `balance` FROM users WHERE uid=?', [A]);
check(Number(balAfter.balance) === Number((Number(balBefore.balance) + salaryAmount).toFixed(4)), 'balance credited by exactly the salary', { before: balBefore.balance, after: balAfter.balance, salary: salaryAmount });
const hist = await one('SELECT * FROM agent_salary_history WHERE uid=? AND salary_date=?', [A, todayKey]);
check(!!hist && String(hist.status) === 'paid', 'salary history row written', hist && hist.status);
const payAudit = await one("SELECT id FROM admin_action_ledger_v2 WHERE action='agent_salary_paid' AND target_uid=? ORDER BY id DESC LIMIT 1", [A]);
check(!!payAudit, 'agent_salary_paid audit row written');

r = await j('POST', '/api/admin/agent-salary/pay', { uid: A }, TOK);
check(r.status === 400 && /already paid/i.test(r.d.error || ''), 'DUPLICATE salary payment refused', r.d);
const histCount = await one('SELECT COUNT(*) c FROM agent_salary_history WHERE uid=? AND salary_date=?', [A, todayKey]);
check(Number(histCount.c) === 1, 'exactly one salary history row for today', histCount.c);

// The agent sees their own status + history + existing rules via the user API.
r = await j('POST', '/api/agent/status', {}, A_TOKEN);
check(r.status === 200 && r.d.success, 'user agent/status works', r.d);
check(Array.isArray(r.d.rules) && r.d.rules.length > 0, 'rules come from agent_salary_rules', r.d.rules && r.d.rules.length);
check(Array.isArray(r.d.history) && r.d.history.length >= 1, 'salary history returned to the agent', r.d.history && r.d.history.length);
check(r.d.data && r.d.data.alreadyPaid === true, 'agent sees alreadyPaid=true after payout', r.d.data && r.d.data.alreadyPaid);

// =========================================================================
// Cleanup: cascade-delete both test agents, remove test salary/stat rows
// =========================================================================
console.log('--- cleanup ---');
r = await j('DELETE', '/api/auth/account/' + encodeURIComponent(A), null, TOK);
check(r.status === 200, 'cleanup: delete agent A', r.status);
r = await j('DELETE', '/api/auth/account/' + encodeURIComponent(B), null, TOK);
check(r.status === 200, 'cleanup: delete agent B', r.status);
await db.query('DELETE FROM agent_salary_history WHERE uid IN (?,?)', [A, B]).catch(() => {});
await db.query('DELETE FROM agent_daily_stats WHERE uid IN (?,?)', [A, B]).catch(() => {});
await db.query('DELETE FROM notifications WHERE message LIKE ?', ['SSE live probe ' + ts]).catch(() => {});
const residue = {
  users: (await one('SELECT COUNT(*) c FROM users WHERE uid IN (?,?,?)', [A, B, D])).c,
  auth: (await one('SELECT COUNT(*) c FROM auth_accounts WHERE uid IN (?,?,?)', [A, B, D])).c,
  wd: (await one('SELECT COUNT(*) c FROM withdrawals WHERE uid IN (?,?)', [A, B])).c,
  salary: (await one('SELECT COUNT(*) c FROM agent_salary_history WHERE uid IN (?,?)', [A, B])).c
};
check(Number(residue.users) === 0 && Number(residue.auth) === 0 && Number(residue.wd) === 0 && Number(residue.salary) === 0, 'no test residue left in DB', residue);

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
