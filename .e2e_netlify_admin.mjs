// NETLIFY ADMIN LOGIN SUITE — reproduces and verifies the exact reported bug:
//
//   "Admin session failed: HTTP 404"  (Admin Panel opened from Netlify)
//
// Root cause under test: Netlify serves the static HTML only — the Express
// backend (sarver.js) is NOT hosted there, so an API base of location.origin
// makes POST /api/admin/panel-login hit the static host's 404 page. The fix
// routes every non-local hostname (Netlify, Freebuff production, GitHub
// Pages, …) to the deployed backend URL (EP_API_BASE), keeps the
// route name identical on both sides, and returns real JSON errors
// (401/400 — never a bare 404) from the backend itself.
//
// This suite verifies, against the REAL backend:
//   A. static config: API base + route alignment on every page
//   B. backend: health, panel-login success (uid UM0001), wrong password →
//      401 (not 404), ordinary users rejected, admin session + authorization
//      from trusted DB records, ordinary users blocked from admin APIs
//   C. browser: admin_2.html loaded from a *.netlify.app origin logs in
//      successfully (no "HTTP 404"), dashboard opens with real data
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app';
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const waitMs = ms => new Promise(r => setTimeout(r, ms));
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}
// Credentials live ONLY in the gitignored local file / env — never in source.
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();
check(!!ADMIN_CREDS.email && !!ADMIN_CREDS.password, 'admin credentials available (gitignored file/env)', !!ADMIN_CREDS.email);

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true });
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

// ============================================================ A. static config
console.log('--- A. API base + route alignment (files served to Netlify) ---');
const adminSrc = await (await fetch(BASE + '/admin_2.html')).text();
const apiBaseBranch = (adminSrc.match(/var h = location\.hostname;[\s\S]{0,260}?return\s+"(https?:[^"]+)"/) || [])[1] || '';
check(/h === "localhost"/.test(adminSrc) && /^https:\/\//.test(apiBaseBranch),
  'admin_2.html: non-local hosts resolve the API base to an absolute backend URL', apiBaseBranch || 'branch not found');
check(!/return location\.origin;\s*\}\)\(\)/.test(adminSrc),
  'admin_2.html: no bare location.origin fallback left (static-host admin-login 404 fix)', null);
check(/fetch\(EP_API \+ '\/api\/admin\/panel-login'/.test(adminSrc),
  "admin_2.html: login posts to the backend route '/api/admin/panel-login'", null);
check(/Admin session failed: /.test(adminSrc), 'admin_2.html: error banner matches the reported symptom string', null);
for (const page of ['index.html', 'Login.html', 'Home.html', 'Product.html', 'Profile.html', 'Team.html']) {
  const s = await (await fetch(BASE + '/' + page)).text();
  check(/ep_api_base/.test(s) && /3000-igwkj7pc1u9wwjdrajyjm\.e2b\.app/.test(s) &&
        !/return location\.origin;\}\)\(\)/.test(s),
    `page ${page}: API base maps every static host to the backend (admin-login 404 fix)`, null);
}
// The same route name exists in the backend source.
const srvSrc = fs.readFileSync(new URL('./sarver.js', import.meta.url), 'utf8');
check(/app\.post\("\/api\/admin\/panel-login"/.test(srvSrc), 'sarver.js: POST /api/admin/panel-login route exists', null);

// ============================================================ B. backend behavior
console.log('--- B. real backend (exact calls Netlify makes) ---');
let r = await j('GET', '/api/health');
check(r.status === 200, 'backend health reachable at the API origin', r.status);

r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(r.status === 200 && !!r.d.token, 'panel-login succeeds (HTTP 200, token issued)', { status: r.status, err: r.d.error });
check(r.d.uid === 'UM0001', 'panel-login returns the Admin UID UM0001 from the backend', r.d.uid);
const panelTok = r.d.token || '';

r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: 'definitely-wrong' });
check(r.status === 401, 'wrong password → 401 (NOT HTTP 404)', r.status);
check(!!r.d.error && !/404/.test(String(r.d.error)), 'wrong password returns a JSON error message', r.d.error);

r = await j('POST', '/api/admin/panel-login', { userId: '', password: '' });
check(r.status === 400, 'missing credentials → 400 (NOT HTTP 404)', r.status);

// An ordinary registered user's own valid credentials must NOT open the panel.
const emailOrd = `netadm${ts}@test.local`;
r = await j('POST', '/api/auth/register', { email: emailOrd, password: 'pass1234', name: 'Netlify Ordinary', phone: '9876500077' });
check(r.status === 200 && !!r.d.token, 'ordinary user registers + logs in normally', r.status);
const ordTok = r.d.token;
r = await j('POST', '/api/admin/panel-login', { userId: emailOrd, password: 'pass1234' });
check(r.status >= 400 && r.status < 500 && !r.d.token, 'ordinary user credentials REJECTED by panel-login', { status: r.status, token: !!r.d.token });

// The panel session works for the real admin APIs (what opens the dashboard).
r = await j('GET', '/api/admin/all-data', null, panelTok);
check(r.status === 200 && !!r.d.data, 'panel session opens the dashboard data (all-data 200)', r.status);
r = await j('GET', '/api/admin/all-data', null, ordTok);
check(r.status === 401 || r.status === 403, 'ordinary user session blocked from admin APIs', r.status);
r = await j('GET', '/api/admin/all-data');
check(r.status === 401, 'anonymous blocked from admin APIs', r.status);

// Authorization comes from trusted DB records, not frontend fields.
const mapping = await one(
  `SELECT u.uid, a.email FROM users u JOIN auth_accounts a ON a.uid = u.auth_id WHERE u.uid = 'UM0001'`);
check(!!mapping && mapping.email === ADMIN_CREDS.email,
  'DB mapping: UM0001 is bound to the admin email', mapping);

// ============================================================ C. browser from Netlify
console.log('--- C. admin_2.html opened from a *.netlify.app origin ---');
const p = await loadPage('admin_2.html', { origin: 'https://earningpay-verify.netlify.app', waitMs: 3000 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'page parses with no SyntaxError', p.pageErrors.slice(0, 2));
check(/^https:\/\//.test(w.EP_API_BASE) && !/netlify/.test(w.EP_API_BASE),
  'EP_API_BASE resolves OFF the static host to the backend', w.EP_API_BASE);

const lm = doc.getElementById('login-modal');
check(lm && !lm.classList.contains('hidden'), 'login modal visible before login');

// wrong password first — must fail with an auth error, never HTTP 404
doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = 'nope-wrong';
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw:', e.message); }
await waitMs(600);
const wrongAlert = p.alerts[p.alerts.length - 1] || '';
check(/Admin session failed/.test(wrongAlert) && !/HTTP 404/.test(wrongAlert),
  'wrong password from Netlify origin → auth error, NOT "HTTP 404"', wrongAlert);
check(!lm.classList.contains('hidden'), 'wrong password keeps the login modal open');

// real credentials — the panel must open (no new alert may be raised)
const alertsBeforeOk = p.alerts.length;
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw:', e.message); }
await waitMs(5000);
check(lm.style.display === 'none' || lm.classList.contains('hidden'), 'login modal hidden after success (dashboard open)', lm.style.display);
check(!!w.localStorage.getItem('earningpay_admin_token'), 'admin panel token stored');
check(p.alerts.length === alertsBeforeOk, 'no "Admin session failed" banner on the successful login', p.alerts.slice(alertsBeforeOk));
const bodyText = doc.body.textContent || '';
check(/U\d{5}M/.test(bodyText), 'dashboard populated with real UIDs', bodyText.match(/U\d{5}M/g) || null);
check((w.__MODULE_ERRORS__ || []).length === 0, 'no module errors', (w.__MODULE_ERRORS__ || []).slice(0, 2));

try { w.handleLogout(); } catch (e) {}
await waitMs(300);
check(!w.localStorage.getItem('earningpay_admin_token'), 'logout clears the panel token');
p.dom.window.close();

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
