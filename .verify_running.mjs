// One-shot verification against the RUNNING preview (port3000).
// Prints boolean flags only — never tokens/passwords.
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
const out = [];
const flag = (label, ok, extra) => out.push([ok ? 'PASS' : 'FAIL', label, extra === undefined ? '' : String(extra).slice(0, 220)]);

// 1. Admin panel session (running app = earningpay_local)
const pl = await J('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
flag('panel-login on running app', pl.s === 200 && !!pl.d.token);
const T = pl.d.token;

// 2. RuPayX settings BEFORE — env-secret fallback must register the token
const s1 = await J('GET', '/api/admin/rupayx/settings', null, T);
flag('rupayx apiTokenSet (env secret fallback)', s1.s === 200 && s1.d.data && s1.d.data.apiTokenSet === true);

// 3. Switch directions are tested explicitly (state persists between runs,
// so never assume an initial mode): OFF first, then ON.
const sOff = await J('POST', '/api/admin/rupayx/settings', { liveEnabled: false }, T);
const sOffCheck = await J('GET', '/api/admin/rupayx/settings', null, T);
flag('live mode switch OFF accepted + reflected',
  sOff.s === 200 && sOffCheck.d.data && sOffCheck.d.data.liveEnabled === false && sOffCheck.d.data.status === 'blocked',
  JSON.stringify(sOffCheck.d.data || {}).slice(0, 160));

// 4. Switch live ON (admin config action — no payment is initiated here)
const s2 = await J('POST', '/api/admin/rupayx/settings', { liveEnabled: true }, T);
flag('live mode switch accepted', s2.s === 200, s2.s === 200 ? '' : JSON.stringify(s2.d).slice(0, 120));

// 4. After: configured, and NEVER any secret material in any API response
const s3 = await J('GET', '/api/admin/rupayx/settings', null, T);
const raw = JSON.stringify(s3.d);
flag('gateway status = configured', s3.d.data && s3.d.data.status === 'configured');
flag('no apiToken field in response', !/"apiToken"\s*:/.test(raw));
flag('no 32-hex secret anywhere in response', !/[0-9a-f]{32}/i.test(raw));

// 5. Auth retention dry-run (counts only)
const ar = await J('POST', '/api/admin/auth-retention', {}, T);
flag('auth retention dry-run returns counts, deletes nothing',
  ar.s === 200 && ar.d.dryRun === true && typeof ar.d.data.sessionsTotal === 'number',
  ar.s === 200 ? 'sessionsTotal=' + ar.d.data.sessionsTotal + ' cleanable=' + ar.d.data.sessionsExpiredCleanable : JSON.stringify(ar.d).slice(0, 120));

// 6. Demo Reset state on the RUNNING database
const st = await J('GET', '/api/admin/demo-reset/state', null, T);
flag('reset state: running env + record counts + backup info',
  st.s === 200 && st.d.environment === 'earningpay_local' && st.d.recordCounts && st.d.recordCounts.users >= 1 && !!st.d.lastBackup,
  st.s === 200 ? 'users=' + st.d.recordCounts.users + ' backup=' + (st.d.lastBackup && st.d.lastBackup.file) : JSON.stringify(st.d).slice(0, 120));

// 7. Withdrawal repro as UM0001 on the running app (refusal paths only — no writes)
const ul = await J('POST', '/api/auth/login', { email: 'UM0001', password: creds.password });
flag('UM0001 user login (for withdrawal repro)', ul.s === 200 && !!ul.d.token);
if (ul.d.token) {
  const UT = ul.d.token;
  const wd = async (amount) => J('POST', '/api/callable/requestWithdrawal',
    { data: { amount, currency: 'INR', method: 'UPI', upiId: 'repro@upi' }, uid: 'UM0001' }, UT);
  const w1 = await wd(699);
  const w2 = await wd(700);
  const w3 = await wd(50001);
  const m = x => JSON.stringify(x.d);
  flag('699 refused by 700 minimum (running app)', /Minimum withdrawal|Minimum UPI/i.test(m(w1)), m(w1));
  // Expected amount is derived from LIVE data using the server's own
  // principal-lock rule (available = max(0, balance - totaldeposit) while
  // active directs < 30; the admin wallet is zeroed by cleanup, and the
  // verified ₹100 gateway settlement sits in totaldeposit as locked
  // principal). Assert the refusal family AND that the message carries the
  // true live available amount (never a hardcoded stale figure).
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'earningpay_local', decimalNumbers: true
  });
  const [[av]] = await db.query('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', ['UM0001']);
  await db.end();
  const avail = Math.max(0, Number(av.balance || 0) - Number(av.totaldeposit || 0));
  flag('700 refused by the available-balance rule, message carries the LIVE available amount (running app)',
    /Insufficient Available Balance/i.test(m(w2)) && m(w2).includes('\u20b9' + avail.toFixed(2)),
    m(w2) + '  [live available=\u20b9' + avail.toFixed(2) + ']');
  flag('50001 refused by 50000 maximum (running app)', /Maximum withdrawal/i.test(m(w3)), m(w3));
} else {
  flag('withdrawal repro skipped (UM0001 user password differs from panel login)', false, 'code-identity repro used instead');
}
console.log(out.map(r => r.join('  ')).join('\n'));
const fails = out.filter(r => r[0] === 'FAIL').length;
console.log('\nRESULT: ' + (out.length - fails) + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
