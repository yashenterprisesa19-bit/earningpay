// FINAL E2E (part 2) — same DB state as part 1, NO resets.
// 10) B applies for Agent through the real Profile UI.
// 11) Non-admin cannot approve; admin (UM0001, DB-backed) approves -> AG#####X.
// 12) Profile shows Agent status Approved + Agent ID, still no Admin ID.
// 13) Auth: logout invalidates session, login works again (real users from part 1).
// 14) All pages return 200.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';
// Credentials live ONLY in the gitignored local file / env — never in source.
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const BASE = process.env.BASE || 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app';
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
async function waitMs(ms) { return new Promise(r => setTimeout(r, ms)); }
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true });
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

// ---------------------------------------------------------------
// The admin identity is the PERMANENT platform-admin account
// (UM0001 bound to the real admin email in auth_accounts). This
// suite only VERIFIES that mapping — it never rewrites
// users.auth_id or creates throwaway admin credentials (that used
// to break the permanent mapping for every later suite).
// ---------------------------------------------------------------
const ts = Date.now();
const adminRow = await one("SELECT uid FROM users WHERE uid='UM0001'");
check(!!adminRow, 'setup: platform admin UM0001 present (seed preserved)');
const adminMapping = await one(
  "SELECT a.email FROM users u JOIN auth_accounts a ON a.uid = u.auth_id WHERE u.uid='UM0001'");
check(!!adminMapping && adminMapping.email === ADMIN_CREDS.email,
  'setup: UM0001 bound to the real admin email (permanent mapping intact)',
  adminMapping && adminMapping.email);

// Users from part 1 (fresh test users, no reset since cleanup)
const A = await one("SELECT * FROM users WHERE email LIKE 'finala%' ORDER BY created_at DESC LIMIT 1");
const B = await one("SELECT * FROM users WHERE email LIKE 'finalb%' ORDER BY created_at DESC LIMIT 1");
check(!!A && !!B, 'setup: part-1 users A and B found', { a: A && A.uid, b: B && B.uid });

const loginB = await j('POST', '/api/auth/login', { email: B.email, password: 'pass1234' });
check(loginB.status === 200 && !!loginB.d.token, 'S10 B login for agent flow', loginB.status);
const tokB = loginB.d.token;
const userB = { uid: loginB.d.uid, authUid: loginB.d.authUid, email: B.email };

// ===============================================================
// STEP 10 (part A): Agent application through the Profile page UI
// ===============================================================
{
  const p = await loadPage('Profile.html', { token: tokB, user: userB, waitMs: 3500 });
  const w = p.window;
  check(textOf(w, 'agentStatus') === 'Not Applied', 'S10 Profile before apply: Not Applied', textOf(w, 'agentStatus'));
  const applyBtn = w.document.getElementById('agentApplyBtn');
  check(!!applyBtn, 'S10 Agent apply button present', null);
  applyBtn.click();
  await waitMs(300);
  const modal = w.document.getElementById('agentCapacityModal');
  check(modal && modal.style.display === 'flex', 'S10 capacity modal opened', modal && modal.style.display);
  const sel = w.document.getElementById('agentDailyCapacity');
  sel.value = '40';
  const submitBtn = [...w.document.querySelectorAll('button')].find(b => String(b.getAttribute('onclick') || '').includes('requestAgentApplication()'));
  check(!!submitBtn, 'S10 modal submit button present', null);
  submitBtn.click();
  let applied = '';
  for (let i = 0; i < 20; i++) {
    await waitMs(400);
    applied = p.alerts.find(a => /Agent application submitted/.test(a)) || '';
    if (applied) break;
  }
  check(!!applied, 'S10 agent application success alert', p.alerts.slice(0, 3));
  check((w.__MODULE_ERRORS__ || []).length === 0 && p.pageErrors.length === 0, 'S10 Profile page: no script errors', p.pageErrors.slice(0, 2));
  p.dom.window.close();
}
const appRow = await one('SELECT * FROM agent_applications WHERE uid=?', [B.uid]);
check(!!appRow && String(appRow.status).toLowerCase() === 'pending', 'S10 application stored in DB as pending', appRow && appRow.status);
const bPending = await one('SELECT agent_status FROM users WHERE uid=?', [B.uid]);
check(String(bPending.agent_status).toLowerCase() === 'pending', 'S10 users row mirrors pending status', bPending.agent_status);

// ===============================================================
// STEP 10 (part B): admin login + authorization + approval
// ===============================================================
const adminLogin = await j('POST', '/api/auth/login', { email: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(adminLogin.status === 200 && !!adminLogin.d.token && adminLogin.d.uid === 'UM0001', 'S11 admin logs in from real DB account', adminLogin.d);
const tokAdmin = adminLogin.d.token;
const meAdmin = await j('GET', '/api/auth/me', null, tokAdmin);
check(meAdmin.d.isAdmin === true && meAdmin.d.uid === 'UM0001', 'S11 /api/auth/me isAdmin for UM0001', { admin: meAdmin.d.isAdmin, uid: meAdmin.d.uid });

const denied = await j('POST', '/api/agent/approve', { uid: B.uid, action: 'approve' }, tokB);
check(denied.status === 403, 'S11 non-admin cannot approve agent', denied.status);

const approved = await j('POST', '/api/agent/approve', { uid: B.uid, action: 'approve' }, tokAdmin);
check(approved.status === 200, 'S11 admin approval accepted', approved);

const bAfter = await one('SELECT * FROM users WHERE uid=?', [B.uid]);
check(String(bAfter.agent_status).toLowerCase() === 'approved', 'S11 B became Agent in DB', bAfter.agent_status);
check(/^AG\d{5}[A-Z]$/.test(String(bAfter.agent_id || '')), 'S11 Agent ID generated in format AG#####X', bAfter.agent_id);
check(String(bAfter.agent_approved_by) === 'UM0001', 'S11 approving Admin ID persisted (DB-backed)', bAfter.agent_approved_by);
check(Number(bAfter.is_agent) === 1 || bAfter.is_agent === true, 'S11 is_agent flag set', bAfter.is_agent);
const appAfter = await one('SELECT * FROM agent_applications WHERE uid=?', [B.uid]);
check(!!appAfter && String(appAfter.status).toLowerCase() === 'approved', 'S11 application row marked approved', appAfter && appAfter.status);
const dupeAgent = await all('SELECT uid FROM users WHERE agent_id=?', [bAfter.agent_id]);
check(dupeAgent.length === 1, 'S11 Agent ID unique across users', dupeAgent.length);

// ===============================================================
// STEP 12: Profile shows Approved + Agent ID, no Admin ID
// ===============================================================
{
  const p = await loadPage('Profile.html', { token: tokB, user: userB, waitMs: 3500 });
  const w = p.window;
  check(textOf(w, 'agentStatus') === 'Approved', 'S12 Profile Agent status = Approved', textOf(w, 'agentStatus'));
  check(textOf(w, 'agentId') === 'Agent ID: ' + bAfter.agent_id, 'S12 Profile shows real Agent ID', textOf(w, 'agentId'));
  check(!/Admin ID/.test(w.document.body.innerText || ''), 'S12 Profile still shows NO Admin ID', null);
  const applyBtn = w.document.getElementById('agentApplyBtn');
  check(applyBtn && applyBtn.disabled, 'S12 apply button disabled after approval', applyBtn && applyBtn.disabled);
  check((w.__MODULE_ERRORS__ || []).length === 0 && p.pageErrors.length === 0, 'S12 Profile page: no script errors', p.pageErrors.slice(0, 2));
  p.dom.window.close();
}

// ===============================================================
// STEP 13: Auth session — logout invalidates, login again works (user A)
// ===============================================================
const loginA1 = await j('POST', '/api/auth/login', { email: A.email, password: 'pass1234' });
check(loginA1.status === 200 && !!loginA1.d.token, 'S13 A login', loginA1.status);
const tokA = loginA1.d.token;
check((await j('GET', '/api/auth/me', null, tokA)).status === 200, 'S13 session valid before logout', null);
const out = await j('POST', '/api/auth/logout', {}, tokA);
check(out.status === 200, 'S13 logout succeeds', out.status);
const afterOut = await j('GET', '/api/auth/me', null, tokA);
check(afterOut.status !== 200, 'S13 old session rejected after logout', afterOut.status);
const loginA2 = await j('POST', '/api/auth/login', { email: A.email, password: 'pass1234' });
check(loginA2.status === 200 && !!loginA2.d.token, 'S13 login again after logout', loginA2.status);
check((await j('GET', '/api/auth/me', null, loginA2.d.token)).status === 200, 'S13 new session works', null);

// ===============================================================
// STEP 14: all pages return 200 (case-sensitive paths)
// ===============================================================
for (const page of ['Home', 'Login', 'Product', 'Profile', 'Team', 'index']) {
  const r = await fetch(BASE + '/' + page + '.html');
  check(r.status === 200, `S14 /${page}.html returns 200`, r.status);
}
const root = await fetch(BASE + '/');
check(root.status === 200, 'S14 / returns 200', root.status);
const redirect = await fetch(BASE + '/login.html', { redirect: 'manual' });
check(redirect.status === 302, 'S14 /login.html redirects (case fallback)', redirect.status);
const health = await j('GET', '/api/health');
check(health.d && health.d.ok === true, 'S14 /api/health ok', health.d);

// The permanent admin mapping (UM0001 ↔ real admin email) is left untouched
// — it is required production state, not test state.
const mappingStill = await one(
  "SELECT a.email FROM users u JOIN auth_accounts a ON a.uid = u.auth_id WHERE u.uid='UM0001'");
check(!!mappingStill && mappingStill.email === ADMIN_CREDS.email,
  'S15 admin permanent mapping intact after the suite',
  mappingStill && mappingStill.email);

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
console.log('IDS ' + JSON.stringify({ A: A.uid, B: B.uid, agentId: bAfter.agent_id, adminEmail: ADMIN_CREDS.email }));
process.exit(fail ? 1 : 0);
