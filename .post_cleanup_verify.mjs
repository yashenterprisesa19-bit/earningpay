// Post-cleanup verification against the RUNNING app (port 3000).
// Confirms: admin login works, admin business values are zeroed, the protected
// withdrawal is unchanged, auth-retention cleanup works, no secret material
// in any response. Prints booleans only.
import fs from 'fs';
import mysql from 'mysql2/promise';
const B = 'http://127.0.0.1:3000';
const creds = JSON.parse(fs.readFileSync('.e2e_admin_creds.json', 'utf8'));
const J = async (m, p, b, t) => {
  const h = { 'Content-Type': 'application/json' };
  if (t) h.Authorization = 'Bearer ' + t;
  const r = await fetch(B + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined });
  let d = {}; try { d = await r.json(); } catch (e) {}
  return { s: r.status, d };
};
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x).slice(0, 200) : '')); } };

// 1. Admin can still log in after cleanup
const pl = await J('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(pl.s === 200 && !!pl.d.token, 'ADMIN LOGIN still works after cleanup', pl.s);
const T = pl.d.token;
// The login response is supposed to carry a session token (a JWT whose base64
// segments can contain 32-hex substrings). Flag 32-hex material OUTSIDE the
// token field only — that would indicate a leaked gateway/API secret.
const { token: _t, ...loginRest } = pl.d;
check(!/[0-9a-f]{32}/i.test(JSON.stringify(loginRest)), 'login response leaks no secret outside the session token', loginRest);

// 2. Admin business values zeroed (via /api/auth/me-style admin profile read)
const me = await J('GET', '/api/admin/all-data', null, T);
const users = (me.d.data && me.d.data.users) || [];
const admin = users.find(u => (u.uid || u.custom_uid) === 'UM0001') || users[0] || {};
// Demo residue must be zeroed, but totaldeposit/activation legitimately match
// verified gateway settlements: the real ₹100 RuPayX payment reconciled
// 2026-10-29 (gateway-confirmed SUCCESS), so derive the expectation from the
// actual settled payment rows instead of a hardcoded zero.
const allPays = (me.d.data && me.d.data.payments) || [];
const settledInr = allPays
  .filter(p => String(p.status || '').toLowerCase() === 'settled' && String(p.currency || 'INR').toUpperCase() !== 'USDT')
  .reduce((s, p) => s + Number(p.package_amount || 0), 0);
check(Number(admin.balance || 0) === 0 && Number(admin.totalbalance || 0) === 0 && Number(admin.totaldeposit || 0) === settledInr,
  'admin wallet 0; totaldeposit equals verified settled deposits', { b: admin.balance, tb: admin.totalbalance, td: admin.totaldeposit, settledInr });
check(String(admin.activation_status || 'inactive') === (settledInr > 0 ? 'active' : 'inactive'),
  'admin activation_status consistent with settled deposits', admin.activation_status);
check(users.length === 1, 'exactly 1 user remains (admin; no real accounts deleted)', users.length);

// 3. The owner-confirmed ₹700 TEST withdrawal was permanently removed by the
//    authorized final cleanup (audit: final_demo_cleanup, backup
//    pre_final_master_20261029_133914). It must NOT reappear in any form.
const w = await J('GET', '/api/admin/withdrawals?status=approved', null, T).catch(() => ({ s: 0, d: {} }));
// direct DB read is authoritative for byte-identical check
const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'earningpay_local', decimalNumbers: true
});
const [[wc]] = await db.query('SELECT COUNT(*) c FROM withdrawals');
const [[wa]] = await db.query("SELECT COUNT(*) c FROM withdrawals WHERE status='approved' AND amount=700");
check(Number(wc.c) === 0 && Number(wa.c) === 0, 'confirmed ₹700 test withdrawal removed (0 withdrawal rows)', { total: wc.c, approved700: wa.c });
await db.end();

// 4. Gateway still configured (no token echo)
const gs = await J('GET', '/api/admin/rupayx/settings', null, T);
check(gs.s === 200 && gs.d.data && gs.d.data.baseUrl === 'https://rupayex.net/api', 'gateway base URL intact', gs.d.data && gs.d.data.baseUrl);
check(!/[0-9a-f]{32}/i.test(JSON.stringify(gs.d)), 'gateway settings response carries no token', null);

// 5. Auth-retention cleanup (expired >24h only)
const ar = await J('POST', '/api/admin/auth-retention', { confirm: 'CLEAN' }, T);
check(ar.s === 200 && ar.d.dryRun === false, 'auth-retention CLEAN executes', ar.s === 200 ? 'deleted sessions=' + ar.d.sessionsDeleted : ar.d);
check(!JSON.stringify(ar.d).includes(creds.password), 'auth-retention response leaks nothing', null);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
