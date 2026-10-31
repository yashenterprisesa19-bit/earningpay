// ---------------------------------------------------------------------------
// RUPAYX GATEWAY ADAPTER — isolated E2E against a LOCAL MOCK gateway.
// Never touches real money or the live provider. earningpay_test @3999.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
let phoneSeq = 0;
async function registerUser(tag) {
  const email = `rx${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `RX ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email, phone };
}

// ---------------- LOCAL MOCK GATEWAY (docs-shaped responses) ----------------
const mockState = { payStatus: 'PENDING', payAmount: null, lastToken: null, lastBodyToken: null, lastOrderBody: null, lastStatusQueryToken: null, lastPayoutBody: null, lastWalletCall: false, port: 0, payouts: {}, payoutCreates: 0, payoutStatusOverride: null };
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/__set') {
      if (u.searchParams.get('pay')) mockState.payStatus = u.searchParams.get('pay');
      // Optional amount echo (the LIVE gateway echoes `amount` on order-status).
      // amt=none clears it so responses keep their original shape.
      if (u.searchParams.has('amt')) {
        const a = u.searchParams.get('amt');
        mockState.payAmount = (a === '' || a === 'none') ? null : Number(a);
      }
      // Payout lifecycle control: __set?payout=SUCCESS|REJECTED|PROCESSING…
      // changes what GET /api/payout-status answers for KNOWN payouts.
      if (u.searchParams.has('payout')) {
        const p = u.searchParams.get('payout');
        mockState.payoutStatusOverride = (p === '' || p === 'none') ? null : String(p).toUpperCase();
      }
      return send(200, { ok: true, payStatus: mockState.payStatus, payAmount: mockState.payAmount, payoutStatusOverride: mockState.payoutStatusOverride });
    }
    const tok = req.headers['x-api-token'];
    mockState.lastToken = tok === undefined ? null : String(tok);
    if (tok !== 'SECRET_TOKEN_ABC') return send(401, { status: 'error', message: 'unauthorized' });
    if (req.method === 'POST' && u.pathname === '/api/create-order') {
      const b = JSON.parse(body || '{}');
      mockState.lastOrderBody = b;
      mockState.lastBodyToken = b.user_token === undefined ? null : String(b.user_token);
      if (!b.user_token) return send(400, { status: 'error', message: 'user_token required' });
      if (!b.order_id || !b.redirect_url || !(Number(b.amount) >= 1)) return send(400, { status: 'error', message: 'missing required field' });
      return send(200, { status: 'success', message: 'ok', order_id: b.order_id, amount: b.amount, payment_url: `http://127.0.0.1:${mockState.port}/pay?order_id=${b.order_id}` });
    }
    if (req.method === 'GET' && u.pathname === '/api/order-status') {
      const oid = u.searchParams.get('order_id');
      mockState.lastStatusQueryToken = u.searchParams.get('user_token');
      if (!u.searchParams.get('user_token')) return send(401, { status: 'error', message: 'user_token required' });
      // Mirror the LIVE gateway (probed 2026-10-21): a valid token +
      // nonexistent order returns 404 {"message":"Order not found."} — this
      // is exactly what the documented connectivity probe relies on.
      if (String(oid || '').startsWith('RUPAYX_PROBE_')) return send(404, { status: false, message: 'Order not found.' });
      const statusBody = { payment_status: mockState.payStatus, utr: 'MOCKUTR-' + String(oid).slice(-8) + '-' + Date.now(), method: 'UPI' };
      if (mockState.payAmount !== null && mockState.payAmount !== undefined && !Number.isNaN(mockState.payAmount)) statusBody.amount = mockState.payAmount;
      return send(200, statusBody);
    }
    if (req.method === 'POST' && u.pathname === '/api/create-payout') {
      const b = JSON.parse(body || '{}');
      mockState.lastPayoutBody = b;
      mockState.payoutCreates++;
      // Docs: account_holder required for BOTH bank and UPI; bank also needs
      // bank_name + ifsc_code.
      if (!b.account_holder) return send(400, { status: 'error', message: 'account_holder required' });
      if (b.method === 'bank' && (!b.bank_name || !b.ifsc_code || !b.account_number)) return send(400, { status: 'error', message: 'bank fields required' });
      if (b.method === 'upi' && (!b.upi_id || !b.account_holder)) return send(400, { status: 'error', message: 'upi_id required' });
      if (!(Number(b.amount) > 0)) return send(400, { status: 'error', message: 'amount required' });
      // Store the payout so GET /api/payout-status can find it (and 404s for
      // ids it has never seen — mirroring the documented behaviour).
      const pid = String(b.payout_id || ('PO' + Date.now()));
      mockState.payouts[pid] = { payout_id: pid, amount: b.amount, fee: 0, net_amount: b.amount, method: b.method, status: 'PENDING', created_at: new Date().toISOString(), processed_at: null };
      return send(200, { payout_id: pid, amount: b.amount, fee: 0, net_amount: b.amount, method: b.method, status: 'PENDING' });
    }
    // Owner-supplied READ-ONLY endpoint: GET /api/wallet-balance?user_token=
    // Doubles as the safe connectivity check — no money moves.
    if (req.method === 'GET' && u.pathname === '/api/wallet-balance') {
      mockState.lastWalletCall = { token: u.searchParams.get('user_token'), method: req.method };
      if (!u.searchParams.get('user_token')) return send(401, { status: 'error', message: 'user_token required' });
      return send(200, { status: 'success', balance: 12345.67, currency: 'INR' });
    }
    if (req.method === 'GET' && u.pathname === '/api/payout-status') {
      const pid = String(u.searchParams.get('payout_id') || '');
      const known = mockState.payouts[pid];
      // Mirror the live gateway: unknown payout id -> 404 "Payout not found."
      if (!known) return send(404, { status: false, message: 'Payout not found.' });
      const st = mockState.payoutStatusOverride || known.status;
      const out = Object.assign({}, known, { status: st });
      if (st === 'SUCCESS') out.processed_at = out.processed_at || new Date().toISOString();
      return send(200, out);
    }
    send(404, { status: 'error', message: 'not found' });
  });
});
await new Promise(res => mock.listen(0, '127.0.0.1', res));
mockState.port = mock.address().port;
const MOCK_BASE = `http://127.0.0.1:${mockState.port}/api`;
const setMock = async pay => { await fetch(`http://127.0.0.1:${mockState.port}/__set?pay=${pay}`); };
const setMockAmt = async amt => { await fetch(`http://127.0.0.1:${mockState.port}/__set?amt=${amt}`); };
const setPayout = async st => { await fetch(`http://127.0.0.1:${mockState.port}/__set?payout=${st}`); };

// ---------------- setup ----------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.role === 'main', 'main admin panel-login', al.d && al.d.role);
const TOK = al.d.token;
// Reset any state left by a previous run so the initial-state assertions are
// deterministic (shared persistent test database).
await j('POST', '/api/admin/rupayx/settings', { clearToken: true, liveEnabled: false }, TOK);
const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support RX', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
const SECTOK = secLogin.d && secLogin.d.token;

// ===========================================================================
// 1. SETTINGS — masked token, role enforcement, validation
// ===========================================================================
let r = await j('GET', '/api/admin/rupayx/settings', null, TOK);
check(r.status === 200 && r.d.data && r.d.data.apiTokenSet === false && r.d.data.liveEnabled === false,
  'settings: initial state blocked/unconfigured', r.d.data);
check(!JSON.stringify(r.d).includes('api_token'), 'settings: response never carries api_token key', Object.keys(r.d.data || {}));
r = await j('POST', '/api/admin/rupayx/settings', { baseUrl: 'not a url', apiToken: 'x' }, TOK);
check(r.status === 400, 'settings: invalid base URL -> 400', r.status);
r = await j('POST', '/api/admin/rupayx/settings', { liveEnabled: true }, TOK);
check(r.status === 400, 'settings: live without token -> 400', r.status);
r = await j('POST', '/api/admin/rupayx/settings', { baseUrl: MOCK_BASE, apiToken: 'SECRET_TOKEN_ABC', liveEnabled: true }, TOK);
check(r.status === 200 && r.d.data.apiTokenSet === true && r.d.data.liveEnabled === true, 'settings: token + live saved', r.d.data);
check(!JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'settings: token NOT echoed back', r.d);
r = await j('GET', '/api/admin/rupayx/settings', null, TOK);
check(r.status === 200 && !JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'settings GET: token masked (write-only)', r.d);
r = await j('POST', '/api/admin/payment-options/update', { method: 'rupayx_inr', enabled: false }, TOK);
check(r.status === 200 && !JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'payment-options update: token stripped from response', r.d);
r = await j('GET', '/api/admin/all-data', null, TOK);
check(r.status === 200 && !JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'all-data: token stripped from serialized config', r.d && Object.keys(r.d.data || {}));
const setAud = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='rupayx_settings_updated' ORDER BY id DESC LIMIT 1");
check(!!setAud && !String(setAud.metadata_json || '').includes('SECRET_TOKEN_ABC'), 'settings audit: no token in audit metadata', setAud && String(setAud.metadata_json).slice(0, 200));
r = await j('GET', '/api/admin/rupayx/settings', null, SECTOK);
check(r.status === 403, 'settings: support role -> 403', r.status);
r = await j('POST', '/api/admin/rupayx/settings', { liveEnabled: false }, SECTOK);
check(r.status === 403, 'settings POST: support role -> 403', r.status);
r = await j('GET', '/api/admin/rupayx/settings');
check(r.status === 401, 'settings: no token -> 401', r.status);

// ===========================================================================
// 2. DISABLED ENFORCEMENT
// ===========================================================================
r = await j('POST', '/api/admin/rupayx/settings', { liveEnabled: false }, TOK);
check(r.status === 200 && r.d.data.liveEnabled === false, 'live mode switched off', r.d.data);
r = await j('POST', '/api/rupayx/create-order', { amount: 100 }, SUP.token);
check(r.status === 503 && /disabled/i.test(r.d.error || ''), 'create-order while disabled -> 503 blocked', r.d);
r = await j('POST', '/api/admin/rupayx/payout', { amount: 500, method: 'upi', upiId: 'a@b', accountHolder: 'X' }, TOK);
check(r.status === 503, 'payout while disabled -> 503 blocked', r.status);
r = await j('GET', '/api/admin/rupayx/wallet-balance', null, TOK);
check(r.status === 503, 'wallet-balance while disabled -> 503 blocked (no gateway call)', r.status);
r = await j('GET', '/api/admin/rupayx/connectivity', null, TOK);
check(r.status === 503, 'connectivity probe while disabled -> 503 blocked (no gateway call)', r.status);
await j('POST', '/api/admin/rupayx/settings', { liveEnabled: true }, TOK);

// FIX E: the platform now has a server-wide LIVE/DEMO payment-mode master
// switch that defaults to DEMO. While DEMO is active it must block the
// gateway even when the token + live switch are fully configured…
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Starter Pack' }, SUP.token);
check(r.status === 503 && /Demo Payment Mode/i.test(r.d.error || ''),
  'payment-mode: DEMO mode blocks the configured live gateway (server-enforced)', r.d);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live' }, TOK);
check(r.status === 400 && /Confirmation required/i.test(r.d.error || ''), 'payment-mode: switch without confirm token -> 400', r.d);
r = await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'CONFIRM' }, TOK);
check(r.status === 200 && r.d.data && r.d.data.mode === 'live', 'payment-mode: main admin switches to LIVE for the gateway contract tests', r.d);

// ===========================================================================
// 3. CREATE-ORDER — validation + real adapter call to the mock
// ===========================================================================
r = await j('POST', '/api/rupayx/create-order', { amount: 150 }, SUP.token);
check(r.status === 400 && /Unsupported package amount/i.test(r.d.error || ''), 'create-order: unsupported amount -> 400 (existing rules)', r.d);
r = await j('POST', '/api/rupayx/create-order', { amount: 100.5 }, SUP.token);
check(r.status === 400, 'create-order: fractional rupees -> 400', r.status);
r = await j('POST', '/api/rupayx/create-order', { amount: 100 });
check(r.status === 401, 'create-order: no token -> 401', r.status);

const REF = await registerUser('REF');
await db.query('UPDATE users SET permanent_commission_rate=0.5 WHERE uid=?', [REF.uid]);
const BUY = await registerUser('BUY');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [REF.uid, BUY.uid]);
// LIVE-GATEWAY CONTRACT (proven against rupayex.net on 2026-10-21): the
// customer_mobile field must be a plain 10-digit Indian mobile — the live
// gateway answers anything else with an HTML login page instead of JSON
// (HTTP 200), which used to surface as "did not return a payment URL".
// The server must strip a 91 country prefix and OMIT unusable numbers.
await db.query('UPDATE users SET phone=? WHERE uid=?', ['919812345678', BUY.uid]);

r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Starter Pack' }, BUY.token);
check(r.status === 200 && r.d.data.orderId && r.d.data.paymentUrl && r.d.data.status === 'pending', 'create-order: pending order + payment URL', r.d.data && { orderId: r.d.data.orderId });
const orderId = r.d.data && r.d.data.orderId;
check(String(mockState.lastToken) === 'SECRET_TOKEN_ABC', 'adapter sends X-Api-Token to the gateway', mockState.lastToken);
check(String(mockState.lastBodyToken) === 'SECRET_TOKEN_ABC', 'docs: user_token included in create-order body', mockState.lastBodyToken);
// Owner's documented create-order contract: the five core fields are always
// present with the documented names; customer_mobile is optional and only
// sent when it is a valid 10-digit Indian mobile (live-gateway constraint).
const ob = mockState.lastOrderBody || {};
const coreParams = ['user_token', 'amount', 'order_id', 'redirect_url', 'remark1'];
check(coreParams.every(k => ob[k] !== undefined && ob[k] !== null && ob[k] !== ''),
  'docs: create-order carries the 5 core documented params with exact names', Object.fromEntries(coreParams.map(k => [k, ob[k]])));
check(String(ob.remark1) === 'Starter Pack', 'docs: remark1 = package name sent by the client', ob.remark1);
check(String(ob.order_id) === String(orderId) && String(ob.order_id).startsWith('RUPAYX_'),
  'docs: order_id = RUPAYX_ + timestamp, same value returned to client', ob.order_id);
check(String(ob.customer_mobile) === '9812345678', 'docs: customer_mobile = 10-digit mobile with 91 prefix stripped (live gateway contract)', { sent: ob.customer_mobile, stored: BUY.phone });
check(String(ob.redirect_url).endsWith('/Product.html'), 'docs: redirect_url targets the trusted Product.html return page', ob.redirect_url);
// FIX A: the EXACT requested INR figure reaches the gateway — never a
// discounted/paise-shifted/derived value.
check(Number(ob.amount) === 100, 'FIX A: ₹100 order sends EXACTLY 100 to the gateway (amount preserved)', { sent: ob.amount, requested: 100 });
check(Number(r.d.data.amount) === 100 && Number(r.d.data.requestedAmount) === 100, 'FIX A: client response echoes the exact ₹100 amount', { amount: r.d.data.amount, requestedAmount: r.d.data.requestedAmount });
// An unusable stored number must be OMITTED, never sent raw (the live
// gateway rejects it with an HTML login page instead of a JSON error).
const RAW = await registerUser('RAW');
await db.query('UPDATE users SET phone=? WHERE uid=?', ['26053212720003', RAW.uid]);
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Starter Pack' }, RAW.token);
check(r.status === 200 && r.d.data && !!r.d.data.paymentUrl, 'gateway contract: order still succeeds when the stored phone is unusable', r.status);
check((mockState.lastOrderBody || {}).customer_mobile === undefined, 'gateway contract: unusable stored phone is OMITTED, never sent raw', mockState.lastOrderBody);
const pend = await one('SELECT * FROM payments WHERE payment_id=?', [orderId]);
check(!!pend && String(pend.status) === 'pending', 'create-order: pending row recorded (not settled)', pend && { status: pend.status });
const extra = (typeof pend.extra_data === 'string' ? (() => { try { return JSON.parse(pend.extra_data); } catch (e) { return {}; } })() : (pend.extra_data || {}));
check(extra.payment_url && extra.source === 'rupayx', 'create-order: payment URL stored server-side', extra);

// ===========================================================================
// 4. TRUSTED VERIFICATION — redirect params NEVER trusted
// ===========================================================================
const buyBal0 = await one('SELECT `totaldeposit`, `balance`, activation_status FROM users WHERE uid=?', [BUY.uid]);
const refBal0 = await one('SELECT `balance` FROM users WHERE uid=?', [REF.uid]);
r = await j('GET', `/api/rupayx/order-status?order_id=${orderId}&payment_status=SUCCESS&status=PAID`, null, BUY.token);
check(r.status === 200 && r.d.data.settled === false && r.d.data.gatewayStatus === 'PENDING', 'fake redirect params ignored — only gateway poll counts', r.d.data);
check(String(mockState.lastStatusQueryToken) === 'SECRET_TOKEN_ABC', 'docs: user_token sent in order-status query', mockState.lastStatusQueryToken);
const buyMid = await one('SELECT `totaldeposit`, activation_status FROM users WHERE uid=?', [BUY.uid]);
check(Number(buyMid.totaldeposit) === Number(buyBal0.totaldeposit) && String(buyMid.activation_status) !== 'active', 'no credit while gateway still PENDING', buyMid);

// report must not count the pending order
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
const repP = r.d.data || {};
const rowP = (repP.rows || []).find(x => x.uid === BUY.uid);
check(!!rowP && rowP.depositCount === 0, 'pending order NOT counted as a deposit', rowP);

// ===========================================================================
// 5. SETTLEMENT via trusted poll — activation + referral commission
// ===========================================================================
await setMock('SUCCESS');
r = await j('GET', `/api/rupayx/order-status?order_id=${orderId}`, null, BUY.token);
check(r.status === 200 && r.d.data.settled === true && r.d.data.gatewayStatus === 'SUCCESS', 'trusted poll settles the order', r.d.data);
const buy1 = await one('SELECT `totaldeposit`, `balance`, activation_status, activation_package FROM users WHERE uid=?', [BUY.uid]);
check(Number(buy1.totaldeposit) === Number(buyBal0.totaldeposit) + 100, 'settlement: principal +100', { was: buyBal0.totaldeposit, now: buy1.totaldeposit });
check(String(buy1.activation_status) === 'active' && Number(buy1.activation_package) === 100, 'settlement: package activated per existing rules', buy1);
const ref1 = await one('SELECT `balance` FROM users WHERE uid=?', [REF.uid]);
check(Number(ref1.balance) === Number(refBal0.balance) + 50, 'settlement: referral commission50 credited by existing service', { was: refBal0.balance, now: ref1.balance });
const rcRow = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [orderId]);
check(!!rcRow && Number(rcRow.commission) === 50, 'settlement: commission ledger row exists', rcRow && { c: rcRow.commission });
const settledRow = await one('SELECT * FROM payments WHERE payment_id=?', [orderId]);
check(String(settledRow.status) === 'settled' && Number(settledRow.commission) === 50 && !!settledRow.settled_at, 'payments row updated with settled + commission fields', { status: settledRow.status, commission: Number(settledRow.commission) });

// report now counts it exactly once
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
const rowS = ((r.d.data || {}).rows || []).find(x => x.uid === BUY.uid);
check(!!rowS && rowS.depositCount === 1 && Number(rowS.totalInr) >= 100, 'settled order counted exactly once in report', rowS);

// re-poll = idempotent
r = await j('GET', `/api/rupayx/order-status?order_id=${orderId}`, null, BUY.token);
check(r.status === 200 && r.d.data.settled === true && r.d.data.duplicate === true, 're-poll reports duplicate settlement', r.d.data);
const buy2 = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [BUY.uid]);
const ref2 = await one('SELECT `balance` FROM users WHERE uid=?', [REF.uid]);
check(Number(buy2.totaldeposit) === Number(buy1.totaldeposit) && Number(buy2.balance) === Number(buy1.balance), 're-poll: no double principal/buyer credit', buy2);
check(Number(ref2.balance) === Number(ref1.balance), 're-poll: no double commission', { was: ref1.balance, now: ref2.balance });
const rcCount = await one('SELECT COUNT(*) c FROM referral_commissions WHERE payment_id=?', [orderId]);
check(Number(rcCount.c) === 1, 're-poll: exactly one commission row', rcCount.c);

// another user cannot touch this order
const OTHER = await registerUser('OTH');
r = await j('GET', `/api/rupayx/order-status?order_id=${orderId}`, null, OTHER.token);
check(r.status === 403, "order-status: another user's order -> 403", r.status);

// ===========================================================================
// 6. FAILED PAYMENT — no credit, not counted
// ===========================================================================
r = await j('POST', '/api/rupayx/create-order', { amount: 200, packageName: 'Basic' }, BUY.token);
const failId = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!failId, 'second order created (amount200)', r.d.data);
check(Number((mockState.lastOrderBody || {}).amount) === 200, 'FIX A: ₹200 order sends EXACTLY 200 to the gateway (amount preserved)', mockState.lastOrderBody && mockState.lastOrderBody.amount);
await setMock('FAILED');
r = await j('GET', `/api/rupayx/order-status?order_id=${failId}`, null, BUY.token);
check(r.status === 200 && r.d.data.settled === false && r.d.data.gatewayStatus === 'FAILED', 'failed payment: not settled', r.d.data);
const failRow = await one('SELECT * FROM payments WHERE payment_id=?', [failId]);
check(String(failRow.status) === 'failed', 'failed payment: row marked failed', { status: failRow.status });
const buy3 = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [BUY.uid]);
check(Number(buy3.totaldeposit) === Number(buy2.totaldeposit) && Number(buy3.balance) === Number(buy2.balance), 'failed payment: wallet untouched', buy3);
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
const rowF = ((r.d.data || {}).rows || []).find(x => x.uid === BUY.uid);
check(!!rowF && rowF.depositCount === 1, 'failed payment NOT counted in report', rowF);
await setMock('SUCCESS');

// ===========================================================================
// 6b. FIX B — USD $10 / $20 FLOWS THROUGH THE REAL GATEWAY CONTRACT
// RuPayX charges INR only, so a USD pack becomes a REAL INR order for
// amount × USDT_TO_INR while the payment row, wallet credit, commission and
// history keep the original USD/USDT amount (existing business rules).
// ===========================================================================
const USD10 = await registerUser('U10');
r = await j('POST', '/api/rupayx/create-order', { amount: 10, packageType: 'USDT', packageName: 'USDT Starter' }, USD10.token);
const usd10Id = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!usd10Id && r.d.data.currency === 'USDT', 'FIX B: $10 order created through the gateway contract', r.d.data);
check(Number(r.d.data.requestedAmount) === 10, 'FIX B: $10 pack keeps its requested value', r.d.data && r.d.data.requestedAmount);
check(Number(r.d.data.amount) === 1000, 'FIX B: $10 pack -> real INR order of 1000 (10 × USDT_TO_INR)', r.d.data && r.d.data.amount);
check(Number((mockState.lastOrderBody || {}).amount) === 1000, 'FIX B: gateway body carries the converted INR amount 1000', mockState.lastOrderBody && mockState.lastOrderBody.amount);
const usd10Row = await one('SELECT * FROM payments WHERE payment_id=?', [usd10Id]);
check(!!usd10Row && String(usd10Row.currency) === 'USDT' && Number(usd10Row.package_amount) === 10,
  'FIX B: payment row records the ORIGINAL $10 value in USDT', usd10Row && { currency: usd10Row.currency, amount: Number(usd10Row.package_amount) });
const u10Bal0 = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [USD10.uid]);
r = await j('GET', `/api/rupayx/order-status?order_id=${usd10Id}`, null, USD10.token);
check(r.status === 200 && r.d.data.settled === true && r.d.data.gatewayStatus === 'SUCCESS', 'FIX B: $10 order settles after a genuine SUCCESS poll', r.d.data);
const u10Bal1 = await one('SELECT `totaldeposit`, `balance`, activation_package, activation_currency FROM users WHERE uid=?', [USD10.uid]);
check(Number(u10Bal1.totaldeposit) === Number(u10Bal0.totaldeposit) + 1000, 'FIX B: $10 settlement credits the documented INR value (1000)', { was: u10Bal0.totaldeposit, now: u10Bal1.totaldeposit });
check(String(u10Bal1.activation_currency) === 'USDT' && Number(u10Bal1.activation_package) === 10,
  'FIX B: activation records the $10 USDT package per existing rules', { c: u10Bal1.activation_currency, p: u10Bal1.activation_package });

const USD20 = await registerUser('U20');
r = await j('POST', '/api/rupayx/create-order', { amount: 20, packageType: 'USD', packageName: 'USD Pro' }, USD20.token);
const usd20Id = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!usd20Id && r.d.data.currency === 'USDT', 'FIX B: $20 order created (USD alias maps to USDT pack)', r.d.data);
check(Number(r.d.data.amount) === 2000 && Number((mockState.lastOrderBody || {}).amount) === 2000,
  'FIX B: $20 pack -> real INR order of 2000', { resp: r.d.data && r.d.data.amount, sent: mockState.lastOrderBody && mockState.lastOrderBody.amount });
const u20Bal0 = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [USD20.uid]);
r = await j('GET', `/api/rupayx/order-status?order_id=${usd20Id}`, null, USD20.token);
check(r.status === 200 && r.d.data.settled === true, 'FIX B: $20 order settles after a genuine SUCCESS poll', r.d.data);
const u20Bal1 = await one('SELECT `totaldeposit`, activation_package FROM users WHERE uid=?', [USD20.uid]);
check(Number(u20Bal1.totaldeposit) === Number(u20Bal0.totaldeposit) + 2000 && Number(u20Bal1.activation_package) === 20,
  'FIX B: $20 settlement credits 2000 INR and activates the $20 package', { was: u20Bal0.totaldeposit, now: u20Bal1.totaldeposit });
// Invalid USD amounts are rejected by the same package rules as before.
r = await j('POST', '/api/rupayx/create-order', { amount: 15, packageType: 'USDT', packageName: 'Bad' }, USD20.token);
check(r.status === 400 && /Unsupported package amount/i.test(r.d.error || ''), 'FIX B: invalid USD amount ($15) rejected -> 400', r.d);
r = await j('POST', '/api/rupayx/create-order', { amount: 0, packageType: 'USDT' }, USD20.token);
check(r.status === 400, 'FIX B: non-positive amount rejected -> 400', r.status);

// ===========================================================================
// 7. PAYOUT — server-validated against the withdrawal record, idempotent,
//    and 'completed' ONLY after an authoritative gateway SUCCESS verification.
//    Official docs: POST /api/create-payout + GET /api/payout-status.
// ===========================================================================
const wNow = Date.now();
const mkW = async (suffix, o) => {
  const id = 'WD_PX_' + suffix + '_' + wNow;
  await db.query(
    'INSERT INTO withdrawals (id, uid, user_id, amount, currency, method, upi_id, bank_name, account_number, ifsc, status, balance_deducted, balance_refunded, created_at, updated_at, fee_amount, net_amount) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, SUP.uid, SUP.uid, o.amount, 'INR', o.method, o.upi || null, o.bank || null, o.acc || null, o.ifsc || null, o.status, 1, 0, wNow, wNow, 0, o.amount]);
  return id;
};
const wUpi = await mkW('U', { amount: 700, method: 'UPI', upi: 'receiver@upi', status: 'approved' });
const wBank = await mkW('B', { amount: 500, method: 'Bank', bank: 'HDFC Bank', acc: '999988887777', ifsc: 'HDFC0001234', status: 'approved' });
const wBank2 = await mkW('K', { amount: 450, method: 'Bank', bank: 'HDFC Bank', acc: '999988887777', ifsc: 'HDFC0001234', status: 'approved' });
const wRej = await mkW('R', { amount: 300, method: 'UPI', upi: 'reject@upi', status: 'approved' });
const wPend = await mkW('P', { amount: 400, method: 'UPI', upi: 'pending@upi', status: 'pending' });
const wNoP = await mkW('N', { amount: 250, method: 'UPI', upi: 'nopayout@upi', status: 'approved' });
await setPayout('none');

// a) authorization — server-side, independent of the UI
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wUpi }, SECTOK);
check(r.status === 403, 'payout: support role -> 403', r.status);
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wUpi });
check(r.status === 401, 'payout: no token -> 401', r.status);
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wUpi }, SECTOK);
check(r.status === 403, 'payout-verify: support role -> 403', r.status);

// b) server-side validation against the RECORD (client cannot steer it)
r = await j('POST', '/api/admin/rupayx/payout', {}, TOK);
check(r.status === 400 && /withdrawalId/i.test(r.d.error || ''), 'payout: withdrawalId required -> 400', r.d);
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: 'WD_DOES_NOT_EXIST_123' }, TOK);
check(r.status === 404, 'payout: unknown withdrawal -> 404', r.status);
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wPend }, TOK);
check(r.status === 409 && /APPROVED/i.test(r.d.error || ''), 'payout: pending withdrawal refused -> 409 (approve first)', r.d);
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wUpi, amount: 600 }, TOK);
check(r.status === 400 && /mismatch/i.test(r.d.error || ''), 'payout: client cannot change the payable amount -> 400', r.d);

// c) submit an approved UPI payout — amount + fields come from the record
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wUpi, amount: 700 }, TOK);
check(r.status === 200 && r.d.data && r.d.data.payoutId === 'EPWD_' + wUpi && r.d.data.status === 'PENDING',
  'payout: approved UPI withdrawal submitted with deterministic payout_id', r.d.data);
const pb = mockState.lastPayoutBody;
check(pb && pb.amount === 700 && pb.method === 'upi' && pb.upi_id === 'receiver@upi' && pb.payout_id === 'EPWD_' + wUpi,
  'docs: create-payout payload uses documented field names + record values', pb);
check(pb && pb.account_holder === 'RX SUP', 'payout: account holder derived server-side from the user record (never client input)', pb && pb.account_holder);
check(!JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'payout: no token in response', null);
const wUpiRow = await one('SELECT payout_id, payout_status, status FROM withdrawals WHERE id=?', [wUpi]);
check(String(wUpiRow.payout_id) === 'EPWD_' + wUpi && String(wUpiRow.payout_status) === 'PENDING' && String(wUpiRow.status) === 'approved',
  'payout: id + gateway status stored; NOT marked completed on submit', wUpiRow);
const poAud = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='rupayx_payout_created' ORDER BY id DESC LIMIT 1");
check(!!poAud && String(poAud.metadata_json || '').includes('upi') && !String(poAud.metadata_json || '').includes('receiver@upi'),
  'payout audit: method recorded WITHOUT the UPI credential', poAud && String(poAud.metadata_json).slice(0, 200));

// d) DUPLICATE submission is blocked — and never reaches the gateway
const createsBefore = mockState.payoutCreates;
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wUpi, amount: 700 }, TOK);
check(r.status === 409 && /never submit twice/i.test(r.d.error || ''), 'payout: duplicate submit -> 409', r.d);
check(mockState.payoutCreates === createsBefore, 'payout: duplicate never reached the gateway (no 2nd create-payout)',
  { before: createsBefore, after: mockState.payoutCreates });

// e) verification lifecycle: in-flight stays approved → SUCCESS completes once
await setPayout('PROCESSING');
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wUpi }, TOK);
check(r.status === 200 && r.d.data.gatewayStatus === 'PROCESSING' && r.d.data.transitioned === false && r.d.data.withdrawalStatus === 'approved',
  'payout-verify: PROCESSING stays approved (never completed early)', r.d.data);
await setPayout('SUCCESS');
r = await j('GET', '/api/admin/rupayx/payout-status?payout_id=EPWD_' + wUpi, null, TOK);
check(r.status === 200 && r.d.data.status === 'SUCCESS', 'payout-status: read-only poll from gateway', r.d.data);
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wUpi }, TOK);
check(r.status === 200 && r.d.data.gatewayStatus === 'SUCCESS' && r.d.data.transitioned === true && r.d.data.withdrawalStatus === 'completed',
  'payout-verify: gateway SUCCESS marks withdrawal completed exactly once', r.d.data);
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wUpi }, TOK);
check(r.status === 200 && r.d.data.transitioned === false && r.d.data.withdrawalStatus === 'completed',
  'payout-verify: repeated verification is idempotent', r.d.data);
const wUpiDone = await one('SELECT status, payout_status FROM withdrawals WHERE id=?', [wUpi]);
check(String(wUpiDone.status) === 'completed' && String(wUpiDone.payout_status) === 'SUCCESS', 'payout: withdrawal row reflects verified SUCCESS', wUpiDone);
await setPayout('none');

// f) guard 3 — the gateway already knows this payout id (earlier attempt
//    landed but our write was lost): block resubmission, recover the id
mockState.payouts['EPWD_' + wBank] = { payout_id: 'EPWD_' + wBank, amount: 500, fee: 0, net_amount: 500, method: 'bank', status: 'SUCCESS', created_at: new Date().toISOString(), processed_at: new Date().toISOString() };
const createsPre = mockState.payoutCreates;
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wBank }, TOK);
check(r.status === 409 && /already has this payout/i.test(r.d.error || ''), 'payout: gateway-known payout blocks resubmission -> 409', r.d);
check(mockState.payoutCreates === createsPre, 'payout: pre-check runs BEFORE create-payout (no duplicate money movement)',
  { before: createsPre, after: mockState.payoutCreates });
const wBankRow = await one('SELECT payout_id, payout_status FROM withdrawals WHERE id=?', [wBank]);
check(String(wBankRow.payout_id) === 'EPWD_' + wBank, 'payout: recovered payout_id stored from the pre-check', wBankRow);

// g) bank payout carries the full documented field set (record-sourced)
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wBank2 }, TOK);
check(r.status === 200 && mockState.lastPayoutBody && mockState.lastPayoutBody.method === 'bank' &&
  mockState.lastPayoutBody.ifsc_code === 'HDFC0001234' && mockState.lastPayoutBody.bank_name === 'HDFC Bank' &&
  mockState.lastPayoutBody.account_number === '999988887777' && mockState.lastPayoutBody.amount === 450,
  'docs: bank payload uses ifsc_code + bank_name + account_number from the record', mockState.lastPayoutBody);

// h) gateway REJECTED — recorded on the row, withdrawal stays approved
//    (no automatic refund, no fake success; admin decides through the
//    existing approve/reject flow whose reject path refunds once)
r = await j('POST', '/api/admin/rupayx/payout', { withdrawalId: wRej }, TOK);
check(r.status === 200 && r.d.data.status === 'PENDING', 'payout: third submit for REJECTED-flow fixture', r.d.data);
await setPayout('REJECTED');
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wRej }, TOK);
check(r.status === 200 && r.d.data.gatewayStatus === 'REJECTED' && r.d.data.transitioned === false && r.d.data.withdrawalStatus === 'approved' && /REJECTED/i.test(r.d.data.note || ''),
  'payout-verify: gateway REJECTED recorded, withdrawal NOT completed', r.d.data);
await setPayout('none');

// i) verify with nothing submitted -> 400; unknown payout id -> 404, no changes
r = await j('POST', '/api/admin/rupayx/payout-verify', { withdrawalId: wNoP }, TOK);
check(r.status === 400 && /nothing to verify/i.test(r.d.error || ''), 'payout-verify: no submitted payout -> 400', r.d);
const wNoPAfter = await one('SELECT status, payout_id FROM withdrawals WHERE id=?', [wNoP]);
check(String(wNoPAfter.status) === 'approved' && !wNoPAfter.payout_id, 'payout-verify: failed verification left the row untouched', wNoPAfter);

// cleanup: fixture withdrawals never pollute other suites
await db.query('DELETE FROM withdrawals WHERE id IN (?,?,?,?,?,?)', [wUpi, wBank, wBank2, wRej, wPend, wNoP]);
const wLeft = await one('SELECT COUNT(*) c FROM withdrawals WHERE id IN (?,?,?,?,?,?)', [wUpi, wBank, wBank2, wRej, wPend, wNoP]);
check(Number(wLeft.c) === 0, 'payout: fixture rows cleaned up', wLeft.c);
// documented connectivity probe — Test Connection's real path
r = await j('GET', '/api/admin/rupayx/connectivity', null, TOK);
check(r.status === 200 && r.d.data && r.d.data.connected === true && r.d.data.tokenValid === true,
  'connectivity: documented order-status probe verifies token (live-verified 404 semantics)', r.d && r.d.data);
check(!/[0-9a-f]{32}/i.test(JSON.stringify(r.d)), 'connectivity: no token material in response', null);
r = await j('GET', '/api/admin/rupayx/connectivity', null, SECTOK);
check(r.status === 403, 'connectivity: support role -> 403', r.status);
r = await j('GET', '/api/admin/rupayx/connectivity');
check(r.status === 401, 'connectivity: no token -> 401', r.status);
// wallet balance — owner-supplied read-only endpoint (kept; not in official docs)
r = await j('GET', '/api/admin/rupayx/wallet-balance', null, TOK);
check(r.status === 200 && r.d.data && Number(r.d.data.balance) === 12345.67, 'wallet-balance: polled from gateway (read-only)', r.d.data);
check(!!mockState.lastWalletCall && String(mockState.lastWalletCall.token) === 'SECRET_TOKEN_ABC', 'wallet-balance: user_token sent exactly as the owner specified', mockState.lastWalletCall);
r = await j('GET', '/api/admin/rupayx/wallet-balance', null, SECTOK);
check(r.status === 403, 'wallet-balance: support role -> 403', r.status);
r = await j('GET', '/api/admin/rupayx/wallet-balance');
check(r.status === 401, 'wallet-balance: no token -> 401', r.status);

// ===========================================================================
// 7b. CALLBACK TRUST — no webhook, no unsigned callback, no query spoofing
// The provider defines NO webhook/callback endpoint and NO signature scheme
// (documented + live-probed 2026-10/21): the ONLY trusted verification is the
// server-side order-status poll authenticated with the merchant token. These
// checks prove nothing else can settle a wallet:
//   · a would-be webhook/callback route simply does not exist (404),
//   · forged query parameters on the poll are ignored (gateway decides),
//   · only a genuine gateway SUCCESS state credits (wallet untouched otherwise).
// ===========================================================================
await setMock('PENDING');
const SPOOF = await registerUser('USPOOF');
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageType: 'INR', packageName: 'Starter Pack' }, SPOOF.token);
const spoofId = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!spoofId, 'spoof: pending order created', r.status);
const spoofBal0 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [SPOOF.uid]);
r = await j('GET', `/api/rupayx/order-status?order_id=${spoofId}&status=SUCCESS&payment_status=SUCCESS&success=true&utr=FAKE_UTR`, null, SPOOF.token);
check(r.status === 200 && r.d.data.gatewayStatus === 'PENDING' && r.d.data.settled === false,
  'spoof: forged ?status=SUCCESS query params are IGNORED — only the gateway reply counts', r.d.data);
const spoofBal1 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [SPOOF.uid]);
check(Number(spoofBal1.balance) === Number(spoofBal0.balance) && Number(spoofBal1.totaldeposit) === Number(spoofBal0.totaldeposit),
  'spoof: wallet/deposit untouched without a genuine gateway SUCCESS', { was: spoofBal0, now: spoofBal1 });
const spoofRow = await one('SELECT status FROM payments WHERE payment_id=?', [spoofId]);
check(!!spoofRow && String(spoofRow.status) === 'pending', 'spoof: payment row still pending', spoofRow);
r = await j('POST', '/api/rupayx/webhook', { order_id: spoofId, status: 'SUCCESS' }, SPOOF.token);
check(r.status === 404, 'webhook: no unsigned webhook route exists (404) — provider offers none', r.status);
r = await j('GET', `/api/rupayx/callback?order_id=${spoofId}&status=SUCCESS`, null, SPOOF.token);
check(r.status === 404, 'callback: no unsigned redirect/callback route exists (404)', r.status);
// genuine gateway SUCCESS then settles exactly once (poll is the only rail)
await setMock('SUCCESS');
r = await j('GET', `/api/rupayx/order-status?order_id=${spoofId}`, null, SPOOF.token);
check(r.status === 200 && r.d.data.settled === true, 'spoof: genuine gateway SUCCESS settles via the trusted poll', r.d.data);
r = await j('GET', `/api/rupayx/order-status?order_id=${spoofId}`, null, SPOOF.token);
check(r.status === 200 && r.d.data.duplicate === true, 'spoof: repeated SUCCESS poll is idempotent (duplicate=true)', r.d.data);
await setMock('SUCCESS');

// ===========================================================================
// 8. COMMISSION REPORT still reconciles with gateway settlements
// ===========================================================================
r = await j('GET', '/api/admin/commission-report?range=all', null, TOK);
check(r.status === 200 && r.d.data.reconciliation && r.d.data.reconciliation.matched === true,
  'commission report: reconciliation MATCHED after gateway settlement', r.d.data && r.d.data.reconciliation);
check((r.d.data.recent || []).some(x => x.paymentId === orderId), 'commission report: gateway commission row visible', r.d.data.recent && r.d.data.recent[0]);

// ===========================================================================
// 8b. RECONCILIATION — the fix for "gateway PAID but EarningPay stays PENDING"
// The provider defines NO webhook, so settlement used to depend entirely on
// the payer's browser returning to the order-status URL. The admin sweep
// re-verifies pending orders against the official order-status API and
// applies verified results through the SAME settlement service — exactly once
// per payment, never from redirect/frontend input, never on amount mismatch.
// NOTE: a sweep processes EVERY scanned row, so each stage below leaves
// exactly one order under test in the scanned pool.
// ===========================================================================
r = await j('POST', '/api/admin/rupayx/reconcile', {}, null);
check(r.status === 401, 'reconcile: no token -> 401', r.status);
r = await j('POST', '/api/admin/rupayx/reconcile', {}, SECTOK);
check(r.status === 403, 'reconcile: support role -> 403', r.status);

// a) gateway still PENDING -> stays pending, wallet + total deposit untouched
await setMock('PENDING');
await setMockAmt('none');
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Reconcile Pending' }, BUY.token);
const recA = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!recA, 'reconcile: pending order created', r.status);
const recBal0 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: false }, TOK);
check(r.status === 200 && !!r.d.success && !!r.d.data, 'reconcile: sweep runs as main admin', r.d.data && { scanned: r.d.data.scanned });
check(!JSON.stringify(r.d).includes('SECRET_TOKEN_ABC'), 'reconcile: response never carries the token', null);
const recResA = (r.d.data.results || []).find(x => x.orderId === recA);
check(!!recResA && recResA.action === 'pending' && recResA.settled === false,
  'reconcile: gateway PENDING -> left pending, not credited', recResA);
const recRowA = await one('SELECT status FROM payments WHERE payment_id=?', [recA]);
check(String(recRowA.status) === 'pending', 'reconcile: pending row unchanged', recRowA);
const recBal1 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal1.balance) === Number(recBal0.balance) && Number(recBal1.totaldeposit) === Number(recBal0.totaldeposit),
  'reconcile: pending -> wallet/total-deposit unchanged', { was: recBal0, now: recBal1 });

// b) gateway SUCCESS (amount echo matches) -> settles EXACTLY ONCE
await setMock('SUCCESS');
await setMockAmt('100');
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: false }, TOK);
const recResB = (r.d.data.results || []).find(x => x.orderId === recA);
check(!!recResB && recResB.action === 'settled' && recResB.settled === true,
  'reconcile: verified gateway SUCCESS settles the pending order', recResB);
const recRowB = await one('SELECT * FROM payments WHERE payment_id=?', [recA]);
check(String(recRowB.status) === 'settled' && !!recRowB.settled_at, 'reconcile: payment row settled with settled_at', { status: recRowB.status });
const recBal2 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal2.totaldeposit) === Number(recBal1.totaldeposit) + 100,
  'reconcile: total deposit credited exactly +100 (existing credit rules)', { was: recBal1.totaldeposit, now: recBal2.totaldeposit });
const recGuard1 = await one('SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?', [recA]);
check(Number(recGuard1.c) === 1, 'reconcile: exactly one settlement guard row', recGuard1.c);
// repeat runs must never re-credit: the settled order leaves the pending pool
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: false }, TOK);
const recResR = (r.d.data.results || []).find(x => x.orderId === recA);
check(!recResR, 'reconcile: repeat sweep does not re-process the settled order', recResR || 'absent from pending pool');
const recBal3 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal3.totaldeposit) === Number(recBal2.totaldeposit) && Number(recBal3.balance) === Number(recBal2.balance),
  'reconcile: repeated sweeps never double-credit the wallet', { once: recBal2, twice: recBal3 });
const recGuard2 = await one('SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?', [recA]);
check(Number(recGuard2.c) === 1, 'reconcile: still exactly one guard row after repeats', recGuard2.c);
// the user-facing poll shares the same path -> duplicate=true, still no credit
r = await j('GET', `/api/rupayx/order-status?order_id=${recA}`, null, BUY.token);
check(r.status === 200 && r.d.data.settled === true && r.d.data.duplicate === true,
  'reconcile: shared path — later poll of the settled order reports duplicate', r.d.data);

// c) gateway FAILED -> marked failed, never credited (only this order pending).
//    Uses the literal the LIVE gateway really returns (verified 2026-10-29).
await setMock('FAILURE');
await setMockAmt('none');
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Reconcile Fail' }, BUY.token);
const recC = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!recC, 'reconcile: second order created (₹100)', r.status);
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: false }, TOK);
const recResC = (r.d.data.results || []).find(x => x.orderId === recC);
check(!!recResC && recResC.action === 'marked_failed' && recResC.settled === false,
  'reconcile: gateway FAILED -> marked failed', recResC);
const recRowC = await one('SELECT status FROM payments WHERE payment_id=?', [recC]);
check(String(recRowC.status) === 'failed', 'reconcile: failed row persisted', recRowC);
const recBal4 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal4.totaldeposit) === Number(recBal3.totaldeposit),
  'reconcile: failed order credited NOTHING', { was: recBal3.totaldeposit, now: recBal4.totaldeposit });

// d) includeFailed: a FAILED order the gateway later reports as PAID (amount
//    matches) settles — the gateway is the source of truth, exactly once
await setMock('SUCCESS');
await setMockAmt('100');
const recBal6 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: true }, TOK);
const recResE = (r.d.data.results || []).find(x => x.orderId === recC);
check(!!recResE && recResE.action === 'settled' && recResE.settled === true,
  'reconcile: gateway-verified SUCCESS settles a previously FAILED order', recResE);
const recRowE = await one('SELECT status FROM payments WHERE payment_id=?', [recC]);
check(String(recRowE.status) === 'settled', 'reconcile: late-paid order row settled', recRowE);
const recBal7 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal7.totaldeposit) === Number(recBal6.totaldeposit) + 100,
  'reconcile: late-paid order credited exactly +100, once', { was: recBal6.totaldeposit, now: recBal7.totaldeposit });
const recGuard3 = await one('SELECT COUNT(*) c FROM processed_payments WHERE payment_id=?', [recC]);
check(Number(recGuard3.c) === 1, 'reconcile: late-paid order has exactly one guard row', recGuard3.c);
await setMockAmt('none');

// e) amount mismatch -> NEVER credited, flagged for manual review
await setMock('SUCCESS');
await setMockAmt('999');
r = await j('POST', '/api/rupayx/create-order', { amount: 100, packageName: 'Reconcile Mismatch' }, BUY.token);
const recD = r.d.data && r.d.data.orderId;
check(r.status === 200 && !!recD, 'reconcile: third order created (₹100)', r.status);
r = await j('POST', '/api/admin/rupayx/reconcile', { includeFailed: false }, TOK);
const recResD = (r.d.data.results || []).find(x => x.orderId === recD);
check(!!recResD && recResD.action === 'amount_mismatch' && recResD.settled === false && Number(recResD.gatewayAmount) === 999,
  'reconcile: gateway amount 999 != ordered 100 -> amount_mismatch, NOT credited', recResD);
const recRowD = await one('SELECT * FROM payments WHERE payment_id=?', [recD]);
check(String(recRowD.status) === 'pending', 'reconcile: mismatched order stays pending for review', { status: recRowD.status });
const recExtraD = (typeof recRowD.extra_data === 'string' ? JSON.parse(recRowD.extra_data) : recRowD.extra_data) || {};
check(recExtraD.amount_mismatch === true && recExtraD.review_required === true && Number(recExtraD.expected_amount) === 100,
  'reconcile: mismatch flagged in extra_data with expected amount', recExtraD);
const recBal8 = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [BUY.uid]);
check(Number(recBal8.totaldeposit) === Number(recBal7.totaldeposit) && Number(recBal8.balance) === Number(recBal7.balance),
  'reconcile: mismatched amount credited NOTHING', { was: recBal7, now: recBal8 });
await setMockAmt('none');

// f) DEMO mode: the sweep refuses to touch the gateway (server-enforced)
await j('POST', '/api/admin/payment-mode', { mode: 'demo', confirm: 'CONFIRM' }, TOK);
r = await j('POST', '/api/admin/rupayx/reconcile', {}, TOK);
check(r.status === 200 && r.d.data && r.d.data.skipped === 'demo-mode',
  'reconcile: DEMO mode skips the sweep entirely (server-enforced)', r.d.data);
await j('POST', '/api/admin/payment-mode', { mode: 'live', confirm: 'CONFIRM' }, TOK);

// g) audit trail exists with counts only — no token, no customer financial data
const recAud = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='rupayx_reconcile_run' ORDER BY id DESC LIMIT 1");
check(!!recAud && String(recAud.metadata_json || '').includes('scanned'), 'reconcile: audit row written with counts', recAud && String(recAud.metadata_json).slice(0, 200));
check(!String((recAud && recAud.metadata_json) || '').includes('SECRET_TOKEN_ABC'), 'reconcile: audit row carries no token', null);
await setMock('SUCCESS');

// ===========================================================================
// 9. jsdom UI — config screen renders (token never present)
// ============================================================================
const env = await loadPage('admin_2.html', { token: TOK, user: { uid: 'UM0001M' }, waitMs: 4000 });
const w = env.window;
check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), 'UI: panel parses', (env.pageErrors || []).slice(0, 1));
check(typeof w.epSaveRupayx === 'function' && typeof w.epLoadRupayxSettings === 'function', 'UI: gateway config functions exist');
check(typeof w.epTestRupayx === 'function', 'UI: read-only connectivity test button wired');
try { await w.fetchAllData(); } catch (e) {}
await waitMs(400);
w.switchTab('system-controls');
try { await w.loadSystemControls(); } catch (e) {}
await waitMs(700);
check(!!w.document.getElementById('rx-base-url') && !!w.document.getElementById('rx-token') && !!w.document.getElementById('rx-live'), 'UI: config inputs present');
const rxState = w.document.getElementById('sc-rupayx-state')?.textContent || '';
check(rxState.includes('Token: SAVED') && rxState.includes('LIVE ON'), 'UI: state line shows SAVED + LIVE ON', rxState);
const rxMode = w.document.getElementById('rx-mode-badge')?.textContent || '';
check(/LIVE/i.test(rxMode) && /real money/i.test(rxMode), 'UI: Demo/Live mode badge shows LIVE with real-money warning', rxMode);
const pageHtml = w.document.documentElement.outerHTML;
check(!pageHtml.includes('SECRET_TOKEN_ABC'), 'UI: token never rendered into the page');
const rxCard = w.document.getElementById('sc-rupayx')?.innerHTML || '';
check(rxCard.includes('BLOCKED') || rxCard.includes('blocked'), 'UI: RuPayX status card still renders', rxCard.slice(0, 160));
env.dom.window.close();

// leave the shared test DB in the safe default (live OFF, DEMO mode)
await j('POST', '/api/admin/rupayx/settings', { liveEnabled: false }, TOK);
await j('POST', '/api/admin/payment-mode', { mode: 'demo', confirm: 'CONFIRM' }, TOK);
const modeLeft = await j('GET', '/api/payment-mode');
check(modeLeft.status === 200 && modeLeft.d.data && modeLeft.d.data.mode === 'demo', 'cleanup: test DB left in DEMO payment mode', modeLeft.d);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
mock.close();
await db.end();
process.exit(fail ? 1 : 0);
