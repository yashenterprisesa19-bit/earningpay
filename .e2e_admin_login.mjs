// ---------------------------------------------------------------------------
// ADMIN PANEL LOGIN SUITE
// Verifies the fix for "Admin session failed: Galat User ID ya Password!":
// the panel gate is labelled "Admin User ID", so the platform admin's own
// identifiers — the public UID (UM0001), the internal auth uid, or the bound
// auth email — must all open the panel when the correct password is supplied.
// Every path still resolves to the SAME bound auth account and verifies the
// scrypt password hash; wrong passwords, unknown UIDs, non-admin accounts and
// forged/expired sessions must all stay rejected.
// Runs against the isolated test server + test DB (see .e2e_env.mjs).
// ---------------------------------------------------------------------------
import fs from 'fs';
import { ensureServer } from './.e2e_env.mjs';

const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };

async function call(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

if (!ADMIN_CREDS.email || !ADMIN_CREDS.password) {
  console.log('SKIP: no admin test credentials available (EP_ADMIN_EMAIL / EP_ADMIN_PASSWORD).');
  process.exit(0);
}

// Resolve the admin's real identifiers from the DATABASE the server under
// test actually uses (never assume): log in as UM0001 first, then read the
// admin row back through the protected all-data endpoint. This keeps the
// auth-uid check valid whether BASE is the isolated test server or the live
// runtime URL (both share the same admin credentials file).
const PW = String(ADMIN_CREDS.password);
const EMAIL = String(ADMIN_CREDS.email).toLowerCase();

const pre = await call('POST', '/api/admin/panel-login', { userId: 'UM0001', password: PW });
check(pre.status === 200 && !!pre.d.token, 'admin UM0001 account exists with the configured password', { status: pre.status });
let adminAuthUid = '';
if (pre.status === 200) {
  const all = await call('GET', '/api/admin/all-data', null, pre.d.token);
  const users = (all.d && all.d.data && all.d.data.users) || [];
  const admRow = users.find(u => String(u.uid) === 'UM0001') || null;
  adminAuthUid = String((admRow && admRow.auth_id) || '').trim();
  check(!!adminAuthUid, 'admin UM0001 has a bound auth account (from server under test)', !!adminAuthUid);
} else {
  check(false, 'admin UM0001 has a bound auth account (from server under test)', 'login failed, cannot resolve');
}

// ---- 1. SUCCESSFUL LOGIN VIA EVERY ADMIN IDENTIFIER -----------------------
let r = await call('POST', '/api/admin/panel-login', { userId: 'UM0001', password: PW });
check(r.status === 200 && !!r.d.token && r.d.uid === 'UM0001', 'panel-login with Admin UID UM0001 succeeds', { status: r.status, err: r.d.error });
const TOK_UM = r.d.token;

if (adminAuthUid) {
  r = await call('POST', '/api/admin/panel-login', { userId: adminAuthUid, password: PW });
  check(r.status === 200 && !!r.d.token, 'panel-login with internal auth uid succeeds', { status: r.status, err: r.d.error });
} else {
  check(false, 'panel-login with internal auth uid succeeds', 'no auth uid resolved');
}
const TOK_AUTH = r.d.token;

r = await call('POST', '/api/admin/panel-login', { userId: EMAIL, password: PW });
check(r.status === 200 && !!r.d.token, 'panel-login with bound email succeeds (existing flow preserved)', { status: r.status });
const TOK_EMAIL = r.d.token;

// ---- 2. REJECTION BOUNDARIES ----------------------------------------------
r = await call('POST', '/api/admin/panel-login', { userId: 'UM0001', password: 'wrong-' + ts });
check(r.status === 401, 'UM0001 + wrong password rejected (401)', r.status);
r = await call('POST', '/api/admin/panel-login', { userId: EMAIL, password: 'wrong-' + ts });
check(r.status === 401, 'email + wrong password rejected (401)', r.status);
r = await call('POST', '/api/admin/panel-login', { userId: 'UM9999', password: PW });
check(r.status === 401, 'unknown UID UM9999 rejected (401)', r.status);
r = await call('POST', '/api/admin/panel-login', { userId: 'UM0001' });
check(r.status === 400, 'missing password rejected (400)', r.status);
r = await call('POST', '/api/admin/panel-login', {});
check(r.status === 400, 'empty credentials rejected (400)', r.status);

// A registered NON-admin account's own valid credentials must never open the panel.
const nonAdminEmail = `admlogin${ts}@test.local`;
r = await call('POST', '/api/auth/register', { email: nonAdminEmail, password: 'pass1234', name: 'Not Admin', phone: '9876543210' });
check(r.status === 200 && !!r.d.token, 'register non-admin account works', r.status);
r = await call('POST', '/api/admin/panel-login', { userId: nonAdminEmail, password: 'pass1234' });
check(r.status === 401, 'non-admin user with own valid credentials rejected (401)', { status: r.status });

// ---- 3. SESSION RESTORATION + PROTECTED ROUTES -----------------------------
for (const [label, tok] of [['UM0001', TOK_UM], ['auth-uid', TOK_AUTH], ['email', TOK_EMAIL]]) {
  r = await call('GET', '/api/admin/all-data', null, tok);
  check(r.status === 200 && r.d.success === true, `session from ${label} login authorizes /api/admin/all-data`, r.status);
}
r = await call('GET', '/api/admin/all-data');
check(r.status === 401, 'protected admin route without token -> 401', r.status);
r = await call('GET', '/api/admin/all-data', null, 'forged.token.value');
check(r.status === 401, 'protected admin route with forged token -> 401', r.status);

// Non-admin session token must get 403 (not 200) on admin routes.
r = await call('POST', '/api/auth/login', { email: nonAdminEmail, password: 'pass1234' });
const nonAdminTok = r.d.token;
r = await call('GET', '/api/admin/all-data', null, nonAdminTok);
check(r.status === 403, "non-admin session on admin route -> 403", { status: r.status });

// ---- 4. LOGOUT INVALIDATES -------------------------------------------------
r = await call('POST', '/api/auth/logout', null, TOK_UM);
check(r.status === 200 && r.d.loggedOut === true, 'logout endpoint accepts admin session', r.status);
r = await call('GET', '/api/admin/all-data', null, TOK_UM);
check(r.status === 401, 'admin token rejected after logout (session invalidated)', r.status);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
