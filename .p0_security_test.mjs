// P0 SECURITY TESTS — runs against the ISOLATED test server + test DB
// (earningpay_test, port 3999) via .e2e_env.ensureServer(). Never touches the
// live database. Prints no tokens or passwords.
import { ensureServer } from './.e2e_env.mjs';
import fs from 'fs';

const BASE = await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (d !== undefined ? '  -> ' + JSON.stringify(d).slice(0, 300) : '')); } };
const J = { 'Content-Type': 'application/json' };

async function register(tag) {
  const email = `p0${tag}${Date.now()}${Math.floor(Math.random() * 1000)}@test.local`;
  const r = await fetch(BASE + '/api/auth/register', {
    method: 'POST', headers: J,
    body: JSON.stringify({ email, password: 'pass1234', name: 'P0 ' + tag, phone: '9876543210' })
  }).then(r => r.json());
  if (!r.token) throw new Error('register failed: ' + JSON.stringify(r).slice(0, 200));
  return { uid: r.uid, token: r.token, email, H: { Authorization: 'Bearer ' + r.token, 'Content-Type': 'application/json' } };
}
const nodeGet = (path, H) => fetch(BASE + '/api/local/node?path=' + encodeURIComponent(path), { headers: H }).then(r => r.status === 200 ? r.json() : { __status: r.status });
const nodeWrite = (path, method, value, H) => fetch(BASE + '/api/local/node?path=' + encodeURIComponent(path), { method, headers: H, body: JSON.stringify({ value }) }).then(r => r.status === 200 ? r.json() : { __status: r.status });

console.log('== isolated server at ' + BASE);
const A = await register('a');
const B = await register('b');
console.log('users created: A=' + A.uid + ' B=' + B.uid);

// --- 1. Unauthenticated --------------------------------------------------
let r = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users'));
check(r.status === 401, 'unauth GET users -> 401', r.status);
r = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('payments'), { method: 'PATCH', headers: J, body: JSON.stringify({ value: { balance: 1 } }) });
check(r.status === 401, 'unauth PATCH -> 401', r.status);

// --- 2. Owner read scope -------------------------------------------------
const own = await nodeGet('users/' + A.uid, A.H);
check(own && own.value && own.value.uid === A.uid, 'owner reads own profile', own && own.value && own.value.uid);
const a0 = own.value;
const other = await nodeGet('users/' + B.uid, A.H);
check(other && (other.value === null || other.value === undefined), 'A cannot read B\'s profile', other);
const list = await nodeGet('users', A.H);
const listUids = list && list.value ? Object.keys(list.value) : [];
check(listUids.length === 1 && listUids[0] === A.uid, 'users list is own-only for non-admin', listUids);

// --- 3. Financial write attempts on OWN row (must be dropped) ------------
const w1 = await nodeWrite('users/' + A.uid, 'PATCH', { balance: 99999 }, A.H);
check(w1.ok === true, 'balance write responds ok (silent drop, no info leak)', w1);
let row = (await nodeGet('users/' + A.uid, A.H)).value;
check(Number(row.balance) === 0, 'own-row balance UNCHANGED after balance=99999 write', row.balance);
await nodeWrite('users/' + A.uid, 'PATCH', { totaldeposit: 500, total_deposit: 500, isDeposited: true, activation_status: 'active', total_earning: 777, today_earning: 999, role: 'admin', agent_status: 'approved', agent_id: 'AGHACK', permanent_commission_rate: 0.9 }, A.H);
row = (await nodeGet('users/' + A.uid, A.H)).value;
check(Number(row.totaldeposit) === 0 && Number(row.total_earning) === 0 && Number(row.today_earning) === 0,
  'own-row deposit/earnings UNCHANGED', { td: row.totaldeposit, te: row.total_earning, te2: row.today_earning });
check(String(row.activation_status ?? '') === String(a0.activation_status ?? ''), 'activation_status UNCHANGED after write attempt', { before: a0.activation_status, after: row.activation_status });
check(String(row.role || '').toLowerCase() !== 'admin', 'role escalation blocked', row.role);
check(String(row.agent_status || '') !== 'approved' && String(row.agent_id || '') !== 'AGHACK', 'agent approval/id escalation blocked', { s: row.agent_status, id: row.agent_id });
check(Number(row.permanent_commission_rate || 0) !== 0.9, 'commission rate tamper blocked', row.permanent_commission_rate);

// --- 4. Allowed own-row profile writes still work -------------------------
r = await nodeWrite('users/' + A.uid, 'PATCH', { upi_id: 'p0test@ok', phone: '9999999999' }, A.H);
row = (await nodeGet('users/' + A.uid, A.H)).value;
check(r.ok === true && row.upi_id === 'p0test@ok' && String(row.phone) === '9999999999', 'allowed profile fields (upi/phone) still save', { upi: row.upi_id, phone: row.phone });
r = await nodeWrite('users/' + A.uid, 'PATCH', { agent_status: 'pending' }, A.H);
row = (await nodeGet('users/' + A.uid, A.H)).value;
check(String(row.agent_status) === 'pending', 'agent application pending status still allowed (feature preserved)', row.agent_status);

// --- 5. Cross-user writes ------------------------------------------------
r = await nodeWrite('users/' + B.uid, 'PATCH', { balance: 12345, name: 'hax' }, A.H);
check(r.__status === 403, "A cannot write B's row -> 403", r);
const bRow = (await nodeGet('users/' + B.uid, A.H)).value;
check(bRow === null || bRow === undefined, 'B row unreadable after attempt', bRow);
r = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users'), { method: 'PATCH', headers: A.H, body: JSON.stringify({ value: { balance: 5 } }) });
check(r.status === 403, 'bare users PATCH by non-admin -> 403', r.status);

// --- 6. Financial/config collection reads --------------------------------
for (const p of ['companySettlements', 'company_settlements', 'agentSalaryRules', 'agentSalaryBackup']) {
  const g = await nodeGet(p, A.H);
  const val = g && g.value;
  const empty = val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0;
  check(g.__status === undefined && (val === null || val === undefined || empty), 'non-admin read of ' + p + ' returns no rows', g);
}
const payA = await nodeGet('payments', A.H);
check(payA && payA.value && Object.keys(payA.value).length === 0, 'A sees no foreign payment rows (has none of own)', payA);

// --- 7. Admin retains full access ----------------------------------------
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const pl = await fetch(BASE + '/api/admin/panel-login', { method: 'POST', headers: J, body: JSON.stringify({ userId: creds.email, password: creds.password }) }).then(r => r.json());
const adminTok = pl.token || (pl.data && pl.data.token);
check(!!adminTok, 'admin panel login on isolated env');
const AH = { Authorization: 'Bearer ' + adminTok, 'Content-Type': 'application/json' };
const adminList = await nodeGet('users', AH);
check(Object.keys(adminList.value || {}).length >= 2, 'admin users list still returns all rows', Object.keys(adminList.value || {}).length);
r = await nodeWrite('users/' + B.uid, 'PATCH', { upi_id: '@adminset' }, AH);
const bRow2 = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users/' + B.uid), { headers: AH }).then(r => r.json());
check(r.ok === true && bRow2.value && bRow2.value.upi_id === '@adminset', 'admin can still write another user row', { ok: r.ok, upi: bRow2.value && bRow2.value.upi_id });
const adminCS = await nodeGet('companySettlements', AH);
check(adminCS && adminCS.value !== undefined, 'admin can still read company_settlements', adminCS);
const adminB = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users/' + B.uid), { headers: AH }).then(r => r.json());
// admin write of financial field on B (legit admin op)
r = await nodeWrite('users/' + B.uid, 'PATCH', { balance: 150 }, AH);
const bBal = (await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users/' + B.uid), { headers: AH }).then(r => r.json())).value;
check(Number(bBal.balance) === 150, 'admin financial write still works (authorized op preserved)', bBal.balance);

// --- 8. Notifications: broadcast visible, targeted not ---------------------
r = await fetch(BASE + '/api/admin/notifications', { method: 'POST', headers: AH, body: JSON.stringify({ title: 'P0 Broadcast', message: 'p0 test broadcast', audience: 'all' }) }).then(r => r.json()).catch(e => ({ error: String(e) }));
r = await fetch(BASE + '/api/admin/notifications', { method: 'POST', headers: AH, body: JSON.stringify({ title: 'P0 Targeted', message: 'p0 targeted', audience: 'selected', uids: [B.uid] }) }).then(r => r.json()).catch(e => ({ error: String(e) }));
const nA = await nodeGet('notifications', A.H);
const nRows = Object.values(nA.value || {});
const titles = nRows.map(n => String(n.title || ''));
check(titles.includes('P0 Broadcast'), 'broadcast notification visible to signed-in user', titles);
check(!titles.includes('P0 Targeted'), "targeted notification NOT visible to another user", titles);
const nB = await nodeGet('notifications', B.H);
const titlesB = Object.values(nB.value || {}).map(n => String(n.title || ''));
check(titlesB.includes('P0 Targeted') && titlesB.includes('P0 Broadcast'), 'targeted user sees own + broadcast', titlesB);

// --- 9. Failed-login security monitoring (audit trail, no secrets) -------
const badLogin = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: J, body: JSON.stringify({ email: A.email, password: 'wrong-password-xyz' }) });
check(badLogin.status === 401, 'failed user login -> 401', badLogin.status);
const badPanel = await fetch(BASE + '/api/admin/panel-login', { method: 'POST', headers: J, body: JSON.stringify({ userId: creds.email, password: 'wrong-panel-pw' }) });
check(badPanel.status === 401, 'failed panel login -> 401', badPanel.status);
const audit = await fetch(BASE + '/api/admin/audit-log?limit=300', { headers: AH }).then(r => r.json()).catch(() => ({ data: [] }));
const arows = Array.isArray(audit.data) ? audit.data : [];
const lfRows = arows.filter(x => String(x.action) === 'login_failed');
const plfRows = arows.filter(x => String(x.action) === 'panel_login_failed');
check(lfRows.some(x => String(x.metadata_json || '').includes(A.email)), 'failed user login is audited with the attempted identifier', lfRows.length);
check(plfRows.length >= 1, 'failed Admin Panel login is audited', plfRows.length);
check([...lfRows, ...plfRows].every(x => !String(x.metadata_json || '').includes('wrong-password-xyz') && !String(x.metadata_json || '').includes('wrong-panel-pw')),
  'failed-login audit rows NEVER contain the attempted password', [...lfRows, ...plfRows].slice(0, 2).map(x => String(x.metadata_json).slice(0, 120)));
// And the failed attempt changed nothing: A's session still works, no token issued.
const badBody = await badLogin.clone().json().catch(() => ({}));
check(!badBody.token, 'failed login issues no token', Object.keys(badBody));

console.log(`\n=== P0 SECURITY: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
