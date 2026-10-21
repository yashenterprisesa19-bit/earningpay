// Read-only: identify the leftover payments/deposits rows as test vs real.
// Prints identifiers/status/source only — no emails, tokens, or PII.
import mysql from 'mysql2/promise';
const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'earningpay_local',
  decimalNumbers: true
});
const show = async (label, sql) => {
  try { const [r] = await db.query(sql); console.log(label + ' ' + JSON.stringify(r.map(x => x))); }
  catch (e) { console.log(label + ' ERR ' + e.message); }
};
await show('PAYMENTS', "SELECT payment_id, uid, currency, package_amount, status, gateway_reference, settled_at FROM payments");
await show('PROCESSED_PAYMENTS', "SELECT payment_id, buyer_uid, status FROM processed_payments");
await show('MANUAL_DEPOSITS', "SELECT id, uid, amount, status FROM manual_deposits");
await show('WITHDRAWALS_PROTECTED', "SELECT id, uid, amount, status FROM withdrawals");
await db.end();
