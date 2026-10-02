require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const mysql = require("mysql2/promise");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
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

async function readPath(path, query = {}) {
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
    return rows[0] || null;
  }

  if (root === "users") {
    if (parts.length === 1) {
      const [rows] = await pool.query("SELECT * FROM users");
      const out = {};
      rows.forEach(r => { out[rowKey(r)] = normalizeUserRow(r); });
      return out;
    }
    const u = await findUser(parts[1]);
    return normalizeUserRow(u);
  }

  if (parts.length === 1) {
    const [rows] = await pool.query(`SELECT * FROM \`${table}\` LIMIT 5000`);
    const out = {};
    rows.forEach(r => { out[rowKey(r)] = r; });
    return out;
  }

  const pk = primaryCandidate(cols);
  if (!pk) return null;
  const [rows] = await pool.query(`SELECT * FROM \`${table}\` WHERE \`${pk}\`=? LIMIT 1`, [parts[parts.length - 1]]);
  return rows[0] || null;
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
    return { ok: true };
  }

  if (method === "PATCH" || method === "PUT") {
    await upsertRow(table, parts.slice(1), value || {}, method);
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
  const user = await findUser(authUid);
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
    broadcastRealtime({ type: 'user.created', uid: customUid, authUid });
    res.json({ uid: customUid, authUid, email, token, referralCode, referredBy });
  } catch (e) {
    console.error("register", e);
    res.status(500).json({ error: e.message || "Registration failed." });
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
  const u = req.auth.user;
  res.json({
    uid: u.uid || u.custom_uid || u.id,
    authUid: req.auth.authUid,
    email: u.email,
    name: u.name || u.fullName || u.full_name || "",
    phone: u.phone || u.mobile || "",
    user: u,
    isAdmin: isAdminUser(u)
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

    const [existing] = await pool.query("SELECT * FROM agent_applications WHERE uid=? AND status='pending' LIMIT 1", [uid]);
    if (existing.length) {
      return res.status(400).json({ error: "Agent application already pending." });
    }

    await pool.query(
      "INSERT INTO agent_applications (uid, name, phone, status, applied_at) VALUES (?, ?, ?, 'pending', NOW())",
      [uid, name, phone]
    );

    res.json({ success: true, message: "Agent application submitted successfully." });
  } catch (e) {
    console.error("Agent Apply Error:", e);
    res.status(500).json({ error: e.message || "Failed to submit agent application." });
  }
});

// -----------------------------------------------------------------------------
// Local Data Adapter
// -----------------------------------------------------------------------------

app.get("/api/local/node", async (req, res) => {
  try {
    const value = await readPath(req.query.path, req.query);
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
    await writePath(req.query.path, req.method, req.body?.value);
    broadcastRealtime({ type: "data.changed", path: String(req.query.path || ""), method: req.method });
    res.json({ ok: true, value: req.body?.value ?? null });
  } catch (e) {
    console.error("node WRITE", e);
    res.status(500).json({ error: e.message || "Unable to write data." });
  }
}
app.put("/api/local/node", nodeWrite);
app.patch("/api/local/node", nodeWrite);
app.delete("/api/local/node", nodeWrite);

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

async function updateUserFields(uid, updates) {
  const user = await findUser(uid);
  if (!user) throw new Error("User account not found.");
  const cols = await columns("users");
  const writable = pickWritable(cols, updates);
  const keys = Object.keys(writable);
  if (!keys.length) return user;
  const setSql = keys.map(k => `\`${k}\`=?`).join(",");
  const vals = keys.map(k => writable[k]);
  const pk = cols.has("auth_id") ? "auth_id" : (cols.has("uid") ? "uid" : "id");
  const idVal = user[pk];
  await pool.query(`UPDATE users SET ${setSql} WHERE \`${pk}\`=?`, [...vals, idVal]);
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

async function directActiveCount(referrer) {
  const cols = await columns("users");
  const fields = ["referred_by_user_id","referredByUserId","referrer_uid","referrerUid","referred_by_uid","referredByUid","referred_by"].filter(f => cols.has(f));
  if (!fields.length) return 0;
  const where = fields.map(f => `\`${f}\`=?`).join(" OR ");
  const [rows] = await pool.query(`SELECT * FROM users WHERE (${where})`, fields.map(() => referrer.auth_id || referrer.uid || referrer.id));
  return rows.filter(u => numeric(u.totaldeposit) > 0 || u.isDeposited === 1 || u.isDeposited === true || String(u.activation_status || "").toLowerCase() === "active").length;
}

async function unlockPrincipalIfEligible(user) {
  const currency = String(user.activation_currency || user.activationCurrency || "").toUpperCase();
  if (currency !== "INR") return { unlocked: false, unlockAmount: 0 };
  if (user.principal_unlocked === true || user.principalUnlocked === true || user.principal_unlocked === 1) return { unlocked: false, unlockAmount: 0 };
  const active = await directActiveCount(user);
  if (active < 30) return { unlocked: false, unlockAmount: 0 };
  const amount = numeric(user.totaldeposit);
  if (amount <= 0) return { unlocked: false, unlockAmount: 0 };
  const next = {
    totaldeposit: 0, totalDeposit: 0,
    balance: numeric(user.balance) + amount,
    principal_unlocked: true, principalUnlocked: true,
    principal_unlock_amount: amount, principalUnlockAmount: amount,
    principal_unlock_currency: "INR", principalUnlockCurrency: "INR",
    principal_unlock_30_directs: true
  };
  await updateUserFields(user.auth_id || user.uid || user.id, next);
  return { unlocked: true, unlockAmount: amount };
}

async function settleSuccessfulPayment(data, buyerUid) {
  const paymentId = String(data.paymentId || data.transactionId || "").trim();
  const currency = String(data.currency || "INR").toUpperCase();
  const packageAmount = numeric(data.packageAmount);
  const packageName = String(data.packageName || "");
  if (!paymentId) throw new Error("Payment ID is required.");
  if (!(packageAmount > 0)) throw new Error("Package amount is invalid.");
  if (!["INR","USDT"].includes(currency)) throw new Error("Unsupported currency.");

  const pcols = await columns("processed_payments");
  if (pcols.has("payment_id")) {
    const [rows] = await pool.query("SELECT * FROM processed_payments WHERE payment_id=? LIMIT 1", [paymentId]);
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
    buyer = await updateUserFields(buyerUid, buyerUpdates);
  }

  let commission = 0;
  let referrerRate = 0;
  const referrer = await findReferrerFromBuyer(buyer);
  if (referrer && String(referrer.auth_id || referrer.uid || referrer.id) !== String(buyerUid)) {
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
        const [r] = await pool.query("SELECT * FROM referral_commissions WHERE payment_id=? LIMIT 1", [rcId]);
        already = r.length > 0;
      }
      if (!already) {
        const refUid = referrer.auth_id || referrer.uid || referrer.id;
        const refBalance = numeric(referrer.balance);
        await updateUserFields(refUid, {
          balance: refBalance + commission,
          totalbalance: refBalance + commission,
          totalBalance: refBalance + commission,
          total_earning: numeric(referrer.total_earning ?? referrer.totalEarning) + commission,
          totalEarning: numeric(referrer.total_earning ?? referrer.totalEarning) + commission,
          monthly_earning: numeric(referrer.monthly_earning ?? referrer.monthlyEarning) + commission,
          today_earning: numeric(referrer.today_earning ?? referrer.todayEarning) + commission,
          last_referral_commission: commission,
          last_referral_commission_rate: referrerRate,
          last_referral_payment_id: paymentId
        });
        const obj = {
          payment_id: paymentId,
          buyer_uid: buyerUid,
          referrer_uid: refUid,
          deposit_value_inr: depositValueInr,
          commission_rate: referrerRate * 100,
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
          await pool.query(`INSERT INTO referral_commissions (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>writable[k]));
        }
      }
    }
  }

  const buyerUnlock = await unlockPrincipalIfEligible(buyer);
  const refUnlock = referrer ? await unlockPrincipalIfEligible(referrer) : {unlocked:false,unlockAmount:0};

  if (pcols.has("payment_id")) {
    const obj = { payment_id: paymentId, uid: buyerUid, status: "settled", commission, currency, package_amount: packageAmount, package_name: packageName, settled_at: now };
    const writable = pickWritable(pcols, obj);
    const keys = Object.keys(writable);
    if (keys.length) {
      await pool.query(`INSERT INTO processed_payments (${keys.map(k=>`\`${k}\``).join(",")}) VALUES (${keys.map(()=>"?").join(",")})`, keys.map(k=>writable[k]));
    }
  }

  return {
    settled: true,
    paymentId,
    commission,
    referrerRate,
    depositValueInr,
    activeDirectUsers: referrer ? await directActiveCount(referrer) : 0,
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

async function settleCompanyRecord(paymentId, buyerUid, currency, packageAmount, commission, now) {
  const grossInr = currency === 'USDT' ? Number((packageAmount * USDT_TO_INR).toFixed(2)) : Number(packageAmount.toFixed(2));
  const net = Number((grossInr - numeric(commission)).toFixed(2));
  const [rows] = await pool.query('SELECT id FROM company_settlements WHERE payment_id=? LIMIT 1', [paymentId]);
  if (!rows.length) {
    await pool.query(`INSERT INTO company_settlements(payment_id,buyer_uid,currency,package_amount,gross_inr,commission_inr,company_net_inr,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,
      [paymentId,buyerUid,currency,packageAmount,grossInr,numeric(commission),net,'settled',now]);
  }
  const cols = await columns('platform_stats');
  if (cols.size) {
    const [r] = await pool.query('SELECT * FROM platform_stats LIMIT 1');
    const current = r[0] || {};
    const updates = {};
    for (const f of ['total_deposits','totalDeposit','total_deposit','company_revenue','companyRevenue','total_revenue','totalRevenue']) if (cols.has(f)) updates[f] = numeric(current[f]) + grossInr;
    for (const f of ['total_commissions','totalCommission','total_commission']) if (cols.has(f)) updates[f] = numeric(current[f]) + numeric(commission);
    for (const f of ['company_net','companyNet','net_revenue','netRevenue']) if (cols.has(f)) updates[f] = numeric(current[f]) + net;
    for (const f of ['updated_at','updatedAt']) if (cols.has(f)) updates[f] = now;
    if (Object.keys(updates).length) {
      if (r[0]) {
        const set = Object.keys(updates).map(k=>`\`${k}\`=?`).join(',');
        await pool.query(`UPDATE platform_stats SET ${set}`, Object.values(updates));
      } else {
        const keys=Object.keys(updates); await pool.query(`INSERT INTO platform_stats (${keys.map(k=>`\`${k}\``).join(',')}) VALUES (${keys.map(()=>'?').join(',')})`, keys.map(k=>updates[k]));
      }
    }
  }
  return {grossInr, commissionInr:numeric(commission), companyNetInr:net};
}

async function completeSettlement(data, buyerUid) {
  const result = await settleSuccessfulPayment(data, buyerUid);
  if (result.duplicate) return result;
  const now = new Date();
  const company = await settleCompanyRecord(result.paymentId, buyerUid, String(data.currency || 'INR').toUpperCase(), numeric(data.packageAmount), result.commission, now);
  const buyer = await findUser(buyerUid);
  if (buyer) {
    const stats = await calculateTeamStats(buyer);
    await saveTeamStats(buyer, stats);
    result.directTotal = stats.directTotal;
    result.directActive = stats.directActive;
    result.indirectTotal = stats.indirectTotal;
    result.totalTeam = stats.teamTotal;
  }
  const all = await loadAllUsers();
  const impacted = [];
  for (const u of all) {
    const ids = userIdentifiers(u);
    const buyerIds = userIdentifiers(buyer || {});
    const linked = referralValues(buyer || {}).some(v => ids.has(v)) || referralValues(u).some(v => buyerIds.has(v));
    if (linked || String(u.uid || u.id || u.auth_id) === String(buyerUid)) impacted.push(u);
  }
  for (const u of impacted.slice(0, 1000)) await saveTeamStats(u, await calculateTeamStats(u));
  broadcastRealtime({ type:'settlement.completed', paymentId:result.paymentId, buyerUid, ...company, directTotal:result.directTotal, directActive:result.directActive, indirectTotal:result.indirectTotal, totalTeam:result.totalTeam });
  return { ...result, ...company };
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
      return res.json({ data: await completeSettlement(data, requestedUser.auth_id || requestedUser.uid || requestedUser.id) });
    }
    if (name === 'getTeamStats') {
      const target = (requestedUid && isAdminUser(authenticatedUser)) ? requestedUser : authenticatedUser;
      if (!target) return res.status(404).json({error:'User not found.'});
      const stats = await calculateTeamStats(target); await saveTeamStats(target, stats); return res.json({data:stats});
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
});

app.get("/api/tables", async (req,res)=>{
  try {
    const [rows] = await pool.query("SHOW TABLES");
    res.json(rows);
  } catch(e){ res.status(500).json({error:e.message}); }
});

app.get("/api/admin/all-data", requireAdmin, async (req,res)=>{
  try {
    const names=["users","deposits","payments","processedPayments","referralCommissions","withdrawals","agentSalaryRules","agentSalaryHistory","notifications","platformStats","supportSettings","agentApplications"];
    const out={};
    for(const n of names) out[n]=await readPath(n);
    res.json(out);
  } catch(e){ res.status(500).json({error:e.message}); }
});

app.get("/api/users", requireAuth, async (req,res)=>{
  try { res.json(await readPath("users")); } catch(e){ res.status(500).json({error:e.message}); }
});

app.use((err,req,res,next)=>{
  console.error("Unhandled Error:", err);
  res.status(500).json({error:"Internal server error."});
});

(async()=>{
  try{
    await pool.query("SELECT 1");
    await ensureAuthTable();
    app.listen(PORT,HOST,()=>console.log(`EarningPay Node.js + MySQL server running at http://${HOST}:${PORT}`));
  }catch(e){
    console.error("Unable to start EarningPay server:",e);
    process.exit(1);
  }
})();