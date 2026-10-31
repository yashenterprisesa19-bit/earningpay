require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");
const { execFile, spawn } = require("child_process");
const zlib = require("zlib");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";
const RESET_BASE_URL = process.env.RESET_BASE_URL || FRONTEND_URL;
const RESET_TTL_MS = 30 * 60 * 1000;
const BIP_JOIN_CODE = "UM0001";
const BIP_FALLBACK_ID = process.env.BIP_USER_ID || "UM0001";
const USDT_TO_INR = 100;

// CORS (production hardening, 2026-10): never reflect arbitrary origins.
// Same-origin/native clients (no Origin header) always pass; browser origins
// must match FRONTEND_URL, RESET_BASE_URL, CORS_ORIGIN (comma-separated) or a
// localhost dev host. The website calls the API same-origin, Android sends no
// Origin, and the test harness runs on localhost — all keep working.
const EXTRA_CORS_ORIGINS = String(process.env.CORS_ORIGIN || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const CORS_ALLOW = new Set([FRONTEND_URL, RESET_BASE_URL, ...EXTRA_CORS_ORIGINS].map(s => String(s).replace(/\/+$/, '')));
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    const clean = String(origin).replace(/\/+$/, '');
    if (CORS_ALLOW.has(clean)) return cb(null, true);
    try {
      const u = new URL(clean);
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return cb(null, true);
    } catch (e) { /* unparseable origin -> fall through */ }
    cb(null, false);
  },
  credentials: true
}));
app.use(express.json({ limit: "4mb" }));

// -----------------------------------------------------------------------------
// SYSTEM TOGGLES — owner-level switches stored in payment_options (audited).
// maintenance_mode blocks every user-facing /api call (admin panel exempt so
// the owner can always turn it back off). Defaults are OFF.
// -----------------------------------------------------------------------------
async function systemToggleEnabled(method) {
  try {
    await ensurePaymentTables();
    const [rows] = await pool.query('SELECT enabled FROM payment_options WHERE method=? LIMIT 1', [String(method || '')]);
    return !!(rows[0] && Number(rows[0].enabled));
  } catch (e) { return false; } // fail open: a settings-read glitch must never lock the site
}

const MAINTENANCE_EXEMPT = /^\/api\/(admin\/|payment-options$|health$)/;
app.use(async (req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (MAINTENANCE_EXEMPT.test(req.path)) return next();
  try {
    if (await systemToggleEnabled('maintenance_mode')) {
      return res.status(503).json({ error: 'Website maintenance mein hai — thodi der baad try karein. (Maintenance mode ON by Main Admin.)' });
    }
  } catch (e) {}
  next();
});

const pool = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "earningpay_local",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  decimalNumbers: true,
  charset: "utf8mb4"
});

const schemaCache = new Map();

async function columns(table) {
  if (schemaCache.has(table)) return schemaCache.get(table);
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  const set = new Set(rows.map(r => r.COLUMN_NAME));
  schemaCache.set(table, set);
  return set;
}

const metaCache = new Map();

async function columnMeta(table) {
  if (metaCache.has(table)) return metaCache.get(table);
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  const map = new Map();
  for (const r of rows) {
    map.set(r.COLUMN_NAME, {
      type: String(r.COLUMN_TYPE || "").toLowerCase(),
      nullable: r.IS_NULLABLE === "YES",
      hasDefault: r.COLUMN_DEFAULT !== null && r.COLUMN_DEFAULT !== undefined,
      autoIncrement: /auto_increment/i.test(String(r.EXTRA || ""))
    });
  }
  metaCache.set(table, map);
  return map;
}

function assertRequiredColumns(table, meta, keys) {
  const provided = new Set(keys);
  const missing = [];
  for (const [name, info] of meta) {
    if (info.autoIncrement) continue;
    if (!info.nullable && !info.hasDefault && !provided.has(name)) missing.push(name);
  }
  if (missing.length) {
    throw new Error(`Missing required column(s) for ${table}: ${missing.join(", ")}. The server code and database schema are out of sync.`);
  }
}

// The users table in some deployments has no auth_id column even though the
// rest of the server maps sessions through it. Add it (idempotently) and link
// existing rows to their auth account by email so every code path can resolve
// the signed-in user directly.
async function ensureUsersAuthLink() {
  try {
    const [found] = await pool.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'auth_id'"
    );
    if (!found.length) {
      await pool.query("ALTER TABLE users ADD COLUMN auth_id VARCHAR(64) NULL, ADD INDEX idx_users_auth_id (auth_id)");
    }
    // Repair rows whose auth_id was written with a non-auth value (older
    // clients stored the public UID in auth_id), then link rows by email.
    await pool.query(
      "UPDATE users u LEFT JOIN auth_accounts a ON a.uid = u.auth_id " +
      "SET u.auth_id = NULL WHERE u.auth_id IS NOT NULL AND u.auth_id <> '' AND a.uid IS NULL"
    );
    await pool.query(
      "UPDATE users u INNER JOIN auth_accounts a ON LOWER(u.email) = LOWER(a.email) " +
      "LEFT JOIN users occupied ON occupied.auth_id = a.uid AND occupied.uid <> u.uid " +
      "SET u.auth_id = a.uid WHERE (u.auth_id IS NULL OR u.auth_id = '') AND occupied.uid IS NULL"
    );
    schemaCache.delete("users");
    metaCache.delete("users");
  } catch (e) {
    // Non-fatal: auth still resolves through the auth account email fallback.
    console.error("users.auth_id migration failed:", e.message || e);
  }
}

// The BIP admin join code (UM0001) is the platform admin and default referrer
// referenced throughout the app. If its users row is missing, seed it so that
// requireAdmin, default-join commission and the Agent approval flow always
// resolve a real database-backed admin identity (the UI never hardcodes it).
async function ensureBipAdminUser() {
  try {
    const cols = await columns("users");
    if (!cols.has("uid")) return;
    const [rows] = await pool.query("SELECT uid FROM users WHERE uid=? LIMIT 1", [BIP_JOIN_CODE]);
    if (rows.length) return;
    const nowMs = Date.now();
    const profile = {
      uid: BIP_JOIN_CODE,
      custom_uid: BIP_JOIN_CODE,
      name: "EarningPay Admin",
      referral_code: BIP_JOIN_CODE,
      referralCode: BIP_JOIN_CODE,
      referral_locked: 1,
      referral_verified: 1,
      referral_status: "verified",
      activation_status: "inactive",
      isDeposited: 0,
      created_at: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs
    };
    const writable = pickWritable(cols, profile);
    const keys = Object.keys(writable);
    if (!keys.length) return;
    await pool.query(`INSERT INTO users (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>writable[k]));
    console.log(`Seeded platform admin user ${BIP_JOIN_CODE}.`);
  } catch (e) {
    console.error("admin user seed:", e.message || e);
  }
}

function tableName(root) {
  const map = {
    users: "users",
    notifications: "notifications",
    deposits: "deposits",
    payments: "payments",
    processedPayments: "processed_payments",
    referralCommissions: "referral_commissions",
    withdrawals: "withdrawals",
    agentDailyStats: "agent_daily_stats",
    companySettlements: "company_settlements",
    agentSalaryBackup: "agent_salary_backup",
    agentSalaryHistory: "agent_salary_history",
    agentSalaryRules: "agent_salary_rules",
    platformStats: "platform_stats",
    supportSettings: "support_settings",
    packages: "packages",
    agentApplications: "agent_applications"
  };
  return map[root] || null;
}

function rootPath(path) {
  return String(path || "").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
}

function primaryCandidate(cols) {
  for (const c of ["id", "uid", "auth_id", "payment_id", "withdrawal_id", "notification_id"]) {
    if (cols.has(c)) return c;
  }
  return null;
}

function rowKey(row, fallback) {
  return String(
    row.uid ?? row.auth_id ?? row.id ?? row.payment_id ?? row.withdrawal_id ??
    row.notification_id ?? fallback
  );
}

function normalizeUserRow(row) {
  if (!row) return null;
  return {
    ...row,
    uid: row.uid || row.custom_uid || row.id,
    custom_uid: row.custom_uid || row.uid,
    name: row.name || row.fullName || row.full_name || "",
    phone: row.phone || row.mobile || ""
  };
}

function pickWritable(cols, obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (cols.has(k) && !["id"].includes(k)) {
      if (["created_at", "createdAt", "updatedAt", "last_seen_at"].includes(k)) {
        if (v instanceof Date) {
          out[k] = v.getTime();
        } else if (typeof v === "string") {
          const parsed = Number(v);
          out[k] = isNaN(parsed) ? Date.now() : parsed;
        } else if (typeof v === "number") {
          out[k] = Math.floor(v);
        } else {
          out[k] = Date.now();
        }
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

async function findUser(identifier) {
  if (!identifier) return null;
  const cols = await columns("users");
  const candidates = [];
  if (cols.has("uid")) candidates.push("uid");
  if (cols.has("custom_uid")) candidates.push("custom_uid");
  if (cols.has("auth_id")) candidates.push("auth_id");
  if (cols.has("id")) candidates.push("id");
  if (cols.has("email")) candidates.push("email");
  if (cols.has("referral_code")) candidates.push("referral_code");
  if (cols.has("referralCode")) candidates.push("referralCode");
  if (!candidates.length) return null;
  const where = candidates.map(c => `\`${c}\` = ?`).join(" OR ");
  const [rows] = await pool.query(`SELECT * FROM users WHERE ${where} LIMIT 1`,
    candidates.map(() => identifier));
  return normalizeUserRow(rows[0]) || null;
}

async function findUserByEmail(email) {
  if (!email) return null;
  const cols = await columns("users");
  if (!cols.has("email")) return null;
  const [rows] = await pool.query(`SELECT * FROM users WHERE LOWER(email)=LOWER(?) LIMIT 1`, [email]);
  return normalizeUserRow(rows[0]) || null;
}

// ---------------------------------------------------------------------------
// Money-mirror normalization (single source of truth).
//
// The users table keeps each money figure in canonical + mirror columns:
//   balance (canonical INR)      -> balance_inr, totalbalance, totalBalance, balance_usdt
//   totaldeposit (canonical)     -> total_deposit, total_usdt_deposit
// Every writer MUST update both sides together. A partial write is exactly
// how a stale mirror survived an admin "reset to zero" and the panel kept
// showing USDT: $1 while the canonical field was already 0. Applied by BOTH
// updateUserFields (targeted updates) and upsertRow (generic PATCH/PUT from
// the Admin Panel), in both directions, so mirrors can never drift again.
// ---------------------------------------------------------------------------
function syncUserMoneyMirrors(cols, writable) {
  if (!writable || typeof writable !== 'object') return writable;
  const has = k => Object.prototype.hasOwnProperty.call(writable, k);
  const toNum = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  // --- balance (canonical INR figure) -------------------------------------
  let balanceSrc;
  if (has('balance')) balanceSrc = writable.balance;
  else if (has('balance_inr')) balanceSrc = writable.balance_inr;
  else if (has('totalbalance')) balanceSrc = writable.totalbalance;
  else if (has('totalBalance')) balanceSrc = writable.totalBalance;
  if (balanceSrc !== undefined) {
    const b = toNum(balanceSrc);
    if (b !== null) {
      if (cols.has('balance')) writable.balance = b;
      if (cols.has('balance_inr')) writable.balance_inr = b;
      if (cols.has('totalbalance')) writable.totalbalance = b;
      if (cols.has('totalBalance')) writable.totalBalance = b;
      if (cols.has('balance_usdt')) writable.balance_usdt = Number((b / USDT_TO_INR).toFixed(4));
    }
  }
  // --- totaldeposit (canonical deposit figure) ----------------------------
  if (has('totaldeposit') || has('total_deposit')) {
    const d = toNum(has('totaldeposit') ? writable.totaldeposit : writable.total_deposit);
    if (d !== null) {
      if (cols.has('totaldeposit')) writable.totaldeposit = d;
      if (cols.has('total_deposit')) writable.total_deposit = d;
      if (cols.has('total_usdt_deposit')) writable.total_usdt_deposit = Number((d / USDT_TO_INR).toFixed(4));
    }
  } else if (has('total_usdt_deposit')) {
    // USDT-only deposit write: total_usdt_deposit is the USDT representation
    // of totaldeposit (rate USDT_TO_INR), so derive the INR pair from it.
    const u = toNum(writable.total_usdt_deposit);
    if (u !== null) {
      const d = Number((u * USDT_TO_INR).toFixed(4));
      if (cols.has('totaldeposit')) writable.totaldeposit = d;
      if (cols.has('total_deposit')) writable.total_deposit = d;
    }
  }
  return writable;
}

async function upsertRow(table, keyParts, value, method) {
  const cols = await columns(table);
  const writable = pickWritable(cols, value);
  if (table === "users") syncUserMoneyMirrors(cols, writable);
  const keys = Object.keys(writable);
  if (!keys.length) return;

  let existing = null;

  if (table === "users") {
    const id = keyParts[0];
    existing = await findUser(id);
  } else {
    const id = keyParts[keyParts.length - 1];
    const pk = primaryCandidate(cols);
    if (pk && id) {
      const [rows] = await pool.query(`SELECT * FROM \`${table}\` WHERE \`${pk}\`=? LIMIT 1`, [id]);
      existing = rows[0] || null;
    }
  }

  if (existing) {
    const pk = primaryCandidate(cols);
    const pkValue = existing?.[pk];
    const setSql = keys.map(k => `\`${k}\`=?`).join(",");
    const vals = keys.map(k => writable[k]);
    await pool.query(`UPDATE \`${table}\` SET ${setSql} WHERE \`${pk}\`=?`, [...vals, pkValue]);
    return;
  }

  const insertObj = { ...writable };
  if (table === "users") {
    const id = keyParts[0];
    if (cols.has("auth_id") && insertObj.auth_id == null) insertObj.auth_id = id;
    if (cols.has("uid") && insertObj.uid == null && value.uid == null) insertObj.uid = id;
  }
  const ikeys = Object.keys(insertObj);
  if (!ikeys.length) return;
  const marks = ikeys.map(() => "?").join(",");
  await pool.query(
    `INSERT INTO \`${table}\` (${ikeys.map(k => `\`${k}\``).join(",")}) VALUES (${marks})`,
    ikeys.map(k => insertObj[k])
  );
}

async function deleteRow(table, keyParts) {
  const cols = await columns(table);
  const pk = primaryCandidate(cols);
  if (!pk) return;
  const id = keyParts[keyParts.length - 1];
  await pool.query(`DELETE FROM \`${table}\` WHERE \`${pk}\`=?`, [id]);
}

// -----------------------------------------------------------------------------
// Platform counters (Home page + Admin panel read these for live values)
// -----------------------------------------------------------------------------

// Existing active-user definition used throughout the project: a user counts
// as active when they have a deposit / are marked deposited / are activated.
function isActiveUserRow(u) {
  return numeric(u.totaldeposit) > 0 || u.isDeposited === 1 || u.isDeposited === true ||
    String(u.activation_status || "").toLowerCase() === "active";
}

// Authoritative spendable balance in INR units. `users.balance` is the
// single source of truth (USDT values are stored at the platform rate), but
// some rows carry the value only in the USDT columns (balance_usdt /
// usdt_balance). Honor those too so a real database USDT balance is never
// treated as 0. MAX semantics: never double-count the same money.
function effectiveBalanceInr(row) {
  if (!row) return 0;
  const base = numeric(row.balance);
  const usdt = (numeric(row.balance_usdt) + numeric(row.usdt_balance)) * USDT_TO_INR;
  return usdt > base ? usdt : base;
}

async function ensureWithdrawalQrColumn() {
  try {
    const cols = await columns('withdrawals');
    if (cols.has('upi_qr')) return;
    await pool.query('ALTER TABLE withdrawals ADD COLUMN upi_qr MEDIUMTEXT NULL');
    schemaCache.delete('withdrawals');
    console.log('Added withdrawals.upi_qr column for UPI QR storage.');
  } catch (e) {
    console.error('withdrawals.upi_qr migration failed:', e.message || e);
  }
}

// Withdrawal fee audit columns (idempotent, same pattern as upi_qr). The fee
// defaults to OFF, so these stay 0 until the admin enables a percent in
// Payment Options.
async function ensureWithdrawalFeeColumns() {
  try {
    const cols = await columns('withdrawals');
    if (cols.has('fee_amount')) return;
    await pool.query('ALTER TABLE withdrawals ADD COLUMN fee_amount DECIMAL(20,4) NOT NULL DEFAULT 0, ADD COLUMN net_amount DECIMAL(20,4) NOT NULL DEFAULT 0');
    schemaCache.delete('withdrawals');
    console.log('Added withdrawals.fee_amount/net_amount columns for fee accounting.');
  } catch (e) {
    console.error('withdrawals fee columns migration failed:', e.message || e);
  }
}

// The live company_settlements table predates the `status` column that the
// CREATE TABLE statement (and the Admin Settlement section) already expect.
// Add it idempotently with the same value the settlement logic always writes.
// Schema only — no settlement business rule changes.
async function ensureSettlementStatusColumn() {
  try {
    const cols = await columns('company_settlements');
    if (cols.has('status')) return;
    await pool.query("ALTER TABLE company_settlements ADD COLUMN `status` VARCHAR(30) NOT NULL DEFAULT 'settled'");
    schemaCache.delete('company_settlements');
    console.log('Added company_settlements.status column for the Admin Settlement UI.');
  } catch (e) {
    console.error('company_settlements.status migration failed:', e.message || e);
  }
}

// The approved daily capacity / salary level written by the Admin Panel's
// agent approval ("Save Level") had no columns on the live users table, so
// updateUserFields silently dropped them and every agent fell back to level 0.
// Add the columns (plus camelCase mirrors used by the website/panel reads)
// idempotently. Schema only — the salary rules themselves are unchanged.
async function ensureAgentLevelColumns() {
  try {
    const cols = await columns('users');
    const adds = [];
    if (!cols.has('agent_daily_capacity')) adds.push('ADD COLUMN `agent_daily_capacity` INT NULL');
    if (!cols.has('agentDailyCapacity')) adds.push('ADD COLUMN `agentDailyCapacity` INT NULL');
    if (!cols.has('agent_salary_level')) adds.push('ADD COLUMN `agent_salary_level` INT NULL');
    if (!cols.has('agentSalaryLevel')) adds.push('ADD COLUMN `agentSalaryLevel` INT NULL');
    if (!adds.length) return;
    await pool.query(`ALTER TABLE users ${adds.join(', ')}`);
    schemaCache.delete('users');
    console.log('Added users agent level columns (agent_daily_capacity, agent_salary_level + mirrors).');
  } catch (e) {
    console.error('users agent level columns migration failed:', e.message || e);
  }
}

// Profile's "Add UPI Details" / "Add USDT Address" modals save the signed-in
// user's own payment details onto their users row. The users table had no such
// columns, so pickWritable silently dropped every save. Add them idempotently
// (schema only — no business rules change).
async function ensureUserPaymentColumns() {
  try {
    const cols = await columns('users');
    const adds = [];
    if (!cols.has('upi_id')) adds.push('ADD COLUMN `upi_id` VARCHAR(255) NULL');
    if (!cols.has('upi_qr')) adds.push('ADD COLUMN `upi_qr` MEDIUMTEXT NULL');
    if (!cols.has('usdt_address')) adds.push('ADD COLUMN `usdt_address` VARCHAR(255) NULL');
    if (!cols.has('usdt_qr_code')) adds.push('ADD COLUMN `usdt_qr_code` MEDIUMTEXT NULL');
    if (!adds.length) return;
    await pool.query(`ALTER TABLE users ${adds.join(', ')}`);
    schemaCache.delete('users');
    metaCache.delete('users');
    console.log('Added users payment detail columns (upi_id, upi_qr, usdt_address, usdt_qr_code).');
  } catch (e) {
    console.error('users payment columns migration failed:', e.message || e);
  }
}

// Recomputes the platform stat counters from the existing data so the Home
// page and admin data API always reflect the real database. Only approved /
// completed withdrawals count toward Total Withdrawals — pending, rejected,
// cancelled and failed requests are excluded.
const COMPLETED_WITHDRAWAL_STATUSES = ['approved', 'completed', 'complete', 'processed', 'paid', 'success', 'successful', 'sent', 'done'];

function isCompletedWithdrawal(status) {
  return COMPLETED_WITHDRAWAL_STATUSES.includes(String(status || '').toLowerCase());
}
async function refreshPlatformCounters(db = pool) {
  try {
    const cols = await columns('platform_stats');
    if (!cols.size) return;
    const [users] = await db.query('SELECT * FROM users');
    const activeUsers = users.filter(isActiveUserRow).length;
    const [wr] = await db.query(
      `SELECT COALESCE(SUM(amount),0) AS totalAmount, COALESCE(SUM(CASE WHEN UPPER(currency)=\'USDT\' THEN amount ELSE 0 END),0) AS usdtAmount, COUNT(*) AS cnt FROM withdrawals WHERE LOWER(COALESCE(status,\'\')) IN (${COMPLETED_WITHDRAWAL_STATUSES.map(s => `'${s}'`).join(',')})`
    );
    const totalWithdrawals = numeric(wr[0] && wr[0].totalAmount) +
      numeric(wr[0] && wr[0].usdtAmount) * (USDT_TO_INR - 1);
    const withdrawalCount = numeric(wr[0] && wr[0].cnt);
    const now = Date.now();
    const psMeta = await columnMeta('platform_stats');
    const tsVal = name => /int/.test(psMeta.get(name)?.type || '') ? now : new Date(now);
    const updates = {};
    for (const f of ['active_users', 'activeUsers']) if (cols.has(f)) updates[f] = activeUsers;
    for (const f of ['total_withdrawals', 'totalWithdrawals']) if (cols.has(f)) updates[f] = totalWithdrawals;
    for (const f of ['total_withdrawal_count', 'totalWithdrawalCount']) if (cols.has(f)) updates[f] = withdrawalCount;
    if (cols.has('total_usdt_withdrawals')) updates.total_usdt_withdrawals = numeric(wr[0] && wr[0].usdtAmount);
    for (const f of ['updated_at', 'updatedAt']) if (cols.has(f)) updates[f] = tsVal(f);
    if (!Object.keys(updates).length) return;
    const [existing] = await db.query('SELECT id FROM platform_stats LIMIT 1');
    if (existing.length) {
      const set = Object.keys(updates).map(k => `\`${k}\`=?`).join(',');
      await db.query(`UPDATE platform_stats SET ${set}`, Object.values(updates));
    } else {
      if (cols.has('id')) updates.id = 1;
      const keys = Object.keys(updates);
      await db.query(`INSERT INTO platform_stats (${keys.map(k=>`\`${k}\``).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`, keys.map(k => updates[k]));
    }
  } catch (e) {
    console.error('refreshPlatformCounters:', e.message || e);
  }
}

// Live aggregates for the admin data API — computed from the existing tables
// on every request so admin numbers are never stale counters.
async function computeLivePlatformStats(db = pool) {
  const out = {};
  try {
    const [users] = await db.query('SELECT * FROM users');
    out.totalUsers = users.length;
    out.activeUsers = users.filter(isActiveUserRow).length;
    out.totalEarnings = users.reduce((s, u) => s + numeric(u.total_earning ?? u.totalEarning), 0);
    out.totalBalance = users.reduce((s, u) => s + numeric(u.balance), 0);
    out.agentsActive = users.filter(u => u.is_agent === 1 || u.is_agent === true || String(u.agent_status || '').toLowerCase() === 'approved').length;
  } catch (e) { console.error('live stats users:', e.message || e); }
  try {
    const [w] = await db.query('SELECT amount, currency, status FROM withdrawals');
    const inr = v => numeric(v.amount) * (String(v.currency || '').toUpperCase() === 'USDT' ? USDT_TO_INR : 1);
    // Total Withdrawals counts only approved/completed requests: pending,
    // rejected, cancelled and failed withdrawals are excluded.
    const valid = w.filter(r => isCompletedWithdrawal(r.status));
    out.totalWithdrawals = valid.reduce((s, r) => s + inr(r), 0);
    out.totalWithdrawalCount = valid.length;
    out.totalUsdtWithdrawals = valid.filter(r => String(r.currency || '').toUpperCase() === 'USDT').reduce((s, r) => s + numeric(r.amount), 0);
    const by = {};
    for (const r of w) {
      const st = String(r.status || 'pending').toLowerCase();
      by[st] = by[st] || { count: 0, amount: 0 };
      by[st].count += 1;
      by[st].amount += inr(r);
    }
    out.withdrawalsByStatus = by;
  } catch (e) { console.error('live stats withdrawals:', e.message || e); }
  try {
    const [[dep]] = await db.query('SELECT COALESCE(SUM(deposit_value_inr),0) AS s, COUNT(*) AS c FROM company_settlements');
    out.totalDeposits = numeric(dep.s);
    out.settlementsCount = numeric(dep.c);
  } catch (e) { console.error('live stats settlements:', e.message || e); }
  try {
    const [[pay]] = await db.query('SELECT COUNT(*) AS c FROM payments');
    out.paymentsCount = numeric(pay.c);
    const [[pp]] = await db.query('SELECT COUNT(*) AS c FROM processed_payments');
    out.processedPaymentsCount = numeric(pp.c);
    const [[dep2]] = await db.query('SELECT COUNT(*) AS c FROM deposits');
    out.depositsCount = numeric(dep2.c);
  } catch (e) { console.error('live stats payments:', e.message || e); }
  try {
    const [[com]] = await db.query('SELECT COALESCE(SUM(commission),0) AS s, COUNT(*) AS c FROM referral_commissions');
    out.totalCommissions = numeric(com.s);
    out.referralCommissionCount = numeric(com.c);
  } catch (e) { console.error('live stats commissions:', e.message || e); }
  try {
    const [[ts]] = await db.query('SELECT COALESCE(SUM(direct_total),0) AS direct, COALESCE(SUM(indirect_total),0) AS indirect, COALESCE(SUM(team_total),0) AS team, COALESCE(SUM(direct_active),0) AS active FROM user_team_stats');
    out.directTeam = numeric(ts.direct);
    out.indirectTeam = numeric(ts.indirect);
    out.totalTeam = numeric(ts.team);
    out.activeTeam = numeric(ts.active);
  } catch (e) { console.error('live stats team:', e.message || e); }
  try {
    const [apps] = await db.query('SELECT status FROM agent_applications');
    out.agentApplicationsPending = apps.filter(a => String(a.status || '').toLowerCase() === 'pending').length;
    out.agentApplicationsApproved = apps.filter(a => String(a.status || '').toLowerCase() === 'approved').length;
    out.agentApplicationsTotal = apps.length;
  } catch (e) { console.error('live stats agents:', e.message || e); }
  return out;
}

// True when the requesting session may see another user's payment secrets
// (UPI ID/QR, USDT address/QR): only the platform admin, never a peer user.
function isAdminCtx(ctx) {
  return !!(ctx && (ctx.isAdmin === true || isAdminUser(ctx.user)));
}

// True when the requested users row belongs to the requesting session.
function isSelfRead(ctx, row) {
  if (!ctx || !row) return false;
  const selfIds = [
    ctx.authUid,
    ctx.user && ctx.user.uid,
    ctx.user && ctx.user.custom_uid,
    ctx.user && ctx.user.customUID,
    ctx.user && ctx.user.auth_id
  ].filter(v => v !== undefined && v !== null && String(v) !== '').map(String);
  const rowIds = [row.uid, row.custom_uid, row.customUid, row.auth_id]
    .filter(v => v !== undefined && v !== null && String(v) !== '').map(String);
  return selfIds.some(id => rowIds.includes(id));
}

// Removes payment secrets from a users row that belongs to somebody else.
function stripUserPaymentSecrets(row) {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  delete copy.upi_id;
  delete copy.upiId;
  delete copy.upi_qr;
  delete copy.upiQr;
  delete copy.upiQrCode;
  delete copy.usdt_address;
  delete copy.usdtAddress;
  delete copy.usdt_qr_code;
  delete copy.usdtQrCode;
  return copy;
}

// Map key for whole-collection reads. rows keyed by uid (users/notifications)
// keep the historical key; payment-style tables use their unique ids so rows
// from the same user never overwrite each other in the map.
function collectionMapKey(table, row) {
  if (table === 'withdrawals') return String(row.id ?? rowKey(row));
  if (table === 'payments' || table === 'processed_payments') return String(row.payment_id ?? rowKey(row));
  if (table === 'company_settlements' || table === 'referral_commissions') return String(row.payment_id ?? rowKey(row));
  return rowKey(row);
}

// Payment-style tables are owner-scoped: a signed-in non-admin may only read
// their own rows (Profile history, own withdrawals), while the platform admin
// reads everything. Announcements/notifications are excluded on purpose.
const OWNER_FIELD_MAP = {
  withdrawals: ['uid', 'user_id'],
  payments: ['uid', 'user_id'],
  processed_payments: ['buyer_uid', 'buyer_id', 'uid'],
  deposits: ['uid', 'user_id'],
  referral_commissions: ['referrer_uid', 'uid'],
  // P0 SECURITY: every remaining cross-user table reachable through the node
  // read API is owner-scoped for non-admin sessions.
  notifications: ['user_id'],
  agent_salary_history: ['uid'],
  agent_daily_stats: ['uid'],
  agent_applications: ['uid', 'user_id']
};

// P0 SECURITY: cross-user financial/config collections are admin-only reads.
// (Auth tables and the audit ledger are not reachable through this API at all
// — tableName() is a closed root whitelist — but the financial/config tables
// below are.)
const ADMIN_ONLY_READ_TABLES = new Set([
  'company_settlements', 'agent_salary_backup', 'agent_salary_rules'
]);

// P0 SECURITY — non-admin writes to their own users/<uid> row are default-deny.
// Only profile/payment details, legacy team/referral display mirrors and
// value-checked agent-application fields pass through. Money, activation,
// commission, agent approval, role and identity fields are admin/server-only.
const OWN_WRITE_ALLOWED = new Set([
  'nickname', 'user_nickname', 'bankDetails', 'holder', 'upi_id', 'upi_qr',
  'usdt_address', 'usdt_network', 'usdt_qr_code',
  'name', 'phone', 'photo', 'user_photo', 'display_name', 'profile_photo',
  'directTeam', 'indirectTeam', 'totalTeam', 'activeDepositedReferrals',
  'principal_unlock_eligible', 'principalUnlockEligible',
  'referral_locked', 'referral_verified', 'referral_status',
  'agent_requested_capacity', 'agentRequestedCapacity',
  'agent_application_at', 'agentApplicationAt'
]);
const OWN_WRITE_IDENTITY_ONLY_IF_EMPTY = new Set(['uid', 'custom_uid', 'customUid', 'referral_code', 'referralCode', 'referralcode']);
const OWN_WRITE_PENDING_STATUS = new Set(['agent_status', 'agentStatus', 'agent_application_status', 'agentApplicationStatus']);
const OWN_WRITE_FINANCIAL_BACKFILL = new Set([
  'balance', 'total_earning', 'earningmonth', 'today_earning', 'yesterday_earning',
  'totaldeposit', 'isDeposited', 'total_deposit', 'totalBalance', 'totalbalance',
  'balance_inr', 'balance_usdt', 'monthly_earning'
]);
function isFalsyBackfill(v) {
  return v === 0 || v === '0' || v === false || v === null || v === undefined || v === '';
}
function filterOwnUserWrite(value, current) {
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith('auth')) continue; // server-owned identity (also stripped above)
    if (OWN_WRITE_ALLOWED.has(k)) { out[k] = v; continue; }
    if (OWN_WRITE_IDENTITY_ONLY_IF_EMPTY.has(k)) {
      const cur = current ? (current[k] !== undefined ? current[k] : current[String(k).toLowerCase()]) : null;
      if (cur === null || cur === undefined || String(cur) === '') out[k] = v;
      continue;
    }
    if (OWN_WRITE_PENDING_STATUS.has(k)) {
      if (String(v).toLowerCase() === 'pending') out[k] = v;
      continue;
    }
    if (OWN_WRITE_FINANCIAL_BACKFILL.has(k)) {
      // Legacy first-time backfill (Login.html): may only fill a financial field that is currently NULL with a zero/false value.
      // Existing amounts can never be changed by the row's own user.
      const cur = current ? current[k] : null;
      if ((cur === null || cur === undefined) && isFalsyBackfill(v)) out[k] = v;
      continue;
    }
    // default deny: balance/money, activation, commission, earnings, agent
    // approval/ID, salary, role, status and any unknown field.
  }
  return out;
}

function isOwnRow(ctx, table, row) {
  const fields = OWNER_FIELD_MAP[table];
  if (!fields || !row || !ctx) return false;
  const me = [ctx.authUid, ctx.user && ctx.user.uid, ctx.user && ctx.user.custom_uid,
    ctx.user && ctx.user.customUID, ctx.user && ctx.user.auth_id]
    .filter(v => v !== undefined && v !== null && String(v) !== '').map(String);
  if (!me.length) return false;
  return fields.some(f => row[f] !== undefined && row[f] !== null && String(row[f]) !== '' && me.includes(String(row[f])));
}

async function readPath(path, query = {}, ctx = {}) {
  const parts = rootPath(path);
  const root = parts[0];
  if (!root) return null;

  if (root === "referralCodeIndex" || root === "customUidIndex") {
    const [rows] = await pool.query("SELECT * FROM users");
    const out = {};
    for (const u of rows) {
      const code = String(u.referral_code || u.referralCode || "").trim().toUpperCase();
      const uid = String(u.uid || u.custom_uid || "").trim();
      const authUid = String(u.auth_id || "").trim();
      if (root === "referralCodeIndex" && code) {
        out[code] = { authUid, customUid: uid, uid, createdAt: u.created_at || u.createdAt || null };
      }
      if (root === "customUidIndex" && uid) {
        out[uid] = { authUid, referralCode: code, createdAt: u.created_at || u.createdAt || null };
      }
    }
    return parts[1] ? out[String(parts[1]).toUpperCase()] || null : out;
  }

  const table = tableName(root);
  if (!table) return null;
  // P0 SECURITY: cross-user financial/config collections are admin-only.
  if (ADMIN_ONLY_READ_TABLES.has(table) && !isAdminCtx(ctx)) return {};
  const cols = await columns(table);

  if (root === "platformStats" || root === "supportSettings") {
    // Platform counters are definition-derived, never trusted as stored:
    // recompute active users (existing isActiveUserRow definition) and total
    // withdrawals (completed-only, INR/USDT mapped) from the tables before
    // serving. The stored row is only a cache of this same computation —
    // rows removed outside the API (e.g. direct SQL cleanup) would otherwise
    // keep displaying stale or duplicated totals on the Home page until the
    // next write happens to refresh them.
    if (root === "platformStats") {
      try { await refreshPlatformCounters(); } catch (e) { console.error('platformStats read refresh:', e.message || e); }
    }
    const [rows] = await pool.query(`SELECT * FROM \`${table}\` LIMIT 1`);
    const row = rows[0] || null;
    // Nested reads (e.g. platformStats/totalWithdrawals) must return the field
    // value, not the whole row — the Home page subscribes per field.
    if (parts.length > 1) return (row && row[parts[1]] !== undefined) ? row[parts[1]] : null;
    return row;
  }

  if (root === "users") {
    const adminRead = isAdminCtx(ctx);
    if (parts.length === 1) {
      const [rows] = await pool.query("SELECT * FROM users");
      const out = {};
      rows.forEach(r => {
        // P0 SECURITY: profiles are own-only for non-admin sessions. Team
        // membership is served by /api/team (aggregates), referrals look up
        // codes via referralCodeIndex, and admins use the admin data API.
        if (!adminRead && !isSelfRead(ctx, r)) return;
        let row = normalizeUserRow(r);
        // Never leak one user's UPI/USDT details to another signed-in user.
        if (!adminRead) row = stripUserPaymentSecrets(row);
        out[rowKey(r)] = row;
      });
      return out;
    }
    const u = await findUser(parts[1]);
    if (!u) return null;
    // Dashboard reads hit this path constantly: keep Today/Yesterday/Monthly
    // earning correct at the date boundary before serving the row.
    const row = normalizeUserRow(await applyEarningRollover(u));
    // Ownership: a signed-in non-admin session may only read its OWN profile
    // row. Cross-user profile/balance/earnings are never returned here —
    // team/member data is served by /api/team (aggregates only) and admins
    // use the admin data API. The website only ever subscribes to its own
    // `users/<uid>` node, so this does not change any website behaviour.
    if (!adminRead && !isSelfRead(ctx, u)) return null;
    return row;
  }

  if (parts.length === 1) {
    const adminRead = isAdminCtx(ctx);
    const ownerFields = OWNER_FIELD_MAP[table];
    const [rows] = await pool.query(`SELECT * FROM \`${table}\` LIMIT 5000`);
    const out = {};
    rows.forEach(r => {
      // Non-admins only ever receive their own rows from owner-scoped tables.
      // Broadcast notifications (empty recipient) stay visible to every
      // signed-in user — targeted rows remain owner-only.
      if (!adminRead && ownerFields && !isOwnRow(ctx, table, r)) {
        const isBroadcast = table === 'notifications' && (r.user_id === null || r.user_id === undefined || String(r.user_id) === '');
        if (!isBroadcast) return;
      }
      out[collectionMapKey(table, r)] = sanitizeReadRow(table, r, ctx);
    });
    return out;
  }

  const pk = primaryCandidate(cols);
  if (!pk) return null;
  const [rows] = await pool.query(`SELECT * FROM \`${table}\` WHERE \`${pk}\`=? LIMIT 1`, [parts[parts.length - 1]]);
  const row = rows[0] || null;
  if (!row) return null;
  if (!isAdminCtx(ctx) && OWNER_FIELD_MAP[table] && !isOwnRow(ctx, table, row)) return null;
  return sanitizeReadRow(table, row, ctx);
}

// Withdrawal QR images are stored on the request row for backend/admin
// verification only. Regular users never see them (their own or anyone's);
// the admin data API keeps them so the admin can verify the correct user's QR.
function sanitizeReadRow(table, row, ctx = {}) {
  if (table === "withdrawals" && row && typeof row === "object" && "upi_qr" in row && !isAdminCtx(ctx)) {
    const copy = { ...row };
    delete copy.upi_qr;
    return copy;
  }
  return row;
}

async function writePath(path, method, value) {
  const parts = rootPath(path);
  const root = parts[0];
  if (!root) throw new Error("Invalid data path.");

  if (root === "referralCodeIndex" || root === "customUidIndex") {
    return { ok: true };
  }

  const table = tableName(root);
  if (!table) throw new Error(`Unsupported data path: ${root}`);

  if (method === "DELETE") {
    await deleteRow(table, parts);
    if (root === "withdrawals" || root === "users") await refreshPlatformCounters();
    return { ok: true };
  }

  if (method === "PATCH" || method === "PUT") {
    await upsertRow(table, parts.slice(1), value || {}, method);
    if (root === "users") await refreshTeamStatsAfterUserWrite([parts[1], value && value.uid, value && value.custom_uid]);
    if (root === "withdrawals") await refreshPlatformCounters();
    return { ok: true };
  }

  throw new Error("Unsupported write method.");
}

// -----------------------------------------------------------------------------
// Authentication & Setup
// -----------------------------------------------------------------------------

async function ensureAuthTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_accounts (
      uid VARCHAR(64) PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      uid VARCHAR(64) NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      created_at DATETIME NOT NULL,
      INDEX(uid), INDEX(expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash CHAR(64) PRIMARY KEY,
      uid VARCHAR(64) NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL,
      last_seen_at DATETIME NOT NULL,
      INDEX(uid), INDEX(expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS company_settlements (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      payment_id VARCHAR(255) NOT NULL UNIQUE,
      buyer_uid VARCHAR(64) NOT NULL,
      currency VARCHAR(10) NOT NULL,
      package_amount DECIMAL(18,6) NOT NULL,
      gross_inr DECIMAL(18,2) NOT NULL,
      commission_inr DECIMAL(18,2) NOT NULL DEFAULT 0,
      company_net_inr DECIMAL(18,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'settled',
      created_at DATETIME NOT NULL,
      INDEX(buyer_uid), INDEX(created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_team_stats (
      uid VARCHAR(64) PRIMARY KEY,
      direct_total INT NOT NULL DEFAULT 0,
      direct_active INT NOT NULL DEFAULT 0,
      indirect_total INT NOT NULL DEFAULT 0,
      team_total INT NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_applications (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      uid VARCHAR(64) NOT NULL,
      name VARCHAR(255),
      phone VARCHAR(50),
      status VARCHAR(30) DEFAULT 'pending',
      applied_at DATETIME NOT NULL,
      INDEX(uid)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(test, "hex"), Buffer.from(hash, "hex"));
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const AUTH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

async function issueToken(uid) {
  await ensureAuthTable();
  const raw = crypto.randomBytes(32).toString('hex');
  const payload = Buffer.from(String(uid), 'utf8').toString('base64url');
  const unsigned = `${payload}.${raw}`;
  const signature = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(unsigned).digest('base64url');
  const token = `${unsigned}.${signature}`;
  const now = new Date();
  const expires = new Date(Date.now() + AUTH_TOKEN_TTL_MS);
  await pool.query(
    'INSERT INTO auth_sessions(token_hash,uid,expires_at,created_at,last_seen_at) VALUES(?,?,?,?,?)',
    [tokenHash(token), uid, expires, now, now]
  );
  return token;
}

async function verifyToken(token) {
  const t = String(token || '').trim();
  const parts = t.split('.');
  if (parts.length !== 3) return null;
  const unsigned = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac('sha256', AUTH_TOKEN_SECRET).update(unsigned).digest('base64url');
  if (parts[2] !== expected) return null;
  let uid = '';
  try { uid = Buffer.from(parts[0], 'base64url').toString('utf8'); } catch { return null; }
  if (!uid) return null;
  await ensureAuthTable();
  const [rows] = await pool.query(
    'SELECT uid FROM auth_sessions WHERE token_hash=? AND expires_at>NOW() LIMIT 1',
    [tokenHash(t)]
  );
  return rows[0]?.uid || null;
}

async function authFromRequest(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  let token = '';

  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      token = authHeader.slice(7).trim();
    } else {
      token = authHeader.trim();
    }
  }

  if (!token && req.query?.token) {
    token = String(req.query.token).trim();
  }

  if (!token) return null;
  const authUid = await verifyToken(token);
  if (!authUid) return null;
  let user = await findUser(authUid);
  if (!user) {
    // The users table stores the public UID (custom UID), not the internal
    // auth id, so resolve the profile through the auth account's email.
    const account = await getAuthAccountByUid(authUid);
    if (account?.email) user = await findUserByEmail(account.email);
  }
  return { authUid, user };
}

async function requireAuth(req, res, next) {
  try {
    const auth = await authFromRequest(req);
    if (!auth?.user) return res.status(401).json({ error: 'Login required.' });
    req.auth = auth;
    next();
  } catch (e) {
    console.error('auth middleware', e);
    res.status(401).json({ error: 'Authentication failed.' });
  }
}

function isAdminUser(user) {
  if (!user) return false;
  return String(user.uid || user.custom_uid || '').toUpperCase() === 'UM0001' ||
         (String(user.auth_id || '').trim() === String(process.env.BIP_AUTH_UID || '').trim() && String(process.env.BIP_AUTH_UID || '').trim() !== '') ||
         user.is_admin === 1 || user.is_admin === true || user.admin === true ||
         String(user.role || '').toLowerCase() === 'admin';
}

// MAIN ADMIN = the platform owner identity only (UM0001 or the configured
// BIP_AUTH_UID). Financial controls, payment settings, manual deposits,
// commission reports and analytics are gated on this — backend-enforced, so
// no secondary admin role (admin_users: user_management / support / admin)
// can reach them through altered requests or direct API calls.
function isMainAdminUser(user) {
  if (!user) return false;
  if (String(user.uid || user.custom_uid || '').toUpperCase() === 'UM0001') return true;
  const envAuth = String(process.env.BIP_AUTH_UID || '').trim();
  return envAuth !== '' && String(user.auth_id || '').trim() === envAuth;
}

// Secondary admin roles live in the owner-configured admin_users table
// (role: admin | user_management | support). Fail-closed: unknown user, a
// deactivated row or an unknown role all resolve to null.
async function activeAdminRole(uid) {
  if (!uid) return null;
  try {
    const [rows] = await pool.query(
      "SELECT role, active FROM admin_users WHERE LOWER(user_id)=LOWER(?) LIMIT 1", [String(uid)]
    );
    if (!rows.length || !Number(rows[0].active)) return null;
    const r = String(rows[0].role || '').toLowerCase();
    return ['admin', 'user_management', 'support'].includes(r) ? r : null;
  } catch (e) {
    return null;
  }
}

// Main-Admin-only gate for financial controls (Phase 2 permission rules).
async function requireMainAdmin(req, res, next) {
  try {
    const auth = await authFromRequest(req);
    if (!auth?.user) return res.status(401).json({ error: 'Login required.' });
    if (!isMainAdminUser(auth.user)) return res.status(403).json({ error: 'Main Admin authorization required.' });
    req.auth = auth;
    next();
  } catch (e) {
    console.error('main admin middleware error', e);
    res.status(401).json({ error: 'Authentication failed.' });
  }
}

// Resolves the platform Admin's public UID from the database (never hardcoded
// into the UI): used by the Agent program so Profile can show the Admin ID.
async function findAdminUid() {
  try {
    const [rows] = await pool.query("SELECT uid FROM users WHERE uid=? LIMIT 1", [BIP_JOIN_CODE]);
    if (rows.length && rows[0].uid) return String(rows[0].uid);
  } catch (e) {
    console.error("findAdminUid:", e.message || e);
  }
  return String(process.env.BIP_USER_ID || BIP_JOIN_CODE);
}

async function requireAdmin(req, res, next) {
  try {
    const auth = await authFromRequest(req);
    if (!auth?.user) return res.status(401).json({ error: 'Login required.' });
    if (isAdminUser(auth.user)) {
      req.auth = auth;
      req.auth.adminRole = 'main';
      return next();
    }
    // Secondary admins (owner-configured admin_users rows) get general
    // management endpoints only. Financial/Main-only endpoints sit behind
    // requireMainAdmin and stay unreachable regardless of this role.
    const secRole = await activeAdminRole(String(auth.user.uid || auth.user.custom_uid || auth.user.id || ''));
    if (secRole) {
      req.auth = auth;
      req.auth.adminRole = secRole;
      return next();
    }
    return res.status(403).json({ error: 'Admin authorization required.' });
  } catch (e) {
    console.error('admin middleware error', e);
    res.status(401).json({ error: 'Authentication failed.' });
  }
}

async function getAuthAccountByUid(uid) {
  await ensureAuthTable();
  const [rows] = await pool.query("SELECT * FROM auth_accounts WHERE uid=? LIMIT 1", [uid]);
  return rows[0] || null;
}

async function getAuthAccountByEmail(email) {
  await ensureAuthTable();
  const [rows] = await pool.query("SELECT * FROM auth_accounts WHERE LOWER(email)=LOWER(?) LIMIT 1", [email]);
  return rows[0] || null;
}

async function sendResetEmail(email, resetUrl) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!key || !from) {
    if (process.env.NODE_ENV !== "production") return { sent: false, localResetUrl: resetUrl };
    throw new Error("Email service is not configured. Set RESEND_API_KEY and RESEND_FROM_EMAIL.");
  }
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "EarningPay Password Reset",
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6">
        <h2>EarningPay</h2>
        <p>Use the button below to reset your password.</p>
        <p><a href="${resetUrl}" style="display:inline-block;padding:10px 18px;background:#d4af37;color:#111;text-decoration:none;border-radius:8px">Reset Password</a></p>
        <p>This link expires in 30 minutes and can be used only once.</p>
        <p>If you did not request this, ignore this email.</p>
      </div>`
    })
  });
  if (!resp.ok) throw new Error("Unable to send password reset email.");
  return { sent: true };
}

function normalizeReferralInput(body) {
  return String(
    body?.referralCode ?? body?.referral_code ?? body?.referredBy ?? body?.referred_by ??
    body?.referrerUid ?? body?.referrer_uid ?? body?.sponsor ?? ''
  ).trim().toUpperCase();
}

async function generateUniqueCustomUid() {
  const cols = await columns('users');
  if (!cols.has('uid') && !cols.has('custom_uid')) return 'U' + String(Math.floor(10000 + Math.random() * 90000)) + 'M';
  for (let i = 0; i < 200; i++) {
    const code = 'U' + String(10000 + crypto.randomInt(0, 90000)) + 'M';
    const field = cols.has('uid') ? 'uid' : 'custom_uid';
    const [rows] = await pool.query(`SELECT 1 FROM users WHERE \`${field}\`=? LIMIT 1`, [code]);
    if (!rows.length) return code;
  }
  throw new Error('Unable to generate a unique user ID.');
}

async function generateUniqueReferralCode() {
  const cols = await columns('users');
  const field = cols.has('referral_code') ? 'referral_code' : (cols.has('referralCode') ? 'referralCode' : null);
  if (!field) return 'MU' + String(10000 + crypto.randomInt(0, 90000)) + String.fromCharCode(65 + crypto.randomInt(0, 26));
  for (let i = 0; i < 200; i++) {
    const code = 'MU' + String(10000 + crypto.randomInt(0, 90000)) + String.fromCharCode(65 + crypto.randomInt(0, 26));
    const [rows] = await pool.query(`SELECT 1 FROM users WHERE UPPER(\`${field}\`)=? LIMIT 1`, [code]);
    if (!rows.length) return code;
  }
  throw new Error('Unable to generate a unique referral code.');
}

async function insertUserProfile(authUid, email, body, customUid, referralCode, referredBy) {
  const cols = await columns('users');
  const nowMs = Number(Date.now());
  
  const profile = {
    uid: customUid,
    custom_uid: customUid,
    auth_id: authUid,
    email,
    name: String(body?.name || body?.fullName || body?.full_name || '').trim(),
    phone: String(body?.phone || body?.mobile || '').trim(),
    referral_code: referralCode,
    referralCode: referralCode,
    referral_locked: 1,
    referral_verified: 1,
    referral_status: 'verified',
    referred_by: referredBy || null,
    referred_by_uid: referredBy || null,
    referredByUid: referredBy || null,
    referred_by_user_id: referredBy || null,
    referredByUserId: referredBy || null,
    activation_status: 'inactive',
    isDeposited: 0,
    created_at: nowMs,
    createdAt: nowMs,
    updatedAt: nowMs
  };

  const writable = pickWritable(cols, profile);
  const keys = Object.keys(writable);
  if (!keys.length) throw new Error('users table does not contain writable profile columns.');
  
  const marks = keys.map(() => '?').join(',');
  await pool.query(`INSERT INTO users (${keys.map(k=>`\`${k}\``).join(',')}) VALUES (${marks})`, keys.map(k=>writable[k]));
  return { customUid, referralCode, referredBy: referredBy || null };
}

// -----------------------------------------------------------------------------
// Auth Endpoints
// -----------------------------------------------------------------------------

app.post("/api/auth/register", async (req, res) => {
  try {
    if (await systemToggleEnabled('pause_registrations')) {
      return res.status(503).json({ error: 'Registration abhi band hai. (Registrations paused by Main Admin.)', code: 'system/registrations-paused' });
    }
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Please enter a valid email address.", code: "auth/invalid-email" });
    if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters long.", code: "auth/weak-password" });
    await ensureAuthTable();
    if (await getAuthAccountByEmail(email)) return res.status(409).json({ error: "Email already exists.", code: "auth/email-already-in-use" });

    const authUid = "auth_" + crypto.randomBytes(12).toString("hex");
    const customUid = await generateUniqueCustomUid();
    const referralCode = await generateUniqueReferralCode();
    const referralInput = normalizeReferralInput(req.body);
    let referredBy = null;
    if (referralInput && referralInput !== BIP_JOIN_CODE) {
      const referrer = await findUser(referralInput);
      if (!referrer) return res.status(400).json({ error: "Invalid referral code or referrer ID." });
      referredBy = String(referrer.uid || referrer.custom_uid || referrer.auth_id || referrer.id);
    } else if (referralInput === BIP_JOIN_CODE) {
      referredBy = BIP_JOIN_CODE;
    }

    await pool.query("INSERT INTO auth_accounts(uid,email,password_hash,created_at,updated_at) VALUES(?,?,?,NOW(),NOW())", [authUid, email, hashPassword(password)]);
    await insertUserProfile(authUid, email, req.body || {}, customUid, referralCode, referredBy);
    // Team counters are re-derived here (absolute values from the referral
    // tree, never hand-incremented) for the new member's referrer and its
    // whole upline, so stored Profile/Home/Admin counts are correct the
    // moment a referred user registers. Writes NO funds and no balances —
    // commission/wallet crediting still happens only at verified settlement.
    if (referredBy) {
      // Every attributed join refreshes the upline, INCLUDING the default BIP
      // code (UM0001) when it resolves to a real user row: buildTeamTree
      // counts those users in the admin's team, so the stored counters must
      // agree with the live /api/team computation.
      try {
        const referrerUser = await findUser(referredBy);
        if (referrerUser) await refreshUplineTeamStats(referrerUser);
      } catch (e) {
        console.error("register team-stats refresh:", e.message || e);
      }
    }
    const token = await issueToken(authUid);
    // LIVE MODE (by request): registration performs NO crediting of funds and
    // NO incremental counter bumps. New users start at zero balance and zero
    // referrals. Upline team counters are re-derived below (absolute values
    // recomputed from the referral tree), never incremented by hand, so stored
    // Profile/Home/Admin counts are correct immediately after signup;
    // settlement-time commission crediting (50%/60%) is unchanged.
    broadcastRealtime({ type: 'user.created', uid: customUid, authUid });
    res.json({ uid: customUid, authUid, email, token, referralCode, referredBy });
  } catch (e) {
    console.error("register", e);
    res.status(500).json({ error: e.message || "Registration failed." });
  }
});

// ----------------------------------------------------------------------
// TEST-mode mobile OTP session (Android TEST APK).
// Minimal, additive endpoints: no SMS is sent and no existing route,
// business rule or website behaviour is changed. The generated code is
// returned to the requesting client — the same test pattern the website
// already uses for its browser-generated OTP.
const MOBILE_OTP_STORE = new Map(); // normalizedPhone -> { otp, expires, attempts }
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
function otpDigits(v) { return String(v || '').replace(/\D/g, ''); }
function otpPhoneKey(digits, dial) {
  const d = otpDigits(digits); const cc = otpDigits(dial);
  if (cc && d.startsWith(cc)) return d;
  if (cc) return cc + d;
  return d;
}
async function findUsersByPhoneMatch(digits, dial) {
  const d = otpDigits(digits);
  if (!d) return [];
  const cc = otpDigits(dial);
  const candidates = [d];
  if (cc && !d.startsWith(cc)) candidates.push(cc + d);
  if (d.length > 10) candidates.push(d.slice(-10));
  const [rows] = await pool.query('SELECT * FROM users');
  return rows.filter(u => {
    const p = otpDigits(u.phone || u.mobile || u.phoneNumber || u.phone_number);
    if (!p) return false;
    return candidates.some(c => c && (p === c || p.endsWith(c)));
  });
}
app.post('/api/auth/otp/request', async (req, res) => {
  try {
    const digits = otpDigits(req.body?.phone);
    const dial = String(req.body?.countryCode || '');
    if (digits.length < 6) return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    const matches = await findUsersByPhoneMatch(digits, dial);
    const user = matches.find(u => u.auth_id) || matches[0];
    if (!user) return res.status(404).json({ error: 'No account found for this mobile number. Please register first.' });
    const otp = String(crypto.randomInt(100000, 999999));
    const key = otpPhoneKey(digits, dial);
    MOBILE_OTP_STORE.set(key, { otp, expires: Date.now() + OTP_TTL_MS, attempts: 0 });
    // TEST build: the code is echoed back so the app can display it on-screen.
    return res.json({ ok: true, testMode: true, otp, expiresInMinutes: 5 });
  } catch (e) {
    console.error('otp request', e);
    res.status(500).json({ error: 'Could not request an OTP. Please try again.' });
  }
});
app.post('/api/auth/otp/verify', async (req, res) => {
  try {
    const digits = otpDigits(req.body?.phone);
    const dial = String(req.body?.countryCode || '');
    const code = String(req.body?.otp || '').trim();
    const key = otpPhoneKey(digits, dial);
    const rec = MOBILE_OTP_STORE.get(key);
    if (!rec) return res.status(400).json({ error: 'OTP not found. Please request a new OTP.' });
    if (Date.now() > rec.expires) { MOBILE_OTP_STORE.delete(key); return res.status(400).json({ error: 'OTP expired. Please request a new one.' }); }
    rec.attempts += 1;
    if (rec.attempts > OTP_MAX_ATTEMPTS) { MOBILE_OTP_STORE.delete(key); return res.status(400).json({ error: 'Too many attempts. Please request a new OTP.' }); }
    if (rec.otp !== code) return res.status(401).json({ error: 'Invalid OTP. Please check the code and try again.' });
    MOBILE_OTP_STORE.delete(key);
    const matches = await findUsersByPhoneMatch(digits, dial);
    const user = matches.find(u => u.auth_id) || matches[0];
    if (!user) return res.status(404).json({ error: 'No account found for this mobile number. Please register first.' });
    if (!user.auth_id) return res.status(400).json({ error: 'This account must login with email and password.' });
    const token = await issueToken(user.auth_id);
    res.json({
      uid: user.uid || user.custom_uid || user.auth_id,
      authUid: user.auth_id,
      email: user.email || '',
      name: user.name || user.fullName || user.full_name || '',
      phone: user.phone || user.mobile || '',
      token,
      referralCode: user.referral_code || user.referralCode || null
    });
  } catch (e) {
    console.error('otp verify', e);
    res.status(500).json({ error: 'OTP verification failed. Please try again.' });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const identifier = String(req.body?.email || req.body?.uid || req.body?.userId || "").trim();
    const password = String(req.body?.password || "");
    const account = identifier.includes('@') ? await getAuthAccountByEmail(identifier.toLowerCase()) : null;
    let authAccount = account;
    if (!authAccount && identifier) {
      const user = await findUser(identifier);
      if (user?.auth_id) authAccount = await getAuthAccountByUid(user.auth_id);
    }
    if (!authAccount || !verifyPassword(password, authAccount.password_hash)) {
      // Security monitoring (U049): record the failed attempt so repeated
      // guessing is visible in the audit trail. The attempted PASSWORD is
      // never stored — only the identifier the caller typed and the source IP.
      await logAdminAction({
        adminUid: 'system',
        action: 'login_failed',
        referenceId: String(identifier).slice(0, 160),
        metadata: { identifier: String(identifier).slice(0, 160), ip: String(req.ip || '').slice(0, 60) }
      });
      return res.status(401).json({ error: "Invalid Email or Password.", code: "auth/invalid-credential" });
    }

    let user = await findUser(authAccount.uid);
    if (!user && authAccount.email) {
      user = await findUserByEmail(authAccount.email);
    }
    if (!user) {
      const customUid = await generateUniqueCustomUid();
      const referralCode = await generateUniqueReferralCode();
      await insertUserProfile(authAccount.uid, authAccount.email, {}, customUid, referralCode, BIP_JOIN_CODE);
      user = await findUser(authAccount.uid);
    }

    const token = await issueToken(authAccount.uid);
    res.json({
      uid: user?.uid || user?.custom_uid || authAccount.uid,
      authUid: authAccount.uid,
      email: authAccount.email,
      name: user?.name || user?.fullName || user?.full_name || "",
      phone: user?.phone || user?.mobile || "",
      token,
      referralCode: user?.referral_code || user?.referralCode || null
    });
  } catch (e) {
    console.error("login", e);
    res.status(500).json({ error: e.message || "Login failed." });
  }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
  const u = await applyEarningRollover(req.auth.user);
  res.json({
    uid: u.uid || u.custom_uid || u.id,
    authUid: req.auth.authUid,
    email: u.email,
    name: u.name || u.fullName || u.full_name || "",
    phone: u.phone || u.mobile || "",
    user: u,
    isAdmin: isAdminUser(u),
    adminUid: await findAdminUid()
  });
});

app.post("/api/auth/logout", requireAuth, async (req, res) => {
  const h = String(req.headers.authorization || req.headers.Authorization || '');
  const token = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : String(req.query?.token || '').trim();
  if (token) await pool.query('DELETE FROM auth_sessions WHERE token_hash=?', [tokenHash(token)]);
  res.json({ loggedOut: true });
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "Please enter your email address." });
    const account = await getAuthAccountByEmail(email);
    if (!account) return res.json({ sent: true });
    const token = crypto.randomBytes(32).toString("hex");
    const hash = tokenHash(token);
    const now = new Date();
    const expires = new Date(Date.now() + RESET_TTL_MS);
    await pool.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE uid=? AND used_at IS NULL", [account.uid]);
    await pool.query(
      "INSERT INTO password_reset_tokens(uid,token_hash,expires_at,created_at) VALUES(?,?,?,?)",
      [account.uid, hash, expires, now]
    );
    const resetUrl = `${RESET_BASE_URL.replace(/\/+$/,"")}/Login.html?reset=${encodeURIComponent(token)}`;
    const result = await sendResetEmail(account.email, resetUrl);
    res.json(result);
  } catch (e) {
    console.error("forgot-password", e);
    res.status(500).json({ error: e.message || "Failed to send reset email." });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const token = String(req.body?.token || "");
    const password = String(req.body?.password || "");
    if (!token || password.length < 6) return res.status(400).json({ error: "Invalid reset request." });
    const [rows] = await pool.query(
      "SELECT * FROM password_reset_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>NOW() LIMIT 1",
      [tokenHash(token)]
    );
    if (!rows.length) return res.status(400).json({ error: "This reset link is invalid or expired." });
    const row = rows[0];
    await pool.query("UPDATE auth_accounts SET password_hash=?,updated_at=NOW() WHERE uid=?", [hashPassword(password), row.uid]);
    await pool.query("UPDATE password_reset_tokens SET used_at=NOW() WHERE id=?", [row.id]);
    res.json({ reset: true });
  } catch (e) {
    console.error("reset-password", e);
    res.status(500).json({ error: e.message || "Unable to reset password." });
  }
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  try {
    const newPassword = String(req.body?.password || req.body?.newPassword || "");
    const oldPassword = String(req.body?.oldPassword || req.body?.currentPassword || "");
    if (newPassword.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters long." });

    const requested = String(req.body?.uid || "").trim();
    const target = requested ? await findUser(requested) : req.auth.user;
    if (!target) return res.status(404).json({ error: "User account not found." });

    const sameUser = String(target.auth_id || target.uid || target.id) === String(req.auth.user.auth_id || req.auth.user.uid || req.auth.user.id) ||
      String(target.email || "").toLowerCase() === String(req.auth.user.email || "").toLowerCase();
    if (!sameUser && !isAdminUser(req.auth.user)) return res.status(403).json({ error: "Not authorized for this account." });

    // Resolve the account ONLY from the target user's own credentials —
    // never from the caller's auth uid, so an admin session editing another
    // account can never resolve to the admin's own account.
    const authUid = String(target.auth_id || "").trim();
    const account = (authUid ? await getAuthAccountByUid(authUid) : null) || (target.email ? await getAuthAccountByEmail(String(target.email).toLowerCase()) : null);
    if (!account) return res.status(404).json({ error: "Account not found." });

    if (oldPassword && !verifyPassword(oldPassword, account.password_hash)) {
      return res.status(400).json({ error: "Current password is incorrect." });
    }

    await pool.query("UPDATE auth_accounts SET password_hash=?,updated_at=NOW() WHERE uid=?", [hashPassword(newPassword), account.uid]);
    res.json({ changed: true });
  } catch (e) {
    console.error("change-password", e);
    res.status(500).json({ error: e.message || "Unable to change password." });
  }
});

app.delete("/api/auth/account/:uid", requireAuth, async (req, res) => {
  try {
    const requested = String(req.params.uid || "").trim();
    const me = req.auth.user;
    const target = requested ? await findUser(requested) : me;
    if (!target) {
      // The account may have been created but the profile not linked yet.
      const orphan = await getAuthAccountByUid(requested) || (await getAuthAccountByEmail(String(me.email || "").toLowerCase()));
      if (!orphan) return res.status(404).json({ error: "User account not found." });
      await pool.query("DELETE FROM auth_sessions WHERE uid=?", [orphan.uid]);
      await pool.query("DELETE FROM auth_accounts WHERE uid=?", [orphan.uid]);
      return res.json({ deleted: true });
    }

    const sameUser = String(target.auth_id || target.uid || target.id) === String(me.auth_id || me.uid || me.id) ||
      String(target.email || "").toLowerCase() === String(me.email || "").toLowerCase();
    if (!sameUser && !isAdminUser(me)) return res.status(403).json({ error: "Not authorized for this account." });
    // Platform admin / system records must never be removed through this route.
    if (isAdminUser(target)) return res.status(403).json({ error: "Admin accounts cannot be deleted." });

    const publicUid = String(target.uid || target.custom_uid || target.id || "");
    // Target-scoped account resolution: the caller's auth uid must never be
    // used here, otherwise deleting another user could wipe the admin's
    // own sessions/tokens.
    const authUid = String(target.auth_id || "").trim();
    const account = (authUid ? await getAuthAccountByUid(authUid) : null) || (target.email ? await getAuthAccountByEmail(String(target.email).toLowerCase()) : null);
    const accountUid = account ? account.uid : authUid;
    const referredBy = target.referred_by || target.referredBy || null;
    await pool.query("DELETE FROM auth_sessions WHERE uid=?", [accountUid]);
    await pool.query("DELETE FROM password_reset_tokens WHERE uid=?", [accountUid]);
    if (account) await pool.query("DELETE FROM auth_accounts WHERE uid=?", [account.uid]);
    // Permanent removal of every user-scoped operational row so the account
    // can never be resurrected by a later login: profile, sessions, team
    // stats, notifications, agent records, UPI/QR (inside the users row) and
    // the user's own withdrawal/payment/deposit records. Platform-level
    // records (company_settlements, salary history, platform stats, other
    // users' referral income) are intentionally left untouched.
    if (publicUid) {
      await pool.query("DELETE FROM users WHERE uid=?", [publicUid]);
      await pool.query("DELETE FROM user_team_stats WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM referral_stats WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM notifications WHERE user_id IN (?,?)", [publicUid, accountUid]).catch(() => {});
      await pool.query("DELETE FROM agent_applications WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM agent_daily_stats WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM deposits WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM payments WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM processed_payments WHERE buyer_uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM withdrawals WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM withdrawal_requests_v2 WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM company_settlements WHERE buyer_uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM course_email_logs WHERE uid=?", [publicUid]).catch(() => {});
      await pool.query("DELETE FROM referral_commissions WHERE referrer_uid=? OR buyer_uid=?", [publicUid, publicUid]).catch(() => {});
    }
    try {
      await refreshPlatformCounters();
      if (referredBy && referredBy !== BIP_JOIN_CODE) {
        const referrerUser = await findUser(referredBy);
        if (referrerUser) await saveTeamStats(referrerUser, await calculateTeamStats(referrerUser));
      }
    } catch (e) { console.error("delete-account counters:", e.message || e); }
    if (!sameUser) {
      await logAdminAction({
        adminUid: String(me.uid || me.custom_uid || me.id || ""),
        action: "user_deleted",
        targetUid: publicUid,
        metadata: { email: target.email || null, agent: !!(target.agent_id || target.agentId) }
      });
    }
    try { broadcastRealtime({ type: "user.deleted", uid: publicUid }); } catch (e) {}
    res.json({ deleted: true });
  } catch (e) {
    console.error("delete-account", e);
    res.status(500).json({ error: e.message || "Unable to delete account." });
  }
});

// -----------------------------------------------------------------------------
// Agent Application Endpoint
// -----------------------------------------------------------------------------

app.post("/api/agent/apply", requireAuth, async (req, res) => {
  try {
    await ensureAuthTable();
    const user = req.auth.user;
    // Admin accounts can never be agents — this also stops stray admin
    // self-applications from cluttering (and confusing) the review list.
    if (isAdminUser(user)) {
      return res.status(403).json({ error: "Admin accounts cannot apply as agents." });
    }
    const uid = user.uid || user.custom_uid || user.id;
    const name = req.body?.name || user.name || user.fullName || "";
    const phone = req.body?.phone || user.phone || user.mobile || "";

    const [existing] = await pool.query("SELECT * FROM agent_applications WHERE uid=? LIMIT 1", [uid]);
    if (existing.length && String(existing[0].status || "").toLowerCase() === "pending") {
      return res.status(400).json({ error: "Agent application already pending." });
    }

    // applied_at / updated_at are bigint epoch-ms columns: never pass NOW()
    // or a Date object into them (schema-metadata driven insert).
    const now = Date.now();
    const acols = await columns("agent_applications");
    const candidate = {
      uid,
      user_id: uid,
      userId: uid,
      name,
      phone,
      email: user.email || null,
      status: "pending",
      agent_status: "pending",
      agentStatus: "pending",
      applied_at: now,
      appliedAt: now,
      updated_at: now,
      updatedAt: now
    };
    const keys = Object.keys(candidate).filter(k => acols.has(k) && candidate[k] !== undefined);
    if (existing.length) {
      const setKeys = keys.filter(k => k !== "uid");
      await pool.query(`UPDATE agent_applications SET ${setKeys.map(k=>`\`${k}\`=?`).join(",")} WHERE uid=?`, [...setKeys.map(k=>candidate[k]), uid]);
    } else {
      assertRequiredColumns("agent_applications", await columnMeta("agent_applications"), keys);
      await pool.query(`INSERT INTO agent_applications (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>candidate[k]));
    }

    // Mirror the pending status onto the users row so Profile shows it right away.
    try {
      await updateUserFields(uid, {
        agent_status: "pending", agentStatus: "pending",
        agent_application_status: "pending", agentApplicationStatus: "pending"
      });
    } catch (e) { console.error("agent apply user sync:", e.message || e); }
    broadcastRealtime({ type: "data.changed", path: "users/" + uid, method: "PATCH" });
    res.json({ success: true, message: "Agent application submitted successfully." });
  } catch (e) {
    console.error("Agent Apply Error:", e);
    res.status(500).json({ error: e.message || "Failed to submit agent application." });
  }
});

// Admin review of agent applications: approve or reject. The approving admin's
// public UID is stored in agent_approved_by so Profile can display the real
// Admin ID from the database (never a hardcoded value).
app.post("/api/agent/approve", requireAdmin, async (req, res) => {
  try {
    const targetUid = String(req.body?.uid || "").trim();
    const action = String(req.body?.action || "approve").toLowerCase();
    if (!targetUid) return res.status(400).json({ error: "User UID is required." });
    if (!["approve", "reject"].includes(action)) return res.status(400).json({ error: "Action must be approve or reject." });
    const target = await findUser(targetUid);
    if (!target) return res.status(404).json({ error: "User not found." });

    const admin = req.auth.user;
    const adminUid = String(admin.uid || admin.custom_uid || admin.id || "");
    const targetKey = String(target.uid || target.custom_uid || target.id);
    const now = Date.now();
    const status = action === "approve" ? "approved" : "rejected";

    let agentId = String(target.agent_id || target.agentId || "").trim();
    if (action === "approve" && !agentId) {
      for (let i = 0; i < 200 && !agentId; i++) {
        const cand = "AG" + String(10000 + crypto.randomInt(0, 90000)) + String.fromCharCode(65 + crypto.randomInt(0, 26));
        const [dupe] = await pool.query("SELECT 1 FROM users WHERE agent_id=? LIMIT 1", [cand]);
        if (!dupe.length) agentId = cand;
      }
      if (!agentId) throw new Error("Unable to generate a unique agent ID.");
    }

    const approved = action === "approve";
    // The Admin Panel selects the approved daily salary level at approval
    // time ("Save Level" reuses the same endpoint for already-approved agents).
    const dailyCapacity = Number(req.body?.dailyCapacity);
    const userUpdates = {
      agent_status: status, agentStatus: status,
      agent_application_status: status, agentApplicationStatus: status,
      agent_approved: approved ? 1 : 0, agentApproved: approved ? 1 : 0,
      is_agent: approved ? 1 : 0, isAgent: approved ? 1 : 0,
      updatedAt: now
    };
    if (approved) {
      Object.assign(userUpdates, {
        agent_id: agentId, agentId: agentId,
        agent_approved_by: adminUid, agentApprovedBy: adminUid,
        agent_approved_at: now, agentApprovedAt: now
      });
      if (Number.isFinite(dailyCapacity) && dailyCapacity > 0) {
        Object.assign(userUpdates, {
          agent_daily_capacity: dailyCapacity, agentDailyCapacity: dailyCapacity,
          agent_salary_level: dailyCapacity, agentSalaryLevel: dailyCapacity
        });
      }
    }
    await updateUserFields(targetKey, userUpdates);

    // Keep the admin review trail in agent_applications in sync.
    try {
      const [appRows] = await pool.query("SELECT uid FROM agent_applications WHERE uid=? LIMIT 1", [targetKey]);
      if (appRows.length) {
        await pool.query("UPDATE agent_applications SET status=?, agent_status=?, agentStatus=?, updated_at=? WHERE uid=?", [status, status, status, now, targetKey]);
      } else {
        const acols = await columns("agent_applications");
        const cand2 = {
          uid: targetKey, user_id: targetKey, userId: targetKey,
          name: target.name || "", phone: target.phone || "", email: target.email || null,
          status, agent_status: status, agentStatus: status,
          applied_at: now, appliedAt: now, updated_at: now, updatedAt: now
        };
        const k2 = Object.keys(cand2).filter(k => acols.has(k) && cand2[k] !== undefined);
        await pool.query(`INSERT INTO agent_applications (${k2.map(k=>`\`${k}\``).join(",")}) VALUES (${k2.map(()=>"?").join(",")})`, k2.map(k=>cand2[k]));
      }
    } catch (e) { console.error("agent application sync:", e.message || e); }

    await logAdminAction({
      adminUid: adminUid,
      action: approved ? "agent_approved" : "agent_rejected",
      targetUid: targetKey,
      referenceId: agentId || null,
      metadata: { dailyCapacity: Number.isFinite(dailyCapacity) ? dailyCapacity : null, approved }
    });
    broadcastRealtime({ type: approved ? "agent.approved" : "agent.rejected", uid: targetKey, agentId: agentId || null });
    broadcastRealtime({ type: "data.changed", path: "users/" + targetKey, method: "PATCH" });
    res.json({ success: true, status, uid: targetKey, agentId: agentId || null, adminUid });
  } catch (e) {
    console.error("agent approve", e);
    res.status(500).json({ error: e.message || "Unable to update agent application." });
  }
});

// -----------------------------------------------------------------------------
// Local Data Adapter
// -----------------------------------------------------------------------------

app.get("/api/local/node", requireAuth, async (req, res) => {
  try {
    const ctx = { authUid: req.auth && req.auth.authUid, user: req.auth && req.auth.user };
    const value = await readPath(req.query.path, req.query, ctx);
    let out = value;
    const equalTo = req.query.equalTo;
    const orderByChild = req.query.orderByChild;
    if (equalTo !== undefined && out && typeof out === "object") {
      const filtered = {};
      for (const [k, v] of Object.entries(out)) {
        if (v && String(v[orderByChild] ?? "") === String(equalTo)) filtered[k] = v;
      }
      out = filtered;
    }
    res.json({ value: out });
  } catch (e) {
    console.error("node GET", e);
    res.status(500).json({ error: e.message || "Unable to read data." });
  }
});

async function nodeWrite(req, res) {
  try {
    const parts = rootPath(req.query.path);
    let value = req.body?.value;
    // Everything except the user's own profile (and the index no-ops) is
    // admin-only: non-admin sessions must never write withdrawals,
    // notifications, platform stats, salary or settlement data.
    const ADMIN_ONLY_WRITE_ROOTS = new Set([
      "withdrawals", "deposits", "payments", "processedPayments", "referralCommissions",
      "companySettlements", "platformStats", "supportSettings", "packages",
      "agentDailyStats", "agentSalaryBackup", "agentSalaryHistory", "agentSalaryRules",
      "agentApplications", "notifications"
    ]);
    if (ADMIN_ONLY_WRITE_ROOTS.has(parts[0]) && !isAdminUser(req.auth && req.auth.user)) {
      return res.status(403).json({ error: "Admin authorization required." });
    }
    if (parts[0] === "users") {
      const me = req.auth && req.auth.user;
      const adminSession = isAdminUser(me);
      if (!adminSession && !parts[1]) {
        return res.status(403).json({ error: "Not authorized." });
      }
      if (parts[1]) {
        const key = String(parts[1]);
        const mine = [me && me.uid, me && me.custom_uid, me && me.customUID, me && me.auth_id, req.auth && req.auth.authUid]
          .filter(v => v !== undefined && v !== null && String(v) !== "").map(String);
        const isOwn = mine.includes(key);
        if (!adminSession && !isOwn) {
          return res.status(403).json({ error: "Not authorized to modify this user record." });
        }
        // P0 SECURITY: a non-admin session may only write the allow-listed
        // profile fields of its OWN row (see filterOwnUserWrite). Financial,
        // activation, commission, agent-approval and role fields are dropped.
        // Filtering happens BEFORE the server stamps auth_id below so the
        // stamped identity survives an otherwise-empty payload.
        if (!adminSession && value && typeof value === "object") {
          let current = null;
          try { current = await findUser(key); } catch (e) { current = null; }
          value = filterOwnUserWrite(value, current);
        }
        // The auth link is owned by the server: ignore any client-supplied
        // identity field and stamp the row with the session's auth id.
        if (isOwn && value && typeof value === "object" && req.auth && req.auth.authUid) {
          value = Object.assign({}, value);
          delete value.auth_id;
          delete value.authId;
          delete value.auth_uid;
          delete value.authUid;
          value.auth_id = String(req.auth.authUid);
        }
      }
    }
    await writePath(req.query.path, req.method, value);
    broadcastRealtime({ type: "data.changed", path: String(req.query.path || ""), method: req.method });
    res.json({ ok: true, value: value ?? null });
  } catch (e) {
    console.error("node WRITE", e);
    res.status(500).json({ error: e.message || "Unable to write data." });
  }
}
app.put("/api/local/node", requireAuth, nodeWrite);
app.patch("/api/local/node", requireAuth, nodeWrite);
app.delete("/api/local/node", requireAuth, nodeWrite);

// -----------------------------------------------------------------------------
// Payment Settlement & Package Commission Logic
// -----------------------------------------------------------------------------

function packageRate(currency, amount) {
  const c = String(currency || "INR").toUpperCase();
  const a = Number(amount || 0);
  if (c === "INR" && a === 100) return 0.50; // 50% Commission
  if (c === "INR" && a === 200) return 0.60; // 60% Commission
  if (c === "USDT" && a === 10) return 0.50; // 50% Commission
  if (c === "USDT" && a === 20) return 0.60; // 60% Commission
  return 0;
}

function numeric(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function isoDate(d = new Date()) { return d.toISOString().slice(0, 10); }

// DATE columns come back from mysql2 as JS Date objects; normalize every
// stored date/month marker to an ISO key before comparing with isoDate().
function dateKey(v) {
  if (v === undefined || v === null || v === "") return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) return dateKey(parsed);
  return null;
}

function monthKey(v) {
  if (v === undefined || v === null || v === "") return null;
  const m = /^(\d{4}-\d{2})/.exec(String(v).trim());
  if (m) return m[1];
  const dk = dateKey(v);
  return dk ? dk.slice(0, 7) : null;
}

// -----------------------------------------------------------------------------
// Daily / Monthly earning rollover (date-boundary safe, database-driven)
// Today / Yesterday / Monthly earning live in paired snake_case + camelCase
// columns; both mirrors are always written together so every page renders the
// same database-backed numbers. Runs lazily on read and before crediting.
// -----------------------------------------------------------------------------
async function applyEarningRollover(user, db = pool) {
  if (!user) return user;
  try {
    const cols = await columns("users");
    const updates = {};
    const today = isoDate();
    const month = today.slice(0, 7);

    // --- daily rollover: previous day moves to Yesterday, then ages out ---
    if (cols.has("today_earning_date")) {
      const recDate = dateKey(user.today_earning_date) || dateKey(user.todayEarningDate);
      const curToday = numeric(user.today_earning ?? user.todayEarning);
      if (recDate === null && curToday > 0) {
        // Legacy credit without a timestamp: attribute it to today so it is not lost.
        updates.today_earning_date = today;
        if (cols.has("todayEarningDate")) updates.todayEarningDate = today;
      } else if (recDate !== today) {
        const yesterday = isoDate(new Date(Date.now() - 86400000));
        const carry = recDate === yesterday ? curToday : 0;
        updates.today_earning = 0;
        if (cols.has("todayEarning")) updates.todayEarning = 0;
        updates.today_earning_date = today;
        if (cols.has("todayEarningDate")) updates.todayEarningDate = today;
        updates.yesterday_earning = carry;
        if (cols.has("yesterdayEarning")) updates.yesterdayEarning = carry;
        if (cols.has("yesterday_earning_date")) updates.yesterday_earning_date = carry ? yesterday : null;
        if (cols.has("yesterdayEarningDate")) updates.yesterdayEarningDate = carry ? yesterday : null;
      }
    }

    // --- monthly rollover: expired month archives to previous_monthly_earning ---
    if (cols.has("monthly_earning_month")) {
      const recMonth = monthKey(user.monthly_earning_month) || monthKey(user.monthlyEarningMonth);
      const curMonthly = numeric(user.monthly_earning ?? user.monthlyEarning);
      if (recMonth === null && curMonthly > 0) {
        // Legacy credit without a month marker: attribute it to the current month.
        updates.monthly_earning_month = month;
        if (cols.has("monthlyEarningMonth")) updates.monthlyEarningMonth = month;
      } else if (recMonth !== month) {
        const now = new Date();
        const prevMonth = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))).slice(0, 7);
        const archive = recMonth === prevMonth ? curMonthly : 0;
        updates.monthly_earning = 0;
        if (cols.has("monthlyEarning")) updates.monthlyEarning = 0;
        updates.monthly_earning_month = month;
        if (cols.has("monthlyEarningMonth")) updates.monthlyEarningMonth = month;
        if (cols.has("previous_monthly_earning")) updates.previous_monthly_earning = archive;
        if (cols.has("previousMonthlyEarning")) updates.previousMonthlyEarning = archive;
      }
    }

    if (!Object.keys(updates).length) return user;
    const target = user.uid || user.custom_uid || user.auth_id || user.id;
    if (!target) return user;
    return await updateUserFields(target, updates, db);
  } catch (e) {
    console.error("earning rollover:", e.message || e);
    return user;
  }
}

// Recompute + persist team statistics for a user and every ancestor in its
// referral upline (direct referrer, then that user's referrer, ...). The
// visited set prevents loops from circular referral data; maxDepth caps cost.
async function refreshUplineTeamStats(startUser, maxDepth = 20) {
  let current = startUser;
  const seen = new Set();
  let depth = 0;
  while (current && depth < maxDepth) {
    const ids = [current.uid, current.custom_uid, current.auth_id, current.id]
      .map(v => String(v ?? "").trim()).filter(Boolean);
    const key = ids.join("|");
    if (!key || seen.has(key)) break;
    seen.add(key);
    await saveTeamStats(current, await calculateTeamStats(current));
    current = await findReferrerFromBuyer(current);
    depth += 1;
  }
}

async function updateUserFields(uid, updates, db = pool) {
  const user = await findUser(uid);
  if (!user) throw new Error("User account not found.");
  const cols = await columns("users");
  const writable = pickWritable(cols, updates);
  // Keep every balance/deposit mirror in sync whenever a writer changes the
  // authoritative value. The Admin Panel reads `balance_inr`/`total_deposit`
  // first and effectiveBalanceInr() takes max(balance, USDT columns), so a
  // stale mirror would either show old money or re-inflate the balance.
  // (Shared with upsertRow — see syncUserMoneyMirrors.)
  syncUserMoneyMirrors(cols, writable);
  const keys = Object.keys(writable);
  if (!keys.length) return user;
  const setSql = keys.map(k => `\`${k}\`=?`).join(",");
  const vals = keys.map(k => writable[k]);
  const pk = (user.uid && cols.has("uid")) ? "uid" : ((user.auth_id && cols.has("auth_id")) ? "auth_id" : (cols.has("id") ? "id" : "uid"));
  const idVal = user[pk];
  if (idVal === undefined || idVal === null || String(idVal) === "") throw new Error("User record is missing its primary key value.");
  await db.query(`UPDATE users SET ${setSql} WHERE \`${pk}\`=?`, [...vals, idVal]);
  return { ...user, ...writable };
}

async function findReferrerFromBuyer(buyer) {
  const candidates = [
    buyer.referred_by_user_id, buyer.referredByUserId,
    buyer.referrer_uid, buyer.referrerUid,
    buyer.referred_by_uid, buyer.referredByUid, buyer.referred_by
  ].map(v => String(v ?? "").trim()).filter(Boolean);

  for (const c of candidates) {
    const u = await findUser(c);
    if (u) return u;
  }
  return null;
}

async function directActiveCount(referrer, db = pool) {
  const cols = await columns("users");
  const fields = ["referred_by_user_id","referredByUserId","referrer_uid","referrerUid","referred_by_uid","referredByUid","referred_by"].filter(f => cols.has(f));
  if (!fields.length) return 0;
  const ids = [...new Set([referrer.auth_id, referrer.uid, referrer.custom_uid, referrer.id].map(v => String(v ?? "").trim()).filter(Boolean))];
  if (!ids.length) return 0;
  const where = fields.map(f => `(${ids.map(() => `\`${f}\`=?`).join(" OR ")})`).join(" OR ");
  const params = [];
  for (const f of fields) for (const id of ids) params.push(id);
  const [rows] = await db.query(`SELECT * FROM users WHERE ${where}`, params);
  return rows.filter(u => numeric(u.totaldeposit) > 0 || u.isDeposited === 1 || u.isDeposited === true || String(u.activation_status || "").toLowerCase() === "active").length;
}

// -----------------------------------------------------------------------------
// AUTOMATIC PRINCIPAL UNLOCK — REMOVED (manual-only policy).
// The helper that used to live here (unlockPrincipalIfEligible) executed on
// every payment settlement for the buyer and their referrer. Its eligibility
// rules are documented for reference and remain enforced where they still
// apply: INR activation currency, principal not already unlocked, >= 30 active
// direct depositors, principal amount > 0. Settlement no longer calls it — the
// ONLY unlock execution path is POST /api/admin/unlock-principal (requireMain
// Admin + confirmation + audit + idempotency). The withdrawal availability
// threshold (activeDirect >= 30 ? balance : balance - principal) is untouched.
// -----------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// SHARED REFERRAL-COMMISSION SERVICE — the ONE implementation of referral
// commission rules, extracted verbatim from settleSuccessfulPayment so that
// gateway settlements AND Main-Admin manual deposits share identical
// eligibility checks, the existing 50%/60% rates (never a new rate), the
// referrer wallet credit, the ledger insert and per-paymentId idempotency.
// Returns { commission, referrerRate, referrer, isSelfReferral } — commission
// is 0 when the referrer is ineligible, the referral is self-made, the rate
// falls outside the existing buckets, or this paymentId was already credited.
// ---------------------------------------------------------------------------
async function creditReferralCommission({ buyer, buyerUid, currency, depositValueInr, packageAmount, packageName, paymentId, fallbackRate, now = new Date(), db = pool }) {
  let commission = 0;
  let referrerRate = 0;
  const referrer = await findReferrerFromBuyer(buyer);
  const isSelfReferral = !!referrer && (
    String(referrer.uid || referrer.custom_uid || referrer.id) === String(buyerUid) ||
    (!!buyer?.auth_id && String(referrer.auth_id || '') === String(buyer.auth_id))
  );
  if (referrer && !isSelfReferral) {
    // OWNER RULE (restated 2026-10): the commission rate is ALWAYS the
    // REFERRRED user's purchased-package rate — INR 100 = 50%, INR 200 = 60%,
    // USDT 10 = 50%, USDT 20 = 60%. The referrer's own locked tier
    // (permanent_commission_rate, set from THEIR purchase) previously took
    // precedence and paid 60% on a ₹100 referral whenever the referrer had
    // bought the bigger package — contradicting the documented rule that the
    // rate follows the referred user's package, not the referrer's. The tier
    // field is retained for history only and no longer selects the rate.
    referrerRate = numeric(fallbackRate);
    if (referrerRate > 1) referrerRate = referrerRate / 100;

    if (referrerRate === 0.5 || referrerRate === 0.6) {
      commission = Number((depositValueInr * referrerRate).toFixed(2));
      const rcCols = await columns("referral_commissions");
      const rcId = paymentId;
      let already = false;
      if (rcCols.has("payment_id")) {
        const [r] = await db.query("SELECT * FROM referral_commissions WHERE payment_id=? LIMIT 1", [rcId]);
        already = r.length > 0;
      }
      if (!already) {
        const refUid = referrer.uid || referrer.custom_uid || referrer.auth_id || referrer.id;
        // Cross the date boundary first so today/monthly counters are correct,
        // then credit the commission into the rolled-forward values.
        const rolled = await applyEarningRollover(referrer, db);
        const refBalance = effectiveBalanceInr(rolled);
        const todayStr = isoDate();
        const monthStr = todayStr.slice(0, 7);
        const earnedTotal = numeric(rolled.total_earning ?? rolled.totalEarning);
        const earnedMonth = numeric(rolled.monthly_earning ?? rolled.monthlyEarning);
        const earnedToday = numeric(rolled.today_earning ?? rolled.todayEarning);
        await updateUserFields(refUid, {
          balance: refBalance + commission,
          totalbalance: refBalance + commission,
          totalBalance: refBalance + commission,
          total_earning: earnedTotal + commission,
          totalEarning: earnedTotal + commission,
          monthly_earning: earnedMonth + commission,
          monthlyEarning: earnedMonth + commission,
          monthly_earning_month: monthStr,
          monthlyEarningMonth: monthStr,
          today_earning: earnedToday + commission,
          todayEarning: earnedToday + commission,
          today_earning_date: todayStr,
          todayEarningDate: todayStr,
          last_referral_commission: commission,
          last_referral_commission_rate: referrerRate,
          last_referral_payment_id: paymentId
        }, db);
        const obj = {
          payment_id: paymentId,
          buyer_uid: buyerUid,
          referrer_uid: refUid,
          deposit_value_inr: depositValueInr,
          commission_rate: referrerRate,
          commission: commission,
          currency,
          package_amount: packageAmount,
          package_name: packageName,
          direct: 1,
          indirect: 0,
          created_at: now
        };
        const writable = pickWritable(rcCols, obj);
        const keys = Object.keys(writable);
        if (keys.length) {
          await db.query(`INSERT INTO referral_commissions (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>writable[k]));
        }
      }
    }
  }
  return { commission, referrerRate, referrer, isSelfReferral };
}

async function settleSuccessfulPayment(data, buyerUid, db = pool) {
  const paymentId = String(data.paymentId || data.transactionId || "").trim();
  const currency = String(data.currency || "INR").toUpperCase();
  const packageAmount = numeric(data.packageAmount);
  const packageName = String(data.packageName || "");
  if (!paymentId) throw new Error("Payment ID is required.");
  if (!(packageAmount > 0)) throw new Error("Package amount is invalid.");
  if (!["INR","USDT"].includes(currency)) throw new Error("Unsupported currency.");

  const pcols = await columns("processed_payments");
  if (pcols.has("payment_id")) {
    const [rows] = await db.query("SELECT * FROM processed_payments WHERE payment_id=? LIMIT 1", [paymentId]);
    if (rows.length) return { duplicate: true, paymentId };
  }

  let buyer = await findUser(buyerUid);
  if (!buyer) throw new Error("Logged-in user profile was not found.");

  const rate = packageRate(currency, packageAmount);
  if (!rate) throw new Error("Unsupported package amount.");

  // Admin-managed availability (Admin Panel → Packages): when the catalog
  // holds a row for this exact package and it is disabled, NEW purchases
  // are refused. Historical settlements, commissions and payouts are never
  // affected — this runs before any write, and packages that no longer have
  // a catalog row keep the original built-in rate behaviour.
  try {
    await ensurePackagesTable();
    const [pkgRows] = await pool.query("SELECT active FROM packages WHERE currency=? AND amount=? LIMIT 1", [currency, packageAmount]);
    if (pkgRows.length && !Number(pkgRows[0].active)) throw new Error("This package is currently unavailable.");
  } catch (e) {
    if (String(e && e.message) === "This package is currently unavailable.") throw e;
    console.error("package availability check:", e.message || e);
  }

  const now = new Date();
  const depositValueInr = currency === "USDT" ? packageAmount * USDT_TO_INR : packageAmount;
  const existingSuccessful = String(buyer.lastPaymentId || buyer.last_payment_id || "") === paymentId;

  let buyerUpdates = {};
  if (!existingSuccessful) {
    buyerUpdates = {
      totaldeposit: numeric(buyer.totaldeposit) + depositValueInr,
      totalDeposit: numeric(buyer.totalDeposit) + depositValueInr,
      isDeposited: true,
      activation_status: "active",
      activationStatus: "active",
      activation_currency: currency,
      activationCurrency: currency,
      activation_package: packageAmount,
      activationPackage: packageAmount,
      activation_package_amount: packageAmount,
      activationPackageAmount: packageAmount,
      activation_package_name: packageName,
      activationPackageName: packageName,
      permanent_commission_rate: rate,
      permanentCommissionRate: rate,
      commissionRate: rate,
      commission_rate: rate,
      commissionTierLocked: true,
      commission_tier_locked: true,
      lastPaymentId: paymentId,
      last_payment_id: paymentId,
      lastTransactionId: paymentId,
      last_transaction_id: paymentId,
      activation_date: now.toISOString().slice(0,10),
      activationDate: now.toISOString().slice(0,10)
    };
    buyer = await updateUserFields(buyerUid, buyerUpdates, db);
  }

  // ONE shared commission service (see creditReferralCommission above) —
  // identical rules for every settlement source.
  const { commission, referrerRate, referrer } = await creditReferralCommission({
    buyer, buyerUid, currency, depositValueInr, packageAmount, packageName,
    paymentId, fallbackRate: rate, now, db
  });

  const activeDirects = referrer ? await directActiveCount(referrer, db) : 0;
  // MANUAL-ONLY PRINCIPAL UNLOCK (policy change): settlement no longer executes
  // any automatic unlock for the buyer or the referrer. Principal is released
  // ONLY through POST /api/admin/unlock-principal (Main Admin confirm + audit
  // row + idempotency). The settlement record and response keep the exact same
  // fields — they now always report unlocked=false / 0.
  const buyerUnlock = { unlocked: false, unlockAmount: 0 };
  const refUnlock = { unlocked: false, unlockAmount: 0 };

  if (pcols.has("payment_id")) {
    const obj = {
      payment_id: paymentId,
      paymentId: paymentId,
      buyer_uid: buyerUid,
      buyerUid: buyerUid,
      status: "settled",
      commission,
      currency,
      package_amount: packageAmount,
      packageAmount: packageAmount,
      referrer_rate: referrerRate,
      referrerRate: referrerRate,
      principal_unlocked: buyerUnlock.unlocked ? 1 : 0,
      principalUnlocked: buyerUnlock.unlocked ? 1 : 0,
      principal_unlock_amount: buyerUnlock.unlockAmount,
      principalUnlockAmount: buyerUnlock.unlockAmount,
      referrer_principal_unlocked: refUnlock.unlocked ? 1 : 0,
      referrerPrincipalUnlocked: refUnlock.unlocked ? 1 : 0,
      created_at: now.getTime(),
      createdAt: now.getTime(),
      settled_at: now.getTime(),
      settledAt: now.getTime()
    };
    const writable = pickWritable(pcols, obj);
    const keys = Object.keys(writable);
    assertRequiredColumns("processed_payments", await columnMeta("processed_payments"), keys);
    if (keys.length) {
      await db.query(`INSERT INTO processed_payments (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>writable[k]));
    }
  }

  // Purchase/order record: the payments table is the canonical order log for a
  // successful package purchase and is used by the commission/settlement system.
  const payCols = await columns("payments");
  if (payCols.has("payment_id")) {
    const [existingPayment] = await db.query("SELECT payment_id FROM payments WHERE payment_id=? LIMIT 1", [paymentId]);
    if (!existingPayment.length) {
      const paymentObj = {
        payment_id: paymentId,
        uid: buyerUid,
        currency,
        package_amount: packageAmount,
        status: "settled",
        transaction_id: String(data.transactionId || paymentId).slice(0, 200),
        gateway_reference: String(data.gatewayReference || data.transactionId || paymentId).slice(0, 200),
        commission,
        commission_rate: referrerRate,
        referrer_uid: referrer ? String(referrer.uid || referrer.custom_uid || referrer.auth_id || referrer.id || "") : null,
        referrer_rate: referrerRate,
        deposit_value_inr: depositValueInr,
        active_direct_users: activeDirects,
        principal_unlocked: buyerUnlock.unlocked ? 1 : 0,
        principal_unlock_amount: buyerUnlock.unlockAmount,
        settled_at: now
      };
      const writablePay = pickWritable(payCols, paymentObj);
      const keysPay = Object.keys(writablePay);
      assertRequiredColumns("payments", await columnMeta("payments"), keysPay);
      if (keysPay.length) {
        await db.query(`INSERT INTO payments (${keysPay.map(k=>`\`${k}\``).join(",")}) VALUES (${keysPay.map(()=>"?").join(",")})`, keysPay.map(k=>writablePay[k]));
      }
    }
  }

  return {
    settled: true,
    paymentId,
    commission,
    referrerRate,
    depositValueInr,
    activeDirectUsers: activeDirects,
    principalUnlocked: buyerUnlock.unlocked,
    principalUnlockAmount: buyerUnlock.unlockAmount,
    referrerPrincipalUnlocked: refUnlock.unlocked
  };
}

// -----------------------------------------------------------------------------
// Realtime Stream & Team Referral Tree
// -----------------------------------------------------------------------------
const realtimeClients = new Set();
function broadcastRealtime(event) {
  const payload = `data: ${JSON.stringify({ ...event, at: Date.now() })}\n\n`;
  for (const res of [...realtimeClients]) {
    try { res.write(payload); } catch { realtimeClients.delete(res); }
  }
}

app.get('/api/realtime/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'connected', at: Date.now() })}\n\n`);
  realtimeClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch {} }, 20000);
  req.on('close', () => { clearInterval(heartbeat); realtimeClients.delete(res); });
});

function userIdentifiers(user) {
  return new Set([user?.uid, user?.custom_uid, user?.customUID, user?.auth_id, user?.id, user?.referral_code, user?.referralCode]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(v => String(v).trim().toUpperCase()));
}

function referralValues(user) {
  return [user?.referred_by, user?.referredBy, user?.referred_by_uid, user?.referredByUid,
    user?.referred_by_user_id, user?.referredByUserId, user?.referrer_uid, user?.referrerUid,
    user?.referral_by, user?.referralBy, user?.sponsor, user?.sponsor_code, user?.sponsorCode,
    user?.upline, user?.parent_id, user?.parentId, user?.ref_by, user?.refBy, user?.inviter,
    user?.invite_code, user?.inviteCode].filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    .map(v => String(v).trim().toUpperCase());
}

function isActiveMember(user) {
  if (!user) return false;
  return user.isDeposited === true || user.isDeposited === 1 ||
    numeric(user.totaldeposit ?? user.total_deposit ?? user.totalDeposit) > 0 ||
    ['active','activated','successful','paid'].includes(String(user.activation_status ?? user.activationStatus ?? '').toLowerCase());
}

async function loadAllUsers() {
  const [rows] = await pool.query('SELECT * FROM users');
  return rows.map(r => normalizeUserRow(r));
}

function buildTeamTree(rootUser, allUsers) {
  const rootIds = userIdentifiers(rootUser);
  const byParent = new Map();
  for (const u of allUsers) {
    const key = referralValues(u).find(v => v);
    if (!key) continue;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(u);
  }
  const direct = [];
  for (const id of rootIds) for (const u of (byParent.get(id) || [])) if (u !== rootUser) direct.push(u);
  const seen = new Set(direct.map(u => String(u.id ?? u.uid ?? u.auth_id)));
  const queue = direct.map(u => ({u, level:1}));
  const descendants = [];
  while (queue.length) {
    const {u, level} = queue.shift();
    descendants.push({ user: u, level });
    const ids = userIdentifiers(u);
    for (const id of ids) {
      for (const child of (byParent.get(id) || [])) {
        const k = String(child.id ?? child.uid ?? child.auth_id);
        if (seen.has(k)) continue;
        seen.add(k);
        queue.push({u:child, level:level+1});
      }
    }
  }
  const activeDirect = direct.filter(isActiveMember).length;
  return { direct, descendants, activeDirect, indirect: descendants.filter(x => x.level > 1).map(x => x.user), totalTeam: descendants.length };
}

async function calculateTeamStats(user) {
  const all = await loadAllUsers();
  const tree = buildTeamTree(user, all);
  return { directTotal: tree.direct.length, directActive: tree.activeDirect, indirectTotal: tree.indirect.length, teamTotal: tree.totalTeam };
}

async function saveTeamStats(user, stats) {
  const uid = String(user.uid || user.custom_uid || user.auth_id || user.id);
  await pool.query(`INSERT INTO user_team_stats(uid,direct_total,direct_active,indirect_total,team_total,updated_at)
    VALUES(?,?,?,?,?,NOW()) ON DUPLICATE KEY UPDATE direct_total=VALUES(direct_total),direct_active=VALUES(direct_active),indirect_total=VALUES(indirect_total),team_total=VALUES(team_total),updated_at=NOW()`,
    [uid, stats.directTotal, stats.directActive, stats.indirectTotal, stats.teamTotal]);

  // The Team and Profile pages read these counters from the users row, so keep
  // them in sync with the computed team tree (real data, no placeholders).
  try {
    const ucols = await columns("users");
    if (ucols.has("uid")) {
      const counters = pickWritable(ucols, {
        directTeam: stats.directTotal,
        directReferrals: stats.directTotal,
        direct_referrals: stats.directTotal,
        indirectTeam: stats.indirectTotal,
        indirectReferrals: stats.indirectTotal,
        totalTeam: stats.teamTotal,
        totalTeamSize: stats.teamTotal,
        activeDepositedReferrals: stats.directActive,
        direct_active_count: stats.directActive,
        activeDirect: stats.directActive
      });
      const ckeys = Object.keys(counters);
      if (ckeys.length) {
        await pool.query(`UPDATE users SET ${ckeys.map(k=>`\`${k}\`=?`).join(",")} WHERE \`uid\`=?`, [...ckeys.map(k=>counters[k]), uid]);
      }
    }
  } catch (e) {
    console.error("saveTeamStats users counters:", e.message || e);
  }
}

async function refreshTeamStatsAfterUserWrite(keys) {
  try {
    let row = null;
    for (const k of [].concat(keys || [])) {
      if (!k) continue;
      row = await findUser(k);
      if (row) break;
    }
    if (!row) return;
    // The written user plus its whole referral upline re-derive their stats
    // from the database relationships (direct/indirect/active/total).
    await refreshUplineTeamStats(row);
  } catch (e) {
    console.error("team stats refresh:", e.message || e);
  }
}

app.get('/api/team/:uid', requireAuth, async (req, res) => {
  const requested = String(req.params.uid || '').trim();
  const me = req.auth.user;
  const target = isAdminUser(me) ? await findUser(requested) : me;
  if (!target) return res.status(404).json({ error: 'User not found.' });
  const all = await loadAllUsers();
  const tree = buildTeamTree(target, all);
  const direct = tree.direct.map(u => ({ uid:u.uid || u.custom_uid || u.id, referralCode:u.referral_code || u.referralCode || null, active:isActiveMember(u) }));
  const indirect = tree.indirect.map(u => ({ uid:u.uid || u.custom_uid || u.id, referralCode:u.referral_code || u.referralCode || null, active:isActiveMember(u) }));
  const stats = { directTotal:tree.direct.length, directActive:tree.activeDirect, indirectTotal:tree.indirect.length, teamTotal:tree.totalTeam };
  await saveTeamStats(target, stats);
  res.json({ success:true, userUid:target.uid || target.custom_uid || target.id, ...stats, direct, indirect });
});

async function settleCompanyRecord(paymentId, buyerUid, currency, packageAmount, commission, now, extra = {}, db = pool) {
  const grossInr = currency === 'USDT' ? Number((packageAmount * USDT_TO_INR).toFixed(2)) : Number(packageAmount.toFixed(2));
  const net = Number((grossInr - numeric(commission)).toFixed(2));
  const [rows] = await db.query('SELECT id FROM company_settlements WHERE payment_id=? LIMIT 1', [paymentId]);
  if (!rows.length) {
    const csCols = await columns('company_settlements');
    const meta = await columnMeta('company_settlements');
    const tsVal = (name, date) => /int/.test(meta.get(name)?.type || '') ? date.getTime() : date;
    const candidate = {
      payment_id: paymentId,
      buyer_uid: buyerUid,
      currency,
      package_amount: packageAmount,
      deposit_value_inr: numeric(extra.depositValueInr ?? packageAmount),
      gross_inr: grossInr,
      company_gross_inr: grossInr,
      commission: numeric(commission),
      commission_inr: numeric(commission),
      commission_rate: numeric(extra.commissionRate),
      company_net_inr: net,
      status: 'settled',
      settled_at: tsVal('settled_at', now),
      created_at: tsVal('created_at', now)
    };
    const insKeys = Object.keys(candidate).filter(k => csCols.has(k) && candidate[k] !== undefined);
    assertRequiredColumns('company_settlements', meta, insKeys);
    await db.query(`INSERT INTO company_settlements (${insKeys.map(k=>`\`${k}\``).join(',')}) VALUES (${insKeys.map(()=>'?').join(',')})`, insKeys.map(k=>candidate[k]));
  }
  const cols = await columns('platform_stats');
  if (cols.size) {
    const [r] = await db.query('SELECT * FROM platform_stats LIMIT 1');
    const current = r[0] || {};
    const updates = {};
    for (const f of ['total_deposits','totalDeposit','total_deposit','company_revenue','companyRevenue','total_revenue','totalRevenue']) if (cols.has(f)) updates[f] = numeric(current[f]) + grossInr;
    for (const f of ['total_commissions','totalCommission','total_commission']) if (cols.has(f)) updates[f] = numeric(current[f]) + numeric(commission);
    for (const f of ['company_net','companyNet','net_revenue','netRevenue']) if (cols.has(f)) updates[f] = numeric(current[f]) + net;
    const psMeta = await columnMeta('platform_stats');
    for (const f of ['updated_at','updatedAt']) if (cols.has(f)) updates[f] = /int/.test(psMeta.get(f)?.type || '') ? now.getTime() : now;
    if (Object.keys(updates).length) {
      if (r[0]) {
        const set = Object.keys(updates).map(k=>`\`${k}\`=?`).join(',');
        await db.query(`UPDATE platform_stats SET ${set}`, Object.values(updates));
      } else {
        if (cols.has('id') && updates.id === undefined) updates.id = 1;
        const keys=Object.keys(updates); await db.query(`INSERT INTO platform_stats (${keys.map(k=>`\`${k}\``).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`, keys.map(k=>updates[k]));
      }
    }
  }
  return {grossInr, commissionInr:numeric(commission), companyNetInr:net};
}

const settlementsInFlight = new Set();

async function completeSettlement(data, buyerUid) {
  if (!buyerUid) throw new Error("Authenticated buyer could not be resolved.");
  const paymentKey = String(data.paymentId || data.transactionId || "").trim();
  if (paymentKey && settlementsInFlight.has(paymentKey)) {
    return { duplicate: true, paymentId: paymentKey, reason: "Settlement already in progress." };
  }
  if (paymentKey) settlementsInFlight.add(paymentKey);
  const conn = await pool.getConnection();
  let result = null;
  let company = null;
  try {
    await conn.beginTransaction();
    result = await settleSuccessfulPayment(data, buyerUid, conn);
    if (result.duplicate) {
      await conn.rollback();
      return result;
    }
    const now = new Date();
    company = await settleCompanyRecord(result.paymentId, buyerUid, String(data.currency || 'INR').toUpperCase(), numeric(data.packageAmount), result.commission, now, {
      depositValueInr: result.depositValueInr,
      commissionRate: result.referrerRate
    }, conn);
    await conn.commit();
  } catch (e) {
    try { await conn.rollback(); } catch {}
    throw e;
  } finally {
    try { conn.release(); } catch {}
    if (paymentKey) settlementsInFlight.delete(paymentKey);
  }
  // A settlement can activate a user — refresh the platform counters so the
  // Home page Active Users value updates immediately.
  try { await refreshPlatformCounters(); } catch (e) { console.error('settlement platform counters:', e.message || e); }
  const buyer = await findUser(buyerUid);
  if (buyer) {
    const stats = await calculateTeamStats(buyer);
    result.directTotal = stats.directTotal;
    result.directActive = stats.directActive;
    result.indirectTotal = stats.indirectTotal;
    result.totalTeam = stats.teamTotal;
    // The deposit activates the buyer for its direct referrer, so refresh the
    // buyer's own counters plus the whole referral upline (includes buyer).
    try {
      await refreshUplineTeamStats(buyer);
    } catch (e) { console.error("settlement upline stats:", e.message || e); }
  }
  broadcastRealtime({ type:'settlement.completed', paymentId:result.paymentId, buyerUid, ...company, directTotal:result.directTotal, directActive:result.directActive, indirectTotal:result.indirectTotal, totalTeam:result.totalTeam });
  // Verified + settled: email the purchased package's official course PDF.
  // Fire-and-forget (never blocks the settlement response); delivery is
  // idempotent per payment through course_email_logs.
  queueCourseEmailForPayment(result.paymentId, buyerUid).catch(e => console.error('course email:', e.message || e));
  return { ...result, ...company };
}

// -----------------------------------------------------------------------------
// Course PDF email — sent only after a verified payment has settled.
// The four official course PDFs live next to this server file (repository
// root). They are deliberately OUTSIDE the static frontend directory so they
// are never served by the website; the only way to receive one is as an
// email attachment after a successful purchase.
// -----------------------------------------------------------------------------
const COURSE_PDF_DIR = __dirname;

function coursePdfFor(currency, amount) {
  const c = String(currency || 'INR').toUpperCase();
  const a = Number(amount || 0);
  if (c === 'INR' && a === 100) return 'EarningPay_STARTER_PACK_Course.pdf';
  if (c === 'INR' && a === 200) return 'EarningPay_BASIC_PACK_Course.pdf';
  if (c === 'USDT' && a === 10) return 'EarningPay_USDT_STARTER_Course.pdf';
  if (c === 'USDT' && a === 20) return 'EarningPay_USDT_PRO_Course.pdf';
  return null;
}

// Official course titles for the four EarningPay packages (used in the
// delivery email; the full lesson content lives inside the attached PDFs).
const OFFICIAL_COURSE_TITLES = {
  'EarningPay_STARTER_PACK_Course.pdf': 'Digital Starter Skills',
  'EarningPay_BASIC_PACK_Course.pdf': 'Sales & Referral Pro',
  'EarningPay_USDT_STARTER_Course.pdf': 'Digital & USDT Foundations',
  'EarningPay_USDT_PRO_Course.pdf': 'Digital Business Pro'
};

async function sendCoursePdfEmail(to, pdfFileName, info = {}) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL || 'EarningPay <earningpay.in1@gmail.com>';
  if (!key) {
    return { sent: false, error: 'Email service not configured: set RESEND_API_KEY (and optionally RESEND_FROM_EMAIL).' };
  }
  try {
    const buf = fs.readFileSync(path.join(COURSE_PDF_DIR, pdfFileName));
    const courseTitle = OFFICIAL_COURSE_TITLES[pdfFileName] || info.courseName || 'EarningPay Course';
    const packLabel = String(info.courseName || '').trim() || 'EarningPay Package';
    const amountLabel = info.amount ? `${info.amount} ${String(info.currency || 'INR').toUpperCase()}` : '';
    const learner = String(info.name || '').trim() || 'EarningPay Learner';
    const isUsdt = String(info.currency || '').toUpperCase() === 'USDT';
    const lines = [
      'EarningPay',
      '',
      `Dear ${learner},`,
      '',
      'Thank you for your purchase! Your payment has been confirmed successfully.',
      '',
      `Package: ${packLabel}${amountLabel ? ' — ' + amountLabel : ''}`,
      `Course: ${courseTitle}`,
      '',
      'Your complete course package is attached to this email as a PDF. It contains:',
      '• Course introduction and module-wise lesson content',
      '• Practical assignments with examples',
      '• Final quiz, quiz answers and the 70% passing score',
      '• Certificate information and completion requirements',
      '• Educational disclaimer',
      '',
      'How to access your course:',
      '1. Open the attached PDF from this email.',
      '2. Study each module in order and complete the practical assignment.',
      '3. Finish the final quiz (70% passing score) to meet the completion requirements.',
      '4. Keep this email as your course-access record.',
      '',
      'Support: WhatsApp 819056050721 · Telegram t.me/EarningPayService1',
      '',
      'Educational Purpose: These courses are provided for educational and skill-development purposes only. Completion of a course does not guarantee employment, income, sales, commissions, investment returns, or profits. Learners should independently evaluate financial, business and digital-asset risks and comply with applicable laws and regulations.'
    ];
    if (isUsdt) {
      lines.push('', 'Digital-asset notice: Digital assets carry financial risk. This course is educational material, not investment advice, and no return or profit is promised.');
    }
    lines.push('', '— EarningPay');
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `EarningPay — Your Course: ${courseTitle}`,
        text: lines.join('\n'),
        attachments: [{ filename: pdfFileName, content: buf.toString('base64') }]
      })
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      return { sent: false, error: `Email API HTTP ${resp.status}: ${String(bodyText).slice(0, 500)}` };
    }
    return { sent: true };
  } catch (e) {
    return { sent: false, error: e.message || String(e) };
  }
}

async function queueCourseEmailForPayment(paymentId) {
  try {
    const pid = String(paymentId || '').trim();
    if (!pid) return;
    const [payRows] = await pool.query('SELECT * FROM payments WHERE payment_id=? LIMIT 1', [pid]);
    const pay = payRows[0];
    if (!pay) return;
    // Only verified, settled payments may ever trigger a course email.
    const status = String(pay.status || '').toLowerCase();
    if (!['settled', 'completed', 'complete', 'success', 'paid'].includes(status)) return;
    // Idempotency: one log row per payment/purchase ID. A row that is already
    // sent (or currently sending) blocks any further send forever; a failed
    // row is retried in place instead of duplicated.
    const [existingLogs] = await pool.query(
      'SELECT * FROM course_email_logs WHERE payment_id=? ORDER BY id DESC LIMIT 1', [pid]
    );
    const existingLog = existingLogs[0] || null;
    if (existingLog && ['sent', 'sending'].includes(String(existingLog.status || '').toLowerCase())) return;
    const currency = String(pay.currency || 'INR').toUpperCase();
    const amount = Number(pay.package_amount || 0);
    const pdf = coursePdfFor(currency, amount);
    if (!pdf) return;
    const buyerUid = String(pay.uid || '');
    const buyer = buyerUid ? await findUser(buyerUid) : null;
    const email = String((buyer && buyer.email) || '').trim();
    const courseName = pdf.replace(/^EarningPay_/, '').replace(/_Course\.pdf$/, '').replace(/_/g, ' ');
    let logId = null;
    if (existingLog) {
      logId = existingLog.id;
      await pool.query(
        'UPDATE course_email_logs SET email=?, currency=?, package_amount=?, course_name=?, course_file=?, status=?, error_message=NULL WHERE id=?',
        [email || '', currency, amount, courseName, pdf, email ? 'sending' : 'failed', logId]
      );
      if (!email) {
        await pool.query('UPDATE course_email_logs SET error_message=? WHERE id=?', ['No registered email address on the user account.', logId]);
        return;
      }
    } else {
      const [ins] = await pool.query(
        'INSERT INTO course_email_logs (uid, payment_id, email, currency, package_amount, course_name, course_file, status) VALUES (?,?,?,?,?,?,?,?)',
        [buyerUid, pid, email || '', currency, amount, courseName, pdf, email ? 'sending' : 'failed']
      );
      logId = ins.insertId;
      if (!email) {
        await pool.query('UPDATE course_email_logs SET error_message=? WHERE id=?', ['No registered email address on the user account.', logId]);
        return;
      }
    }
    const outcome = await sendCoursePdfEmail(email, pdf, {
      name: String((buyer && (buyer.name || buyer.fullName || buyer.full_name || buyer.display_name)) || '').trim(),
      courseName,
      amount,
      currency
    });
    if (outcome.sent) {
      await pool.query("UPDATE course_email_logs SET status='sent', sent_at=NOW(), error_message=NULL WHERE id=?", [logId]);
      console.log(`Course PDF emailed: ${pdf} -> ${email} (${pid})`);
    } else {
      await pool.query('UPDATE course_email_logs SET status=?, error_message=? WHERE id=?', ['failed', String(outcome.error || 'unknown error').slice(0, 1900), logId]);
      console.warn(`Course PDF email failed for ${pid}: ${outcome.error}`);
    }
  } catch (e) {
    console.error('queueCourseEmailForPayment:', e.message || e);
  }
}

app.post("/api/callable/:name", requireAuth, async (req, res) => {
  try {
    const name = String(req.params.name || "");
    const data = req.body?.data || {};
    const authenticatedUser = req.auth.user;
    const requestedUid = String(req.body?.uid || '').trim();
    const requestedUser = requestedUid ? await findUser(requestedUid) : authenticatedUser;
    if (name === "settleSuccessfulPayment") {
      if (!requestedUser) return res.status(404).json({ error: 'User profile not found.' });
      const sameUser = String(requestedUser.auth_id || requestedUser.uid || requestedUser.id) === String(authenticatedUser.auth_id || authenticatedUser.uid || authenticatedUser.id);
      if (!sameUser && !isAdminUser(authenticatedUser)) return res.status(403).json({ error: 'Not authorized for this user.' });
      // LIVE/DEMO GATE: when the admin disables the demo checkout, the
      // client-side settlement path is refused — deposits can then only
      // enter through an admin-approved manual request (deposit review).
      if (!isAdminUser(authenticatedUser)) {
        const gateOpt = await paymentOption('demo_checkout');
        // FIX E: while LIVE Payment Mode is active the client-side (demo)
        // settlement path is refused outright — a demo/browser response can
        // never credit a wallet while the real gateway is the live rail.
        if ((await paymentMode()) !== 'demo') {
          return res.status(403).json({ error: 'Demo checkout is unavailable while Live Payment Mode is active. Please pay through the online gateway.' });
        }
        if (gateOpt && !gateOpt.enabled) return res.status(403).json({ error: 'Online checkout is currently disabled. Please use the manual deposit option.' });
        // PRODUCTION ISOLATION: this client-side path IS the demo checkout.
        // In production a browser redirect must never credit a wallet — real
        // money only enters through the server-verified RuPayX order-status
        // poll or an admin-approved manual deposit review.
        if (isProductionRuntime()) return res.status(403).json({ error: 'Demo checkout is not available in production. Please use the online gateway or the manual deposit option.' });
      }
      return res.json({ data: await completeSettlement(data, requestedUser.uid || requestedUser.custom_uid || requestedUser.auth_id || requestedUser.id) });
    }
    if (name === 'submitDepositRequest') {
      // Manual USDT (TRC20) deposit: the user claims a transfer and attaches
      // the transaction hash; an admin approves it later from the panel.
      if (!requestedUser) return res.status(404).json({ error: 'User profile not found.' });
      const drSameUser = String(requestedUser.auth_id || requestedUser.uid || requestedUser.id) === String(authenticatedUser.auth_id || authenticatedUser.uid || authenticatedUser.id);
      if (!drSameUser && !isAdminUser(authenticatedUser)) return res.status(403).json({ error: 'Not authorized for this user.' });
      const drOpt = await paymentOption('usdt_trc20');
      if (!drOpt || !drOpt.enabled) return res.status(403).json({ error: 'Manual USDT deposits are currently disabled.' });
      const drPackageAmount = numeric(data.packageAmount);
      const drPackageName = String(data.packageName || '').slice(0, 120);
      const drTxHash = String(data.txHash || '').trim().slice(0, 160);
      const drAmountSent = numeric(data.amountSent) > 0 ? numeric(data.amountSent) : null;
      if (!packageRate('USDT', drPackageAmount)) return res.status(400).json({ error: 'Unsupported USDT package amount.' });
      if (drTxHash.length < 8) return res.status(400).json({ error: 'A valid TRC20 transaction hash is required.' });
      const drUid = String(requestedUser.uid || requestedUser.custom_uid || requestedUser.auth_id || requestedUser.id || '');
      await ensurePaymentTables();
      const drId = 'DR_' + crypto.randomBytes(10).toString('hex');
      try {
        await pool.query(
          'INSERT INTO deposit_requests (id, uid, method, currency, package_amount, package_name, tx_hash, amount_sent, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [drId, drUid, 'usdt_trc20', 'USDT', drPackageAmount, drPackageName, drTxHash, drAmountSent, 'pending', Date.now()]
        );
      } catch (e) {
        if (e && e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This transaction hash was already submitted. Each TRC20 transfer can be used only once.' });
        throw e;
      }
      broadcastRealtime({ type: 'deposit_request.created', uid: drUid, packageAmount: drPackageAmount });
      return res.json({ data: { requestId: drId, status: 'pending', message: 'Deposit request submitted. It will be credited after admin review.' } });
    }
    if (name === 'getTeamStats') {
      const target = (requestedUid && isAdminUser(authenticatedUser)) ? requestedUser : authenticatedUser;
      if (!target) return res.status(404).json({error:'User not found.'});
      const stats = await calculateTeamStats(target); await saveTeamStats(target, stats); return res.json({data:stats});
    }
    if (name === 'requestWithdrawal') {
      if (await systemToggleEnabled('pause_withdrawals')) {
        return res.status(403).json({ error: 'Withdrawals abhi roke gaye hain. (Withdrawals paused by Main Admin.)', code: 'system/withdrawals-paused' });
      }
      // Existing withdrawal rules (mirrored from the client-side rules):
      // INR: 700-50000 (UPI or BANK), USDT: 10-500 (TRC20).
      // USDT-activated users may only withdraw USDT. Available balance =
      // balance - principal until 30 direct active depositors unlock principal.
      const INR_MIN_WITHDRAW = 700, INR_MAX_WITHDRAW = 50000;
      const USDT_MIN_WITHDRAW = 10, USDT_MAX_WITHDRAW = 500;
      const user = authenticatedUser;
      if (!user) return res.status(404).json({ error: 'User profile not found.' });
      const fail = message => res.json({ data: { submitted: false, message } });
      const amount = Number(data.amount);
      const currency = String(data.currency || '').toUpperCase();
      const method = String(data.method || '').trim().toUpperCase();
      if (!Number.isFinite(amount) || amount <= 0) return fail('Please enter a valid withdrawal amount.');
      if (!['INR', 'USDT'].includes(currency)) return fail('Unsupported withdrawal currency.');
      // Both INR and USDT users may choose any withdrawal method
      // (UPI / Bank / USDT); activation currency no longer restricts the
      // withdrawal method. Per-currency amount limits still apply below.
      const methodMatches = ['UPI', 'BANK', 'USDT_TRC20'].includes(method);
      if (!methodMatches) return fail('Invalid withdrawal method for the selected currency.');
      if (currency === 'INR' && (amount < INR_MIN_WITHDRAW || amount > INR_MAX_WITHDRAW)) {
        return fail(`Minimum withdrawal ₹${INR_MIN_WITHDRAW} hai. Maximum withdrawal ₹${INR_MAX_WITHDRAW} hai.`);
      }
      if (currency === 'USDT' && (amount < USDT_MIN_WITHDRAW || amount > USDT_MAX_WITHDRAW)) {
        return fail(`Minimum withdrawal ${USDT_MIN_WITHDRAW} USDT hai. Maximum withdrawal ${USDT_MAX_WITHDRAW} USDT hai.`);
      }
      const upiId = String(data.upiId || '').trim();
      const bankName = String(data.bankName || '').trim();
      const bankAccount = String(data.bankAccount || '').trim();
      const bankIfsc = String(data.bankIfsc || '').trim().toUpperCase();
      const usdtWallet = String(data.usdtWallet || '').trim();
      if (method === 'UPI' && !upiId) return fail('UPI ID is required.');
      if (method === 'BANK' && (!bankName || !bankAccount || !bankIfsc)) return fail('Bank details are required.');
      if (method === 'USDT_TRC20' && !usdtWallet) return fail('Please enter your TRC20 USDT wallet address.');
      // Optional UPI QR image (PNG/JPG/WebP data URL, size capped).
      const upiQr = String(data.upiQr || '');
      if (upiQr) {
        if (method !== 'UPI') return fail('QR code is only valid for UPI withdrawals.');
        if (!/^data:image\/(png|jpe?g|webp);base64,/.test(upiQr)) return fail('Invalid QR code image type. Please upload a PNG, JPG or WebP image.');
        if (upiQr.length > 2000000) return fail('QR code image is too large. Maximum size is 1.5 MB.');
      }
      // The withdrawal form no longer asks for a QR upload: the QR saved in
      // "Add UPI Details" (this user's own users.upi_qr row) is attached here,
      // server-side, so a request can only ever carry the requesting user's QR.
      let savedUpiQr = '';
      if (method === 'UPI' && !upiQr) {
        try {
          await ensureUserPaymentColumns();
          const [[saved]] = await pool.query('SELECT upi_qr FROM users WHERE uid=? LIMIT 1', [String(user.uid || '')]);
          savedUpiQr = String((saved && saved.upi_qr) || '');
        } catch (e) { console.error('saved upi_qr lookup:', e.message || e); }
      }
      const requestedInr = currency === 'USDT' ? amount * USDT_TO_INR : amount;
      // WITHDRAWAL FEE (default OFF): admin-controlled percent from
      // payment_options.withdrawal_fee. The full requested amount always
      // leaves the user's balance; the fee is withheld from the payout
      // (admin pays net = amount - fee). 0% or disabled → identical to the
      // historic behaviour (fee 0, net = amount).
      let feeInr = 0, feePct = 0;
      try {
        const feeOpt = await paymentOption('withdrawal_fee');
        if (feeOpt && feeOpt.enabled) {
          feePct = Math.min(100, Math.max(0, numeric(feeOpt.config && feeOpt.config.percent)));
          if (feePct > 0) feeInr = Number((requestedInr * feePct / 100).toFixed(4));
        }
      } catch (e) { console.error('withdrawal fee lookup:', e.message || e); }
      const activeDirect = await directActiveCount(user);
      const balance = effectiveBalanceInr(user);
      const principal = numeric(user.totaldeposit);
      // PRINCIPAL LOCK (unchanged rule): locked package principal lives in
      // users.totaldeposit until 30 active direct depositors. Admin principal
      // unlocks (POST /api/admin/unlock-principal) reduce totaldeposit itself,
      // so the available calculation stays identical and the website/Android
      // mirrors (balance - totaldeposit) remain consistent with the backend.
      const available = activeDirect >= 30 ? Math.max(0, balance) : Math.max(0, balance - principal);
      if (requestedInr > available) {
        const max = currency === 'USDT' ? (available / USDT_TO_INR).toFixed(2) + ' USDT' : '₹' + available.toFixed(2);
        return fail(`Insufficient Available Balance. Aapka maximum available withdrawal ${max} hai.`);
      }
      // Fast pre-checks (authoritative re-validation happens inside the
      // transaction below, under a row lock).
      const [dupes] = await pool.query(
        "SELECT id FROM withdrawals WHERE uid=? AND method=? AND amount=? AND LOWER(COALESCE(status,''))='pending' LIMIT 1",
        [String(user.uid || ''), method, amount]
      );
      if (dupes.length) return fail('A duplicate pending withdrawal request already exists for this amount.');
      if (upiQr) await ensureWithdrawalQrColumn();
      await ensureWithdrawalFeeColumns();
      const wcols = await columns('withdrawals');
      const ucols = await columns('users');
      const withdrawalId = 'WD_' + crypto.randomBytes(10).toString('hex');
      const now = Date.now();
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        // Lock the user's row so concurrent duplicate clicks / balance races
        // serialize, then re-validate against the locked fresh state.
        const [[fresh]] = await conn.query('SELECT `balance`, `balance_usdt`, `usdt_balance`, `totaldeposit` FROM users WHERE `uid`=? FOR UPDATE', [String(user.uid || '')]);
        if (!fresh) throw Object.assign(new Error('User profile not found.'), { expected: true });
        let freshBalance = effectiveBalanceInr(fresh);
        // USDT-only balance rows: move the value into the authoritative
        // `balance` column once (same money, one source of truth) so the
        // deduction below and every later read see the real balance.
        const usdtOnlyInr = (numeric(fresh.balance_usdt) + numeric(fresh.usdt_balance)) * USDT_TO_INR;
        if (usdtOnlyInr > numeric(fresh.balance)) {
          const normCols = ['balance', 'balance_inr', 'totalbalance', 'totalBalance'].filter(c => ucols.has(c));
          await conn.query(
            `UPDATE users SET ${normCols.map(c => `\`${c}\`=?`).join(',')} , \`balance_usdt\`=0, \`usdt_balance\`=0 WHERE \`uid\`=?`,
            [...normCols.map(() => freshBalance), String(user.uid || '')]
          );
        }
        const freshPrincipal = numeric(fresh.totaldeposit);
        const freshAvailable = activeDirect >= 30 ? Math.max(0, freshBalance) : Math.max(0, freshBalance - freshPrincipal);
        if (requestedInr > freshAvailable) {
          const maxLabel = currency === 'USDT'
            ? (freshAvailable / USDT_TO_INR).toFixed(2) + ' USDT'
            : '\u20B9' + freshAvailable.toFixed(2);
          throw Object.assign(new Error('Insufficient available balance. Aapka maximum available withdrawal ' + maxLabel + ' hai.'), { expected: true });
        }
        const [dupesInTx] = await conn.query(
          "SELECT id FROM withdrawals WHERE uid=? AND method=? AND amount=? AND LOWER(COALESCE(status,''))='pending' LIMIT 1",
          [String(user.uid || ''), method, amount]
        );
        if (dupesInTx.length) throw Object.assign(new Error('A duplicate pending withdrawal request already exists for this amount.'), { expected: true });
        const candidate = {
          id: withdrawalId,
          uid: String(user.uid || ''),
          user_id: String(user.uid || ''),
          amount,
          currency,
          method,
          upi_id: method === 'UPI' ? upiId : null,
          bank_name: method === 'BANK' ? bankName : null,
          account_number: method === 'BANK' ? bankAccount : null,
          ifsc: method === 'BANK' ? bankIfsc : null,
          usdt_address: method === 'USDT_TRC20' ? usdtWallet : null,
          upi_qr: (upiQr || savedUpiQr) || null,
          fee_amount: feeInr,
          net_amount: Number((requestedInr - feeInr).toFixed(4)),
          status: 'pending',
          balance_deducted: 1,
          balance_refunded: 0,
          created_at: now,
          updated_at: now
        };
        const keys = Object.keys(candidate).filter(k => wcols.has(k) && candidate[k] !== null);
        await conn.query(
          `INSERT INTO withdrawals (${keys.map(k=>`\`${k}\``).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`,
          keys.map(k => candidate[k])
        );
        // Deduct in the same transaction so an invalid/failed request can never
        // leave a record without deduction or a deduction without a record.
        const newBalance = Number((freshBalance - requestedInr).toFixed(4));
        // Keep every balance mirror in sync with the deduction: effectiveBalanceInr()
        // reads the max of `balance` and the USDT columns, so a stale `balance_usdt`
        // would re-inflate the user's balance on the next read or refund.
        const mirrorCols = ['balance', 'balance_inr', 'totalbalance', 'totalBalance', 'balance_usdt'].filter(c => ucols.has(c));
        const mirrorVals = {
          balance: newBalance,
          balance_inr: newBalance,
          totalbalance: newBalance,
          totalBalance: newBalance,
          balance_usdt: Number((newBalance / USDT_TO_INR).toFixed(4))
        };
        const set = mirrorCols.map(c => `\`${c}\`=?`).join(',');
        const [ded] = await conn.query(
          `UPDATE users SET ${set} WHERE \`uid\`=? AND \`balance\`>=?`,
          [...mirrorCols.map(c => mirrorVals[c]), String(user.uid || ''), requestedInr]
        );
        if (!ded.affectedRows) throw new Error('Insufficient available balance.');
        await conn.commit();
      } catch (e) {
        try { await conn.rollback(); } catch {}
        const expected = e.expected === true || e.message === 'Insufficient available balance.' || e.message === 'User profile not found.';
        return fail(expected ? e.message : ('Withdrawal request failed: ' + (e.message || 'unknown error')));
      } finally {
        try { conn.release(); } catch {}
      }
      try { await refreshPlatformCounters(); } catch (e) { console.error('withdrawal counters:', e.message || e); }
      broadcastRealtime({ type: 'withdrawal.created', uid: String(user.uid || ''), amount, currency, method });
      const netInr = Number((requestedInr - feeInr).toFixed(4));
      const feeLabel = currency === 'USDT'
        ? (feeInr / USDT_TO_INR).toFixed(2) + ' USDT'
        : '\u20B9' + feeInr.toFixed(2);
      const netLabel = currency === 'USDT'
        ? netInr.toFixed(2) + ' USDT'
        : '\u20B9' + netInr.toFixed(2);
      return res.json({
        data: {
          submitted: true,
          withdrawalId,
          fee: feeInr,
          feePercent: feePct,
          netAmount: netInr,
          message: feeInr > 0
            ? `Withdrawal request submitted. Fee ${feeLabel} (${feePct}%) is deducted from the payout \u2014 you will receive ${netLabel}.`
            : 'Withdrawal request submitted.'
        }
      });
    }
    if (name === 'companySettlement') {
      if (!isAdminUser(authenticatedUser)) return res.status(403).json({error:'Admin authorization required.'});
      const paymentId = String(data.paymentId || '').trim();
      const [existing] = await pool.query('SELECT * FROM company_settlements WHERE payment_id=? LIMIT 1',[paymentId]);
      return res.json({data:existing[0] || null});
    }
    return res.status(404).json({ error: `Unsupported backend action: ${name}` });
  } catch (e) {
    console.error("callable", e);
    res.status(400).json({ error: e.message || "Backend action failed." });
  }
});

// -----------------------------------------------------------------------------
// Diagnostics & Admin APIs
// -----------------------------------------------------------------------------

app.get("/api/health", async (req,res)=>{
  try { await pool.query("SELECT 1"); res.json({ok:true,service:"EarningPay Node.js + MySQL"}); }
  catch(e){ res.status(500).json({ok:false,error:e.message}); }
});app.get("/api/tables", requireMainAdmin, async (req,res)=>{
  try {
    const [rows] = await pool.query("SHOW TABLES");
    res.json(rows);
  }catch(e){ res.status(500).json({error:e.message}); }
});

// -----------------------------------------------------------------------------
// Admin Panel APIs (admin_2.html). Every action below writes the real MySQL
// database and is protected by requireAdmin — non-admin sessions get 401/403.
// -----------------------------------------------------------------------------

// Admin Panel login (admin_2.html). The panel keeps its existing
// "Admin User ID / Admin Password" gate; the server validates against
// (env override: ADMIN_PANEL_USER / ADMIN_PANEL_PASSWORD, otherwise the
// permanent admin account's scrypt-hashed email + password in MySQL) and
// issues a real backend session for the platform admin (UM0001).
// Without this step every admin API stays 401/403 for the panel.
app.post("/api/admin/panel-login", async (req, res) => {
  try {
    const userId = String(req.body?.userId || '').trim();
    const password = String(req.body?.password || '');
    if (!userId || !password) return res.status(400).json({ error: 'Admin User ID and password are required.' });
    let expectedUser = process.env.ADMIN_PANEL_USER || '';
    let expectedPassword = process.env.ADMIN_PANEL_PASSWORD || '';
    let panelOk = false;
    if (expectedUser && expectedPassword) {
      panelOk = userId === expectedUser && password === expectedPassword;
    } else {
      // Validate against the permanent admin account stored in MySQL
      // (scrypt-hashed). Credentials are never read from source files.
      // ONLY the platform admin's own bound auth account may open the
      // panel: a valid password from any other registered user must be
      // rejected here, otherwise ordinary users could obtain an admin
      // session by logging in with their own credentials.
      //
      // The gate is labelled "Admin User ID", so the platform admin's
      // own identifiers are all accepted here — the bound auth email,
      // the public UID (UM0001) or the internal auth uid — but they
      // resolve to the SAME single bound auth account, and the password
      // must still verify against its scrypt hash.
      try {
        const admin = await findUser(BIP_JOIN_CODE);
        const adminAuthUid = String(admin && admin.auth_id || '').trim();
        const ident = String(userId).trim();
        let acc = null;
        const [accs] = await pool.query('SELECT * FROM auth_accounts WHERE email=? LIMIT 1', [ident.toLowerCase()]);
        if (accs.length === 1) acc = accs[0];
        // Admin UID / auth-uid entry: resolve through the admin's own
        // bound auth account only (no other account can match here).
        if (!acc && adminAuthUid) {
          const idc = ident.toUpperCase();
          if (idc === String(BIP_JOIN_CODE).toUpperCase() || idc === adminAuthUid.toUpperCase()) {
            const [rows] = await pool.query('SELECT * FROM auth_accounts WHERE uid=? LIMIT 1', [adminAuthUid]);
            if (rows.length === 1) acc = rows[0];
          }
        }
        panelOk = !!acc &&
          !!adminAuthUid &&
          String(acc.uid) === adminAuthUid &&
          verifyPassword(password, acc.password_hash);
      } catch (e) { console.error('panel account lookup:', e.message || e); }
    }
    let tokenSubject = BIP_JOIN_CODE;
    let panelRole = 'main';
    if (!panelOk) {
      // Secondary admins configured by the owner in admin_users (roles:
      // user_management / support / admin) may open the panel with their own
      // stored credentials. Rows without a password hash stay fail-closed and
      // the Main Admin path above is unchanged. The session is bound to their
      // OWN user id, so every Main-Admin-only financial endpoint still rejects
      // them server-side via requireMainAdmin.
      try {
        const [sec] = await pool.query(
          "SELECT * FROM admin_users WHERE active=1 AND (LOWER(user_id)=LOWER(?) OR LOWER(COALESCE(email,''))=LOWER(?)) LIMIT 1",
          [userId, String(userId).toLowerCase()]
        );
        if (sec.length && sec[0].password_hash && verifyPassword(password, sec[0].password_hash)) {
          const secUid = String(sec[0].user_id || '');
          if (secUid && await findUser(secUid)) {
            panelOk = true;
            tokenSubject = secUid;
            panelRole = String(sec[0].role || 'support').toLowerCase();
          }
        }
      } catch (e) { console.error('secondary admin panel lookup:', e.message || e); }
    }
    if (!panelOk) {
      // Security monitoring (U049): failed Admin Panel attempts are audited
      // (identifier + IP only — never the attempted password), so brute-force
      // probing of the panel is traceable in the same ledger as every other
      // sensitive action.
      await logAdminAction({
        adminUid: 'system',
        action: 'panel_login_failed',
        referenceId: String(userId).slice(0, 160),
        metadata: { userId: String(userId).slice(0, 160), ip: String(req.ip || '').slice(0, 60) }
      });
      return res.status(401).json({ error: 'Galat User ID ya Password!' });
    }
    if (tokenSubject === BIP_JOIN_CODE) {
      const admin = await findUser(BIP_JOIN_CODE);
      if (!admin) return res.status(500).json({ error: 'Platform admin account is missing.' });
    }
    const token = await issueToken(tokenSubject);
    res.json({ success: true, token, uid: tokenSubject, role: panelRole });
  } catch (e) {
    console.error('panel-login', e);
    res.status(500).json({ error: e.message || 'Admin panel login failed.' });
  }
});

// Withdrawal status transitions used by the Admin Panel. Rejecting /
// cancelling a request that already deducted balance refunds it once
// (balance_refunded guard) so the user's side reflects the decision.
app.post("/api/admin/withdrawal-status", requireMainAdmin, async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    const status = String(req.body?.status || '').toLowerCase();
    const allowed = ['approved', 'rejected', 'failed', 'cancelled', 'canceled', 'completed', 'paid', 'processing', 'pending'];
    if (!id) return res.status(400).json({ error: 'Withdrawal ID is required.' });
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Unsupported withdrawal status.' });
    const [rows] = await pool.query('SELECT * FROM withdrawals WHERE id=? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Withdrawal request not found.' });
    const w = rows[0];
    const cur = String(w.status || 'pending').toLowerCase();
    if (['approved', 'rejected', 'completed', 'paid'].includes(cur)) {
      return res.status(400).json({ error: `This withdrawal is already ${cur}.` });
    }
    const now = Date.now();
    const refundNow = ['rejected', 'failed', 'cancelled', 'canceled'].includes(status) &&
      Number(w.balance_deducted) === 1 && Number(w.balance_refunded) !== 1;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (refundNow) {
        const refundInr = String(w.currency || '').toUpperCase() === 'USDT'
          ? numeric(w.amount) * USDT_TO_INR
          : numeric(w.amount);
        const [[u]] = await conn.query('SELECT `uid`, `balance`, `balance_usdt`, `usdt_balance` FROM users WHERE `uid`=? FOR UPDATE', [w.uid]);
        if (u) {
          const next = Number((effectiveBalanceInr(u) + refundInr).toFixed(4));
          await conn.query(
            'UPDATE users SET `balance`=?, `balance_inr`=?, `totalbalance`=?, `balance_usdt`=? WHERE `uid`=?',
            [next, next, next, Number((next / USDT_TO_INR).toFixed(4)), w.uid]
          );
        }
        await conn.query('UPDATE withdrawals SET `balance_refunded`=1, `refunded_at`=? WHERE id=?', [now, id]);
      }
      await conn.query('UPDATE withdrawals SET `status`=?, `updated_at`=? WHERE id=?', [status, now, id]);
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      try { conn.release(); } catch {}
    }
    // Notify the affected user so the status change shows up on their side.
    try {
      await pool.query(
        'INSERT INTO notifications (user_id, title, message, status, type, timestamp) VALUES(?,?,?,?,?,?)',
        [w.uid, 'Withdrawal Update', `Your ${String(w.currency || 'INR').toUpperCase()} withdrawal request has been ${status}.`, 'unread', 'withdrawal', now]
      );
    } catch (e) { console.error('withdrawal notification:', e.message || e); }
    try { await refreshPlatformCounters(); } catch (e) { console.error('withdrawal counters:', e.message || e); }
    broadcastRealtime({ type: 'withdrawal.status', id, uid: String(w.uid || ''), status });
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "withdrawal_" + status,
      targetUid: w.uid,
      referenceId: id,
      amount: numeric(w.amount),
      metadata: { currency: w.currency, method: w.method, previousStatus: cur, refunded: !!refundNow }
    });
    res.json({ success: true, id, status, refunded: refundNow });
  } catch (e) {
    console.error('admin withdrawal-status', e);
    res.status(500).json({ error: e.message || 'Unable to update withdrawal status.' });
  }
});

// Manual balance / deposit adjustments (Admin Panel "Modify User Funds" and
// dashboard quick controls). The server reads the current value from the
// database under a row lock — client-sent numbers are never trusted.
// ----------------------------------------------------------------------
// Admin audit trail: every important admin mutation is recorded in the
// existing admin_action_ledger_v2 table. Never logs passwords, OTPs or
// authentication secrets — only admin identity, action, target, amounts
// and non-sensitive metadata. Fail-open: an audit insert never blocks the
// audited action itself.
async function logAdminAction(entry) {
  try {
    const adminUid = String(entry.adminUid || "").trim() || "unknown";
    const [lr] = await pool.query(
      "INSERT INTO admin_action_ledger_v2 (admin_uid, action, target_uid, reference_id, amount, metadata_json, created_at) VALUES (?,?,?,?,?,?,?)",
      [
        adminUid,
        String(entry.action || "").slice(0, 80),
        entry.targetUid ? String(entry.targetUid).slice(0, 255) : null,
        entry.referenceId ? String(entry.referenceId).slice(0, 160) : null,
        entry.amount === undefined || entry.amount === null || entry.amount === "" ? null : Number(entry.amount),
        JSON.stringify(entry.metadata || {}).slice(0, 6000),
        new Date()
      ]
    );
    return (lr && lr.insertId) || null;
  } catch (e) {
    console.error("audit log write:", e.message || e);
    return null;
  }
}

// Read endpoint for the Admin Panel Audit Log tab.
app.get("/api/admin/audit-log", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000);
    const [rows] = await pool.query("SELECT * FROM admin_action_ledger_v2 ORDER BY id DESC LIMIT ?", [limit]);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------------
// DEMO DATA & RESET CENTER (owner request 2026-10-20)
// ---------------------------------------------------------------------------
// Admin-controlled reset of explicitly-marked DEMO accounts only. Ownership
// is NEVER inferred from email patterns, usernames or guessed ids: a user
// must first be recorded in the demo_users registry (the Main Admin marks
// and unmarks it from the panel) before any scope will touch rows it owns.
// Every operation:
//   - runs behind requireMainAdmin (the existing financial-controls gate),
//   - reports the live environment (database name) and affected record
//     counts, and offers a full dry-run preview that deletes nothing,
//   - snapshots every row it is about to delete into demo_reset_backups
//     (gzip JSON recovery point; credentials are never stored),
//   - executes in ONE transaction under a MySQL named lock, so duplicate or
//     concurrent resets are refused rather than interleaved,
//   - appends an audit entry (admin id, operation, scope, counts, result),
//   - preserves packages, commission rates and rules, payment configuration,
//     settings, audit history, the Main Admin account and every non-demo
//     user — nothing outside the registry is ever modified.
// Cross-boundary rows (e.g. a REAL referrer's commission earned from a demo
// buyer) are deliberately left untouched and only reported.
async function ensureDemoResetTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_users (
      uid VARCHAR(128) NOT NULL PRIMARY KEY,
      name VARCHAR(255) NULL,
      email VARCHAR(255) NULL,
      note VARCHAR(500) NULL,
      marked_by VARCHAR(128) NOT NULL,
      marked_at BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_reset_backups (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      op VARCHAR(80) NOT NULL,
      scope VARCHAR(40) NOT NULL,
      admin_uid VARCHAR(128) NOT NULL,
      env_name VARCHAR(128) NULL,
      demo_uids_json TEXT NULL,
      row_counts_json TEXT NULL,
      snapshot_gzip LONGBLOB NULL,
      snapshot_note VARCHAR(255) NULL,
      created_at BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

const DEMO_RESET_ENV = () => String(process.env.DB_NAME || 'earningpay_local');

// The heavy backup helpers (createBackup, importDumpToScratch, sha256File,
// SCRATCH_DB) are declared inside the startup IIFE further below. The
// demo-reset RUN endpoint is module-scope, so the IIFE registers this hook
// for it once those helpers exist. Verified-backup behaviour is unchanged:
// checksum match + scratch-database restore proof, else the run aborts.
const BACKUP_DIR = path.join(__dirname, 'backups');
let demoResetVerifiedBackup = null; // async (adminUid, envName) => { file, sha256, bytes, verified:true }
let userResetBackupFn = null; // async (adminUid, source) => { file, sha256, bytes } — createBackup is
// declared inside the startup IIFE (heavy backup helpers), so module-scope
// endpoints must go through a registered reference (same F-3 scope rule as
// demoResetVerifiedBackup above); the IIFE assigns it before serving traffic.

// (table, owning-column) pairs per reset scope. A row is eligible ONLY when
// its owning column holds a marked demo uid — counterparty columns (e.g.
// referral_commissions.buyer_uid seen from the referrer's side) never
// qualify a row for deletion.
const DEMO_RESET_TABLES = {
  wallets: [
    ['deposits', 'uid'],
    ['deposit_requests', 'uid'],
    ['manual_deposits', 'uid'],
    ['payments', 'uid'],
    ['processed_payments', 'buyer_uid'],
    ['payment_settlement_guard', 'buyer_uid'],
    ['withdrawals', 'uid'],
    ['withdrawal_requests_v2', 'uid']
  ],
  referral: [
    ['referral_commissions', 'referrer_uid'],
    ['referral_stats', 'uid'],
    ['user_team_stats', 'uid'],
    ['agent_daily_stats', 'uid']
  ],
  activity: [
    ['agent_applications', 'uid'],
    ['agent_applications_v2', 'uid'],
    ['agent_requests', 'uid'],
    ['support_tickets', 'uid'],
    ['spin_history', 'uid'],
    ['premium_memberships', 'uid'],
    ['course_email_logs', 'uid'],
    ['notifications', 'user_id']
  ]
};

// users-table columns reset per scope (intersected with the LIVE schema so a
// missing column is skipped, never an error). Every mirror/alias column in a
// family is written with the SAME value so canonical + mirror columns stay
// consistent (the same rule the production writers follow). "stats" only
// touches derived counters; "wallets" only touches money fields.
const DEMO_RESET_USER_COLUMNS = {
  wallets: {
    zero: ['balance', 'balance_inr', 'balance_usdt', 'usdt_balance', 'usdtBalance',
      'totalbalance', 'totalBalance', 'totaldeposit', 'total_deposit', 'total_usdt_deposit',
      'activation_package', 'activationPackage', 'activation_package_amount', 'activationPackageAmount',
      'permanent_commission_rate', 'permanentCommissionRate', 'commissionRate', 'commission_rate',
      'commissionTierLocked', 'commission_tier_locked'],
    text: {
      activation_currency: '', activationCurrency: '',
      activation_package_name: '', activationPackageName: '',
      lastPaymentId: '', last_payment_id: '',
      lastTransactionId: '', last_transaction_id: ''
    },
    status: { activation_status: 'inactive', activationStatus: 'inactive', isDeposited: 0, isdeposited: 0 }
  },
  referral: {
    zero: ['last_referral_commission', 'last_referral_commission_rate'],
    text: { last_referral_payment_id: '' },
    status: {}
  },
  stats: {
    zero: ['total_earning', 'totalEarning', 'monthly_earning', 'monthlyEarning',
      'today_earning', 'todayEarning', 'yesterday_earning', 'yesterdayEarning'],
    text: {},
    status: {}
  }
};

let demoResetInProgress = false;

function demoScopesFor(scope) {
  if (scope === 'all') return ['wallets', 'referral', 'activity', 'users', 'stats'];
  if (['stats', 'wallets', 'referral', 'activity', 'users'].includes(scope)) return [scope];
  throw new Error('Unknown scope "' + scope + '". Valid: stats, wallets, referral, activity, users, all.');
}

function demoChunk(arr, n = 800) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Uids that may NEVER be marked or deleted: the Main Admin identity, the
// configured BIP_AUTH_UID and every owner-configured admin_users row.
async function demoResetProtectedUids() {
  const set = new Set(['UM0001']);
  try {
    const envAuth = String(process.env.BIP_AUTH_UID || '').trim();
    if (envAuth) set.add(envAuth.toUpperCase());
  } catch (e) {}
  try {
    const [rows] = await pool.query('SELECT user_id FROM admin_users');
    for (const r of rows) if (r.user_id) set.add(String(r.user_id).toUpperCase());
  } catch (e) {}
  return set;
}

async function demoResetEligible() {
  await ensureDemoResetTables();
  const protectedSet = await demoResetProtectedUids();
  const [marks] = await pool.query('SELECT * FROM demo_users ORDER BY marked_at ASC LIMIT 2000');
  const eligible = [], blocked = [];
  for (const m of marks) {
    const uid = String(m.uid || '');
    if (!uid) continue;
    if (protectedSet.has(uid.toUpperCase())) { blocked.push(uid); continue; }
    eligible.push({ uid, name: m.name || null, email: m.email || null, note: m.note || null,
      markedBy: m.marked_by || null, markedAt: m.marked_at || null });
  }
  return { eligible, blocked, protectedSet };
}

// users rows may carry their identity in any of the alias columns; match on
// every uid-style column the live schema actually has.
async function demoUserMatchSql(alias) {
  const ucols = await columns('users');
  const cols = ['uid', 'user_id', 'userId', 'custom_uid', 'customUid'].filter(c => ucols.has(c));
  const parts = cols.map(c => `\`${c}\` IN (?)`);
  return { expr: '(' + parts.join(' OR ') + ')', cols, repeats: cols.length };
}

async function demoResetPreview(scopes, uids) {
  const tableCounts = {};
  const skippedTables = [];
  for (const scope of scopes) {
    for (const [table, ownerCol] of (DEMO_RESET_TABLES[scope] || [])) {
      const tcols = await columns(table);
      if (!tcols.has(ownerCol)) { skippedTables.push(table + '.' + ownerCol); continue; }
      let rows = 0;
      for (const chunk of demoChunk(uids)) {
        const [[r]] = await pool.query(`SELECT COUNT(*) AS c FROM \`${table}\` WHERE \`${ownerCol}\` IN (?)`, [chunk]);
        rows += numeric(r && r.c);
      }
      tableCounts[table] = { ownerColumn: ownerCol, rows };
    }
  }
  return { tableCounts, skippedTables };
}

// GET state: environment, registry, protection list, lock status, record
// counts + newest verified-backup info (panel Database Status panel).
app.get('/api/admin/demo-reset/state', requireMainAdmin, async (req, res) => {
  try {
    await ensureDemoResetTables();
    const { eligible, blocked } = await demoResetEligible();
    const recordCounts = {};
    for (const t of ['users', 'payments', 'withdrawals', 'referral_commissions', 'manual_deposits', 'auth_sessions']) {
      try { const [[r]] = await pool.query(`SELECT COUNT(*) AS c FROM \`${t}\``); recordCounts[t] = numeric(r.c); } catch (e) { recordCounts[t] = -1; }
    }
    let lastBackup = null;
    try {
      // Order by mtime (newest last), not filename — the filename embeds
      // DB_NAME so lexicographic order misidentifies the newest backup.
      const files = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR)
        .filter(f => f.endsWith('.sql.gz'))
        .map(f => ({ f, m: (() => { try { return fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs; } catch (e) { return 0; } })() }))
        .sort((a, b) => a.m - b.m).map(x => x.f) : [];
      if (files.length) {
        const f = files[files.length - 1], full = path.join(BACKUP_DIR, f);
        let hash = ''; try { hash = fs.readFileSync(full + '.sha256', 'utf8').trim(); } catch (e) {}
        lastBackup = { file: f, bytes: fs.statSync(full).size, createdAt: Math.round(fs.statSync(full).mtimeMs), sha256: hash };
      }
    } catch (e) { console.error('[demo-reset-state] backup status probe failed:', e && e.message); }
    res.json({ success: true, environment: DEMO_RESET_ENV(),
      running: demoResetInProgress === true,
      recordCounts, lastBackup,
      protectedUids: [...blocked], demoUsers: eligible });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST mark: register explicit demo ownership (never guessed).
app.post('/api/admin/demo-reset/mark', requireMainAdmin, async (req, res) => {
  try {
    const uids = [...new Set((Array.isArray(req.body && req.body.uids) ? req.body.uids : [])
      .map(u => String(u || '').trim()).filter(Boolean))];
    if (!uids.length) return res.status(400).json({ error: 'Provide at least one uid to mark as demo.' });
    const protectedSet = await demoResetProtectedUids();
    const adminUid = String((req.auth && req.auth.user && (req.auth.user.uid || req.auth.user.custom_uid)) || 'unknown');
    await ensureDemoResetTables();
    const marked = [], missing = [], refused = [];
    for (const uid of uids) {
      if (protectedSet.has(uid.toUpperCase())) { refused.push(uid); continue; }
      const user = await findUser(uid);
      if (!user) { missing.push(uid); continue; }
      const key = String(user.uid || user.custom_uid || user.id || uid);
      if (protectedSet.has(key.toUpperCase())) { refused.push(key); continue; }
      await pool.query(
        'INSERT INTO demo_users (uid, name, email, note, marked_by, marked_at) VALUES (?,?,?,?,?,?) ' +
        'ON DUPLICATE KEY UPDATE name=VALUES(name), email=VALUES(email), note=VALUES(note), marked_by=VALUES(marked_by), marked_at=VALUES(marked_at)',
        [key,
          String(user.name || user.full_name || user.fullName || '').slice(0, 255) || null,
          String(user.email || '').slice(0, 255) || null,
          String((req.body && req.body.note) || '').slice(0, 500) || null,
          adminUid, Date.now()]
      );
      marked.push(key);
    }
    await logAdminAction({ adminUid, action: 'demo_reset_mark',
      metadata: { environment: DEMO_RESET_ENV(), marked, missing, refused } });
    res.json({ success: true, marked, missing, refused });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST unmark: remove demo ownership (rows are never deleted by this).
app.post('/api/admin/demo-reset/unmark', requireMainAdmin, async (req, res) => {
  try {
    const uids = [...new Set((Array.isArray(req.body && req.body.uids) ? req.body.uids : [])
      .map(u => String(u || '').trim()).filter(Boolean))];
    if (!uids.length) return res.status(400).json({ error: 'Provide at least one uid to unmark.' });
    await ensureDemoResetTables();
    let removed = 0;
    for (const chunk of demoChunk(uids)) {
      const [r] = await pool.query('DELETE FROM demo_users WHERE uid IN (?)', [chunk]);
      removed += numeric(r && r.affectedRows);
    }
    const adminUid = String((req.auth && req.auth.user && (req.auth.user.uid || req.auth.user.custom_uid)) || 'unknown');
    await logAdminAction({ adminUid, action: 'demo_reset_unmark',
      metadata: { environment: DEMO_RESET_ENV(), uids, removed } });
    res.json({ success: true, removed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST preview: full dry-run. Reports environment, registry, exact per-table
// row counts, user columns that would be zeroed, and cross-boundary rows
// that would be left untouched. Deletes and writes nothing.
app.post('/api/admin/demo-reset/preview', requireMainAdmin, async (req, res) => {
  try {
    const scope = String((req.body && req.body.scope) || '');
    const scopes = demoScopesFor(scope);
    const { eligible, blocked } = await demoResetEligible();
    const uids = eligible.map(e => e.uid);
    const { tableCounts, skippedTables } = await demoResetPreview(scopes, uids);

    // Cross-boundary: commissions from demo buyers earned by REAL referrers
    // are reported but never deleted.
    let crossCommissionRows = 0;
    const rcCols = await columns('referral_commissions');
    if (uids.length && rcCols.has('buyer_uid') && rcCols.has('referrer_uid')) {
      for (const chunk of demoChunk(uids)) {
        const [[r]] = await pool.query(
          "SELECT COUNT(*) AS c FROM referral_commissions WHERE buyer_uid IN (?) AND COALESCE(referrer_uid,'') NOT IN (?)",
          [chunk, chunk]);
        crossCommissionRows += numeric(r && r.c);
      }
    }

    let userRowsToDelete = 0;
    if (scopes.includes('users') && uids.length) {
      const match = await demoUserMatchSql();
      for (const chunk of demoChunk(uids)) {
        const params = match.cols.map(() => chunk);
        const [[r]] = await pool.query(`SELECT COUNT(*) AS c FROM users WHERE ${match.expr}`, params);
        userRowsToDelete += numeric(r && r.c);
      }
    }

    const userColumnsToZero = {};
    const ucols = await columns('users');
    for (const s of scopes) {
      const uc = DEMO_RESET_USER_COLUMNS[s];
      if (!uc) continue;
      userColumnsToZero[s] = {
        zeroedTo0: uc.zero.filter(c => ucols.has(c)),
        textReset: Object.keys(uc.text).filter(c => ucols.has(c)),
        statusReset: Object.keys(uc.status).filter(c => ucols.has(c))
      };
    }

    res.json({ success: true, environment: DEMO_RESET_ENV(), scope, dryRun: true,
      demoUserCount: uids.length, demoUids: uids, protectedUids: blocked,
      tableCounts, userRowsToDelete, userColumnsToZero,
      crossBoundaryLeftUntouched: { referralCommissionRowsFromRealReferrers: crossCommissionRows },
      skippedTables,
      note: 'Dry run: nothing was deleted or modified.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST run: execute a scope. confirm must be exactly "RESET" (the panel
// collects it: typed for the full reset, Confirm-dialog for the others).
app.post('/api/admin/demo-reset/run', requireMainAdmin, async (req, res) => {
  const scope = String((req.body && req.body.scope) || '');
  const adminUid = String((req.auth && req.auth.user && (req.auth.user.uid || req.auth.user.custom_uid)) || 'unknown');
  let scopes;
  try { scopes = demoScopesFor(scope); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  if (String((req.body && req.body.confirm) || '') !== 'RESET') {
    return res.status(400).json({ error: 'Confirmation required: send confirm:"RESET" only after reviewing the dry-run preview.' });
  }
  if (demoResetInProgress) {
    return res.status(409).json({ error: 'A demo reset operation is already running.' });
  }
  demoResetInProgress = true;
  const t0 = Date.now();
  let conn = null, lockConn = null;
  try {
    const { eligible, blocked } = await demoResetEligible();
    const uids = eligible.map(e => e.uid);
    if (!uids.length) {
      demoResetInProgress = false;
      return res.status(400).json({ error: 'No demo users are marked in the registry. Mark demo users first — nothing was changed.' });
    }

    // §4-C: VERIFIED backup before ANY destructive change. A full mysqldump
    // is checksum-verified and test-restored into a scratch database; if any
    // step fails the whole reset aborts with nothing modified.
    let preBackup = null;
    try {
      if (typeof demoResetVerifiedBackup !== 'function') throw new Error('verified-backup subsystem not initialised yet (server still starting)');
      preBackup = await demoResetVerifiedBackup(adminUid, DEMO_RESET_ENV());
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      await logAdminAction({ adminUid, action: 'demo_reset_aborted_backup_failed',
        metadata: { environment: DEMO_RESET_ENV(), scope, error: msg } });
      demoResetInProgress = false;
      return res.status(500).json({
        error: 'Aborted before any change: the required verified backup failed (' + msg + '). Nothing was deleted or modified.'
      });
    }

    lockConn = await pool.getConnection();
    const [[lk]] = await lockConn.query("SELECT GET_LOCK('ep_demo_reset_center', 0) AS l");
    if (!lk || numeric(lk.l) !== 1) {
      try { lockConn.release(); } catch (e) {}
      demoResetInProgress = false;
      return res.status(409).json({ error: 'Another demo reset operation holds the lock. Try again shortly.' });
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();

    //1. Snapshot + delete the scope's rows (children before any parent).
    const snapshot = { tables: {} };
    const deleted = {};
    for (const scopeName of scopes) {
      for (const [table, ownerCol] of (DEMO_RESET_TABLES[scopeName] || [])) {
        const tcols = await columns(table);
        if (!tcols.has(ownerCol)) continue;
        let total = 0;
        for (const chunk of demoChunk(uids)) {
          const [rows] = await conn.query(`SELECT * FROM \`${table}\` WHERE \`${ownerCol}\` IN (?)`, [chunk]);
          if (rows.length) {
            snapshot.tables[table] = (snapshot.tables[table] || []).concat(rows);
            const [rd] = await conn.query(`DELETE FROM \`${table}\` WHERE \`${ownerCol}\` IN (?)`, [chunk]);
            total += numeric(rd && rd.affectedRows);
          }
        }
        if (total || deleted[table] !== undefined) deleted[table] = total;
      }
    }

    //2. Zero the demo users' columns per scope (same-value mirrors).
    const zeroed = {};
    if (uids.length) {
      const ucols = await columns('users');
      const match = await demoUserMatchSql();
      for (const scopeName of scopes) {
        const uc = DEMO_RESET_USER_COLUMNS[scopeName];
        if (!uc) continue;
        const sets = [], vals = [];
        for (const c of uc.zero) if (ucols.has(c)) { sets.push(`\`${c}\`=?`); vals.push(0); }
        for (const [c, v] of Object.entries(uc.text)) if (ucols.has(c)) { sets.push(`\`${c}\`=?`); vals.push(v); }
        for (const [c, v] of Object.entries(uc.status)) if (ucols.has(c)) { sets.push(`\`${c}\`=?`); vals.push(v); }
        if (!sets.length) continue;
        for (const chunk of demoChunk(uids)) {
          const params = [...vals, ...match.cols.map(() => chunk)];
          const [ru] = await conn.query(`UPDATE users SET ${sets.join(', ')} WHERE ${match.expr}`, params);
          zeroed[scopeName] = (zeroed[scopeName] || 0) + numeric(ru && ru.affectedRows);
        }
      }
    }

    //3. "users" scope removes the demo ACCOUNTS themselves (registry marks
    // and auth rows included). Admin identities were excluded up front.
    let usersDeleted = 0, authDeleted = 0, marksDeleted = 0;
    if (scopes.includes('users') && uids.length) {
      const match = await demoUserMatchSql();
      const authCols = await columns('auth_accounts');
      for (const chunk of demoChunk(uids)) {
        const params = match.cols.map(() => chunk);
        const [ru] = await conn.query(`DELETE FROM users WHERE ${match.expr}`, params);
        usersDeleted += numeric(ru && ru.affectedRows);
        if (authCols.has('uid')) {
          const [arows] = await conn.query('SELECT * FROM auth_accounts WHERE uid IN (?)', [chunk]);
          if (arows.length) {
            // Snapshot the auth rows too — with credential material stripped
            // (never store or return password hashes).
            const safe = arows.map(r => {
              const c = Object.assign({}, r);
              delete c.password_hash; delete c.passwordHash;
              return c;
            });
            snapshot.tables['auth_accounts'] = (snapshot.tables['auth_accounts'] || []).concat(safe);
          }
          const [ra] = await conn.query('DELETE FROM auth_accounts WHERE uid IN (?)', [chunk]);
          authDeleted += numeric(ra && ra.affectedRows);
        }
        const [rm] = await conn.query('DELETE FROM demo_users WHERE uid IN (?)', [chunk]);
        marksDeleted += numeric(rm && rm.affectedRows);
      }
    }

    //4. Recovery point: full row snapshot (gzip) recorded inside the SAME
    // transaction, so a rollback atomically removes deletes + snapshot.
    const rowCounts = { deleted, zeroed, usersDeleted, authDeleted, marksDeleted };
    let backupId = null, snapNote = null;
    try {
      const json = JSON.stringify(snapshot);
      let blob = null;
      if (json.length <= 30 * 1024 * 1024) {
        blob = zlib.gzipSync(Buffer.from(json));
      } else {
        snapNote = 'Snapshot exceeded 30MB; row counts recorded only — restore from the mysqldump backup.';
      }
      const [rb] = await conn.query(
        'INSERT INTO demo_reset_backups (op, scope, admin_uid, env_name, demo_uids_json, row_counts_json, snapshot_gzip, snapshot_note, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
        ['demo_reset_run', scope, adminUid, DEMO_RESET_ENV(), JSON.stringify(uids), JSON.stringify(rowCounts), blob, snapNote, Date.now()]
      );
      backupId = (rb && rb.insertId) || null;
    } catch (e) { snapNote = 'Snapshot failed: ' + String(e.message || e); }

    await conn.commit();
    try { conn.release(); } catch (e) {}
    conn = null;

    //5. Recalculate derived platform counters with the EXISTING logic
    // (refreshPlatformCounters — never a manual overwrite).
    try { await refreshPlatformCounters(); } catch (e) {}

    try { await lockConn.query("SELECT RELEASE_LOCK('ep_demo_reset_center')"); } catch (e) {}
    try { lockConn.release(); } catch (e) {}
    lockConn = null;
    demoResetInProgress = false;

    await logAdminAction({ adminUid, action: 'demo_reset_' + scope,
      referenceId: backupId ? 'DEMOBK-' + backupId : null,
      metadata: { environment: DEMO_RESET_ENV(), demoUserCount: uids.length,
        rowCounts, snapshotNote: snapNote, protectedUids: blocked,
        verifiedBackup: preBackup ? preBackup.file : null,
        durationMs: Date.now() - t0 } });

    res.json({ success: true, environment: DEMO_RESET_ENV(), scope, dryRun: false,
      demoUserCount: uids.length, deleted, zeroed,
      usersDeleted, authDeleted, marksDeleted,
      backup: preBackup, backupId, snapshotNote: snapNote, durationMs: Date.now() - t0 });
  } catch (e) {
    try { if (conn) { await conn.rollback(); conn.release(); } } catch (e2) {}
    try { if (lockConn) { await lockConn.query("SELECT RELEASE_LOCK('ep_demo_reset_center')"); lockConn.release(); } } catch (e2) {}
    demoResetInProgress = false;
    await logAdminAction({ adminUid, action: 'demo_reset_failed',
      metadata: { scope, error: String(e.message || e).slice(0, 400) } });
    res.status(500).json({
      error: 'Demo reset failed and the transaction was rolled back: ' + String(e.message || e)
    });
  }
});

// ---------------------------------------------------------------------------
// ONE SHARED MANUAL-DEPOSIT SERVICE (Update 62 + Dashboard shortcut unification)
// The Dashboard "Modify User Funds" control (/api/admin/adjust-funds) and the
// Manual Deposits section (/api/admin/manual-deposits) both run through this
// single function, so every admin credit lands in the SAME manual_deposits
// table with the same row-locking transaction, ledger transaction, audit
// trail, duplicate protection and referral-commission rules. Deductions
// (action 'minus') keep their original business meaning: an audited balance
// adjustment that never credits money, never creates a deposit record and
// never earns commission.
// ---------------------------------------------------------------------------
async function applyAdminFundChange({ uid, field, currency, action, amount, reference, note, auditAction, adminUid, source }) {
  const user = await findUser(uid);
  if (!user) throw Object.assign(new Error('User not found.'), { expected: 404 });
  const targetKey = String(user.uid || user.custom_uid || user.id);
  await ensureManualDepositsTable();
  const amountInr = currency === 'USDT' ? Number((amount * USDT_TO_INR).toFixed(4)) : Number(amount.toFixed(4));
  // Reference / idempotency: the Manual Deposits section may supply a business
  // reference; the Dashboard shortcut auto-generates an ADJ- one. Either way
  // the FIRST record for a reference wins — replays never credit again.
  const ref = action === 'add'
    ? (String(reference || '').trim() ||
       (source === 'dashboard'
         ? 'ADJ-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex')
         : 'MD-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex')))
    : null;
  if (ref) {
    const [priorRows] = await pool.query('SELECT * FROM manual_deposits WHERE reference=? LIMIT 1', [ref]);
    if (priorRows.length) return { success: true, duplicate: true, data: priorRows[0], uid: targetKey };
  }
  const mdId = 'MD_' + crypto.randomBytes(10).toString('hex');
  const now = Date.now();
  let prevValue = null, nextValue = null;
  let commission = 0, commissionRate = 0;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const cols = await columns('users');
    const [[fresh]] = await conn.query(
      'SELECT `balance`, `balance_usdt`, `usdt_balance`, `totaldeposit` FROM users WHERE `uid`=? FOR UPDATE',
      [targetKey]
    );
    if (!fresh) throw Object.assign(new Error('User not found.'), { expected: 404 });
    if (field === 'balance') {
      prevValue = effectiveBalanceInr(fresh);
      nextValue = action === 'add'
        ? Number((prevValue + amountInr).toFixed(4))
        : Math.max(0, Number((prevValue - amountInr).toFixed(4)));
      const setCols = ['balance', 'balance_inr', 'totalbalance', 'balance_usdt'].filter(c => cols.has(c));
      const values = { balance: nextValue, balance_inr: nextValue, totalbalance: nextValue, balance_usdt: Number((nextValue / USDT_TO_INR).toFixed(4)) };
      await conn.query(
        `UPDATE users SET ${setCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
        [...setCols.map(c => values[c]), targetKey]
      );
    } else {
      prevValue = numeric(fresh.totaldeposit);
      nextValue = action === 'add'
        ? Number((prevValue + amountInr).toFixed(4))
        : Math.max(0, Number((prevValue - amountInr).toFixed(4)));
      const setCols = ['totaldeposit', 'total_deposit', 'total_usdt_deposit'].filter(c => cols.has(c));
      const values = { totaldeposit: nextValue, total_deposit: nextValue, total_usdt_deposit: Number((nextValue / USDT_TO_INR).toFixed(4)) };
      await conn.query(
        `UPDATE users SET ${setCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
        [...setCols.map(c => values[c]), targetKey]
      );
    }
    if (action === 'add') {
      await conn.query(
        'INSERT INTO manual_deposits (id, uid, field, action, amount, currency, amount_inr, reference, note, status, created_by, approved_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [mdId, targetKey, field, 'add', amount, currency, amountInr, ref, note || null, 'completed', adminUid, adminUid, now]
      );
      // Genuine manual deposits (package-principal credits) follow the SAME
      // referral-commission service as gateway settlements — eligibility, the
      // existing 50%/60% rates and per-reference idempotency all come from
      // that single implementation — and they run INSIDE this transaction so
      // the deposit principal and the referrer's commission commit together
      // or not at all. Wallet-balance credits and deductions never earn
      // commission, and a duplicate reference can never double-credit.
      if (field === 'deposit') {
        const c = await creditReferralCommission({
          buyer: user, buyerUid: targetKey, currency, depositValueInr: amountInr,
          packageAmount: amount, packageName: 'Manual deposit',
          paymentId: ref, fallbackRate: packageRate(currency, amount) || 0, db: conn
        });
        commission = c.commission;
        commissionRate = c.referrerRate;
      }
    }
    await conn.commit();
  } catch (e) {
    try { await conn.rollback(); } catch {}
    if (e && e.code === 'ER_DUP_ENTRY' && ref) {
      const [again] = await pool.query('SELECT * FROM manual_deposits WHERE reference=? LIMIT 1', [ref]);
      if (again.length) return { success: true, duplicate: true, data: again[0], uid: targetKey };
    }
    throw e;
  } finally {
    try { conn.release(); } catch {}
  }
  const metadata = { currency, amount, requestedAmount: amount, field, action, source, previousInr: prevValue, newInr: nextValue };
  if (action === 'add') metadata.manualDepositId = mdId;
  if (commission > 0) { metadata.commission = commission; metadata.commissionRate = commissionRate; }
  const ledgerId = await logAdminAction({
    adminUid,
    action: auditAction,
    targetUid: targetKey,
    ...(ref ? { referenceId: ref } : {}),
    amount: amountInr,
    metadata
  });
  if (action === 'add' && ledgerId) {
    try { await pool.query('UPDATE manual_deposits SET ledger_id=? WHERE id=?', [ledgerId, mdId]); } catch (e) { console.error('manual deposit ledger link:', e.message || e); }
  }
  try { await refreshPlatformCounters(); } catch (e) { console.error('manual deposit counters:', e.message || e); }
  let saved = null;
  if (action === 'add') {
    const [[row]] = await pool.query('SELECT * FROM manual_deposits WHERE id=?', [mdId]);
    saved = row || null;
  }
  return { success: true, duplicate: false, data: saved, uid: targetKey, ledgerId, commission, commissionRate };
}

app.post("/api/admin/adjust-funds", requireMainAdmin, async (req, res) => {
  try {
    const uid = String(req.body?.uid || '').trim();
    const field = String(req.body?.field || 'balance');
    const currency = String(req.body?.currency || 'INR').toUpperCase();
    const action = String(req.body?.action || 'add');
    const amount = Number(req.body?.amount);
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    if (!['balance', 'deposit'].includes(field)) return res.status(400).json({ error: 'Field must be balance or deposit.' });
    if (!['INR', 'USDT'].includes(currency)) return res.status(400).json({ error: 'Currency must be INR or USDT.' });
    if (!['add', 'minus'].includes(action)) return res.status(400).json({ error: 'Action must be add or minus.' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Please enter a valid amount.' });
    // ONE SHARED MANUAL-DEPOSIT SERVICE — the Dashboard shortcut runs through
    // the exact same backend service (records, ledger, audit, idempotency and
    // referral-commission rules) as the Manual Deposits section.
    const out = await applyAdminFundChange({
      uid, field, currency, action, amount,
      auditAction: `adjust_${field}_${action}`,
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      source: 'dashboard'
    });
    if (out.duplicate) return res.json({ success: true, duplicate: true, uid: out.uid, field, currency, action, amount, data: out.data });
    broadcastRealtime({ type: 'admin.funds.adjusted', uid: out.uid, field, currency, action, amount });
    res.json({ success: true, uid: out.uid, field, currency, action, amount, data: out.data || null });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('admin adjust-funds', e);
    res.status(500).json({ error: e.message || 'Unable to update user funds.' });
  }
});

// -----------------------------------------------------------------------------
// PRINCIPAL UNLOCK (Admin Panel) — THE ONLY unlock execution path. Manual
// full/partial release of locked package-purchase principal (users.totaldeposit)
// triggered exclusively by the Main Admin's confirmed click (automatic
// settlement unlock has been removed). Eligibility rules are unchanged: INR
// principal, amount must be valid and can never exceed what is still locked.
// This NEVER creates money: it only reduces the locked principal, so
// withdrawable balance grows by exactly the unlocked amount. The remaining
// locked amount is re-read under a row lock (FOR UPDATE), which makes
// repeated/concurrent requests idempotent-safe — a duplicate can never unlock
// more than what is actually still locked.
// -----------------------------------------------------------------------------
app.post("/api/admin/unlock-principal", requireMainAdmin, async (req, res) => {
  try {
    const uid = String(req.body?.uid || '').trim();
    const mode = String(req.body?.mode || 'partial').toLowerCase(); // full | partial
    const reason = String(req.body?.reason || '').slice(0, 300);
    const amount = Number(req.body?.amount);
    const currency = String(req.body?.currency || 'INR').toUpperCase();
    const reference = String(req.body?.reference || '').slice(0, 80);
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    if (currency !== 'INR') return res.status(400).json({ error: 'Principal is stored in INR equivalent — unlock currency must be INR.' });
    if (!['full', 'partial'].includes(mode)) return res.status(400).json({ error: 'Mode must be full or partial.' });
    // IDEMPOTENCY: a client-generated reference replays the FIRST recorded
    // result instead of unlocking again (double-click / retry safe).
    if (reference) {
      const [priorRows] = await pool.query(
        "SELECT id, amount, metadata_json FROM admin_action_ledger_v2 WHERE action='principal_unlock' AND reference_id=? LIMIT 1",
        [reference]
      );
      if (priorRows.length) {
        let meta = {};
        try { meta = JSON.parse(priorRows[0].metadata_json || '{}'); } catch {}
        return res.json({
          success: true, replay: true, uid: String(req.body.uid), mode: meta.mode || 'partial', currency: 'INR',
          unlocked: Number(priorRows[0].amount) || 0,
          lockedBefore: Number(meta.lockedBefore) || 0,
          lockedAfter: Number(meta.lockedAfter) || 0,
          cumulativeUnlocked: Number(meta.cumulativeUnlocked) || 0
        });
      }
    }
    const user = await findUser(uid);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const targetKey = String(user.uid || user.custom_uid || user.id);
    // NOTE: the old "active >= 30 → rejected, releases on next settlement"
    // guard is gone together with the automatic unlock — with no settlement
    // execution left, that deferral would lock eligible users out forever.
    // The Main Admin can now release locked principal for any user; the
    // 30-active-direct threshold still governs withdrawal availability only.
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const conn = await pool.getConnection();
    let out;
    try {
      await conn.beginTransaction();
      const [[fresh]] = await conn.query(
        'SELECT `uid`, `totaldeposit`, `principal_unlock_amount` FROM users WHERE `uid`=? FOR UPDATE',
        [targetKey]
      );
      if (!fresh) throw new Error('User not found.');
      const lockedBefore = Math.max(0, numeric(fresh.totaldeposit));
      const alreadyUnlocked = Math.max(0, numeric(fresh.principal_unlock_amount));
      if (lockedBefore <= 0) throw new Error('No locked principal remains for this user.');
      let unlockAmount;
      if (mode === 'full') {
        unlockAmount = lockedBefore;
      } else {
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('Please enter a valid unlock amount.');
        unlockAmount = Number(amount.toFixed(2));
      }
      if (!(unlockAmount > 0)) throw new Error('Unlock amount must be greater than zero.');
      if (unlockAmount > lockedBefore) throw new Error('Unlock amount exceeds locked principal (\u20B9' + lockedBefore.toFixed(2) + ').');
      const nextLocked = Math.max(0, Number((lockedBefore - unlockAmount).toFixed(4)));
      const nextCumulative = Number((alreadyUnlocked + unlockAmount).toFixed(4));
      const ucols = await columns('users');
      const depCols = ['totaldeposit', 'total_deposit', 'total_usdt_deposit'].filter(c => ucols.has(c));
      const setCols = [...depCols, 'principal_unlock_amount', 'principalUnlockAmount'].filter(c => ucols.has(c));
      const values = {
        totaldeposit: nextLocked,
        total_deposit: nextLocked,
        total_usdt_deposit: Number((nextLocked / USDT_TO_INR).toFixed(4)),
        principal_unlock_amount: nextCumulative,
        principalUnlockAmount: nextCumulative
      };
      await conn.query(
        `UPDATE users SET ${setCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
        [...setCols.map(c => values[c]), targetKey]
      );
      await conn.commit();
      out = { lockedBefore, unlocked: unlockAmount, lockedAfter: nextLocked, cumulativeUnlocked: nextCumulative };
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      try { conn.release(); } catch {}
    }
    try { await refreshPlatformCounters(); } catch (e) { console.error('unlock counters:', e.message || e); }
    broadcastRealtime({ type: 'admin.principal.unlocked', uid: targetKey, amount: out.unlocked, lockedAfter: out.lockedAfter });
    await logAdminAction({
      adminUid,
      action: 'principal_unlock',
      targetUid: targetKey,
      referenceId: reference || undefined,
      amount: out.unlocked,
      metadata: { mode, reason: reason || null, lockedBefore: out.lockedBefore, lockedAfter: out.lockedAfter, cumulativeUnlocked: out.cumulativeUnlocked, currency: 'INR' }
    });
    res.json({ success: true, uid: targetKey, mode, currency: 'INR', ...out });
  } catch (e) {
    console.error('admin unlock-principal', e);
    const msg = e.message || 'Unable to unlock principal.';
    res.status(400).json({ error: msg });
  }
});

// =============================================================================
// GROWTH & ENGAGEMENT — Premium/VIP memberships, Offers, Spin & Win
//
// All three features are admin-configurable and start EMPTY / disabled: they
// never touch packages, pricing, commissions, referrals, withdrawals or the
// settlement path. Mutations are Main-Admin-only (requireMainAdmin) and
// audit-logged through the existing admin_action_ledger; panel reads use
// requireAdmin; end-user endpoints use requireAuth. Tables are created lazily
// (CREATE TABLE IF NOT EXISTS) — existing schema and rows are untouched.
// =============================================================================

let premiumSchemaUpgraded = false;
async function ensurePremiumTables() {
  await pool.query(`CREATE TABLE IF NOT EXISTS premium_plans (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    name VARCHAR(120) NOT NULL,
    tier VARCHAR(40) NOT NULL DEFAULT 'premium',
    price_inr DECIMAL(12,2) NOT NULL DEFAULT 0,
    price_usdt DECIMAL(12,4) NOT NULL DEFAULT 0,
    duration_days INT NOT NULL DEFAULT 30,
    benefits TEXT,
    active TINYINT(1) NOT NULL DEFAULT 1,
    display_order INT NOT NULL DEFAULT 0,
    created_at BIGINT DEFAULT NULL,
    updated_at BIGINT DEFAULT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS premium_memberships (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    uid VARCHAR(255) NOT NULL,
    plan_id INT UNSIGNED NOT NULL,
    plan_name VARCHAR(120) NOT NULL,
    duration_days INT NOT NULL DEFAULT 30,
    starts_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    granted_by VARCHAR(255) DEFAULT NULL,
    reason VARCHAR(300) DEFAULT NULL,
    revoked_at BIGINT DEFAULT NULL,
    revoked_by VARCHAR(255) DEFAULT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY idx_pm_uid (uid),
    KEY idx_pm_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Upgrade tables created before display_order existed (once per process).
  if (!premiumSchemaUpgraded) {
    const [cols] = await pool.query("SHOW COLUMNS FROM premium_plans LIKE 'display_order'");
    if (!cols.length) await pool.query('ALTER TABLE premium_plans ADD COLUMN display_order INT NOT NULL DEFAULT 0 AFTER `active`');
    premiumSchemaUpgraded = true;
  }
  // Seed the four standard plan SLOTS exactly once, and ONLY while the table
  // is completely empty. Names and durations come from the product spec
  // (Monthly 30d, Quarterly 90d, Half-Yearly 180d, Yearly 365d). Prices and
  // benefits are left at 0/NULL on purpose: the original prices could not be
  // recovered from any project file, database, backup or previous
  // implementation, and inventing prices is forbidden — the Main Admin sets
  // the real values from the panel without any code edit.
  const seedNow = Date.now();
  await pool.query(
    `INSERT INTO premium_plans (name, tier, price_inr, price_usdt, duration_days, benefits, active, display_order, created_at, updated_at)
     SELECT * FROM (
       SELECT ? AS name, ? AS tier, 0 AS price_inr, 0 AS price_usdt, ? AS duration_days, NULL AS benefits, 1 AS active, ? AS display_order, ? AS created_at, ? AS updated_at
       UNION ALL SELECT ?, ?, 0, 0, ?, NULL, 1, ?, ?, ?
       UNION ALL SELECT ?, ?, 0, 0, ?, NULL, 1, ?, ?, ?
       UNION ALL SELECT ?, ?, 0, 0, ?, NULL, 1, ?, ?, ?
     ) seed WHERE NOT EXISTS (SELECT 1 FROM premium_plans LIMIT 1)`,
    ['Monthly', 'monthly', 30, 10, seedNow, seedNow,
     'Quarterly', 'quarterly', 90, 20, seedNow, seedNow,
     'Half-Yearly', 'half-yearly', 180, 30, seedNow, seedNow,
     'Yearly', 'yearly', 365, 40, seedNow, seedNow]
  );
}

// User-facing status: the newest non-revoked membership that has not expired.
async function activeMembershipFor(uid) {
  const [rows] = await pool.query(
    "SELECT * FROM premium_memberships WHERE uid=? AND status='active' AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
    [String(uid), Date.now()]
  );
  return rows[0] || null;
}

// ---------------------------------------------------------------- USER READS
app.get('/api/premium/plans', requireAuth, async (req, res) => {
  try {
    await ensurePremiumTables();
    const [rows] = await pool.query('SELECT id, name, tier, price_inr, price_usdt, duration_days, benefits, active, display_order FROM premium_plans WHERE active=1 ORDER BY display_order ASC, id ASC');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Premium plans unavailable.' }); }
});

app.get('/api/premium/status', requireAuth, async (req, res) => {
  try {
    await ensurePremiumTables();
    const uid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const membership = await activeMembershipFor(uid);
    res.json({ success: true, data: {
      isPremium: !!membership,
      membership: membership ? {
        planName: membership.plan_name, planId: membership.plan_id,
        startsAt: membership.starts_at, expiresAt: membership.expires_at,
        daysLeft: Math.max(0, Math.ceil((Number(membership.expires_at) - Date.now()) / 86400000))
      } : null
    } });
  } catch (e) { res.status(500).json({ error: e.message || 'Premium status unavailable.' }); }
});

// ---------------------------------------------------------------- PANEL READS
app.get('/api/admin/premium', requireAdmin, async (req, res) => {
  try {
    await ensurePremiumTables();
    const [plans] = await pool.query('SELECT * FROM premium_plans ORDER BY display_order ASC, id ASC');
    const [memberships] = await pool.query('SELECT * FROM premium_memberships ORDER BY id DESC LIMIT 300');
    res.json({ success: true, data: { plans, memberships } });
  } catch (e) { res.status(500).json({ error: e.message || 'Premium data unavailable.' }); }
});

// ---------------------------------------------------- MAIN-ADMIN MUTATIONS
app.post('/api/admin/premium/plan/save', requireMainAdmin, async (req, res) => {
  try {
    await ensurePremiumTables();
    const id = Number(req.body?.id) || 0;
    const name = String(req.body?.name || '').trim().slice(0, 120);
    const tier = String(req.body?.tier || 'premium').trim().toLowerCase().slice(0, 40) || 'premium';
    const priceInr = Math.max(0, Number(req.body?.priceInr) || 0);
    const priceUsdt = Math.max(0, Number(req.body?.priceUsdt) || 0);
    const durationDays = Math.round(Number(req.body?.durationDays) || 30);
    const benefits = String(req.body?.benefits || '').slice(0, 2000);
    const active = req.body?.active === undefined ? 1 : (req.body.active ? 1 : 0);
    const displayOrder = Math.min(10000, Math.max(-10000, Math.round(Number(req.body?.displayOrder) || 0)));
    if (!name) return res.status(400).json({ error: 'Plan name is required.' });
    if (!(durationDays >= 1 && durationDays <= 3650)) return res.status(400).json({ error: 'Duration must be between 1 and 3650 days.' });
    const now = Date.now();
    let planId = id;
    if (id) {
      const [u] = await pool.query(
        'UPDATE premium_plans SET name=?, tier=?, price_inr=?, price_usdt=?, duration_days=?, benefits=?, active=?, display_order=?, updated_at=? WHERE id=?',
        [name, tier, priceInr, priceUsdt, durationDays, benefits, active, displayOrder, now, id]
      );
      if (!u.affectedRows) return res.status(404).json({ error: 'Plan not found.' });
    } else {
      const [ins] = await pool.query(
        'INSERT INTO premium_plans (name, tier, price_inr, price_usdt, duration_days, benefits, active, display_order, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [name, tier, priceInr, priceUsdt, durationDays, benefits, active, displayOrder, now, now]
      );
      planId = ins.insertId;
    }
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'premium_plan_saved', targetUid: null, metadata: { planId, name, tier, durationDays, priceInr, priceUsdt, active, displayOrder } });
    res.json({ success: true, id: planId });
  } catch (e) { console.error('premium plan save', e); res.status(500).json({ error: e.message || 'Unable to save plan.' }); }
});

app.post('/api/admin/premium/grant', requireMainAdmin, async (req, res) => {
  try {
    await ensurePremiumTables();
    const uid = String(req.body?.uid || '').trim();
    const planId = Number(req.body?.planId) || 0;
    const durationDays = Math.round(Number(req.body?.durationDays) || 0) || 0;
    const reason = String(req.body?.reason || '').slice(0, 300);
    const reference = String(req.body?.reference || '').slice(0, 80);
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    // Idempotency: replay the first recorded grant for the same reference.
    if (reference) {
      const [prior] = await pool.query(
        "SELECT id, metadata_json FROM admin_action_ledger_v2 WHERE action='premium_grant' AND reference_id=? LIMIT 1", [reference]
      );
      if (prior.length) {
        let meta = {}; try { meta = JSON.parse(prior[0].metadata_json || '{}'); } catch {}
        return res.json({ success: true, replay: true, uid, planId: meta.planId, expiresAt: meta.expiresAt });
      }
    }
    const user = await findUser(uid);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const targetKey = String(user.uid || user.custom_uid || user.id);
    const [planRows] = await pool.query('SELECT * FROM premium_plans WHERE id=? LIMIT 1', [planId]);
    if (!planRows.length) return res.status(404).json({ error: 'Plan not found.' });
    const plan = planRows[0];
    if (!Number(plan.active)) return res.status(400).json({ error: 'This plan is inactive.' });
    const days = durationDays >= 1 ? durationDays : Number(plan.duration_days) || 30;
    if (days > 3650) return res.status(400).json({ error: 'Duration cannot exceed 3650 days.' });
    const now = Date.now();
    const expiresAt = now + days * 86400000;
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const [ins] = await pool.query(
      'INSERT INTO premium_memberships (uid, plan_id, plan_name, duration_days, starts_at, expires_at, status, granted_by, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [targetKey, planId, String(plan.name), days, now, expiresAt, 'active', adminUid, reason || null, now]
    );
    await logAdminAction({
      adminUid, action: 'premium_grant', targetUid: targetKey, referenceId: reference || undefined,
      metadata: { membershipId: ins.insertId, planId, planName: plan.name, durationDays: days, expiresAt, reason: reason || null }
    });
    broadcastRealtime({ type: 'premium.granted', uid: targetKey, planName: plan.name, expiresAt });
    res.json({ success: true, membershipId: ins.insertId, uid: targetKey, planName: plan.name, expiresAt, days });
  } catch (e) { console.error('premium grant', e); res.status(500).json({ error: e.message || 'Unable to grant membership.' }); }
});

app.post('/api/admin/premium/revoke', requireMainAdmin, async (req, res) => {
  try {
    await ensurePremiumTables();
    const uid = String(req.body?.uid || '').trim();
    const membershipId = Number(req.body?.membershipId) || 0;
    const reason = String(req.body?.reason || '').slice(0, 300);
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    const now = Date.now();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    let sql = "UPDATE premium_memberships SET status='revoked', revoked_at=?, revoked_by=?, reason=? WHERE uid=? AND status='active'";
    const params = [now, adminUid, reason || null, uid];
    if (membershipId) { sql += ' AND id=?'; params.push(membershipId); }
    const [u] = await pool.query(sql, params);
    if (!u.affectedRows) return res.status(404).json({ error: 'No active membership found for this user.' });
    await logAdminAction({ adminUid, action: 'premium_revoke', targetUid: uid, metadata: { revokedCount: u.affectedRows, membershipId: membershipId || null, reason: reason || null } });
    broadcastRealtime({ type: 'premium.revoked', uid });
    res.json({ success: true, revoked: u.affectedRows });
  } catch (e) { console.error('premium revoke', e); res.status(500).json({ error: e.message || 'Unable to revoke membership.' }); }
});

// --------------------------------------------------------------------- OFFERS
async function ensureOffersTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS offers (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    title VARCHAR(160) NOT NULL,
    subtitle VARCHAR(300) NOT NULL DEFAULT '',
    badge VARCHAR(60) NOT NULL DEFAULT '',
    body TEXT,
    starts_at BIGINT NOT NULL,
    ends_at BIGINT NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_by VARCHAR(255) DEFAULT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY idx_offers_window (active, starts_at, ends_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

app.get('/api/offers', requireAuth, async (req, res) => {
  try {
    await ensureOffersTable();
    const now = Date.now();
    const [rows] = await pool.query(
      'SELECT id, title, subtitle, badge, body, starts_at, ends_at FROM offers WHERE active=1 AND starts_at <= ? AND ends_at >= ? ORDER BY ends_at ASC LIMIT 50',
      [now, now]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Offers unavailable.' }); }
});

app.get('/api/admin/offers', requireAdmin, async (req, res) => {
  try {
    await ensureOffersTable();
    const [rows] = await pool.query('SELECT * FROM offers ORDER BY id DESC LIMIT 300');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Offers unavailable.' }); }
});

app.post('/api/admin/offers/save', requireMainAdmin, async (req, res) => {
  try {
    await ensureOffersTable();
    const id = Number(req.body?.id) || 0;
    const title = String(req.body?.title || '').trim().slice(0, 160);
    const subtitle = String(req.body?.subtitle || '').trim().slice(0, 300);
    const badge = String(req.body?.badge || '').trim().slice(0, 60);
    const body = String(req.body?.body || '').slice(0, 4000);
    const startsAt = Number(req.body?.startsAt) || 0;
    const endsAt = Number(req.body?.endsAt) || 0;
    const active = req.body?.active === undefined ? 1 : (req.body.active ? 1 : 0);
    if (!title) return res.status(400).json({ error: 'Offer title is required.' });
    if (!(startsAt > 0 && endsAt > startsAt)) return res.status(400).json({ error: 'Offer window must end after it starts.' });
    const now = Date.now();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    let offerId = id;
    if (id) {
      const [u] = await pool.query(
        'UPDATE offers SET title=?, subtitle=?, badge=?, body=?, starts_at=?, ends_at=?, active=?, updated_at=? WHERE id=?',
        [title, subtitle, badge, body, startsAt, endsAt, active, now, id]
      );
      if (!u.affectedRows) return res.status(404).json({ error: 'Offer not found.' });
    } else {
      const [ins] = await pool.query(
        'INSERT INTO offers (title, subtitle, badge, body, starts_at, ends_at, active, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [title, subtitle, badge, body, startsAt, endsAt, active, adminUid, now, now]
      );
      offerId = ins.insertId;
    }
    await logAdminAction({ adminUid, action: 'offer_saved', targetUid: null, metadata: { offerId, title, active, startsAt, endsAt } });
    res.json({ success: true, id: offerId });
  } catch (e) { console.error('offer save', e); res.status(500).json({ error: e.message || 'Unable to save offer.' }); }
});

app.post('/api/admin/offers/delete', requireMainAdmin, async (req, res) => {
  try {
    await ensureOffersTable();
    const id = Number(req.body?.id) || 0;
    if (!id) return res.status(400).json({ error: 'Offer ID is required.' });
    const [u] = await pool.query('DELETE FROM offers WHERE id=?', [id]);
    if (!u.affectedRows) return res.status(404).json({ error: 'Offer not found.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'offer_deleted', targetUid: null, metadata: { offerId: id } });
    res.json({ success: true, deleted: u.affectedRows });
  } catch (e) { console.error('offer delete', e); res.status(500).json({ error: e.message || 'Unable to delete offer.' }); }
});

// ------------------------------------------------------------------ SPIN & WIN
// Daily spin wheel: admin defines the segments (label / prize / weight), the
// daily limit and the master switch. DISABLED by default — until the Main
// Admin creates segments and switches it on, every spin request is refused.
// Prizes credit the user's existing balance only (no new rule touches
// deposits, commissions or withdrawals) and each spin is recorded with uid,
// day, segment and timestamp in spin_history.
let spinSchemaUpgraded = false;
async function ensureSpinTables() {
  await pool.query(`CREATE TABLE IF NOT EXISTS spin_settings (
    id TINYINT UNSIGNED NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 0,
    locked TINYINT(1) NOT NULL DEFAULT 0,
    daily_limit INT NOT NULL DEFAULT 1,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS spin_segments (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    label VARCHAR(80) NOT NULL,
    prize_inr DECIMAL(12,2) NOT NULL DEFAULT 0,
    weight INT NOT NULL DEFAULT 1,
    color VARCHAR(20) NOT NULL DEFAULT '#1677FF',
    active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS spin_history (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    uid VARCHAR(255) NOT NULL,
    spin_day DATE NOT NULL,
    segment_id INT UNSIGNED DEFAULT NULL,
    label VARCHAR(80) DEFAULT NULL,
    prize_inr DECIMAL(12,2) NOT NULL DEFAULT 0,
    balance_after DECIMAL(20,4) DEFAULT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY idx_sh_uid_day (uid, spin_day)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Upgrade tables created before the lock flag existed (once per process).
  // Additive-only migrations: planned 5-spin sequence (owner-configured
  // results) + per-row provenance so every spin is traceable to 'planned'
  // or 'random'. Nothing existing is rewritten or dropped.
  if (!spinSchemaUpgraded) {
    const [cols] = await pool.query("SHOW COLUMNS FROM spin_settings LIKE 'locked'");
    if (!cols.length) await pool.query('ALTER TABLE spin_settings ADD COLUMN locked TINYINT(1) NOT NULL DEFAULT 0 AFTER `enabled`');
    const [pc] = await pool.query("SHOW COLUMNS FROM spin_settings LIKE 'planned_sequence'");
    if (!pc.length) await pool.query('ALTER TABLE spin_settings ADD COLUMN planned_sequence TEXT NULL DEFAULT NULL AFTER `daily_limit`');
    const [pu] = await pool.query("SHOW COLUMNS FROM spin_settings LIKE 'planned_used'");
    if (!pu.length) await pool.query('ALTER TABLE spin_settings ADD COLUMN planned_used INT NOT NULL DEFAULT 0 AFTER `planned_sequence`');
    const [sc] = await pool.query("SHOW COLUMNS FROM spin_history LIKE 'source'");
    if (!sc.length) await pool.query('ALTER TABLE spin_history ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT \'random\' AFTER `balance_after`');
    spinSchemaUpgraded = true;
  }
  const [rows] = await pool.query('SELECT id FROM spin_settings WHERE id=1');
  if (!rows.length) await pool.query('INSERT INTO spin_settings (id, enabled, locked, daily_limit, updated_at) VALUES (1, 0, 0, 1, ?)', [Date.now()]);
}

async function spinSettings() {
  await ensureSpinTables();
  const [rows] = await pool.query('SELECT * FROM spin_settings WHERE id=1 LIMIT 1');
  const s = rows[0] || { enabled: 0, locked: 0, daily_limit: 1 };
  // Owner-planned spin sequence: up to 5 segment ids (null = keep the normal
  // weighted pick for that step). Consumed in order, then the wheel returns
  // to weighted-random selection.
  let plannedSequence = [];
  try { const p = s.planned_sequence ? JSON.parse(s.planned_sequence) : []; plannedSequence = Array.isArray(p) ? p.slice(0, 5) : []; } catch (e) { plannedSequence = []; }
  return {
    enabled: !!Number(s.enabled), locked: !!Number(s.locked),
    dailyLimit: Math.max(1, Number(s.daily_limit) || 1),
    plannedSequence,
    plannedUsed: Math.max(0, Number(s.planned_used) || 0)
  };
}

app.get('/api/spin/state', requireAuth, async (req, res) => {
  try {
    const st = await spinSettings();
    const uid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const day = isoDate();
    const [[cnt]] = await pool.query('SELECT COUNT(*) c FROM spin_history WHERE uid=? AND spin_day=?', [uid, day]);
    const [segments] = await pool.query('SELECT id, label, prize_inr, color, sort_order FROM spin_segments WHERE active=1 ORDER BY sort_order ASC, id ASC');
    const spinsToday = Number(cnt.c) || 0;
    res.json({ success: true, data: {
      enabled: st.enabled, locked: st.locked, dailyLimit: st.dailyLimit, segments,
      spinsToday, remaining: Math.max(0, st.dailyLimit - spinsToday)
    } });
  } catch (e) { res.status(500).json({ error: e.message || 'Spin state unavailable.' }); }
});

app.post('/api/spin/spin', requireAuth, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await ensureSpinTables();
    const st = await spinSettings();
    if (!st.enabled) return res.status(403).json({ error: 'Spin & Win is currently disabled.', code: 'spin/disabled' });
    if (st.locked) return res.status(403).json({ error: 'Spin & Win is temporarily locked by administration. Thodi der baad try karein.', code: 'spin/locked' });
    const uid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    if (!uid) return res.status(404).json({ error: 'User profile not found.' });
    await conn.beginTransaction();
    // Lock THIS user's row: concurrent clicks serialize, so the per-day limit
    // and the balance credit can never double-apply.
    const [urows] = await conn.query('SELECT * FROM users WHERE `uid`=? FOR UPDATE', [uid]);
    if (!urows.length) { const e = new Error('User profile not found.'); e.expected = 404; throw e; }
    const fresh = urows[0];
    const day = isoDate();
    const [[cnt]] = await conn.query('SELECT COUNT(*) c FROM spin_history WHERE uid=? AND spin_day=?', [uid, day]);
    if (Number(cnt.c) >= st.dailyLimit) {      const e = new Error('Daily spin limit reached. Kal phir se try karein. (Daily limit: ' + st.dailyLimit + ')');
      e.expected = 429; throw e;
    }
    const [segs] = await conn.query('SELECT * FROM spin_segments WHERE active=1 AND weight > 0 ORDER BY sort_order ASC, id ASC');
    if (!segs.length) { const e = new Error('No active spin segments are configured.'); e.expected = 403; throw e; }
    // OWNER-PLANNED RESULTS: while a configured sequence has unconsumed
    // steps, the next spin uses that exact slot (server-side, inside the same
    // transaction). A null or stale step keeps the sequence aligned and falls
    // through to the weighted pick — a slot that has since been DISABLED can
    // never issue a reward. After the planned steps are used, the wheel
    // returns to normal weighted-random selection.
    let picked = null;
    let pickSource = 'random';
    const planned = Array.isArray(st.plannedSequence) ? st.plannedSequence : [];
    if (st.plannedUsed < planned.length) {
      const plannedId = planned[st.plannedUsed];
      await conn.query('UPDATE spin_settings SET planned_used=planned_used+1 WHERE id=1');
      if (plannedId !== null && plannedId !== undefined) {
        const seg = segs.find(s => Number(s.id) === Number(plannedId));
        if (seg) { picked = seg; pickSource = 'planned'; }
      }
    }
    if (!picked) {
      // Server-side weighted pick — the client never chooses the outcome.
      const totalWeight = segs.reduce((a, s) => a + Math.max(1, Number(s.weight) || 1), 0);
      let roll = crypto.randomInt(1, totalWeight + 1);
      picked = segs[segs.length - 1];
      for (const s of segs) {
        roll -= Math.max(1, Number(s.weight) || 1);
        if (roll <= 0) { picked = s; break; }
      }
    }
    const prize = Math.max(0, Number(picked.prize_inr) || 0);
    let balanceAfter = Math.max(0, numeric(fresh.balance));
    if (prize > 0) {
      balanceAfter = Number((effectiveBalanceInr(fresh) + prize).toFixed(4));
      const ucols = await columns('users');
      // Spin prize credit must move EVERY money mirror together — writing only
      // `balance`/`totalbalance` left the Admin Panel reading a stale
      // balance_inr=0 (and balance_usdt) after every winning spin (caught by
      // the post-suite mirror consistency check).
      const bcols = ['balance', 'balance_inr', 'totalbalance', 'totalBalance', 'balance_usdt'].filter(c => ucols.has(c));
      if (bcols.length) {
        const bvals = {
          balance: balanceAfter,
          balance_inr: balanceAfter,
          totalbalance: balanceAfter,
          totalBalance: balanceAfter,
          balance_usdt: Number((balanceAfter / USDT_TO_INR).toFixed(4))
        };
        await conn.query(`UPDATE users SET ${bcols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
          [...bcols.map(c => bvals[c]), uid]);
      }
    }
    await conn.query(
      'INSERT INTO spin_history (uid, spin_day, segment_id, label, prize_inr, balance_after, source, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [uid, day, picked.id, String(picked.label).slice(0, 80), prize, balanceAfter, pickSource, Date.now()]
    );
    await conn.commit();
    broadcastRealtime({ type: 'spin.completed', uid, label: picked.label, prizeInr: prize });
    const spinsToday = (Number(cnt.c) || 0) + 1;
    res.json({ success: true, data: {
      segment: { id: picked.id, label: picked.label, prizeInr: prize, color: picked.color },
      planned: pickSource === 'planned',
      spinsToday, remaining: Math.max(0, st.dailyLimit - spinsToday), balance: balanceAfter
    } });
  } catch (e) {
    try { await conn.rollback(); } catch {}
    if (e && e.expected) return res.status(Number(e.expected)).json({ error: e.message });
    console.error('spin', e);
    res.status(500).json({ error: e.message || 'Unable to spin.' });
  } finally {
    try { conn.release(); } catch {}
  }
});

app.get('/api/admin/spin', requireAdmin, async (req, res) => {
  try {
    await ensureSpinTables();
    const st = await spinSettings();
    const [segments] = await pool.query('SELECT * FROM spin_segments ORDER BY sort_order ASC, id ASC');
    const [recent] = await pool.query('SELECT * FROM spin_history ORDER BY id DESC LIMIT 100');
    res.json({ success: true, data: { settings: st, segments, recent } });
  } catch (e) { res.status(500).json({ error: e.message || 'Spin data unavailable.' }); }
});

app.post('/api/admin/spin/settings', requireMainAdmin, async (req, res) => {
  try {
    await ensureSpinTables();
    // PARTIAL UPDATES: a request that carries ONLY plannedSequence (the
    // "Save Sequence" control) must not silently reset enable/lock/limit.
    // Any request that includes enabled/locked/dailyLimit keeps the exact
    // legacy semantics (omitted -> false / false / 1), so every existing
    // caller behaves identically.
    const planOnlyUpdate = req.body?.plannedSequence !== undefined &&
      req.body?.enabled === undefined && req.body?.locked === undefined && req.body?.dailyLimit === undefined;
    const preserved = planOnlyUpdate ? await spinSettings() : null;
    const enabled = req.body?.enabled === undefined ? (preserved ? preserved.enabled : false) : !!req.body.enabled;
    const locked = req.body?.locked === undefined ? (preserved ? preserved.locked : false) : !!req.body.locked;
    // Explicit values are validated (0 / >20 are rejected, not coerced);
    // omitting the field keeps the default of 1.
    const dailyLimit = (req.body?.dailyLimit === undefined || req.body?.dailyLimit === null)
      ? (preserved ? preserved.dailyLimit : 1) : Math.round(Number(req.body.dailyLimit));
    if (!(dailyLimit >= 1 && dailyLimit <= 20)) return res.status(400).json({ error: 'Daily limit must be between 1 and 20.' });
    if (enabled) {
      const [[{ c }]] = await pool.query('SELECT COUNT(*) c FROM spin_segments WHERE active=1 AND weight > 0');
      if (!Number(c)) return res.status(400).json({ error: 'Create at least one active segment before enabling Spin & Win.' });
    }
    await pool.query('UPDATE spin_settings SET enabled=?, locked=?, daily_limit=?, updated_at=? WHERE id=1', [enabled ? 1 : 0, locked ? 1 : 0, dailyLimit, Date.now()]);
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    // Optional owner-planned sequence: up to 5 entries, each either null
    // (normal weighted pick) or an EXISTING ACTIVE segment id. Invalid or
    // disabled slot ids are rejected — never silently accepted.
    let plannedSequence = null;
    if (req.body?.plannedSequence !== undefined) {
      const raw = req.body.plannedSequence;
      if (raw !== null && !Array.isArray(raw)) return res.status(400).json({ error: 'plannedSequence must be an array of up to 5 segment ids (or null).' });
      const list = raw === null ? [] : raw.slice(0, 5).map(v => (v === null || v === undefined ? null : Math.round(Number(v))));
      if (list.some(v => v !== null && (!Number.isInteger(v) || v <= 0))) return res.status(400).json({ error: 'Every planned entry must be null or a valid segment id.' });
      const ids = list.filter(v => v !== null);
      if (ids.length) {
        const [found] = await pool.query('SELECT id FROM spin_segments WHERE id IN (?) AND active=1', [ids]);
        const okIds = new Set(found.map(r => Number(r.id)));
        const missing = ids.filter(i => !okIds.has(Number(i)));
        if (missing.length) return res.status(400).json({ error: 'Planned slot(s) ' + missing.join(', ') + ' do not exist or are disabled. Enable the slot first.' });
      }
      plannedSequence = JSON.stringify(list);
      await pool.query('UPDATE spin_settings SET planned_sequence=?, planned_used=0, updated_at=? WHERE id=1', [plannedSequence, Date.now()]);
    }
    await logAdminAction({ adminUid, action: 'spin_settings', targetUid: null, metadata: { enabled, locked, dailyLimit, plannedSequence: plannedSequence === null ? undefined : JSON.parse(plannedSequence) } });
    const fresh = await spinSettings();
    res.json({ success: true, enabled: fresh.enabled, locked: fresh.locked, dailyLimit: fresh.dailyLimit, plannedSequence: fresh.plannedSequence, plannedUsed: fresh.plannedUsed });
  } catch (e) { console.error('spin settings', e); res.status(500).json({ error: e.message || 'Unable to save spin settings.' }); }
});

app.post('/api/admin/spin/segment/save', requireMainAdmin, async (req, res) => {
  try {
    await ensureSpinTables();
    const id = Number(req.body?.id) || 0;
    const label = String(req.body?.label || '').trim().slice(0, 80);
    const prizeInr = Math.max(0, Number(req.body?.prizeInr) || 0);
    const weight = Math.round(Number(req.body?.weight) || 0);
    const color = String(req.body?.color || '#1677FF').trim().slice(0, 20) || '#1677FF';
    const active = req.body?.active === undefined ? 1 : (req.body.active ? 1 : 0);
    const sortOrder = Math.round(Number(req.body?.sortOrder) || 0);
    if (!label) return res.status(400).json({ error: 'Segment label is required.' });
    if (!(weight >= 1 && weight <= 10000)) return res.status(400).json({ error: 'Weight must be between 1 and 10000.' });
    if (prizeInr > 1000000) return res.status(400).json({ error: 'Prize cannot exceed 10,00,000 INR.' });
    let segmentId = id;
    if (id) {
      const [u] = await pool.query('UPDATE spin_segments SET label=?, prize_inr=?, weight=?, color=?, active=?, sort_order=? WHERE id=?',
        [label, prizeInr, weight, color, active, sortOrder, id]);
      if (!u.affectedRows) return res.status(404).json({ error: 'Segment not found.' });
    } else {
      const [ins] = await pool.query('INSERT INTO spin_segments (label, prize_inr, weight, color, active, sort_order, created_at) VALUES (?,?,?,?,?,?,?)',
        [label, prizeInr, weight, color, active, sortOrder, Date.now()]);
      segmentId = ins.insertId;
    }
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'spin_segment_saved', targetUid: null, metadata: { segmentId, label, prizeInr, weight, active } });
    res.json({ success: true, id: segmentId });
  } catch (e) { console.error('spin segment save', e); res.status(500).json({ error: e.message || 'Unable to save segment.' }); }
});

app.post('/api/admin/spin/segment/delete', requireMainAdmin, async (req, res) => {
  try {
    await ensureSpinTables();
    const id = Number(req.body?.id) || 0;
    if (!id) return res.status(400).json({ error: 'Segment ID is required.' });
    const [u] = await pool.query('DELETE FROM spin_segments WHERE id=?', [id]);
    if (!u.affectedRows) return res.status(404).json({ error: 'Segment not found.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'spin_segment_deleted', targetUid: null, metadata: { segmentId: id } });
    res.json({ success: true, deleted: u.affectedRows });
  } catch (e) { console.error('spin segment delete', e); res.status(500).json({ error: e.message || 'Unable to delete segment.' }); }
});

// Admin notification publishing (Announcements tab).
app.get("/api/admin/notifications", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM notifications ORDER BY id DESC LIMIT 50');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/notifications", requireAdmin, async (req, res) => {
  try {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Please enter a notification message.' });
    if (message.length > 2000) return res.status(400).json({ error: 'Message is too long (max 2000 characters).' });
    const title = String(req.body?.title || '').trim() || 'EarningPay Update';
    if (title.length > 255) return res.status(400).json({ error: 'Title is too long (max 255 characters).' });
    // Channel: website | android | shared. Stored in the existing `type`
    // column; 'shared' keeps the legacy 'announcement' value so every
    // existing client and test keeps working unchanged.
    const rawChannel = String(req.body?.channel || '').toLowerCase();
    const channel = ['website', 'android'].includes(rawChannel) ? rawChannel : 'announcement';
    // Audience: all users (broadcast row, user_id='') or selected UIDs
    // (one row per user, visible only to that user — the same rule the
    // existing per-user withdrawal notifications use).
    const audience = String(req.body?.audience || '').toLowerCase() === 'selected' ? 'selected' : 'all';
    let uids = [];
    if (audience === 'selected') {
      uids = [...new Set((Array.isArray(req.body?.uids) ? req.body.uids : [])
        .map(u => String(u || '').trim()).filter(Boolean))];
      if (!uids.length) return res.status(400).json({ error: 'Select at least one user for a targeted notification.' });
      if (uids.length > 500) return res.status(400).json({ error: 'Too many recipients (max 500 per send).' });
    }
    const now = Date.now();
    const recipients = audience === 'selected' ? uids : [''];
    const ids = [];
    for (const recipient of recipients) {
      const [r] = await pool.query(
        'INSERT INTO notifications (user_id, title, message, status, type, timestamp) VALUES(?,?,?,?,?,?)',
        [recipient, title, message, 'unread', channel, now]
      );
      ids.push(r.insertId);
    }
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "notification_created",
      referenceId: String(ids[0]),
      metadata: { title, channel: channel === 'announcement' ? 'shared' : channel, audience, recipients: recipients.length, message: message.slice(0, 200) }
    });
    broadcastRealtime({ type: 'notification.created', message, channel: channel === 'announcement' ? 'shared' : channel, audience });
    res.json({ success: true, id: ids[0], ids, channel: channel === 'announcement' ? 'shared' : channel, audience, recipients: recipients.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/admin/notifications/:id", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid notification id.' });
    await pool.query('DELETE FROM notifications WHERE id=?', [id]);
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "notification_deleted",
      referenceId: String(id)
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Support settings (Admin Panel → Support Settings tab). The four links live
// in the existing support_settings row; the two channel links are stored as
// JSON in support_message so no schema change is needed.
const SUPPORT_DEFAULTS = {
  whatsappNumber: '819056050721',
  whatsappChannel: 'https://whatsapp.com/channel/0029Vb83jtg42Dch8OMtEi2z',
  telegramSupport: 'https://t.me/EarningPayService1',
  telegramChannel: 'https://t.me/EarningPay20'
};

// Social contact links (Instagram / Facebook / YouTube Channel only) live in
// the SAME support_settings row as JSON inside support_message — no schema
// change, same row the four website pages already read. Strict validation:
// https-only, host allowlist per platform, no credentials in the URL.
const SOCIAL_PLATFORM_HOSTS = {
  instagram: ['instagram.com', 'www.instagram.com'],
  facebook: ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.com', 'www.fb.com'],
  youtube: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']
};
const SOCIAL_PLATFORM_LABELS = { instagram: 'Instagram', facebook: 'Facebook', youtube: 'YouTube Channel' };
function sanitizeSocialLinks(input) {
  if (!Array.isArray(input)) return { ok: false, error: 'Social links must be an array.' };
  if (input.length > 12) return { ok: false, error: 'Too many social links (max 12).' };
  const out = [];
  const seen = new Set();
  for (const raw of input) {
    const platform = String((raw && raw.platform) || '').toLowerCase().trim();
    if (!SOCIAL_PLATFORM_HOSTS[platform]) {
      return { ok: false, error: 'Unsupported platform "' + String((raw && raw.platform) || '').slice(0, 24) + '" — allowed: instagram, facebook, youtube.' };
    }
    const url = String((raw && raw.url) || '').trim();
    if (!url || url.length > 300 || !/^https:\/\//i.test(url)) return { ok: false, error: platform + ' URL must be an https:// link under 300 characters.' };
    // Reject markup/control characters outright (they are never legitimate in
    // a profile/page/channel URL). URL serialization percent-encodes many of
    // them anyway, but refusing at the source keeps stored links provably inert.
    if (/[\s<>"'`\\\u0000-\u001f\u007f]/.test(url)) return { ok: false, error: platform + ' URL must not contain spaces, quotes, angle brackets, backslashes or control characters.' };
    let u;
    try { u = new URL(url); } catch (e) { return { ok: false, error: 'Invalid URL for ' + platform + '.' }; }
    if (u.username || u.password) return { ok: false, error: platform + ' URL must not embed credentials.' };
    if (!SOCIAL_PLATFORM_HOSTS[platform].includes(u.hostname.toLowerCase())) {
      return { ok: false, error: 'URL must belong to ' + platform + ' (got host "' + u.hostname.slice(0, 40) + '").' };
    }
    let id = String((raw && raw.id) || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    if (!id) id = platform + '-' + (out.length + 1) + '-' + Math.random().toString(36).slice(2, 6);
    while (seen.has(id)) id = id + '-' + Math.random().toString(36).slice(2, 4);
    seen.add(id);
    const en = raw && raw.enabled;
    out.push({ id, platform, url: u.toString().slice(0, 300), enabled: !(en === false || en === 0 || en === 'false') });
  }
  return { ok: true, value: out };
}

app.get("/api/admin/support-settings", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM support_settings ORDER BY id LIMIT 1');
    const row = rows[0] || null;
    let channels = {};
    try { channels = row && row.support_message ? (JSON.parse(row.support_message) || {}) : {}; } catch { channels = {}; }
    res.json({
      success: true,
      data: {
        whatsappSupport: (row && row.whatsapp) || SUPPORT_DEFAULTS.whatsappNumber,
        whatsappNumber: (row && row.whatsapp) || SUPPORT_DEFAULTS.whatsappNumber,
        whatsappChannel: channels.whatsappChannel || SUPPORT_DEFAULTS.whatsappChannel,
        telegramSupport: (row && row.telegram) || SUPPORT_DEFAULTS.telegramSupport,
        telegramChannel: channels.telegramChannel || SUPPORT_DEFAULTS.telegramChannel,
        social: Array.isArray(channels.social) ? channels.social : []
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/admin/support-settings", requireAdmin, async (req, res) => {
  try {
    const whatsapp = String(req.body?.whatsapp || '').trim();
    const telegram = String(req.body?.telegram || '').trim();
    const whatsappChannel = String(req.body?.whatsappChannel || '').trim();
    const telegramChannel = String(req.body?.telegramChannel || '').trim();
    if (!whatsapp || !telegram || !whatsappChannel || !telegramChannel) {
      return res.status(400).json({ error: 'Please fill all four support links.' });
    }
    // Server-side validation: the WhatsApp value stays a short phone-style
    // identifier; the other three must be https:// links. Nothing else about
    // the existing settings format changes.
    if (!/^[+0-9]{5,20}$/.test(whatsapp)) return res.status(400).json({ error: 'WhatsApp number must be 5-20 digits (optional + prefix).' });
    if (!/^https:\/\/\S{5,300}$/.test(whatsappChannel)) return res.status(400).json({ error: 'WhatsApp channel must be an https:// link.' });
    if (!/^https:\/\/\S{5,300}$/.test(telegram)) return res.status(400).json({ error: 'Telegram support must be an https:// link.' });
    if (!/^https:\/\/\S{5,300}$/.test(telegramChannel)) return res.status(400).json({ error: 'Telegram channel must be an https:// link.' });
    // Social links: keep the previously saved list unless the admin sends a
    // new one (the panel always sends the full edited list on Save).
    let social = [];
    try {
      const [er] = await pool.query('SELECT support_message FROM support_settings ORDER BY id LIMIT 1');
      const prev = er[0] && er[0].support_message ? (JSON.parse(er[0].support_message) || {}) : {};
      if (Array.isArray(prev.social)) social = prev.social;
    } catch (e) { social = []; }
    if (req.body?.social !== undefined) {
      const sv = sanitizeSocialLinks(req.body.social);
      if (!sv.ok) return res.status(400).json({ error: sv.error });
      social = sv.value;
    }
    const channels = JSON.stringify({ whatsappChannel, telegramChannel, social });
    const [rows] = await pool.query('SELECT id FROM support_settings ORDER BY id LIMIT 1');
    if (rows.length) {
      await pool.query('UPDATE support_settings SET `whatsapp`=?, `telegram`=?, `support_message`=? WHERE id=?', [whatsapp, telegram, channels, rows[0].id]);
    } else {
      await pool.query('INSERT INTO support_settings (id, `whatsapp`, `telegram`, `support_message`) VALUES (1,?,?,?)', [whatsapp, telegram, channels]);
    }
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "support_settings_updated",
      metadata: { whatsapp, telegram, whatsappChannel, telegramChannel }
    });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------------
// Public Support Settings — the SAME authoritative row the Admin Panel edits,
// read-only for website pages and the Android app (contact links only; no
// secrets). Screens fall back to their built-in defaults if this fails.
// -----------------------------------------------------------------------------
app.get("/api/support-settings", async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM support_settings ORDER BY id LIMIT 1');
    const row = rows[0] || null;
    let channels = {};
    try { channels = row && row.support_message ? (JSON.parse(row.support_message) || {}) : {}; } catch { channels = {}; }
    res.json({
      success: true,
      data: {
        whatsappSupport: (row && row.whatsapp) || SUPPORT_DEFAULTS.whatsappNumber,
        whatsappNumber: (row && row.whatsapp) || SUPPORT_DEFAULTS.whatsappNumber,
        whatsappChannel: channels.whatsappChannel || SUPPORT_DEFAULTS.whatsappChannel,
        telegramSupport: (row && row.telegram) || SUPPORT_DEFAULTS.telegramSupport,
        telegramChannel: channels.telegramChannel || SUPPORT_DEFAULTS.telegramChannel,
        social: Array.isArray(channels.social) ? channels.social : []
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------------
// Package Catalog — the packages table ALREADY exists (code/name/currency/
// amount/commission_rate/course_file/active). The Admin Panel → Packages tab
// manages it; the Product page (website) and the Android app read it. The four
// official packages are seeded unchanged (same names, prices, commission rates
// and course PDFs as the original hard-coded catalog); admins can edit display
// fields and enable/disable availability, but commission_rate is financial
// business rule and is never editable through the panel. Purchase validation
// keeps the built-in rate table as fallback, so existing behaviour only
// changes when an admin explicitly deactivates a package.
// -----------------------------------------------------------------------------
const OFFICIAL_PACKAGES = [
  { code: 'starter-inr', name: 'Starter Pack', amount: 100, currency: 'INR', commission_rate: 0.5, course_file: 'EarningPay_STARTER_PACK_Course.pdf' },
  { code: 'basic-inr', name: 'Basic Pack', amount: 200, currency: 'INR', commission_rate: 0.6, course_file: 'EarningPay_BASIC_PACK_Course.pdf' },
  { code: 'starter-usdt', name: 'USDT Starter', amount: 10, currency: 'USDT', commission_rate: 0.5, course_file: 'EarningPay_USDT_STARTER_Course.pdf' },
  { code: 'pro-usdt', name: 'USDT Pro', amount: 20, currency: 'USDT', commission_rate: 0.6, course_file: 'EarningPay_USDT_PRO_Course.pdf' }
];

async function ensurePackagesTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS packages (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    code VARCHAR(40) NOT NULL,
    name VARCHAR(100) NOT NULL,
    currency ENUM('INR','USDT') NOT NULL,
    amount DECIMAL(20,4) NOT NULL,
    commission_rate DECIMAL(5,4) NOT NULL,
    course_file VARCHAR(255) DEFAULT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at BIGINT DEFAULT NULL,
    updated_at BIGINT DEFAULT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_packages_code (code),
    UNIQUE KEY uq_packages_currency_amount (currency, amount)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  const [rows] = await pool.query('SELECT COUNT(*) AS c FROM packages');
  if (numeric(rows[0] && rows[0].c) === 0) {
    const now = Date.now();
    for (const p of OFFICIAL_PACKAGES) {
      await pool.query(
        'INSERT INTO packages (code, name, currency, amount, commission_rate, course_file, active, created_at, updated_at) VALUES (?,?,?,?,?,?,1,?,?)',
        [p.code, p.name, p.currency, p.amount, p.commission_rate, p.course_file, now, now]
      );
    }
  }
}

app.get("/api/packages", async (req, res) => {
  try {
    await ensurePackagesTable();
    const [rows] = await pool.query('SELECT * FROM packages ORDER BY id ASC');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/packages", requireMainAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const amount = Number(req.body?.amount ?? req.body?.price);
    const currency = String(req.body?.currency || '').toUpperCase();
    const commissionRate = Number(req.body?.commission_rate);
    const courseFile = String(req.body?.course_file || '').trim();
    if (!name || name.length > 100) return res.status(400).json({ error: 'Package name is required (max 100 characters).' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Package amount must be a positive number.' });
    if (!['INR', 'USDT'].includes(currency)) return res.status(400).json({ error: 'Currency must be INR or USDT.' });
    if (!Number.isFinite(commissionRate) || commissionRate <= 0 || commissionRate > 1) return res.status(400).json({ error: 'Commission rate must be between 0 and 1 (e.g. 0.5 = 50%).' });
    if (courseFile && !/^[A-Za-z0-9_\- ]{1,180}\.pdf$/.test(courseFile)) return res.status(400).json({ error: 'Course file must be a plain .pdf file name.' });
    await ensurePackagesTable();
    let code = String(req.body?.code || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
    if (!code) code = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'pkg';
    const [dupe] = await pool.query('SELECT id FROM packages WHERE code=? LIMIT 1', [code]);
    if (dupe.length) code = code + '-' + Date.now().toString(36).slice(-5);
    const now = Date.now();
    let r;
    try {
      [r] = await pool.query(
        'INSERT INTO packages (code, name, currency, amount, commission_rate, course_file, active, created_at, updated_at) VALUES (?,?,?,?,?,?,1,?,?)',
        [code, name, currency, amount, commissionRate, courseFile || null, now, now]
      );
    } catch (e) {
      if (String(e && e.message).includes('uq_packages_currency_amount')) {
        return res.status(409).json({ error: 'Another package already uses this currency + amount.' });
      }
      throw e;
    }
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "package_created", referenceId: String(r.insertId),
      metadata: { code, name, amount, currency, commission_rate: commissionRate }
    });
    const [rows] = await pool.query('SELECT * FROM packages WHERE id=?', [r.insertId]);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/admin/packages/:id", requireMainAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid package id.' });
    await ensurePackagesTable();
    const [existing] = await pool.query('SELECT * FROM packages WHERE id=? LIMIT 1', [id]);
    if (!existing.length) return res.status(404).json({ error: 'Package not found.' });
    const cur = existing[0];
    const updates = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > 100) return res.status(400).json({ error: 'Package name is required (max 100 characters).' });
      updates.name = name;
    }
    if (req.body?.amount !== undefined || req.body?.price !== undefined) {
      const amount = Number(req.body?.amount ?? req.body?.price);
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Package amount must be a positive number.' });
      updates.amount = amount;
    }
    if (req.body?.currency !== undefined) {
      const currency = String(req.body.currency).toUpperCase();
      if (!['INR', 'USDT'].includes(currency)) return res.status(400).json({ error: 'Currency must be INR or USDT.' });
      updates.currency = currency;
    }
    if (req.body?.course_file !== undefined) {
      const courseFile = String(req.body.course_file).trim();
      if (courseFile && !/^[A-Za-z0-9_\- ]{1,180}\.pdf$/.test(courseFile)) return res.status(400).json({ error: 'Course file must be a plain .pdf file name.' });
      updates.course_file = courseFile || null;
    }
    if (req.body?.active !== undefined) updates.active = req.body.active ? 1 : 0;
    if (req.body?.enabled !== undefined) updates.active = req.body.enabled ? 1 : 0;
    // commission_rate is intentionally NOT updatable here: commission rules
    // are established business rules and change only through a reviewed,
    // code-level migration.
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update.' });
    updates.updated_at = Date.now();
    try {
      await pool.query(
        `UPDATE packages SET ${Object.keys(updates).map(k => `\`${k}\`=?`).join(',')} WHERE id=?`,
        [...Object.values(updates), id]
      );
    } catch (e) {
      if (String(e && e.message).includes('uq_packages_currency_amount')) {
        return res.status(409).json({ error: 'Another package already uses this currency + amount.' });
      }
      throw e;
    }
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: Object.keys(updates).every(k => ['active', 'updated_at'].includes(k)) ? "package_availability_changed" : "package_updated",
      referenceId: String(id),
      metadata: { before: { name: cur.name, amount: Number(cur.amount), currency: cur.currency, active: Number(cur.active) }, changes: Object.keys(updates).filter(k => k !== 'updated_at') }
    });
    const [rows] = await pool.query('SELECT * FROM packages WHERE id=?', [id]);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Course email logs (Admin Panel → Course Emails): every settled payment's
// course-PDF delivery attempt, with a manual retry for failed rows.
app.get("/api/admin/course-emails", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM course_email_logs ORDER BY id DESC LIMIT 200');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------------
// Agent salary (Admin Panel "Check Salary" / "Pay Salary"). The rules table
// (agent_salary_rules) is the single source of truth for salary amounts and
// eligibility — payouts write agent_salary_history, which is unique per
// (uid, salary_date) so a day can never be paid twice.
// -----------------------------------------------------------------------------

const AGENT_SALARY_TABLE = {
  "INR:100": [[10,1000,250],[25,2500,600],[40,4000,1000],[60,6000,1500],[80,8000,2000],[100,10000,2500],[150,15000,3750],[200,20000,5000],[500,50000,12500]],
  "INR:200": [[10,2000,500],[25,5000,1250],[40,8000,2000],[60,12000,3000],[80,16000,4000],[100,20000,5000],[150,30000,7500],[200,40000,10000],[500,100000,25000]],
  "USDT:10": [[10,100,25],[25,250,60],[40,400,100],[60,600,150],[80,800,200],[100,1000,250],[150,1500,375],[200,2000,500],[500,5000,1250]],
  "USDT:20": [[10,200,50],[25,500,125],[40,800,200],[60,1200,300],[80,1600,400],[100,2000,500],[150,3000,750],[200,4000,1000],[500,10000,2500]]
};

// Seed the existing Agent Salary Rules into agent_salary_rules when the table
// is empty (the rules are unchanged — same values the Admin Panel shows).
async function seedAgentSalaryRules() {
  try {
    const [[cnt]] = await pool.query('SELECT COUNT(*) AS c FROM agent_salary_rules');
    if (numeric(cnt && cnt.c) > 0) return;
    for (const [key, rows] of Object.entries(AGENT_SALARY_TABLE)) {
      const [currency, pkg] = key.split(':');
      for (const [members, deposit, salary] of rows) {
        await pool.query(
          'INSERT IGNORE INTO agent_salary_rules (currency, package_amount, target_members, target_deposit, salary) VALUES (?,?,?,?,?)',
          [currency, Number(pkg), members, deposit, salary]
        );
      }
    }
    console.log('Seeded agent_salary_rules from the existing salary table.');
  } catch (e) {
    console.error('agent salary rules seed:', e.message || e);
  }
}

async function computeAgentSalaryStatus(targetUid) {
  const user = await findUser(targetUid);
  if (!user) throw Object.assign(new Error('User not found.'), { expected: true });
  const uidKey = String(user.uid || user.custom_uid || user.id);
  const currency = String(user.agent_currency || user.agentCurrency || user.activation_currency || user.activationCurrency || 'INR').toUpperCase();
  const pkg = Number(user.agent_package ?? user.agentPackage ?? user.activation_package ?? user.activationPackage ?? 0) || 0;
  const level = Number(user.agent_daily_capacity ?? user.agentDailyCapacity ?? user.agent_salary_level ?? user.agentSalaryLevel ?? 0) || 0;
  const today = isoDate();
  let members = 0, teamDeposit = 0;
  try {
    const [[stats]] = await pool.query('SELECT * FROM agent_daily_stats WHERE uid=? AND stat_date=? LIMIT 1', [uidKey, today]);
    if (stats) {
      members = numeric(stats.members);
      teamDeposit = numeric(stats.team_deposit ?? stats.teamDeposit);
    }
  } catch (e) { console.error('agent salary stats:', e.message || e); }
  const [rules] = await pool.query(
    'SELECT * FROM agent_salary_rules WHERE currency=? AND package_amount=? ORDER BY target_members LIMIT 50',
    [currency === 'USDT' ? 'USDT' : 'INR', pkg]
  );
  const rule = rules.find(r => numeric(r.target_members) === level) ||
    (rules.length && level === 0 ? rules[0] : null);
  const targetMembers = rule ? numeric(rule.target_members) : level;
  const targetDeposit = rule ? numeric(rule.target_deposit) : 0;
  const salary = rule ? numeric(rule.salary) : 0;
  const eligible = !!rule && members >= numeric(rule.target_members) && teamDeposit >= numeric(rule.target_deposit);
  let alreadyPaid = false;
  try {
    const [[hist]] = await pool.query('SELECT id FROM agent_salary_history WHERE uid=? AND salary_date=? LIMIT 1', [uidKey, today]);
    alreadyPaid = !!hist;
  } catch (e) { console.error('agent salary history:', e.message || e); }
  return {
    uid: uidKey, currency: currency === 'USDT' ? 'USDT' : 'INR', packageAmount: pkg,
    approvedLevel: level, members, targetMembers, teamDeposit, targetDeposit,
    salary, eligible, alreadyPaid, date: today
  };
}

app.post("/api/admin/course-emails/retry", requireAdmin, async (req, res) => {
  try {
    const paymentId = String(req.body?.paymentId || '').trim();
    if (!paymentId) return res.status(400).json({ error: 'paymentId is required.' });
    await queueCourseEmailForPayment(paymentId);
    const [rows] = await pool.query('SELECT * FROM course_email_logs WHERE payment_id=? ORDER BY id DESC LIMIT 1', [paymentId]);
    res.json({ success: true, log: rows[0] || null });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Course email retry failed.' });
  }
});

app.post("/api/admin/agent-salary/check", requireAdmin, async (req, res) => {
  try {
    const uid = String(req.body?.uid || '').trim();
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    res.json({ success: true, data: await computeAgentSalaryStatus(uid) });
  } catch (e) {
    res.status(e.expected ? 404 : 500).json({ error: e.message || 'Salary check failed.' });
  }
});

app.post("/api/admin/agent-salary/pay", requireMainAdmin, async (req, res) => {
  try {
    const uid = String(req.body?.uid || '').trim();
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    const status = await computeAgentSalaryStatus(uid);
    if (status.alreadyPaid) return res.status(400).json({ error: 'Salary already paid for today.' });
    if (!status.eligible) return res.status(400).json({ error: 'Agent is not eligible for today\'s salary yet.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const now = Date.now();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'INSERT INTO agent_salary_history (uid, salary_date, currency, package_amount, members, team_deposit, target_members, target_deposit, salary, status, paid_by, paid_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [status.uid, status.date, status.currency, status.packageAmount, status.members, status.teamDeposit, status.targetMembers, status.targetDeposit, status.salary, 'paid', adminUid, now]
      );
      // Credit the salary to the agent's balance (USDT salaries are stored
      // in balance at the platform rate, like every other credit).
      const creditInr = status.currency === 'USDT' ? numeric(status.salary) * USDT_TO_INR : numeric(status.salary);
      if (creditInr > 0) {
        const ucols = await columns('users');
        const mirrorCols = ['balance', 'balance_inr', 'totalbalance', 'balance_usdt'].filter(c => ucols.has(c));
        const [[u]] = await conn.query('SELECT `balance`, `balance_usdt`, `usdt_balance` FROM users WHERE `uid`=? FOR UPDATE', [status.uid]);
        const next = Number((effectiveBalanceInr(u || { balance: 0 }) + creditInr).toFixed(4));
        const values = { balance: next, balance_inr: next, totalbalance: next, balance_usdt: Number((next / USDT_TO_INR).toFixed(4)) };
        await conn.query(
          `UPDATE users SET ${mirrorCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
          [...mirrorCols.map(c => values[c]), status.uid]
        );
      }
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      try { conn.release(); } catch {}
    }
    await logAdminAction({
      adminUid: adminUid,
      action: "agent_salary_paid",
      targetUid: status.uid,
      referenceId: status.date,
      amount: status.salary,
      metadata: { currency: status.currency, packageAmount: status.packageAmount, members: status.members, teamDeposit: status.teamDeposit, targetMembers: status.targetMembers, targetDeposit: status.targetDeposit }
    });
    broadcastRealtime({ type: 'agent.salary.paid', uid: status.uid, salary: status.salary, currency: status.currency });
    res.json({ success: true, data: { uid: status.uid, salary: status.salary, currency: status.currency } });
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Salary already paid for today.' });
    console.error('agent salary pay', e);
    res.status(e.expected ? 404 : 500).json({ error: e.message || 'Salary payment failed.' });
  }
});
// User-facing agent status (Android + website): reuses the EXACT same
// computation as the admin salary check — same rules, same eligibility
// conditions, scoped to the signed-in user's own uid.
app.post("/api/agent/status", requireAuth, async (req, res) => {
  try {
    const me = req.auth.user;
    const myUid = String(me.uid || me.custom_uid || me.id || "");
    const requested = String(req.body?.uid || "").trim();
    if (requested && requested !== myUid && !isAdminUser(me)) {
      return res.status(403).json({ error: "Not authorized for this user." });
    }
    const status = await computeAgentSalaryStatus(requested || myUid);
    const [history] = await pool.query("SELECT * FROM agent_salary_history WHERE uid=? ORDER BY salary_date DESC, id DESC LIMIT 60", [status.uid]);
    const [rules] = await pool.query("SELECT * FROM agent_salary_rules WHERE currency=? AND package_amount=? ORDER BY target_members", [status.currency, status.packageAmount]);
    res.json({ success: true, data: status, history, rules });
  } catch (e) {
    res.status(e.expected ? 404 : 500).json({ error: e.message || "Agent status unavailable." });
  }
});

// -----------------------------------------------------------------------------
// PAYMENT OPTIONS + MANUAL USDT (TRC20) DEPOSIT REVIEW
// -----------------------------------------------------------------------------
// Admin-managed switches for how users may pay for packages:
//   demo_checkout — the client-side checkout that settles immediately
//                   (sandbox/demo only until a live gateway is connected)
//   usdt_trc20    — manual USDT transfer, reviewed and approved by an admin;
//                   approval settles through the exact same settlement path
//                   (commissions, activation, idempotency guards included).
async function ensurePaymentTables() {
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_options (
    method VARCHAR(64) NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 0,
    label VARCHAR(120) DEFAULT NULL,
    config_json TEXT,
    updated_at BIGINT DEFAULT NULL,
    PRIMARY KEY (method)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS deposit_requests (
    id VARCHAR(80) NOT NULL,
    uid VARCHAR(128) NOT NULL,
    method VARCHAR(32) NOT NULL DEFAULT 'usdt_trc20',
    currency VARCHAR(16) NOT NULL,
    package_amount DECIMAL(20,4) NOT NULL,
    package_name VARCHAR(120) DEFAULT NULL,
    tx_hash VARCHAR(160) NOT NULL,
    amount_sent DECIMAL(20,6) DEFAULT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'pending',
    note VARCHAR(500) DEFAULT NULL,
    settlement_error VARCHAR(500) DEFAULT NULL,
    reviewed_by VARCHAR(128) DEFAULT NULL,
    reviewed_at BIGINT DEFAULT NULL,
    created_at BIGINT DEFAULT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_deposit_requests_tx (method, tx_hash),
    KEY idx_deposit_requests_status (status),
    KEY idx_deposit_requests_uid (uid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Seed each default method if missing (INSERT IGNORE keeps this idempotent
  // on databases created before a newer method existed).
  const now = Date.now();
  const defaults = [
    ['demo_checkout', 1, 'Online Checkout (Demo)', '{}'],
    ['usdt_trc20', 0, 'USDT Transfer (TRC20 \u2014 manual review)', '{}'],
    ['withdrawal_fee', 0, 'Withdrawal Fee', JSON.stringify({ percent: 0 })],
    // INR gateway: integration structure kept, live processing intentionally
    // BLOCKED until official RuPayX documentation + credentials are verified.
    ['rupayx_inr', 0, 'INR UPI (RuPayX) - BLOCKED: official docs/credentials required',
      JSON.stringify({ status: 'blocked', reason: 'Official RuPayX API documentation and merchant credentials have not been provided. Live pay-in/pay-out stays disabled.' })],
    // System toggles (Main Admin only; enforced on the backend).
    ['maintenance_mode', 0, 'Maintenance Mode', '{}'],
    ['pause_withdrawals', 0, 'Pause Withdrawals', '{}'],
    ['pause_registrations', 0, 'Pause Registrations', '{}'],
    ['auto_backup', 0, 'Automatic Backups', JSON.stringify({ keep: 14 })],
    // PAYMENT MODE (FIX E): the single server-enforced master switch between
    // the sandbox and the real gateway. Defaults to DEMO — live payments can
    // only be turned on by the Main Admin from System Controls (audited), and
    // demo mode can never be activated in production.
    ['payment_mode', 0, 'Payment Mode', JSON.stringify({ mode: 'demo' })]
  ];
  for (const [dm, de, dl, dc] of defaults) {
    await pool.query('INSERT IGNORE INTO payment_options (method, enabled, label, config_json, updated_at) VALUES (?,?,?,?,?)',
      [dm, de, dl, dc, now]);
  }
}

const PAYMENT_OPTION_METHODS = ['demo_checkout', 'usdt_trc20', 'withdrawal_fee'];
// Demo checkout is a DEVELOPMENT/TEST facility only. In production it must
// never be offered to users and the client-side settlement path is refused
// server-side (see /api/callable/settleSuccessfulPayment), so a simulated
// success can never credit a real wallet in a live deployment.
function isProductionRuntime() { return process.env.NODE_ENV === 'production'; }
// Owner-level system toggles reuse the same audited settings store.
const SYSTEM_TOGGLE_METHODS = ['maintenance_mode', 'pause_withdrawals', 'pause_registrations', 'auto_backup', 'rupayx_inr'];

async function paymentOption(method) {
  await ensurePaymentTables();
  const [rows] = await pool.query('SELECT * FROM payment_options WHERE method=? LIMIT 1', [String(method || '')]);
  const row = rows[0] || null;
  if (!row) return null;
  let config = {};
  try { config = row.config_json ? JSON.parse(row.config_json) : {}; } catch {}
  return { method: String(row.method), enabled: !!Number(row.enabled), label: String(row.label || ''), config };
}

// ---------------------------------------------------------------------------
// PAYMENT MODE (server-enforced LIVE/DEMO switch, FIX E).
// The mode lives in payment_options (method='payment_mode'); EVERY gateway
// entry point reads it through rupayxGuard()/paymentMode(), so a browser or
// a forged client request can never bypass it. Default = demo.
async function paymentMode() {
  try {
    const opt = await paymentOption('payment_mode');
    const mode = String((opt && opt.config && opt.config.mode) || 'demo').toLowerCase();
    return mode === 'live' ? 'live' : 'demo';
  } catch (e) { return 'demo'; }
}
// Public read: the current mode (not a secret) — lets UIs label themselves.
app.get('/api/payment-mode', async (req, res) => {
  try { res.json({ success: true, data: { mode: await paymentMode() } }); }
  catch (e) { res.status(500).json({ error: 'Payment mode unavailable.' }); }
});
// Main-Admin-only mode switch: explicit confirmation token required, every
// change written to the admin audit log, demo mode refused in production.
app.post('/api/admin/payment-mode', requireMainAdmin, async (req, res) => {
  try {
    const mode = String(req.body?.mode || '').toLowerCase();
    if (mode !== 'live' && mode !== 'demo') return res.status(400).json({ error: 'Mode must be "live" or "demo".' });
    if (req.body?.confirm !== 'CONFIRM') {
      return res.status(400).json({ error: 'Confirmation required: send confirm="CONFIRM" to switch payment mode.' });
    }
    if (mode === 'demo' && isProductionRuntime()) {
      return res.status(400).json({ error: 'Demo Payment Mode cannot be activated in production.' });
    }
    const before = await paymentMode();
    await ensurePaymentTables();
    await pool.query('UPDATE payment_options SET enabled=?, config_json=?, updated_at=? WHERE method=?',
      [mode === 'live' ? 1 : 0, JSON.stringify({ mode }), Date.now(), 'payment_mode']);
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''),
      action: 'payment_mode_changed', targetUid: 'payment_mode', referenceId: 'payment_mode', amount: 0,
      metadata: { from: before, to: mode }
    });
    let warning = null;
    if (mode === 'live') {
      const cfg = await rupayxConfig();
      if (!String(cfg.apiToken || '')) warning = 'Live mode is on, but no merchant API token is saved — gateway calls stay blocked until a token is configured.';
    }
    res.json({ success: true, data: { mode, previous: before, warning } });
  } catch (e) {
    console.error('payment-mode', e && e.message ? e.message : e);
    res.status(500).json({ error: e.message || 'Payment mode update failed.' });
  }
});

// Public: which payment methods are currently available (and, for manual
// USDT, where to send the money). Only user-relevant config keys are exposed.
app.get("/api/payment-options", async (req, res) => {
  try {
    await ensurePaymentTables();
    // Users only ever see real user-facing methods (system toggles and admin
    // config stay admin-only; NO secrets are ever serialized here).
    const [rows] = await pool.query(
      `SELECT method, enabled, label, config_json FROM payment_options WHERE method IN (${PAYMENT_OPTION_METHODS.map(() => '?').join(',')})`,
      PAYMENT_OPTION_METHODS);
    const prod = isProductionRuntime();
    const data = rows.map(r => {
      let config = {};
      try { config = r.config_json ? JSON.parse(r.config_json) : {}; } catch {}
      const safe = {};
      if (config.usdtAddress) safe.usdtAddress = String(config.usdtAddress);
      if (config.percent !== undefined) safe.percent = numeric(config.percent);
      let enabled = !!Number(r.enabled);
      if (String(r.method) === 'demo_checkout' && prod && enabled) {
        // Production: the simulated checkout is never offered to users.
        enabled = false;
        safe.disabledReason = 'Demo checkout is disabled in production.';
      }
      return { method: String(r.method), enabled, label: String(r.label || ''), config: safe };
    });
    // Current payment mode + the platform's documented USD->INR pack rate so
    // UIs can label DEMO mode honestly and show USD packs' INR gateway value.
    const mode = await paymentMode();
    // RuPayX availability (user-facing, token NEVER included): the deposit
    // screen offers the REAL gateway only when the admin master switch, the
    // merchant API token and live mode are all on. Otherwise users never see
    // a dead button, and /api/rupayx/* would refuse anyway (rupayxGuard).
    try {
      const rx = await paymentOption('rupayx_inr');
      // BUG FIX (demo-not-live root cause): the availability probe must use
      // the SAME token/live source rupayxGuard() enforces (rupayxConfig():
      // saved config first, then the RUPAYX_API_TOKEN platform secret).
      // Checking only config.api_token hid the RuPayX button whenever the
      // token lived in the environment, even though the gateway itself worked.
      const rxLive = await rupayxConfig();
      const tokenSet = !!String(rxLive.apiToken || '');
      const live = !!rxLive.liveEnabled;
      data.push({
        method: 'rupayx_inr',
        // FIX E: the real gateway is only offered when the server-wide mode
        // is LIVE — in Demo Payment Mode users never see a dead live button.
        enabled: !!(rx && rx.enabled && tokenSet && live && mode === 'live'),
        label: 'UPI / Netbanking / Cards (RuPayX)',
        config: { configured: !!(tokenSet && live), live, mode }
      });
    } catch (e) { /* availability probe must never break payment options */ }
    res.json({ success: true, data, mode, usdtToInr: USDT_TO_INR });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Failed to load payment options.' });
  }
});

// Admin: enable/disable a method independently and edit its config
// (e.g. the USDT TRC20 wallet address users must send to).
app.post("/api/admin/payment-options/update", requireMainAdmin, async (req, res) => {
  try {
    const method = String(req.body?.method || '').trim();
    if (!PAYMENT_OPTION_METHODS.includes(method) && !SYSTEM_TOGGLE_METHODS.includes(method)) return res.status(400).json({ error: 'Unknown payment method.' });
    await ensurePaymentTables();
    const existing = await paymentOption(method);
    const enabled = req.body?.enabled === undefined ? (existing ? existing.enabled : false) : !!req.body.enabled;
    const label = req.body?.label !== undefined
      ? String(req.body.label).slice(0, 120)
      : (existing ? existing.label : method);
    const config = Object.assign({}, existing ? existing.config : {},
      (req.body?.config && typeof req.body.config === 'object') ? req.body.config : {});
    if (config.usdtAddress !== undefined) config.usdtAddress = String(config.usdtAddress).slice(0, 120);
    if (method === 'withdrawal_fee' && config.percent !== undefined) {
      const pct = Number(config.percent);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return res.status(400).json({ error: 'Withdrawal fee percent must be between 0 and 100.' });
      }
      config.percent = pct;
    }
    await pool.query(
      'INSERT INTO payment_options (method, enabled, label, config_json, updated_at) VALUES (?,?,?,?,?) ' +
      'ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), label=VALUES(label), config_json=VALUES(config_json), updated_at=VALUES(updated_at)',
      [method, enabled ? 1 : 0, label, JSON.stringify(config), Date.now()]
    );
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''),
      action: 'payment_option_updated',
      targetUid: method,
      referenceId: method,
      amount: 0,
      metadata: { enabled, label }
    });
    const updatedOpt = await paymentOption(method);
    if (updatedOpt && updatedOpt.config) delete updatedOpt.config.api_token; // never expose gateway credentials
    res.json({ success: true, data: updatedOpt });
  } catch (e) {
    console.error('payment option update', e);
    res.status(500).json({ error: e.message || 'Update failed.' });
  }
});

// Admin: review a manual deposit request. The pending \u2192 approved/rejected flip
// is atomic (exactly-once), and approval then settles through the SAME
// settlement pipeline as an online payment \u2014 idempotent on the deterministic
// payment id, so re-approving replays instead of double-crediting.
app.post("/api/admin/deposit-request/review", requireMainAdmin, async (req, res) => {
  try {
    const requestId = String(req.body?.requestId || '').trim();
    const action = String(req.body?.action || '').toLowerCase();
    const note = String(req.body?.note || '').slice(0, 500);
    if (!requestId || !['approve', 'reject'].includes(action)) {
      return res.status(400).json({ error: 'requestId and action (approve|reject) are required.' });
    }
    await ensurePaymentTables();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const now = Date.now();
    let request = null;
    let settleOutcome = null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[row]] = await conn.query('SELECT * FROM deposit_requests WHERE id=? FOR UPDATE', [requestId]);
      if (!row) throw Object.assign(new Error('Deposit request not found.'), { expected: 404 });
      request = row;
      if (String(row.status) === 'pending') {
        const nextStatus = action === 'approve' ? 'approved' : 'rejected';
        const [upd] = await conn.query(
          'UPDATE deposit_requests SET status=?, note=?, reviewed_by=?, reviewed_at=?, settlement_error=NULL WHERE id=? AND status=?',
          [nextStatus, note || null, adminUid, now, requestId, 'pending']
        );
        if (!upd.affectedRows) throw Object.assign(new Error('Deposit request is no longer pending.'), { expected: 409 });
      } else if (action === 'approve' && String(row.status) !== 'approved') {
        throw Object.assign(new Error(`Cannot approve a ${row.status} request.`), { expected: 409 });
      } else if (action === 'reject' && String(row.status) !== 'rejected') {
        throw Object.assign(new Error(`Cannot reject a ${row.status} request.`), { expected: 409 });
      }
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      try { conn.release(); } catch {}
    }
    if (action === 'approve') {
      try {
        settleOutcome = await completeSettlement({
          paymentId: 'USDTDEP_' + requestId,
          transactionId: String(request.tx_hash || ('USDTDEP_' + requestId)),
          paymentStatus: 'successful',
          currency: 'USDT',
          packageAmount: Number(request.package_amount),
          packageName: String(request.package_name || '')
        }, String(request.uid));
        await pool.query('UPDATE deposit_requests SET settlement_error=NULL, reviewed_by=?, reviewed_at=? WHERE id=?', [adminUid, now, requestId]);
      } catch (e) {
        await pool.query('UPDATE deposit_requests SET settlement_error=? WHERE id=?',
          [String((e && e.message) || 'settlement failed').slice(0, 500), requestId]).catch(() => {});
        return res.status(500).json({
          error: 'Request approved but settlement failed: ' + ((e && e.message) || 'unknown'),
          requestId
        });
      }
    }
    await logAdminAction({
      adminUid,
      action: action === 'approve' ? 'deposit_request_approved' : 'deposit_request_rejected',
      targetUid: String(request.uid),
      referenceId: requestId,
      amount: numeric(request.package_amount),
      metadata: { currency: request.currency, txHash: request.tx_hash, note: note || undefined, settled: !!(settleOutcome && settleOutcome.settled) }
    });
    broadcastRealtime({ type: 'deposit_request.' + (action === 'approve' ? 'approved' : 'rejected'), uid: String(request.uid), requestId });
    const [[fresh]] = await pool.query('SELECT * FROM deposit_requests WHERE id=?', [requestId]);
    res.json({ success: true, data: fresh, settlement: settleOutcome });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('deposit request review', e);
    res.status(500).json({ error: e.message || 'Review failed.' });
  }
});

// =============================================================================
// UPDATES 62/63/64 — MAIN-ADMIN-ONLY: MANUAL DEPOSITS, TODAY'S REGISTRATION &
// DEPOSIT REPORT, COMMISSION MANAGEMENT (requireMainAdmin on every route)
// =============================================================================
// =============================================================================
// RUPAYX / UPX INR GATEWAY ADAPTER — official docs verified at
// https://rupayex.net/documentation (public): POST /api/create-order,
// GET /api/order-status, POST /api/create-payout, GET /api/payout-status,
// auth = X-Api-Token header, and NO webhook signature is defined — so payment
// status must be verified by polling order-status, never trusted from a
// browser redirect.
//
// DIAGNOSIS: no merchant credentials exist anywhere in this project (no
// .env files, no stored API token), so live pay-in/pay-out stays BLOCKED
// until the owner registers a merchant account and saves the token in
// System Controls. This adapter is the complete safe integration structure:
// Main-Admin-only settings, server-side-only token (stripped from every API
// response, never logged), validation, error handling, and settlement that
// runs ONLY through the existing trusted settleSuccessfulPayment service
// (idempotent, commission + activation rules unchanged).
// =============================================================================
async function rupayxConfig() {
  const opt = await paymentOption('rupayx_inr');
  const cfg = (opt && opt.config) || {};
  return {
    baseUrl: String(cfg.base_url || 'https://rupayex.net/api').replace(/\/+$/, ''),
    // Token sources, in order: Main-Admin-saved config (System Controls,
    // stored server-side only) or the platform secret RUPAYX_API_TOKEN.
    // Never returned by any API, never logged, never committed to Git.
    apiToken: String(cfg.api_token || process.env.RUPAYX_API_TOKEN || ''),
    liveEnabled: !!cfg.live_enabled,
    mock: !!cfg.mock_mode
  };
}
// Safe view for the admin UI — the token itself is NEVER serialized.
function rupayxView(cfg) {
  return {
    baseUrl: cfg.baseUrl,
    apiTokenSet: !!cfg.apiToken,
    liveEnabled: !!cfg.liveEnabled,
    mock: !!cfg.mock,
    status: (cfg.liveEnabled && cfg.apiToken) ? 'configured' : 'blocked',
    reason: 'Official documentation verified (rupayex.net/documentation). Live pay-in/pay-out stays disabled until a merchant API token is saved and live mode is switched on by the Main Admin.'
  };
}
async function rupayxCall(cfg, method, path, body) {
  const url = cfg.baseUrl + path;
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Api-Token': cfg.apiToken },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  // A non-JSON body (e.g. the gateway's HTML login page, which it returns
  // on certain validation failures with HTTP 200) must be treated as a
  // gateway error — never as an empty success object.
  if (!data) throw Object.assign(new Error('RuPayX gateway returned a non-JSON response (HTTP ' + res.status + ').'), { expected: 502 });
  return { httpStatus: res.status, data };
}
async function rupayxGuard() {
  const cfg = await rupayxConfig();
  if (!cfg.apiToken || !cfg.liveEnabled) {
    throw Object.assign(new Error('RuPayX live INR payments are disabled. Save the merchant API token and switch live mode ON (Main Admin, System Controls) first.'), { expected: 503 });
  }
  // FIX E: the LIVE/DEMO master switch is enforced here — every gateway
  // entry point (pay-in, status poll, payout, probes) passes through it.
  if ((await paymentMode()) !== 'live') {
    throw Object.assign(new Error('RuPayX live payments are disabled while Demo Payment Mode is active. Switch to LIVE Payment Mode in the Admin Panel (System Controls) first.'), { expected: 503 });
  }
  return cfg;
}

// Main-Admin-only gateway configuration (token write-only).
app.get("/api/admin/rupayx/settings", requireMainAdmin, async (req, res) => {
  try { res.json({ success: true, data: rupayxView(await rupayxConfig()) }); }
  catch (e) { res.status(500).json({ error: e.message || 'RuPayX settings unavailable.' }); }
});
app.post("/api/admin/rupayx/settings", requireMainAdmin, async (req, res) => {
  try {
    const opt = await paymentOption('rupayx_inr');
    const cfg = Object.assign({}, opt ? opt.config : {});
    if (req.body?.baseUrl !== undefined) {
      const b = String(req.body.baseUrl || '').trim().replace(/\/+$/, '');
      if (b) {
        let u; try { u = new URL(b); } catch (e) { return res.status(400).json({ error: 'Base URL must be a valid URL (e.g. https://rupayex.net/api).' }); }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return res.status(400).json({ error: 'Base URL must be http(s).' });
        cfg.base_url = b;
      }
    }
    let tokenChanged = false;
    if (typeof req.body?.apiToken === 'string' && req.body.apiToken.length) {
      cfg.api_token = req.body.apiToken.slice(0, 200);
      tokenChanged = true;
    }
    if (req.body?.clearToken === true) { delete cfg.api_token; tokenChanged = true; }
    if (req.body?.liveEnabled !== undefined) cfg.live_enabled = !!req.body.liveEnabled;
    if (req.body?.mockMode !== undefined) cfg.mock_mode = !!req.body.mockMode;
    // The token may live in the platform secret RUPAYX_API_TOKEN instead of
    // config — live mode is allowed when EITHER source provides one.
    if (cfg.live_enabled && !cfg.api_token && !process.env.RUPAYX_API_TOKEN) return res.status(400).json({ error: 'Save the RuPayX API token before enabling live mode.' });
    await pool.query('UPDATE payment_options SET config_json=?, updated_at=? WHERE method=?', [JSON.stringify(cfg), Date.now(), 'rupayx_inr']);
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''),
      action: 'rupayx_settings_updated',
      targetUid: 'rupayx_inr', referenceId: 'rupayx_inr', amount: 0,
      // NEVER the token itself — only whether one exists.
      metadata: { baseUrl: cfg.base_url || null, liveEnabled: !!cfg.live_enabled, mockMode: !!cfg.mock_mode, tokenSet: !!cfg.api_token, tokenChanged }
    });
    res.json({ success: true, data: rupayxView(await rupayxConfig()) });
  } catch (e) {
    console.error('rupayx settings', e && e.message ? e.message : e);
    res.status(500).json({ error: e.message || 'RuPayX settings update failed.' });
  }
});

// ---- USER PAY-IN: create a hosted checkout order -------------------------
// Pending row first; the wallet is credited ONLY later, after a trusted
// order-status poll through the existing settlement service.
app.post("/api/rupayx/create-order", requireAuth, async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    const packageName = String(req.body?.packageName || 'Package').slice(0, 80);
    // FIX B: the order follows the SELECTED package currency. RuPayX charges
    // INR only, so USD/USDT packs are converted with the platform's existing
    // documented rate (USDT_TO_INR) — the gateway order is a real INR order
    // for the converted value, never an INR order mislabelled as USD. Wallet
    // credit, commission and history keep the original currency/amount.
    const reqCurrency = String(req.body?.packageType || req.body?.currency || 'INR').toUpperCase();
    const currency = (reqCurrency === 'USDT' || reqCurrency === 'USD') ? 'USDT' : 'INR';
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Please enter a valid amount.' });
    if (amount % 1 !== 0) return res.status(400).json({ error: 'RuPayX orders require a whole-rupee amount.' });
    if (!packageRate(currency, amount)) return res.status(400).json({ error: 'Unsupported package amount.' });
    // Exact selected amount is preserved end-to-end: INR orders send exactly
    // the selected figure; USDT packs send amount x USDT_TO_INR (whole INR).
    const gatewayAmountInr = currency === 'USDT' ? amount * USDT_TO_INR : amount;
    const cfg = await rupayxGuard();
    const buyer = req.auth.user;
    const uid = String(buyer.uid || buyer.custom_uid || buyer.id || '');
    if (!uid) return res.status(401).json({ error: 'Login required.' });
    const orderId = 'RUPAYX_' + Date.now() + crypto.randomBytes(4).toString('hex');
    const xfProto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const publicProto = xfProto || (req.secure ? 'https' : 'http');
    const redirectUrl = String(req.body?.redirectUrl || '').slice(0, 300) || `${publicProto}://${req.get('host') || 'localhost'}/Product.html`;
    try {
      await pool.query(
        'INSERT INTO payments (payment_id, uid, currency, package_amount, status, transaction_id, gateway_reference, extra_data) VALUES (?,?,?,?,?,?,?,?)',
        [orderId, uid, currency, amount, 'pending', orderId, 'rupayx', JSON.stringify({ source: 'rupayx', redirect_url: redirectUrl, package_name: packageName, gateway_amount_inr: gatewayAmountInr })]
      );
    } catch (e) { if (!(e && e.code === 'ER_DUP_ENTRY')) throw e; }
    // Official docs (rupayex.net/documentation): required body = user_token,
    // amount, order_id, redirect_url; optional = customer_mobile, remark1.
    // user_token is the merchant API token (docs: "Your API token").
    // remark1 = Package or Product Name (owner spec). packageName is already
    // sanitized above and defaults to 'Package' when the client omits it.
    // Docs list customer_mobile as OPTIONAL — include it only when the buyer
    // profile actually has a phone number; never invent a value.
    // customer_mobile must be a plain 10-digit Indian mobile: the gateway
    // rejects anything else (e.g. 11+ digits from an international prefix)
    // with an HTML login page instead of JSON, which surfaced as a confusing
    // "did not return a payment URL" failure. Docs mark the field optional —
    // send it only when the stored number is valid, otherwise omit it.
    let buyerPhone = String(buyer.phone || buyer.mobile || '').replace(/\D/g, '');
    if (/^91\d{10}$/.test(buyerPhone)) buyerPhone = buyerPhone.slice(2);
    if (!/^[6-9]\d{9}$/.test(buyerPhone)) buyerPhone = '';
    const orderBody = {
      user_token: cfg.apiToken,
      amount: gatewayAmountInr, order_id: orderId, redirect_url: redirectUrl,
      remark1: packageName
    };
    if (buyerPhone) orderBody.customer_mobile = buyerPhone;
    const gw = await rupayxCall(cfg, 'POST', '/create-order', orderBody);
    const d = gw.data || {};
    const paymentUrl = String(d.payment_url || d.paymentUrl || '');
    if (!paymentUrl) {
      await pool.query("UPDATE payments SET status='failed', extra_data=? WHERE payment_id=? AND status='pending'",
        [JSON.stringify({ source: 'rupayx', package_name: packageName, gateway_amount_inr: gatewayAmountInr, error: String(d.message || d.status || 'no payment_url').slice(0, 160) }), orderId]);
      return res.status(502).json({ error: 'RuPayX did not return a payment URL' + (d.message ? ': ' + String(d.message).slice(0, 160) : '.') });
    }
    await pool.query('UPDATE payments SET extra_data=? WHERE payment_id=?',
      [JSON.stringify({ source: 'rupayx', payment_url: paymentUrl.slice(0, 300), redirect_url: redirectUrl, package_name: packageName, gateway_amount_inr: gatewayAmountInr }), orderId]);
    res.json({ success: true, data: { orderId, paymentUrl, amount: gatewayAmountInr, requestedAmount: amount, currency, status: 'pending' } });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx create-order', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Could not reach RuPayX right now. Please try again.' });
  }
});

// ---- SHARED RECONCILIATION (user poll / admin sweep / background timer) ---
// RuPayX defines no signed webhook: payment status is verified ONLY by
// polling the documented order-status endpoint with the secret server-side
// token. A gateway-confirmed payment can therefore outlive the payer's
// browser session — if the buyer never returns to the redirect URL, the order
// would stay PENDING forever. Reconciliation therefore also runs server-side
// (admin sweep + background timer) through the exact same code path.
//
// Safety invariants for every path:
//  - credit is derived from the LOCAL pending row (never client input, never
    //    the gateway's echoed amount deciding the value);
//  - settlement runs ONLY through the existing idempotent
    //    settleSuccessfulPayment service (processed_payments guard);
//  - a per-order in-process lock serialises concurrent runs, and row updates
    //    are status-guarded, so repeated/concurrent runs can never double-credit;
//  - a gateway-reported amount that does not match the amount the order was
    //    created for is NEVER credited — it is flagged for manual review.
const rupayxOrderLocks = new Map();
function withRupayxOrderLock(orderId, fn) {
  const prev = rupayxOrderLocks.get(orderId) || Promise.resolve();
  const run = prev.then(fn, fn); // run after the predecessor settles either way
  const guard = run.catch(() => {});
  rupayxOrderLocks.set(orderId, guard);
  guard.then(() => { if (rupayxOrderLocks.get(orderId) === guard) rupayxOrderLocks.delete(orderId); });
  return run;
}
function rupayxRowExtra(row) {
  try { return typeof row.extra_data === 'string' ? JSON.parse(row.extra_data) : (row.extra_data || {}); } catch (e) { return {}; }
}
// The INR figure this order was CREATED for (stored server-side at
// creation). Used only to VERIFY the gateway's echo — the credited amount
// always comes from the local row's package_amount via the existing service.
function rupayxExpectedAmountInr(row) {
  const extra = rupayxRowExtra(row);
  const gwAmount = Number(extra.gateway_amount_inr);
  if (Number.isFinite(gwAmount) && gwAmount > 0) return Math.round(gwAmount);
  const amt = Number(row.package_amount) || 0;
  return String(row.currency || 'INR').toUpperCase() === 'USDT' ? Math.round(amt * USDT_TO_INR) : Math.round(amt);
}
const RUPAYX_SUCCESS_STATES = ['SUCCESS', 'SUCCESSFUL', 'PAID', 'SETTLED', 'COMPLETED', 'CONFIRMED'];
// FAILURE is the literal the live RuPayX order-status API actually returns
// for unpaid/expired orders (verified against the real gateway 2026-10-29);
// without it those rows fell through to 'pending' and could never leave
// PENDING. The other literals are the documented/known aliases.
const RUPAYX_FAILED_STATES = ['FAILED', 'FAILURE', 'FAIL', 'EXPIRED', 'CANCELLED', 'CANCELED', 'DECLINED'];
// Applies ONE gateway answer to the local pending row. Ordinary gateway
// states never throw; only infrastructure/settlement errors do.
async function processRupayxGatewayStatus(row, d) {
  const orderId = String(row.payment_id);
  const st = String((d && (d.payment_status || d.status)) || '').toUpperCase();
  const rowStatus = String(row.status || '').toLowerCase();
  if (rowStatus === 'settled') {
    return { orderId, gatewayStatus: st || 'UNKNOWN', action: 'already_settled', settled: true, duplicate: true, rowStatus: 'settled' };
  }
  if (RUPAYX_SUCCESS_STATES.includes(st)) {
    const gwRaw = d && d.amount;
    const hasGwAmount = gwRaw !== undefined && gwRaw !== null && gwRaw !== '';
    const expected = rupayxExpectedAmountInr(row);
    if (hasGwAmount && Number.isFinite(Number(gwRaw)) && Math.round(Number(gwRaw)) !== expected) {
      await pool.query("UPDATE payments SET extra_data=? WHERE payment_id=? AND status<>'settled'",
        [JSON.stringify({ source: 'rupayx', gateway_status: st, amount_mismatch: true, gateway_amount: Number(gwRaw), expected_amount: expected, review_required: true }), orderId]);
      console.error('rupayx reconcile: amount mismatch on ' + orderId + ' (gateway=' + gwRaw + ' expected=' + expected + ') — NOT credited, flagged for review.');
      return { orderId, gatewayStatus: st, action: 'amount_mismatch', settled: false, duplicate: false, gatewayAmount: Number(gwRaw), expectedAmount: expected, rowStatus: String(row.status) };
    }
    const rowExtra = rupayxRowExtra(row);
    const settleCurrency = String(row.currency || 'INR').toUpperCase() === 'USDT' ? 'USDT' : 'INR';
    const settlement = await settleSuccessfulPayment({
      paymentId: orderId,
      transactionId: String(d.utr || orderId).slice(0, 200),
      paymentStatus: 'successful',
      currency: settleCurrency,
      packageAmount: Number(row.package_amount),
      packageName: String(rowExtra.package_name || 'RuPayX package').slice(0, 120)
    }, String(row.uid));
    const duplicate = !!(settlement && settlement.duplicate);
    if (!duplicate) {
      // The pending order row already exists, so settlement did not insert a
      // second payments row — mirror the settled values (incl. commission)
      // onto it so dashboards and ledger reconciliation stay exact. The
      // status guard makes the mirror write single-winner if two paths race.
      await pool.query("UPDATE payments SET status='settled', transaction_id=?, settled_at=?, commission=?, commission_rate=?, deposit_value_inr=? WHERE payment_id=? AND status<>'settled'",
        [String(d.utr || orderId).slice(0, 200), new Date(),
         Number((settlement && settlement.commission) || 0), Number((settlement && settlement.referrerRate) || 0),
         Number((settlement && settlement.depositValueInr) || Number(row.package_amount) || 0), orderId]);
    }
    return { orderId, gatewayStatus: st, action: duplicate ? 'already_credited' : 'settled', settled: true, duplicate, utr: d && d.utr ? String(d.utr) : null, rowStatus: 'settled', commission: Number((settlement && settlement.commission) || 0) };
  }
  if (RUPAYX_FAILED_STATES.includes(st)) {
    if (rowStatus !== 'failed') {
      await pool.query("UPDATE payments SET status='failed', extra_data=? WHERE payment_id=? AND status<>'settled'",
        [JSON.stringify({ source: 'rupayx', gateway_status: st }), orderId]);
    }
    return { orderId, gatewayStatus: st, action: 'marked_failed', settled: false, duplicate: false, rowStatus: 'failed' };
  }
  return { orderId, gatewayStatus: st || 'UNKNOWN', action: 'pending', settled: false, duplicate: false, rowStatus: String(row.status) };
}
// Polls the gateway for ONE order and applies the verified result under the
// per-order lock. Used by the user-facing poll, the admin sweep and the timer.
async function reconcileRupayxOrder(row, cfg) {
  const orderId = String(row.payment_id);
  return withRupayxOrderLock(orderId, async () => {
    // Docs request format: GET /api/order-status?user_token=xxx&order_id=xxx
    const gw = await rupayxCall(cfg, 'GET', '/order-status?user_token=' + encodeURIComponent(cfg.apiToken) + '&order_id=' + encodeURIComponent(orderId));
    const [rows] = await pool.query('SELECT * FROM payments WHERE payment_id=? LIMIT 1', [orderId]);
    const fresh = rows[0];
    if (!fresh) return { orderId, action: 'row_missing', settled: false, rowStatus: 'missing' };
    return processRupayxGatewayStatus(fresh, gw.data || {});
  });
}
// Reconciles pending (optionally also failed) RuPayX orders in one pass.
// Read-only against the gateway; all writes go through the shared processor.
let rupayxSweepRunning = false;
async function rupayxReconcileSweep({ limit = 25, includeFailed = false } = {}) {
  if (rupayxSweepRunning) return { skipped: 'already-running' };
  rupayxSweepRunning = true;
  try {
    const cfg = await rupayxConfig();
    if (!cfg.apiToken || !cfg.liveEnabled) return { skipped: 'gateway-not-configured' };
    if ((await paymentMode()) !== 'live') return { skipped: 'demo-mode' };
    const lim = Math.max(1, Math.min(100, Number(limit) || 25));
    const statuses = includeFailed ? ['pending', 'failed'] : ['pending'];
    const [rows] = await pool.query(
      'SELECT * FROM payments WHERE gateway_reference=? AND status IN (' + statuses.map(() => '?').join(',') + ') ORDER BY id ASC LIMIT ' + lim,
      ['rupayx', ...statuses]);
    if (!rows.length) return { scanned: 0, settled: 0, alreadyCredited: 0, markedFailed: 0, stillPending: 0, mismatches: 0, errors: 0, results: [] };
    const results = [];
    for (const row of rows) {
      try {
        results.push(await reconcileRupayxOrder(row, cfg));
      } catch (e) {
        // Never leak the token through an error message (it is a query param).
        const raw = String((e && e.message) || e);
        const msg = (cfg.apiToken ? raw.split(cfg.apiToken).join('[redacted]') : raw).slice(0, 200);
        results.push({ orderId: row.payment_id, action: 'error', settled: false, error: msg });
      }
    }
    const count = a => results.filter(x => x.action === a).length;
    return {
      scanned: rows.length,
      settled: count('settled'),
      alreadyCredited: count('already_credited') + count('already_settled'),
      markedFailed: count('marked_failed'),
      stillPending: count('pending'),
      mismatches: count('amount_mismatch'),
      errors: count('error') + count('row_missing'),
      results
    };
  } finally { rupayxSweepRunning = false; }
}
// Background reconciliation timer: the gateway sends NO webhook, so server-
// side polling is the only way a completed payment settles when the payer
// never returns. LIVE mode + configured token only; no gateway calls when no
// pending orders exist; every run is idempotent. Disabled in the isolated
// test environment (RUPAYX_SWEEP_DISABLED) so suites keep deterministic state.
let rupayxSweepTimer = null;
let rupayxLastSweepSkip = null;
function startRupayxReconciliation() {
  if (rupayxSweepTimer) return;
  console.log('[rupayx-reconcile] background timer armed (every 60s).');
  rupayxSweepTimer = setInterval(async () => {
    try {
      const out = await rupayxReconcileSweep({ limit: 25 });
      if (out && out.skipped) {
        // Safe operational signal: a skip reason (never credentials) so a
        // silently stalled reconciliation loop is visible in server logs.
        if (rupayxLastSweepSkip !== out.skipped) {
          rupayxLastSweepSkip = out.skipped;
          console.log('[rupayx-reconcile] sweep skipped: ' + out.skipped);
        }
      } else if (rupayxLastSweepSkip) {
        rupayxLastSweepSkip = null;
      }
      if (out && !out.skipped && (out.settled || out.mismatches || out.errors)) {
        console.log('[rupayx-reconcile] scanned=' + out.scanned + ' settled=' + out.settled + ' markedFailed=' + out.markedFailed + ' mismatch=' + out.mismatches + ' errors=' + out.errors);
      }
    } catch (e) { console.error('rupayx reconcile sweep:', (e && e.message) || e); }
  }, 60 * 1000);
  try { if (typeof rupayxSweepTimer.unref === 'function') rupayxSweepTimer.unref(); } catch (e) {}
}

// ---- TRUSTED PAYMENT VERIFICATION (also the return/redirect target) -------
// Status comes ONLY from polling the gateway with the secret token — the
// redirect query string is never trusted (the provider defines no webhook
// signature, and its own docs say to verify via the order-status API). The
// handler below shares one reconciliation code path with the admin sweep and
// the background timer, so every entry point settles identically and
// exactly once.
app.get("/api/rupayx/order-status", requireAuth, async (req, res) => {
  try {
    const orderId = String(req.query?.order_id || '').trim().slice(0, 80);
    if (!orderId) return res.status(400).json({ error: 'order_id is required.' });
    const [rows] = await pool.query('SELECT * FROM payments WHERE payment_id=? LIMIT 1', [orderId]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Order not found.' });
    const me = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    if (String(row.uid) !== me && !isAdminUser(req.auth.user)) return res.status(403).json({ error: 'This order belongs to another user.' });
    const cfg = await rupayxGuard();
    // Shared reconciliation path (see above): gateway-verified status only.
    const out = await reconcileRupayxOrder(row, cfg);
    res.json({ success: true, data: {
      orderId,
      gatewayStatus: out.gatewayStatus || 'UNKNOWN',
      settled: !!out.settled,
      duplicate: !!out.duplicate,
      utr: out.utr || null,
      orderStatus: out.rowStatus || String(row.status),
      action: out.action
    } });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx order-status', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Could not verify the payment with RuPayX right now. Please try again.' });
  }
});

// ---- MAIN-ADMIN RECONCILIATION SWEEP (fixes the PENDING-forever defect) ----
// RuPayX confirms payment on ITS dashboard while EarningPay keeps showing
// PENDING whenever the payer never returns to the redirect URL (there is no
// webhook). This endpoint re-verifies every pending order against the
// official order-status API and applies verified results through the existing
// settlement service — updating the payment row, wallet, total deposit,
// history and dashboard aggregates exactly once per payment, transactionally
// via the existing service. Main Admin only; audit-logged; never returns or
// logs credentials.
app.post("/api/admin/rupayx/reconcile", requireMainAdmin, async (req, res) => {
  try {
    const out = await rupayxReconcileSweep({
      limit: req.body?.limit,
      // Default: re-verify failed orders too (a payment can complete at the
      // gateway after a local FAILURE mark; the gateway is the source of
      // truth). Callers can restrict to pending-only with includeFailed:false.
      includeFailed: req.body?.includeFailed !== false
    });
    if (out.skipped) return res.json({ success: true, data: out });
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''),
      action: 'rupayx_reconcile_run',
      targetUid: 'rupayx_pending',
      referenceId: null,
      amount: 0,
      metadata: {
        scanned: out.scanned, settled: out.settled, alreadyCredited: out.alreadyCredited,
        markedFailed: out.markedFailed, stillPending: out.stillPending,
        mismatches: out.mismatches, errors: out.errors
        // Per-order results deliberately NOT copied into the audit row:
        // financial detail stays out of logs beyond counts and order ids.
      }
    });
    res.json({ success: true, data: out });
  } catch (e) {
    console.error('rupayx reconcile', e && e.message ? e.message : e);
    res.status(500).json({ error: e.message || 'Reconciliation failed.' });
  }
});

// ---- PAYOUT ADAPTER (Main Admin, adapter only — withdrawal approval logic
//      and limits stay exactly where they are today) ------------------------
// ---- PAYOUT — official docs: https://rupayex.net/documentation ----------
// POST /api/create-payout  (amount, method, beneficiary fields, optional
// payout_id) · GET /api/payout-status?payout_id=…
// Statuses documented: PENDING, APPROVED, PROCESSING, SUCCESS, REJECTED.
// Safety model (no real transfer without explicit admin confirmation):
//   · payout_id is DERIVED from the withdrawal id (EPWD_<id>) and is the
//     idempotency key: a retry can never create a second transfer.
//   · before any submit we refuse on (a) a stored payout_id, (b) an existing
//     audit record, and (c) a gateway that already knows the payout id (a
//     previous attempt may have landed despite a client timeout).
//   · amount and beneficiary fields come from the WITHDRAWAL RECORD, never
//     from client input beyond selecting the record.
//   · withdrawal status becomes 'completed' ONLY after the gateway itself
//     reports SUCCESS through GET /api/payout-status — never on submission.
// Additive, backward-compatible columns on `withdrawals`:
//   payout_id, payout_status, payout_updated_at (NULL on historic rows).
async function ensureWithdrawalPayoutColumns() {
  try {
    const cols = await columns('withdrawals');
    let changed = false;
    if (!cols.has('payout_id')) { await pool.query('ALTER TABLE withdrawals ADD COLUMN payout_id VARCHAR(80) NULL'); changed = true; }
    if (!cols.has('payout_status')) { await pool.query('ALTER TABLE withdrawals ADD COLUMN payout_status VARCHAR(32) NULL'); changed = true; }
    if (!cols.has('payout_updated_at')) { await pool.query('ALTER TABLE withdrawals ADD COLUMN payout_updated_at BIGINT NULL'); changed = true; }
    if (changed) { schemaCache.delete('withdrawals'); console.log('Added withdrawals.payout_id/payout_status/payout_updated_at columns for payout idempotency + verification.'); }
  } catch (e) { console.error('withdrawal payout columns:', e.message || e); }
}
const RUPAYX_PAYOUT_SUCCESS = ['SUCCESS', 'SUCCESSFUL', 'COMPLETED', 'PAID'];
const RUPAYX_PAYOUT_INFLIGHT = ['PENDING', 'APPROVED', 'PROCESSING'];
// Gateway answers for “this payout id does not exist yet”.
function rupayxPayoutNotFound(gw) {
  if (!gw) return false;
  if (gw.httpStatus === 404) return true;
  const msg = String((gw.data && (gw.data.message || gw.data.error)) || '');
  return /not found/i.test(msg);
}
app.post("/api/admin/rupayx/payout", requireMainAdmin, async (req, res) => {
  try {
    // Live-mode gate FIRST: no gateway-bound work while disabled/demo.
    const cfg = await rupayxGuard();
    await ensureWithdrawalPayoutColumns();
    const withdrawalId = String(req.body?.withdrawalId || '').trim().slice(0, 80);
    if (!withdrawalId) return res.status(400).json({ error: 'withdrawalId is required — payouts may only be submitted against an existing withdrawal record.' });
    const [wrows] = await pool.query('SELECT * FROM withdrawals WHERE id=? LIMIT 1', [withdrawalId]);
    if (!wrows.length) return res.status(404).json({ error: 'Withdrawal request not found.' });
    const w = wrows[0];
    const wStatus = String(w.status || 'pending').toLowerCase();
    if (wStatus !== 'approved') return res.status(409).json({ error: 'Only APPROVED withdrawals can be paid out (current status: ' + wStatus + '). Approve or reject the request first.' });
    // Amount/fee/currency come from the record: the client can never change
    // what gets transferred. Fee is withheld from the payout (existing rule:
    // full amount leaves the user's balance; admin pays net = amount - fee).
    const fee = Number(w.fee_amount) || 0;
    const base = Number(w.net_amount) || (Number(w.amount) - fee);
    const isUsdt = String(w.currency || 'INR').toUpperCase() === 'USDT';
    const amount = isUsdt ? Math.round(base * USDT_TO_INR) : base; // docs: crypto amount is INR
    if (!(amount > 0)) return res.status(400).json({ error: 'Payout amount must be positive.' });
    if (req.body?.amount !== undefined && Number(req.body.amount) !== amount) {
      return res.status(400).json({ error: 'Amount mismatch: the payable amount is determined server-side from the withdrawal record (₹' + amount + ').' });
    }
    const details = (() => { try { return w.details_json ? JSON.parse(w.details_json) : {}; } catch (e) { return {}; } })();
    // Account holder is not stored on the withdrawal row — the registered
    // user's name is the authoritative holder (never client input).
    let holderName = '';
    try { const [[uRow]] = await pool.query('SELECT `name`, `full_name`, `display_name` FROM users WHERE uid=? LIMIT 1', [w.uid]); holderName = String((uRow && (uRow.name || uRow.full_name || uRow.display_name)) || ''); } catch (e) { holderName = ''; }
    const m = String(w.method || details.method || '').toLowerCase();
    let method;
    if (m.includes('upi')) method = 'upi';
    else if (m.includes('usdt') || m.includes('crypto') || m.includes('trc')) method = 'crypto';
    else method = 'bank';
    const payload = { amount, method };
    if (method === 'bank') {
      const acc = String(w.account_number || details.account_number || '').trim().slice(0, 34);
      const ifsc = String(w.ifsc || details.ifsc || '').trim().slice(0, 20);
      const bank = String(w.bank_name || details.bank_name || '').trim().slice(0, 80);
      const holder = String(details.account_holder || details.holder || details.name || holderName || '').trim().slice(0, 120);
      if (!acc || !ifsc || !holder || !bank) return res.status(400).json({ error: 'Bank payout needs account number, IFSC, bank name and account holder on the withdrawal record.' });
      payload.account_number = acc; payload.ifsc_code = ifsc; payload.bank_name = bank; payload.account_holder = holder;
    } else if (method === 'upi') {
      const upi = String(w.upi_id || details.upi_id || '').trim().slice(0, 120);
      const holder = String(details.account_holder || details.holder || details.name || holderName || '').trim().slice(0, 120);
      if (!upi || !holder) return res.status(400).json({ error: 'UPI payout needs a UPI id and account holder on the withdrawal record.' });
      payload.upi_id = upi; payload.account_holder = holder;
    } else {
      const addr = String(w.usdt_address || details.address || details.crypto_address || '').trim().slice(0, 200);
      const net = String(details.network || details.crypto_network || 'TRC20').trim().slice(0, 20);
      if (!addr) return res.status(400).json({ error: 'Crypto payout needs a payout address on the withdrawal record.' });
      payload.crypto_address = addr; payload.crypto_network = net;
    }
    // Deterministic idempotency key.
    const payoutId = ('EPWD_' + withdrawalId).slice(0, 80);
    payload.payout_id = payoutId;
    // Guard 1 — already submitted & stored on the row.
    if (w.payout_id) {
      return res.status(409).json({ error: 'A payout was already submitted for this withdrawal. Use Verify Payout Status instead — never submit twice.', data: { payoutId: String(w.payout_id), gatewayStatus: String(w.payout_status || '') } });
    }
    // Guard 2 — audit ledger from an earlier attempt (crash between submit & store).
    const [lg] = await pool.query("SELECT reference_id FROM admin_action_ledger_v2 WHERE action='rupayx_payout_created' AND target_uid=? ORDER BY id DESC LIMIT 1", [withdrawalId]);
    if (lg.length) {
      return res.status(409).json({ error: 'A payout was already submitted for this withdrawal. Use Verify Payout Status instead — never submit twice.', data: { payoutId: String(lg[0].reference_id || payoutId), gatewayStatus: '' } });
    }
    // Guard 3 — ask the gateway whether it already knows this payout id
    // (covers “submit succeeded but our write timed out”). Any answer other
    // than an explicit NOT FOUND aborts: we never submit blind.
    let pre = null;
    try {
      pre = await rupayxCall(cfg, 'GET', '/payout-status?user_token=' + encodeURIComponent(cfg.apiToken) + '&payout_id=' + encodeURIComponent(payoutId));
    } catch (e) {
      await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_precheck_failed', targetUid: withdrawalId, referenceId: payoutId, amount, currency: 'INR', metadata: { phase: 'pre-check' } });
      return res.status(502).json({ error: 'Could not verify with RuPayX whether this payout already exists — NOT submitting (duplicate risk). Retry when the gateway is reachable.' });
    }
    const preData = pre.httpStatus === 200 ? (pre.data || {}) : (pre.data || {});
    const preStatus = String(preData.status || '').toUpperCase();
    if (!rupayxPayoutNotFound(pre)) {
      // Gateway knows this payout already — store it and refuse to resubmit.
      if (preStatus || preData.payout_id) {
        await pool.query('UPDATE withdrawals SET payout_id=?, payout_status=?, payout_updated_at=? WHERE id=? AND payout_id IS NULL', [payoutId, preStatus || 'UNKNOWN', Date.now(), withdrawalId]);
        await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_duplicate_blocked', targetUid: withdrawalId, referenceId: payoutId, amount, currency: 'INR', metadata: { gatewayStatus: preStatus } });
        return res.status(409).json({ error: 'RuPayX already has this payout (status ' + (preStatus || 'unknown') + ') — duplicate submission blocked. Use Verify Payout Status.', data: { payoutId, gatewayStatus: preStatus || 'UNKNOWN' } });
      }
      // Unexpected answer shape — still refuse to guess.
      await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_precheck_failed', targetUid: withdrawalId, referenceId: payoutId, amount, currency: 'INR', metadata: { phase: 'pre-check-unparsed' } });
      return res.status(502).json({ error: 'RuPayX returned an unexpected answer while checking for duplicates — NOT submitting. Retry later.' });
    }
    // Submit — the ONLY create-payout call in the codebase.
    let gw;
    try {
      gw = await rupayxCall(cfg, 'POST', '/create-payout', payload);
    } catch (e) {
      // Outcome unknown (timeout/network after possible acceptance). Never
      // mark paid, never retry blindly — the deterministic id lets Verify
      // resolve what actually happened.
      const safe = String((e && e.message) || 'gateway error').slice(0, 200);
      await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_submit_unverified', targetUid: withdrawalId, referenceId: payoutId, amount, currency: 'INR', metadata: { phase: 'create-payout', error: safe } });
      return res.status(502).json({ error: 'Payout submission outcome is UNKNOWN (gateway/network). Do NOT resubmit manually — run Verify Payout Status with id ' + payoutId + ' to resolve it.' });
    }
    const d = gw.data || {};
    const createdStatus = String(d.status || 'PENDING').toUpperCase();
    const ok = !!d.payout_id || (createdStatus && createdStatus !== 'FALSE' && createdStatus !== 'ERROR');
    if (!ok) {
      const msg = String(d.message || d.error || 'Gateway rejected the payout request.').slice(0, 200);
      await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_rejected', targetUid: withdrawalId, referenceId: payoutId, amount, currency: 'INR', metadata: { phase: 'create-payout' } });
      return res.status(502).json({ error: 'RuPayX rejected the payout: ' + msg });
    }
    const gwPayoutId = String(d.payout_id || payoutId).slice(0, 80);
    await pool.query('UPDATE withdrawals SET payout_id=?, payout_status=?, payout_updated_at=? WHERE id=? AND payout_id IS NULL', [gwPayoutId, createdStatus, Date.now(), withdrawalId]);
    // Audit WITHOUT beneficiary credentials (no account/UPI/address data).
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''),
      action: 'rupayx_payout_created',
      targetUid: withdrawalId,
      referenceId: gwPayoutId,
      amount, currency: 'INR',
      metadata: { method, withdrawalId, gatewayPayoutId: gwPayoutId, gatewayStatus: createdStatus, fee: d.fee !== undefined ? Number(d.fee) : null }
    });
    res.json({ success: true, data: { payoutId: gwPayoutId, status: createdStatus, amount, method, note: 'Submitted — status is NOT final until the gateway confirms SUCCESS via verification.' } });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx payout', e && e.message ? e.message : e);
    res.status(502).json({ error: 'RuPayX payout request failed.' });
  }
});
app.get("/api/admin/rupayx/payout-status", requireMainAdmin, async (req, res) => {
  try {
    const payoutId = String(req.query?.payout_id || '').trim().slice(0, 80);
    if (!payoutId) return res.status(400).json({ error: 'payout_id is required.' });
    const cfg = await rupayxGuard();
    const gw = await rupayxCall(cfg, 'GET', '/payout-status?user_token=' + encodeURIComponent(cfg.apiToken) + '&payout_id=' + encodeURIComponent(payoutId));
    res.json({ success: true, data: gw.data || {} });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx payout-status', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Could not reach RuPayX payout status right now.' });
  }
});
// ---- PAYOUT VERIFICATION — the ONLY place a withdrawal becomes 'completed'
// for a gateway payout. Reads the official payout-status API and persists the
// authoritative answer; transitions status to 'completed' ONLY on gateway
// SUCCESS (single-winner WHERE guard), keeps 'approved' while in-flight, and
// never changes anything on REJECTED/unknown (the admin decides next through
// the existing approve/reject flow, whose reject path refunds once).
app.post("/api/admin/rupayx/payout-verify", requireMainAdmin, async (req, res) => {
  try {
    await ensureWithdrawalPayoutColumns();
    const withdrawalId = String(req.body?.withdrawalId || '').trim().slice(0, 80);
    if (!withdrawalId) return res.status(400).json({ error: 'withdrawalId is required.' });
    const [wrows] = await pool.query('SELECT * FROM withdrawals WHERE id=? LIMIT 1', [withdrawalId]);
    if (!wrows.length) return res.status(404).json({ error: 'Withdrawal request not found.' });
    const w = wrows[0];
    const payoutId = String(req.body?.payout_id || w.payout_id || '').trim().slice(0, 80);
    if (!payoutId) return res.status(400).json({ error: 'No payout was submitted for this withdrawal yet — nothing to verify.' });
    const cfg = await rupayxGuard();
    const gw = await rupayxCall(cfg, 'GET', '/payout-status?user_token=' + encodeURIComponent(cfg.apiToken) + '&payout_id=' + encodeURIComponent(payoutId));
    const d = gw.data || {};
    const gStatus = String(d.status || '').toUpperCase();
    if (!gStatus) {
      // Explicit NOT FOUND vs malformed answer — either way: no state change.
      const nf = rupayxPayoutNotFound(gw);
      await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_verified', targetUid: withdrawalId, referenceId: payoutId, amount: Number(w.amount) || 0, currency: 'INR', metadata: { gatewayStatus: nf ? 'NOT_FOUND' : 'UNKNOWN' } });
      return res.status(404).json({ error: nf ? 'The gateway does not know this payout id yet (submission may not have landed). Do not resubmit blindly — retry verification or contact RuPayX.' : 'RuPayX returned an unrecognized payout-status response — no changes made.' , data: { gatewayStatus: nf ? 'NOT_FOUND' : 'UNKNOWN' } });
    }
    const now = Date.now();
    let transitioned = false;
    if (RUPAYX_PAYOUT_SUCCESS.includes(gStatus) && String(w.status).toLowerCase() !== 'completed') {
      // Single-winner: only the row still in an pre-completed state moves.
      const [upd] = await pool.query("UPDATE withdrawals SET status='completed', payout_id=?, payout_status=?, payout_updated_at=? WHERE id=? AND status NOT IN ('completed','paid','rejected')", [payoutId, gStatus, now, withdrawalId]);
      transitioned = !!(upd && upd.affectedRows);
    } else {
      await pool.query('UPDATE withdrawals SET payout_id=?, payout_status=?, payout_updated_at=? WHERE id=?', [payoutId, gStatus, now, withdrawalId]);
    }
    const note = RUPAYX_PAYOUT_SUCCESS.includes(gStatus)
      ? (transitioned ? 'Gateway confirmed SUCCESS — withdrawal marked completed.' : 'Gateway confirmed SUCCESS; withdrawal already completed.')
      : RUPAYX_PAYOUT_INFLIGHT.includes(gStatus)
        ? 'Gateway reports the payout is still ' + gStatus + ' — withdrawal stays approved; verify again later.'
        : gStatus === 'REJECTED'
          ? 'Gateway REJECTED the payout — no money moved; the withdrawal stays approved. Decide via Approve/Reject (rejection refunds per existing rules).'
          : 'Gateway status ' + gStatus + ' recorded — no status change (unrecognized state).';
    await logAdminAction({ adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ''), action: 'rupayx_payout_verified', targetUid: withdrawalId, referenceId: payoutId, amount: Number(w.amount) || 0, currency: 'INR', metadata: { gatewayStatus: gStatus, withdrawalStatus: String(w.status), transitioned, fee: d.fee !== undefined ? Number(d.fee) : null } });
    res.json({ success: true, data: { payoutId, gatewayStatus: gStatus, withdrawalStatus: transitioned ? 'completed' : String(w.status), transitioned, fee: d.fee !== undefined ? Number(d.fee) : null, netAmount: d.net_amount !== undefined ? Number(d.net_amount) : null, note } });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx payout-verify', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Payout verification failed — no changes were made.' });
  }
});

// ---- CONNECTIVITY PROBE (documented, read-only) --------------------------
// Test Connection uses the OFFICIAL documented GET /api/order-status with a
// synthetic probe order_id. It authenticates with the merchant token, moves
// no money, and creates nothing. Live probes (2026-10-21) proved the exact
// interpretation against the real gateway:
//   valid token + nonexistent order -> HTTP 404 {"message":"Order not found."}
//   wrong token                     -> HTTP 401 {"message":"Invalid API token"}
// The earlier "HTTP 404" Test-Connection alarm came from /api/wallet-balance,
// which is NOT in the official documentation and serves an HTML 404 page on
// the live gateway — a false negative, not a token problem.
app.get("/api/admin/rupayx/connectivity", requireMainAdmin, async (req, res) => {
  try {
    const cfg = await rupayxGuard();
    const probeId = 'RUPAYX_PROBE_' + Date.now();
    const gw = await rupayxCall(cfg, 'GET', '/order-status?user_token=' + encodeURIComponent(cfg.apiToken) + '&order_id=' + encodeURIComponent(probeId));
    const msg = String((gw.data && (gw.data.message || gw.data.status)) || '');
    if (gw.httpStatus === 401) return res.status(502).json({ error: 'RuPayX rejected the API token (HTTP 401). Re-check the merchant token in System Controls.' });
    if (gw.httpStatus === 404 && /not found/i.test(msg)) {
      return res.json({ success: true, data: { connected: true, tokenValid: true, method: 'order-status probe (documented, read-only)', gatewayHttp: 404, note: 'Probe order intentionally does not exist; "Order not found" with an accepted token proves connectivity and authentication.' } });
    }
    if (gw.httpStatus === 200) return res.json({ success: true, data: { connected: true, tokenValid: true, method: 'order-status probe (documented, read-only)', gatewayHttp: 200, note: 'Gateway answered the probe synchronously.' } });
    return res.status(502).json({ error: 'Unexpected RuPayX response (HTTP ' + gw.httpStatus + ')' + (msg ? ': ' + msg.slice(0, 120) : '.') });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx connectivity', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Could not reach RuPayX right now. Please try again.' });
  }
});

// ---- WALLET BALANCE (owner-supplied: GET /api/wallet-balance?user_token=) -
// The project owner explicitly supplied this endpoint (alongside the four
// documented ones). It is READ-ONLY. NOTE: it is NOT in the official docs
// and the live gateway currently serves it an HTML 404 (verified 2026-10-21);
// Test Connection therefore uses the documented connectivity probe above.
// Main Admin only — merchant funds information, never exposed to normal
// users, and the token itself is never returned or logged.
app.get("/api/admin/rupayx/wallet-balance", requireMainAdmin, async (req, res) => {
  try {
    const cfg = await rupayxGuard();
    const gw = await rupayxCall(cfg, 'GET', '/wallet-balance?user_token=' + encodeURIComponent(cfg.apiToken));
    const d = gw.data || {};
    // Validate the shape instead of trusting HTTP 200 alone.
    const balance = d.balance ?? d.wallet_balance ?? d.total_balance;
    if (balance === undefined || balance === null || !Number.isFinite(Number(balance))) {
      return res.status(502).json({ error: 'RuPayX wallet-balance responded without a numeric balance field. Raw status: ' + String(d.status || d.message || 'unknown').slice(0, 120) });
    }
    res.json({ success: true, data: { balance: Number(balance), currency: String(d.currency || 'INR').toUpperCase(), gatewayStatus: String(d.status || 'OK') } });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('rupayx wallet-balance', e && e.message ? e.message : e);
    res.status(502).json({ error: 'Could not reach RuPayX wallet balance right now.' });
  }
});

async function ensureManualDepositsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS manual_deposits (
    id VARCHAR(64) NOT NULL,
    uid VARCHAR(128) NOT NULL,
    field VARCHAR(16) NOT NULL DEFAULT 'balance',
    action VARCHAR(8) NOT NULL DEFAULT 'add',
    amount DECIMAL(20,4) NOT NULL,
    currency VARCHAR(16) NOT NULL DEFAULT 'INR',
    amount_inr DECIMAL(20,4) NOT NULL,
    reference VARCHAR(120) NOT NULL,
    note VARCHAR(500) DEFAULT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'completed',
    ledger_id BIGINT DEFAULT NULL,
    created_by VARCHAR(128) DEFAULT NULL,
    approved_by VARCHAR(128) DEFAULT NULL,
    created_at BIGINT DEFAULT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_manual_deposits_ref (reference),
    KEY idx_manual_deposits_uid (uid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

function epStartOfTodayMs() { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
function epStartOfMonthMs() { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime(); }
function epReportStart(range) {
  const r = String(range || 'today').toLowerCase();
  if (r === 'month') return epStartOfMonthMs();
  if (r === 'all') return 0;
  return epStartOfTodayMs();
}
// Normalizes every created_at shape in this codebase: epoch ms, epoch seconds,
// SQL DATETIME strings and JS Date objects.
function epToMs(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return n < 1e12 ? n * 1000 : n;
  }
  const t = Date.parse(String(v));
  return isNaN(t) ? null : t;
}
// Successful deposit statuses — mirrors the Admin Panel's DONE set exactly;
// pending/failed/reversed rows are never counted as successful deposits.
const EP_DEPOSIT_DONE = new Set(['settled', 'success', 'successful', 'completed', 'complete', 'confirmed', 'approved', 'paid', 'done', 'processed']);

// ---------- UPDATE 62: manual deposit entry (authorized, ledgered, dup-safe) ----------
app.post("/api/admin/manual-deposits", requireMainAdmin, async (req, res) => {
  try {
    const uid = String(req.body?.uid || '').trim();
    const currency = String(req.body?.currency || 'INR').toUpperCase();
    const amount = Number(req.body?.amount);
    const field = String(req.body?.field || 'balance');
    const reference = String(req.body?.reference || '').trim().slice(0, 120);
    const note = String(req.body?.note || '').slice(0, 500);
    if (!uid) return res.status(400).json({ error: 'User UID is required.' });
    if (!['INR', 'USDT'].includes(currency)) return res.status(400).json({ error: 'Currency must be INR or USDT.' });
    if (!['balance', 'deposit'].includes(field)) return res.status(400).json({ error: 'Field must be balance or deposit.' });
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Please enter a valid amount.' });
    // ONE SHARED MANUAL-DEPOSIT SERVICE — identical implementation, records,
    // ledger flow, audit trail, duplicate protection and referral-commission
    // rules as the Dashboard shortcut (adjust-funds).
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const out = await applyAdminFundChange({
      uid, field, currency, action: 'add', amount,
      reference, note,
      auditAction: `manual_deposit_${field}`,
      adminUid, source: 'section'
    });
    if (out.duplicate) return res.json({ success: true, duplicate: true, data: out.data });
    broadcastRealtime({ type: 'admin.manual_deposit', uid: out.uid, amount, currency, field });
    res.json({ success: true, data: out.data || null });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('manual deposit create', e);
    res.status(500).json({ error: e.message || 'Manual deposit failed.' });
  }
});

// ---------- SEARCHABLE REGISTERED-USER SELECTOR (Main Admin only) ----------
// Server-side search + pagination for the Manual Deposits user picker, so the
// admin selects a real registered user instead of typing a UID by hand.
// Returns identity, join/referral data, registration date and a genuine
// deposit-history summary computed from payments + manual_deposits.
app.get("/api/admin/user-search", requireMainAdmin, async (req, res) => {
  try {
    const q = String(req.query?.q || '').trim().slice(0, 80);
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query?.limit, 10) || 10));
    await ensureManualDepositsTable(); // live DBs that never recorded a manual deposit still have no table yet
    const escLike = s => String(s).replace(/[\\%_]/g, m => '\\' + m);
    const like = '%' + escLike(q) + '%';
    const where = q
      ? 'WHERE (u.uid LIKE ? OR u.name LIKE ? OR u.phone LIKE ? OR u.referral_code LIKE ? OR u.referred_by LIKE ?)'
      : '';
    const whereParams = q ? [like, like, like, like, like] : [];
    const [[cnt]] = await pool.query(`SELECT COUNT(*) c FROM users u ${where}`, whereParams);
    const [rows] = await pool.query(`
      SELECT u.uid, u.name, u.phone, u.referral_code, u.referred_by, u.created_at,
             u.totaldeposit, u.activation_status,
             ru.name AS referrer_name,
             (SELECT COUNT(*) FROM manual_deposits md
               WHERE md.uid = u.uid AND md.field='deposit' AND LOWER(COALESCE(md.action,'add'))='add' AND LOWER(COALESCE(md.status,''))='completed') AS manual_count,
             (SELECT COALESCE(SUM(md.amount_inr),0) FROM manual_deposits md
               WHERE md.uid = u.uid AND md.field='deposit' AND LOWER(COALESCE(md.action,'add'))='add' AND LOWER(COALESCE(md.status,''))='completed') AS manual_inr,
             (SELECT COUNT(*) FROM payments p
               WHERE p.uid = u.uid AND LOWER(COALESCE(p.status,''))='settled') AS settled_count,
             (SELECT COALESCE(SUM(CASE WHEN LOWER(COALESCE(p.currency,'INR'))='usdt' THEN p.package_amount ELSE 0 END),0) FROM payments p
               WHERE p.uid = u.uid AND LOWER(COALESCE(p.status,''))='settled') AS settled_usdt,
             (SELECT COALESCE(SUM(CASE WHEN LOWER(COALESCE(p.currency,'INR'))<>'usdt' THEN p.package_amount ELSE 0 END),0) FROM payments p
               WHERE p.uid = u.uid AND LOWER(COALESCE(p.status,''))='settled') AS settled_inr,
             (SELECT MAX(p.settled_at) FROM payments p
               WHERE p.uid = u.uid AND LOWER(COALESCE(p.status,''))='settled') AS last_settled_at
      FROM users u
      LEFT JOIN users ru ON ru.uid = u.referred_by
      ${where}
      ORDER BY u.created_at DESC
      LIMIT ? OFFSET ?`, [...whereParams, limit, (page - 1) * limit]);
    const total = Number(cnt?.c || 0);
    const users = rows.map(u => ({
      uid: String(u.uid || ''),
      name: String(u.name || ''),
      phone: String(u.phone || ''),
      referralCode: String(u.referral_code || ''),
      referredBy: String(u.referred_by || ''),
      referrerName: String(u.referrer_name || ''),
      joinedAt: epToMs(u.created_at),
      totaldeposit: Number(numeric(u.totaldeposit).toFixed(2)),
      activationStatus: String(u.activation_status || ''),
      deposits: {
        settledCount: Number(u.settled_count) || 0,
        settledInr: Number(Number(u.settled_inr || 0).toFixed(2)),
        settledUsdt: Number(Number(u.settled_usdt || 0).toFixed(4)),
        manualCount: Number(u.manual_count) || 0,
        manualInr: Number(Number(u.manual_inr || 0).toFixed(2)),
        lastAt: u.last_settled_at ? epToMs(u.last_settled_at) : null
      }
    }));
    res.json({ success: true, data: { users, total, page, limit, hasMore: page * limit < total } });
  } catch (e) {
    console.error('user search', e);
    res.status(500).json({ error: e.message || 'User search failed.' });
  }
});
// ---------------------------------------------------------------------------
// MANAGE USERS → ONE-CLICK "RESET USER DATA" (Main Admin only)
//
// Resets ONE user's accumulated financial & activity data through a single DB
// transaction with a preview-first flow, typed confirmation, duplicate-submit
// protection, a verified backup taken BEFORE execution, a gzip archive of every
// affected row (the explicit retention policy — nothing is silently destroyed),
// and an audit-ledger row with before/after totals.
//
// PRESERVED BY DESIGN (never touched):
//   · referral hierarchy/attribution (referred_by / referrer_uid / codes)
//   · team counters (direct/indirect/total team, active depositors) — so no
//     other user's team size or active-user counts can change
//   · activation status + permanent commission rate (referrers' active-direct
//     counts depend on them)
//   · REAL-money history rows (verified gateway settlements, real deposits,
//     withdrawals, commission ledger rows) — only rows carrying explicit
//     test/demo markers are deleted, and even those are archived first
//   · pending withdrawals and pending deposit requests — NEVER deleted
//   · the main admin account (UM0001 / BIP identity) and the acting admin
// The only cross-user effect is deducting commission a referrer previously
// earned from THIS user's deleted test payments, so ledgers stay consistent.
// ---------------------------------------------------------------------------
const UR_TEST_RE = /^(PAYPAL_DEMO_|DEMO|TEST|FAKE)/i;
const userResetPreviews = new Map(); // token -> { uid, adminUid, expiresAt }
const USER_RESET_PREVIEW_TTL_MS = 10 * 60 * 1000;
const USER_RESET_DUPLICATE_WINDOW_MS = 60 * 1000;

function urJson(v) { try { return typeof v === 'string' ? JSON.parse(v) : (v || {}); } catch (e) { return {}; } }
function urIsTestPayment(p) {
  return UR_TEST_RE.test(String(p.payment_id || '')) ||
    UR_TEST_RE.test(String(p.transaction_id || '')) ||
    String(urJson(p.extra_data).source || '').toLowerCase() === 'demo';
}
function urMarker(...vals) { return vals.some(v => UR_TEST_RE.test(String(v || ''))); }
function urPruneResetPreviews() {
  const now = Date.now();
  for (const [t, v] of userResetPreviews) if (v.expiresAt <= now) userResetPreviews.delete(t);
}

// Read-only state collection shared by preview and execute (execute runs it
// again inside the transaction so the preview can never authorize stale data).
async function collectUserResetState(db, uid) {
  const [uRows] = await db.query('SELECT * FROM users WHERE uid=? LIMIT 1', [uid]);
  const user = uRows[0];
  if (!user) return null;
  const [payments] = await db.query('SELECT * FROM payments WHERE uid=?', [uid]);
  const payTest = payments.filter(urIsTestPayment);
  const payRetain = payments.filter(p => !urIsTestPayment(p));
  const testPayIds = payTest.map(p => String(p.payment_id));
  const inSql = ids => ids.map(() => '?').join(',');

  let ppDelete = [], guardDelete = [], rcDeleteIds = [];
  if (testPayIds.length) {
    const [pp] = await db.query(`SELECT * FROM processed_payments WHERE buyer_uid=? AND payment_id IN (${inSql(testPayIds)})`, [uid, ...testPayIds]);
    ppDelete = pp;
    const [gd] = await db.query(`SELECT * FROM payment_settlement_guard WHERE buyer_uid=? AND payment_id IN (${inSql(testPayIds)})`, [uid, ...testPayIds]);
    guardDelete = gd;
  }
  const [rcAsBuyer] = await db.query('SELECT * FROM referral_commissions WHERE buyer_uid=?', [uid]);
  const rcDelete = rcAsBuyer.filter(r => testPayIds.includes(String(r.payment_id ?? r.paymentId ?? '')));
  const rcRetain = rcAsBuyer.filter(r => !testPayIds.includes(String(r.payment_id ?? r.paymentId ?? '')));
  const [rcAsReferrer] = await db.query('SELECT * FROM referral_commissions WHERE referrer_uid=?', [uid]);

  const [deposits] = await db.query('SELECT * FROM deposits WHERE uid=?', [uid]);
  const depTest = deposits.filter(d => urMarker(d.transaction_id, d.gateway_reference));
  const depRetain = deposits.filter(d => !urMarker(d.transaction_id, d.gateway_reference));

  const [drAll] = await db.query('SELECT * FROM deposit_requests WHERE uid=?', [uid]);
  // Pending deposit requests are NEVER deleted (marker or not) — same sacred
  // rule as pending withdrawals; only completed test-marked rows go.
  const drPending = drAll.filter(r => String(r.status || '').toLowerCase() === 'pending');
  const drTest = drAll.filter(r => String(r.status || '').toLowerCase() !== 'pending' && urMarker(r.tx_hash, r.note, r.reference));
  const drRetain = drAll.filter(r => String(r.status || '').toLowerCase() !== 'pending' && !urMarker(r.tx_hash, r.note, r.reference));

  const [mdAll] = await db.query('SELECT * FROM manual_deposits WHERE uid=?', [uid]);
  const mdTest = mdAll.filter(r => urMarker(r.reference, r.note, r.transaction_id));
  const mdRetain = mdAll.filter(r => !urMarker(r.reference, r.note, r.transaction_id));

  const wdSacred = s => ['pending', 'requested', 'processing', 'under_review'].includes(String(s || '').toLowerCase());
  const [wdAll] = await db.query('SELECT * FROM withdrawals WHERE uid=?', [uid]);
  const wdPending = wdAll.filter(r => wdSacred(r.status));
  const wdTest = wdAll.filter(r => !wdSacred(r.status) && urMarker(r.method, r.upi_id, r.bank_name, r.account_number));
  const wdRetain = wdAll.filter(r => !wdSacred(r.status) && !urMarker(r.method, r.upi_id, r.bank_name, r.account_number));

  const [wd2All] = await db.query('SELECT * FROM withdrawal_requests_v2 WHERE uid=?', [uid]);
  const wd2Pending = wd2All.filter(r => wdSacred(r.status));
  const wd2Test = wd2All.filter(r => !wdSacred(r.status) && urMarker(r.method, r.address, r.reason));
  const wd2Retain = wd2All.filter(r => !wdSacred(r.status) && !urMarker(r.method, r.address, r.reason));

  const [agentStats] = await db.query('SELECT * FROM agent_daily_stats WHERE uid=?', [uid]);

  // Referrer compensation: only for commission credited from DELETED test rows.
  const compMap = new Map();
  for (const r of rcDelete) {
    const ref = String(r.referrer_uid ?? r.referrerUid ?? '');
    if (!ref) continue;
    compMap.set(ref, Number(((compMap.get(ref) || 0) + numeric(r.commission)).toFixed(2)));
  }
  const referrerCompensation = [];
  for (const [refUid, commission] of compMap) {
    const [rr] = await db.query('SELECT uid, name, balance FROM users WHERE uid=? LIMIT 1', [refUid]);
    referrerCompensation.push({
      referrerUid: refUid,
      referrerName: rr[0] ? String(rr[0].name || '') : '(unknown)',
      commission,
      currentBalance: rr[0] ? numeric(rr[0].balance) : 0
    });
  }

  const before = {
    balance: numeric(user.balance), totalbalance: numeric(user.totalbalance),
    totaldeposit: numeric(user.totaldeposit),
    total_earning: numeric(user.total_earning ?? user.totalEarning),
    today_earning: numeric(user.today_earning ?? user.todayEarning),
    yesterday_earning: numeric(user.yesterday_earning ?? user.yesterdayEarning),
    monthly_earning: numeric(user.monthly_earning ?? user.monthlyEarning),
    total_withdrawals: numeric(user.total_withdrawals ?? user.totalWithdrawals),
    principal_unlock_amount: numeric(user.principal_unlock_amount ?? user.principalUnlockAmount),
    activation_status: String(user.activation_status || user.activationStatus || '')
  };
  const tables = {
    payments: { delete: payTest.length, retain: payRetain.length },
    processed_payments: { delete: ppDelete.length },
    payment_settlement_guard: { delete: guardDelete.length },
    deposits: { delete: depTest.length, retain: depRetain.length },
    deposit_requests: { delete: drTest.length, retain: drRetain.length, pendingNeverDeleted: drPending.length },
    manual_deposits: { delete: mdTest.length, retain: mdRetain.length },
    withdrawals: { delete: wdTest.length, retain: wdRetain.length, pendingNeverDeleted: wdPending.length },
    withdrawal_requests_v2: { delete: wd2Test.length, retain: wd2Retain.length, pendingNeverDeleted: wd2Pending.length },
    referral_commissions_as_buyer: { delete: rcDelete.length, retain: rcRetain.length },
    referral_commissions_as_referrer: { retain: rcAsReferrer.length },
    agent_daily_stats: { delete: agentStats.length }
  };
  const nothingToReset = !before.balance && !before.totalbalance && !before.totaldeposit &&
    !before.total_earning && !before.today_earning && !before.monthly_earning &&
    !before.total_withdrawals && !before.principal_unlock_amount &&
    Object.values(tables).every(t => (t.delete || 0) === 0);
  return { user, before, tables, referrerCompensation, testPayIds, rows: {
    payTest, ppDelete, guardDelete, rcDelete, depTest, drTest, mdTest, wdTest, wd2Test, agentStats
  }, nothingToReset };
}

// PREVIEW (read-only): what would be zeroed/deleted/retained + one-time token.
app.get("/api/admin/users/reset-preview", requireMainAdmin, async (req, res) => {
  try {
    const uid = String(req.query?.uid || '').trim().slice(0, 64);
    if (!uid) return res.status(400).json({ error: 'uid is required.' });
    const state = await collectUserResetState(pool, uid);
    if (!state) return res.status(404).json({ error: 'User not found.' });
    if (isMainAdminUser(state.user)) {
      return res.status(400).json({ error: 'The main admin account cannot be reset.' });
    }
    const acting = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    if (uid === acting) return res.status(400).json({ error: 'You cannot reset your own account.' });
    urPruneResetPreviews();
    const token = crypto.randomBytes(24).toString('hex');
    userResetPreviews.set(token, { uid, adminUid: acting, expiresAt: Date.now() + USER_RESET_PREVIEW_TTL_MS });
    res.json({ success: true, data: {
      uid,
      name: String(state.user.name || ''),
      email: String(state.user.email || ''),
      before: state.before,
      tables: state.tables,
      referrerCompensation: state.referrerCompensation,
      nothingToReset: state.nothingToReset,
      token,
      expiresInMinutes: USER_RESET_PREVIEW_TTL_MS / 60000,
      policy: 'Test/demo-marked rows are archived then deleted; real-money history, pending withdrawals, pending deposit requests, referral structure and team counters are never touched.'
    }});
  } catch (e) {
    console.error('reset-user preview', e);
    res.status(500).json({ error: e.message || 'Reset preview failed.' });
  }
});

// EXECUTE: verified backup → transaction (archive → delete → compensate →
// zero counters → recompute derived caches) → audit row with before/after.
app.post("/api/admin/users/reset-data", requireMainAdmin, async (req, res) => {
  const uid = String(req.body?.uid || '').trim().slice(0, 64);
  const token = String(req.body?.token || '').trim();
  try {
    if (!uid) return res.status(400).json({ error: 'uid is required.' });
    if (String(req.body?.confirm || '') !== 'RESET') {
      return res.status(400).json({ error: 'Confirmation required: send confirm="RESET" (the preview token is also required).' });
    }
    urPruneResetPreviews();
    const pv = userResetPreviews.get(token);
    if (!pv || pv.uid !== uid) return res.status(400).json({ error: 'A fresh preview for this user is required (preview expired or token mismatch). Open the reset preview again.' });
    const acting = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    if (pv.adminUid !== acting) return res.status(403).json({ error: 'This preview was issued to a different admin session.' });
    if (uid === acting) return res.status(400).json({ error: 'You cannot reset your own account.' });
    if (String(uid).toUpperCase() === 'UM0001') return res.status(400).json({ error: 'The main admin account cannot be reset.' });

    // Duplicate-submit guard (accidental double click / retry storm).
    const [recent] = await pool.query(
      "SELECT id, created_at FROM admin_action_ledger_v2 WHERE action='user_data_reset' AND target_uid=? AND created_at >= ? LIMIT 1",
      [uid, new Date(Date.now() - USER_RESET_DUPLICATE_WINDOW_MS)]);
    if (recent.length) {
      return res.status(409).json({ error: 'This user was already reset a moment ago — refresh the preview instead of resubmitting.' });
    }

    // REQUIRED: verified backup of the whole DB before any destructive work.
    let result = null;
    let backup;
    try {
      if (typeof userResetBackupFn !== 'function') throw new Error('backup subsystem not initialised yet (server still starting)');
      backup = await userResetBackupFn(acting, 'user_reset');
    } catch (be) {
      return res.status(500).json({ error: 'Backup failed — reset aborted before touching any data. ' + String(be.message || be).slice(0, 200) });
    }

    const conn = await pool.getConnection();
    try {
      // DDL first: CREATE TABLE (IF NOT EXISTS) implicitly commits, so it must
      // run BEFORE BEGIN or the reset transaction below would lose atomicity.
      await ensureDemoResetTables();
      await conn.beginTransaction();
      const [targetRows] = await conn.query('SELECT * FROM users WHERE uid=? LIMIT 1 FOR UPDATE', [uid]);
      const target = targetRows[0];
      if (!target) throw Object.assign(new Error('User not found.'), { expected: 404 });
      if (isMainAdminUser(target)) throw Object.assign(new Error('The main admin account cannot be reset.'), { expected: 400 });

      const state = await collectUserResetState(conn, uid);
      const before = state.before;

      // 1) ARCHIVE every affected row (retention policy: gzip into
      //    demo_reset_backups, referenced from the audit row).
      const archive = {
        uid, adminUid: acting, at: Date.now(),
        userRow: state.user, before,
        rows: {
          payments: state.rows.payTest, processed_payments: state.rows.ppDelete,
          payment_settlement_guard: state.rows.guardDelete,
          deposits: state.rows.depTest, deposit_requests: state.rows.drTest,
          manual_deposits: state.rows.mdTest, withdrawals: state.rows.wdTest,
          withdrawal_requests_v2: state.rows.wd2Test,
          referral_commissions: state.rows.rcDelete,
          agent_daily_stats: state.rows.agentStats
        }
      };
      const rowCounts = Object.fromEntries(Object.entries(archive.rows).map(([k, v]) => [k, v.length]));
      const archiveGz = zlib.gzipSync(Buffer.from(JSON.stringify(archive)));
      const [arc] = await conn.query(
        'INSERT INTO demo_reset_backups (op, scope, admin_uid, env_name, demo_uids_json, row_counts_json, snapshot_gzip, snapshot_note, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
        ['user_data_reset', 'uid:' + uid, acting, String(process.env.DB_NAME || 'earningpay_local'), JSON.stringify([uid]), JSON.stringify(rowCounts), archiveGz, 'Reset User Data archive (rows deleted by POST /api/admin/users/reset-data; restore manually from this blob if ever needed)', Date.now()]);
      const archiveId = arc.insertId;

      // 2) DELETE test/demo-marked rows only (inside the transaction).
      const r = state.rows;
      const payIds = state.testPayIds;
      const inSql = ids => ids.map(() => '?').join(',');
      if (payIds.length) {
        await conn.query(`DELETE FROM payments WHERE payment_id IN (${inSql(payIds)})`, payIds);
        await conn.query(`DELETE FROM processed_payments WHERE payment_id IN (${inSql(payIds)})`, payIds);
        await conn.query(`DELETE FROM payment_settlement_guard WHERE payment_id IN (${inSql(payIds)})`, payIds);
        await conn.query(`DELETE FROM referral_commissions WHERE buyer_uid=? AND payment_id IN (${inSql(payIds)})`, [uid, ...payIds]);
      }
      if (r.depTest.length) await conn.query(`DELETE FROM deposits WHERE id IN (${inSql(r.depTest.map(x => x.id))})`, r.depTest.map(x => x.id));
      if (r.drTest.length) await conn.query(`DELETE FROM deposit_requests WHERE id IN (${inSql(r.drTest.map(x => x.id))})`, r.drTest.map(x => x.id));
      if (r.mdTest.length) await conn.query(`DELETE FROM manual_deposits WHERE id IN (${inSql(r.mdTest.map(x => x.id))})`, r.mdTest.map(x => x.id));
      if (r.wdTest.length) await conn.query(`DELETE FROM withdrawals WHERE id IN (${inSql(r.wdTest.map(x => x.id))})`, r.wdTest.map(x => x.id));
      if (r.wd2Test.length) await conn.query(`DELETE FROM withdrawal_requests_v2 WHERE id IN (${inSql(r.wd2Test.map(x => x.id))})`, r.wd2Test.map(x => x.id));
      if (r.agentStats.length) await conn.query('DELETE FROM agent_daily_stats WHERE uid=?', [uid]);

      // 3) COMPENSATE referrers for commission credited from the DELETED test
      //    payments, so every other user's ledger, report rows and balances
      //    stay mutually consistent (real rows are retained, so no deduction).
      const compensated = [];
      for (const c of state.referrerCompensation) {
        const [rr] = await conn.query('SELECT * FROM users WHERE uid=? LIMIT 1 FOR UPDATE', [c.referrerUid]);
        if (!rr[0]) { compensated.push({ ...c, deducted: 0, note: 'referrer row missing' }); continue; }
        const ref = rr[0];
        const floor = v => Math.max(0, Number(v));
        const deduct = numeric(c.commission);
        const beforeBal = numeric(ref.balance);
        await updateUserFields(c.referrerUid, {
          balance: floor(numeric(ref.balance) - deduct),
          totalbalance: floor(numeric(ref.totalbalance) - deduct),
          total_earning: floor(numeric(ref.total_earning ?? ref.totalEarning) - deduct),
          totalEarning: floor(numeric(ref.totalEarning ?? ref.total_earning) - deduct),
          monthly_earning: floor(numeric(ref.monthly_earning ?? ref.monthlyEarning) - deduct),
          monthlyEarning: floor(numeric(ref.monthlyEarning ?? ref.monthly_earning) - deduct),
          today_earning: floor(numeric(ref.today_earning ?? ref.todayEarning) - deduct),
          todayEarning: floor(numeric(ref.todayEarning ?? ref.today_earning) - deduct)
        }, conn);
        const actuallyDeducted = Math.min(beforeBal, Math.max(0, deduct));
        compensated.push({
          referrerUid: c.referrerUid, referrerName: c.referrerName,
          commission: deduct, balanceBefore: beforeBal,
          balanceAfter: floor(beforeBal - deduct),
          shortfall: Number((deduct - actuallyDeducted).toFixed(2))
        });
      }

      // 4) ZERO the target user's accumulated financial/activity counters
      //    (canonical + mirror columns; updateUserFields filters to columns
      //    that exist and syncs the money mirrors). Referral structure,
      //    team counters, activation and principal-unlock STATUS are untouched.
      await updateUserFields(uid, {
        balance: 0, balance_inr: 0, balance_usdt: 0, usdt_balance: 0, totalbalance: 0,
        totaldeposit: 0, total_deposit: 0, total_usdt_deposit: 0,
        total_earning: 0, totalEarning: 0,
        monthly_earning: 0, monthlyEarning: 0,
        previous_monthly_earning: 0, previousMonthlyEarning: 0,
        today_earning: 0, todayEarning: 0,
        yesterday_earning: 0, yesterdayEarning: 0,
        total_withdrawals: 0, totalWithdrawals: 0,
        total_withdrawal_count: 0, totalWithdrawalCount: 0,
        total_usdt_withdrawals: 0, withdrawal_last_debit_inr: 0,
        last_referral_commission: 0, last_referral_commission_rate: 0, last_referral_payment_id: '',
        lastPaymentId: '', lastTransactionId: '', lastPaymentStatus: '',
        principal_unlock_amount: 0, principalUnlockAmount: 0
      }, conn);

      // Referral-earnings CACHE for this user (team columns untouched):
      const rsCols = await columns('referral_stats');
      const rsSet = ['total_commission_inr', 'total_commission_usdt'].filter(c => rsCols.has(c));
      if (rsSet.length) await conn.query(`UPDATE referral_stats SET ${rsSet.map(c => `\`${c}\`=0`).join(',')} WHERE uid=?`, [uid]);

      // 5) DERIVED CACHES recomputed so every dashboard/report agrees:
      //    platform counters re-read real rows; today's snapshot row is
      //    dropped so ensureDailySnapshot() rebuilds it from live data.
      const deletedCount = Object.values(rowCounts).reduce((s, n) => s + Number(n || 0), 0);
      if (deletedCount > 0) {
        await refreshPlatformCounters(conn);
        await conn.query('DELETE FROM report_snapshots WHERE day=CURDATE()');
      }

      const [afterRows] = await conn.query('SELECT * FROM users WHERE uid=? LIMIT 1', [uid]);
      const a = afterRows[0] || {};
      const after = {
        balance: numeric(a.balance), totalbalance: numeric(a.totalbalance),
        totaldeposit: numeric(a.totaldeposit),
        total_earning: numeric(a.total_earning ?? a.totalEarning),
        today_earning: numeric(a.today_earning ?? a.todayEarning),
        yesterday_earning: numeric(a.yesterday_earning ?? a.yesterdayEarning),
        monthly_earning: numeric(a.monthly_earning ?? a.monthlyEarning),
        total_withdrawals: numeric(a.total_withdrawals ?? a.totalWithdrawals),
        principal_unlock_amount: numeric(a.principal_unlock_amount ?? a.principalUnlockAmount),
        activation_status: String(a.activation_status || a.activationStatus || '')
      };
      result = { uid, backup: { file: backup.file, sha256: backup.sha256 }, archiveId,
        deleted: rowCounts, deletedCount, compensated, before, after };
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }

    // AUDIT + response — only reached after the transaction committed.
    userResetPreviews.delete(token);
    await logAdminAction({
      adminUid: acting,
      action: 'user_data_reset',
      targetUid: uid,
      referenceId: 'archive:' + result.archiveId,
      amount: 0,
      metadata: { uid, admin: acting, at: Date.now(), backup: result.backup.file,
        archiveId: result.archiveId, deleted: result.deleted, deletedCount: result.deletedCount,
        compensated: result.compensated, beforeTotals: result.before, afterTotals: result.after }
    });
    broadcastRealtime({ type: 'admin.user.reset', uid });
    res.json({ success: true, data: result });
  } catch (e) {
    if (e && e.expected) return res.status(Number(e.expected) > 100 ? Number(e.expected) : 400).json({ error: e.message });
    console.error('reset-user-data', e);
    res.status(500).json({ error: e.message || 'Reset failed — no changes were committed.' });
  }
});
// ---------- UPDATE 63: registration & deposit report (Main Admin only) ----------
// Real database records only: successful statuses, unique users,
// INR/USDT totals separate, registrant vs older-user deposits split.
app.get("/api/admin/registration-deposit-report", requireMainAdmin, async (req, res) => {
  try {
    const rawRange = String(req.query?.range || 'today').toLowerCase();
    const range = ['today', 'month', 'all'].includes(rawRange) ? rawRange : 'today';
    const start = epReportStart(range);
    const [users] = await pool.query('SELECT uid, name, created_at FROM users WHERE created_at >= ? LIMIT 200000', [start]);
    const depRows = [];
    const pushDeps = (list, src) => {
      for (const r of list) {
        const ms = epToMs(r.created_at ?? r.createdAt ?? r.settled_at);
        if (ms == null || ms < start) continue;
        const uid = String(r.uid ?? r.buyer_uid ?? r.buyerUid ?? r.user_id ?? '');
        if (!uid) continue;
        const amt = Number(r.package_amount ?? r.packageAmount ?? r.amount ?? r.total ?? 0) || 0;
        if (amt <= 0) continue;
        const status = String(r.status ?? r.paymentStatus ?? 'successful');
        if (!EP_DEPOSIT_DONE.has(status.toLowerCase())) continue;
        const pid = String(r.payment_id ?? r.paymentId ?? r.transaction_id ?? r.transactionId ?? r.id ?? '');
        depRows.push({ uid, ms, amt, currency: String(r.currency || r.currency_type || 'INR').toUpperCase(), status, pid, src });
      }
    };
    try { pushDeps((await pool.query('SELECT * FROM payments LIMIT 200000'))[0], 'payments'); } catch (e) { console.error('report payments:', e.message || e); }
    try { pushDeps((await pool.query('SELECT * FROM processed_payments LIMIT 200000'))[0], 'processed_payments'); } catch (e) { console.error('report processed:', e.message || e); }
    try { pushDeps((await pool.query('SELECT * FROM deposits LIMIT 200000'))[0], 'deposits'); } catch (e) { console.error('report deposits:', e.message || e); }
    // Genuine Main-Admin manual deposits of package principal are real deposits
    // too — counted exactly once via their unique manual row (credits only,
    // never deductions, never wallet-balance funding).
    try { pushDeps((await pool.query('SELECT * FROM manual_deposits LIMIT 200000'))[0].filter(r => String(r.field) === 'deposit' && String(r.action || 'add').toLowerCase() === 'add' && String(r.status || '').toLowerCase() === 'completed'), 'manual_deposits'); } catch (e) { console.error('report manual:', e.message || e); }
    // Same payment mirrored in two tables must count exactly once.
    const seenDep = new Set();
    const uniqueDeps = [];
    for (const d of depRows) {
      const key = d.pid ? (d.pid + '|' + d.uid) : (d.src + '|' + d.uid + '|' + d.ms + '|' + d.amt);
      if (seenDep.has(key)) continue;
      seenDep.add(key);
      uniqueDeps.push(d);
    }
    const regSet = new Set(users.map(u => String(u.uid)));
    const byUser = new Map();
    for (const d of uniqueDeps) {
      if (!byUser.has(d.uid)) byUser.set(d.uid, []);
      byUser.get(d.uid).push(d);
    }
    let depositTotalInr = 0, depositTotalUsdt = 0, depositCount = 0;
    let olderInr = 0, olderUsdt = 0, olderCount = 0;
    const olderUsers = new Set();
    for (const [uid, list] of byUser) {
      const isRegistrant = regSet.has(uid);
      if (!isRegistrant) olderUsers.add(uid);
      for (const d of list) {
        const isUsdt = d.currency === 'USDT';
        if (isRegistrant) {
          if (isUsdt) depositTotalUsdt += d.amt; else depositTotalInr += d.amt;
          depositCount++;
        } else {
          if (isUsdt) olderUsdt += d.amt; else olderInr += d.amt;
          olderCount++;
        }
      }
    }
    const depositedUsers = [...regSet].filter(uid => byUser.has(uid)).length;
    const registered = users.length;
    const rows = users.map(u => {
      const list = byUser.get(String(u.uid)) || [];
      return {
        uid: String(u.uid),
        name: String(u.name || ''),
        registeredAt: epToMs(u.created_at),
        depositCount: list.length,
        totalInr: Number(list.filter(d => d.currency !== 'USDT').reduce((s, d) => s + d.amt, 0).toFixed(2)),
        totalUsdt: Number(list.filter(d => d.currency === 'USDT').reduce((s, d) => s + d.amt, 0).toFixed(4)),
        lastDepositAt: list.length ? Math.max(...list.map(d => d.ms)) : null,
        currencies: [...new Set(list.map(d => d.currency))],
        statuses: [...new Set(list.map(d => d.status))]
      };
    }).sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0));
    res.json({
      success: true,
      data: {
        range, start, generatedAt: Date.now(),
        registered,
        depositedUsers,
        notDeposited: Math.max(0, registered - depositedUsers),
        conversionPct: registered ? Math.round((depositedUsers / registered) * 100) : 0,
        depositCount,
        depositTotalInr: Number(depositTotalInr.toFixed(2)),
        depositTotalUsdt: Number(depositTotalUsdt.toFixed(4)),
        olderDepositorUsers: olderUsers.size,
        olderDepositCount: olderCount,
        olderDepositTotalInr: Number(olderInr.toFixed(2)),
        olderDepositTotalUsdt: Number(olderUsdt.toFixed(4)),
        rows
      }
    });
  } catch (e) {
    console.error('registration deposit report', e);
    res.status(500).json({ error: e.message || 'Report failed.' });
  }
});
// ---------- UPDATE 64: commission management (Main Admin only) ----------
// Built from the actual commission ledger (referral_commissions rows written
// atomically with each settlement) — never from dashboard math.
app.get("/api/admin/commission-report", requireMainAdmin, async (req, res) => {
  try {
    const rawRange = String(req.query?.range || 'today').toLowerCase();
    const range = ['today', 'month', 'all'].includes(rawRange) ? rawRange : 'today';
    const start = epReportStart(range);
    const [rc] = await pool.query('SELECT * FROM referral_commissions LIMIT 200000');
    const rows = rc.map(r => ({
      paymentId: String(r.payment_id ?? r.paymentId ?? ''),
      referrerUid: String(r.referrer_uid ?? r.referrerUid ?? ''),
      buyerUid: String(r.buyer_uid ?? r.buyerUid ?? ''),
      rate: Number(r.commission_rate ?? r.commissionRate ?? 0),
      commission: Number(r.commission ?? 0),
      currency: String(r.currency || 'INR').toUpperCase(),
      packageAmount: Number(r.package_amount ?? r.packageAmount ?? 0),
      depositValueInr: Number(r.deposit_value_inr ?? r.depositValueInr ?? 0),
      createdAt: epToMs(r.created_at ?? r.createdAt)
    }));
    const inWindow = start === 0 ? rows : rows.filter(r => r.createdAt != null && r.createdAt >= start);
    const sumOf = list => Number(list.reduce((s, r) => s + r.commission, 0).toFixed(2));
    const todayStart = epStartOfTodayMs(), monthStart = epStartOfMonthMs();
    const daily = (() => { const l = rows.filter(r => r.createdAt != null && r.createdAt >= todayStart); return { sum: sumOf(l), count: l.length }; })();
    const monthly = (() => { const l = rows.filter(r => r.createdAt != null && r.createdAt >= monthStart); return { sum: sumOf(l), count: l.length }; })();
    const allTime = { sum: sumOf(rows), count: rows.length };
    const windowStat = { sum: sumOf(inWindow), count: inWindow.length };
    // Existing business rates ONLY: 50% and 60% buckets (anything else is
    // reported under 'other' so no new rate is ever invented here).
    const byRate = { rate50: { sum: 0, count: 0 }, rate60: { sum: 0, count: 0 }, other: { sum: 0, count: 0 } };
    for (const r of inWindow) {
      const pct = Math.round(r.rate * 100);
      const b = pct === 50 ? byRate.rate50 : (pct === 60 ? byRate.rate60 : byRate.other);
      b.sum = Number((b.sum + r.commission).toFixed(2));
      b.count++;
    }
    const agg = (list, keyFn) => {
      const m = new Map();
      for (const r of list) {
        const k = keyFn(r);
        const cur = m.get(k) || { count: 0, commission: 0, depositValueInr: 0 };
        cur.count++;
        cur.commission = Number((cur.commission + r.commission).toFixed(2));
        cur.depositValueInr = Number((cur.depositValueInr + r.depositValueInr).toFixed(2));
        m.set(k, cur);
      }
      return m;
    };
    const packageWise = [...agg(inWindow, r => r.currency + ':' + r.packageAmount).entries()]
      .map(([k, v]) => { const i = k.indexOf(':'); return { currency: k.slice(0, i), packageAmount: Number(k.slice(i + 1)), ...v }; })
      .sort((a, b) => b.commission - a.commission);
    const currencyWise = [...agg(inWindow, r => r.currency).entries()]
      .map(([k, v]) => ({ currency: k, ...v }));
    const userMap = new Map();
    for (const r of inWindow) {
      const u = userMap.get(r.referrerUid) || { uid: r.referrerUid, count: 0, commission: 0, lastAt: 0 };
      u.count++;
      u.commission = Number((u.commission + r.commission).toFixed(2));
      u.lastAt = Math.max(u.lastAt, r.createdAt || 0);
      userMap.set(r.referrerUid, u);
    }
    const nameMap = {};
    const uids = [...userMap.keys()].filter(Boolean);
    if (uids.length) {
      try {
        const [ur] = await pool.query(`SELECT uid, name FROM users WHERE uid IN (${uids.map(() => '?').join(',')})`, uids);
        for (const u of ur) nameMap[String(u.uid)] = String(u.name || '');
      } catch (e) { console.error('commission report names:', e.message || e); }
    }
    const userWise = [...userMap.values()]
      .map(u => ({ ...u, name: nameMap[u.uid] || '' }))
      .sort((a, b) => b.commission - a.commission);
    // Duplicate detection: the same payment id must never carry two ledger rows.
    const pidCounts = new Map();
    for (const r of rows) { if (!r.paymentId) continue; pidCounts.set(r.paymentId, (pidCounts.get(r.paymentId) || 0) + 1); }
    const duplicates = [...pidCounts.entries()].filter(([, c]) => c > 1).map(([paymentId, count]) => ({ paymentId, count }));
    // Reconciliation: gateway-linked ledger rows (referral_commissions joined to
    // their payments order) vs payments.commission. Manual-deposit commissions
    // have no gateway order by design, so they are reported separately and can
    // neither fake a mismatch nor fake a match.
    let referralSum = 0, paymentsSum = 0, manualSum = 0;
    try { const [[p]] = await pool.query('SELECT COALESCE(SUM(commission),0) s FROM payments'); paymentsSum = Number(numeric(p.s).toFixed(2)); } catch (e) { console.error('commission reconcile:', e.message || e); }
    try { const [[g]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc JOIN payments p ON p.payment_id = rc.payment_id'); referralSum = Number(numeric(g.s).toFixed(2)); } catch (e) { console.error('commission linked reconcile:', e.message || e); }
    try { const [[m]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc LEFT JOIN payments p ON p.payment_id = rc.payment_id WHERE p.payment_id IS NULL'); manualSum = Number(numeric(m.s).toFixed(2)); } catch (e) { console.error('commission manual reconcile:', e.message || e); }
    const difference = Number((referralSum - paymentsSum).toFixed(2));
    const recent = inWindow.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 200);
    res.json({
      success: true,
      data: {
        range, start, generatedAt: Date.now(),
        window: windowStat, daily, monthly, allTime, byRate,
        packageWise, currencyWise, userWise, recent, duplicates,
        failedOrReversed: {
          count: 0,
          note: 'Commission is credited inside the SAME transaction as its settlement — a failed or reversed settlement rolls the commission back and leaves no row. Failed/retry-required commission rows are therefore always zero by construction.'
        },
        reconciliation: { referralSum, paymentsSum, difference, matched: Math.abs(difference) < 0.01, manualSum, ledgerSum: allTime.sum }
      }
    });
  } catch (e) {
    console.error('commission report', e);
    res.status(500).json({ error: e.message || 'Commission report failed.' });
  }
});
app.get("/api/admin/all-data", requireAdmin, async (req,res)=>{
  try {
    const ctx = { authUid: req.auth && req.auth.authUid, user: req.auth && req.auth.user, isAdmin: true };
    const names=["users","deposits","payments","processedPayments","referralCommissions","withdrawals","agentSalaryRules","agentSalaryHistory","notifications","platformStats","supportSettings","agentApplications","agentDailyStats","companySettlements"];
    const out={};
    for(const n of names) out[n]=await readPath(n, {}, ctx);
    // Raw table keys exactly as the Admin Panel reads them (snake_case).
    out.deposits = out.deposits || {};
    out.payments = out.payments || {};
    out.processed_payments = out.processedPayments || {};
    out.referral_commissions = out.referralCommissions || {};
    out.agent_applications = out.agentApplications || {};
    out.agent_requests = out.agentApplications || {};
    out.agent_salary_history = out.agentSalaryHistory || {};
    out.agent_salary_rules = out.agentSalaryRules || {};
    out.agent_daily_stats = out.agentDailyStats || {};
    out.company_settlements = out.companySettlements || {};
    out.support_settings = out.supportSettings || {};
    // The Admin Panel (admin_2.html) reads every table collection as a flat
    // array; readPath returns id-keyed objects, so normalize them here.
    const asArr = v => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : []));
    for (const k of ["users","deposits","payments","processedPayments","processed_payments","referralCommissions","referral_commissions","withdrawals","agentSalaryRules","agentSalaryHistory","agent_salary_history","agent_applications","agent_requests","agent_salary_rules","agent_daily_stats","companySettlements","company_settlements","notifications"]) {
      out[k] = asArr(out[k]);
    }
    // Merge live-computed aggregates so admin numbers always mirror the real
    // current database instead of possibly stale counters.
    out.platformStats = Object.assign({}, out.platformStats || {}, await computeLivePlatformStats());
    out.platform_stats = out.platformStats;
    // Audit trail for the Audit Log tab (newest first).
    try {
      const [auditRows] = await pool.query("SELECT * FROM admin_action_ledger_v2 ORDER BY id DESC LIMIT 500");
      out.auditLog = auditRows;
      out.admin_audit = auditRows;
    } catch (e) { out.auditLog = []; }
    // Payment options + manual deposit review queues for the Payments tab.
    try {
      await ensurePaymentTables();
      await ensureManualDepositsTable();
      const [optRows] = await pool.query('SELECT * FROM payment_options');
      // Gateway credentials must NEVER reach the frontend: strip the RuPayX
      // API token from every serialized response (admin panel included).
      out.payment_options = optRows.map(o => {
        if (String(o.method) !== 'rupayx_inr' || !o.config_json) return o;
        try { const c = JSON.parse(o.config_json); delete c.api_token; return Object.assign({}, o, { config_json: JSON.stringify(c) }); } catch (e) { return o; }
      });
      const [drRows] = await pool.query('SELECT * FROM deposit_requests ORDER BY id DESC LIMIT 500');
      out.deposit_requests = drRows;
      const [mdRows] = await pool.query('SELECT * FROM manual_deposits ORDER BY created_at DESC, id DESC LIMIT 500');
      out.manual_deposits = mdRows;
    } catch (e) { out.payment_options = []; out.deposit_requests = []; out.manual_deposits = []; }
    res.json({ success: true, data: out });
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.get("/api/users", requireAuth, async (req,res)=>{
  try { res.json(await readPath("users", {}, { authUid: req.auth && req.auth.authUid, user: req.auth && req.auth.user })); } catch(e){ res.status(500).json({error:e.message}); }
});

// -----------------------------------------------------------------------------
// Home page live activity feed — genuine database records only.
//
// Signed-in users receive the latest COMPLETED withdrawals and SETTLED
// deposits with identities masked server-side (country code + first two
// digits + last four digits), exactly like the original Live Withdrawals /
// Live Deposits widget. Pending, rejected, cancelled and failed requests
// can never appear here, and no balance, UID or contact detail ever leaves
// this endpoint. kind=withdrawals (default) or kind=deposits.
// -----------------------------------------------------------------------------
app.get("/api/home/live-feed", requireAuth, async (req, res) => {
  try {
    const kind = String(req.query?.kind || "").toLowerCase() === "deposits" ? "deposits" : "withdrawals";
    const maskPhone = (phone) => {
      const raw = String(phone || "").replace(/[^\d+]/g, "");
      if (!raw) return null;
      let cc = "+91";
      let digits = raw.replace(/\D/g, "");
      if (raw[0] === "+" && raw.length > 10) {
        digits = raw.slice(-10);
        const parsedCc = raw.slice(1, raw.length - 10).replace(/^0+/, "");
        if (parsedCc) cc = "+" + parsedCc;
      }
      if (digits.length < 10) return null;
      return { code: cc + " " + digits.slice(0, 2) + "***", num: digits.slice(-4) };
    };
    const shape = (r, masked) => ({
      code: masked.code,
      num: masked.num,
      amount: numeric(r.amount),
      currency: String(r.currency || "INR").toUpperCase(),
      ts: Number(r.ts) || 0
    });
    if (kind === "withdrawals") {
      const statuses = COMPLETED_WITHDRAWAL_STATUSES.map(s => `'${s}'`).join(",");
      const [rows] = await pool.query(
        `SELECT w.amount, w.currency, w.created_at AS ts, u.phone
         FROM withdrawals w LEFT JOIN users u ON u.uid = w.uid
         WHERE LOWER(COALESCE(w.status,'')) IN (${statuses})
         ORDER BY w.created_at DESC LIMIT 6`
      );
      const out = [];
      for (const r of rows) {
        const masked = maskPhone(r.phone);
        if (masked) out.push(shape(r, masked));
      }
      return res.json({ kind, rows: out });
    }
    const [rows] = await pool.query(
      `SELECT p.package_amount AS amount, p.currency,
              COALESCE(UNIX_TIMESTAMP(p.created_at), UNIX_TIMESTAMP(p.settled_at), 0) * 1000 AS ts,
              u.phone
       FROM payments p LEFT JOIN users u ON u.uid = p.uid
       WHERE LOWER(COALESCE(p.status,'')) = 'settled'
       ORDER BY p.id DESC LIMIT 5`
    );
    const out = [];
    for (const r of rows) {
      const masked = maskPhone(r.phone);
      if (masked) out.push(shape(r, masked));
    }
    res.json({ kind, rows: out });
  } catch (e) {
    console.error("home live-feed", e);
    res.status(500).json({ error: "Live feed unavailable." });
  }
});

// -----------------------------------------------------------------------------
// Static Frontend (the 6 HTML pages) & Case-Insensitive Page Fallback
// -----------------------------------------------------------------------------
const FRONTEND_DIR = path.join(__dirname, "EarningPay_6Files local host");
const HTML_PAGES = ["Home", "Login", "Product", "Profile", "Team", "index"];

// The Admin Panel (admin_2.html) lives at the repository root — outside the
// static frontend directory so it, and the private course PDFs beside it,
// are never exposed through express.static. Serve the panel explicitly;// the PDFs are only ever attached to outgoing settlement emails.
app.get("/admin_2.html", (req, res) => {
  res.sendFile(path.join(__dirname, "admin_2.html"));
});

app.use((req, res, next) => {
  const m = /^\/([A-Za-z0-9_-]+)\.html$/.exec(req.path);
  if (!m) return next();
  const wanted = m[1].toLowerCase() + ".html";
  const match = HTML_PAGES.map(n => n + ".html").find(f => f.toLowerCase() === wanted);
  if (match && match !== m[1] + ".html") return res.redirect(302, "/" + match);
  next();
});

app.use(express.static(FRONTEND_DIR));

app.use((err,req,res,next)=>{
  // SECURITY (secret handling): never log the full error object — body-parser
  // failures embed the RAW request body (passwords, API tokens) in err.body.
  // Log only safe, redacted fields.
  console.error("Request error:", JSON.stringify({
    message: String((err && err.message) || err).slice(0, 200),
    status: (err && (err.status || err.statusCode)) || 500,
    type: (err && err.type) || null,
    path: req.path
  }));
  res.status(500).json({error:"Internal server error."});
});

(async()=>{
  try{
    await pool.query("SELECT 1");
    await ensureAuthTable();
    await ensureUsersAuthLink();
    await ensureBipAdminUser();
    await ensureWithdrawalQrColumn();
    await ensureUserPaymentColumns();
    await ensureSettlementStatusColumn();
    await ensureAgentLevelColumns();
    await seedAgentSalaryRules();
    await refreshPlatformCounters();
// -----------------------------------------------------------------------------
// SYSTEM HEALTH + DEPENDENCY CHECKS + DATA INTEGRITY (Main Admin only)
// -----------------------------------------------------------------------------
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

app.get("/api/admin/system-health", requireMainAdmin, async (req, res) => {
  try {
    const t0 = Date.now();
    const [[dbv]] = await pool.query('SELECT VERSION() v');
    const latencyMs = Date.now() - t0;
    const countOf = async t => { try { const [[r]] = await pool.query(`SELECT COUNT(*) c FROM \`${t}\``); return num(r.c); } catch (e) { return -1; } };
    const counts = {};
    for (const t of ['users', 'payments', 'withdrawals', 'referral_commissions', 'manual_deposits', 'deposit_requests']) counts[t] = await countOf(t);
    // Integrity checks — cheap, real, ledger-based.
    const integrity = {};
    try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM users WHERE `balance` < 0'); integrity.negativeBalances = num(r.c); } catch (e) { integrity.negativeBalances = -1; }
    try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM (SELECT payment_id FROM payments GROUP BY payment_id HAVING COUNT(*)>1) d'); integrity.duplicatePaymentIds = num(r.c); } catch (e) { integrity.duplicatePaymentIds = -1; }
    try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM manual_deposits WHERE ledger_id IS NULL'); integrity.manualDepositsWithoutLedger = num(r.c); } catch (e) { integrity.manualDepositsWithoutLedger = -1; }
    let refSum = 0, paySum = 0, manualCom = 0;
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc JOIN payments p ON p.payment_id = rc.payment_id'); refSum = num(r.s); } catch (e) {}
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(commission),0) s FROM payments'); paySum = num(r.s); } catch (e) {}
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc LEFT JOIN payments p ON p.payment_id = rc.payment_id WHERE p.payment_id IS NULL'); manualCom = num(r.s); } catch (e) {}
    integrity.commissionLedgerDiff = Number((refSum - paySum).toFixed(2));
    integrity.commissionLedgerMatched = Math.abs(integrity.commissionLedgerDiff) < 0.01;
    integrity.gatewayCommissionSum = Number(refSum.toFixed(2));
    integrity.manualCommissionSum = Number(manualCom.toFixed(2));
    // Backup state.
    let backupFiles = [], lastBackupAt = 0;
    try { backupFiles = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.sql.gz')); for (const f of backupFiles) lastBackupAt = Math.max(lastBackupAt, fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs); } catch (e) {}
    // Dependency checks from package.json (what production must provide).
    let deps = {};
    try { deps = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).dependencies || {}; } catch (e) {}
    const depStatus = {};
    for (const d of Object.keys(deps)) { try { require.resolve(d); depStatus[d] = 'ok'; } catch (e) { depStatus[d] = 'missing'; } }
    res.json({ success: true, data: {
      server: { uptimeSec: Math.round(process.uptime()), node: process.version, memMb: Math.round(process.memoryUsage().heapUsed / 1048576) },
      database: { version: String(dbv?.v || ''), latencyMs, name: process.env.DB_NAME || 'earningpay_local' },
      counts, integrity, dependencies: depStatus,
      backups: { count: backupFiles.length, lastBackupAt, dir: 'backups/' }
    } });
  } catch (e) { res.status(500).json({ error: e.message || 'Health check failed.' }); }
});
// -----------------------------------------------------------------------------
// DAILY REPORT SNAPSHOTS (scheduled-report history; first write of the day wins)
// -----------------------------------------------------------------------------
async function ensureDailySnapshot() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS report_snapshots (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      day DATE NOT NULL UNIQUE,
      registered_today INT NOT NULL DEFAULT 0,
      deposits_inr DECIMAL(20,4) NOT NULL DEFAULT 0,
      deposits_usdt DECIMAL(20,4) NOT NULL DEFAULT 0,
      commission_paid DECIMAL(20,4) NOT NULL DEFAULT 0,
      withdrawals_paid DECIMAL(20,4) NOT NULL DEFAULT 0,
      users_total INT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [[dup]] = await pool.query('SELECT COUNT(*) c FROM report_snapshots WHERE day=CURDATE()');
    if (num(dup.c) > 0) return;
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const g = async (sql, p) => { try { const [[r]] = await pool.query(sql, p); return num(Object.values(r)[0]); } catch (e) { return 0; } };
    const reg = await g('SELECT COUNT(*) c FROM users WHERE created_at >= ?', [dayStart.getTime()]);
    const depInr = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND currency<>'USDT' AND settled_at>=?", [dayStart]);
    const depUsdt = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND currency='USDT' AND settled_at>=?", [dayStart]);
    const com = await g('SELECT COALESCE(SUM(commission),0) c FROM referral_commissions WHERE created_at>=?', [dayStart.getTime()]);
    const wd = await g('SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE LOWER(status) IN (\'approved\',\'completed\',\'paid\') AND created_at>=?', [dayStart.getTime()]);
    const ut = await g('SELECT COUNT(*) c FROM users');
    await pool.query('INSERT IGNORE INTO report_snapshots (day, registered_today, deposits_inr, deposits_usdt, commission_paid, withdrawals_paid, users_total, created_at) VALUES (CURDATE(),?,?,?,?,?,?,?)',
      [reg, depInr, depUsdt, com, wd, ut, Date.now()]);
  } catch (e) { console.error('daily snapshot:', e.message || e); }
}
app.get("/api/admin/report-snapshots", requireMainAdmin, async (req, res) => {
  try {
    await ensureDailySnapshot();
    const [rows] = await pool.query('SELECT * FROM report_snapshots ORDER BY day DESC LIMIT 31');
    res.json({ success: true, data: rows.map(r => ({ day: r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10), registered: num(r.registered_today), depositsInr: num(r.deposits_inr), depositsUsdt: num(r.deposits_usdt), commissionPaid: num(r.commission_paid), withdrawalsPaid: num(r.withdrawals_paid), usersTotal: num(r.users_total) })) });
  } catch (e) { res.status(500).json({ error: e.message || 'Snapshots failed.' }); }
});
// -----------------------------------------------------------------------------
// ALERTS CENTER — derived from real data (no extra tables, nothing invented)
// -----------------------------------------------------------------------------
app.get("/api/admin/alerts", requireMainAdmin, async (req, res) => {
  try {
    await ensurePaymentTables();
    await ensureDailySnapshot();
    const alerts = [];
    const g = async (sql, p) => { try { const [[r]] = await pool.query(sql, p); return num(Object.values(r)[0]); } catch (e) { return 0; } };
    const day = 86400000;
    const pendingReq = await g("SELECT COUNT(*) c FROM deposit_requests WHERE LOWER(status)='pending'");
    const oldReq = await g("SELECT COUNT(*) c FROM deposit_requests WHERE LOWER(status)='pending' AND created_at<?", [Date.now() - day]);
    if (pendingReq) alerts.push({ id: 'deposit-requests', severity: oldReq ? 'high' : 'info', title: `${pendingReq} deposit request(s) pending review`, detail: oldReq ? `${oldReq} request(s) are older than 24 hours.` : 'Review the USDT/manual deposit queue.' });
    const pendWd = await g("SELECT COUNT(*) c FROM withdrawals WHERE LOWER(status)='pending'");
    const oldWd = await g("SELECT COUNT(*) c FROM withdrawals WHERE LOWER(status)='pending' AND created_at<?", [Date.now() - 2 * day]);
    if (pendWd) alerts.push({ id: 'withdrawals', severity: oldWd ? 'high' : 'info', title: `${pendWd} withdrawal(s) pending`, detail: oldWd ? `${oldWd} pending for more than 48 hours.` : 'Approve or reject from the Withdrawals tab.' });
    const errReq = await g("SELECT COUNT(*) c FROM deposit_requests WHERE settlement_error IS NOT NULL AND settlement_error<>''");
    if (errReq) alerts.push({ id: 'settlement-errors', severity: 'high', title: `${errReq} deposit request(s) with settlement errors`, detail: 'Open the Deposit Requests tab and re-settle or investigate.' });
    const neg = await g('SELECT COUNT(*) c FROM users WHERE `balance`<0');
    if (neg) alerts.push({ id: 'negative-balance', severity: 'high', title: `${neg} user(s) with negative balance`, detail: 'Ledger inconsistency — investigate before payouts.' });
    const dupTx = await g('SELECT COUNT(*) c FROM (SELECT transaction_id FROM payments WHERE transaction_id IS NOT NULL AND transaction_id<>\'\' GROUP BY transaction_id HAVING COUNT(*)>1) d');
    if (dupTx) alerts.push({ id: 'duplicate-tx', severity: 'high', title: `${dupTx} duplicate transaction id(s) in payments`, detail: 'Possible double-settlement — reconcile immediately.' });
    let refSum = 0, paySum = 0, manualCom = 0;
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc JOIN payments p ON p.payment_id = rc.payment_id'); refSum = num(r.s); } catch (e) {}
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(commission),0) s FROM payments'); paySum = num(r.s); } catch (e) {}
    try { const [[r]] = await pool.query('SELECT COALESCE(SUM(rc.commission),0) s FROM referral_commissions rc LEFT JOIN payments p ON p.payment_id = rc.payment_id WHERE p.payment_id IS NULL'); manualCom = num(r.s); } catch (e) {}
    if (Math.abs(refSum - paySum) >= 0.01) alerts.push({ id: 'commission-recon', severity: 'high', title: 'Commission ledger does not match payments', detail: `Gateway-linked referral_commissions ${refSum} vs payments.commission ${paySum} (manual-deposit commission ${manualCom} tracked separately).` });
    let lastBackupAt = 0;
    try { for (const f of fs.readdirSync(BACKUP_DIR)) if (f.endsWith('.sql.gz')) lastBackupAt = Math.max(lastBackupAt, fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs); } catch (e) {}
    if (lastBackupAt && Date.now() - lastBackupAt > 2 * day) alerts.push({ id: 'stale-backup', severity: 'medium', title: 'Last database backup is older than 48 hours', detail: 'Create a backup from the Backups & Recovery tab.' });
    if (await systemToggleEnabled('maintenance_mode')) alerts.push({ id: 'maintenance', severity: 'medium', title: 'Maintenance mode is ON', detail: 'Users are blocked from all user APIs until it is switched off.' });
    res.json({ success: true, data: { alerts, generatedAt: Date.now() } });
  } catch (e) { res.status(500).json({ error: e.message || 'Alerts failed.' }); }
});
// -----------------------------------------------------------------------------
// PROFIT & LOSS — real ledger rows only, INR and USDT kept separate
// -----------------------------------------------------------------------------
app.get("/api/admin/profit-loss", requireMainAdmin, async (req, res) => {
  try {
    const raw = String(req.query?.range || 'month').toLowerCase();
    const range = ['today', 'month', 'all'].includes(raw) ? raw : 'month';
    const start = range === 'all' ? 0 : (range === 'today' ? new Date(new Date().setHours(0, 0, 0, 0)).getTime() : new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime());
    const g = async (sql, p) => { try { const [[r]] = await pool.query(sql, p); return num(Object.values(r)[0]); } catch (e) { return 0; } };
    const s = start ? new Date(start) : new Date(0);
    const depInr = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND currency<>'USDT' AND settled_at>=?", [s]);
    const depUsdt = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND currency='USDT' AND settled_at>=?", [s]);
    const comInr = await g("SELECT COALESCE(SUM(commission),0) c FROM referral_commissions WHERE currency<>'USDT' AND created_at>=?", [start]);
    const comUsdt = await g("SELECT COALESCE(SUM(commission),0) c FROM referral_commissions WHERE currency='USDT' AND created_at>=?", [start]);
    const wdStat = "LOWER(status) IN ('approved','completed','paid')";
    const wdInr = await g(`SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE ${wdStat} AND currency<>'USDT' AND created_at>=?`, [start]);
    const wdUsdt = await g(`SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE ${wdStat} AND currency='USDT' AND created_at>=?`, [start]);
    // Salary has no created_at column (previously this query always threw and
    // silently reported 0) — paid_at (ms epoch) is the payout timestamp.
    const salInr = await g("SELECT COALESCE(SUM(salary),0) c FROM agent_salary_history WHERE currency<>'USDT' AND paid_at>=?", [start]);
    const salUsdt = await g("SELECT COALESCE(SUM(salary),0) c FROM agent_salary_history WHERE currency='USDT' AND paid_at>=?", [start]);
    // ---- Traceable breakdown (§8): every figure comes straight from ledger
    // rows; confirmed test records are deleted by the authorized cleanup, never
    // silently included or hidden here.
    const depRupayx = await g("SELECT COALESCE(SUM(package_amount),0) c FROM payments WHERE status='settled' AND gateway_reference='rupayx' AND currency<>'USDT' AND settled_at>=?", [s]);
    const paySettledCnt = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='settled' AND settled_at>=?", [s]);
    const payPendingCnt = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='pending' AND created_at>=?", [start]);
    const payFailedCnt = await g("SELECT COUNT(*) c FROM payments WHERE LOWER(status)='failed' AND created_at>=?", [start]);
    const wdPendingCnt = await g("SELECT COUNT(*) c FROM withdrawals WHERE LOWER(status)='pending' AND created_at>=?", [start]);
    const wdPendingAmt = await g("SELECT COALESCE(SUM(amount),0) c FROM withdrawals WHERE LOWER(status)='pending' AND created_at>=?", [start]);
    const wdPaidCnt = await g(`SELECT COUNT(*) c FROM withdrawals WHERE ${wdStat} AND created_at>=?`, [start]);
    res.json({ success: true, data: {
      range, start,
      deposits: { inr: depInr, usdt: depUsdt },
      commissionsPaid: { inr: comInr, usdt: comUsdt },
      withdrawalsPaid: { inr: wdInr, usdt: wdUsdt },
      salaryPaid: { inr: salInr, usdt: salUsdt },
      netInr: Number((depInr - comInr - wdInr - salInr).toFixed(2)),
      netUsdt: Number((depUsdt - comUsdt - wdUsdt - salUsdt).toFixed(4)),
      // Traceable sub-totals (§8).
      ruPayXVerifiedDeposits: { inr: depRupayx },
      payments: {
        settled: { count: paySettledCnt },
        pending: { count: payPendingCnt },
        failed: { count: payFailedCnt }
      },
      withdrawalsPending: { count: wdPendingCnt, inr: wdPendingAmt },
      payoutsCompleted: { count: wdPaidCnt },
      definitions: {
        deposits: 'Sum of payments.package_amount where status=settled (credited deposits). Collected FUNDS — not profit.',
        ruPayXVerifiedDeposits: 'Settled payments whose gateway_reference=rupayx (gateway-verified collection) — a subset of deposits.',
        commissionsPaid: 'Sum of referral_commissions.commission in range (paid to referrers under existing rules).',
        withdrawalsPaid: 'Sum of withdrawals.amount with status approved/completed/paid (money that left the platform).',
        withdrawalsPending: 'Withdrawal REQUESTS still pending — not yet paid, never counted as payouts.',
        payments: 'Lifecycle counts straight from the payments table: settled / pending / failed.',
        netInr: 'Deposits - commissions - withdrawal payouts - agent salary (same range). Cash-flow view, not accounting profit.',
        testRecords: 'Confirmed test/demo rows are permanently removed by the authorized cleanup (audit-logged) and are never part of these totals.'
      },
      note: 'Net = settled deposits - commissions credited - approved withdrawal payouts - agent salary paid. Deposits are collected funds, NOT company profit. USDT shown separately (not converted).'
    } });
  } catch (e) { res.status(500).json({ error: e.message || 'P&L failed.' }); }
});
// -----------------------------------------------------------------------------
// DATA RETENTION REPORT — dry-run counts only, NOTHING is ever deleted here
// -----------------------------------------------------------------------------
app.get("/api/admin/retention-report", requireMainAdmin, async (req, res) => {
  try {
    const day = 86400000, now = Date.now();
    const report = {};
    const countEpoch = async (t, col) => { const o = {}; for (const d of [30, 90, 180]) { try { const [[r]] = await pool.query(`SELECT COUNT(*) c FROM \`${t}\` WHERE \`${col}\`<?`, [now - d * day]); o[`olderThan${d}d`] = num(r.c); } catch (e) { o[`olderThan${d}d`] = -1; } } return o; };
    const countDate = async t => { const o = {}; for (const d of [30, 90, 180]) { try { const [[r]] = await pool.query(`SELECT COUNT(*) c FROM \`${t}\` WHERE \`created_at\`<?`, [new Date(now - d * day)]); o[`olderThan${d}d`] = num(r.c); } catch (e) { o[`olderThan${d}d`] = -1; } } return o; };
    report.payments = await countDate('payments');
    report.withdrawals = await countEpoch('withdrawals', 'created_at');
    report.referral_commissions = await countEpoch('referral_commissions', 'created_at');
    report.deposit_requests = await countEpoch('deposit_requests', 'created_at');
    report.manual_deposits = await countEpoch('manual_deposits', 'created_at');
    report.audit_ledger = await countDate('admin_action_ledger_v2');
    res.json({ success: true, data: { report, note: 'Dry-run report only. Koi record delete nahi hota. Deletion policy owner approval ke saath alag se lagu hoga.' } });
  } catch (e) { res.status(500).json({ error: e.message || 'Retention report failed.' }); }
});
// -----------------------------------------------------------------------------
// AUTH / LOGIN RETENTION (§5) — Main Admin only. Reports counts (never any
// hash, token, OTP or session value) and cleans ONLY clearly expired records:
//   - auth_sessions expired more than 24h ago
//   - password_reset_tokens (OTPs) expired more than 24h ago
// Active sessions, valid OTPs, audit history and fraud-relevant rows are never
// touched; demo-only auth rows are handled exclusively by the Demo Reset
// Center's registry-marked "users" scope (reliable ownership, never guessed).
// Cleanup requires confirm:"CLEAN"; without it the call is a dry-run preview.
// -----------------------------------------------------------------------------
async function authRetentionCounts() {
  const now = Date.now(), cut = now - 86400000;
  const out = { at: now };
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM auth_sessions'); out.sessionsTotal = num(r.c); } catch (e) { out.sessionsTotal = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM auth_sessions WHERE expires_at > ?', [now]); out.sessionsActive = num(r.c); } catch (e) { out.sessionsActive = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM auth_sessions WHERE expires_at < ?', [cut]); out.sessionsExpiredCleanable = num(r.c); } catch (e) { out.sessionsExpiredCleanable = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM password_reset_tokens'); out.otpsTotal = num(r.c); } catch (e) { out.otpsTotal = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM password_reset_tokens WHERE expires_at > ?', [now]); out.otpsPending = num(r.c); } catch (e) { out.otpsPending = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM password_reset_tokens WHERE expires_at < ?', [cut]); out.otpsExpiredCleanable = num(r.c); } catch (e) { out.otpsExpiredCleanable = -1; }
  try { const [[r]] = await pool.query('SELECT COUNT(*) c FROM demo_users'); out.markedDemoAuthOwners = num(r.c); } catch (e) { out.markedDemoAuthOwners = -1; }
  return out;
}

app.get("/api/admin/auth-retention", requireMainAdmin, async (req, res) => {
  try {
    res.json({ success: true, data: await authRetentionCounts(),
      note: 'Counts only — no session tokens, password hashes or OTP values are ever returned. Cleanup deletes ONLY records expired more than 24 hours ago and needs confirm:"CLEAN".' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/admin/auth-retention", requireMainAdmin, async (req, res) => {
  try {
    const report = await authRetentionCounts();
    const dryRun = String((req.body && req.body.confirm) || '') !== 'CLEAN';
    if (dryRun) {
      return res.json({ success: true, dryRun: true, data: report,
        note: 'Dry run — nothing deleted. Send confirm:"CLEAN" to remove only the *Cleanable counts above.' });
    }
    const now = Date.now(), cut = now - 86400000;
    let sessionsDeleted = 0, otpsDeleted = 0;
    try { const [r] = await pool.query('DELETE FROM auth_sessions WHERE expires_at < ?', [cut]); sessionsDeleted = num(r.affectedRows); } catch (e) {}
    try { const [r] = await pool.query('DELETE FROM password_reset_tokens WHERE expires_at < ?', [cut]); otpsDeleted = num(r.affectedRows); } catch (e) {}
    const after = await authRetentionCounts();
    await logAdminAction({
      adminUid: String((req.auth && req.auth.user && (req.auth.user.uid || req.auth.user.custom_uid)) || 'unknown'),
      action: 'auth_retention_cleaned',
      metadata: { environment: DEMO_RESET_ENV(), sessionsDeleted, otpsDeleted, before: report, after }
    });
    res.json({ success: true, dryRun: false, sessionsDeleted, otpsDeleted, data: after });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------------
// BACKUP & RECOVERY (Main Admin only) — mysqldump to ./backups + sha256 integrity
// Restore always targets a SCRATCH database first; production restore is a
// documented manual step (see recovery instructions in the Admin Panel).
// -----------------------------------------------------------------------------
const DB_NAME = process.env.DB_NAME || 'earningpay_local';
function mysqlCliArgs(extra) {
  return ['--host=' + (process.env.DB_HOST || '127.0.0.1'), '--port=' + String(process.env.DB_PORT || 3306),
    '--user=' + (process.env.DB_USER || 'root'), '--single-transaction', '--routines', '--triggers', '--no-tablespaces'].concat(extra || []);
}
function mysqlImportArgs(extra) {
  return ['--host=' + (process.env.DB_HOST || '127.0.0.1'), '--port=' + String(process.env.DB_PORT || 3306),
    '--user=' + (process.env.DB_USER || 'root')].concat(extra || []);
}
function mysqlCliEnv() { const env = Object.assign({}, process.env); if (process.env.DB_PASSWORD) env.MYSQL_PWD = String(process.env.DB_PASSWORD); return env; }
function sha256File(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
async function createBackup(adminUid, source) {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const name = `earningpay_${DB_NAME}_${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
  const tmpSql = path.join(BACKUP_DIR, name);
  const gz = tmpSql + '.gz';
  await new Promise((resolve, reject) => execFile('mysqldump', mysqlCliArgs(['--result-file=' + tmpSql, DB_NAME]), { maxBuffer: 256 * 1024 * 1024 }, (e, so, se) => e ? reject(new Error(se || e.message)) : resolve()));
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(tmpSql)));
  fs.unlinkSync(tmpSql);
  const hash = sha256File(gz);
  fs.writeFileSync(gz + '.sha256', hash);
  await logAdminAction({ adminUid, action: 'backup_create', entity: 'backup', entityId: path.basename(gz), amount: 0, currency: 'INR', referenceId: hash.slice(0, 16), before: '{}', after: JSON.stringify({ file: path.basename(gz) }), status: 'success' }).catch(() => {});
  // Retention: keep the newest N backups only (default 14).
  // Sort by mtime (oldest first), NEVER by filename: the filename embeds
  // DB_NAME, so a backup created for earningpay_local sorts lexicographically
  // BEFORE older earningpay_local-/earningpay_test_ files and the old
  // filename sort deleted the just-created backup (then statSync threw ENOENT).
  // The file we just wrote is also explicitly exempted from eviction.
  let keep = 14;
  try { const opt = await paymentOption('auto_backup'); keep = Math.max(1, num(opt && opt.config && opt.config.keep) || 14); } catch (e) {}
  try {
    const cur = path.basename(gz);
    // Retention is scoped to THIS database's own backups. The shared backups/
    // directory also holds dumps of every other database (the isolated test DB
    // earns ~13 dumps per regression battery); counting/evicting those pushed
    // real production recovery points out of the keep-window and deleted them.
    const mine = (f) => f.endsWith('.sql.gz') && f !== cur && f.startsWith(`earningpay_${DB_NAME}_`);
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(mine)
      .map(f => ({ f, m: (() => { try { return fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs; } catch (e) { return 0; } })() }))
      .sort((a, b) => a.m - b.m)
      .map(x => x.f);
    // Evict oldest-first until total (this file + kept others) <= keep.
    while (files.length + 1 > keep) { const old = files.shift(); if (!old) break; try { fs.unlinkSync(path.join(BACKUP_DIR, old)); fs.unlinkSync(path.join(BACKUP_DIR, old + '.sha256')); } catch (e) {} }
  } catch (e) {}
  return { file: path.basename(gz), sha256: hash, bytes: fs.statSync(gz).size };
}
app.get("/api/admin/backups", requireMainAdmin, async (req, res) => {
  try {
    // Newest-first by mtime (not filename) so the panel lists the real latest backup.
    const files = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR)
      .filter(f => f.endsWith('.sql.gz'))
      .map(f => ({ f, m: (() => { try { return fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs; } catch (e) { return 0; } })() }))
      .sort((a, b) => b.m - a.m).map(x => x.f) : [];
    const list = files.map(f => { const st = fs.statSync(path.join(BACKUP_DIR, f)); let hash = ''; try { hash = fs.readFileSync(path.join(BACKUP_DIR, f + '.sha256'), 'utf8').trim(); } catch (e) {} return { file: f, bytes: st.size, createdAt: Math.round(st.mtimeMs), sha256: hash }; });
    let keep = 14; try { const opt = await paymentOption('auto_backup'); keep = Math.max(1, num(opt && opt.config && opt.config.keep) || 14); } catch (e) {}
    const auto = await systemToggleEnabled('auto_backup');
    res.json({ success: true, data: { backups: list, retentionKeep: keep, autoBackup: auto, dir: 'backups/' } });
  } catch (e) { res.status(500).json({ error: e.message || 'Backup list failed.' }); }
});
app.post("/api/admin/backups/create", requireMainAdmin, async (req, res) => {
  try {
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const out = await createBackup(adminUid, 'manual');
    res.json({ success: true, data: out });
  } catch (e) { res.status(500).json({ error: 'Backup failed: ' + (e.message || e) }); }
});
function importDumpToScratch(file, scratchDb) {
  return new Promise(async (resolve, reject) => {
    try {
      await pool.query(`DROP DATABASE IF EXISTS \`${scratchDb}\``);
      await pool.query(`CREATE DATABASE \`${scratchDb}\` CHARACTER SET utf8mb4`);
      const child = spawn('mysql', mysqlImportArgs([scratchDb]), { env: mysqlCliEnv() });
      const gz = fs.createReadStream(path.join(BACKUP_DIR, file));
      const unzip = zlib.createGunzip();
      let errBuf = '';
      child.stderr.on('data', d => { errBuf += String(d).slice(0, 500); });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(errBuf || ('mysql exited ' + code))));
      // Guard every stream: an early mysql exit must reject, never crash the server.
      gz.on('error', e => { try { child.kill('SIGKILL'); } catch (e2) {} reject(e); });
      unzip.on('error', e => { try { child.kill('SIGKILL'); } catch (e2) {} reject(e); });
      child.stdin.on('error', () => {});
      gz.pipe(unzip).pipe(child.stdin);
    } catch (e) { reject(e); }
  });
}
const SAFE_BACKUP_FILE = f => /^[\w.-]+\.sql\.gz$/.test(String(f || ''));
const SCRATCH_DB = 'earningpay_restore_check';

// Registered for the module-scope demo-reset RUN endpoint (scope-safe access
// to the helpers above). Behaviour identical to calling them inline.
userResetBackupFn = createBackup; // Reset User Data endpoint (module scope) backup hook
demoResetVerifiedBackup = async (adminUid, envName) => {
  const b = await createBackup(adminUid, envName);
  const gzFull = path.join(BACKUP_DIR, b.file);
  const actual = sha256File(gzFull);
  if (!b.sha256 || actual !== b.sha256) throw new Error('backup checksum mismatch');
  await importDumpToScratch(b.file, SCRATCH_DB);
  b.verified = true;
  return b;
};

app.post("/api/admin/backups/verify", requireMainAdmin, async (req, res) => {
  try {
    const file = String(req.body?.file || '');
    if (!SAFE_BACKUP_FILE(file)) return res.status(400).json({ error: 'Invalid backup file name.' });
    const full = path.join(BACKUP_DIR, file);
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Backup not found.' });
    let expected = ''; try { expected = fs.readFileSync(full + '.sha256', 'utf8').trim(); } catch (e) {}
    const actual = sha256File(full);
    const checksumOk = !!expected && expected === actual;
    let importOk = false, counts = {}, error = '';
    try {
      await importDumpToScratch(file, SCRATCH_DB);
      importOk = true;
      const conn = await mysql.createConnection({
        host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
        database: SCRATCH_DB, decimalNumbers: true
      });
      for (const t of ['users', 'payments', 'withdrawals', 'referral_commissions']) { try { const [[r]] = await conn.query(`SELECT COUNT(*) c FROM \`${t}\``); counts[t] = num(r.c); } catch (e) { counts[t] = -1; } }
      await conn.end();
      const src = {};
      for (const t of Object.keys(counts)) { try { const [[r]] = await pool.query(`SELECT COUNT(*) c FROM \`${t}\``); src[t] = num(r.c); } catch (e) { src[t] = -1; } }
      counts.source = src;
    } catch (e) { error = String(e.message || e).slice(0, 300); }
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'backup_verify', entity: 'backup', entityId: file, amount: 0, currency: 'INR', referenceId: actual.slice(0, 16), before: '{}', after: JSON.stringify({ checksumOk, importOk }), status: checksumOk && importOk ? 'success' : 'failed' }).catch(() => {});
    res.json({ success: true, data: { file, checksumOk, importOk, counts, error, integrity: checksumOk && importOk } });
  } catch (e) { res.status(500).json({ error: e.message || 'Verify failed.' }); }
});
app.post("/api/admin/backups/restore", requireMainAdmin, async (req, res) => {
  try {
    const file = String(req.body?.file || '');
    if (!SAFE_BACKUP_FILE(file)) return res.status(400).json({ error: 'Invalid backup file name.' });
    if (String(req.body?.confirm || '') !== 'RESTORE') return res.status(400).json({ error: "Type RESTORE in the confirm field to restore into the scratch database." });
    const full = path.join(BACKUP_DIR, file);
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Backup not found.' });
    await importDumpToScratch(file, SCRATCH_DB);
    const counts = {};
    const conn = await mysql.createConnection({
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
      database: SCRATCH_DB, decimalNumbers: true
    });
    const [[tcount]] = await conn.query('SELECT COUNT(*) c FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [SCRATCH_DB]);
    for (const t of ['users', 'payments', 'withdrawals', 'referral_commissions', 'manual_deposits']) { try { const [[r]] = await conn.query(`SELECT COUNT(*) c FROM \`${t}\``); counts[t] = num(r.c); } catch (e) { counts[t] = -1; } }
    await conn.end();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'backup_restore_scratch', entity: 'backup', entityId: file, amount: 0, currency: 'INR', referenceId: SCRATCH_DB, before: '{}', after: JSON.stringify(counts), status: 'success' }).catch(() => {});
    res.json({ success: true, data: { file, restoredInto: SCRATCH_DB, tables: num(tcount.c), counts,
      note: 'Restore SCRATCH database me hua — production DB (earningpay_local) ko kabhi overwrite nahi kiya. Production recovery ke liye Backups tab ki recovery instructions dekhein.' } });
  } catch (e) { res.status(500).json({ error: 'Restore failed: ' + (e.message || e) }); }
});
app.get("/api/admin/backups/download", requireMainAdmin, async (req, res) => {
  try {
    const file = String(req.query?.file || '');
    if (!SAFE_BACKUP_FILE(file)) return res.status(400).json({ error: 'Invalid backup file name.' });
    const full = path.join(BACKUP_DIR, file);
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Backup not found.' });
    res.download(full);
  } catch (e) { res.status(500).json({ error: e.message || 'Download failed.' }); }
});

// -----------------------------------------------------------------------------
// PHASE 3 — FOUNDER MANAGEMENT (U044), SUPPORT TICKET QUEUE (U046),
// LEGAL/Policy CONTENT (U055), DASHBOARD CUSTOMIZATION (U073).
// Non-destructive CREATE TABLE IF NOT EXISTS migrations. Configuration
// mutations are Main Admin only (server-side), the support queue is operable
// by any active admin role, and every mutation is audit-logged.
// -----------------------------------------------------------------------------
async function ensureFoundersTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS founders (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    name VARCHAR(120) NOT NULL,
    local_name VARCHAR(120) NOT NULL DEFAULT '',
    role_title VARCHAR(160) NOT NULL DEFAULT '',
    country VARCHAR(80) NOT NULL DEFAULT '',
    flag VARCHAR(8) NOT NULL DEFAULT '',
    anchor_id VARCHAR(80) NOT NULL DEFAULT '',
    photo_url VARCHAR(500) NOT NULL DEFAULT '',
    sort_order INT NOT NULL DEFAULT 0,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY idx_founders_active (active, sort_order)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

// The six founders the Team page already displays, seeded ONCE so the admin
// edits the same real names/roles the website shows (photos stay in the page's
// own markup — the table never rewrites the website design).
const DEFAULT_FOUNDERS = [
  { name: 'Kenji Sato', localName: 'ケンジ・サトウ', role: 'Co-Founder & CEO', country: 'Japan', flag: '🇯🇵', anchor: 'japan-founder' },
  { name: 'Ahmed Al Mansoori', localName: 'أحمد المنصوري', role: 'Co-Founder & CEO', country: 'Dubai', flag: '🇦🇪', anchor: 'uae-founder' },
  { name: 'Henry', localName: 'हेनरी', role: 'Co-Founder & CEO', country: 'India', flag: '🇮🇳', anchor: 'india-founder' },
  { name: 'Hoi Ching', localName: '海晴', role: 'Co-Founder & CEO', country: 'Hong Kong', flag: '🇭🇰', anchor: 'hong-kong-founder' },
  { name: 'Prem Subba', localName: 'ཕྲེམ་སུབ་པ་', role: 'Co-Founder & CEO', country: 'Bhutan', flag: '🇧🇹', anchor: 'bhutan-founder' },
  { name: 'Dr. Anmol Gaur', localName: 'डा. अनमोल गौर', role: 'Co-Founder & CEO', country: 'Nepal', flag: '🇳🇵', anchor: 'nepal-founder' }
];
async function seedFoundersOnce() {
  try {
    // Idempotent: seed only while the table is empty (a count check, not a
    // process flag, so a restore or cleanup re-seeds on the next read).
    const [[fc]] = await pool.query('SELECT COUNT(*) c FROM founders');
    if (Number(fc.c)) return;
    const now = Date.now();
    for (let i = 0; i < DEFAULT_FOUNDERS.length; i++) {
      const f = DEFAULT_FOUNDERS[i];
      await pool.query(
        'INSERT INTO founders (name, local_name, role_title, country, flag, anchor_id, photo_url, sort_order, active, created_at, updated_at) VALUES (?,?,?,?,?,?,\'\',?,1,?,?)',
        [f.name, f.localName, f.role, f.country, f.flag, f.anchor, i, now, now]
      );
    }
  } catch (e) { console.error('founder seed:', e.message || e); }
}

// Public read for the Team page (same rows the Admin Panel edits).
app.get('/api/founders', async (req, res) => {
  try {
    await ensureFoundersTable();
    await seedFoundersOnce();
    const [rows] = await pool.query(
      'SELECT id, name, local_name, role_title, country, flag, anchor_id, photo_url, sort_order FROM founders WHERE active=1 ORDER BY sort_order ASC, id ASC LIMIT 60');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Founders unavailable.' }); }
});

app.get('/api/admin/founders', requireAdmin, async (req, res) => {
  try {
    await ensureFoundersTable();
    await seedFoundersOnce();
    const [rows] = await pool.query('SELECT * FROM founders ORDER BY sort_order ASC, id ASC LIMIT 100');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Founders unavailable.' }); }
});

app.post('/api/admin/founders/save', requireMainAdmin, async (req, res) => {
  try {
    await ensureFoundersTable();
    const id = Number(req.body?.id) || 0;
    const name = String(req.body?.name || '').trim().slice(0, 120);
    const localName = String(req.body?.localName || '').trim().slice(0, 120);
    const role = String(req.body?.role || '').trim().slice(0, 160);
    const country = String(req.body?.country || '').trim().slice(0, 80);
    const flag = String(req.body?.flag || '').trim().slice(0, 8);
    const photoUrl = String(req.body?.photoUrl || '').trim().slice(0, 500);
    const sortOrder = Math.min(Math.max(Number(req.body?.sortOrder) || 0, 0), 999);
    const active = req.body?.active === undefined ? 1 : (req.body.active ? 1 : 0);
    if (!name) return res.status(400).json({ error: 'Founder name is required.' });
    if (photoUrl && !/^(https?:\/\/|data:image\/)/.test(photoUrl)) {
      return res.status(400).json({ error: 'Photo must be an https:// link or an embedded image.' });
    }
    const now = Date.now();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    let founderId = id;
    if (id) {
      const [u] = await pool.query(
        'UPDATE founders SET name=?, local_name=?, role_title=?, country=?, flag=?, photo_url=?, sort_order=?, active=?, updated_at=? WHERE id=?',
        [name, localName, role, country, flag, photoUrl, sortOrder, active, now, id]);
      if (!u.affectedRows) return res.status(404).json({ error: 'Founder not found.' });
    } else {
      const [ins] = await pool.query(
        'INSERT INTO founders (name, local_name, role_title, country, flag, anchor_id, photo_url, sort_order, active, created_at, updated_at) VALUES (?,?,?,?,?,?,\'\',?,?,?,?)',
        [name, localName, role, country, flag, photoUrl, sortOrder, active, now, now]);
      founderId = ins.insertId;
    }
    await logAdminAction({ adminUid, action: 'founder_saved', referenceId: String(founderId), metadata: { founderId, name, country, active, sortOrder } });
    res.json({ success: true, id: founderId });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to save founder.' }); }
});

app.post('/api/admin/founders/delete', requireMainAdmin, async (req, res) => {
  try {
    await ensureFoundersTable();
    const id = Number(req.body?.id) || 0;
    if (!id) return res.status(400).json({ error: 'Founder ID is required.' });
    const [u] = await pool.query('DELETE FROM founders WHERE id=?', [id]);
    if (!u.affectedRows) return res.status(404).json({ error: 'Founder not found.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'founder_deleted', referenceId: String(id), metadata: { founderId: id } });
    res.json({ success: true, deleted: u.affectedRows });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to delete founder.' }); }
});

// -----------------------------------------------------------------------------
// SUPPORT TICKETS — users open tickets from the website/app; any active admin
// role reads and replies from the Admin Panel Support tab. Tickets never touch
// balances or ledger tables.
// -----------------------------------------------------------------------------
async function ensureSupportTicketsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS support_tickets (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    ticket_id VARCHAR(40) NOT NULL,
    uid VARCHAR(255) NOT NULL,
    name VARCHAR(160) NOT NULL DEFAULT '',
    email VARCHAR(190) NOT NULL DEFAULT '',
    category VARCHAR(60) NOT NULL DEFAULT 'general',
    subject VARCHAR(200) NOT NULL,
    message TEXT NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'open',
    admin_reply TEXT,
    replied_by VARCHAR(255) DEFAULT NULL,
    replied_at BIGINT DEFAULT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uniq_ticket_id (ticket_id),
    KEY idx_tickets_uid (uid),
    KEY idx_tickets_status (status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
const TICKET_CATEGORIES = ['general', 'deposit', 'withdrawal', 'referral', 'agent', 'other'];
const TICKET_STATUSES = ['open', 'pending', 'resolved', 'closed'];

app.post('/api/support/tickets', requireAuth, async (req, res) => {
  try {
    await ensureSupportTicketsTable();
    const subject = String(req.body?.subject || '').trim().slice(0, 200);
    const message = String(req.body?.message || '').trim().slice(0, 4000);
    const category = String(req.body?.category || 'general').trim().toLowerCase();
    if (subject.length < 5) return res.status(400).json({ error: 'Subject must be at least 5 characters.' });
    if (message.length < 10) return res.status(400).json({ error: 'Message must be at least 10 characters.' });
    if (!TICKET_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Unknown ticket category.' });
    const user = req.auth.user;
    const uid = String(user.uid || user.custom_uid || user.id || '');
    const [[openCount]] = await pool.query(
      "SELECT COUNT(*) c FROM support_tickets WHERE uid=? AND status IN ('open','pending')", [uid]);
    if (Number(openCount.c) >= 20) return res.status(429).json({ error: 'You already have 20 open tickets. Please wait for a reply.' });
    const now = Date.now();
    const ticketId = 'EP-T-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    await pool.query(
      'INSERT INTO support_tickets (ticket_id, uid, name, email, category, subject, message, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [ticketId, uid, String(user.name || '').slice(0, 160), String(user.email || '').slice(0, 190), category, subject, message, 'open', now, now]);
    res.json({ success: true, ticketId });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to create ticket.' }); }
});

app.get('/api/support/tickets', requireAuth, async (req, res) => {
  try {
    await ensureSupportTicketsTable();
    const user = req.auth.user;
    const uid = String(user.uid || user.custom_uid || user.id || '');
    const [rows] = await pool.query(
      'SELECT ticket_id, category, subject, message, status, admin_reply, replied_at, created_at, updated_at FROM support_tickets WHERE uid=? ORDER BY id DESC LIMIT 50', [uid]);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Tickets unavailable.' }); }
});

app.get('/api/admin/support/tickets', requireAdmin, async (req, res) => {
  try {
    await ensureSupportTicketsTable();
    const status = String(req.query?.status || '').trim().toLowerCase();
    const limit = Math.min(Math.max(Number(req.query?.limit) || 300, 1), 1000);
    let sql = 'SELECT * FROM support_tickets';
    const params = [];
    if (status) {
      if (!TICKET_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown ticket status.' });
      sql += ' WHERE status=?';
      params.push(status);
    }
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);
    const [rows] = await pool.query(sql, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Tickets unavailable.' }); }
});

app.post('/api/admin/support/tickets/reply', requireAdmin, async (req, res) => {
  try {
    await ensureSupportTicketsTable();
    const id = Number(req.body?.id) || 0;
    const reply = String(req.body?.reply || '').trim().slice(0, 4000);
    const status = String(req.body?.status || 'resolved').trim().toLowerCase();
    if (!id) return res.status(400).json({ error: 'Ticket ID is required.' });
    if (!reply) return res.status(400).json({ error: 'Reply text is required.' });
    if (!TICKET_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown ticket status.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const now = Date.now();
    const [u] = await pool.query(
      'UPDATE support_tickets SET admin_reply=?, status=?, replied_by=?, replied_at=?, updated_at=? WHERE id=?',
      [reply, status, adminUid, now, now, id]);
    if (!u.affectedRows) return res.status(404).json({ error: 'Ticket not found.' });
    await logAdminAction({ adminUid, action: 'support_ticket_replied', referenceId: String(id), metadata: { ticketId: id, status, adminRole: req.auth.adminRole || 'main' } });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to reply to ticket.' }); }
});

// -----------------------------------------------------------------------------
// -----------------------------------------------------------------------------
// BRAND THEME — owner-configurable brand colors (U019/U043 completion).
// Saved in `brand_theme`, served read-only to the website + applied by the
// Admin Panel. Only #RRGGBB hex values are accepted, so no code execution can
// enter through theme settings; invalid/missing rows fall back to the official
// EarningPay palette defaults served above.
// -----------------------------------------------------------------------------
async function ensureBrandThemeTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS brand_theme (
    id TINYINT NOT NULL PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(128) DEFAULT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
const BRAND_THEME_DEFAULTS = { primary: '#D4AF37', secondary: '#F3E5AB', tertiary: '#996515', panelAccent: '#2196FF', panelHighlight: '#A855F7' };
const BRAND_THEME_KEYS = Object.keys(BRAND_THEME_DEFAULTS);
const BRAND_HEX6 = /^#[0-9a-fA-F]{6}$/;
function brandHexToRgb(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  return ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
}

// ---------------------------------------------------------------------------
// THEME STUDIO — complete coordinated design systems (not just color dots).
// Each preset defines the WHOLE look: page background, surfaces/cards, brand
// accents, headings/body/muted text, borders, gradients, status colors, glow
// and Admin Panel accents. The official EarningPay gold/black palette is the
// safe default and the Reset target. Saved configs keep the 5 legacy
// top-level keys in sync so existing pages/app loaders work unchanged.
// ---------------------------------------------------------------------------
const BRAND_COLOR_KEYS = ['primary', 'secondary', 'tertiary', 'bg', 'surface', 'card', 'text', 'textMuted', 'textSoft', 'border', 'success', 'warning', 'error', 'gradientFrom', 'gradientTo', 'glow', 'panelAccent', 'panelHighlight'];
const BRAND_THEME_OFFICIAL = {
  primary: '#D4AF37', secondary: '#F3E5AB', tertiary: '#996515',
  bg: '#0A0A0A', surface: '#121212', card: '#191919',
  text: '#E2E8F0', textMuted: '#8C8C8C', textSoft: '#C8C8C8',
  border: '#2A2417', success: '#28A745', warning: '#F59E0B', error: '#DC3545',
  gradientFrom: '#D4AF37', gradientTo: '#996515', glow: '#D4AF37',
  panelAccent: '#2196FF', panelHighlight: '#A855F7'
};
const BRAND_ANIM_DEFAULTS = { enabled: true, intensity: 'balanced', speed: 'normal', cardHover: true, buttonHover: true, pageTransitions: true, glow: true, navTransitions: true, effects: [] };
const BRAND_ANIM_BOOL_KEYS = ['enabled', 'cardHover', 'buttonHover', 'pageTransitions', 'glow', 'navTransitions'];
const BRAND_ANIM_INTENSITIES = ['subtle', 'balanced', 'dynamic'];
const BRAND_ANIM_SPEEDS = ['slow', 'normal', 'fast'];

// The original six EarningPay themes are kept verbatim as curated specs.
const CURATED_THEME_PRESETS = [
  {
    id: 'midnight-navy', name: 'Midnight Navy',
    description: 'Deep navy canvas with electric-blue actions and soft-white type — clean fintech energy.',
    colors: { primary: '#2E8BFF', secondary: '#EAF2FF', tertiary: '#1C5FD6', bg: '#070E22', surface: '#0C1735', card: '#0F1E45', text: '#EAF2FF', textMuted: '#93A7CF', textSoft: '#C3D3EE', border: '#1B3061', success: '#22C55E', warning: '#F59E0B', error: '#EF4444', gradientFrom: '#2E8BFF', gradientTo: '#0EA5E9', glow: '#2E8BFF', panelAccent: '#2E8BFF', panelHighlight: '#7C6CFF' }
  },
  {
    id: 'luxury-gold', name: 'Luxury Gold',
    description: 'Premium black with metallic gold and warm-white detailing — the EarningPay signature look.',
    colors: { primary: '#D4AF37', secondary: '#F7EFD8', tertiary: '#996515', bg: '#0B0B0C', surface: '#141416', card: '#1A1A1D', text: '#F5EFE0', textMuted: '#A99A78', textSoft: '#D9CDAE', border: '#2E2A1F', success: '#22C55E', warning: '#EAB308', error: '#EF4444', gradientFrom: '#E8C96A', gradientTo: '#996515', glow: '#D4AF37', panelAccent: '#E8C96A', panelHighlight: '#D4AF37' }
  },
  {
    id: 'royal-purple', name: 'Royal Purple',
    description: 'Midnight blue base with royal-purple gradients and electric-blue highlights — bold and regal.',
    colors: { primary: '#8B5CF6', secondary: '#38BDF8', tertiary: '#6D28D9', bg: '#0A1029', surface: '#131C46', card: '#1A2557', text: '#E9ECFF', textMuted: '#9BA3C9', textSoft: '#C9CFF0', border: '#26306B', success: '#22C55E', warning: '#F59E0B', error: '#F87171', gradientFrom: '#8B5CF6', gradientTo: '#38BDF8', glow: '#8B5CF6', panelAccent: '#8B5CF6', panelHighlight: '#38BDF8' }
  },
  {
    id: 'emerald-elite', name: 'Emerald Elite',
    description: 'Deep charcoal with emerald-green actions and soft-silver text — calm, confident, premium.',
    colors: { primary: '#10B981', secondary: '#D5DEDA', tertiary: '#047857', bg: '#0D1210', surface: '#131A17', card: '#18221E', text: '#E6EFEA', textMuted: '#8FA398', textSoft: '#BFCDC5', border: '#223029', success: '#34D399', warning: '#FBBF24', error: '#F87171', gradientFrom: '#10B981', gradientTo: '#34D399', glow: '#10B981', panelAccent: '#10B981', panelHighlight: '#94A3B8' }
  },
  {
    id: 'graphite-silver', name: 'Graphite Silver',
    description: 'Graphite black with metallic-silver accents and cool-white text — modern and minimal.',
    colors: { primary: '#C0C6D0', secondary: '#F2F4F8', tertiary: '#7A8290', bg: '#101012', surface: '#17171A', card: '#1D1D21', text: '#F2F4F8', textMuted: '#9AA1AC', textSoft: '#C6CBD4', border: '#2A2B30', success: '#34D399', warning: '#FBBF24', error: '#F87171', gradientFrom: '#C0C6D0', gradientTo: '#8E95A3', glow: '#C0C6D0', panelAccent: '#C0C6D0', panelHighlight: '#8E95A3' }
  },
  {
    id: 'burgundy-luxe', name: 'Burgundy Luxe',
    description: 'Deep burgundy with champagne-gold accents and ivory text — rich, boutique, warm.',
    colors: { primary: '#9B2C3B', secondary: '#E8C98A', tertiary: '#6B1F2A', bg: '#190B10', surface: '#23111A', card: '#2B1622', text: '#F6ECE2', textMuted: '#B79A93', textSoft: '#E3CFC2', border: '#3B212C', success: '#34D399', warning: '#FBBF24', error: '#F87171', gradientFrom: '#9B2C3B', gradientTo: '#E8C98A', glow: '#9B2C3B', panelAccent: '#E8C98A', panelHighlight: '#9B2C3B' }
  }
];
const CURATED_THEME_CATEGORIES = { 'midnight-navy': 'business', 'luxury-gold': 'luxury', 'royal-purple': 'dark', 'emerald-elite': 'modern', 'graphite-silver': 'modern', 'burgundy-luxe': 'luxury' };
for (const p of CURATED_THEME_PRESETS) p.category = CURATED_THEME_CATEGORIES[p.id] || 'modern';

// --- Generated library: 100+ DISTINCT, coordinated palettes ----------------
// MAINTAINABLE configuration system: each theme is a compact spec (hue +
// mode + accent pair) expanded into the full 18-color palette by ONE
// derivation function, so every preset is coordinated by construction —
// no hand-copied near-identical cards. 24 colour families x 4 styles + the
// 6 curated themes = 102 complete design systems.
function hslHex(h, s, l) {
  h = ((Math.round(h) % 360) + 360) % 360;
  s = Math.max(0, Math.min(100, s)) / 100;
  l = Math.max(0, Math.min(100, l)) / 100;
  const k = n => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = x => Math.round(255 * x).toString(16).padStart(2, '0');
  return ('#' + to(f(0)) + to(f(8)) + to(f(4))).toUpperCase();
}
const THEME_HUES = [
  [350, 'Crimson'], [15, 'Vermilion'], [30, 'Coral'], [45, 'Amber'], [55, 'Gold'], [60, 'Olive'],
  [75, 'Lime'], [95, 'Forest'], [130, 'Emerald'], [150, 'Jade'], [165, 'Aquamarine'], [185, 'Teal'],
  [200, 'Cerulean'], [215, 'Azure'], [230, 'Cobalt'], [255, 'Sapphire'], [245, 'Indigo'], [268, 'Violet'],
  [282, 'Amethyst'], [297, 'Orchid'],  [315, 'Magenta'], [333, 'Fuchsia'], [342, 'Raspberry'], [38, 'Tangerine']
];
// [styleId, namePrefix, category, dark?, background L, card L, accent L, saturation multiplier]
const THEME_STYLES = [
  ['abyss', 'Abyss', 'dark', true, 5, 10, 70, 0.55],
  ['slate', 'Slate', 'business', true, 9, 15, 66, 0.35],
  ['porcelain', 'Porcelain', 'light', false, 95, 99, 40, 0.75],
  ['ivory', 'Ivory', 'light', false, 97, 99.5, 44, 0.55]
];
const THEME_STYLE_BLURB = {
  abyss: 'ultra-deep background with luminous accents — immersive night mode',
  slate: 'soft charcoal surfaces and calm accents — professional and understated',
  porcelain: 'clean cool-white canvas with crisp accents — bright and airy',
  ivory: 'warm off-white surfaces with gentle accents — soft and welcoming'
};
function deriveThemeColors(dark, hue, bgL, cardL, accentL, satMul, accent2Hue) {
  const sat = Math.max(30, Math.min(92, 62 * satMul));
  if (dark) {
    return {
      primary: hslHex(hue, sat, accentL),
      secondary: hslHex(accent2Hue, sat, 74),
      tertiary: hslHex(hue, sat, Math.max(24, accentL - 30)),
      bg: hslHex(hue, sat * 0.6, bgL),
      surface: hslHex(hue, sat * 0.55, bgL + 3),
      card: hslHex(hue, sat * 0.5, cardL),
      text: hslHex(hue, 22, 93),
      textMuted: hslHex(hue, 18, 66),
      textSoft: hslHex(hue, 24, 80),
      border: hslHex(hue, sat * 0.45, 21),
      success: '#22C55E', warning: '#F59E0B', error: '#EF4444',
      gradientFrom: hslHex(hue, sat, accentL),
      gradientTo: hslHex(accent2Hue, sat, 58),
      glow: hslHex(hue, sat, accentL),
      panelAccent: hslHex(hue, sat, accentL),
      panelHighlight: hslHex(accent2Hue, sat, 62)
    };
  }
  return {
    primary: hslHex(hue, sat, accentL),
    secondary: hslHex(accent2Hue, sat, 46),
    tertiary: hslHex(hue, sat, 27),
    bg: hslHex(hue, 26, bgL),
    surface: hslHex(hue, 34, 99),
    card: hslHex(hue, 40, 99.5),
    text: hslHex(hue, 46, 14),
    textMuted: hslHex(hue, 16, 41),
    textSoft: hslHex(hue, 24, 31),
    border: hslHex(hue, 28, 85),
    success: '#15803D', warning: '#B45309', error: '#DC2626',
    gradientFrom: hslHex(hue, sat, accentL),
    gradientTo: hslHex(accent2Hue, sat, 34),
    glow: hslHex(hue, sat, accentL),
    panelAccent: hslHex(hue, sat, 42),
    panelHighlight: hslHex(accent2Hue, sat, 48)
  };
}
const GENERATED_THEME_PRESETS = [];
for (const [hue, hueName] of THEME_HUES) {
  for (const [styleId, prefix, category, dark, bgL, cardL, accentL, satMul] of THEME_STYLES) {
    const accent2Hue = (hue + 35) % 360;
    GENERATED_THEME_PRESETS.push({
      id: styleId + '-' + hueName.toLowerCase(),
      name: prefix + ' ' + hueName,
      description: hueName + ' ' + (dark ? 'dark' : 'light') + ' design system — ' + THEME_STYLE_BLURB[styleId] + '.',
      category: hueName === 'Gold' ? 'luxury' : category,
      colors: deriveThemeColors(dark, hue, bgL, cardL, accentL, satMul, accent2Hue)
    });
  }
}
const BRAND_THEME_PRESETS = CURATED_THEME_PRESETS.concat(GENERATED_THEME_PRESETS);
function brandPresetById(id) { return BRAND_THEME_PRESETS.find(p => p.id === String(id || '')) || null; }

// ---------------------------------------------------------------------------
// ANIMATION STUDIO — 100+ genuinely distinct effect presets. Every entry is
// REAL CSS (named @keyframes + a scoped rule, or an explicit transition
// spec) aimed at one UI target, so a preset always produces the effect it
// claims. The catalog is the single source of truth: saved effect ids are
// validated against it server-side (arbitrary CSS can never be smuggled in)
// and only the ACTIVE presets' CSS is assembled for the website + panel.
// Durations scale with --ep-fx-mult (speed x intensity) and reduced-motion
// users are killed by the global media guard every page already carries.
// ---------------------------------------------------------------------------
const ANIM_TARGETS = {
  card: '[class*="card"]',
  button: 'button,.btn',
  nav: '.nav-item,nav a,[id*="nav"] a',
  page: 'main>*,.section-title,[class*="section"]',
  dialog: '[class*="modal"],[role="dialog"]',
  loader: '[class*="spin"],[class*="loader"],[class*="loading"]',
  badge: '[class*="badge"],[class*="toast"],[class*="alert"]',
  text: 'h1,h2,h3,.section-title'
};
const ANIM_PRESETS = [];
const ANIM_PRESET_BY_ID = {};
function fxPush(id, name, category, target, css, extraSel) {
  const e = { id, name, category, target, css: css + (extraSel || '') };
  ANIM_PRESETS.push(e);
  ANIM_PRESET_BY_ID[id] = e;
}
function fxSel(targetKey, suffix) {
  return ANIM_TARGETS[targetKey].split(',').map(p => p + (suffix || '')).join(',');
}
// Named keyframes + rule on the target (suffix like ':hover' / ':active' is
// applied to EVERY selector part). extra = additional declarations.
function fxKf(id, name, cat, tgt, frames, dur, iter, ease, suffix, extra) {
  const key = 'epFx_' + id.replace(/-/g, '_');
  const base = fxSel(tgt, suffix);
  fxPush(id, name, cat, tgt,
    '@keyframes ' + key + '{' + frames + '}' +
    base + '{animation:' + key + ' calc(' + dur + ' * var(--ep-fx-mult,1)) ' + (ease || 'cubic-bezier(.22,.61,.36,1)') + ' ' + (iter || '1') + ' both}',
    extra ? base + '{' + extra + '}' : '');
}
// Transition-based (hover/active) effect: explicit transition spec + state.
function fxTr(id, name, cat, tgt, dur, stateDecl, suffix) {
  const base = ANIM_TARGETS[tgt];
  const state = fxSel(tgt, suffix || ':hover');
  fxPush(id, name, cat, tgt,
    base + '{transition:transform calc(' + dur + ' * var(--ep-fx-mult,1)) ease,box-shadow calc(' + dur + ' * var(--ep-fx-mult,1)) ease,opacity calc(' + dur + ' * var(--ep-fx-mult,1)) ease,background-color calc(' + dur + ' * var(--ep-fx-mult,1)) ease,letter-spacing calc(' + dur + ' * var(--ep-fx-mult,1)) ease,border-color calc(' + dur + ' * var(--ep-fx-mult,1)) ease}' +
    state + '{' + stateDecl + '}');
}
// --- 1) Entrance -----------------------------------------------------------
fxKf('fade-in', 'Fade In', 'entrance', 'page', '0%{opacity:0}100%{opacity:1}', '0.6s');
fxKf('fade-in-up', 'Fade In Up', 'entrance', 'page', '0%{opacity:0;transform:translateY(24px)}100%{opacity:1;transform:none}', '0.65s');
fxKf('fade-in-down', 'Fade In Down', 'entrance', 'page', '0%{opacity:0;transform:translateY(-24px)}100%{opacity:1;transform:none}', '0.65s');
fxKf('fade-in-left', 'Fade In Left', 'entrance', 'page', '0%{opacity:0;transform:translateX(-28px)}100%{opacity:1;transform:none}', '0.6s');
fxKf('fade-in-right', 'Fade In Right', 'entrance', 'page', '0%{opacity:0;transform:translateX(28px)}100%{opacity:1;transform:none}', '0.6s');
fxKf('rise-soft', 'Soft Rise', 'entrance', 'page', '0%{opacity:0;transform:translateY(12px)}100%{opacity:1;transform:none}', '0.5s', '1', 'ease-out');
fxKf('rise-strong', 'Strong Rise', 'entrance', 'page', '0%{opacity:0;transform:translateY(56px)}100%{opacity:1;transform:none}', '0.8s');
fxKf('drop-in', 'Drop In', 'entrance', 'page', '0%{opacity:0;transform:translateY(-16px) scale(1.06)}100%{opacity:1;transform:none}', '0.55s');
fxKf('zoom-in', 'Zoom In', 'entrance', 'page', '0%{opacity:0;transform:scale(0.86)}100%{opacity:1;transform:none}', '0.6s');
fxKf('zoom-settle', 'Zoom Settle', 'entrance', 'page', '0%{opacity:0;transform:scale(1.14)}100%{opacity:1;transform:none}', '0.7s');
fxKf('slide-in-up', 'Slide In Up', 'entrance', 'page', '0%{transform:translateY(72px)}100%{transform:none}', '0.7s');
fxKf('slide-in-left', 'Slide In Left', 'entrance', 'page', '0%{transform:translateX(-72px)}100%{transform:none}', '0.7s');
fxKf('slide-in-right', 'Slide In Right', 'entrance', 'page', '0%{transform:translateX(72px)}100%{transform:none}', '0.7s');
fxKf('blur-in', 'Blur In', 'entrance', 'page', '0%{opacity:0;filter:blur(8px)}100%{opacity:1;filter:none}', '0.7s');
fxKf('focus-in', 'Focus In', 'entrance', 'page', '0%{opacity:0;filter:blur(14px);transform:scale(1.05)}100%{opacity:1;filter:none;transform:none}', '0.8s');
fxKf('rotate-in', 'Rotate In Left', 'entrance', 'page', '0%{opacity:0;transform:rotate(-7deg) scale(0.92)}100%{opacity:1;transform:none}', '0.7s');
fxKf('rotate-in-cw', 'Rotate In Right', 'entrance', 'page', '0%{opacity:0;transform:rotate(9deg) scale(0.9)}100%{opacity:1;transform:none}', '0.65s');
fxKf('flip-in-x', 'Flip In X', 'entrance', 'page', '0%{opacity:0;transform:perspective(700px) rotateX(68deg)}100%{opacity:1;transform:none}', '0.75s');
fxKf('flip-in-y', 'Flip In Y', 'entrance', 'page', '0%{opacity:0;transform:perspective(700px) rotateY(-64deg)}100%{opacity:1;transform:none}', '0.75s');
fxKf('sway-in', 'Sway In', 'entrance', 'page', '0%{opacity:0;transform:translateX(-10px) rotate(-3deg)}100%{opacity:1;transform:none}', '0.7s');
fxKf('stretch-in', 'Stretch Wide', 'entrance', 'page', '0%{opacity:0;transform:scaleX(0.55)}100%{opacity:1;transform:none}', '0.6s');
fxKf('stretch-y-in', 'Stretch Tall', 'entrance', 'page', '0%{opacity:0;transform:scaleY(0.7)}100%{opacity:1;transform:none}', '0.6s');
fxKf('dreamy-rise', 'Dreamy Rise', 'entrance', 'page', '0%{opacity:0;transform:translateY(20px);filter:blur(5px)}100%{opacity:1;transform:none;filter:none}', '0.9s');
fxKf('halo-in', 'Halo In', 'entrance', 'page', '0%{opacity:0;box-shadow:0 0 0 rgba(255,255,255,0)}100%{opacity:1;box-shadow:0 0 26px rgba(255,255,255,0.2)}', '0.8s');
// --- 2) Page transitions ---------------------------------------------------
fxKf('page-dim', 'Page Dim Reveal', 'page', 'page', '0%{opacity:0.35;transform:scale(0.985)}100%{opacity:1;transform:none}', '0.45s', '1', 'ease-out');
fxKf('page-arrive', 'Page Arrive', 'page', 'page', '0%{opacity:0;transform:translateY(34px)}100%{opacity:1;transform:none}', '0.55s');
fxKf('page-haze', 'Page Haze', 'page', 'page', '0%{opacity:0;filter:blur(6px)}100%{opacity:1;filter:none}', '0.5s');
fxKf('page-settle', 'Page Settle', 'page', 'page', '0%{opacity:0;transform:scale(1.03)}100%{opacity:1;transform:none}', '0.5s');
fxKf('page-glide', 'Page Glide Right', 'page', 'page', '0%{opacity:0;transform:translateX(36px)}100%{opacity:1;transform:none}', '0.5s');
fxKf('page-lift', 'Page Lift', 'page', 'page', '0%{opacity:0;transform:translateY(-14px)}100%{opacity:1;transform:none}', '0.5s');
// --- 3) Card effects -------------------------------------------------------
fxKf('card-bounce-in', 'Card Bounce In', 'card', 'card', '0%{opacity:0;transform:scale(0.82)}70%{opacity:1;transform:scale(1.04)}100%{transform:scale(1)}', '0.7s', '1', 'cubic-bezier(.34,1.56,.64,1)');
fxKf('card-tilt-in', 'Card Tilt In', 'card', 'card', '0%{opacity:0;transform:translateY(26px) rotate(-4deg)}100%{opacity:1;transform:none}', '0.75s');
fxKf('card-levitate', 'Card Levitate', 'card', 'card', '0%,100%{transform:none}50%{transform:translateY(-6px)}', '3.2s', 'infinite', 'ease-in-out');
fxKf('card-breathe', 'Card Breathe', 'card', 'card', '0%,100%{transform:none}50%{transform:scale(1.022)}', '3.6s', 'infinite', 'ease-in-out');
fxKf('card-glow-breathe', 'Card Shadow Breathe', 'card', 'card', '0%,100%{box-shadow:none}50%{box-shadow:0 0 22px rgba(0,0,0,0.38)}', '3.4s', 'infinite', 'ease-in-out');
fxKf('card-rise-up', 'Card Rise Up', 'card', 'card', '0%{opacity:0;transform:translateY(38px)}100%{opacity:1;transform:none}', '0.8s');
fxKf('card-pop-tilt', 'Card Pop Tilt', 'card', 'card', '0%{opacity:0;transform:scale(0.7) rotate(6deg)}100%{opacity:1;transform:none}', '0.65s', '1', 'cubic-bezier(.34,1.56,.64,1)');
fxKf('card-flip-up', 'Card Flip Up', 'card', 'card', '0%{opacity:0;transform:perspective(800px) rotateX(-58deg)}100%{opacity:1;transform:none}', '0.8s');
fxKf('card-edge-cycle', 'Card Edge Cycle', 'card', 'card', '0%,100%{border-color:rgba(127,127,127,0.25)}50%{border-color:rgba(127,127,127,0.8)}', '2.6s', 'infinite', 'ease-in-out');
fxKf('card-deck-settle', 'Card Deck Settle', 'card', 'card', '0%{opacity:0;transform:translateY(10px) scale(0.97)}100%{opacity:1;transform:none}', '0.6s');
// --- 4) Hover effects ------------------------------------------------------
fxKf('card-hover-lift', 'Card Hover Lift', 'hover', 'card', '0%{transform:none}100%{transform:translateY(-5px)}', '0.28s', '1', 'ease-out', ':hover');
fxKf('card-hover-lift-deep', 'Card Hover Lift Deep', 'hover', 'card', '0%{transform:none}100%{transform:translateY(-12px)}', '0.34s', '1', 'ease-out', ':hover');
fxKf('card-hover-zoom', 'Card Hover Zoom', 'hover', 'card', '0%{transform:none}100%{transform:scale(1.05)}', '0.3s', '1', 'ease-out', ':hover');
fxKf('card-hover-tilt', 'Card Hover Tilt', 'hover', 'card', '0%{transform:none}100%{transform:rotate(2deg) scale(1.02)}', '0.32s', '1', 'ease-out', ':hover');
fxKf('card-hover-glow', 'Card Hover Shadow', 'hover', 'card', '0%{box-shadow:none}100%{box-shadow:0 14px 34px rgba(0,0,0,0.42)}', '0.35s', '1', 'ease-out', ':hover');
fxKf('card-hover-bright', 'Card Hover Brighten', 'hover', 'card', '0%{filter:none}100%{filter:brightness(1.14)}', '0.3s', '1', 'ease-out', ':hover');
fxKf('card-hover-vivid', 'Card Hover Vivid', 'hover', 'card', '0%{filter:none}100%{filter:saturate(1.45)}', '0.3s', '1', 'ease-out', ':hover');
fxKf('card-hover-halo', 'Card Hover Halo', 'hover', 'card', '0%{box-shadow:0 0 0 rgba(255,255,255,0)}100%{box-shadow:0 0 20px rgba(255,255,255,0.25)}', '0.4s', '1', 'ease-out', ':hover');
fxKf('button-hover-bounce', 'Button Hover Bounce', 'hover', 'button', '0%,100%{transform:none}40%{transform:translateY(-5px)}60%{transform:translateY(-2px)}', '0.7s', '1', 'ease-out', ':hover');
fxKf('button-hover-ring', 'Button Hover Glow Ring', 'hover', 'button', '0%{box-shadow:0 0 0 rgba(255,255,255,0)}100%{box-shadow:0 0 0 6px rgba(255,255,255,0.16)}', '0.55s', '1', 'ease-out', ':hover');
fxKf('button-hover-zoom', 'Button Hover Zoom', 'hover', 'button', '0%{transform:none}100%{transform:scale(1.06)}', '0.26s', '1', 'ease-out', ':hover');
fxKf('nav-hover-lift', 'Nav Hover Lift', 'hover', 'nav', '0%{transform:none}100%{transform:translateY(-3px)}', '0.26s', '1', 'ease-out', ':hover');
fxKf('nav-hover-flare', 'Nav Hover Flare', 'hover', 'nav', '0%,100%{filter:none}50%{filter:brightness(1.5)}', '0.9s', 'infinite', 'ease-in-out', ':hover');
fxKf('text-hover-sparkle', 'Text Hover Sparkle', 'hover', 'text', '0%{text-shadow:none}100%{text-shadow:0 0 12px currentColor}', '0.4s', '1', 'ease-out', ':hover');
fxKf('card-hover-shiver', 'Card Hover Shiver', 'hover', 'card', '0%,100%{transform:none}25%{transform:translateX(-3px)}75%{transform:translateX(3px)}', '0.45s', '1', 'ease-in-out', ':hover');
fxKf('card-hover-wobble', 'Card Hover Wobble', 'hover', 'card', '0%,100%{transform:none}30%{transform:rotate(-2deg)}70%{transform:rotate(2deg)}', '0.6s', '1', 'ease-in-out', ':hover');
fxPush('button-hover-sheen', 'Button Hover Sheen', 'hover', 'button',
  '@keyframes epFx_button_hover_sheen{0%{background-position:150% 0}100%{background-position:-50% 0}}' +
  fxSel('button', ':hover') + '{background-image:linear-gradient(110deg,rgba(255,255,255,0) 30%,rgba(255,255,255,0.35) 50%,rgba(255,255,255,0) 70%);background-size:250% 100%;animation:epFx_button_hover_sheen calc(0.9s * var(--ep-fx-mult,1)) linear 1 both}');
// Transition-based hover effects (explicit, distinct state declarations)
fxTr('t-card-lift-soft', 'Soft Card Lift (hover)', 'hover', 'card', '0.25s', 'transform:translateY(-3px);box-shadow:0 8px 20px rgba(0,0,0,0.28)');
fxTr('t-card-lift-float', 'Floating Card Lift (hover)', 'hover', 'card', '0.35s', 'transform:translateY(-7px);box-shadow:0 16px 40px rgba(0,0,0,0.4)');
fxTr('t-card-zoom-soft', 'Soft Card Zoom (hover)', 'hover', 'card', '0.28s', 'transform:scale(1.025)');
fxTr('t-card-zoom-deep', 'Deep Card Zoom (hover)', 'hover', 'card', '0.34s', 'transform:scale(1.07)');
fxTr('t-card-tilt-left', 'Card Tilt Left (hover)', 'hover', 'card', '0.3s', 'transform:rotate(-2.2deg)');
fxTr('t-card-tilt-right', 'Card Tilt Right (hover)', 'hover', 'card', '0.3s', 'transform:rotate(2.2deg)');
fxTr('t-card-squeeze', 'Card Squeeze (hover)', 'hover', 'card', '0.24s', 'transform:scale(0.985)');
fxTr('t-card-shadow-pop', 'Card Shadow Pop (hover)', 'hover', 'card', '0.3s', 'box-shadow:0 10px 26px rgba(0,0,0,0.35)');
fxTr('t-button-lift', 'Button Lift (hover)', 'hover', 'button', '0.22s', 'transform:translateY(-2px);box-shadow:0 8px 18px rgba(0,0,0,0.3)');
fxTr('t-button-slim', 'Button Slim Zoom (hover)', 'hover', 'button', '0.2s', 'transform:scale(1.03)');
fxTr('t-dialog-lift', 'Dialog Lift (hover)', 'hover', 'dialog', '0.3s', 'transform:translateY(-4px)');
fxTr('t-nav-track', 'Nav Letter Track (hover)', 'hover', 'nav', '0.3s', 'letter-spacing:0.06em');
fxTr('t-text-track', 'Text Letter Track (hover)', 'hover', 'text', '0.35s', 'letter-spacing:0.03em');
// Nav underline: per-part ::after growth (real underline animation)
(function () {
  const parts = ANIM_TARGETS.nav.split(',');
  const base = parts.join(',');
  const after = parts.map(p => p + '::after').join(',');
  const hoverAfter = parts.map(p => p + ':hover::after').join(',');
  fxPush('t-nav-underline', 'Nav Underline Grow', 'nav', 'nav',
    base + '{position:relative}' +
    after + "{content:'';position:absolute;left:0;bottom:-5px;height:2px;width:0;background:currentColor;transition:width calc(0.32s * var(--ep-fx-mult,1)) ease}" +
    hoverAfter + '{width:100%}');
})();
fxTr('t-nav-pill', 'Nav Pill Background (hover)', 'nav', 'nav', '0.25s', 'background-color:rgba(127,127,127,0.14);border-radius:10px');
// --- 5) Button press / active ---------------------------------------------
fxTr('t-press-scale', 'Button Press Scale', 'button', 'button', '0.15s', 'transform:scale(0.94)', ':active');
fxTr('t-press-depth', 'Button Press Depth', 'button', 'button', '0.13s', 'transform:translateY(2px) scale(0.97)', ':active');
fxTr('t-press-tilt', 'Button Press Tilt', 'button', 'button', '0.15s', 'transform:rotate(-2.5deg)', ':active');
fxKf('tap-bounce', 'Tap Bounce', 'button', 'button', '0%{transform:none}35%{transform:scale(0.92)}70%{transform:scale(1.05)}100%{transform:none}', '0.45s', '1', 'ease-out', ':active');
fxKf('click-flash', 'Tap Flash', 'button', 'button', '0%{opacity:1}50%{opacity:0.65}100%{opacity:1}', '0.35s', '1', 'ease-out', ':active');
fxKf('button-breathe', 'Button Idle Breathe', 'button', 'button', '0%,100%{transform:none}50%{transform:scale(1.03)}', '2.6s', 'infinite', 'ease-in-out');
fxKf('button-float', 'Button Idle Float', 'button', 'button', '0%,100%{transform:none}50%{transform:translateY(-2px)}', '2.2s', 'infinite', 'ease-in-out');
fxKf('focus-ring-pulse', 'Focus Ring Pulse', 'button', 'button', '0%{box-shadow:0 0 0 0 rgba(127,127,127,0.45)}100%{box-shadow:0 0 0 7px rgba(127,127,127,0)}', '1.8s', 'infinite', 'ease-out');
// --- 6) Dialogs -----------------------------------------------------------
fxKf('modal-pop', 'Dialog Pop', 'dialog', 'dialog', '0%{opacity:0;transform:scale(0.9)}70%{opacity:1;transform:scale(1.02)}100%{transform:scale(1)}', '0.5s', '1', 'cubic-bezier(.34,1.56,.64,1)');
fxKf('modal-drop', 'Dialog Drop In', 'dialog', 'dialog', '0%{opacity:0;transform:translateY(-30px)}100%{opacity:1;transform:none}', '0.55s');
fxKf('modal-rise', 'Dialog Rise', 'dialog', 'dialog', '0%{opacity:0;transform:translateY(56px)}100%{opacity:1;transform:none}', '0.6s');
fxKf('modal-slide-left', 'Dialog Slide Left', 'dialog', 'dialog', '0%{opacity:0;transform:translateX(56px)}100%{opacity:1;transform:none}', '0.55s');
fxKf('modal-dim-scale', 'Dialog Dim Scale', 'dialog', 'dialog', '0%{opacity:0;transform:scale(0.84)}100%{opacity:1;transform:none}', '0.5s');
fxKf('modal-swing', 'Dialog Swing', 'dialog', 'dialog', '0%{opacity:0;transform:perspective(700px) rotateX(14deg)}100%{opacity:1;transform:none}', '0.65s');
// --- 7) Loading states ----------------------------------------------------
fxKf('spin-smooth', 'Spinner Smooth', 'loading', 'loader', '0%{transform:rotate(0)}100%{transform:rotate(360deg)}', '1s', 'infinite', 'linear');
fxKf('spin-reverse', 'Spinner Reverse', 'loading', 'loader', '0%{transform:rotate(0)}100%{transform:rotate(-360deg)}', '1.3s', 'infinite', 'linear');
fxKf('spin-bouncy', 'Spinner Bouncy', 'loading', 'loader', '0%{transform:rotate(0) scale(1)}50%{transform:rotate(180deg) scale(1.08)}100%{transform:rotate(360deg) scale(1)}', '1.6s', 'infinite', 'ease-in-out');
fxKf('spin-steps', 'Spinner Stepped', 'loading', 'loader', '0%{transform:rotate(0)}100%{transform:rotate(360deg)}', '2s', 'infinite', 'steps(10,end)');
fxKf('pulse-soft', 'Soft Pulse', 'loading', 'loader', '0%,100%{transform:none}50%{transform:scale(1.07)}', '1.4s', 'infinite', 'ease-in-out');
fxKf('pulse-ring', 'Expanding Ring', 'loading', 'loader', '0%{box-shadow:0 0 0 0 rgba(127,127,127,0.5)}100%{box-shadow:0 0 0 14px rgba(127,127,127,0)}', '1.6s', 'infinite', 'ease-out');
fxKf('dots-bounce', 'Dots Bounce', 'loading', 'loader', '0%,100%{transform:none}40%{transform:translateY(-34%)}70%{transform:translateY(-12%)}', '1s', 'infinite', 'ease-in-out');
fxKf('dots-flip', 'Dot Flip', 'loading', 'loader', '0%{transform:rotateY(0)}100%{transform:rotateY(360deg)}', '1.2s', 'infinite', 'linear');
fxPush('shimmer-sweep', 'Skeleton Shimmer', 'loading', 'loader',
  '@keyframes epFx_shimmer_sweep{0%{background-position:200% 0}100%{background-position:-200% 0}}' +
  ANIM_TARGETS.loader + '{background-image:linear-gradient(100deg,rgba(255,255,255,0.08) 30%,rgba(255,255,255,0.35) 50%,rgba(255,255,255,0.08) 70%);background-size:200% 100%;animation:epFx_shimmer_sweep calc(1.6s * var(--ep-fx-mult,1)) linear infinite}');
fxPush('bar-slide', 'Indeterminate Bar', 'loading', 'loader',
  '@keyframes epFx_bar_slide{0%{transform:translateX(-130%)}100%{transform:translateX(260%)}}' +
  ANIM_TARGETS.loader + '{width:45%;animation:epFx_bar_slide calc(1.4s * var(--ep-fx-mult,1)) ease-in-out infinite}');
fxPush('stripes-march', 'Progress Stripes', 'loading', 'loader',
  '@keyframes epFx_stripes_march{0%{background-position:0 0}100%{background-position:40px 0}}' +
  ANIM_TARGETS.loader + "{background-image:repeating-linear-gradient(115deg,rgba(255,255,255,0.22) 0 10px,rgba(255,255,255,0) 10px 20px);animation:epFx_stripes_march calc(1s * var(--ep-fx-mult,1)) linear infinite}");
fxKf('ripple-expand', 'Ripple Expand', 'loading', 'loader', '0%{transform:scale(0.4);opacity:1}100%{transform:scale(2.3);opacity:0}', '1.8s', 'infinite', 'ease-out');
fxKf('breathe-fade', 'Breathe Fade', 'loading', 'loader', '0%,100%{opacity:1}50%{opacity:0.35}', '1.8s', 'infinite', 'ease-in-out');
// --- 8) Feedback / status -------------------------------------------------
fxKf('success-pop', 'Success Pop', 'feedback', 'badge', '0%{transform:scale(0);opacity:0}65%{transform:scale(1.18);opacity:1}100%{transform:scale(1)}', '0.6s', '1', 'cubic-bezier(.34,1.56,.64,1)');
fxKf('error-shake', 'Error Shake', 'feedback', 'badge', '0%,100%{transform:none}20%{transform:translateX(-7px)}40%{transform:translateX(7px)}60%{transform:translateX(-5px)}80%{transform:translateX(5px)}', '0.55s', '1', 'ease-in-out');
fxKf('warn-attention', 'Warning Attention', 'feedback', 'badge', '0%,100%{opacity:1}50%{opacity:0.4}', '1.1s', 'infinite', 'ease-in-out');
fxKf('toast-rise', 'Toast Rise In', 'feedback', 'badge', '0%{opacity:0;transform:translateY(26px) scale(0.97)}100%{opacity:1;transform:none}', '0.5s');
fxKf('toast-glide', 'Toast Glide In', 'feedback', 'badge', '0%{opacity:0;transform:translateX(-46px)}100%{opacity:1;transform:none}', '0.55s');
fxKf('badge-swing', 'Badge Swing', 'feedback', 'badge', '0%,100%{transform:none}25%{transform:rotate(-11deg)}75%{transform:rotate(9deg)}', '1.4s', 'infinite', 'ease-in-out', '', 'transform-origin:top center');
fxKf('badge-flash', 'Badge Flash', 'feedback', 'badge', '0%,100%{opacity:1}50%{opacity:0}', '0.8s', 'infinite', 'steps(2,end)');
fxKf('confetti-jump', 'Celebration Jump', 'feedback', 'badge', '0%{transform:none}40%{transform:translateY(-14px) rotate(-8deg)}100%{transform:none}', '0.9s', '1', 'ease-out');
// --- 9) Gradient & glow ---------------------------------------------------
fxPush('gradient-pan', 'Gradient Pan', 'gradient', 'card',
  '@keyframes epFx_gradient_pan{0%{background-position:0% 50%}100%{background-position:220% 50%}}' +
  ANIM_TARGETS.card + '{background-image:linear-gradient(120deg,rgba(127,127,127,0.12),rgba(255,255,255,0.22),rgba(127,127,127,0.12));background-size:220% 100%;animation:epFx_gradient_pan calc(4s * var(--ep-fx-mult,1)) ease-in-out infinite}');
fxKf('glow-pulse', 'Glow Pulse', 'gradient', 'card', '0%{box-shadow:0 0 4px rgba(255,255,255,0.08)}100%{box-shadow:0 0 26px rgba(255,255,255,0.3)}', '2.2s', 'infinite', 'ease-in-out');
fxKf('neon-flicker', 'Neon Flicker', 'gradient', 'card', '0%,100%{opacity:1}12%{opacity:0.55}24%{opacity:1}48%{opacity:0.8}64%{opacity:1}', '0.9s', 'infinite', 'linear');
fxPush('shine-sweep', 'Shine Sweep', 'gradient', 'card',
  '@keyframes epFx_shine_sweep{0%{background-position:150% 0}100%{background-position:-50% 0}}' +
  ANIM_TARGETS.card + '{background-image:linear-gradient(105deg,rgba(255,255,255,0) 35%,rgba(255,255,255,0.3) 50%,rgba(255,255,255,0) 65%);background-size:250% 100%;animation:epFx_shine_sweep calc(2.4s * var(--ep-fx-mult,1)) linear infinite}');
fxKf('shadow-breathe', 'Elevation Breathe', 'gradient', 'card', '0%,100%{box-shadow:0 4px 12px rgba(0,0,0,0.2)}50%{box-shadow:0 10px 30px rgba(0,0,0,0.45)}', '2.8s', 'infinite', 'ease-in-out');
fxKf('aura-cycle', 'Aura Cycle', 'gradient', 'card', '0%,100%{box-shadow:0 0 14px rgba(255,255,255,0.14)}50%{box-shadow:0 0 30px rgba(127,127,127,0.3)}', '3s', 'infinite', 'ease-in-out');
// --- 10) Text -------------------------------------------------------------
fxKf('text-pop', 'Heading Pop', 'text', 'text', '0%{opacity:0;transform:scale(0.78)}70%{opacity:1;transform:scale(1.07)}100%{transform:scale(1)}', '0.6s', '1', 'cubic-bezier(.34,1.56,.64,1)');
fxKf('text-arrive', 'Heading Arrive', 'text', 'text', '0%{opacity:0;transform:translateY(16px)}100%{opacity:1;transform:none}', '0.6s');
fxKf('text-glimmer', 'Heading Glimmer', 'text', 'text', '0%,100%{text-shadow:none}50%{text-shadow:0 0 14px rgba(255,255,255,0.5)}', '2.4s', 'infinite', 'ease-in-out');
fxKf('text-track-in', 'Heading Letter Reveal', 'text', 'text', '0%{opacity:0;letter-spacing:0.32em}100%{opacity:1;letter-spacing:normal}', '0.8s', '1', 'ease-out');
fxKf('text-swing', 'Heading Swing', 'text', 'text', '0%,100%{transform:none}25%{transform:rotate(-4deg)}75%{transform:rotate(4deg)}', '1.8s', 'infinite', 'ease-in-out');
fxKf('text-dim-cycle', 'Heading Dim Cycle', 'text', 'text', '0%,100%{opacity:1}50%{opacity:0.55}', '2.6s', 'infinite', 'ease-in-out');

const ANIM_PRESET_BY_COUNT = ANIM_PRESETS.length;
function buildEffectsCss(list) {
  if (!Array.isArray(list)) return '';
  let out = '';
  for (const id of list) { const e = ANIM_PRESET_BY_ID[String(id)]; if (e) out += e.css; }
  return out;
}
function sanitizeBrandColors(input) {
  // Returns the validated subset (lowercased) or null when ANY value is invalid.
  if (!input || typeof input !== 'object') return null;
  const out = {};
  for (const k of BRAND_COLOR_KEYS) {
    if (input[k] === undefined) continue;
    const v = String(input[k]).trim();
    if (!BRAND_HEX6.test(v)) return null;
    out[k] = v.toLowerCase();
  }
  return out;
}
function sanitizeBrandAnimations(input) {
  if (input === undefined) return { ok: true, values: {} };
  if (!input || typeof input !== 'object') return { ok: false, error: 'Animation settings must be an object.' };
  const values = {};
  for (const k of BRAND_ANIM_BOOL_KEYS) {
    if (input[k] === undefined) continue;
    if (typeof input[k] !== 'boolean') return { ok: false, error: 'Animation setting "' + k + '" must be true or false.' };
    values[k] = input[k];
  }
  if (input.intensity !== undefined) {
    const v = String(input.intensity).toLowerCase();
    if (!BRAND_ANIM_INTENSITIES.includes(v)) return { ok: false, error: 'Animation intensity must be subtle, balanced or dynamic.' };
    values.intensity = v;
  }
  if (input.speed !== undefined) {
    const v = String(input.speed).toLowerCase();
    if (!BRAND_ANIM_SPEEDS.includes(v)) return { ok: false, error: 'Animation speed must be slow, normal or fast.' };
    values.speed = v;
  }
  // Animation Studio effects: validated against the server-side catalog, so
  // the client can never inject arbitrary CSS through saved settings.
  if (input.effects !== undefined) {
    if (!Array.isArray(input.effects)) return { ok: false, error: 'Animation effects must be an array of effect ids.' };
    if (input.effects.length > 40) return { ok: false, error: 'Too many animation effects (max 40 at once).' };
    const out = [];
    for (const raw of input.effects) {
      const id = String(raw || '');
      if (!ANIM_PRESET_BY_ID[id]) return { ok: false, error: 'Unknown animation effect "' + id.slice(0, 40) + '".' };
      if (!out.includes(id)) out.push(id);
    }
    values.effects = out;
  }
  return { ok: true, values };
}
function resolveBrandTheme(saved) {
  // Official palette is the base; a saved preset swaps the whole palette;
  // saved custom colors and legacy top-level keys layer on top (hex-validated).
  const colors = Object.assign({}, BRAND_THEME_OFFICIAL);
  let preset = 'official';
  if (saved && typeof saved === 'object') {
    if (saved.preset && saved.preset !== 'official' && saved.preset !== 'custom') {
      const p = brandPresetById(saved.preset);
      if (p) { Object.assign(colors, p.colors); preset = p.id; }
    }
    if (saved.colors && typeof saved.colors === 'object') {
      const clean = sanitizeBrandColors(saved.colors);
      if (clean && Object.keys(clean).length) {
        Object.assign(colors, clean);
        // Round-trip guard: normalize/save-as always materializes the full
        // color map, so re-saving the OFFICIAL palette must still resolve to
        // 'official' — otherwise save-as → apply of the untouched default
        // look degrades it to 'custom'. Only genuinely different colors
        // (or an explicit preset:'custom' choice) are custom.
        const differsFromOfficial = Object.keys(BRAND_THEME_OFFICIAL)
          .some(k => String(colors[k] || '').toLowerCase() !== String(BRAND_THEME_OFFICIAL[k] || '').toLowerCase());
        if (preset === 'official' && saved.preset !== 'custom' && differsFromOfficial) preset = 'custom';
      }
    }
    // Legacy flat rows (pre-Theme-Studio saves) keep working.
    for (const k of BRAND_THEME_KEYS) {
      if (BRAND_HEX6.test(String(saved[k] || ''))) {
        colors[k] = String(saved[k]).toLowerCase();
        if (preset === 'official') preset = 'custom';
      }
    }
  }
  const animations = Object.assign({}, BRAND_ANIM_DEFAULTS);
  const a = sanitizeBrandAnimations(saved && saved.animations);
  if (a.ok) Object.assign(animations, a.values);
  return { preset, colors, animations };
}
async function loadBrandTheme() {
  await ensureBrandThemeTable();
  let saved = null;
  let updatedAt = null;
  const [rows] = await pool.query('SELECT config_json, updated_at FROM brand_theme WHERE id=1');
  if (rows[0]) {
    try { saved = JSON.parse(String(rows[0].config_json)); } catch (e) { saved = null; }
    updatedAt = num(rows[0].updated_at) || null;
  }
  const resolved = resolveBrandTheme(saved);
  // Top level = the full color map (legacy keys primary/secondary/tertiary/
  // panelAccent/panelHighlight included) + preset + animations.
  const config = Object.assign({}, resolved.colors, {
    preset: resolved.preset,
    animations: resolved.animations
  });
  if (!BRAND_HEX6.test(config.primary)) config.primary = BRAND_THEME_DEFAULTS.primary;
  return { config, updatedAt };
}
function brandThemeView(config, updatedAt) {
  return Object.assign({}, config, {
    primaryRgb: brandHexToRgb(config.primary),
    presets: BRAND_THEME_PRESETS.map(p => ({ id: p.id, name: p.name, description: p.description, category: p.category || 'modern', colors: Object.assign({}, p.colors) })),
    animationPresets: ANIM_PRESETS.map(p => ({ id: p.id, name: p.name, category: p.category, target: p.target, sel: ANIM_TARGETS[p.target], css: p.css })),
    effectsCss: buildEffectsCss(config.animations && config.animations.effects),
    defaults: Object.assign({}, BRAND_THEME_OFFICIAL),
    animDefaults: Object.assign({}, BRAND_ANIM_DEFAULTS),
    updatedAt
  });
}
app.get('/api/brand-theme', async (req, res) => {
  try {
    const { config, updatedAt } = await loadBrandTheme();
    res.json({ success: true, data: brandThemeView(config, updatedAt) });
  } catch (e) { res.status(500).json({ error: 'Theme settings unavailable.' }); }
});
// ---------------------------------------------------------------------------
// THEME LIBRARY (FIX C): named, recoverable themes layered over the single
// "active" brand_theme row. Saving/applying a theme NEVER destroys the
// previous look: every destructive write first archives the current config as
// a bounded snapshot, and any saved theme can be restored with one call.
async function ensureThemeLibraryTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS theme_library (
    id INT NOT NULL AUTO_INCREMENT,
    name VARCHAR(120) NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'saved',
    config_json MEDIUMTEXT NOT NULL,
    parent_id INT DEFAULT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(128) DEFAULT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_theme_library_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}
// Normalized stored shape { preset, animations, colors } for exact compare.
function normalizeStoredTheme(saved) {
  const r = resolveBrandTheme(saved);
  return { preset: r.preset, animations: r.animations, colors: r.colors };
}
async function readActiveThemeStored() {
  await ensureBrandThemeTable();
  const [rows] = await pool.query('SELECT config_json FROM brand_theme WHERE id=1');
  if (!rows[0] || !rows[0].config_json) return null;
  try { return JSON.parse(String(rows[0].config_json)); } catch (e) { return null; }
}
// Archive the currently-active config as a snapshot row BEFORE it is
// overwritten. Consecutive identical snapshots are skipped, and history is
// capped at the newest 50 snapshots.
async function archiveActiveTheme(reason, adminUid, explicitConfig) {
  try {
    const stored = explicitConfig || await readActiveThemeStored();
    if (!stored) return null;
    await ensureThemeLibraryTable();
    const json = JSON.stringify(normalizeStoredTheme(stored));
    const [last] = await pool.query("SELECT config_json FROM theme_library WHERE kind='snapshot' ORDER BY id DESC LIMIT 1");
    if (last[0] && String(last[0].config_json) === json) return null;
    const name = (String(reason).slice(0, 70) + ' — ' + new Date().toISOString().slice(0, 23).replace('T', ' ')).slice(0, 120);
    const now = Date.now();
    const [ins] = await pool.query("INSERT INTO theme_library (name, kind, config_json, created_at, updated_at, updated_by) VALUES (?, 'snapshot', ?, ?, ?, ?)",
      [name, json, now, now, adminUid || null]);
    await pool.query("DELETE FROM theme_library WHERE kind='snapshot' AND id NOT IN (SELECT id FROM (SELECT id FROM theme_library WHERE kind='snapshot' ORDER BY id DESC LIMIT 50) t)");
    return ins.insertId;
  } catch (e) { return null; }
}
async function themeLibraryView() {
  await ensureThemeLibraryTable();
  const active = await readActiveThemeStored();
  const activeJson = active ? JSON.stringify(normalizeStoredTheme(active)) : '';
  const [rows] = await pool.query('SELECT id, name, kind, config_json, created_at, updated_at FROM theme_library ORDER BY kind DESC, id DESC');
  const entries = rows.map(r => {
    let cfg = null; try { cfg = JSON.parse(String(r.config_json)); } catch (e) { cfg = null; }
    return {
      id: Number(r.id), name: String(r.name), kind: String(r.kind),
      createdAt: num(r.created_at) || 0, updatedAt: num(r.updated_at) || 0,
      preset: cfg ? String(cfg.preset || 'custom') : null,
      primary: cfg && cfg.colors ? String(cfg.colors.primary || '') : '',
      isActive: cfg ? JSON.stringify(normalizeStoredTheme(cfg)) === activeJson : false
    };
  });
  return { active: active ? normalizeStoredTheme(active) : null, entries };
}
function uniqueThemeName(base) {
  return async (desired) => {
    await ensureThemeLibraryTable();
    let name = String(desired || base).trim().slice(0, 60) || 'Theme';
    const [dup] = await pool.query('SELECT id FROM theme_library WHERE name=?', [name]);
    if (!dup.length) return name;
    for (let i = 2; i < 100; i++) {
      const cand = (name + ' ' + i).slice(0, 60);
      const [d2] = await pool.query('SELECT id FROM theme_library WHERE name=?', [cand]);
      if (!d2.length) return cand;
    }
    return (name + ' ' + Date.now()).slice(0, 60);
  };
}

// Library list (Main Admin): saved themes, snapshots, and which entry is
// currently active. Configs of individual entries load through /entry below.
app.get('/api/admin/brand-theme/library', requireMainAdmin, async (req, res) => {
  try { res.json({ success: true, data: await themeLibraryView() }); }
  catch (e) { res.status(500).json({ error: e.message || 'Theme library unavailable.' }); }
});
// Single entry config — used for client-side PREVIEW, which never touches
// the active theme until the admin explicitly applies it.
app.get('/api/admin/brand-theme/library/entry', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const id = Number(req.query?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id is required.' });
    const [rows] = await pool.query('SELECT id, name, kind, config_json, created_at, updated_at FROM theme_library WHERE id=?', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Theme not found.' });
    let cfg = null; try { cfg = JSON.parse(String(rows[0].config_json)); } catch (e) {}
    res.json({ success: true, data: { id, name: String(rows[0].name), kind: String(rows[0].kind), createdAt: num(rows[0].created_at) || 0, updatedAt: num(rows[0].updated_at) || 0, config: cfg ? normalizeStoredTheme(cfg) : null } });
  } catch (e) { res.status(500).json({ error: e.message || 'Theme entry unavailable.' }); }
});
// Save the current (active) look as a NEW named theme. Never overwrites an
// existing entry — duplicate names are auto-suffixed.
app.post('/api/admin/brand-theme/library/save-as', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const requested = String(req.body?.name || '').trim().slice(0, 60);
    if (requested.length < 2) return res.status(400).json({ error: 'Theme name must be at least 2 characters.' });
    let stored = await readActiveThemeStored();
    if (!stored) { const r = resolveBrandTheme(null); stored = { preset: r.preset, animations: r.animations, colors: r.colors }; }
    stored = normalizeStoredTheme(stored);
    // Optional: snapshot a previewed preset/colors instead of the active row.
    if (req.body?.preset !== undefined) {
      const p = brandPresetById(String(req.body.preset));
      if (!p) return res.status(400).json({ error: 'Unknown theme preset.' });
      stored = normalizeStoredTheme({ preset: p.id, animations: stored.animations, colors: Object.assign({}, stored.colors, p.colors) });
    }
    const name = await uniqueThemeName(requested)(requested);
    const now = Date.now();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const [ins] = await pool.query('INSERT INTO theme_library (name, kind, config_json, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
      [name, 'saved', JSON.stringify(stored), now, now, adminUid]);
    await logAdminAction({ adminUid, action: 'theme_saved_as', targetUid: adminUid, referenceId: 'theme_library', amount: 0, metadata: { libraryId: ins.insertId, name } });
    res.json({ success: true, data: Object.assign({ saved: { id: ins.insertId, name } }, await themeLibraryView()) });
  } catch (e) { res.status(500).json({ error: e.message || 'Save theme failed.' }); }
});
// Apply a saved theme: the CURRENT active config is archived first, so
// switching themes can never destroy the previous one.
app.post('/api/admin/brand-theme/library/apply', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id is required.' });
    const [rows] = await pool.query('SELECT id, name, config_json FROM theme_library WHERE id=?', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Theme not found.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await archiveActiveTheme('auto-before-apply ' + String(rows[0].name).slice(0, 40), adminUid);
    await ensureBrandThemeTable();
    await pool.query('INSERT INTO brand_theme (id, config_json, updated_at, updated_by) VALUES (1,?,?,?) ON DUPLICATE KEY UPDATE config_json=VALUES(config_json), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)',
      [String(rows[0].config_json), Date.now(), adminUid]);
    await logAdminAction({ adminUid, action: 'theme_applied', targetUid: adminUid, referenceId: 'theme_library', amount: 0, metadata: { libraryId: id, name: String(rows[0].name) } });
    const out = await loadBrandTheme();
    res.json({ success: true, data: Object.assign(brandThemeView(out.config, out.updatedAt), { library: await themeLibraryView() }) });
  } catch (e) { res.status(500).json({ error: e.message || 'Apply theme failed.' }); }
});
// Update a saved theme with the CURRENT active config. The entry's previous
// version is archived first — updating never loses the old look.
app.post('/api/admin/brand-theme/library/update', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id is required.' });
    const [rows] = await pool.query('SELECT id, name, config_json FROM theme_library WHERE id=?', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Theme not found.' });
    const stored = await readActiveThemeStored();
    if (!stored) return res.status(400).json({ error: 'No active theme configuration to save into this entry.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await archiveActiveTheme('pre-update ' + String(rows[0].name).slice(0, 50), adminUid, normalizeStoredTheme((() => { try { return JSON.parse(String(rows[0].config_json)); } catch (e) { return null; } })() || stored));
    await pool.query('UPDATE theme_library SET config_json=?, updated_at=?, updated_by=? WHERE id=?',
      [JSON.stringify(normalizeStoredTheme(stored)), Date.now(), adminUid, id]);
    await logAdminAction({ adminUid, action: 'theme_updated', targetUid: adminUid, referenceId: 'theme_library', amount: 0, metadata: { libraryId: id, name: String(rows[0].name) } });
    res.json({ success: true, data: await themeLibraryView() });
  } catch (e) { res.status(500).json({ error: e.message || 'Update theme failed.' }); }
});
// Duplicate a theme before editing it (explicit requirement).
app.post('/api/admin/brand-theme/library/duplicate', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id is required.' });
    const [rows] = await pool.query('SELECT id, name, kind, config_json FROM theme_library WHERE id=?', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Theme not found.' });
    const desired = String(req.body?.name || '').trim() || ('Copy of ' + String(rows[0].name));
    const name = await uniqueThemeName('Copy')(desired);
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const now = Date.now();
    const [ins] = await pool.query('INSERT INTO theme_library (name, kind, config_json, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
      [name, String(rows[0].kind) === 'snapshot' ? 'saved' : String(rows[0].kind), String(rows[0].config_json), now, now, adminUid]);
    await logAdminAction({ adminUid, action: 'theme_duplicated', targetUid: adminUid, referenceId: 'theme_library', amount: 0, metadata: { from: id, libraryId: ins.insertId, name } });
    res.json({ success: true, data: Object.assign({ duplicated: { id: ins.insertId, name } }, await themeLibraryView()) });
  } catch (e) { res.status(500).json({ error: e.message || 'Duplicate theme failed.' }); }
});
// Delete requires an explicit confirm token and refuses to remove the LAST
// saved copy of any theme (never destroy the only recoverable version).
app.post('/api/admin/brand-theme/library/delete', requireMainAdmin, async (req, res) => {
  try {
    await ensureThemeLibraryTable();
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id is required.' });
    if (req.body?.confirm !== 'DELETE') return res.status(400).json({ error: 'Confirmation required: send confirm="DELETE".' });
    const [rows] = await pool.query('SELECT id, name FROM theme_library WHERE id=?', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Theme not found.' });
    const [[total]] = await pool.query('SELECT COUNT(*) c FROM theme_library');
    if (Number(total.c) <= 1) return res.status(400).json({ error: 'Refusing to delete: this is the only remaining saved theme copy.' });
    await pool.query('DELETE FROM theme_library WHERE id=?', [id]);
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await logAdminAction({ adminUid, action: 'theme_deleted', targetUid: adminUid, referenceId: 'theme_library', amount: 0, metadata: { libraryId: id, name: String(rows[0].name) } });
    res.json({ success: true, data: await themeLibraryView() });
  } catch (e) { res.status(500).json({ error: e.message || 'Delete theme failed.' }); }
});

app.post('/api/admin/brand-theme/save', requireMainAdmin, async (req, res) => {
  try {
    await ensureBrandThemeTable();
    const body = req.body || {};
    const prev = await loadBrandTheme();
    const merged = Object.assign({}, prev.config);
    const changed = {};
    // 1) Apply a complete preset design system (Theme Studio gallery).
    if (body.preset !== undefined) {
      const p = brandPresetById(body.preset);
      if (!p) return res.status(400).json({ error: 'Unknown theme preset "' + String(body.preset).slice(0, 40) + '".' });
      Object.assign(merged, p.colors);
      merged.preset = p.id;
      changed.preset = p.id;
    }
    // 2) Legacy top-level keys (existing quick card + older tests).
    for (const k of BRAND_THEME_KEYS) {
      if (body[k] === undefined) continue;
      const v = String(body[k]).trim();
      if (!BRAND_HEX6.test(v)) return res.status(400).json({ error: 'Theme colors must be #RRGGBB hex values (' + k + ' rejected).' });
      merged[k] = v.toLowerCase();
      if (body.preset === undefined) merged.preset = 'custom';
      changed[k] = merged[k];
    }
    // 3) Full-palette customization from the Theme Studio custom card.
    if (body.colors !== undefined) {
      const clean = sanitizeBrandColors(body.colors);
      if (!clean || !Object.keys(clean).length) return res.status(400).json({ error: 'Theme colors must be #RRGGBB hex values.' });
      Object.assign(merged, clean);
      if (body.preset === undefined) merged.preset = 'custom';
      changed.colors = Object.keys(clean);
    }
    // 4) Animation settings (validated enums/booleans only).
    if (body.animations !== undefined) {
      const a = sanitizeBrandAnimations(body.animations);
      if (!a.ok) return res.status(400).json({ error: a.error });
      if (!Object.keys(a.values).length) return res.status(400).json({ error: 'No valid animation settings supplied.' });
      merged.animations = Object.assign({}, BRAND_ANIM_DEFAULTS, merged.animations, a.values);
      changed.animations = Object.keys(a.values);
    }
    if (!Object.keys(changed).length) return res.status(400).json({ error: 'No valid theme values supplied.' });
    // Compact persistence: { preset, animations, colors }. Legacy flat rows
    // written by OLDER builds still load through resolveBrandTheme().
    const stored = { preset: merged.preset, animations: merged.animations, colors: {} };
    for (const k of BRAND_COLOR_KEYS) if (BRAND_HEX6.test(String(merged[k] || ''))) stored.colors[k] = String(merged[k]).toLowerCase();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    // FIX C: archive the previous active config before overwriting it, so a
    // save can always be rolled back to a recoverable snapshot.
    await archiveActiveTheme('pre-update', adminUid);
    await pool.query('INSERT INTO brand_theme (id, config_json, updated_at, updated_by) VALUES (1,?,?,?) ON DUPLICATE KEY UPDATE config_json=VALUES(config_json), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)',
      [JSON.stringify(stored), Date.now(), adminUid]);
    await logAdminAction({ adminUid, action: 'brand_theme_updated', targetUid: adminUid, referenceId: 'brand_theme', amount: 0, metadata: { updated: changed } });
    res.json({ success: true, data: brandThemeView(merged, Date.now()) });
  } catch (e) {
    console.error('brand-theme save', e && e.message ? e.message : e);
    res.status(500).json({ error: e.message || 'Theme save failed.' });
  }
});
app.post('/api/admin/brand-theme/reset', requireMainAdmin, async (req, res) => {
  try {
    await ensureBrandThemeTable();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    // FIX C: archive the active config before the reset deletes it.
    await archiveActiveTheme('pre-reset', adminUid);
    await pool.query('DELETE FROM brand_theme WHERE id=1');
    await logAdminAction({ adminUid, action: 'brand_theme_reset', targetUid: adminUid, referenceId: 'brand_theme', amount: 0, metadata: {} });
    const out = await loadBrandTheme();
    res.json({ success: true, data: brandThemeView(out.config, out.updatedAt) });
  } catch (e) { res.status(500).json({ error: e.message || 'Theme reset failed.' }); }
});

// LEGAL / POLICY CONTENT — owner-editable documents (terms, privacy, refund,
// disclaimer) served read-only to the website and app.
// -----------------------------------------------------------------------------
async function ensureLegalTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS legal_documents (
    slug VARCHAR(64) NOT NULL,
    title VARCHAR(160) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(255) DEFAULT NULL,
    PRIMARY KEY (slug)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
const LEGAL_SLUGS = [
  ['terms', 'Terms & Conditions'],
  ['privacy', 'Privacy Policy'],
  ['refund', 'Refund & Settlement Policy'],
  ['disclaimer', 'Risk Disclaimer']
];
async function seedLegalOnce() {
  try {
    for (const [slug, title] of LEGAL_SLUGS) {
      await pool.query(
        'INSERT INTO legal_documents (slug, title, body, updated_at, updated_by) VALUES (?,?,\'\',?,NULL) ON DUPLICATE KEY UPDATE slug=slug',
        [slug, title, Date.now()]);
    }
  } catch (e) { console.error('legal seed:', e.message || e); }
}

app.get('/api/legal', async (req, res) => {
  try {
    await ensureLegalTable();
    await seedLegalOnce();
    const [rows] = await pool.query('SELECT slug, title, body, updated_at FROM legal_documents ORDER BY slug');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Legal documents unavailable.' }); }
});

app.get('/api/admin/legal', requireAdmin, async (req, res) => {
  try {
    await ensureLegalTable();
    await seedLegalOnce();
    const [rows] = await pool.query('SELECT * FROM legal_documents ORDER BY slug');
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message || 'Legal documents unavailable.' }); }
});

app.post('/api/admin/legal/save', requireMainAdmin, async (req, res) => {
  try {
    await ensureLegalTable();
    const slug = String(req.body?.slug || '').trim().toLowerCase();
    const title = String(req.body?.title || '').trim().slice(0, 160);
    const body = String(req.body?.body || '').slice(0, 60000);
    if (!LEGAL_SLUGS.some(s => s[0] === slug)) return res.status(400).json({ error: 'Unknown legal document slug.' });
    if (!title) return res.status(400).json({ error: 'Document title is required.' });
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    await pool.query(
      'INSERT INTO legal_documents (slug, title, body, updated_at, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE title=VALUES(title), body=VALUES(body), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)',
      [slug, title, body, Date.now(), adminUid]);
    await logAdminAction({ adminUid, action: 'legal_document_saved', referenceId: slug, metadata: { slug, title, bodyLength: body.length } });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to save document.' }); }
});

// -----------------------------------------------------------------------------
// DASHBOARD CUSTOMIZATION — the Main Admin chooses which dashboard widgets are
// visible; stored server-side so the layout follows the login, not the browser.
// -----------------------------------------------------------------------------
async function ensureDashPrefsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_dashboard_prefs (
    admin_uid VARCHAR(255) NOT NULL,
    prefs_json TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (admin_uid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
const DASH_WIDGETS = ['stats', 'rules', 'top-referrer', 'fund-control'];
function cleanDashPrefs(body) {
  const hidden = Array.isArray(body?.hidden) ? body.hidden : [];
  const out = [];
  for (const w of hidden) {
    const id = String(w || '').trim();
    if (DASH_WIDGETS.includes(id) && !out.includes(id)) out.push(id);
  }
  return { hidden: out };
}

app.get('/api/admin/dashboard/prefs', requireAdmin, async (req, res) => {
  try {
    await ensureDashPrefsTable();
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const [rows] = await pool.query('SELECT prefs_json FROM admin_dashboard_prefs WHERE admin_uid=? LIMIT 1', [adminUid]);
    let prefs = { hidden: [] };
    if (rows[0] && rows[0].prefs_json) {
      try { prefs = cleanDashPrefs(JSON.parse(rows[0].prefs_json)); } catch (e) { prefs = { hidden: [] }; }
    }
    res.json({ success: true, data: prefs, widgets: DASH_WIDGETS });
  } catch (e) { res.status(500).json({ error: e.message || 'Dashboard preferences unavailable.' }); }
});

app.post('/api/admin/dashboard/prefs', requireMainAdmin, async (req, res) => {
  try {
    await ensureDashPrefsTable();
    const prefs = cleanDashPrefs(req.body);
    const adminUid = String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || '');
    const json = JSON.stringify(prefs);
    await pool.query(
      'INSERT INTO admin_dashboard_prefs (admin_uid, prefs_json, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE prefs_json=VALUES(prefs_json), updated_at=VALUES(updated_at)',
      [adminUid, json, Date.now()]);
    await logAdminAction({ adminUid, action: 'dashboard_prefs_saved', metadata: { hidden: prefs.hidden } });
    res.json({ success: true, data: prefs });
  } catch (e) { res.status(500).json({ error: e.message || 'Unable to save dashboard preferences.' }); }
});

// Automatic backups: hourly check; runs at most once per 24h when enabled.
let autoBackupRunning = false;
const autoBackupTimer = setInterval(async () => {
  if (autoBackupRunning) return;
  try {
    if (!(await systemToggleEnabled('auto_backup'))) return;
    autoBackupRunning = true;
    let newest = 0;
    if (fs.existsSync(BACKUP_DIR)) for (const f of fs.readdirSync(BACKUP_DIR)) if (f.endsWith('.sql.gz')) newest = Math.max(newest, fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs);
    if (Date.now() - newest > 24 * 3600 * 1000) await createBackup('auto_backup', 'auto');
  } catch (e) { console.error('auto backup:', e.message || e); }
  finally { autoBackupRunning = false; }
}, 60 * 60 * 1000);
try { if (autoBackupTimer && typeof autoBackupTimer.unref === 'function') autoBackupTimer.unref(); } catch (e) {}
// Server-side payment reconciliation: the gateway has no webhook, so verified
// orders must settle even when the payer never returns from the redirect.
// Idempotent, LIVE-mode only, token required. The isolated test environment
// disables it (RUPAYX_SWEEP_DISABLED) to keep suite state deterministic.
try {
  if (process.env.RUPAYX_SWEEP_DISABLED !== '1') startRupayxReconciliation();
  else console.log('[rupayx-reconcile] background timer DISABLED by RUPAYX_SWEEP_DISABLED env.');
} catch (e) { console.error('rupayx reconcile start:', e.message || e); }
// -----------------------------------------------------------------------------
    app.listen(PORT,HOST,()=>console.log(`EarningPay Node.js + MySQL server running at http://${HOST}:${PORT}`));
  }catch(e){
    console.error("Unable to start EarningPay server:",e);
    process.exit(1);
  }
})();