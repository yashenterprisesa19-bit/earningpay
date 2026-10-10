require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";
const RESET_BASE_URL = process.env.RESET_BASE_URL || FRONTEND_URL;
const RESET_TTL_MS = 30 * 60 * 1000;
const BIP_JOIN_CODE = "UM0001";
const BIP_FALLBACK_ID = process.env.BIP_USER_ID || "UM0001";
const USDT_TO_INR = 100;

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "4mb" }));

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

async function upsertRow(table, keyParts, value, method) {
  const cols = await columns(table);
  const writable = pickWritable(cols, value);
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
  referral_commissions: ['referrer_uid', 'uid']
};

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
  const cols = await columns(table);

  if (root === "platformStats" || root === "supportSettings") {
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
      if (!adminRead && ownerFields && !isOwnRow(ctx, table, r)) return;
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
    if (!isAdminUser(auth.user)) return res.status(403).json({ error: 'Admin authorization required.' });
    req.auth = auth;
    next();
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
    const token = await issueToken(authUid);
    if (referredBy) {
      try {
        const referrerUser = await findUser(referredBy);
        // Refresh the direct referrer AND every ancestor above it so indirect
        // counters update immediately for the whole upline (A->B->C: after C
        // registers, A's indirect count grows without a manual refresh).
        if (referrerUser) await refreshUplineTeamStats(referrerUser);
      } catch (e) { console.error("register team stats:", e.message || e); }
    }
    try {
      const newUser = await findUser(authUid) || await findUser(customUid);
      if (newUser) await saveTeamStats(newUser, await calculateTeamStats(newUser));
    } catch (e) { console.error("register new user team stats:", e.message || e); }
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
    if (parts[0] === "users" && parts[1]) {
      const me = req.auth && req.auth.user;
      const key = String(parts[1]);
      const mine = [me && me.uid, me && me.custom_uid, me && me.customUID, me && me.auth_id, req.auth && req.auth.authUid]
        .filter(v => v !== undefined && v !== null && String(v) !== "").map(String);
      const isOwn = mine.includes(key);
      if (!isAdminUser(me) && !isOwn) {
        return res.status(403).json({ error: "Not authorized to modify this user record." });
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
  if (Object.prototype.hasOwnProperty.call(writable, 'balance')) {
    const b = Number(writable.balance);
    if (Number.isFinite(b)) {
      if (cols.has('balance_inr')) writable.balance_inr = b;
      if (cols.has('totalbalance')) writable.totalbalance = b;
      if (cols.has('totalBalance')) writable.totalBalance = b;
      if (cols.has('balance_usdt')) writable.balance_usdt = Number((b / USDT_TO_INR).toFixed(4));
    }
  }
  if (Object.prototype.hasOwnProperty.call(writable, 'totaldeposit')) {
    const d = Number(writable.totaldeposit);
    if (Number.isFinite(d)) {
      if (cols.has('total_deposit')) writable.total_deposit = d;
      if (cols.has('total_usdt_deposit')) writable.total_usdt_deposit = Number((d / USDT_TO_INR).toFixed(4));
    }
  }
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

async function unlockPrincipalIfEligible(user, db = pool) {
  const currency = String(user.activation_currency || user.activationCurrency || "").toUpperCase();
  if (currency !== "INR") return { unlocked: false, unlockAmount: 0 };
  if (user.principal_unlocked === true || user.principalUnlocked === true || user.principal_unlocked === 1) return { unlocked: false, unlockAmount: 0 };
  const active = await directActiveCount(user, db);
  if (active < 30) return { unlocked: false, unlockAmount: 0 };
  const amount = numeric(user.totaldeposit);
  if (amount <= 0) return { unlocked: false, unlockAmount: 0 };
  const next = {
    totaldeposit: 0, totalDeposit: 0,
    // Base on effectiveBalanceInr() so money parked in the USDT columns is
    // carried into the unlocked balance instead of being left behind.
    balance: effectiveBalanceInr(user) + amount,
    principal_unlocked: true, principalUnlocked: true,
    principal_unlock_amount: amount, principalUnlockAmount: amount,
    principal_unlock_currency: "INR", principalUnlockCurrency: "INR",
    principal_unlock_30_directs: true
  };
  await updateUserFields(user.auth_id || user.uid || user.id, next);
  return { unlocked: true, unlockAmount: amount };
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

  let commission = 0;
  let referrerRate = 0;
  const referrer = await findReferrerFromBuyer(buyer);
  const isSelfReferral = !!referrer && (
    String(referrer.uid || referrer.custom_uid || referrer.id) === String(buyerUid) ||
    (!!buyer?.auth_id && String(referrer.auth_id || '') === String(buyer.auth_id))
  );
  if (referrer && !isSelfReferral) {
    referrerRate = numeric(referrer.permanent_commission_rate ?? referrer.permanentCommissionRate ?? referrer.commission_rate ?? referrer.commissionRate);
    
    // Fallback to current transaction package rate if referrer doesn't have one set
    if (!referrerRate) {
      referrerRate = rate;
    } else if (referrerRate > 1) {
      referrerRate = referrerRate / 100;
    }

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

  const activeDirects = referrer ? await directActiveCount(referrer, db) : 0;
  const buyerUnlock = await unlockPrincipalIfEligible(buyer, db);
  const refUnlock = referrer ? await unlockPrincipalIfEligible(referrer, db) : {unlocked:false,unlockAmount:0};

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
      return res.json({ data: await completeSettlement(data, requestedUser.uid || requestedUser.custom_uid || requestedUser.auth_id || requestedUser.id) });
    }
    if (name === 'getTeamStats') {
      const target = (requestedUid && isAdminUser(authenticatedUser)) ? requestedUser : authenticatedUser;
      if (!target) return res.status(404).json({error:'User not found.'});
      const stats = await calculateTeamStats(target); await saveTeamStats(target, stats); return res.json({data:stats});
    }
    if (name === 'requestWithdrawal') {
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
      const activeDirect = await directActiveCount(user);
      const balance = effectiveBalanceInr(user);
      const principal = numeric(user.totaldeposit);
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
      return res.json({ data: { submitted: true, withdrawalId, message: 'Withdrawal request submitted.' } });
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
});app.get("/api/tables", async (req,res)=>{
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
      try {
        const [accs] = await pool.query('SELECT * FROM auth_accounts WHERE email=? LIMIT 1', [String(userId).toLowerCase()]);
        const admin = await findUser(BIP_JOIN_CODE);
        const adminAuthUid = String(admin && admin.auth_id || '').trim();
        panelOk = accs.length === 1 &&
          !!adminAuthUid &&
          String(accs[0].uid) === adminAuthUid &&
          verifyPassword(password, accs[0].password_hash);
      } catch (e) { console.error('panel account lookup:', e.message || e); }
    }
    if (!panelOk) {
      return res.status(401).json({ error: 'Galat User ID ya Password!' });
    }
    const admin = await findUser(BIP_JOIN_CODE);
    if (!admin) return res.status(500).json({ error: 'Platform admin account is missing.' });
    const token = await issueToken(BIP_JOIN_CODE);
    res.json({ success: true, token, uid: BIP_JOIN_CODE });
  } catch (e) {
    console.error('panel-login', e);
    res.status(500).json({ error: e.message || 'Admin panel login failed.' });
  }
});

// Withdrawal status transitions used by the Admin Panel. Rejecting /
// cancelling a request that already deducted balance refunds it once
// (balance_refunded guard) so the user's side reflects the decision.
app.post("/api/admin/withdrawal-status", requireAdmin, async (req, res) => {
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
    await pool.query(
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
  } catch (e) {
    console.error("audit log write:", e.message || e);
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

app.post("/api/admin/adjust-funds", requireAdmin, async (req, res) => {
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
    const user = await findUser(uid);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    const targetKey = String(user.uid || user.custom_uid || user.id);
    const deltaInr = currency === 'USDT' ? Number((amount * USDT_TO_INR).toFixed(4)) : Number(amount.toFixed(4));
    let auditPrev = null, auditNext = null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const cols = await columns('users');
      const [[fresh]] = await conn.query('SELECT `balance`, `balance_usdt`, `usdt_balance`, `totaldeposit` FROM users WHERE `uid`=? FOR UPDATE', [targetKey]);
      if (!fresh) throw new Error('User not found.');
      if (field === 'balance') {
        const currentInr = effectiveBalanceInr(fresh);
        const nextInr = action === 'add'
          ? Number((currentInr + deltaInr).toFixed(4))
          : Math.max(0, Number((currentInr - deltaInr).toFixed(4)));
        auditPrev = currentInr; auditNext = nextInr;
        const setCols = ['balance', 'balance_inr', 'totalbalance', 'balance_usdt'].filter(c => cols.has(c));
        const values = { balance: nextInr, balance_inr: nextInr, totalbalance: nextInr, balance_usdt: Number((nextInr / USDT_TO_INR).toFixed(4)) };
        if (cols.has('totalBalance')) { /* legacy camel mirror if present */ }
        await conn.query(
          `UPDATE users SET ${setCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
          [...setCols.map(c => values[c]), targetKey]
        );
      } else {
        const currentInr = numeric(fresh.totaldeposit);
        const nextInr = action === 'add'
          ? Number((currentInr + deltaInr).toFixed(4))
          : Math.max(0, Number((currentInr - deltaInr).toFixed(4)));
        auditPrev = currentInr; auditNext = nextInr;
        const setCols = ['totaldeposit', 'total_deposit', 'total_usdt_deposit'].filter(c => cols.has(c));
        const values = { totaldeposit: nextInr, total_deposit: nextInr, total_usdt_deposit: Number((nextInr / USDT_TO_INR).toFixed(4)) };
        await conn.query(
          `UPDATE users SET ${setCols.map(c => `\`${c}\`=?`).join(',')} WHERE \`uid\`=?`,
          [...setCols.map(c => values[c]), targetKey]
        );
      }
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch {}
      throw e;
    } finally {
      try { conn.release(); } catch {}
    }
    try { await refreshPlatformCounters(); } catch (e) { console.error('adjust counters:', e.message || e); }
    broadcastRealtime({ type: 'admin.funds.adjusted', uid: targetKey, field, currency, action, amount });
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: `adjust_${field}_${action}`,
      targetUid: targetKey,
      amount: deltaInr,
      metadata: { currency, requestedAmount: amount, field, action, previousInr: auditPrev, newInr: auditNext }
    });
    res.json({ success: true, uid: targetKey, field, currency, action, amount });
  } catch (e) {
    console.error('admin adjust-funds', e);
    res.status(500).json({ error: e.message || 'Unable to update user funds.' });
  }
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
    const now = Date.now();
    const [r] = await pool.query(
      'INSERT INTO notifications (user_id, title, message, status, type, timestamp) VALUES(?,?,?,?,?,?)',
      ['', 'EarningPay Update', message, 'unread', 'announcement', now]
    );
    await logAdminAction({
      adminUid: String(req.auth.user.uid || req.auth.user.custom_uid || req.auth.user.id || ""),
      action: "notification_created",
      referenceId: String(r.insertId),
      metadata: { message: message.slice(0, 200) }
    });
    broadcastRealtime({ type: 'notification.created', message });
    res.json({ success: true, id: r.insertId });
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
        telegramChannel: channels.telegramChannel || SUPPORT_DEFAULTS.telegramChannel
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
    const channels = JSON.stringify({ whatsappChannel, telegramChannel });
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

app.post("/api/admin/agent-salary/pay", requireAdmin, async (req, res) => {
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
  console.error("Unhandled Error:", err);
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
    app.listen(PORT,HOST,()=>console.log(`EarningPay Node.js + MySQL server running at http://${HOST}:${PORT}`));
  }catch(e){
    console.error("Unable to start EarningPay server:",e);
    process.exit(1);
  }
})();