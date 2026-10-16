// ---------------------------------------------------------------------------
// UPDATES 62/63/64 + PHASE 2 ROLE PERMISSIONS + PHASE 8 STATE — isolated E2E
// Runs against earningpay_test on port 3999 — NEVER the live database.
// Covers: Main-Admin-only enforcement, secondary admin roles (admin_users),
// manual deposits (ledger + duplicate protection), registration/deposit
// report accuracy, commission management report + reconciliation, and the
// payment-option/fee defaults.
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
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

// ---------- setup ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.token && al.d.role === 'main', 'main admin panel-login -> token role=main', al.d);
const TOK = al.d.token;

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `upd${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `Upd ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}
const settle = (buyerToken, paymentId, currency, amount, name) =>
  j('POST', '/api/callable/settleSuccessfulPayment',
    { data: { paymentId, transactionId: paymentId, paymentStatus: 'successful', currency, packageAmount: amount, packageName: name || 'Starter' } }, buyerToken);

// ===========================================================================
// PHASE 2 — backend permission enforcement
// ===========================================================================
// Secondary admin: owner-configured admin_users row (role support).
const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support Admin (test)', SUP.email, 'support']);

// Secondary admin can open the panel with THEIR role and reach non-financial admin APIs.
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
check(secLogin.status === 200 && !!secLogin.d.token && secLogin.d.role === 'support', 'secondary admin panel-login -> role=support', secLogin.d);
const SECTOK = secLogin.d.token;
const wrong = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'nope' });
check(wrong.status === 401, 'secondary admin wrong password -> 401', wrong.status);

let r = await j('GET', '/api/admin/notifications', null, SECTOK);
check(r.status === 200, 'support role: non-financial admin API allowed (200)', r.status);
const before = await one('SELECT `balance` FROM users WHERE uid=?', [SUP.uid]);
r = await j('POST', '/api/admin/adjust-funds', { uid: SUP.uid, field: 'balance', currency: 'INR', action: 'add', amount: 999 }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: adjust-funds blocked (403 Main Admin)', r);
r = await j('POST', '/api/admin/manual-deposits', { uid: SUP.uid, amount: 10, currency: 'INR' }, SECTOK);
check(r.status === 403, 'support role: manual-deposits blocked (403)', r.status);
r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, SECTOK);
check(r.status === 403, 'support role: registration report blocked (403)', r.status);
r = await j('GET', '/api/admin/commission-report?range=all', null, SECTOK);
check(r.status === 403, 'support role: commission report blocked (403)', r.status);
r = await j('POST', '/api/admin/withdrawal-status', { id: 'WD-x', status: 'approved' }, SECTOK);
check(r.status === 403, 'support role: withdrawal decision blocked (403)', r.status);
r = await j('POST', '/api/admin/unlock-principal', { uid: SUP.uid, mode: 'full', currency: 'INR' }, SECTOK);
check(r.status === 403, 'support role: principal unlock blocked (403)', r.status);
r = await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: false }, SECTOK);
check(r.status === 403, 'support role: payment settings blocked (403)', r.status);
const after = await one('SELECT `balance` FROM users WHERE uid=?', [SUP.uid]);
check(Number(after.balance) === Number(before.balance), 'support role: balance untouched by blocked calls', { was: before.balance, now: after.balance });

// Ordinary user: no admin access at all.
const ORD = await registerUser('ORD');
r = await j('GET', '/api/admin/notifications', null, ORD.token);
check(r.status === 403, 'ordinary user: admin API blocked (403)', r.status);
// Unauthenticated: 401.
r = await j('GET', '/api/admin/all-data');
check(r.status === 401, 'no token: admin API 401', r.status);

// Main admin still has full authority.
r = await j('POST', '/api/admin/adjust-funds', { uid: ORD.uid, field: 'balance', currency: 'INR', action: 'add', amount: 10 }, TOK);
check(r.status === 200 && r.d.success, 'main admin: adjust-funds allowed', r.d);

// ===========================================================================
// UPDATE 62 — manual deposits
// ===========================================================================
const MDREF = 'UT62-' + ts;
const bal0 = await one('SELECT `balance` FROM users WHERE uid=?', [ORD.uid]);
r = await j('POST', '/api/admin/manual-deposits',
  { uid: ORD.uid, amount: 500, currency: 'INR', field: 'balance', reference: MDREF, note: 'offline cash' }, TOK);
check(r.status === 200 && r.d.success && r.d.data.status === 'completed', 'manual deposit created (status completed)', r.d.data && { id: r.d.data.id, status: r.d.data.status });
const mdId = r.d.data && r.d.data.id;
const bal1 = await one('SELECT `balance` FROM users WHERE uid=?', [ORD.uid]);
check(Number(bal1.balance) === Number(bal0.balance) + 500, 'wallet credited exactly 500', { was: bal0.balance, now: bal1.balance });
const mdRow = await one('SELECT * FROM manual_deposits WHERE id=?', [mdId]);
check(!!mdRow && !!mdRow.ledger_id && mdRow.created_by && mdRow.approved_by, 'row has ledger link + created/approved by', mdRow && { ledger: mdRow.ledger_id, by: mdRow.created_by });
const led = await one("SELECT * FROM admin_action_ledger_v2 WHERE id=?", [mdRow.ledger_id]);
check(!!led && led.action === 'manual_deposit_balance' && Number(led.amount) === 500 && led.reference_id === MDREF, 'ledger transaction matches (500, ref)', led && { action: led.action, amount: led.amount });

// Duplicate reference replays WITHOUT crediting again.
r = await j('POST', '/api/admin/manual-deposits',
  { uid: ORD.uid, amount: 500, currency: 'INR', field: 'balance', reference: MDREF }, TOK);
check(r.status === 200 && r.d.duplicate === true, 'duplicate reference -> replay duplicate:true', r.d);
const bal2 = await one('SELECT `balance` FROM users WHERE uid=?', [ORD.uid]);
check(Number(bal2.balance) === Number(bal1.balance), 'no double credit on duplicate', bal2.balance);

// Validation.
r = await j('POST', '/api/admin/manual-deposits', { uid: ORD.uid, amount: 0, currency: 'INR' }, TOK);
check(r.status === 400, 'amount 0 -> 400', r.status);
r = await j('POST', '/api/admin/manual-deposits', { uid: 'U99999M', amount: 10, currency: 'INR' }, TOK);
check(r.status === 404, 'unknown user -> 404', r.status);

// adjust-funds credits are also recorded (no silent credit anywhere).
const mdCount0 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
r = await j('POST', '/api/admin/adjust-funds', { uid: ORD.uid, field: 'balance', currency: 'INR', action: 'add', amount: 7 }, TOK);
const mdCount1 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
check(mdCount1 === mdCount0 + 1, 'adjust-funds ADD also lands in manual_deposits', { was: mdCount0, now: mdCount1 });
const adjRow = await one("SELECT * FROM manual_deposits WHERE reference LIKE 'ADJ-%' ORDER BY created_at DESC LIMIT 1");
check(!!adjRow && !!adjRow.ledger_id, 'adjust-funds entry carries ledger txn', adjRow && { ref: adjRow.reference, ledger: adjRow.ledger_id });
await j('POST', '/api/admin/adjust-funds', { uid: ORD.uid, field: 'balance', currency: 'INR', action: 'minus', amount: 7 }, TOK);
const mdCount2 = Number((await one('SELECT COUNT(*) c FROM manual_deposits')).c);
check(mdCount2 === mdCount1, 'adjust-funds MINUS is not a deposit entry (no row)', { was: mdCount1, now: mdCount2 });

// all-data carries the section list for the panel.
r = await j('GET', '/api/admin/all-data', null, TOK);
check(!!r.d.data && Array.isArray(r.d.data.manual_deposits) && r.d.data.manual_deposits.some(m => m.reference === MDREF),
  'all-data includes manual_deposits list', r.d.data && r.d.data.manual_deposits && r.d.data.manual_deposits.length);

// ===========================================================================
// UPDATE 63 — today's registration & deposit report (accuracy)
// ===========================================================================
const R63 = await registerUser('R63');           // registered today, will deposit 100 INR
const N63 = await registerUser('N63');           // registered today, never deposits
const B63 = await registerUser('B63');           // registered today, deposits 10 USDT
const O63 = await registerUser('O63');           // backdated user, deposits 250 INR
await db.query("UPDATE users SET created_at = UNIX_TIMESTAMP(DATE_SUB(NOW(), INTERVAL 3 DAY)) * 1000 WHERE uid=?", [O63.uid]);
let sr = await settle(R63.token, 'UT63R' + ts, 'INR', 100);
check(sr.status === 200 && sr.d.data && sr.d.data.settled === true, '63: settle INR 100 for R63', sr.d);
sr = await settle(B63.token, 'UT63B' + ts, 'USDT', 10);
check(sr.status === 200 && sr.d.data && sr.d.data.settled === true, '63: settle USDT 10 for B63', sr.d);
sr = await settle(O63.token, 'UT63O' + ts, 'INR', 200);
check(sr.status === 200 && sr.d.data && sr.d.data.settled === true, '63: settle INR 200 for O63 (older user)', sr.d);
// A PENDING payment must never count as a successful deposit.
await db.query("INSERT INTO payments (payment_id, transaction_id, uid, currency, package_amount, status, created_at) VALUES (?,?,?,?,?,?,NOW())",
  ['UT63P' + ts, 'UT63P' + ts, N63.uid, 'INR', 999, 'pending']);

r = await j('GET', '/api/admin/registration-deposit-report?range=today', null, TOK);
check(r.status === 200 && r.d.data, '63: report responds (main admin)', r.status);
const rep = r.d.data;
check(rep.range === 'today' && rep.registered >= 3, '63: today range + registered>=3', { range: rep.range, reg: rep.registered });
const rowR = (rep.rows || []).find(x => x.uid === R63.uid);
const rowN = (rep.rows || []).find(x => x.uid === N63.uid);
const rowB = (rep.rows || []).find(x => x.uid === B63.uid);
check(!!rowR && rowR.depositCount >= 1 && rowR.totalInr >= 100 && !!rowR.registeredAt && !!rowR.lastDepositAt && (rowR.currencies || []).includes('INR'), '63: R63 user-wise row w/ dates+amount+currency', rowR);
check(!!rowN && rowN.depositCount === 0 && rowN.lastDepositAt === null, '63: N63 pending payment NOT counted (still not-deposited)', rowN);
check(!!rowB && rowB.totalUsdt >= 10 && (rowB.currencies || []).includes('USDT'), '63: USDT kept separate from INR', rowB);
check(rep.depositedUsers >= 2 && rep.depositTotalInr >= 300 && rep.depositTotalUsdt >= 10, '63: aggregate INR/USDT totals', { du: rep.depositedUsers, inr: rep.depositTotalInr, usdt: rep.depositTotalUsdt });
check(rep.olderDepositorUsers >= 1 && rep.olderDepositTotalInr >= 200, '63: older-user deposits split out', { older: rep.olderDepositorUsers, olderInr: rep.olderDepositTotalInr });
check(rep.notDeposited >= 1 && rep.conversionPct === Math.round((rep.depositedUsers / rep.registered) * 100),
  '63: conversion percentage consistent', { nd: rep.notDeposited, conv: rep.conversionPct });
check(Number(rep.registered) === Number(rep.depositedUsers) + Number(rep.notDeposited), '63: registered = deposited + not-deposited', rep);
const allR = await j('GET', '/api/admin/registration-deposit-report?range=all', null, TOK);
check(allR.status === 200 && allR.d.data.registered >= rep.registered, '63: all-time range >= today', allR.d.data && { reg: allR.d.data.registered });
const rowOall = ((allR.d && allR.d.data && allR.d.data.rows) || []).find(x => x.uid === O63.uid);
check(!!rowOall && rowOall.totalInr >= 200 && (rowOall.registeredAt || 0) < Date.now() - 2 * 86400000, '63: older user appears in all-time rows with their deposit', rowOall);
await db.query("DELETE FROM payments WHERE payment_id=?", ['UT63P' + ts]);   // remove the seeded pending row

// ===========================================================================
// UPDATE 64 — commission management (50%/60% rates, ledger-based, reconciled)
// ===========================================================================
async function refPair(tag, rate) {
  const ref = await registerUser('RF' + tag);
  await db.query('UPDATE users SET permanent_commission_rate=? WHERE uid=?', [rate, ref.uid]);
  const buyer = await registerUser('BY' + tag);
  await db.query('UPDATE users SET referred_by=? WHERE uid=?', [ref.uid, buyer.uid]);
  return { ref, buyer };
}
const p50 = await refPair('50', 0.5);
let cr = await settle(p50.buyer.token, 'UT64A' + ts, 'INR', 100);
check(cr.status === 200 && cr.d.data && cr.d.data.settled === true && Number(cr.d.data.commission) === 50 && Number(cr.d.data.referrerRate) === 0.5,
  '64: 50% commission auto-credited on settle', cr.d.data);
const p60 = await refPair('60', 0.6);
cr = await settle(p60.buyer.token, 'UT64B' + ts, 'INR', 200);
check(cr.status === 200 && cr.d.data && cr.d.data.settled === true && Number(cr.d.data.commission) === 120 && Number(cr.d.data.referrerRate) === 0.6,
  '64: 60% commission auto-credited on settle', cr.d.data);

r = await j('GET', '/api/admin/commission-report?range=all', null, TOK);
check(r.status === 200 && r.d.data, '64: report responds (main admin)', r.status);
const com = r.d.data;
check(com.allTime && com.allTime.count >= 2 && com.byRate.rate50.sum >= 50 && com.byRate.rate60.sum >= 120,
  '64: credited totals under existing 50%/60% buckets', { all: com.allTime, r50: com.byRate.rate50, r60: com.byRate.rate60 });
const curInr = (com.currencyWise || []).find(c => c.currency === 'INR');
check(!!curInr && curInr.commission >= 170, '64: currency-wise INR bucket >= 170', com.currencyWise);
const uw50 = (com.userWise || []).find(x => x.uid === p50.ref.uid);
check(!!uw50 && uw50.count >= 1 && uw50.commission >= 50 && !!uw50.name, '64: user-wise history for 50% referrer', uw50);
check(Array.isArray(com.recent) && com.recent.length >= 2 && com.recent.some(x => x.paymentId === 'UT64A' + ts) &&
  com.recent.every(x => !!x.paymentId && !!x.createdAt), '64: recent rows carry transaction refs + credit timestamps', com.recent && com.recent[0]);
check(Array.isArray(com.duplicates) && com.duplicates.length === 0, '64: duplicate detection = none', com.duplicates);
check(com.reconciliation && com.reconciliation.matched === true, '64: reconciliation MATCHED (report vs ledger)', com.reconciliation);
check(com.failedOrReversed && com.failedOrReversed.count === 0, '64: no failed/reversed credits pending', com.failedOrReversed);
check(Array.isArray(com.packageWise) && com.packageWise.length >= 1 && com.packageWise.every(p => p.currency && p.packageAmount > 0),
  '64: package-wise totals present', com.packageWise && com.packageWise.slice(0, 2));

// ===========================================================================
// PHASE 8 — payment option defaults preserved (fee OFF, demo ON, USDT OFF)
// ===========================================================================
r = await j('GET', '/api/admin/all-data', null, TOK);
const poList = (r.d.data && r.d.data.payment_options) || [];
const findPo = m => poList.find(x => String(x.method) === m);
const poDemo = findPo('demo_checkout');
const poUsdt = findPo('usdt_trc20');
const poFee = findPo('withdrawal_fee');
const feeCfg = (() => { try { return poFee && poFee.config_json ? JSON.parse(poFee.config_json) : {}; } catch (e) { return {}; } })();
check(!!poDemo && Number(poDemo.enabled) === 1, 'P8: demo checkout remains ON', poDemo);
check(!!poUsdt && Number(poUsdt.enabled) === 0, 'P8: USDT manual option remains OFF by default', poUsdt);
check(!!poFee && Number(poFee.enabled) === 0 && Number(feeCfg.percent || 0) === 0, 'P8: withdrawal fee remains OFF / 0% default', poFee && { enabled: poFee.enabled, cfg: feeCfg });

// ===========================================================================
// FRONTEND (jsdom) — role visibility + the three sections render with data
// ===========================================================================
const env2 = await loadPage('admin_2.html', { token: TOK, user: { uid: 'UM0001M' }, waitMs: 4000 });
const w2 = env2.window;
check(!(env2.pageErrors || []).some(e => /SyntaxError/.test(e)), 'UI: admin panel parses + boots without errors', (env2.pageErrors || []).slice(0, 1));
check(typeof w2.epIsMainAdmin === 'function' && w2.epIsMainAdmin() === true, 'UI: main admin recognized', w2.__adminRole);
check(w2.document.getElementById('nav-manual-deposits')?.style.display !== 'none', 'UI: main admin sees manual deposits nav');
check(w2.document.getElementById('nav-today-report')?.style.display !== 'none', 'UI: main admin sees today-report nav');
check(w2.document.getElementById('nav-commission-mgmt')?.style.display !== 'none', 'UI: main admin sees commission nav');
try { await w2.fetchAllData(); } catch (e) {}
await waitMs(600);
w2.switchTab('manual-deposits');
await waitMs(300);
const mdHtml = w2.document.getElementById('manual-deposits-table-body')?.innerHTML || '';
check(mdHtml.includes(MDREF), 'UI: manual deposit row renders in table');
// Full UI submit path: form -> API -> audited ledger row -> rendered row.
const UIREF = 'UTUI-' + ts;
w2.document.getElementById('md-uid').value = ORD.uid;
w2.document.getElementById('md-field').value = 'balance';
w2.document.getElementById('md-currency').value = 'INR';
w2.document.getElementById('md-amount').value = '44';
w2.document.getElementById('md-reference').value = UIREF;
w2.document.getElementById('md-note').value = 'ui submit';
await w2.submitManualDeposit();
await waitMs(500);
const mdHtml2 = w2.document.getElementById('manual-deposits-table-body')?.innerHTML || '';
check(mdHtml2.includes(UIREF), 'UI: form submit credits + renders audited row');
const uiBal = await one('SELECT `balance` FROM users WHERE uid=?', [ORD.uid]);
check(Number(uiBal.balance) === Number(bal2.balance) + 44, 'UI: wallet credited 44 via the form', uiBal.balance);
w2.switchTab('today-report');
await w2.loadRegistrationReport('today');
await waitMs(300);
const rr = w2.document.getElementById('rr-registered')?.innerText || '';
check(/^\d+$/.test(rr.trim()) && Number(rr) >= 3, 'UI: registration report renders count', rr);
w2.switchTab('commission-mgmt');
await w2.loadCommissionReport('all');
await waitMs(300);
const cmBody = w2.document.getElementById('cm-recent-body')?.innerHTML || '';
const cmRecon = w2.document.getElementById('cm-recon')?.innerText || '';
check(cmBody.includes('UT64A'), 'UI: commission rows render');
check(/MATCHED|MISMATCH/.test(cmRecon), 'UI: reconciliation status renders', cmRecon);
// Secondary role hides the financial navs and blocks the actions in the UI too.
w2.__adminRole = 'support';
w2.applyAdminRoleUI();
check(w2.document.getElementById('nav-manual-deposits')?.classList.contains('hidden') === true, 'UI: support role hides manual deposits nav');
check(w2.document.getElementById('nav-today-report')?.classList.contains('hidden') === true, 'UI: support role hides today-report nav');
check(w2.document.getElementById('nav-commission-mgmt')?.classList.contains('hidden') === true, 'UI: support role hides commission nav');
check(w2.document.getElementById('nav-payments')?.classList.contains('hidden') === true, 'UI: support role hides payments nav');
check(w2.epIsMainAdmin() === false, 'UI: support role not main admin');
w2.__adminRole = 'main';
w2.applyAdminRoleUI();
check(w2.document.getElementById('nav-manual-deposits')?.classList.contains('hidden') === false, 'UI: main role restores nav');
env2.dom.window.close();

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
