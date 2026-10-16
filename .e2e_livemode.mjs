// ---------------------------------------------------------------------------
// LIVE-MODE PROOF SUITE (required verifications 1, 2, 3, 8, 9)
//   1. Login alone never increases balance.
//   2. An account with no deposits has no unexplained funds or commission.
//   3. Admin-only database => zero team counts + zero qualifying totals
//      (and in all states: API counts == authoritative DB truth).
//   8. Admin UID UM0001 and admin panel login keep working.
//   9. Admin Panel statistics match authoritative database records.
// Requirements 4/5 are proven by .e2e_homefeed.mjs (demo feed contract,
// including "17.5s of refreshes write nothing to financial tables") and
// requirements 6/7 by the settlement suites (.e2e_admin.mjs,
// .e2e_final1/3.mjs, .e2e_test*.mjs — duplicate/pending/failed coverage).
// ---------------------------------------------------------------------------
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

// Mirror of the server's documented active-member definition (isActiveMember):
// there is no isDeposited column in this schema, so active == deposit > 0 or
// activation_status in the documented active set.
const activeWhere = "(COALESCE(totaldeposit, total_deposit, 0) > 0 OR LOWER(COALESCE(activation_status,'')) IN ('active','activated','successful','paid'))";
// Authoritative referral relationships — mirrors the backend's own upline
// resolution (referralValues() in buildTeamTree(), findReferrerFromBuyer(),
// directActiveCount()): a user belongs to the admin's direct team when ANY
// documented referral column matches ANY of the admin's identifiers (uid,
// auth_id, referral_code), compared case-insensitively. Checking only
// `referred_by` under-counts users whose upline link is stored in a different
// column — the API and stored counters still count those, so the equivalence
// checks below must use the same full definition.
const REFERRAL_LINK_COLUMNS = ['referred_by', 'referred_by_user_id', 'referredByUserId', 'referrer_uid', 'referrerUid'];
const refLinkCols = (await db.query(
  'SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (' + REFERRAL_LINK_COLUMNS.map(() => '?').join(',') + ')',
  ['users', ...REFERRAL_LINK_COLUMNS]))[0].map(r => r.c);
const adminDirectSqlFor = adminRow => {
  const adminIdentifiers = [adminRow?.uid, adminRow?.auth_id, adminRow?.referral_code]
    .filter(Boolean).map(v => String(v).trim().toUpperCase());
  const adminLinkWhere = refLinkCols
    .map(f => `UPPER(COALESCE(\`${f}\`,'')) IN (${adminIdentifiers.map(() => '?').join(',')})`)
    .join(' OR ');
  return {
    sql: `SELECT COUNT(*) c FROM users WHERE UPPER(COALESCE(uid,'')) <> ? AND (${adminLinkWhere})`,
    params: ['UM0001', ...refLinkCols.flatMap(() => adminIdentifiers)]
  };
};
const approvedWdSql = "SELECT COALESCE(SUM(amount),0) s FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN ('approved','completed','success','successful')";

// ============================= 8. ADMIN (before anything else) =============
const adminRow = await one("SELECT uid, auth_id, referral_code, balance, total_earning, directTeam, indirectTeam, totalTeam FROM users WHERE uid='UM0001'");
const adminDirectSql = adminDirectSqlFor(adminRow);
check(!!adminRow, 'admin UID UM0001 exists in users', adminRow && adminRow.uid);
let r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(r.status === 200 && !!r.d.token, 'admin panel-login works (200 + token)', r.status);
const ATOK = r.d.token;
r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: 'wrong-' + ts });
check(r.status === 401, 'admin panel-login rejects wrong password (401)', r.status);

// ================= 3. ADMIN-ONLY ZERO STATE (before registration) ==========
// Snapshot first: this proof is only literal when no test accounts exist yet.
const userCountAtStart = Number((await one('SELECT COUNT(*) c FROM users')).c);
const adminOnly = userCountAtStart === 1;
console.log(`  (info: users in DB at start = ${userCountAtStart}${adminOnly ? ' — admin-only database' : ' — test accounts present; truth-equivalences still asserted'})`);

const dbAdminDirect = Number((await one(adminDirectSql.sql, adminDirectSql.params)).c);
const sumBalance0 = Number((await one('SELECT COALESCE(SUM(balance),0) s FROM users')).s);
const sumDeposit0 = Number((await one('SELECT COALESCE(SUM(totaldeposit),0) s FROM users')).s);
const wdSum0 = Number((await one(approvedWdSql)).s);
const settleSum0 = Number((await one('SELECT COALESCE(SUM(deposit_value_inr),0) s FROM company_settlements')).s);
const activeDb0 = Number((await one(`SELECT COUNT(*) c FROM users WHERE ${activeWhere}`)).c);
const tsSums0 = await one('SELECT COALESCE(SUM(direct_total),0) d, COALESCE(SUM(indirect_total),0) i, COALESCE(SUM(team_total),0) t FROM user_team_stats');

const team = await j('GET', '/api/team/UM0001', null, ATOK);
check(team.status === 200 && team.d.success === true, 'team API responds for admin target', team.status);
check(Number(team.d.directTotal) === dbAdminDirect,
  'team API direct == actual referral relationships in DB', { api: team.d.directTotal, db: dbAdminDirect });
check(Number(team.d.teamTotal) === Number(team.d.directTotal) + Number(team.d.indirectTotal),
  'team total == direct + indirect (real hierarchy only)', { total: team.d.teamTotal, direct: team.d.directTotal, indirect: team.d.indirectTotal });
check(Number(adminRow.directTeam || 0) === dbAdminDirect,
  'admin stored directTeam == actual referral relationships in DB', { stored: adminRow.directTeam, db: dbAdminDirect });

if (adminOnly) {
  check(Number(team.d.directTotal) === 0 && Number(team.d.indirectTotal) === 0 && Number(team.d.teamTotal) === 0,
    'ADMIN-ONLY DB: team API shows zero direct/indirect/total', team.d);
  check(Number(adminRow.directTeam || 0) === 0 && Number(adminRow.indirectTeam || 0) === 0 && Number(adminRow.totalTeam || 0) === 0,
    'ADMIN-ONLY DB: admin stored team counters are zero', adminRow);
  check(Number(tsSums0.d) === 0 && Number(tsSums0.i) === 0 && Number(tsSums0.t) === 0,
    'ADMIN-ONLY DB: user_team_stats sums are zero', tsSums0);
  check(sumBalance0 === 0, 'ADMIN-ONLY DB: total balance is zero', sumBalance0);
  check(sumDeposit0 === 0, 'ADMIN-ONLY DB: total deposits are zero', sumDeposit0);
  check(wdSum0 === 0, 'ADMIN-ONLY DB: qualifying withdrawals total zero', wdSum0);
  check(settleSum0 === 0, 'ADMIN-ONLY DB: settlements total zero', settleSum0);
  check(activeDb0 === 0, 'ADMIN-ONLY DB: active users count zero (documented definition)', activeDb0);
  check(Number((await one('SELECT COUNT(*) c FROM payments')).c) === 0, 'ADMIN-ONLY DB: no payment records', null);
  check(Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c) === 0, 'ADMIN-ONLY DB: no commission records', null);
}

// ================================ 1 + 2. FRESH ACCOUNT =====================
const email = `livemode${ts}@test.local`;
r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Live Mode', phone: '9876543999' });
check(r.status === 200 && !!r.d.token, 'register fresh account works', r.status);
const tok = r.d.token;
const uid = r.d.uid;

const bal0 = Number((await one('SELECT balance FROM users WHERE uid=?', [uid])).balance || 0);
check(bal0 === 0, 'new account starts with zero balance', bal0);
const earn0 = Number((await one('SELECT COALESCE(total_earning, totalEarning, 0) e FROM users WHERE uid=?', [uid])).e || 0);
check(earn0 === 0, 'new account starts with zero earnings', earn0);
const comm0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions WHERE buyer_uid=? OR referrer_uid=?', [uid, uid])).c);
check(comm0 === 0, 'new account has no commission records', comm0);

// 1. LOGIN ALONE NEVER INCREASES BALANCE (login x2 + authenticated reads)
r = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
check(r.status === 200 && !!r.d.token, 'login works', r.status);
const bal1 = Number((await one('SELECT balance FROM users WHERE uid=?', [uid])).balance || 0);
check(bal1 === bal0, 'login #1 never changes balance', { before: bal0, after: bal1 });
r = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
r = await j('GET', '/api/auth/me', null, r.d.token || tok);
check(r.status === 200 && !!r.d.user, 'authenticated read works', r.status);
const bal2 = Number((await one('SELECT balance FROM users WHERE uid=?', [uid])).balance || 0);
check(bal2 === bal0, 'login #2 + /me never change balance', { before: bal0, after: bal2 });
const comm1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions WHERE buyer_uid=? OR referrer_uid=?', [uid, uid])).c);
check(comm1 === 0, 'logins created no commission records', comm1);

// The Home page (demo feed active) must not move money for this user either
const p = await loadPage('Home.html', { token: tok, user: { uid, authUid: r.d.authUid, email }, waitMs: 3000 });
check(!(p.window.__MODULE_ERRORS__ || []).length, 'Home.html no module errors', (p.window.__MODULE_ERRORS__ || []).slice(0, 2));
const homeBal = textOf(p.window, 'total-balance');
check(homeBal != null, 'Home shows personal total balance element', homeBal);
p.dom.window.close();
const bal3 = Number((await one('SELECT balance FROM users WHERE uid=?', [uid])).balance || 0);
check(bal3 === bal0, 'Home page visit never changes balance', { before: bal0, after: bal3 });

// ================================ 9. PANEL STATS == DB TRUTH ===============
r = await j('GET', '/api/admin/all-data', null, ATOK);
check(r.status === 200 && r.d.success, 'admin all-data works', r.status);
const st = (r.d.data || {}).platformStats || (r.d.data || {}).stats || {};
const userCount = Number((await one('SELECT COUNT(*) c FROM users')).c);
const sumBalance = Number((await one('SELECT COALESCE(SUM(balance),0) s FROM users')).s);
const settleSum = Number((await one('SELECT COALESCE(SUM(deposit_value_inr),0) s FROM company_settlements')).s);
const wdSum = Number((await one(approvedWdSql)).s);
const activeDb = Number((await one(`SELECT COUNT(*) c FROM users WHERE ${activeWhere}`)).c);
const tsSums = await one('SELECT COALESCE(SUM(direct_total),0) d, COALESCE(SUM(indirect_total),0) i FROM user_team_stats');
const commSum = Number((await one('SELECT COALESCE(SUM(commission),0) s FROM referral_commissions')).s);

check(Number(st.totalUsers) === userCount, 'panel totalUsers == DB user count', { panel: st.totalUsers, db: userCount });
check(Math.abs(Number(st.totalBalance || 0) - sumBalance) < 0.01, 'panel totalBalance == SUM(users.balance)', { panel: st.totalBalance, db: sumBalance });
check(Math.abs(Number(st.totalDeposits || 0) - settleSum) < 0.01, 'panel totalDeposits == SUM(settlements.deposit_value_inr) (existing definition)', { panel: st.totalDeposits, db: settleSum });
check(Math.abs(Number(st.totalWithdrawals || 0) - wdSum) < 0.01, 'panel totalWithdrawals == SUM(approved withdrawals)', { panel: st.totalWithdrawals, db: wdSum });
check(Number(st.activeUsers ?? st.active_users ?? -1) === activeDb, 'panel activeUsers == DB active count (documented definition)', { panel: st.activeUsers ?? st.active_users, db: activeDb });
check(Number(st.directTeam || 0) === Number(tsSums.d) && Number(st.indirectTeam || 0) === Number(tsSums.i),
  'panel team sums == stored team stats (derived from real relationships)', { panel: [st.directTeam, st.indirectTeam], db: [tsSums.d, tsSums.i] });
check(Math.abs(Number(st.totalCommissions || 0) - commSum) < 0.01, 'panel totalCommissions == SUM(referral_commissions.commission)', { panel: st.totalCommissions, db: commSum });

// ==================== REFERRAL URLs (production domain) ===================
// index.html generates shareable referral links from the production domain;
// Team.html derives them from location.origin (so a deployment on
// earningpay.in produces earningpay.in links without hardcoding); the server's
// default base for emailed links (password reset) is the production domain.
const idxSrc = fs.readFileSync(new URL('./EarningPay_6Files local host/index.html', import.meta.url), 'utf8');
check(/EP_PRODUCTION_BASE\s*=/.test(idxSrc) &&
      /EP_PRODUCTION_BASE\s*\+\s*'\/index\.html\?ref='/.test(idxSrc),
  'referral links are generated from the single configured base (index.html, no scattered domains)', null);
const teamSrc = fs.readFileSync(new URL('./EarningPay_6Files local host/Team.html', import.meta.url), 'utf8');
check(/REFERRAL_LINK_BASE = .*location\.origin/.test(teamSrc) && /REFERRAL_LINK_BASE = .*'\/\?ref='/.test(teamSrc),
  'team referral links use the application origin + /?ref= (no hardcoded domain)', null);
const srvSrc = fs.readFileSync(new URL('./sarver.js', import.meta.url), 'utf8');
check(/FRONTEND_URL = process\.env\.FRONTEND_URL \|\|/.test(srvSrc),
  'server link base stays env-configurable with the existing default (domain unverified: config unchanged)', null);
console.log('  (info: earningpay.in DNS did not resolve in verification — domain usage left exactly as found)');

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
