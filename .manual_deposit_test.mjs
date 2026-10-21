// ---------------------------------------------------------------------------
// MANUAL DEPOSIT INTEGRATION + TODAY'S REPORT + COMMISSION REPORT FIX
// Isolated E2E (earningpay_test @3999). NEVER touches the live database.
//
// Covers:
//  1. /api/admin/registration-deposit-report and /api/admin/commission-report
//     respond with REAL database data (the live-preview 404 was a stale
//     server process; on current code the routes exist and are Main-Admin
//     only — verified here end-to-end with role enforcement).
//  2. /api/admin/user-search — server-side search + pagination + role checks.
//  3. ONE shared manual-deposit service: Dashboard adjust-funds and the
//     Manual Deposits section write the SAME manual_deposits records.
//  4. Referral commission on genuine manual deposits via the shared
//     creditReferralCommission service (existing 50%/60% rules only),
//     principal and commission recorded separately, duplicate-proof.
//  5. jsdom UI probe of the searchable user selector.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

let phoneSeq = 0;
async function registerUser(tag, referralCode) {
  const email = `md${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const body = { email, password: 'pass1234', name: `MD ${tag}`, phone };
  if (referralCode) body.referralCode = referralCode;
  const r = await j('POST', '/api/auth/register', body);
  if (!(r.status === 200 && r.d.uid)) { check(false, `register ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email, phone, name: `MD ${tag}` };
}

// ---------- setup: main admin + support secondary admin ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.token && al.d.role === 'main', 'main admin panel-login', al.d && al.d.role);
const TOK = al.d.token;

const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support Admin (md-test)', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
check(secLogin.status === 200 && secLogin.d.role === 'support', 'support admin panel-login', secLogin.d && secLogin.d.role);
const SECTOK = secLogin.d.token;

// ===========================================================================
// 1. TODAY'S REGISTRATION REPORT — real data, correct roles
// ===========================================================================
const REG = await registerUser('REG');            // registrant today, no deposit yet
const BUY = await registerUser('BUY');            // registrant today, will get a manual deposit

let r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
check(r.status === 200 && r.d.data, 'registration report: main admin -> 200 with data', r.status);
const rep = (r.d && r.d.data) || {};
check(Number(rep.registered) >= 2, 'registration report: real registrant count >= 2', rep.registered);
const rowREG = (rep.rows || []).find(x => x.uid === REG.uid);
const rowBUY = (rep.rows || []).find(x => x.uid === BUY.uid);
check(!!rowREG && rowREG.depositCount === 0 && !!rowREG.registeredAt, 'registration report: registrant row w/ depositCount=0 + joined date', rowREG);
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, SECTOK);
check(r.status === 403, 'registration report: support role -> 403', r.status);
r = await j('GET', '/api/admin/registration-deposit-report?range=today');
check(r.status === 401, 'registration report: no token -> 401', r.status);
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, SUP.token);
check(r.status === 401 || r.status === 403, 'registration report: ordinary user -> 401/403', r.status);

// ===========================================================================
// 2. COMMISSION REPORT — real data + roles
// ===========================================================================
r = await j('GET', '/api/admin/commission-report?range=all', null, TOK);
check(r.status === 200 && r.d.data && r.d.data.reconciliation, 'commission report: main admin -> 200', r.status);
check(r.d.data.reconciliation.matched === true, 'commission report: reconciliation MATCHED', r.d.data.reconciliation);
r = await j('GET', '/api/admin/commission-report?range=all', null, SECTOK);
check(r.status === 403, 'commission report: support role -> 403', r.status);
r = await j('GET', '/api/admin/commission-report?range=all');
check(r.status === 401, 'commission report: no token -> 401', r.status);

// ===========================================================================
// 3. USER SEARCH — server-side search, pagination, validation, roles
// ===========================================================================
r = await j('GET', '/api/admin/user-search?q=&page=1&limit=5', null, TOK);
check(r.status === 200 && Array.isArray(r.d.data.users) && r.d.data.users.length > 0, 'user-search: page1 returns users', r.d.data && r.d.data.users.length);
check(r.d.data.total >= r.d.data.users.length && typeof r.d.data.hasMore === 'boolean', 'user-search: total + hasMore present', { total: r.d.data.total, hasMore: r.d.data.hasMore });
const first = r.d.data.users[0];
check(!!first.uid && 'name' in first && 'phone' in first && 'referralCode' in first && 'joinedAt' in first && !!first.deposits, 'user-search: selector fields present', first);
check(first.deposits && 'settledCount' in first.deposits && 'manualCount' in first.deposits && 'lastAt' in first.deposits, 'user-search: deposit history summary present', first.deposits);

// search by UID fragment
r = await j('GET', '/api/admin/user-search?q=' + encodeURIComponent(BUY.uid), null, TOK);
check(r.status === 200 && r.d.data.users.some(u => u.uid === BUY.uid), 'user-search: finds user by UID fragment', r.d.data.users && r.d.data.users.map(u => u.uid));
// search by name fragment
r = await j('GET', '/api/admin/user-search?q=' + encodeURIComponent(BUY.name), null, TOK);
check(r.status === 200 && r.d.data.users.some(u => u.uid === BUY.uid), 'user-search: finds user by name', r.d.data.users && r.d.data.users.length);
// search by phone
r = await j('GET', '/api/admin/user-search?q=' + encodeURIComponent(BUY.phone), null, TOK);
check(r.status === 200 && r.d.data.users.some(u => u.uid === BUY.uid), 'user-search: finds user by phone', r.d.data.users && r.d.data.users.length);
// pagination: small pages walk deterministically
const p1 = await j('GET', '/api/admin/user-search?q=&page=1&limit=3', null, TOK);
const p2 = await j('GET', '/api/admin/user-search?q=&page=2&limit=3', null, TOK);
check(p1.status === 200 && p1.d.data.users.length === 3, 'user-search: page1 limit=3', p1.d.data.users && p1.d.data.users.length);
check(p2.status === 200 && p2.d.data.users.length === 3 && p2.d.data.users[0].uid !== p1.d.data.users[0].uid, 'user-search: page2 differs from page1 (paginated)', p2.d.data.users && p2.d.data.users[0].uid);
// wildcard injection must be treated literally (no crash, no dump)
const inj = await j('GET', '/api/admin/user-search?q=' + encodeURIComponent('%'), null, TOK);
check(inj.status === 200 && Array.isArray(inj.d.data.users), 'user-search: % treated literally (no crash)', inj.status);
// role enforcement
r = await j('GET', '/api/admin/user-search?q=', null, SECTOK);
check(r.status === 403, 'user-search: support role -> 403', r.status);
r = await j('GET', '/api/admin/user-search?q=');
check(r.status === 401, 'user-search: no token -> 401', r.status);
r = await j('GET', '/api/admin/user-search?q=', null, BUY.token);
check(r.status === 401 || r.status === 403, 'user-search: ordinary user -> 401/403', r.status);

// ===========================================================================
// 4. SHARED MANUAL-DEPOSIT SERVICE + REFERRAL COMMISSION
// ===========================================================================
// Eligible referrer: existing rate buckets only (0.5).
const REF = await registerUser('REF');
await db.query('UPDATE users SET permanent_commission_rate=0.5 WHERE uid=?', [REF.uid]);
const BUYER = await registerUser('BUYER');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [REF.uid, BUYER.uid]);

const REF1 = 'MDT-' + ts;
const ref0 = await one('SELECT `balance`, `total_earning` FROM users WHERE uid=?', [REF.uid]);
const buy0 = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [BUYER.uid]);
const rcCount0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);

r = await j('POST', '/api/admin/manual-deposits',
  { uid: BUYER.uid, amount: 100, currency: 'INR', field: 'deposit', reference: REF1, note: 'offline cash deposit' }, TOK);
check(r.status === 200 && r.d.success && r.d.data && r.d.data.status === 'completed', 'manual deposit: created (completed)', r.d.data && { id: r.d.data.id, status: r.d.data.status });

const buy1 = await one('SELECT `totaldeposit`, `balance` FROM users WHERE uid=?', [BUYER.uid]);
check(Number(buy1.totaldeposit) === Number(buy0.totaldeposit) + 100, 'manual deposit: principal credited exactly 100 (separate from commission)', { was: buy0.totaldeposit, now: buy1.totaldeposit });
const ref1 = await one('SELECT `balance`, `total_earning` FROM users WHERE uid=?', [REF.uid]);
check(Number(ref1.balance) === Number(ref0.balance) + 50, 'manual deposit: eligible referrer credited 50% commission', { was: ref0.balance, now: ref1.balance });
const rc1 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [REF1]);
check(!!rc1 && Number(rc1.commission) === 50 && Number(rc1.commission_rate) === 0.5 && String(rc1.referrer_uid) === REF.uid && String(rc1.buyer_uid) === BUYER.uid,
  'manual deposit: commission ledger row (rate0.5, correct parties)', rc1 && { c: rc1.commission, rate: rc1.commission_rate });
check(rc1 && Number(rc1.deposit_value_inr) === 100, 'manual deposit: ledger records the INR deposit value', rc1 && { dv: rc1.deposit_value_inr });
const md1 = await one('SELECT * FROM manual_deposits WHERE reference=?', [REF1]);
check(!!md1 && !!md1.ledger_id && md1.created_by && md1.approved_by, 'manual deposit: audit row linked to ledger', md1 && { ledger: md1.ledger_id, by: md1.created_by });
const led1 = await one('SELECT * FROM admin_action_ledger_v2 WHERE id=?', [md1.ledger_id]);
check(!!led1 && led1.action === 'manual_deposit_deposit' && Number(led1.amount) === 100 && led1.reference_id === REF1,
  'manual deposit: ledger action + amount + reference', led1 && { action: led1.action, amount: led1.amount });
check(String(led1.metadata_json).includes('commission') && String(led1.metadata_json).includes('previousInr'), 'manual deposit: audit metadata carries commission + prev/new', String(led1.metadata_json).slice(0, 200));

// Duplicate reference: replay, no double credit anywhere.
const refBalA = await one('SELECT `balance` FROM users WHERE uid=?', [REF.uid]);
const buyBalA = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUYER.uid]);
r = await j('POST', '/api/admin/manual-deposits',
  { uid: BUYER.uid, amount: 100, currency: 'INR', field: 'deposit', reference: REF1 }, TOK);
check(r.status === 200 && r.d.duplicate === true, 'manual deposit: duplicate reference -> duplicate:true', r.d);
const refBalB = await one('SELECT `balance` FROM users WHERE uid=?', [REF.uid]);
const buyBalB = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUYER.uid]);
check(Number(refBalB.balance) === Number(refBalA.balance), 'manual deposit: no double commission on duplicate', { was: refBalA.balance, now: refBalB.balance });
check(Number(buyBalB.totaldeposit) === Number(buyBalA.totaldeposit), 'manual deposit: no double principal on duplicate', { was: buyBalA.totaldeposit, now: buyBalB.totaldeposit });
const rcCount1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
check(rcCount1 === rcCount0 + 1, 'manual deposit: exactly one new commission row', { was: rcCount0, now: rcCount1 });

// CONCURRENT duplicates: same reference fired twice in parallel -> exactly one credit.
const REF2 = 'MDT-C-' + ts;
const [rcA, rcB] = await Promise.all([
  j('POST', '/api/admin/manual-deposits', { uid: BUYER.uid, amount: 100, currency: 'INR', field: 'deposit', reference: REF2 }, TOK),
  j('POST', '/api/admin/manual-deposits', { uid: BUYER.uid, amount: 100, currency: 'INR', field: 'deposit', reference: REF2 }, TOK)
]);
const rcRows2 = await all('SELECT * FROM referral_commissions WHERE payment_id=?', [REF2]);
const mdRows2 = await all('SELECT * FROM manual_deposits WHERE reference=?', [REF2]);
check(rcRows2.length === 1 && mdRows2.length === 1, 'manual deposit: concurrent duplicates -> exactly ONE record', { rc: rcRows2.length, md: mdRows2.length, a: rcA.status, b: rcB.status });
const rcAfter = await one('SELECT COUNT(*) c FROM referral_commissions WHERE payment_id=?', [REF2]);
check(Number(rcAfter.c) === 1, 'manual deposit: concurrent duplicate commission counted once', rcAfter.c);

// INELIGIBLE CASES -----------------------------------------------------------
// (a) no referrer at all
const NOREF = await registerUser('NOREF');
let mdN0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
await j('POST', '/api/admin/manual-deposits', { uid: NOREF.uid, amount: 100, currency: 'INR', field: 'deposit', reference: 'MDT-NR-' + ts }, TOK);
let mdN1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
check(mdN1 === mdN0, 'ineligible: no referrer -> NO commission', { was: mdN0, now: mdN1 });

// (b) self referral
const SELF = await registerUser('SELF');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [SELF.uid, SELF.uid]);
mdN0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
await j('POST', '/api/admin/manual-deposits', { uid: SELF.uid, amount: 100, currency: 'INR', field: 'deposit', reference: 'MDT-SC-' + ts }, TOK);
mdN1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
check(mdN1 === mdN0, 'ineligible: self-referral -> NO commission', { was: mdN0, now: mdN1 });

// (c) OWNER RULE (faa1f0d, 2026-10-18): the commission rate ALWAYS follows
// the referred user's purchased package (₹100 → 50%); the referrer's own
// permanent_commission_rate tier is retained for history only and no longer
// selects the rate. A stale 0.3 tier must neither block nor alter the credit.
const REF3 = await registerUser('REF3');
await db.query('UPDATE users SET permanent_commission_rate=0.3 WHERE uid=?', [REF3.uid]);
const BUY3 = await registerUser('BUY3');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [REF3.uid, BUY3.uid]);
const ref3Bal0 = await one('SELECT `balance` FROM users WHERE uid=?', [REF3.uid]);
mdN0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
await j('POST', '/api/admin/manual-deposits', { uid: BUY3.uid, amount: 100, currency: 'INR', field: 'deposit', reference: 'MDT-R3-' + ts }, TOK);
mdN1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
const ref3Bal1 = await one('SELECT `balance` FROM users WHERE uid=?', [REF3.uid]);
check(mdN1 === mdN0 + 1,
  'owner rule: ₹100 manual deposit credits exactly ONE commission row (stale 0.3 tier ignored)', { was: mdN0, now: mdN1 });
check(Number(ref3Bal1.balance) === Number(ref3Bal0.balance) + 50,
  'owner rule: rate = buyer package rate 50% → referrer +₹50 despite 0.3 tier', { was: ref3Bal0.balance, now: ref3Bal1.balance });
const rc3 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', ['MDT-R3-' + ts]);
check(!!rc3 && Number(rc3.commission_rate) === 0.5 && Number(rc3.commission) === 50,
  'owner rule: ledger records rate 0.5 / commission 50 (package rate, not referrer tier)', rc3 && { rate: rc3.commission_rate, c: rc3.commission });

// (d) wallet-balance credit never earns commission (deposit principal only)
const REF4 = await registerUser('REF4');
await db.query('UPDATE users SET permanent_commission_rate=0.5 WHERE uid=?', [REF4.uid]);
const BUY4 = await registerUser('BUY4');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [REF4.uid, BUY4.uid]);
mdN0 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
await j('POST', '/api/admin/manual-deposits', { uid: BUY4.uid, amount: 100, currency: 'INR', field: 'balance', reference: 'MDT-WB-' + ts }, TOK);
mdN1 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
check(mdN1 === mdN0, 'ineligible: wallet-balance credit -> NO commission', { was: mdN0, now: mdN1 });

// (e) unknown user rejected (backend validates the selected user)
r = await j('POST', '/api/admin/manual-deposits', { uid: 'U99999M', amount: 10, currency: 'INR', field: 'deposit' }, TOK);
check(r.status === 404, 'manual deposit: unknown user -> 404 (backend validation)', r.status);

// ===========================================================================
// 5. DASHBOARD SHORTCUT == MANUAL DEPOSITS SECTION (one shared service)
// ===========================================================================
// deposit credit through adjust-funds: same table, same commission rules.
const REF5 = await registerUser('REF5');
await db.query('UPDATE users SET permanent_commission_rate=0.5 WHERE uid=?', [REF5.uid]);
const BUY5 = await registerUser('BUY5');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [REF5.uid, BUY5.uid]);
const ref5Bal0 = await one('SELECT `balance` FROM users WHERE uid=?', [REF5.uid]);
const buy5Dep0 = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUY5.uid]);
const mdCount0 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
r = await j('POST', '/api/admin/adjust-funds', { uid: BUY5.uid, field: 'deposit', currency: 'INR', action: 'add', amount: 100 }, TOK);
check(r.status === 200 && r.d.success, 'dashboard: adjust-funds deposit add -> 200', r.d);
const buy5Dep1 = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUY5.uid]);
check(Number(buy5Dep1.totaldeposit) === Number(buy5Dep0.totaldeposit) + 100, 'dashboard: principal credited', { was: buy5Dep0.totaldeposit, now: buy5Dep1.totaldeposit });
const adjRow = r.d && r.d.data;
check(!!adjRow && adjRow.ledger_id && adjRow.uid === BUY5.uid && Number(adjRow.amount) === 100 && String(adjRow.reference).startsWith('ADJ-'), 'dashboard: ADJ- record carries ledger + user + amount', adjRow && { ref: adjRow.reference, ledger: adjRow.ledger_id });
const ref5Bal1 = await one('SELECT `balance` FROM users WHERE uid=?', [REF5.uid]);
check(Number(ref5Bal1.balance) === Number(ref5Bal0.balance) + 50, 'dashboard: SAME commission rule applies (50% credited)', { was: ref5Bal0.balance, now: ref5Bal1.balance });
const rc5 = await one('SELECT * FROM referral_commissions WHERE buyer_uid=? ORDER BY id DESC LIMIT 1', [BUY5.uid]);
check(!!rc5 && Number(rc5.commission) === 50 && String(rc5.payment_id) === String(adjRow.reference), 'dashboard: commission ledger keyed to the shared record', rc5 && { pid: rc5.payment_id, c: rc5.commission });

// minus (deduction): audited adjustment, NO deposit record, NO commission.
const mdCount2 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
const rcCount2 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
const buy5Dep2 = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUY5.uid]);
r = await j('POST', '/api/admin/adjust-funds', { uid: BUY5.uid, field: 'deposit', currency: 'INR', action: 'minus', amount: 40 }, TOK);
check(r.status === 200 && r.d.success, 'dashboard: adjust-funds minus -> 200', r.d);
const mdCount3 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
const rcCount3 = Number((await one('SELECT COUNT(*) c FROM referral_commissions')).c);
const buy5Dep3 = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [BUY5.uid]);
check(mdCount3 === mdCount2, 'dashboard: minus is NOT a deposit record', { was: mdCount2, now: mdCount3 });
check(rcCount3 === rcCount2, 'dashboard: minus never earns commission', { was: rcCount2, now: rcCount3 });
check(Number(buy5Dep3.totaldeposit) === Number(buy5Dep2.totaldeposit) - 40, 'dashboard: deduction applied', { was: buy5Dep2.totaldeposit, now: buy5Dep3.totaldeposit });
const adjAud = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='adjust_deposit_minus' AND target_uid=? ORDER BY id DESC LIMIT 1", [BUY5.uid]);
check(!!adjAud && Number(adjAud.amount) === 40 && String(adjAud.metadata_json).includes('previousInr'), 'dashboard: minus has an audit row with prev/new', adjAud && { amount: adjAud.amount });

// security on both entry points
r = await j('POST', '/api/admin/adjust-funds', { uid: BUY5.uid, field: 'balance', currency: 'INR', action: 'add', amount: 10 }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'security: support cannot adjust-funds (403)', r.d);
r = await j('POST', '/api/admin/manual-deposits', { uid: BUY5.uid, amount: 10, currency: 'INR' }, SECTOK);
check(r.status === 403, 'security: support cannot create manual deposits (403)', r.status);
r = await j('POST', '/api/admin/manual-deposits', { uid: BUY5.uid, amount: 10, currency: 'INR' }, BUY.token);
check(r.status === 401 || r.status === 403, 'security: ordinary user cannot create manual deposits', r.status);

// ===========================================================================
// 6. REPORTS SEE THE MANUAL DATA (real, consistent records everywhere)
// ===========================================================================
// BUY (today's registrant) gets a genuine manual deposit — this is the record
// Today's Registration Report must count.
const REF_BUY = 'MDT-BUY-' + ts;
r = await j('POST', '/api/admin/manual-deposits',
  { uid: BUY.uid, amount: 100, currency: 'INR', field: 'deposit', reference: REF_BUY, note: 'registrant manual deposit' }, TOK);
check(r.status === 200 && r.d.success && r.d.data && r.d.data.status === 'completed', 'manual deposit for registrant BUY created', r.d.data && { id: r.d.data.id });
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
const rep2 = r.d.data || {};
const rowBUY2 = (rep2.rows || []).find(x => x.uid === BUY.uid);
check(!!rowBUY2 && rowBUY2.depositCount >= 1 && Number(rowBUY2.totalInr) >= 100,
  'registration report: manual deposit counted for today registrant', rowBUY2);
check((rowBUY2.statuses || []).includes('completed'), 'registration report: manual deposit status visible', rowBUY2 && rowBUY2.statuses);
check(Number(rep2.depositTotalInr) >= 100 + Number(rep.depositTotalInr || 0) - 0.001 || Number(rep2.depositTotalInr) >= 100,
  'registration report: INR totals include the manual deposit', { before: rep.depositTotalInr, after: rep2.depositTotalInr });

r = await j('GET', '/api/admin/commission-report?range=all', null, TOK);
const com = r.d.data || {};
check((com.recent || []).some(x => x.paymentId === REF1), 'commission report: manual commission row in recent list', com.recent && com.recent[0]);
check(com.reconciliation && com.reconciliation.matched === true, 'commission report: still MATCHED with manual commissions', com.reconciliation);
check(Number(com.reconciliation.manualSum || 0) >= 50, 'commission report: manual commission sum reported separately', com.reconciliation);
check(com.allTime && com.allTime.count >= rcCount0 + 1, 'commission report: all-time ledger includes manual rows', com.allTime);
const uwRef = (com.userWise || []).find(x => x.uid === REF.uid);
check(!!uwRef && uwRef.commission >= 50, 'commission report: user-wise history for the referrer', uwRef);

r = await j('GET', '/api/admin/system-health', null, TOK);
const health = r.d.data || {};
check(health.integrity && health.integrity.commissionLedgerMatched === true, 'health: gateway commission ledger still MATCHED', health.integrity);
check(Number(health.integrity.manualCommissionSum || 0) >= 50, 'health: manual commission sum visible separately', health.integrity);
check(health.counts && Number(health.counts.manual_deposits) > 0, 'health: manual_deposits table counted', health.counts);

// all-data carries the shared records for the panel.
r = await j('GET', '/api/admin/all-data', null, TOK);
const mdList = (r.d.data && r.d.data.manual_deposits) || [];
check(mdList.some(m => m.reference === REF1), 'panel data: manual_deposits list includes the section record', mdList.length);

// ===========================================================================
// 7. jsdom UI — searchable user selector replaces manual typing
// ===========================================================================
const env = await loadPage('admin_2.html', { token: TOK, user: { uid: 'UM0001M' }, waitMs: 4000 });
const w = env.window;
check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), 'UI: panel parses + boots', (env.pageErrors || []).slice(0, 1));
check(typeof w.epMdSearch === 'function' && typeof w.epMdSelect === 'function', 'UI: search selector functions exist', typeof w.epMdSearch);
try { await w.fetchAllData(); } catch (e) {}
await waitMs(500);
w.switchTab('manual-deposits');
await waitMs(300);
const searchInput = w.document.getElementById('md-search');
check(!!searchInput, 'UI: search input present in Manual Deposits form');
check(!!w.document.getElementById('md-uid'), 'UI: selected-user field kept (compat)');
if (searchInput) {
  searchInput.value = BUY.uid;
  await w.epMdSearch(1);
  await waitMs(600);
  const resHtml = w.document.getElementById('md-search-results')?.innerHTML || '';
  check(resHtml.includes(BUY.uid), 'UI: search results render the matching user', resHtml.slice(0, 200));
  check(resHtml.includes(BUY.phone) || resHtml.includes(BUY.name), 'UI: result row shows name/phone details', resHtml.slice(0, 300));
  w.epMdSelect(BUY.uid);
  await waitMs(200);
  const sel = w.document.getElementById('md-uid')?.value || '';
  check(sel === BUY.uid, 'UI: selecting a user fills the User ID field', sel);
  const info = w.document.getElementById('md-user-info')?.innerHTML || '';
  check(info.includes(BUY.uid) && info.includes(BUY.name), 'UI: selected-user info card shows UID + name', info.slice(0, 200));
}
// report tabs render through their real loaders (404 fix visible in UI)
w.switchTab('today-report');
try { await w.loadRegistrationReport('today'); } catch (e) { check(false, 'UI: registration report loader threw', String(e)); }
await waitMs(400);
const rrReg = w.document.getElementById('rr-registered')?.innerText || '';
check(/^\d+$/.test(rrReg.trim()) && Number(rrReg) >= 2, 'UI: registration report renders real count', rrReg);
w.switchTab('commission-mgmt');
try { await w.loadCommissionReport('all'); } catch (e) { check(false, 'UI: commission report loader threw', String(e)); }
await waitMs(400);
const cmRecent = w.document.getElementById('cm-recent-body')?.innerHTML || '';
check(cmRecent.includes(REF1), 'UI: commission report renders manual ledger rows', cmRecent.slice(0, 200));
const cmRecon = w.document.getElementById('cm-recon')?.innerText || '';
check(/MATCHED|MISMATCH/.test(cmRecon), 'UI: reconciliation renders', cmRecon);
env.dom.window.close();

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
