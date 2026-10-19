// Post-cleanup smoke: register, login, authenticated read, admin panel,
// Home page "Active Users" section, and balance-mirror consistency.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';
// Admin credentials live ONLY in a gitignored local file (or env vars) —
// never hardcoded in committed source (see .gitignore).
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

// 1. Register a fresh user on the empty DB
const email = `postclean${ts}@test.local`;
let r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Post Cleanup', phone: '9876543210' });
check(r.status === 200 && r.d.token && r.d.uid, 'register works on cleaned DB', r);
const uid = r.d.uid;
const tok = r.d.token;

// 2. Login with the same credentials
r = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
check(r.status === 200 && !!r.d.token, 'login works after cleanup', r.status);

// 3. Authenticated read (Home data) works for the fresh user
r = await j('GET', '/api/auth/me', null, tok);
check(r.status === 200 && !!r.d.user, 'authenticated user read works', r);

// 4. Admin panel login + all-data includes UM0001 and the new user
r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(r.status === 200 && r.d.token, 'admin panel-login works', r.status);
const ATOK = r.d.token;
r = await j('GET', '/api/admin/all-data', null, ATOK);
check(r.status === 200 && r.d.success, 'admin all-data works', r.status);
const users = (r.d.data || {}).users || [];
const dbUserCount = Number((await one('SELECT COUNT(*) AS n FROM users')).n);
check(users.length === dbUserCount, 'all-data user count matches the database', { api: users.length, db: dbUserCount });
check(users.some(u => u.uid === 'UM0001') && users.some(u => u.uid === uid), 'both UIDs present', users.map(u => u.uid));

// 5. Balance-mirror consistency across the whole users table
const [rows] = await db.query('SELECT uid, balance, balance_inr, balance_usdt, totaldeposit, total_deposit FROM users');
const USDT_TO_INR = 100;
let mirrorOk = true;
for (const u of rows) {
  const b = Number(u.balance || 0);
  if (u.balance_inr != null && Number(u.balance_inr) !== b) { mirrorOk = false; console.log('  mirror mismatch balance_inr', u.uid, u.balance_inr, b); }
  if (u.balance_usdt != null && Math.abs(Number(u.balance_usdt) - b / USDT_TO_INR) > 0.001) { mirrorOk = false; console.log('  mirror mismatch balance_usdt', u.uid, u.balance_usdt, b); }
  if (u.total_deposit != null && Number(u.total_deposit) !== Number(u.totaldeposit || 0)) { mirrorOk = false; console.log('  mirror mismatch total_deposit', u.uid, u.total_deposit, u.totaldeposit); }
}
check(mirrorOk, 'all balance/deposit mirrors consistent', rows.length);

// 6. Home page in jsdom: Active Users section renders from live data
const reg2 = await j('POST', '/api/auth/register', { email: `postcleanhome${ts}@test.local`, password: 'pass1234', name: 'Home Viewer', phone: '9876543211' });
const p = await loadPage('Home.html', { token: reg2.d.token, user: { uid: reg2.d.uid, authUid: reg2.d.authUid, email: `postcleanhome${ts}@test.local` }, waitMs: 4000 });
const w = p.window;
const bodyText = w.document.body.textContent || '';
check(!(w.__MODULE_ERRORS__ || []).length, 'Home.html no module errors', (w.__MODULE_ERRORS__ || []).slice(0, 2));
check(p.pageErrors.length === 0, 'Home.html no page errors', p.pageErrors.slice(0, 2));
// The Active Users card was REMOVED on the owner's order and replaced with a
// premium branding card that shows no statistics and no fake counts.
const activeLabel = /active\s*users/i.test(bodyText);
check(!activeLabel, 'Home no longer shows an Active Users section', activeLabel);
const activeEl = textOf(w, 'platform-active-users');
const wdEl = textOf(w, 'platform-total-withdrawals');
const brandText = String((w.document.querySelector('.highlight-stat-brand') || {}).textContent || '').replace(/\s+/g, ' ').trim();
console.log('--- branding card:', JSON.stringify(brandText), '| platform-total-withdrawals:', JSON.stringify(wdEl));
check(activeEl == null, 'Active Users element removed from Home', activeEl);
check(/POWERING YOUR PROGRESS/i.test(brandText) && /Smarter Tools\. Seemless Experience\.|Smarter Tools\. Seamless Experience\./.test(brandText), 'POWERING YOUR PROGRESS branding card with subtitle rendered', brandText);
check(wdEl != null && /₹|USDT/.test(String(wdEl)), 'Total Withdrawals shows a live amount', wdEl);
p.dom.window.close();

// 7. LIVE-MODE signup contract: a referral signup credits NO funds, but the
//    referrer's team counters are re-derived from the real referral tree so
//    stored counts are correct immediately (owner-reported repair 2026-10).
const refRow = await one('SELECT uid, referral_code, balance FROM users WHERE uid=?', [uid]);
const refBefore = await one('SELECT direct_total, indirect_total, team_total FROM user_team_stats WHERE uid=?', [uid]);
const r3 = await j('POST', '/api/auth/register', {
  email: `postcleanref${ts}@test.local`, password: 'pass1234',
  name: 'Referred Signup', phone: '9876543212', referralCode: refRow.referral_code
});
check(r3.status === 200 && !!r3.d.uid, 'referral signup works', r3.status);
const refAfter = await one('SELECT balance FROM users WHERE uid=?', [uid]);
const teamAfter = await one('SELECT direct_total, indirect_total, team_total FROM user_team_stats WHERE uid=?', [uid]);
check(Number(refAfter.balance || 0) === 0, 'referrer balance still 0 after referral signup (no auto-credit)', refAfter.balance);
const t0 = refBefore ? [refBefore.direct_total, refBefore.indirect_total, refBefore.team_total].join(',') : 'none';
const t1 = teamAfter ? [teamAfter.direct_total, teamAfter.indirect_total, teamAfter.team_total].join(',') : 'none';
check(t0 === 'none' || t0 === '1,0,1', 'referrer team counters before signup are unset or already correct', { before: t0 });
check(t1 === '1,0,1', 'referrer team counters DERIVED at signup: direct=1, indirect=0, team=1 (real tree, no hand-increment)', { before: t0, after: t1 });
const newborn = await one('SELECT balance FROM users WHERE uid=?', [r3.d.uid]);
check(Number(newborn.balance || 0) === 0, 'new referred user starts at zero balance', newborn.balance);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
