// Issue 6 — targeted live-DB cleanup (earningpay_local), transactional + verified.
//
// 1. Guard: a PRE-ISSUE6 backup must exist in backups/.
// 2. Delete the referral-test user U46986M and EVERY dependent row across all
//    tables (admin_action_ledger_v2 rows are intentionally kept — they are the
//    audit trail of what admins did during the test session).
// 3. Targeted admin test-value reset: admin's balance=100 came from the 50%
//    referral commission that settleSuccessfulPayment credited for the test
//    user's PAYPAL_DEMO_1791798297577 payment — that path writes no ledger
//    row (the gap Issue 6 flagged). Reset the commission-derived fields to 0
//    and record a proper adjust_balance_minus ledger entry this time.
//    Admin's own demo payment (PAYPAL_DEMO_1791798200198, totaldeposit=100)
//    is a settled payment record and is kept.
// 4. Verify every dependency count is 0 and every admin field is as expected.
import mysql from 'mysql2/promise';
import fs from 'fs';

const TEST_UID = 'U46986M';
const TEST_EMAIL = 'russiaofficial.in1@gmail.com';
const ADMIN = 'UM0001';
const PAYMENT = 'PAYPAL_DEMO_1791798297577';

const backups = fs.readdirSync('backups').filter(f => /PRE-ISSUE6.*\.sql\.gz$/.test(f)).sort();
if (!backups.length) { console.error('ABORT: no PRE-ISSUE6 backup found in backups/'); process.exit(1); }
console.log('backup guard OK:', backups[backups.length - 1]);

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true, multipleStatements: false });
const count = async (sql, p = []) => { const [r] = await db.query(sql, p); return Number(Object.values(r[0])[0]); };

const DEPS = [
  ['users', `SELECT COUNT(*) c FROM users WHERE uid=?`, [TEST_UID]],
  ['auth_accounts', `SELECT COUNT(*) c FROM auth_accounts WHERE email=?`, [TEST_EMAIL]],
  ['auth_sessions', `SELECT COUNT(*) c FROM auth_sessions WHERE uid=?`, [TEST_UID]],
  ['password_reset_tokens', `SELECT COUNT(*) c FROM password_reset_tokens WHERE uid=?`, [TEST_UID]],
  ['payments', `SELECT COUNT(*) c FROM payments WHERE uid=?`, [TEST_UID]],
  ['processed_payments', `SELECT COUNT(*) c FROM processed_payments WHERE buyer_uid=?`, [TEST_UID]],
  ['deposits', `SELECT COUNT(*) c FROM deposits WHERE uid=?`, [TEST_UID]],
  ['company_settlements', `SELECT COUNT(*) c FROM company_settlements WHERE buyer_uid=?`, [TEST_UID]],
  ['referral_commissions', `SELECT COUNT(*) c FROM referral_commissions WHERE buyer_uid=? OR referrer_uid=?`, [TEST_UID, TEST_UID]],
  ['course_email_logs', `SELECT COUNT(*) c FROM course_email_logs WHERE uid=?`, [TEST_UID]],
  ['user_team_stats', `SELECT COUNT(*) c FROM user_team_stats WHERE uid=?`, [TEST_UID]],
  ['referral_stats', `SELECT COUNT(*) c FROM referral_stats WHERE uid=?`, [TEST_UID]],
  ['agent_applications', `SELECT COUNT(*) c FROM agent_applications WHERE uid=? OR user_id=?`, [TEST_UID, TEST_UID]],
  ['agent_requests', `SELECT COUNT(*) c FROM agent_requests WHERE uid=? OR user_id=?`, [TEST_UID, TEST_UID]],
  ['agent_daily_stats', `SELECT COUNT(*) c FROM agent_daily_stats WHERE uid=?`, [TEST_UID]],
  ['notifications', `SELECT COUNT(*) c FROM notifications WHERE user_id=?`, [TEST_UID]],
  ['withdrawals', `SELECT COUNT(*) c FROM withdrawals WHERE uid=? OR user_id=?`, [TEST_UID, TEST_UID]],
  ['withdrawal_requests_v2', `SELECT COUNT(*) c FROM withdrawal_requests_v2 WHERE uid=?`, [TEST_UID]]
];

const before = {};
for (const [name, sql, p] of DEPS) before[name] = await count(sql, p);
console.log('BEFORE dep counts:', JSON.stringify(before));

const [[adm]] = await db.query('SELECT balance, balance_usdt, total_earning, monthly_earning, totaldeposit FROM users WHERE uid=?', [ADMIN]);
if (!adm) { console.error('ABORT: admin not found'); process.exit(1); }
console.log('admin before:', JSON.stringify(adm));
if (Number(adm.balance) !== 100) { console.error('ABORT: admin balance is ' + adm.balance + ', expected the traced 100 test commission'); process.exit(1); }

await db.beginTransaction();
try {
  await db.query('DELETE FROM course_email_logs WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM company_settlements WHERE buyer_uid=?', [TEST_UID]);
  await db.query('DELETE FROM referral_commissions WHERE buyer_uid=? OR referrer_uid=?', [TEST_UID, TEST_UID]);
  await db.query('DELETE FROM payments WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM processed_payments WHERE buyer_uid=?', [TEST_UID]);
  await db.query('DELETE FROM deposits WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM user_team_stats WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM referral_stats WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM agent_applications WHERE uid=? OR user_id=?', [TEST_UID, TEST_UID]);
  await db.query('DELETE FROM agent_requests WHERE uid=? OR user_id=?', [TEST_UID, TEST_UID]);
  await db.query('DELETE FROM agent_daily_stats WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM notifications WHERE user_id=?', [TEST_UID]);
  await db.query('DELETE FROM withdrawals WHERE uid=? OR user_id=?', [TEST_UID, TEST_UID]);
  await db.query('DELETE FROM withdrawal_requests_v2 WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM auth_sessions WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM password_reset_tokens WHERE uid=?', [TEST_UID]);
  await db.query('DELETE FROM auth_accounts WHERE email=?', [TEST_EMAIL]);
  const [delUser] = await db.query('DELETE FROM users WHERE uid=?', [TEST_UID]);
  console.log('users deleted:', delUser.affectedRows);

  // Targeted admin reset — commission-derived test values only.
  const [rst] = await db.query(
    `UPDATE users SET balance=0, balance_inr=0, totalbalance=0, totalBalance=0, balance_usdt=0,
       total_earning=0, monthly_earning=0, today_earning=0,
       last_referral_commission=0, last_referral_payment_id=NULL
     WHERE uid=?`, [ADMIN]);
  console.log('admin reset rows:', rst.affectedRows);

  // Audit rows: standard type for the balance reset + an explicit cleanup record.
  await db.query(
    'INSERT INTO admin_action_ledger_v2 (admin_uid, action, target_uid, reference_id, amount, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)',
    [ADMIN, 'adjust_balance_minus', ADMIN, PAYMENT, 100,
      JSON.stringify({ field: 'balance', action: 'minus', previousInr: 100, newInr: 0, currency: 'INR',
        reason: 'Issue 6 cleanup: 50% referral commission credited by settleSuccessfulPayment for test payment ' + PAYMENT + ' (source payment and buyer deleted in the same transaction)' }).slice(0, 6000),
      new Date()]);
  await db.query(
    'INSERT INTO admin_action_ledger_v2 (admin_uid, action, target_uid, reference_id, amount, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)',
    [ADMIN, 'test_user_cleanup', TEST_UID, PAYMENT, null,
      JSON.stringify({ removedUid: TEST_UID, removedEmail: TEST_EMAIL,
        reason: 'Issue 6: verified referral-test user deletion with all dependent rows; audit ledger rows for this uid intentionally kept as the audit trail',
        backup: backups[backups.length - 1] }).slice(0, 6000),
      new Date()]);

  await db.commit();
  console.log('COMMIT OK');
} catch (e) {
  await db.rollback();
  console.error('FAILED, rolled back:', e.message);
  process.exit(1);
}

// ---- Verification ----
let failed = 0;
const check = (ok, label, detail) => { console.log((ok ? 'PASS' : 'FAIL') + ' | ' + label + (detail !== undefined ? ' | ' + JSON.stringify(detail) : '')); if (!ok) failed++; };

for (const [name, sql, p] of DEPS) {
  const n = await count(sql, p);
  check(n === 0, 'no ' + name + ' rows remain for the test user', n);
}
const users = await count('SELECT COUNT(*) c FROM users', []);
check(users === 1, 'exactly one user remains (admin)', users);
const auths = await count('SELECT COUNT(*) c FROM auth_accounts', []);
check(auths === 1, 'exactly one auth account remains (admin)', auths);

const [[a]] = await db.query('SELECT balance, balance_inr, totalbalance, totalBalance, balance_usdt, total_earning, monthly_earning, today_earning, last_referral_commission, last_referral_payment_id, totaldeposit, total_deposit, total_usdt_deposit FROM users WHERE uid=?', [ADMIN]);
check(Number(a.balance) === 0 && Number(a.balance_inr) === 0 && Number(a.totalbalance) === 0 && Number(a.totalBalance) === 0 && Number(a.balance_usdt) === 0,
  'admin balance family reset to 0 (incl. camel mirror)', a);
check(Number(a.total_earning) === 0 && Number(a.monthly_earning) === 0 && Number(a.today_earning) === 0 && Number(a.last_referral_commission) === 0 && a.last_referral_payment_id == null,
  'admin commission-earning fields reset to 0, dangling payment ref cleared', { te: a.total_earning, me: a.monthly_earning, lc: a.last_referral_commission, pid: a.last_referral_payment_id });
check(Number(a.totaldeposit) === 100 && Number(a.total_deposit) === 100,
  "admin's own settled deposit record kept (totaldeposit=100)", { td: a.totaldeposit });

const [[pay]] = await db.query('SELECT COUNT(*) c FROM payments', []);
const [[pp]] = await db.query('SELECT COUNT(*) c FROM processed_payments', []);
check(Number(pay.c) === 1 && Number(pp.c) === 1, "only the admin's own payment rows remain", { payments: pay.c, processed: pp.c });

const [[led]] = await db.query('SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE action IN (?,?)', ['adjust_balance_minus', 'test_user_cleanup']);
check(Number(led.c) >= 2, 'audit ledger records the reset + cleanup', led.c);
const [[kept]] = await db.query('SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE target_uid=?', [TEST_UID]);
check(Number(kept.c) > 0, 'prior audit rows for the test uid kept as audit trail', kept.c);

const [[ps]] = await db.query('SELECT active_users FROM platform_stats', []).catch(() => [[{ active_users: '(table read failed)' }]]);
console.log('platform_stats stored active_users (read path refreshes on next platformStats read):', ps.active_users);

await db.end();
console.log(failed ? `\n=== ${failed} CHECK(S) FAILED ===` : '\n=== ISSUE 6 CLEANUP: ALL CHECKS PASSED ===');
process.exit(failed ? 1 : 0);
