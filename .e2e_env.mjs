// ---------------------------------------------------------------------------
// ISOLATED E2E ENVIRONMENT (root-cause fix for test data polluting the live DB)
//
// Every suite now defaults to its OWN database (`earningpay_test`) and its OWN
// server instance (port 3999). The server is the same `sarver.js`, started with
// DB_NAME/PORT/FRONTEND_URL overrides; it bootstraps its schema on first boot
// and the helper seeds the permanent admin auth account so admin-panel flows
// work exactly like production. The LIVE database (`earningpay_local`, port
// 3000) is never touched unless a suite is explicitly run with BASE/DB_NAME
// environment overrides.
// ---------------------------------------------------------------------------
import { spawn } from 'child_process';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

export const TEST_DB = process.env.EP_TEST_DB || 'earningpay_test';
export const TEST_PORT = Number(process.env.EP_TEST_PORT || 3999);
export const TEST_BASE = `http://127.0.0.1:${TEST_PORT}`;

export function dbConfig(overrides = {}) {
  return Object.assign({ host: '127.0.0.1', user: 'root', database: TEST_DB, decimalNumbers: true }, overrides);
}

async function alive() {
  try {
    const r = await fetch(TEST_BASE + '/api/auth/login', { method: 'OPTIONS' });
    return r.status < 500;
  } catch (e) { return false; }
}

function adminCreds() {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
}

// Panel login requires an auth_accounts row bound to the admin's users.auth_id.
// ensureBipAdminUser seeds the UM0001 users row only, so a fresh test database
// needs the same bound auth account the live database has.
async function seedAdmin() {
  const creds = adminCreds();
  if (!creds.email || !creds.password) return;
  const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: TEST_DB });
  try {
    const [admRows] = await db.query("SELECT uid, auth_id FROM users WHERE uid='UM0001'");
    const adm = admRows[0];
    if (!adm) return;
    const email = String(creds.email).toLowerCase();
    const [accs] = await db.query('SELECT uid FROM auth_accounts WHERE email=?', [email]);
    if (!accs.length) {
      const authId = 'auth_' + crypto.randomBytes(12).toString('hex');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.scryptSync(String(creds.password), salt, 64).toString('hex');
      const now = new Date();
      await db.query('INSERT INTO auth_accounts(uid,email,password_hash,created_at,updated_at) VALUES(?,?,?,?,?)',
        [authId, email, `${salt}:${hash}`, now, now]);
    }
    if (!adm.auth_id) {
      const [bound] = await db.query('SELECT uid FROM auth_accounts WHERE email=?', [email]);
      if (bound.length) await db.query("UPDATE users SET auth_id=? WHERE uid='UM0001'", [bound[0].uid]);
    }
  } finally { await db.end(); }
}

async function schemaReady() {
  const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root' });
  try {
    const [rows] = await db.query(
      'SELECT COUNT(*) c FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (?,?,?,?)',
      [TEST_DB, 'users', 'payments', 'withdrawals', 'referral_commissions']);
    return Number(rows[0].c) === 4;
  } finally { await db.end(); }
}

// The server only self-creates its auth tables; the business tables (users,
// payments, ...) came with the original deployment. Clone the live database's
// STRUCTURE (mysqldump --no-data: schema only, zero rows) into the test DB.
async function ensureFullSchema() {
  if (await schemaReady()) return;
  const { execSync } = await import('child_process');
  const dump = execSync('mysqldump -h127.0.0.1 -uroot --no-data --skip-add-drop-table earningpay_local',
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  // Re-issue as CREATE TABLE IF NOT EXISTS so server-created tables don't clash.
  const stmts = dump.replace(/CREATE TABLE/g, 'CREATE TABLE IF NOT EXISTS');
  const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: TEST_DB, multipleStatements: true });
  try { await db.query(stmts); } finally { await db.end(); }
}

let proc = null;
export async function ensureServer() {
  if (await alive()) return TEST_BASE; // already up (shared across suites)

  const boot = await mysql.createConnection({ host: '127.0.0.1', user: 'root' });
  await boot.query(`CREATE DATABASE IF NOT EXISTS \`${TEST_DB}\` CHARACTER SET utf8mb4`);
  await boot.end();
  await ensureFullSchema();

  proc = spawn(process.execPath, ['sarver.js'], {
    env: (() => {
      const e = Object.assign({}, process.env, {
        DB_NAME: TEST_DB,
        PORT: String(TEST_PORT),
        FRONTEND_URL: TEST_BASE,
        RESET_BASE_URL: TEST_BASE,
        // The background RuPayX reconciliation timer must never touch suite
        // state: suites drive gateway status manually through the mock gateway
        // and assert exact row states. Reconciliation is exercised directly
        // through the admin endpoint instead.
        RUPAYX_SWEEP_DISABLED: '1'
      });
      // Live gateway secrets must never reach the isolated test server: the
      // RuPayX suites assert the initial state is blocked/unconfigured and
      // that live mode cannot be enabled without a saved token. Workspace
      // .env.local (RUPAYX_API_TOKEN) is injected into process.env for the
      // preview, so strip it (and siblings) here to keep tests secret-free.
      for (const k of Object.keys(e)) if (/^RUPAYX_.*TOKEN/i.test(k)) delete e[k];
      return e;
    })(),
    stdio: 'ignore'
  });
  // Do not let the child server hold the suite's event loop open; suites that
  // finish naturally still kill it via the 'exit' handler below.
  if (typeof proc.unref === 'function') proc.unref();

  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (await alive()) break;
    await new Promise(r => setTimeout(r, 400));
  }
  if (!(await alive())) {
    console.error('FATAL: isolated test server failed to start on ' + TEST_BASE);
    process.exit(1);
  }
  if (!(await schemaReady())) {
    console.error('FATAL: isolated test database schema is incomplete');
    process.exit(1);
  }
  await seedAdmin();

  const kill = () => { try { if (proc && !proc.killed) proc.kill(); } catch (e) {} };
  process.on('exit', kill);
  process.on('SIGINT', () => { kill(); process.exit(130); });
  process.on('SIGTERM', () => { kill(); process.exit(143); });
  return TEST_BASE;
}
