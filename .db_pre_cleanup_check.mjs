// Read-only pre-cleanup checks (protected-area safety):
// 1) full column shape of the protected withdrawal row (values redacted to
//    booleans/numbers — no addresses or identifiers beyond the row id prefix)
// 2) referral/activity table presence + counts for the admin uid
// 3) confirm payments rows are demo-only (payment_id prefixes)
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
const count = async (t, where = '', p = []) => { try { const [[r]] = await db.query(`SELECT COUNT(*) c FROM \`${t}\` ${where}`, p); return Number(r.c); } catch (e) { return 'ERR:' + e.message.slice(0, 60); } };

// 1) protected withdrawal row shape
const [wcols] = await db.query('SHOW COLUMNS FROM withdrawals');
console.log('WITHDRAWALS_COLUMNS ' + wcols.map(c => c.Field).join(','));
const [wrows] = await db.query('SELECT * FROM withdrawals');
wrows.forEach(r => {
  const o = {};
  for (const k of Object.keys(r)) {
    const v = r[k];
    o[k] = (v === null) ? null : (typeof v === 'string' ? '<str len ' + v.length + '>' : v);
  }
  console.log('WITHDRAWAL_ROW ' + JSON.stringify(o));
});

// 2) referral/activity tables
for (const t of ['referral_stats', 'user_team_stats', 'agent_daily_stats', 'spin_history', 'notifications', 'support_tickets', 'premium_memberships', 'payment_settlement_guard', 'deposits', 'deposit_requests']) {
  console.log(`TALLY ${t} total=${await count(t)} admin=${await count(t, 'WHERE uid=?', [ADMIN])}`);
}

// 3) payments rows: prefixes only
const [p] = await db.query('SELECT payment_id FROM payments');
console.log('PAYMENT_ID_PREFIXES ' + JSON.stringify(p.map(x => String(x.payment_id).replace(/\d+/g, '<ts>'))));
await db.end();
