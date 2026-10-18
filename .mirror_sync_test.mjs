// ---------------------------------------------------------------------------
// MONEY-MIRROR SYNC regression suite — root fix for the Admin Panel bug where
// a user "reset to zero" still displayed USDT: $1 (and stale deposit values).
//
// ROOT CAUSE: the Admin Panel writes users rows through the generic PATCH path
// (/api/local/node -> upsertRow), which updated ONLY the written column while
// the panel reads mirror columns (total_deposit / total_usdt_deposit /
// balance_inr ...). A reset wrote canonical `totaldeposit = 0` but the stale
// mirrors (total_deposit = 100, total_usdt_deposit = 1) survived.
//
// FIX UNDER TEST: syncUserMoneyMirrors() in sarver.js now runs inside BOTH
// upsertRow and updateUserFields, in BOTH directions, so every single-column
// write keeps every mirror consistent. Suite also verifies the user-facing
// /api/payment-options exposure of RuPayX availability (no token leak) and
// the demo-checkout flag semantics in the test (non-production) runtime.
// Runs against the isolated test DB through .e2e_env.mjs — NEVER the live DB.
// ---------------------------------------------------------------------------
import mysql from 'mysql2/promise';
import fs from 'fs';

const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer, dbConfig, TEST_DB } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };

async function j(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  return { status: res.status, d };
}

const db = await mysql.createConnection(dbConfig({ decimalNumbers: true }));
const uid = 'UMT' + Date.now().toString(36).toUpperCase();

// Admin session (same panel-login path the real Admin Panel uses).
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d && al.d.token, 'main admin panel-login -> token', al.d);
const TOK = al.d.token;

// Scratch user with the FULL mirror set in a known state.
// NOTE: MySQL column names are case-insensitive — totalbalance/totalBalance
// are the same physical column in this schema.
await db.query(
  `INSERT INTO users (uid, custom_uid, name, balance, balance_inr, totalbalance, balance_usdt, totaldeposit, total_deposit, total_usdt_deposit)
   VALUES (?,?,?,?,?,?,?,?,?,?)`,
  [uid, uid, 'Mirror Test', 0, 0, 0, 0, 0, 0, 0]
);

const row = async () => {
  const [r] = await db.query('SELECT * FROM users WHERE uid=?', [uid]);
  return r[0] || {};
};
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.0001;

// --- 1. Canonical balance write syncs every mirror -------------------------
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { balance: 500 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'PATCH {balance:500} accepted', r.d);
  const u = await row();
  check(near(u.balance, 500) && near(u.balance_inr, 500) && near(u.totalbalance, 500),
    'balance write -> balance_inr/totalbalance mirrors synced', u);
  check(near(u.balance_usdt, 5), 'balance write -> balance_usdt mirror derived at USDT_TO_INR=100', u.balance_usdt);
}

// --- 2. Canonical deposit write syncs deposit mirrors (the reported bug) ----
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { totaldeposit: 100 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'PATCH {totaldeposit:100} accepted', r.d);
  const u = await row();
  check(near(u.totaldeposit, 100) && near(u.total_deposit, 100), 'totaldeposit write -> total_deposit mirror synced', u);
  check(near(u.total_usdt_deposit, 1), 'totaldeposit:100 -> total_usdt_deposit mirror = 1 (the old phantom $1 value)', u.total_usdt_deposit);
}

// --- 3. THE BUG SCENARIO: reset canonical to zero -> no stale mirrors -------
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { totaldeposit: 0, balance: 0 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'reset PATCH {totaldeposit:0, balance:0} accepted', r.d);
  const u = await row();
  check(near(u.totaldeposit, 0) && near(u.total_deposit, 0), 'reset -> total_deposit mirror is 0 (no stale deposit)', u);
  check(near(u.total_usdt_deposit, 0), 'reset -> total_usdt_deposit mirror is 0 (USDT: $1 phantom gone)', u.total_usdt_deposit);
  check(near(u.balance, 0) && near(u.balance_inr, 0) && near(u.balance_usdt, 0), 'reset -> balance mirrors are 0', u);
}

// --- 4. Mirror-first writes (reverse direction) ----------------------------
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { total_deposit: 200 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'PATCH mirror {total_deposit:200} accepted', r.d);
  const u = await row();
  check(near(u.totaldeposit, 200) && near(u.total_deposit, 200) && near(u.total_usdt_deposit, 2),
    'mirror-first write syncs canonical totaldeposit + USDT mirror', u);
}
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { balance_inr: 300 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'PATCH mirror {balance_inr:300} accepted', r.d);
  const u = await row();
  check(near(u.balance, 300) && near(u.totalbalance, 300) && near(u.balance_usdt, 3),
    'balance_inr mirror-first write syncs canonical balance + mirrors', u);
}
{
  const r = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(uid), { value: { total_usdt_deposit: 3 } }, TOK);
  check(r.status === 200 && r.d && r.d.ok, 'PATCH mirror {total_usdt_deposit:3} accepted', r.d);
  const u = await row();
  check(near(u.totaldeposit, 300) && near(u.total_deposit, 300) && near(u.total_usdt_deposit, 3),
    'USDT-only deposit write derives the INR deposit pair', u);
}

// --- 5. Read-back through the API the Admin Panel actually uses ------------
{
  const r = await j('GET', '/api/local/node?path=users/' + encodeURIComponent(uid), null, TOK);
  const v = (r.d && r.d.value) || {};
  check(r.status === 200 && near(v.totaldeposit, 300) && near(v.total_deposit, 300) && near(v.total_usdt_deposit, 3),
    'panel GET path returns consistent deposit trio', v);
  check(near(v.balance, 300) && near(v.balance_inr, 300) && near(v.balance_usdt, 3),
    'panel GET path returns consistent balance set', v);
}

// --- 6. Non-admin self-write can never move money via mirrors --------------
{
  // Regular user session (create one).
  const em = 'mt_' + Date.now() + '@test.local';
  const reg = await j('POST', '/api/auth/register', { name: 'Mirror Normal', phone: '9' + String(Date.now()).slice(-9), email: em, password: 'pass1234', referralCode: '' });
  let userToken = null, selfUid = null;
  if (reg.status === 200 || reg.status === 201) { selfUid = reg.d && (reg.d.uid || (reg.d.user && reg.d.user.uid)); }
  const lt = await j('POST', '/api/auth/login', { email: em, password: 'pass1234' });
  userToken = lt.d && lt.d.token;
  if (!selfUid) {
    const [[u]] = await db.query('SELECT uid FROM users WHERE email=? LIMIT 1', [em]);
    selfUid = u && u.uid;
  }
  check(!!userToken && !!selfUid, 'regular user session available', { status: lt.status, selfUid });
  if (userToken && selfUid) {
    const [[before]] = await db.query('SELECT balance, balance_inr, totaldeposit FROM users WHERE uid=?', [selfUid]);
    const evil = await j('PATCH', '/api/local/node?path=users/' + encodeURIComponent(selfUid), { value: { balance_inr: 999999, balance: 999999, totaldeposit: 999999 } }, userToken);
    const [[u2]] = await db.query('SELECT balance, balance_inr, totaldeposit FROM users WHERE uid=?', [selfUid]);
    check(!(Number(u2.balance) >= 999999) && !(Number(u2.totaldeposit) >= 999999) && !(Number(u2.balance_inr) >= 999999),
      'non-admin cannot inflate balance/deposits through PATCH (financial fields filtered)', { before, u2 });
    // The mirror-sync helper must NOT widen the filter: it runs on the
    // already-filtered object, so no derived sibling may appear either.
    check(evil.status === 200 && near(u2.balance, before.balance) && near(u2.totaldeposit, before.totaldeposit),
      'self-row PATCH leaves money columns untouched (no mirror-escalation side channel)', u2);
  }
}

// --- 7. /api/payment-options: RuPayX availability exposure, no secrets ------
{
  const r = await j('GET', '/api/payment-options');
  check(r.status === 200 && Array.isArray(r.d && r.d.data), 'payment-options readable without auth', r.d && r.d.status);
  const list = (r.d && r.d.data) || [];
  const rx = list.find(o => o.method === 'rupayx_inr');
  check(!!rx, 'payment-options includes user-facing rupayx_inr entry', list.map(o => o.method));
  check(rx && rx.enabled === false, 'ruPayX reported NOT available while token/live are off (no dead button, no fake live flow)', rx);
  check(rx && typeof rx.config === 'object' && !JSON.stringify(rx).includes('token'),
    'ruPayX entry leaks no token material', rx);
  const demo = list.find(o => o.method === 'demo_checkout');
  check(demo && demo.enabled === true, 'demo_checkout available in TEST runtime (dev/test isolation: enabled outside production)', demo);
}

// --- 8. Demo isolation gate is compiled into the production runtime path ----
{
  // Static proof: the production gate exists server-side for BOTH the option
  // flag and the callable settlement (jsdom-free source assertion).
  const src = fs.readFileSync(new URL('./sarver.js', import.meta.url), 'utf8');
  check(src.includes('isProductionRuntime()'), 'server defines the production runtime gate');
  check(/if \(String\(r\.method\) === 'demo_checkout' && prod && enabled\)/.test(src),
    'payment-options forces demo_checkout OFF in production');
  const callable = src.slice(src.indexOf('app.post("/api/callable/:name"'), src.indexOf("if (name === 'submitDepositRequest')"));
  check(callable.includes('isProductionRuntime()') && callable.includes('Demo checkout is not available in production'),
    'client-side settlement path refuses in production (no fake success can credit a real wallet)');
}

// --- Cleanup ----------------------------------------------------------------
await db.query('DELETE FROM users WHERE uid=?', [uid]);
await db.end();

console.log(`\nmirror_sync_test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
