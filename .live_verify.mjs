// Temporary read-only live verification: the two reports that showed
// "API HTTP 404" + user-search + rupayx settings on the live preview.
// Only GETs; no data is modified; no secrets are printed.
import fs from 'fs';

const LIVE = 'http://127.0.0.1:3000';
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};

const routes = [
  '/api/admin/registration-deposit-report?range=today',
  '/api/admin/commission-report?range=all',
  '/api/admin/user-search?q=&page=1&limit=3',
  '/api/admin/rupayx/settings',
  '/api/admin/system-health',
  '/api/admin/backups'
];
// 1) route existence: must be 401 (auth required), NOT 404 (missing).
for (const r of routes) {
  const res = await fetch(LIVE + r);
  check(res.status === 401, 'route exists (401 no token, not404): ' + r, res.status);
}

// 2) authenticated reads return REAL data from the live database (GET only).
const login = await fetch(LIVE + '/api/admin/panel-login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password })
});
const lj = await login.json().catch(() => ({}));
check(login.status === 200 && !!lj.token, 'live panel-login OK', login.status);
const tok = lj.token;
const H = { Authorization: 'Bearer ' + tok };

const rr = await (await fetch(LIVE + '/api/admin/registration-deposit-report?range=today', { headers: H })).json().catch(() => ({}));
check(!!rr.data && typeof rr.data.registered === 'number' && Array.isArray(rr.data.rows),
  'registration report: real data (registered=' + (rr.data && rr.data.registered) + ', rows=' + (rr.data && rr.data.rows && rr.data.rows.length) + ')', rr.data && Object.keys(rr.data));

const cr = await (await fetch(LIVE + '/api/admin/commission-report?range=all', { headers: H })).json().catch(() => ({}));
check(!!cr.data && !!cr.data.reconciliation && typeof cr.data.allTime === 'object',
  'commission report: real data (allTime=' + JSON.stringify(cr.data && cr.data.allTime) + ', matched=' + (cr.data && cr.data.reconciliation && cr.data.reconciliation.matched) + ')', cr.data && cr.data.reconciliation);

const us = await (await fetch(LIVE + '/api/admin/user-search?q=U&limit=3', { headers: H })).json().catch(() => ({}));
check(!!us.data && Array.isArray(us.data.users) && us.data.total > 0,
  'user-search: real data (total=' + (us.data && us.data.total) + ', first=' + (us.data && us.data.users[0] && us.data.users[0].uid) + ')', us.data && us.data.total);

const rx = await (await fetch(LIVE + '/api/admin/rupayx/settings', { headers: H })).json().catch(() => ({}));
check(!!rx.data && 'apiTokenSet' in rx.data && !JSON.stringify(rx).includes('api_token'),
  'rupayx settings: responds, token masked (live=' + (rx.data && rx.data.liveEnabled) + ', tokenSet=' + (rx.data && rx.data.apiTokenSet) + ')', rx.data);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
