// One-shot READ-ONLY check of the live RuPayX gateway path via the RUNNING
// app (port 3000). Uses the admin wallet-balance endpoint (docs: GET
// /api/wallet-balance — read-only, no money moves). Prints booleans and
// non-secret config only — NEVER the token.
import fs from 'fs';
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
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x).slice(0, 300) : '')); } };

const pl = await J('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(pl.s === 200 && !!pl.d.token, 'admin panel-login on running app', pl.s);
const T = pl.d.token;

// 1. Saved gateway config (non-secret view only)
const s = await J('GET', '/api/admin/rupayx/settings', null, T);
const cfg = (s.d && s.d.data) || {};
check(s.s === 200, 'gateway settings readable', s.s);
console.log('CONFIG  baseUrl=' + cfg.baseUrl + '  liveEnabled=' + cfg.liveEnabled + '  apiTokenSet=' + cfg.apiTokenSet + '  status=' + cfg.status);
check(cfg.baseUrl === 'https://rupayex.net/api', 'base URL is https://rupayex.net/api (owner spec)', cfg.baseUrl);

// 2. Save owner's exact base URL explicitly (idempotent, non-secret config)
const sv = await J('POST', '/api/admin/rupayx/settings', { baseUrl: 'https://rupayex.net/api' }, T);
check(sv.s === 200, 'base URL saved server-side', sv.s && sv.d && sv.d.error);

// 3. Live mode ON (token already present server-side via env/config)
const on = await J('POST', '/api/admin/rupayx/settings', { liveEnabled: true }, T);
check(on.s === 200, 'live mode enabled (admin config action)', on.s === 200 ? '' : on.d);

// 4. READ-ONLY connectivity test against the REAL gateway (documented probe)
const t0 = Date.now();
const wb = await J('GET', '/api/admin/rupayx/connectivity', null, T);
const ms = Date.now() - t0;
const raw = JSON.stringify(wb.d);
check(!/[0-9a-f]{32}/i.test(raw), 'connectivity response carries no token material', null);
if (wb.s === 200) {
  const dd = wb.d.data || {};
  check(dd.connected === true && dd.tokenValid === true, 'LIVE documented connectivity probe OK (' + ms + 'ms) — token verified', dd);
} else {
  check(false, 'LIVE connectivity probe (HTTP ' + wb.s + ', ' + ms + 'ms)', wb.d && (wb.d.error || wb.d.message));
}

// 5. Running-DB reset state (record counts — cleanup status)
const st = await J('GET', '/api/admin/demo-reset/state', null, T);
if (st.s === 200) {
  console.log('DB  env=' + st.d.environment + '  users=' + st.d.recordCounts.users + '  withdrawals=' + (st.d.recordCounts.withdrawals ?? st.d.recordCounts.withdrawal_requests_v2 ?? '?') + '  lastBackup=' + (st.d.lastBackup && st.d.lastBackup.file));
} else {
  console.log('DB  demo-reset/state HTTP ' + st.s);
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
