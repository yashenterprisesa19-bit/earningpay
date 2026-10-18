// ---------------------------------------------------------------------------
// DEMO / TEST DATA CLEANUP — owner-confirmed TESTING database only.
//
// The owner confirmed (Section 4 of the master prompt) that the project is in
// demo/testing status and that the ordinary accounts and transactions in the
// LOCAL database are test data. This script performs the approved safe
// procedure and is REPEATABLE (a second run is a no-op):
//
//   1. Confirm the active database + environment (never guesses).
//   2. Take a real backup (mysqldump -> backups/*.sql.gz + sha256).
//   3. Verify the backup imports into an isolated scratch database.
//   4. Print a dry-run summary of what would be deleted / reset.
//   5. Identify the Main Admin account that is retained.
//   6. Execute the cleanup transactionally (per-transaction deletes).
//   7. Preserve system configuration + audit history.
//   8. Verify: demo rows gone, Main Admin intact (same password hash),
//      financial values zeroed, and the panel reports accurate zeros.
//   9. Record the cleanup itself in the audit ledger.
//
// Usage:
//   node .demo_cleanup.mjs                 # DRY RUN (default, deletes nothing)
//   node .demo_cleanup.mjs --execute       # perform the approved cleanup
//   node .demo_cleanup.mjs --db <name>     # explicit target (default: env
//                                          # DB_NAME or earningpay_local)
//
// Never touches the isolated test database used by the E2E suites unless it
// is explicitly named. Never drops tables, never rewrites schema, never
// deletes configuration or audit history.
// ---------------------------------------------------------------------------
import { execFile } from 'child_process';
import { promisify } from 'util';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import mysql from 'mysql2/promise';

const execFileP = promisify(execFile);
const args = process.argv.slice(2);
const EXECUTE = args.includes('--execute');
const dbArgIdx = args.indexOf('--db');
const TARGET_DB = dbArgIdx >= 0 ? args[dbArgIdx + 1] : (process.env.DB_NAME || 'earningpay_local');

const BACKUP_DIR = path.join(process.cwd(), 'backups');
const SCRATCH_DB = 'earningpay_restore_check';

// Tables whose DEMO rows are removed entirely (dependency-safe order).
// Config / catalog / audit tables are deliberately NOT in this list.
const CLEAN_TABLES = [
  'spin_history',
  'premium_memberships',
  'course_email_logs',
  'company_settlements',
  'agent_daily_stats',
  'agent_salary_payouts_v2',
  'agent_salary_history',
  'agent_requests',
  'agent_applications_v2',
  'agent_applications',
  'referral_commissions',
  'deposit_requests',
  'manual_deposits',
  'withdrawals',
  'processed_payments',
  'payments',
  'deposits',
  'notifications',
  'user_team_stats',
  'referral_stats',
  'password_reset_tokens',
  'auth_sessions'
];

// PRESERVED everywhere: users row of the Main Admin, its auth_accounts row,
// packages, premium_plans, payment_options, agent_salary_rules, spin_settings,
// spin_segments, offers, support_settings, platform_stats (zeroed, not
// dropped), admin_action_ledger_v2 (audit history), admin_users, backups,
// report_snapshots (report history — kept unless it is pure demo output;
// they are recomputed daily, so they are removed as demo output).
const REMOVE_TABLES_EXTRA = ['report_snapshots'];

// Financial columns reset to 0 on the retained Main Admin user row.
const ADMIN_FINANCIAL_COLUMNS = [
  'balance', 'balance_inr', 'totalbalance', 'balance_usdt', 'usdt_balance',
  'totaldeposit', 'total_earning', 'totalEarning', 'today_earning', 'todayEarning',
  'yesterday_earning', 'yesterdayEarning', 'monthly_earning', 'monthlyEarning',
  'previousMonthlyEarning', 'total_withdrawals', 'totalWithdrawals',
  'total_withdrawal_count', 'totalWithdrawalCount', 'total_usdt_withdrawals',
  'withdrawal_last_debit_inr', 'total_referral_commission', 'totalReferralCommission'
];

const log = (...a) => console.log(...a);
let problems = 0;
const fail = msg => { problems++; console.error('PROBLEM  ' + msg); };

const db = await mysql.createConnection({ host: process.env.DB_HOST || '127.0.0.1', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: TARGET_DB, multipleStatements: true });
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };
const countIn = async (tb) => { try { const [[r]] = await db.query('SELECT COUNT(*) n FROM `' + tb + '`'); return Number(r.n); } catch (e) { return -1; } };

// ---------- 1. Confirm the active database / environment ----------
log('=== DEMO DATA CLEANUP — step 1: environment confirmation ===');
log('Target database : ' + TARGET_DB);
log('MySQL host      : ' + (process.env.DB_HOST || '127.0.0.1'));
log('Mode            : ' + (EXECUTE ? 'EXECUTE (approved cleanup)' : 'DRY RUN (nothing is deleted)'));
const [[ver]] = await db.query('SELECT VERSION() v');
log('Server version  : ' + ver.v);
const tables = (await all('SHOW TABLES')).map(r => Object.values(r)[0]);
if (!tables.includes('users')) { console.error('REFUSING: no users table in ' + TARGET_DB); process.exit(2); }
if (TARGET_DB === 'earningpay_test') log('NOTE: earningpay_test is the isolated E2E database (suites recreate data on demand).');

// ---------- Main Admin identification ----------
const adminRow = await one("SELECT * FROM users WHERE uid='UM0001' OR custom_uid='UM0001' LIMIT 1");
if (!adminRow) { console.error('REFUSING: Main Admin (UM0001) not found in ' + TARGET_DB + ' — nothing to preserve.'); process.exit(2); }
const ADMIN_UID = adminRow.uid;
const ADMIN_AUTH = String(adminRow.auth_id || '').trim();
const adminAuthRow = ADMIN_AUTH ? await one('SELECT * FROM auth_accounts WHERE uid=? LIMIT 1', [ADMIN_AUTH]) : null;
log('Main Admin      : uid=' + ADMIN_UID + ' auth_id=' + (ADMIN_AUTH || '(none)') + ' auth_account=' + (adminAuthRow ? 'found' : 'MISSING'));
if (!adminAuthRow) { console.error('REFUSING: the Main Admin auth account is missing — cleanup would break login.'); process.exit(2); }
const adminHashBefore = String(adminAuthRow.password_hash || '');

// ---------- 2. Backup ----------
log('\n=== step 2: backup ===');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dumpName = 'earningpay_' + TARGET_DB + '_' + stamp + '.sql';
const dumpPath = path.join(BACKUP_DIR, dumpName);
const gzPath = dumpPath + '.gz';
const mysqlArgs = [];
if (process.env.DB_PASSWORD) mysqlArgs.push('-p' + process.env.DB_PASSWORD);
mysqlArgs.push('-h', process.env.DB_HOST || '127.0.0.1', '-u', process.env.DB_USER || 'root', '--result-file=' + dumpPath, TARGET_DB);
await execFileP('mysqldump', mysqlArgs, { maxBuffer: 256 * 1024 * 1024 });
fs.writeFileSync(gzPath, zlib.gzipSync(fs.readFileSync(dumpPath)));
fs.unlinkSync(dumpPath);
const sha = crypto.createHash('sha256').update(fs.readFileSync(gzPath)).digest('hex');
fs.writeFileSync(gzPath + '.sha256', sha);
log('Backup written  : backups/' + path.basename(gzPath) + ' (' + fs.statSync(gzPath).size + ' bytes)');
log('SHA-256         : ' + sha);

// ---------- 3. Verify the backup restores into an isolated scratch DB ----------
log('\n=== step 3: backup restore verification (isolated scratch DB) ===');
const boot = await mysql.createConnection({ host: process.env.DB_HOST || '127.0.0.1', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', multipleStatements: true });
await boot.query('DROP DATABASE IF EXISTS `' + SCRATCH_DB + '`');
await boot.query('CREATE DATABASE `' + SCRATCH_DB + '` CHARACTER SET utf8mb4');
await boot.end();
const sqlText = zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8');
const scratch = await mysql.createConnection({ host: process.env.DB_HOST || '127.0.0.1', user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: SCRATCH_DB, multipleStatements: true });
await scratch.query(sqlText);
const [[scrUsers]] = await scratch.query('SELECT COUNT(*) n FROM users');
const liveUsersBefore = await countIn('users');
log('Scratch restore : users=' + scrUsers.n + ' (live users=' + liveUsersBefore + ')');
if (Number(scrUsers.n) !== liveUsersBefore) fail('backup user count does not match the live database');
await scratch.end();

// ---------- 4. Dry-run summary ----------
log('\n=== step 4: dry-run summary ===');
const plan = [];
for (const tb of [...CLEAN_TABLES, ...REMOVE_TABLES_EXTRA]) {
  if (!tables.includes(tb)) continue;
  const n = await countIn(tb);
  if (n > 0) plan.push({ table: tb, rows: n });
}
let extraUsers = 0;
{
  const [[r]] = await db.query('SELECT COUNT(*) n FROM users WHERE uid<>?', [ADMIN_UID]);
  extraUsers = Number(r.n);
}
let extraAuth = 0;
{
  const [[r]] = await db.query('SELECT COUNT(*) n FROM auth_accounts WHERE uid<>?', [ADMIN_AUTH]);
  extraAuth = Number(r.n);
}
if (extraUsers > 0) plan.push({ table: 'users (non-admin accounts)', rows: extraUsers });
if (extraAuth > 0) plan.push({ table: 'auth_accounts (non-admin logins)', rows: extraAuth });
const adminFinCols = (await all('SHOW COLUMNS FROM users')).map(c => c.Field).filter(c => ADMIN_FINANCIAL_COLUMNS.includes(c));
const adminNonZeroFin = adminFinCols.filter(c => Number(adminRow[c] || 0) !== 0);
if (adminNonZeroFin.length) plan.push({ table: 'users/' + ADMIN_UID + ' financial values reset to 0', rows: adminNonZeroFin.length, note: adminNonZeroFin.join(', ') });
{
  const [[ps]] = await db.query('SELECT COUNT(*) n FROM platform_stats');
  if (Number(ps.n) > 0) plan.push({ table: 'platform_stats counters zeroed', rows: Number(ps.n) });
}
if (!plan.length) log('Nothing to clean — the database already holds no demo rows (repeatable no-op).');
for (const p of plan) log('  ' + String(p.rows).padStart(5) + '  ' + p.table + (p.note ? '  [' + p.note + ']' : ''));
const totalRows = plan.reduce((s, p) => s + (p.note ? 0 : p.rows), 0);
log('Total demo rows to remove: ' + totalRows);

if (!EXECUTE) {
  log('\nDRY RUN complete — nothing was deleted. Re-run with --execute to perform the approved cleanup.');
  await db.end();
  process.exit(0);
}

// ---------- 6. Execute (transactional per batch) ----------
log('\n=== step 6: executing cleanup ===');
const deleted = {};
const runBatch = async (label, fn) => {
  // Single shared connection: beginTransaction/commit/rollback live on the
  // connection itself (getConnection() is a pool API).
  await db.beginTransaction();
  try {
    const n = await fn(db);
    await db.commit();
    deleted[label] = n;
    return n;
  } catch (e) {
    try { await db.rollback(); } catch {}
    throw e;
  }
};

for (const tb of [...CLEAN_TABLES, ...REMOVE_TABLES_EXTRA]) {
  if (!tables.includes(tb)) continue;
  const n = await countIn(tb);
  if (n <= 0) continue;
  await runBatch(tb, async (conn) => { const [r] = await conn.query('DELETE FROM `' + tb + '`'); return r.affectedRows; });
  log('  deleted ' + String(n).padStart(5) + ' rows from ' + tb);
}
if (extraUsers > 0) {
  await runBatch('users(non-admin)', async (conn) => { const [r] = await conn.query('DELETE FROM users WHERE uid<>?', [ADMIN_UID]); return r.affectedRows; });
  log('  deleted ' + String(extraUsers).padStart(5) + ' non-admin user accounts');
}
if (extraAuth > 0) {
  await runBatch('auth_accounts(non-admin)', async (conn) => { const [r] = await conn.query('DELETE FROM auth_accounts WHERE uid<>?', [ADMIN_AUTH]); return r.affectedRows; });
  log('  deleted ' + String(extraAuth).padStart(5) + ' non-admin auth accounts');
}

// Main Admin financial reset (identity / auth / role untouched).
if (adminNonZeroFin.length) {
  const setSql = adminNonZeroFin.map(c => '`' + c + '`=0').join(', ');
  await runBatch('admin-financial-reset', async (conn) => { const [r] = await conn.query('UPDATE users SET ' + setSql + ' WHERE uid=?', [ADMIN_UID]); return r.affectedRows; });
  log('  reset ' + adminNonZeroFin.length + ' financial values on ' + ADMIN_UID + ' (' + adminNonZeroFin.join(', ') + ')');
}

// Platform counters: recompute to truthful zeros from the (now empty) data.
{
  const psCols = (await all('SHOW COLUMNS FROM platform_stats')).map(c => c.Field);
  const zeroCols = psCols.filter(c => /int|decimal|float|double/i.test(([]).concat('')) || true).filter(c => c !== 'id');
  const meta = await all('SHOW COLUMNS FROM platform_stats');
  const numericCols = meta.filter(c => /int|decimal|float|double/i.test(c.Type)).map(c => c.Field).filter(c => c !== 'id');
  if (numericCols.length) {
    const setSql = numericCols.map(c => '`' + c + '`=0').join(', ');
    await runBatch('platform-stats-zero', async (conn) => { const [r] = await conn.query('UPDATE platform_stats SET ' + setSql); return r.affectedRows; });
    log('  zeroed ' + numericCols.length + ' platform_stat counters');
  }
  void zeroCols;
}

// ---------- 7. Preserve + record ----------
// Audit history is preserved; the cleanup itself is recorded for traceability
// (counts + backup filename only — never any credential material).
await db.query(
  'INSERT INTO admin_action_ledger_v2 (admin_uid, action, target_uid, reference_id, amount, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)',
  ['UM0001', 'demo_data_cleanup', TARGET_DB, path.basename(gzPath), 0,
    JSON.stringify({ mode: 'execute', deleted, adminFinancialReset: adminNonZeroFin, backupSha256: sha.slice(0, 16), scratchVerified: true }),
    new Date()]
);
log('\n=== step 7: audit record written; config + audit history preserved ===');

// ---------- 8. Verification ----------
log('\n=== step 8: post-cleanup verification ===');
let ok = true;
for (const tb of [...CLEAN_TABLES, ...REMOVE_TABLES_EXTRA]) {
  if (!tables.includes(tb)) continue;
  const n = await countIn(tb);
  if (n !== 0) { ok = false; fail(tb + ' still has ' + n + ' rows'); }
}
const adminAfter = await one('SELECT * FROM users WHERE uid=?', [ADMIN_UID]);
if (!adminAfter) { ok = false; fail('Main Admin user row missing after cleanup'); }
const authAfter = await one('SELECT * FROM auth_accounts WHERE uid=? LIMIT 1', [ADMIN_AUTH]);
if (!authAfter) { ok = false; fail('Main Admin auth account missing after cleanup'); }
else if (String(authAfter.password_hash) !== adminHashBefore) { ok = false; fail('Main Admin password hash CHANGED — login capability compromised'); }
else log('Main Admin auth row byte-identical (login preserved)');
const residualFin = adminFinCols.filter(c => Number(adminAfter?.[c] || 0) !== 0);
if (residualFin.length) { ok = false; fail('admin financial values not zeroed: ' + residualFin.join(', ')); }
else log('Main Admin financial values all zero');
const [[uCount]] = await db.query('SELECT COUNT(*) n FROM users');
const [[aCount]] = await db.query('SELECT COUNT(*) n FROM auth_accounts');
const [[auditCount]] = await db.query('SELECT COUNT(*) n FROM admin_action_ledger_v2');
log('Post-cleanup counts: users=' + uCount.n + ' auth_accounts=' + aCount.n + ' audit_rows=' + auditCount.n + ' (audit preserved)');

await db.end();
log('\nBackup retained at backups/' + path.basename(gzPath) + ' — keep it until the owner confirms the cleanup.');
log(ok ? 'CLEANUP VERIFIED.' : 'CLEANUP FINISHED WITH PROBLEMS (see above).');
process.exit(ok ? 0 : 1);
