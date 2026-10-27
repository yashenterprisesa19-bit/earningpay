// ---------------------------------------------------------------------------
// FIX E — SERVER-ENFORCED LIVE/DEMO PAYMENT MODE
// Isolated E2E against earningpay_test @3999. Verifies: default DEMO mode,
// Main-Admin-only + confirmation-gated switching with audit trail, DEMO
// blocking every gateway entry point even when the token/live switch are
// configured, LIVE refusing the client-side (demo) settlement path so a demo
// callback can never credit a wallet, and the mode being reported to UIs.
// Restores the shared test DB to DEMO (the safe default) at the end.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const getMode = async () => { const r = await j('GET', '/api/payment-mode'); return r.d.data && r.d.data.mode; };
let phoneSeq = 0;
async function registerUser(tag) {
  const ts = Date.now();
  const email = `pm${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `PM ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// ---------------- setup ----------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.role === 'main', 'main admin panel-login', al.d && al.d.role);
const TOK = al.d.token;

const ts = Date.now();
const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support PM', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
const SECTOK = secLogin.d && secLogin.d.token;

// ===========================================================================
// 1. DEFAULT IS DEMO — including when the setting row is missing entirely
// ===========================================================================
await db.query("DELETE FROM payment_options WHERE method='payment_mode'");
let r = await j('GET', '/api/payment-mode');
check(r.status === 200 && r.d.data && r.d.data.mode === 'demo', 'default payment mode is DEMO when no setting row exists', r.d);
const rebuilt = await one("SELECT * FROM payment_options WHERE method='payment_mode'");
check(!!rebuilt, 'default payment_mode row is re-seeded by the server', rebuilt && { enabled: rebuilt.enabled });
check(String((()=>{try{return JSON.parse(rebuilt.config_json).mode}catch(e){return null}})()) === 'demo',
  're-seeded default config is demo', rebuilt && rebuilt.config_json);
check(await getMode() === 'demo', 'mode reads DEMO', await getMode());

// ===========================================================================
// 2. AUTHORIZATION — only the Main Admin, and only with explicit confirmation
// ===========================================================================
r = await j('GET', '/api/payment-mode');
check(r.status === 200, 'mode read is public (UIs label themselves)', r.status);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'CONFIRM' });
check(r.status === 401, 'mode switch: no token -> 401', r.status);
check(!!SECTOK, 'support admin login', secLogin.d && secLogin.d.role);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'CONFIRM' }, SECTOK);
check(r.status === 403, 'mode switch: support role -> 403 (only Main Admin)', r.status);
r = await j('POST', '/api/admin/payment-mode', { mode: 'banana' }, TOK);
check(r.status === 400, 'mode switch: invalid mode -> 400', r.status);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live' }, TOK);
check(r.status === 400 && /Confirmation required/i.test(r.d.error || ''), 'mode switch without confirmation -> 400', r.d);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'yes' }, TOK);
check(r.status === 400, 'mode switch with wrong confirmation -> 400', r.d);
check(await getMode() === 'demo', 'failed attempts leave the mode in DEMO', await getMode());

// ===========================================================================
// 3. DEMO BLOCKS THE REAL GATEWAY even when token + live switch are configured
// ===========================================================================
r = await j('POST', '/api/admin/rupayx/settings',
  { baseUrl: 'http://127.0.0.1:1/api', apiToken: 'PM_TEST_TOKEN', liveEnabled: true }, TOK);
check(r.status === 200 && r.d.data && r.d.data.liveEnabled === true, 'gateway configured (token + live) for the mode test', r.d.data);
const USER = await registerUser('BUY');
const pendingBefore = Number((await one("SELECT COUNT(*) c FROM payments WHERE extra_data LIKE '%\"source\":\"rupayx\"%' AND status='pending' AND payment_id LIKE 'RUPAYX_%'")).c);

r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Starter Pack' }, USER.token);
check(r.status === 503 && /Demo Payment Mode/i.test(r.d.error || ''),
  'DEMO blocks pay-in even with a fully configured live gateway', { status: r.status, error: r.d.error });
check(String(r.d.error || '').indexOf('PM_TEST_TOKEN') === -1, 'blocked response leaks no token', r.d.error);
r = await j('POST', '/api/admin/rupayx/payout', { amount: 500, method: 'upi', upiId: 'a@b', accountHolder: 'X' }, TOK);
check(r.status === 503, 'DEMO blocks payouts (no real-money payout possible)', r.status);
r = await j('GET', '/api/admin/rupayx/connectivity', null, TOK);
check(r.status === 503, 'DEMO blocks the connectivity probe (no gateway call)', r.status);
r = await j('GET', '/api/admin/rupayx/wallet-balance', null, TOK);
check(r.status === 503, 'DEMO blocks wallet-balance (no gateway call)', r.status);

// Demo transactions stay identifiable: a blocked DEMO pay-in leaves no new
// gateway order row behind (pending-row count is compared, not timestamps).
const pendingAfter = Number((await one("SELECT COUNT(*) c FROM payments WHERE extra_data LIKE '%\"source\":\"rupayx\"%' AND status='pending' AND payment_id LIKE 'RUPAYX_%'")).c);
check(pendingAfter === pendingBefore, 'blocked DEMO pay-in created no gateway order row', { before: pendingBefore, after: pendingAfter });

// UI-facing availability: users are never shown a dead live button in DEMO.
r = await j('GET', '/api/payment-options');
const rxOpt = ((r.d.data || []).find(x => x.method === 'rupayx_inr'));
check(r.d.mode === 'demo', 'payment-options reports mode=demo', r.d.mode);
check(!!rxOpt && rxOpt.enabled === false, 'DEMO mode: real gateway hidden from the deposit screen', rxOpt);
check(!!rxOpt && rxOpt.config && rxOpt.config.mode === 'demo', 'availability probe carries the mode for UI labelling', rxOpt && rxOpt.config);
check(!JSON.stringify(r.d).includes('PM_TEST_TOKEN'), 'payment-options never serializes the gateway token', null);

// ===========================================================================
// 4. SWITCH TO LIVE (Main Admin + confirmation) — audited, token-free
// ===========================================================================
const auditsBefore = Number((await one("SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE action='payment_mode_changed'")).c);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'CONFIRM' }, TOK);
check(r.status === 200 && r.d.data && r.d.data.mode === 'live' && r.d.data.previous === 'demo',
  'Main Admin switches DEMO -> LIVE with confirmation', r.d.data);
check(await getMode() === 'live', 'mode reads live', await getMode());
const auditsAfter = Number((await one("SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE action='payment_mode_changed'")).c);
check(auditsAfter === auditsBefore + 1, 'mode change written to the admin audit ledger', { before: auditsBefore, after: auditsAfter });
const lastAudit = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='payment_mode_changed' ORDER BY id DESC LIMIT 1");
check(!!lastAudit && String(lastAudit.metadata_json || '').includes('live') && !String(lastAudit.metadata_json || '').includes('PM_TEST_TOKEN'),
  'audit records from/to mode WITHOUT any credential', lastAudit && String(lastAudit.metadata_json).slice(0, 200));

// In LIVE the mode gate opens: the call proceeds past the demo guard (it then
// fails reaching the deliberately unreachable mock URL — 502, NOT 503/demo).
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Starter Pack' }, USER.token);
check(!(r.status === 503 && /Demo Payment Mode/i.test(r.d.error || '')),
  'LIVE mode: demo guard no longer blocks the gateway call', { status: r.status, error: r.d.error });
check(r.status === 400 || r.status === 502, 'LIVE mode: unreachable gateway -> transport error (no fake success)', { status: r.status, error: r.d.error });

// ===========================================================================
// 5. LIVE REFUSES THE CLIENT-SIDE (DEMO) SETTLEMENT PATH
// A browser/demo response must never credit a wallet while LIVE is active.
// ===========================================================================
const balBefore = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [USER.uid]);
r = await j('POST', '/api/callable/settleSuccessfulPayment', {
  uid: USER.uid,
  data: { paymentId: 'DEMO_FAKE_' + ts, currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' }
}, USER.token);
check(r.status === 403 && /Live Payment Mode/i.test(r.d.error || ''),
  'LIVE mode: demo/browser settlement refused (403) — demo cannot credit a wallet', { status: r.status, error: r.d.error });
const balAfter = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [USER.uid]);
check(Number(balAfter.totaldeposit) === Number(balBefore.totaldeposit) && Number(balAfter.balance) === Number(balBefore.balance),
  'refused demo settlement left the wallet untouched', { before: balBefore, after: balAfter });
const fakeRow = await one("SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?", ['DEMO_FAKE_' + ts]);
check(Number(fakeRow.c) === 0, 'no processed_payment row created by the refused demo settlement', fakeRow.c);

// Real gateway availability is now advertised to the UI (still token-free).
r = await j('GET', '/api/payment-options');
const rxLiveOpt = ((r.d.data || []).find(x => x.method === 'rupayx_inr'));
check(r.d.mode === 'live' && !!rxLiveOpt && rxLiveOpt.config && rxLiveOpt.config.mode === 'live',
  'LIVE mode is reported to the UIs', rxLiveOpt && rxLiveOpt.config);
check(!JSON.stringify(r.d).includes('PM_TEST_TOKEN'), 'live availability response still carries no token', null);

// ===========================================================================
// 6. RESTORE — the shared test DB goes back to the safe DEMO default
// ===========================================================================
r = await j('POST', '/api/admin/payment-mode', { mode: 'demo', confirm: 'CONFIRM' }, TOK);
check(r.status === 200 && r.d.data.mode === 'demo', 'LIVE -> DEMO restored by Main Admin', r.d.data);
check(await getMode() === 'demo', 'final mode is DEMO', await getMode());
await j('POST', '/api/admin/rupayx/settings', { liveEnabled: false, clearToken: true }, TOK);
r = await j('GET', '/api/admin/rupayx/settings', null, TOK);
check(r.d.data && r.d.data.apiTokenSet === false && r.d.data.liveEnabled === false, 'gateway credentials cleared from the shared test DB', r.d.data);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
