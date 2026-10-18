// Owner-authorized cleanup (2026-10): remove the ADMIN's clearly-labeled
// DEMO transaction set (PAYPAL_DEMO_*) from earningpay_local and reset the
// demo financial values to zero. Backup verified BEFORE this ran
// (/tmp/ep_backup_20261018_092817.sql.gz, restored 1:1 into
// earningpay_restore_verify). Audit/security history (admin_action_ledger_v2)
// is NEVER touched. Admin credentials/auth_id/permissions are NEVER touched.
import mysql from 'mysql2/promise';
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local' });
try {
  await db.beginTransaction();
  let deleted = 0;
  // Explicit per-table predicates (company_settlements has NO transaction_id).
  const DEMO_WHERE = {
    payments: "payment_id LIKE 'PAYPAL\\_DEMO\\_%' OR transaction_id LIKE 'PAYPAL\\_DEMO\\_%'",
    company_settlements: "payment_id LIKE 'PAYPAL\\_DEMO\\_%'",
    processed_payments: "payment_id LIKE 'PAYPAL\\_DEMO\\_%'",
    course_email_logs: "payment_id LIKE 'PAYPAL\\_DEMO\\_%'"
  };
  for (const [t, where] of Object.entries(DEMO_WHERE)) {
    const [r] = await db.query(`DELETE FROM ${t} WHERE ${where}`);
    deleted += r.affectedRows;
    console.log(`${t}: deleted ${r.affectedRows} demo row(s)`);
  }
  // Reset the admin's DEMO financial/activation values (columns filtered to
  // what actually exists; auth/identity columns are never in this list).
  const [cols] = await db.query("SELECT column_name c FROM information_schema.columns WHERE table_schema='earningpay_local' AND table_name='users'");
  const has = new Set(cols.map(x => x.c));
  const set = [], vals = [];
  const put = (c, v) => { if (has.has(c)) { set.push(`\`${c}\`=?`); vals.push(v); } };
  put('totaldeposit', 0); put('total_deposit', 0); put('total_usdt_deposit', 0);
  put('totalDeposit', 0);
  put('activation_status', 'inactive'); put('activationStatus', 'inactive');
  put('activation_currency', null); put('activationCurrency', null);
  put('activation_package', null); put('activationPackage', null);
  put('isDeposited', 0);
  put('lastPaymentId', null); put('last_payment_id', null);
  if (set.length) {
    const [u] = await db.query(`UPDATE users SET ${set.join(',')} WHERE uid='UM0001'`, vals);
    console.log(`users(UM0001): demo financial fields reset (${u.affectedRows} row)`);
  }
  // platform_stats aggregates are already at zero; leave the table as-is.
  await db.commit();
  console.log('TOTAL demo rows deleted:', deleted);
} catch (e) { await db.rollback(); console.error('CLEANUP FAILED, rolled back:', e.message); process.exitCode = 1; }
finally { await db.end(); }