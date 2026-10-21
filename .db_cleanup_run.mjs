// SAFE DATABASE CLEANUP — running app DB (earningpay_local), owner-authorized.
// Scope (owner brief section 3): preserve Admin account + login + gateway
// config + ALL withdrawal records/fields (protected area); clear the admin's
// resettable business values (same column families the app's own demo-reset
// zeroes) and delete conclusively-demo records (PAYPAL_DEMO_* payments,
// MD_* admin manual deposits). Everything else untouched. One transaction.
import mysql from 'mysql2/promise';
const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'earningpay_local',
  decimalNumbers: true
});
const ADMIN = 'UM0001';
const col = async (t, c) => { const [r] = await db.query(`SHOW COLUMNS FROM \`${t}\` LIKE ?`, [c]); return r.length > 0; };
const count = async (t, where = '', p = []) => { const [[r]] = await db.query(`SELECT COUNT(*) c FROM \`${t}\` ${where}`, p); return Number(r.c); };

// Snapshot protected rows BEFORE (must be byte-identical AFTER)
const wdBefore = await count('withdrawals');
const [wdRowsBefore] = await db.query('SELECT id, amount, status, balance_deducted, net_amount FROM withdrawals');
const adminBefore = await count('users', 'WHERE uid=?', [ADMIN]);
const ledgerBefore = await count('admin_action_ledger_v2');

// Column families mirrored from sarver.js DEMO_RESET_USER_COLUMNS (wallets,
// referral, stats) — intersected with the LIVE schema, withdrawal columns
// (total_withdrawals, withdrawal_last_debit_inr) deliberately EXCLUDED.
const ZERO = ['balance', 'balance_inr', 'balance_usdt', 'usdt_balance', 'usdtBalance',
  'totalbalance', 'totalBalance', 'totaldeposit', 'total_deposit', 'total_usdt_deposit',
  'activation_package', 'activationPackage', 'activation_package_amount', 'activationPackageAmount',
  'permanent_commission_rate', 'permanentCommissionRate', 'commissionRate', 'commission_rate',
  'commissionTierLocked', 'commission_tier_locked',
  'last_referral_commission', 'last_referral_commission_rate',
  'total_earning', 'totalEarning', 'monthly_earning', 'monthlyEarning',
  'today_earning', 'todayEarning', 'yesterday_earning', 'yesterdayEarning'];
const TEXT = { activation_currency: '', activationCurrency: '', activation_package_name: '', activationPackageName: '',
  lastPaymentId: '', last_payment_id: '', lastTransactionId: '', last_transaction_id: '', last_referral_payment_id: '' };
const STATUS = { activation_status: 'inactive', activationStatus: 'inactive', isDeposited: 0, isdeposited: 0 };

const sets = [], params = [];
for (const c of ZERO) if (await col('users', c)) { sets.push(`\`${c}\`=0`); }
for (const [c, v] of Object.entries(TEXT)) if (await col('users', c)) { sets.push(`\`${c}\`=?`); params.push(v); }
for (const [c, v] of Object.entries(STATUS)) if (await col('users', c)) { sets.push(`\`${c}\`=?`); params.push(v); }
console.log('ZERO_COLUMNS ' + sets.length);

await db.query('START TRANSACTION');
try {
  const [u] = await db.query(`UPDATE users SET ${sets.join(', ')} WHERE uid=?`, [...params, ADMIN]);
  console.log('AFFECTED users=' + u.affectedRows);

  const [p1] = await db.query("DELETE FROM payments WHERE payment_id LIKE 'PAYPAL\\_DEMO\\_%' AND uid=?", [ADMIN]);
  const [p2] = await db.query("DELETE FROM processed_payments WHERE payment_id LIKE 'PAYPAL\\_DEMO\\_%' AND buyer_uid=?", [ADMIN]);
  const [p3] = await db.query("DELETE FROM manual_deposits WHERE id LIKE 'MD\\_%' AND uid=?", [ADMIN]);
  console.log('AFFECTED payments=' + p1.affectedRows + ' processed_payments=' + p2.affectedRows + ' manual_deposits=' + p3.affectedRows);

  await db.query('COMMIT');
  console.log('COMMIT_OK');
} catch (e) {
  await db.query('ROLLBACK');
  console.log('ROLLBACK ' + e.message);
  process.exit(1);
}

// ---- verification: protected rows byte-identical, cleanup applied ----
const wdAfter = await count('withdrawals');
const [wdRowsAfter] = await db.query('SELECT id, amount, status, balance_deducted, net_amount FROM withdrawals');
const adminAfter = await count('users', 'WHERE uid=?', [ADMIN]);
const ledgerAfter = await count('admin_action_ledger_v2');
const same = JSON.stringify(wdRowsBefore) === JSON.stringify(wdRowsAfter);
console.log('PROTECTED withdrawals_rows_identical=' + same + ' count ' + wdBefore + '->' + wdAfter);
console.log('PROTECTED admin_row_present=' + (adminBefore === 1 && adminAfter === 1));
console.log('PROTECTED audit_ledger ' + ledgerBefore + '->' + ledgerAfter + ' (untouched=' + (ledgerBefore === ledgerAfter) + ')');
console.log('COUNTS payments=' + await count('payments') + ' processed_payments=' + await count('processed_payments') + ' manual_deposits=' + await count('manual_deposits'));
const [ru] = await db.query('SELECT balance, totalbalance, totaldeposit, activation_status FROM users WHERE uid=?', [ADMIN]);
console.log('ADMIN_VALUES ' + JSON.stringify(ru[0]));
await db.end();
