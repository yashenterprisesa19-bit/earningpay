// ---------------------------------------------------------------------------
// REFERRAL / COMMISSION REPAIR — owner-reported defect reproduction + proof.
// Isolated test DB (earningpay_test @3999 — NEVER live). Backup taken first:
// /tmp/ep_test_backup_pre_repair_20261018_103447.sql.gz (gzip-verified).
//
// Walks the EXACT owner-reported flow with controlled DEMO transactions:
//   Registration -> attribution -> DEMO deposit -> activation -> eligibility
//   -> commission -> ledger -> settlement -> wallet -> earnings -> dashboard
//   -> Admin Panel consistency, across DB rows, APIs and the real Team page.
// Records expected vs actual for every owner-listed value.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const ts = String(Date.now()).slice(-10);
async function register(tag, referralCode) {
  const email = `rr${tag}${ts}@test.local`;
  const r = await j('POST', '/api/auth/register', {
    email, password: 'pass1234', name: 'RR ' + tag,
    phone: ts + String(Math.floor(Math.random() * 9000) + 1000),
    ...(referralCode ? { referralCode } : {})
  });
  if (!(r.status === 200 && r.d.uid)) { check(false, 'register ' + tag, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}
async function settle(user, paymentId, currency, packageAmount) {
  return j('POST', '/api/callable/settleSuccessfulPayment',
    { data: { paymentId, transactionId: paymentId, currency, packageAmount, packageName: `RR ${currency} ${packageAmount}` }, uid: user.uid },
    user.token);
}
// Stored counter fields on the users row (whichever of the aliases exist).
function counters(row) {
  const pick = (...ks) => { for (const k of ks) if (row && row[k] !== undefined && row[k] !== null) return Number(row[k]); return null; };
  return {
    direct: pick('directTeam', 'direct_referrals', 'directReferrals'),
    indirect: pick('indirectTeam', 'indirectReferrals'),
    total: pick('totalTeam', 'totalTeamSize'),
    activeDirect: pick('activeDepositedReferrals', 'direct_active_count', 'activeDirect')
  };
}
const results = [];

try {
  // ===== Phase A — attribution =============================================
  const R1 = await register('R');
  const r1Code = String((await one('SELECT referral_code FROM users WHERE uid=?', [R1.uid])).referral_code || '');
  check(!!r1Code, 'A1 referrer R1 has a referral code', r1Code);

  const U2 = await register('2', r1Code);
  const u2Row0 = await one('SELECT * FROM users WHERE uid=?', [U2.uid]);
  const attr2 = String(u2Row0.referred_by || '');
  check(attr2 === r1Code || attr2 === R1.uid, 'A2 U2 attributed to R1 (code or uid)', { got: attr2, code: r1Code, uid: R1.uid });

  const U3 = await register('3', String((await one('SELECT referral_code FROM users WHERE uid=?', [U2.uid])).referral_code || ''));
  const r1AfterReg = counters(await one('SELECT * FROM users WHERE uid=?', [R1.uid]));
  const u2AfterReg = counters(await one('SELECT * FROM users WHERE uid=?', [U2.uid]));
  check(u2AfterReg.direct === 1 && u2AfterReg.total === 1, 'A3 U2 row counters after U3 registers: direct=1, total=1', u2AfterReg);
  check(r1AfterReg.direct === 1 && r1AfterReg.indirect === 1 && r1AfterReg.total === 2 && r1AfterReg.activeDirect === 0,
    'A3b R1 stored counters after U3 registers (pre-purchase): direct=1, indirect=1, total=2, activeDirect=0', r1AfterReg);
  results.push(['R1 counters after U3 registration (pre-purchase)', JSON.stringify(r1AfterReg)]);

  // ===== Phase B — U2 DEMO deposit ₹100 =====================================
  const payU2 = `RR_U2_${Date.now()}`;
  const s2 = await settle(U2, payU2, 'INR', 100);
  check(s2.status === 200 && !s2.d.error, 'B1 U2 settlement accepted (DEMO)', s2.d);

  const payRow = await one('SELECT * FROM payments WHERE payment_id=?', [payU2]);
  check(payRow && String(payRow.status) === 'settled' && Number(payRow.deposit_value_inr) === 100, 'B2 payment settled row + deposit_value_inr=100', payRow && { s: payRow.status, v: payRow.deposit_value_inr });
  const u2Act = await one('SELECT activation_status, totaldeposit, balance FROM users WHERE uid=?', [U2.uid]);
  check(String(u2Act.activation_status).toLowerCase() === 'active' && Number(u2Act.totaldeposit) === 100 && Number(u2Act.balance) === 0,
    'B3 U2 activated, deposit=100, NO self-commission', u2Act);

  const rc2 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [payU2]);
  check(!!rc2 && rc2.referrer_uid === R1.uid, 'B4 commission ledger credited to R1', rc2 && rc2.referrer_uid);
  check(rc2 && near(rc2.commission_rate, 0.5) && near(rc2.commission, 50), 'B5 rate=0.5, commission=50 (expected 50, actual ' + (rc2 && rc2.commission) + ')', rc2 && { r: rc2.commission_rate, c: rc2.commission });

  const r1Wallet = await one('SELECT balance, balance_inr, total_earning, today_earning, today_earning_date FROM users WHERE uid=?', [R1.uid]);
  const today = new Date().toISOString().slice(0, 10);
  check(near(r1Wallet.balance, 50) && near(r1Wallet.balance_inr, 50), 'B6 R1 wallet = 50 (+mirror)', { b: r1Wallet.balance, m: r1Wallet.balance_inr });
  // mysql2 returns DATE columns as JS Date objects; normalize to the ISO day
  // key the server itself uses (isoDate()) before comparing.
  const ted = r1Wallet.today_earning_date;
  const tedDay = ted instanceof Date ? ted.toISOString().slice(0, 10) : String(ted || '').slice(0, 10);
  check(Number(r1Wallet.total_earning) >= 50 && Number(r1Wallet.today_earning) >= 50 && tedDay === today,
    'B7 R1 total/today earnings + correct date rollover', { ...r1Wallet, normalizedDay: tedDay });

  // *** OWNER DEFECT #1/#2: stored referral/active-direct counters must be
  // correct IMMEDIATELY after the qualifying deposit, with no page load ***
  const r1Row = counters(await one('SELECT * FROM users WHERE uid=?', [R1.uid]));
  check(r1Row.direct === 1, 'B8 R1 stored direct referrals = 1 right after deposit (expected 1, actual ' + r1Row.direct + ')', r1Row);
  check(r1Row.activeDirect === 1, 'B9 R1 stored Active Direct = 1 right after deposit (expected 1, actual ' + r1Row.activeDirect + ')', r1Row);
  check(r1Row.total === 2 && r1Row.indirect === 1, 'B10 R1 stored total team = 2 / indirect = 1 (expected 2/1, actual ' + r1Row.total + '/' + r1Row.indirect + ')', r1Row);
  const u2RowC = counters(await one('SELECT * FROM users WHERE uid=?', [U2.uid]));
  check(u2RowC.direct === 1 && u2RowC.total === 1 && u2RowC.activeDirect === 0,
    'B11 U2 stored counters after own deposit: direct=1 (U3 registered), total=1, activeDirect=0 (U3 not yet active)', u2RowC);

  // ===== Phase C — U3 DEMO deposit ₹200 =====================================
  const payU3 = `RR_U3_${Date.now()}`;
  const s3 = await settle(U3, payU3, 'INR', 200);
  check(s3.status === 200 && !s3.d.error, 'C1 U3 settlement accepted (DEMO)', s3.d);
  const rc3 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [payU3]);
  check(!!rc3 && rc3.referrer_uid === U2.uid, 'C2 U3 commission credited to ITS direct referrer U2 (not R1)', rc3 && rc3.referrer_uid);
  check(rc3 && near(rc3.commission_rate, 0.6) && near(rc3.commission, 120), 'C3 rate=0.6, commission=120 (expected 120, actual ' + (rc3 && rc3.commission) + ')', rc3 && { r: rc3.commission_rate, c: rc3.commission });

  const u2W = await one('SELECT balance, total_earning FROM users WHERE uid=?', [U2.uid]);
  const r1W2 = await one('SELECT balance, total_earning FROM users WHERE uid=?', [R1.uid]);
  check(near(u2W.balance, 120), 'C4 U2 wallet = 120', u2W.balance);
  check(near(r1W2.balance, 50), 'C5 R1 wallet UNCHANGED = 50 (indirect earns no commission — existing rule preserved)', r1W2.balance);

  const r1Row2 = counters(await one('SELECT * FROM users WHERE uid=?', [R1.uid]));
  const u2Row2 = counters(await one('SELECT * FROM users WHERE uid=?', [U2.uid]));
  check(r1Row2.direct === 1 && r1Row2.activeDirect === 1 && r1Row2.total === 2 && r1Row2.indirect === 1,
    'C6 R1 stored counters still 1/1/2/1 after indirect activation', r1Row2);
  check(u2Row2.direct === 1 && u2Row2.activeDirect === 1 && u2Row2.total === 1,
    'C7 U2 stored counters = direct1/active1/total1 after U3 activates', u2Row2);

  // ===== Phase D — APIs, dashboard, Admin Panel agree =======================
  const t1 = await j('GET', '/api/team/' + R1.uid, null, R1.token);
  check(t1.status === 200 && t1.d.directTotal === 1 && t1.d.directActive === 1 && t1.d.indirectTotal === 1 && t1.d.teamTotal === 2,
    'D1 /api/team/R1 live: 1/1/1/2', t1.d);
  const t2 = await j('GET', '/api/team/' + U2.uid, null, U2.token);
  check(t2.status === 200 && t2.d.directTotal === 1 && t2.d.directActive === 1 && t2.d.indirectTotal === 0 && t2.d.teamTotal === 1,
    'D2 /api/team/U2 live: 1/1/0/1', t2.d);

  // Admin Panel: user-team details + user row + live platform stats
  const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
  const adm = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
  const ATOK = adm.d.token;
  check(!!ATOK, 'D3 admin panel login', adm.status);
  const ag = await j('POST', '/api/callable/getTeamStats', { data: {}, uid: R1.uid }, ATOK);
  const agd = ag.d.data || ag.d;
  check(agd.directTotal === 1 && agd.directActive === 1 && agd.indirectTotal === 1 && agd.teamTotal === 2,
    'D4 Admin getTeamStats(R1): 1/1/1/2', agd);
  const adminUser = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(R1.uid), null, ATOK);
  const au = adminUser.d && (adminUser.d.data || adminUser.d.value || adminUser.d);
  const auC = counters(au || {});
  check(auC.direct === 1 && auC.activeDirect === 1 && auC.total === 2, 'D5 Admin Panel users row shows same counters as DB', auC);
  const ps = await j('GET', '/api/local/node?path=platformStats', null, ATOK);
  const [[activeExpected]] = await db.query("SELECT COUNT(*) c FROM users WHERE LOWER(COALESCE(activation_status,'')) IN ('active','activated','successful','paid') OR COALESCE(totaldeposit,total_deposit,0) > 0");
  // GET /api/local/node single-row reads return the row under `value`.
  const psData = ps.d && (ps.d.value || ps.d.data || ps.d);
  const liveActive = Number((psData && (psData.activeUsers ?? psData.active_users)) || 0);
  check(liveActive === Number(activeExpected.c), 'D6 Admin platform activeUsers matches DB (' + activeExpected.c + ')', { api: liveActive, db: Number(activeExpected.c) });

  // ===== Phase E — real Team page renders the numbers ======================
  const tp = await loadPage('Team.html', { token: R1.token, user: { uid: R1.uid, email: R1.email, name: 'RR R' }, waitMs: 5000 });
  const td = tp.window.document;
  check(!(tp.pageErrors || []).some(e => /SyntaxError/.test(e)), 'E1 Team.html parses', (tp.pageErrors || []).slice(0, 1));
  const txtOf = id => ((td.getElementById(id) || {}).textContent || '').trim();
  await waitMs(800);
  check(txtOf('directRef').includes('1'), 'E2 Team page shows Direct = 1', txtOf('directRef'));
  check(txtOf('activeDirectRef').includes('1'), 'E3 Team page shows Active Direct = 1', txtOf('activeDirectRef'));
  check(txtOf('indirectRef').includes('1'), 'E4 Team page shows Indirect = 1', txtOf('indirectRef'));
  check(txtOf('totalTeam').includes('2'), 'E5 Team page shows Total Team = 2', txtOf('totalTeam'));

  // ===== Phase F — duplicate settlement protection =========================
  const before = await one('SELECT balance FROM users WHERE uid=?', [R1.uid]);
  const dup = await settle(U2, payU2, 'INR', 100);
  check(/duplicate/i.test(JSON.stringify(dup.d)), 'F1 duplicate settle detected', dup.d);
  const after = await one('SELECT balance FROM users WHERE uid=?', [R1.uid]);
  check(near(after.balance, before.balance), 'F2 R1 wallet unchanged after duplicate attempt', { before: before.balance, after: after.balance });
  const rcCount = await all('SELECT * FROM referral_commissions WHERE payment_id=?', [payU2]);
  check(rcCount.length === 1, 'F3 still exactly one commission row', rcCount.length);

  console.log('\n=== OWNER-REPORTED FLOW — recorded values ===');
  for (const [k, v] of results) console.log('  ' + k + ': ' + v);
} finally {
  await db.end();
}
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);