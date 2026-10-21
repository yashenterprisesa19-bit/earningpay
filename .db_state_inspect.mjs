// Read-only inspection of the RUNNING app database (earningpay_local),
// mirroring sarver.js's pool defaults. Prints counts/booleans only —
// never emails, hashes, tokens, or other credentials.
import mysql from 'mysql2/promise';
const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'earningpay_local',
  decimalNumbers: true
});
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const count = async (t) => { try { const r = await one(`SELECT COUNT(*) c FROM \`${t}\``); return Number(r.c); } catch (e) { return -1; } };

console.log('DB:', process.env.DB_NAME || 'earningpay_local');
for (const t of ['users', 'auth_sessions', 'payments', 'withdrawals', 'withdrawal_requests_v2', 'referral_commissions', 'processed_payments', 'manual_deposits', 'deposit_requests', 'demo_users', 'admin_action_ledger_v2']) {
  console.log(`COUNT ${t} = ${await count(t)}`);
}
// Admin user's business values (column presence checked first; booleans/numbers only)
const [ucols] = await db.query('SHOW COLUMNS FROM users');
const names = new Set(ucols.map(c => c.Field));
const want = ['balance', 'totalbalance', 'totaldeposit', 'total_earning', 'totalEarning', 'today_earning', 'monthly_earning', 'activation_status', 'activation_package', 'referred_by', 'referral_code', 'total_withdrawals', 'withdrawal_last_debit_inr', 'total_team', 'role', 'is_admin'];
const present = want.filter(c => names.has(c));
const [arows] = await db.query('SELECT ' + present.map(c => `\`${c}\``).join(',') + ' FROM users LIMIT 3');
console.log('USERS_ROWS=' + arows.length);
arows.forEach((r, i) => {
  const o = {};
  for (const c of present) o[c] = (c === 'role' || c === 'activation_status') ? String(r[c]) : Number(r[c] || 0) || r[c];
  console.log('USER[' + i + '] ' + JSON.stringify(o));
});
// Withdrawal records: counts + status breakdown only (protected area — read-only)
try {
  const [w] = await db.query('SELECT status, COUNT(*) c FROM withdrawals GROUP BY status');
  console.log('WITHDRAWALS_BY_STATUS ' + JSON.stringify(w.map(x => ({ status: String(x.status), c: Number(x.c) }))));
} catch (e) { console.log('WITHDRAWALS_BY_STATUS unavailable'); }
try {
  const [w2] = await db.query('SELECT status, COUNT(*) c FROM withdrawal_requests_v2 GROUP BY status');
  console.log('WRV2_BY_STATUS ' + JSON.stringify(w2.map(x => ({ status: String(x.status), c: Number(x.c) }))));
} catch (e) { console.log('WRV2_BY_STATUS unavailable'); }
await db.end();
