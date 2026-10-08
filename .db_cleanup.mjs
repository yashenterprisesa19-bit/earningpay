// DB cleanup: keep only the UM0001 admin user and everything tied to it;
// delete all other users plus their dependent records (auth, sessions,
// deposits/payments, withdrawals, commissions, notifications, team stats,
// agent applications, course email logs). Transactional + verified counts.
import mysql from 'mysql2/promise';

const KEEP = 'UM0001';
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true });

async function count(sql, p = []) { const [r] = await db.query(sql, p); return Number(Object.values(r[0])[0]); }

const before = {};
for (const t of ['users', 'auth_accounts', 'auth_sessions', 'agent_applications', 'course_email_logs',
  'notifications', 'withdrawals', 'user_team_stats', 'payments', 'processed_payments',
  'company_settlements', 'referral_commissions']) {
  before[t] = await count(`SELECT COUNT(*) FROM ??`, [t]);
}
console.log('BEFORE:', JSON.stringify(before));

const [[admin]] = await db.query('SELECT uid FROM users WHERE uid=?', [KEEP]);
if (!admin) { console.error('ABORT: UM0001 not found'); process.exit(1); }

const [delUsers] = await db.query('SELECT uid, email FROM users WHERE uid != ?', [KEEP]);
const emails = delUsers.map(u => u.email).filter(Boolean);
console.log('users to delete:', delUsers.length, '| emails:', emails.length);

await db.beginTransaction();
try {
  if (emails.length) {
    await db.query('DELETE FROM auth_accounts WHERE email IN (?)', [emails]);
  }
  await db.query("DELETE FROM auth_accounts WHERE email LIKE 'epadmin%@test.local'"); // orphan test accounts
  await db.query('DELETE FROM auth_sessions WHERE uid != ?', [KEEP]);
  await db.query('DELETE FROM agent_applications WHERE uid != ?', [KEEP]);
  await db.query('DELETE FROM course_email_logs WHERE uid != ?', [KEEP]);
  await db.query('DELETE FROM notifications WHERE user_id != ?', [KEEP]);
  await db.query('DELETE FROM withdrawals WHERE uid != ?', [KEEP]);
  await db.query('DELETE FROM user_team_stats WHERE uid != ?', [KEEP]);
  // Rows referencing a deleted user on ANY side are removed; NULL sides are
  // treated as "kept" so an UM0001-owned row with an empty referrer survives.
  await db.query("DELETE FROM payments WHERE NOT (COALESCE(uid,?)=? AND COALESCE(referrer_uid,?)=?)", [KEEP, KEEP, KEEP, KEEP]);
  await db.query("DELETE FROM processed_payments WHERE NOT COALESCE(buyer_uid,?)=?", [KEEP, KEEP]);
  await db.query("DELETE FROM company_settlements WHERE NOT COALESCE(buyer_uid,?)=?", [KEEP, KEEP]);
  await db.query("DELETE FROM referral_commissions WHERE NOT (COALESCE(referrer_uid,?)=? AND COALESCE(buyer_uid,?)=?)", [KEEP, KEEP, KEEP, KEEP]);
  await db.query('DELETE FROM users WHERE uid != ?', [KEEP]);
  await db.commit();
} catch (e) {
  await db.rollback();
  console.error('CLEANUP FAILED, rolled back:', e.message);
  process.exit(1);
}

// Repair balance/deposit mirrors on surviving rows (written by code paths
// that predate the mirror-sync fix). `balance` / `totaldeposit` are the
// authoritative values; the USDT mirrors are only overwritten when they do
// not hold more than the authoritative value (money parked in USDT columns
// is never destroyed).
const [rep1] = await db.query('UPDATE users SET balance_inr = balance WHERE balance_inr IS NULL OR balance_inr <> balance');
const [rep2] = await db.query('UPDATE users SET totalbalance = balance WHERE totalbalance IS NULL OR totalbalance <> balance');
const [rep3] = await db.query('UPDATE users SET balance_usdt = ROUND(balance / 100, 4) WHERE (balance_usdt IS NULL OR balance_usdt <> ROUND(balance / 100, 4)) AND (COALESCE(balance_usdt,0) + COALESCE(usdt_balance,0)) * 100 <= balance');
const [rep4] = await db.query('UPDATE users SET total_deposit = totaldeposit WHERE total_deposit IS NULL OR total_deposit <> totaldeposit');
const [rep5] = await db.query('UPDATE users SET total_usdt_deposit = ROUND(totaldeposit / 100, 4) WHERE (total_usdt_deposit IS NULL OR total_usdt_deposit <> ROUND(totaldeposit / 100, 4)) AND COALESCE(total_usdt_deposit,0) * 100 <= totaldeposit');
console.log('mirror repair rows:', { balance_inr: rep1.affectedRows, totalbalance: rep2.affectedRows, balance_usdt: rep3.affectedRows, total_deposit: rep4.affectedRows, total_usdt_deposit: rep5.affectedRows });

// Recompute platform_stats with the same rules refreshPlatformCounters uses.
const [users] = await db.query('SELECT * FROM users');
const activeUsers = users.filter(u =>
  Number(u.totaldeposit) > 0 || u.isDeposited === 1 || u.isDeposited === true ||
  String(u.activation_status || '').toLowerCase() === 'active').length;
const [wr] = await db.query("SELECT COALESCE(SUM(amount),0) AS totalAmount, COUNT(*) AS cnt FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN ('completed','paid','approved')");
const [psCols] = await db.query('SHOW COLUMNS FROM platform_stats');
const psNames = psCols.map(c => c.Field);
const sets = [], vals = [];
if (psNames.includes('active_users')) { sets.push('`active_users`=?'); vals.push(activeUsers); }
if (psNames.includes('activeUsers')) { sets.push('`activeUsers`=?'); vals.push(activeUsers); }
if (psNames.includes('total_withdrawals')) { sets.push('`total_withdrawals`=?'); vals.push(Number(wr[0].totalAmount)); }
if (psNames.includes('totalWithdrawals')) { sets.push('`totalWithdrawals`=?'); vals.push(Number(wr[0].totalAmount)); }
if (psNames.includes('total_withdrawal_count')) { sets.push('`total_withdrawal_count`=?'); vals.push(Number(wr[0].cnt)); }
if (psNames.includes('totalWithdrawalCount')) { sets.push('`totalWithdrawalCount`=?'); vals.push(Number(wr[0].cnt)); }
if (sets.length) { await db.query(`UPDATE platform_stats SET ${sets.join(',')}`, vals); }
console.log('platform_stats recomputed:', { activeUsers, totalWithdrawals: Number(wr[0].totalAmount), withdrawalCount: Number(wr[0].cnt) });

const after = {};
for (const t of Object.keys(before)) after[t] = await count(`SELECT COUNT(*) FROM ??`, [t]);
console.log('AFTER:', JSON.stringify(after));
const [[keep]] = await db.query('SELECT uid,name,balance,totaldeposit FROM users WHERE uid=?', [KEEP]);
console.log('KEPT:', JSON.stringify(keep));
const keptSessions = await count('SELECT COUNT(*) FROM auth_sessions WHERE uid=?', [KEEP]);
const keptTeamStats = await count('SELECT COUNT(*) FROM user_team_stats WHERE uid=?', [KEEP]);
const expected = { users: 1, auth_sessions: keptSessions, user_team_stats: keptTeamStats };
const bad = Object.entries(after).filter(([t, n]) => n !== (t in expected ? expected[t] : 0));
if (bad.length) { console.error('UNEXPECTED REMAINING ROWS:', JSON.stringify(bad)); process.exit(1); }
console.log('CLEANUP_OK');
await db.end();
