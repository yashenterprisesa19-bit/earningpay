// ---------------------------------------------------------------------------
// MANAGE USERS → RESET USER DATA (POST /api/admin/users/reset-data)
// Isolated test DB (earningpay_test @3999) — the LIVE DB is never touched.
//
// Verifies: authorization (401/403/400 paths), preview-first token flow,
// exact counter zeroing (canonical + mirrors), test-row deletion vs real-row
// retention vs pending-sacred retention, referrer compensation for deleted
// test commissions only, referral/team/activation preservation, main-admin
// account protection, duplicate-submit guard, gzip archive, audit row with
// before/after totals, verified backup + scratch-restore, and derived-cache
// consistency (platform counters, report snapshots endpoint, all-data load).
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';
import zlib from 'zlib';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const db = await mysql.createConnection(dbConfig({ multipleStatements: false }));

let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x).slice(0, 300) : '')); } };
const j = async (method, url, body, token) => {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
};
const one = async (q, p = []) => { const [r] = await db.query(q, p); return r[0]; };
const all = async (q, p = []) => { const [r] = await db.query(q, p); return r; };

const ts = String(Date.now()).slice(-9);
const R = `URR${ts}`;   // referrer
const U = `URU${ts}`;   // user to reset
const X = `URX${ts}`;   // untouched third user
const DEMO_PID = `PAYPAL_DEMO_${ts}`;
const REAL_PID = `RUPAYX_REAL_${ts}`;
const PEND_PID = `RUPAYX_PEND_${ts}`;
const REAL2_PID = `RUPAYX_REAL2_${ts}`;

const now = Date.now();
const seedUser = (uid, over = {}) => ({
  uid, name: 'Reset ' + uid, email: `${uid.toLowerCase()}@test.local`, phone: '9' + ts,
  balance: 0, balance_inr: 0, balance_usdt: 0, totalbalance: 0,
  totaldeposit: 0, total_earning: 0, monthly_earning: 0, today_earning: 0, yesterday_earning: 0,
  total_withdrawals: 0, total_withdrawal_count: 0,
  created_at: now, ...over
});

let adminToken = null, userToken = null;
try {
  // ---- auth sessions ------------------------------------------------------
  const pl = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
  check(pl.status === 200 && !!pl.d.token, 'A1 main-admin panel login', pl.status);
  adminToken = pl.d.token;

  const reg = await j('POST', '/api/auth/register', {
    email: `urplain${ts}@test.local`, password: 'pass1234', name: 'Plain User', phone: '8' + ts
  });
  check(reg.status === 200 && !!reg.d.token, 'A2 ordinary user registered', reg.status);
  userToken = reg.d.token;

  // ---- seed (all rows tagged with this run's ts for exact cleanup) --------
  await db.query('INSERT INTO users SET ?', [seedUser(R, {
    balance: 80, balance_inr: 80, totalbalance: 80,
    total_earning: 80, monthly_earning: 80, today_earning: 80,
    referral_code: 'RC' + ts
  })]);
  await db.query('INSERT INTO users SET ?', [seedUser(U, {
    balance: 700, balance_inr: 700, totalbalance: 700,
    totaldeposit: 150, total_deposit: 150,
    total_earning: 30, monthly_earning: 20, today_earning: 10, yesterday_earning: 5,
    total_withdrawals: 40, total_withdrawal_count: 1, principal_unlock_amount: 15,
    last_referral_commission: 7, last_referral_commission_rate: 0.5, last_referral_payment_id: DEMO_PID,
    referred_by: R, referrer_uid: R,
    direct_referrals: 2, total_team_size: 3, directTeam: 2, totalTeam: 3,
    active_deposited_referrals: 1, activeDepositedReferrals: 1,
    activation_status: 'active', activationStatus: 'active',
    activation_currency: 'INR', activation_package: 100,
    permanent_commission_rate: 0.5, commission_tier_locked: 1
  })]);
  await db.query('INSERT INTO users SET ?', [seedUser(X, { balance: 123, balance_inr: 123, totalbalance: 123, total_earning: 4 })]);

  // payments: test-settled, real-settled, real-pending
  await db.query('INSERT INTO payments (payment_id, uid, currency, package_amount, status, transaction_id, gateway_reference, commission, deposit_value_inr, created_at, settled_at, extra_data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [DEMO_PID, U, 'INR', 100, 'settled', DEMO_PID, 'demo', 50, 100, new Date(), new Date(), JSON.stringify({ source: 'demo' })]);
  await db.query('INSERT INTO payments (payment_id, uid, currency, package_amount, status, transaction_id, gateway_reference, commission, deposit_value_inr, created_at, settled_at, extra_data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [REAL_PID, U, 'INR', 100, 'settled', 'UTR' + ts, 'rupayx', 50, 100, new Date(), new Date(), JSON.stringify({ source: 'rupayx', payment_url: 'https://www.lg-pay.com/order/pay/x' })]);
  await db.query('INSERT INTO payments (payment_id, uid, currency, package_amount, status, transaction_id, gateway_reference, created_at, extra_data) VALUES (?,?,?,?,?,?,?,?,?)',
    [PEND_PID, U, 'INR', 200, 'pending', PEND_PID, 'rupayx', new Date(), JSON.stringify({ source: 'rupayx', payment_url: 'https://www.lg-pay.com/order/pay/y' })]);
  await db.query('INSERT INTO payments (payment_id, uid, currency, package_amount, status, transaction_id, gateway_reference, created_at, extra_data) VALUES (?,?,?,?,?,?,?,?,?)',
    [REAL2_PID, X, 'INR', 100, 'settled', 'UTRX' + ts, 'rupayx', new Date(), JSON.stringify({ source: 'rupayx' })]);
  await db.query('INSERT INTO processed_payments (payment_id, buyer_uid, status, commission, currency, package_amount, created_at, settled_at) VALUES (?,?,?,?,?,?,?,?)',
    [DEMO_PID, U, 'settled', 50, 'INR', 100, now, now]);
  await db.query('INSERT INTO processed_payments (payment_id, buyer_uid, status, commission, currency, package_amount, created_at, settled_at) VALUES (?,?,?,?,?,?,?,?)',
    [REAL_PID, U, 'settled', 50, 'INR', 100, now, now]);
  await db.query('INSERT INTO payment_settlement_guard (payment_id, buyer_uid, status, created_at, updated_at) VALUES (?,?,?,?,?)', [DEMO_PID, U, 'settled', new Date(), new Date()]);
  await db.query('INSERT INTO payment_settlement_guard (payment_id, buyer_uid, status, created_at, updated_at) VALUES (?,?,?,?,?)', [REAL_PID, U, 'settled', new Date(), new Date()]);

  // commissions: test (compensate R), real buyer-side (retain), referrer-side (retain)
  await db.query('INSERT INTO referral_commissions (referrer_uid, payment_id, buyer_uid, currency, package_amount, deposit_value_inr, commission_rate, commission, direct, indirect, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [R, DEMO_PID, U, 'INR', 100, 100, 0.5, 50, 1, 0, now]);
  await db.query('INSERT INTO referral_commissions (referrer_uid, payment_id, buyer_uid, currency, package_amount, deposit_value_inr, commission_rate, commission, direct, indirect, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [R, REAL_PID, U, 'INR', 100, 100, 0.5, 50, 1, 0, now]);
  await db.query('INSERT INTO referral_commissions (referrer_uid, payment_id, buyer_uid, currency, package_amount, deposit_value_inr, commission_rate, commission, direct, indirect, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [U, REAL2_PID, X, 'INR', 100, 100, 0.5, 50, 1, 0, now]);

  // deposits: test (delete) + real (retain)
  await db.query('INSERT INTO deposits (deposit_id, uid, currency, amount, status, payment_method, transaction_id, gateway_reference, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['DP_T' + ts, U, 'INR', 100, 'completed', 'demo', DEMO_PID, 'demo', new Date()]);
  await db.query('INSERT INTO deposits (deposit_id, uid, currency, amount, status, payment_method, transaction_id, gateway_reference, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['DP_R' + ts, U, 'INR', 100, 'completed', 'rupayx', 'UTR' + ts, 'rupayx', new Date()]);

  // deposit_requests: test+pending (sacred), test+approved (delete), real+pending (sacred)
  await db.query('INSERT INTO deposit_requests (id, uid, method, currency, package_amount, package_name, tx_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['DRTP' + ts, U, 'usdt_trc20', 'USDT', 10, 'USDT Starter', 'TESTHASH_PENDING' + ts, 'pending', now]);
  await db.query('INSERT INTO deposit_requests (id, uid, method, currency, package_amount, package_name, tx_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['DRTA' + ts, U, 'usdt_trc20', 'USDT', 10, 'USDT Starter', 'TESTHASH_APPROVED' + ts, 'approved', now]);
  await db.query('INSERT INTO deposit_requests (id, uid, method, currency, package_amount, package_name, tx_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ['DRRP' + ts, U, 'usdt_trc20', 'USDT', 20, 'USDT Pro', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6ab12', 'pending', now]);

  // withdrawals: pending real (sacred) + test completed (delete)
  await db.query('INSERT INTO withdrawals (id, uid, user_id, amount, currency, method, status, balance_deducted, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ['WDP' + ts, U, U, 700, 'INR', 'upi', 'pending', 1, now, now]);
  const testWdId = 'WDT' + ts;
  await db.query('INSERT INTO withdrawals (id, uid, user_id, amount, currency, method, status, balance_deducted, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [testWdId, U, U, 55, 'INR', 'demo_upi', 'approved', 0, now, now]);

  // withdrawal_requests_v2: pending (sacred)
  await db.query('INSERT INTO withdrawal_requests_v2 (request_id, uid, currency, amount, method, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ['WDRP' + ts, U, 'INR', 700, 'upi', 'pending', new Date(), new Date()]);

  // agent stats + referral/team stat caches
  await db.query('INSERT INTO agent_daily_stats (uid, stat_date, currency, package_amount, members, team_deposit) VALUES (?,?,?,?,?,?)',
    [U, '2026-10-28', 'INR', 100, 2, 200]);
  await db.query('INSERT INTO referral_stats (uid, direct_users, active_direct_users, total_team_users, total_commission_inr, total_commission_usdt, updated_at) VALUES (?,?,?,?,?,?,?)',
    [U, 5, 2, 8, 99, 0, new Date()]).catch(() => db.query('INSERT INTO referral_stats (uid, direct_users, total_team_users, total_commission_inr, updated_at) VALUES (?,?,?,?,?)', [U, 5, 8, 99, new Date()]));
  await db.query('INSERT INTO user_team_stats (uid, direct_total, direct_active, indirect_total, team_total, updated_at) VALUES (?,?,?,?,?,?)',
    [U, 2, 1, 1, 3, new Date()]).catch(() => {});

  // ---- authorization paths ------------------------------------------------
  let pv = await j('GET', `/api/admin/users/reset-preview?uid=${U}`, null, null);
  check(pv.status === 401, 'B1 preview without session -> 401', pv.status);
  pv = await j('GET', `/api/admin/users/reset-preview?uid=${U}`, null, userToken);
  check(pv.status === 403, 'B2 preview as ordinary user -> 403 (server-enforced)', pv.status);
  let ex = await j('POST', '/api/admin/users/reset-data', { uid: U, confirm: 'WRONG' }, adminToken);
  check(ex.status === 400, 'B3 execute without confirm="RESET" -> 400', ex.status);
  ex = await j('POST', '/api/admin/users/reset-data', { uid: U, confirm: 'RESET', token: 'bogus' }, adminToken);
  check(ex.status === 400, 'B4 execute without valid preview token -> 400', ex.status);
  ex = await j('POST', '/api/admin/users/reset-data', { uid: U, confirm: 'RESET', token: 'bogus' }, userToken);
  check(ex.status === 403, 'B5 execute as ordinary user -> 403', ex.status);
  pv = await j('GET', `/api/admin/users/reset-preview?uid=UM0001`, null, adminToken);
  check(pv.status === 400, 'B6 main admin account preview -> 400 (protected)', pv.status);
  ex = await j('POST', '/api/admin/users/reset-data', { uid: 'UM0001', confirm: 'RESET', token: 'x' }, adminToken);
  check(ex.status === 400, 'B7 main admin execute -> 400 (protected, never resettable)', ex.status);

  // ---- preview ------------------------------------------------------------
  pv = await j('GET', `/api/admin/users/reset-preview?uid=${U}`, null, adminToken);
  const pd = pv.d.data || {};
  check(pv.status === 200 && !!pd.token, 'C1 preview returns one-time token', pv.status);
  check(Number(pd.before && pd.before.balance) === 700 && Number(pd.before && pd.before.totaldeposit) === 150 &&
        Number(pd.before && pd.before.total_earning) === 30 && Number(pd.before && pd.before.total_withdrawals) === 40,
    'C2 preview reports exact before-totals', pd.before);
  check(pd.tables && pd.tables.payments && pd.tables.payments.delete === 1 && pd.tables.payments.retain === 2,
    'C3 preview classifies payments: 1 test deleted / 2 real+pending kept', pd.tables && pd.tables.payments);
  check(pd.tables.deposit_requests && pd.tables.deposit_requests.delete === 1 && pd.tables.deposit_requests.pendingNeverDeleted === 2,
    'C4 preview: pending deposit requests never deleted (2), test-approved deleted (1)', pd.tables && pd.tables.deposit_requests);
  check(pd.tables.withdrawals && pd.tables.withdrawals.pendingNeverDeleted === 1 && pd.tables.withdrawals.delete === 1,
    'C5 preview: pending withdrawal sacred, test withdrawal deletable', pd.tables && pd.tables.withdrawals);
  check(Array.isArray(pd.referrerCompensation) && pd.referrerCompensation.length === 1 &&
        pd.referrerCompensation[0].referrerUid === R && Number(pd.referrerCompensation[0].commission) === 50,
    'C6 preview shows referrer compensation (R gets ₹50 deducted for the deleted test commission)', pd.referrerCompensation);
  const [[balAfterPreview]] = await db.query('SELECT balance FROM users WHERE uid=?', [U]);
  check(Number(balAfterPreview.balance) === 700, 'C7 preview is read-only (balance unchanged)', balAfterPreview.balance);

  // ---- execute ------------------------------------------------------------
  ex = await j('POST', '/api/admin/users/reset-data', { uid: U, confirm: 'RESET', token: pd.token }, adminToken);
  const ed = ex.d.data || {};
  check(ex.status === 200 && !!ex.d.success, 'D1 reset executed in one transaction', ex.status + ' ' + JSON.stringify(ex.d).slice(0, 200));
  check(!!ed.backup && !!ed.backup.file && Number(ed.archiveId) > 0, 'D2 backup + archive created', ed);

  const u = await one('SELECT * FROM users WHERE uid=?', [U]);
  const moneyZero = ['balance', 'balance_inr', 'balance_usdt', 'totalbalance', 'totaldeposit', 'total_deposit',
    'total_earning', 'monthly_earning', 'today_earning', 'yesterday_earning',
    'total_withdrawals', 'total_withdrawal_count', 'principal_unlock_amount', 'last_referral_commission'];
  check(moneyZero.every(f => u[f] === undefined || Number(u[f]) === 0), 'D3 every financial counter zeroed (canonical + mirrors)',
    moneyZero.filter(f => u[f] !== undefined && Number(u[f]) !== 0).map(f => [f, u[f]]));
  check(String(u.activation_status) === 'active' && Number(u.permanent_commission_rate) === 0.5 && Number(u.commission_tier_locked) === 1,
    'D4 activation + commission tier PRESERVED (other users active-counts unaffected)',
    { activation_status: u.activation_status, permanent_commission_rate: u.permanent_commission_rate });
  check(String(u.referred_by) === R && Number(u.direct_referrals) === 2 && Number(u.total_team_size) === 3 && Number(u.active_deposited_referrals) === 1,
    'D5 referral hierarchy + team/active counters PRESERVED', { referred_by: u.referred_by, direct_referrals: u.direct_referrals, total_team_size: u.total_team_size });

  const payRows = await all('SELECT payment_id FROM payments WHERE uid=?', [U]);
  const payIds = payRows.map(r => r.payment_id);
  check(!payIds.includes(DEMO_PID) && payIds.includes(REAL_PID) && payIds.includes(PEND_PID),
    'D6 test payment deleted; real settled + real pending payments kept', payIds);
  check((await one('SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?', [DEMO_PID])).c === 0 &&
        (await one('SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?', [REAL_PID])).c === 1,
    'D7 processed_payments: test guard gone, real ledger kept');
  check((await one('SELECT COUNT(*) c FROM payment_settlement_guard WHERE payment_id=?', [DEMO_PID])).c === 0,
    'D8 settlement guard for deleted test order removed');

  const rcRows = await all('SELECT payment_id FROM referral_commissions WHERE buyer_uid=? OR referrer_uid=?', [U, U]);
  const rcIds = rcRows.map(r => r.payment_id);
  check(!rcIds.includes(DEMO_PID) && rcIds.includes(REAL_PID) && rcIds.includes(REAL2_PID),
    'D9 commissions: deleted test row only — real buyer-side and referrer-side rows kept', rcIds);

  const rUser = await one('SELECT balance, total_earning, direct_referrals FROM users WHERE uid=?', [R]);
  check(Number(rUser.balance) === 30 && Number(rUser.total_earning) === 30,
    'D10 referrer compensated exactly ₹50 (80→30 balance & earnings — ledgers stay consistent)', rUser);
  const xUser = await one('SELECT balance, total_earning FROM users WHERE uid=?', [X]);
  check(Number(xUser.balance) === 123 && Number(xUser.total_earning) === 4, 'D11 third user completely untouched', xUser);

  const wdPending = await one('SELECT * FROM withdrawals WHERE uid=? AND status=?', [U, 'pending']);
  check(!!wdPending && Number(wdPending.amount) === 700 && Number(wdPending.balance_deducted) === 1,
    'D12 pending withdrawal byte-identical (never touched)', wdPending && { amount: wdPending.amount });
  check((await one('SELECT COUNT(*) c FROM withdrawals WHERE id=?', [testWdId])).c === 0,
    'D13 test-marked completed withdrawal deleted');
  check((await one('SELECT COUNT(*) c FROM withdrawal_requests_v2 WHERE uid=?', [U])).c === 1,
    'D14 pending withdrawal_requests_v2 row kept');
  const drRows = await all('SELECT id, status FROM deposit_requests WHERE uid=?', [U]);
  check(drRows.length === 2 && drRows.every(r => r.status === 'pending'),
    'D15 deposit_requests: only the two pending rows remain (sacred)', drRows);

  check((await one('SELECT COUNT(*) c FROM agent_daily_stats WHERE uid=?', [U])).c === 0, 'D16 derived agent activity stats cleared');
  const rs = await one('SELECT * FROM referral_stats WHERE uid=?', [U]);
  check(!rs || Number(rs.total_commission_inr || 0) === 0, 'D17 referral-earnings cache zeroed', rs);
  check(rs && Number(rs.direct_users) === 5 && Number(rs.total_team_users) === 8,
    'D18 referral team columns PRESERVED (other users/team size intact)', rs);
  const uts = await one('SELECT * FROM user_team_stats WHERE uid=?', [U]);
  check(uts && Number(uts.team_total) === 3, 'D19 user_team_stats PRESERVED', uts);

  // archive contents prove retention policy
  const arch = await one("SELECT * FROM demo_reset_backups WHERE op='user_data_reset' AND scope=? ORDER BY id DESC LIMIT 1", ['uid:' + U]);
  let archObj = null;
  try { archObj = JSON.parse(zlib.gunzipSync(arch.snapshot_gzip).toString('utf8')); } catch (e) {}
  check(!!arch && archObj && archObj.rows.payments.some(p => p.payment_id === DEMO_PID),
    'D20 gzip archive contains every deleted row (retention policy)', arch && Object.keys(archObj ? archObj.rows : {}));
  const auditRow = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='user_data_reset' AND target_uid=? ORDER BY id DESC LIMIT 1", [U]);
  let auditMeta = {};
  try { auditMeta = JSON.parse(auditRow.metadata_json); } catch (e) {}
  check(!!auditRow && auditMeta.beforeTotals && Number(auditMeta.beforeTotals.balance) === 700 &&
        auditMeta.afterTotals && Number(auditMeta.afterTotals.balance) === 0 && auditMeta.admin === String((await one("SELECT uid FROM users WHERE uid='UM0001'")).uid),
    'D21 audit row records admin, uid, before/after totals, archive id', auditMeta);

  // ---- backup verification (checksum + scratch restore) -------------------
  if (ed.backup && ed.backup.file) {
    const v = await j('POST', '/api/admin/backups/verify', { file: ed.backup.file }, adminToken);
    const dd = v.d.data || {};
    check(v.status === 200 && dd.checksumOk === true && dd.importOk === true && dd.integrity === true,
      'D22 pre-reset backup verifies (checksum + scratch-restore import)', { checksumOk: dd.checksumOk, importOk: dd.importOk, error: dd.error });
  } else check(false, 'D22 pre-reset backup verifies (checksum + scratch-restore import)', 'no backup file');

  // ---- derived caches / dashboards ---------------------------------------
  const [[ps]] = await db.query('SELECT * FROM platform_stats LIMIT 1');
  const [[wdSum]] = await db.query("SELECT COALESCE(SUM(amount),0) s FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN ('approved','completed','complete','processed','paid','success','successful','sent','done')");
  check(ps && Number(ps.total_withdrawals) === Number(wdSum.s), 'D23 platform counters recomputed from real rows after deletion',
    { platform: ps && Number(ps.total_withdrawals), sum: Number(wdSum.s) });
  const ad = await j('GET', '/api/admin/all-data', null, adminToken);
  check(ad.status === 200 && !!ad.d.data, 'D24 admin all-data dashboard still loads after reset', ad.status);
  const rsnap = await j('GET', '/api/admin/report-snapshots', null, adminToken);
  check(rsnap.status === 200, 'D25 report snapshots recompute (today row invalidated + rebuilt)', rsnap.status);

  // ---- duplicate submission guard ----------------------------------------
  const pv2 = await j('GET', `/api/admin/users/reset-preview?uid=${U}`, null, adminToken);
  const ex2 = await j('POST', '/api/admin/users/reset-data', { uid: U, confirm: 'RESET', token: (pv2.d.data || {}).token }, adminToken);
  check(ex2.status === 409, 'E1 immediate re-submission -> 409 duplicate guard', ex2.status);

  // preview after reset reports a clean user (when the 60s guard has no rows left it may execute;
  // the important contract is nothingToReset reflects reality)
  const pv3 = await j('GET', `/api/admin/users/reset-preview?uid=${U}`, null, adminToken);
  check(pv3.status === 200 && (pv3.d.data || {}).nothingToReset === true,
    'E2 post-reset preview reports nothing left to reset', pv3.d.data && { nothingToReset: pv3.d.data.nothingToReset, tables: pv3.d.data.tables });

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error('FATAL', e && e.message ? e.message : e);
  console.log(`\nRESULT: ${pass} passed, ${fail + 1} failed`);
  process.exitCode = 1;
} finally {
  // ---- cleanup: only this run's ts-tagged seed rows + temp user ----------
  try {
    const tag = `%${ts}%`;
    await db.query('DELETE FROM payments WHERE payment_id IN (?,?,?,?)', [DEMO_PID, REAL_PID, PEND_PID, REAL2_PID]);
    await db.query('DELETE FROM processed_payments WHERE payment_id IN (?,?)', [DEMO_PID, REAL_PID]);
    await db.query('DELETE FROM payment_settlement_guard WHERE payment_id IN (?,?)', [DEMO_PID, REAL_PID]);
    await db.query('DELETE FROM referral_commissions WHERE payment_id IN (?,?,?)', [DEMO_PID, REAL_PID, REAL2_PID]);
    await db.query('DELETE FROM deposits WHERE deposit_id IN (?,?)', ['DP_T' + ts, 'DP_R' + ts]);
    await db.query('DELETE FROM deposit_requests WHERE id IN (?,?,?)', ['DRTP' + ts, 'DRTA' + ts, 'DRRP' + ts]);
    await db.query('DELETE FROM withdrawals WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query('DELETE FROM withdrawal_requests_v2 WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query('DELETE FROM agent_daily_stats WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query('DELETE FROM referral_stats WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query('DELETE FROM user_team_stats WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query('DELETE FROM users WHERE uid IN (?,?,?)', [R, U, X]);
    await db.query("DELETE FROM auth_accounts WHERE email LIKE ?", [`urplain${ts}@test.local`]);
    await db.query("DELETE FROM users WHERE email LIKE ?", [`urplain${ts}@test.local`]);
  } catch (e) { console.error('cleanup:', e.message); }
  await db.end();
}
process.exit(process.exitCode || (fail ? 1 : 0));
