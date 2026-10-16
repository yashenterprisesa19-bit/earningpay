// ---------------------------------------------------------------------------
// NOTIFICATIONS + SUPPORT SETTINGS — Part 4 of the master prompt, isolated E2E.
// Proves, against the isolated test DB (earningpay_test @3999 — NEVER live):
//   1. A notification published from the Admin Panel reaches ALL FOUR pages
//      (Home, Product, Team, Profile) from the SAME shared data source.
//   2. A targeted notification is visible only to its recipient.
//   3. An Admin change to Support settings is reflected on ALL FOUR pages.
//   4. Changes persist on a fresh reload and after a new login session.
//   5. Unauthorized users cannot change Admin settings (server-side 403).
//   6. All four pages still parse (no regression from the wiring).
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, d: { error: String(e && e.message || e) } }; }
}

async function register(tag) {
  const email = `sync${tag}${ts}@test.local`;
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `Sync ${tag}`, phone: String(ts).slice(-10) + String(Math.floor(Math.random() * 9000) + 1000) });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// Which element each page renders its notification list into.
const PAGES = ['Home', 'Product', 'Team', 'Profile'];
const CONTAINER = { Home: 'notificationList', Product: 'withdrawalList', Team: 'withdrawalList', Profile: 'notificationContainer' };
const envs = [];
async function renderPage(page, user) {
  const env = await loadPage(page + '.html', { token: user.token, user: { uid: user.uid }, waitMs: 4500 });
  envs.push(env);
  check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), page + ': page parses (no script regression)', (env.pageErrors || []).slice(0, 1));
  const el = env.window.document.getElementById(CONTAINER[page]);
  return { env, text: el ? String(el.innerText ?? el.textContent ?? '') : '' };
}

// ---------------- setup ----------------
const USER = await register('A');
const OTHER = await register('B');
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login', al.status);
const ATOK = al.d.token;

// 5. Unauthorized users cannot change Admin settings (server-side, not UI).
const denied = await j('PUT', '/api/admin/support-settings',
  { whatsapp: '+1234567890', telegram: 'https://t.me/x', whatsappChannel: 'https://whatsapp.com/channel/x', telegramChannel: 'https://t.me/x' }, USER.token);
check(denied.status === 403, 'unauthorized user cannot change support settings -> 403', denied.status);
const deniedNotif = await j('POST', '/api/admin/notifications', { title: 'nope', message: 'nope' }, USER.token);
check(deniedNotif.status === 403, 'unauthorized user cannot publish notifications -> 403', deniedNotif.status);

const orig = await j('GET', '/api/support-settings');
const O = orig.d.data || {};
check(orig.status === 200 && !!O.whatsappSupport, 'original support settings readable', O);

// ---------------- 1. broadcast notification reaches all four pages ----------------
const N_TITLE = 'SYNC4PAGES-' + ts;
const created = await j('POST', '/api/admin/notifications', { title: N_TITLE, message: 'Broadcast body for four-page sync proof', channel: 'announcement' }, ATOK);
check(created.status === 200 && created.d.success, 'admin publishes a broadcast notification', created.d);

for (const p of PAGES) {
  const { text } = await renderPage(p, USER);
  check(text.includes(N_TITLE), p + ': published notification appears in its list', text.slice(0, 140));
}

// ---------------- 2. targeted notification stays private ----------------
const T_TITLE = 'TARGETED-' + ts;
const tgt = await j('POST', '/api/admin/notifications', { title: T_TITLE, message: 'Only for user A', channel: 'announcement', audience: 'selected', uids: [USER.uid] }, ATOK);
check(tgt.status === 200 && tgt.d.recipients === 1, 'admin publishes a targeted notification', tgt.d);
{
  const { text } = await renderPage('Home', USER);
  check(text.includes(T_TITLE), 'Home: recipient sees the targeted notification', text.slice(0, 140));
  const { text: otherText } = await renderPage('Home', OTHER);
  check(!otherText.includes(T_TITLE) && !otherText.includes(N_TITLE.slice(0, 0) + T_TITLE), 'Home: another user does NOT see the targeted notification', otherText.slice(0, 140));
}

// ---------------- 3. support settings change reaches all four pages ----------------
const NEW_WA = '+' + String(ts).slice(-10) + '77';
const put = await j('PUT', '/api/admin/support-settings', {
  whatsapp: NEW_WA,
  telegram: O.telegramSupport || 'https://t.me/EarningPayService1',
  whatsappChannel: O.whatsappChannel || 'https://whatsapp.com/channel/0029Vb83jtg42Dch8OMtEi2z',
  telegramChannel: O.telegramChannel || 'https://t.me/EarningPay20'
}, ATOK);
check(put.status === 200 && put.d.success, 'admin saves new support settings', put.d);

const NEW_DIGITS = NEW_WA.replace(/\D/g, '');
for (const p of PAGES) {
  const { env } = await renderPage(p, USER);
  const hrefs = [...env.window.document.querySelectorAll('a[href*="wa.me/"]')].map(a => a.href);
  check(hrefs.some(h => h.includes(NEW_DIGITS)), p + ': WhatsApp support link shows the updated number', hrefs.slice(0, 3));
}

// ---------------- 4. persistence: fresh page + fresh login session ----------------
const relogin = await j('POST', '/api/auth/login', { email: USER.email, password: 'pass1234' });
check(relogin.status === 200 && !!relogin.d.token, 'user logs in again', relogin.status);
{
  const { env } = await renderPage('Profile', { uid: USER.uid, token: relogin.d.token });
  const hrefs = [...env.window.document.querySelectorAll('a[href*="wa.me/"]')].map(a => a.href);
  check(hrefs.some(h => h.includes(NEW_DIGITS)), 'Profile: updated support value survives a new login session', hrefs.slice(0, 3));
  const row = await j('GET', '/api/support-settings');
  check(String(row.d.data.whatsappSupport) === NEW_WA, 'public API keeps the updated value (authoritative source)', row.d.data);
}

// ---------------- restore everything the test changed ----------------
const restore = await j('PUT', '/api/admin/support-settings', {
  whatsapp: O.whatsappSupport, telegram: O.telegramSupport,
  whatsappChannel: O.whatsappChannel, telegramChannel: O.telegramChannel
}, ATOK);
check(restore.status === 200 && restore.d.success, 'original support settings restored', restore.d);
for (const id of [created.d.id, ...(tgt.d.ids || [])]) {
  if (id) await j('DELETE', '/api/admin/notifications/' + id, null, ATOK);
}
const [left] = await db.query('SELECT COUNT(*) AS n FROM notifications WHERE title IN (?,?)', [N_TITLE, T_TITLE]);
check(Number(left[0].n) === 0, 'test notifications removed from the database', Number(left[0].n));
const [wa] = await db.query('SELECT whatsapp FROM support_settings ORDER BY id LIMIT 1');
check(String(wa[0].whatsapp) === String(O.whatsappSupport), 'support row restored in the database', wa[0]);

for (const e of envs) { try { e.dom.window.close(); } catch (err) {} }
await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
