// Read-only: inspect user_team_stats + notifications shapes (admin row) to
// decide zero-vs-delete; prints column names and non-PII values only.
import mysql from 'mysql2/promise';
const db = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'earningpay_local',
  decimalNumbers: true
});
for (const t of ['user_team_stats', 'notifications']) {
  const [cols] = await db.query(`SHOW COLUMNS FROM \`${t}\``);
  console.log(t.toUpperCase() + '_COLS ' + cols.map(c => c.Field).join(','));
  const [rows] = await db.query(`SELECT * FROM \`${t}\` LIMIT 5`);
  rows.forEach((r, i) => {
    const o = {};
    for (const k of Object.keys(r)) {
      const v = r[k];
      if (v === null) o[k] = null;
      else if (typeof v === 'number') o[k] = v;
      else if (typeof v === 'string') o[k] = v.length > 60 ? '<str len ' + v.length + '>' : v;
      else o[k] = '<' + typeof v + '>';
    }
    console.log(t.toUpperCase() + '_ROW[' + i + '] ' + JSON.stringify(o));
  });
}
await db.end();
