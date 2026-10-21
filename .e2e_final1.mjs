// FINAL E2E (part 1) — run AFTER the database cleanup, no resets allowed.
// 1) Browser-register User A through index.html (real form + test-mode OTP).
// 2) Verify Profile + Team pages in a browser context (jsdom) for A.
// 3) Browser-register User B through A's referral link (?ref=CODE).
// 4) B buys the ₹200 package through the Product page UI (PayPal demo checkout).
// 5) Verify: deposit persisted, dashboard Total Deposit ₹200 immediately,
//    direct referrer A credited with the existing 0.60 rate (=₹120),
//    earnings fields, team stats, and duplicate-submission idempotency.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';

import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const db = await mysql.createConnection(dbConfig());
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

async function waitMs(ms) { return new Promise(r => setTimeout(r, ms)); }

async function browserRegister({ email, password, firstName, lastName, phone, ref }) {
  const page = await loadPage('index.html', { stripImports: true, path: ref ? ('/?ref=' + encodeURIComponent(ref)) : '/', waitMs: 2500 });
  const w = page.window;
  const set = (id, v) => { const el = w.document.getElementById(id); if (el) el.value = v; };
  set('firstName', firstName); set('lastName', lastName); set('emailInput', email);
  set('phoneNumberInput', phone); set('password', password); set('confirmPassword', password);
  const join = w.document.getElementById('joinCode') ? w.document.getElementById('joinCode').value : null;
  const otpBtn = w.document.getElementById('sendOtpBtn');
  if (otpBtn) otpBtn.click();
  const otpMsg = page.alerts.find(a => /OTP for/.test(a)) || '';
  const otp = (otpMsg.match(/(\d{6})\s*$/) || [])[1] || '';
  set('otpInput', otp);
  const form = w.document.getElementById('registerForm');
  form.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  let row = null;
  for (let i = 0; i < 50; i++) {
    await waitMs(400);
    row = await one('SELECT * FROM users WHERE email=?', [email]);
    if (row) break;
  }
  await waitMs(1500); // let the client finish its profile/index writes
  // The registration page writes the canonical profile (own UID, referral code,
  // referrer) AFTER the auth/server row first appears. Re-read until that final
  // write lands so every later assertion uses the canonical record, not the
  // transient server-side row.
  for (let i = 0; i < 20; i++) {
    row = await one('SELECT * FROM users WHERE email=?', [email]);
    if (row && (row.referred_by_user_id || row.referred_by_uid || row.referred_by)) break;
    await waitMs(500);
  }
  const status = w.document.getElementById('registerStatus') ? w.document.getElementById('registerStatus').textContent : '';
  const regAlert = page.alerts.find(a => /REGISTRATION SUCCESSFUL/.test(a)) || '';
  const moduleErrs = w.__MODULE_ERRORS__ || [];
  return { page, row, status, regAlert, join, moduleErrs };
}

// ===============================================================
// STEP 1: Register User A through the real registration page
// ===============================================================
const emailA = `finala${ts}@test.local`;
const passW = 'pass1234';
const regA = await browserRegister({ email: emailA, password: passW, firstName: 'Final', lastName: 'Alpha', phone: '9876500001' });
check(!!regA.row, 'S1 register A persisted in DB', regA.status);
  // faa1f0d contract (owner-approved): success = the status line + the themed
  // Continue dialog; the OLD alert that embedded the UID was deliberately
  // removed from the page (UID format is asserted from the DB below).
  const regOverlay = [...regA.page.window.document.querySelectorAll('div[role="dialog"][aria-label="Registration Successful"]')].pop();
  const regSuccessText = String(regA.status || '') + ' ' + (regOverlay ? String(regOverlay.textContent || '') : '');
  check(/Registration Successful!/.test(regSuccessText) && /Your account has been created successfully\./.test(regSuccessText),
    'S1 registration success shown (status line + themed Continue dialog)',
    { status: regA.status, overlay: regOverlay ? String(regOverlay.textContent).slice(0, 100) : null });
check(regA.moduleErrs.length === 0, 'S1 index page module ran without errors', regA.moduleErrs);
const A = regA.row || {};
check(/^U\d{5}M$/.test(String(A.uid || '')), 'S1 A UID format U#####M (unchanged generation)', A.uid);
check(/^MU\d{5}[A-Z]$/.test(String(A.referral_code || '')), 'S1 A referral code format MU#####X (unchanged generation)', A.referral_code);
const aRef = A.referred_by_user_id || A.referred_by_uid || A.referred_by || null;
const aRefRow = aRef ? await one('SELECT uid FROM users WHERE (auth_id=? OR uid=?) LIMIT 1', [aRef, aRef]) : null;
check(!!aRef && (aRef === 'UM0001' || (aRefRow && aRefRow.uid === 'UM0001')), 'S1 A default join code UM0001 stored (resolves to platform admin)', { r: A.referred_by_user_id, u: A.referred_by_uid, resolved: aRefRow && aRefRow.uid });

// ===============================================================
// STEP 2: Login User A + Profile page in browser
// ===============================================================
const loginA = await j('POST', '/api/auth/login', { email: emailA, password: passW });
check(loginA.status === 200 && !!loginA.d.token, 'S2 A login works immediately after registration', loginA.d);
const tokA = loginA.d.token;
const userA = { uid: loginA.d.uid, authUid: loginA.d.authUid, email: emailA, name: loginA.d.name, phone: loginA.d.phone };
const meA = await j('GET', '/api/auth/me', null, tokA);
check(meA.status === 200 && meA.d.uid === A.uid, 'S2 session resolves A', meA.d && meA.d.uid);

{
  const p = await loadPage('Profile.html', { token: tokA, user: userA, waitMs: 3500 });
  check(textOf(p.window, 'userName') === 'Final Alpha', 'S2 Profile shows Full Name', textOf(p.window, 'userName'));
  check(textOf(p.window, 'userPhone') === '9876500001', 'S2 Profile shows Phone Number', textOf(p.window, 'userPhone'));
  check(textOf(p.window, 'userUid') === A.uid, 'S2 Profile shows UID', textOf(p.window, 'userUid'));
  check(!p.window.document.getElementById('adminId'), 'S2 Profile has NO Admin ID element', null);
  check(!/Admin ID/.test(p.window.document.body.innerText || ''), 'S2 Profile text has no "Admin ID"', null);
  check(!/Referral (ID|Code)/i.test(p.window.document.body.innerText || ''), 'S2 Profile shows no referral code', null);
  check(textOf(p.window, 'agentStatus') === 'Not Applied', 'S2 Profile Agent status = Not Applied', textOf(p.window, 'agentStatus'));
  check((p.window.__MODULE_ERRORS__ || []).length === 0 && p.pageErrors.length === 0, 'S2 Profile page: no script errors', { m: p.window.__MODULE_ERRORS__, e: p.pageErrors.slice(0, 2) });
  p.dom.window.close();
}

// ===============================================================
// STEP 3: Team page for A — referral link + copy, no Referrer ID block, stats 0/0/0/0
// ===============================================================
{
  const t = await loadPage('Team.html', { token: tokA, user: userA, waitMs: 3500 });
  const w = t.window;
  const expectedLink = BASE + '/?ref=' + A.referral_code;
  check(textOf(w, 'refLink') === expectedLink, 'S3 Team shows origin-based referral link with real code', { got: textOf(w, 'refLink'), want: expectedLink });
  const copyBtn = w.document.getElementById('copyBtn');
  check(!!copyBtn && /COPY/i.test(copyBtn.textContent), 'S3 Team has COPY button', null);
  if (copyBtn) { copyBtn.click(); await waitMs(300); check(w.__copied === expectedLink, 'S3 COPY copies the full referral URL', w.__copied); }
  const bodyText = w.document.body.innerText || '';
  check(!/Referrer ID|Referral ID/i.test(bodyText), 'S3 Team has NO Referrer/Referral ID block', null);
  check(textOf(w, 'directRef') === '0' && textOf(w, 'indirectRef') === '0' && textOf(w, 'totalTeam') === '0' && textOf(w, 'activeDirectRef') === '0', 'S3 Team stats start 0/0/0/0 from DB', null);
  t.dom.window.close();
}

// referral link opens the registration page with ref param
const linkRes = await fetch(BASE + '/?ref=' + A.referral_code);
check(linkRes.status === 200 && (await linkRes.text()).includes("p.get('ref')"), 'S3 referral link opens registration page', linkRes.status);

// ===============================================================
// STEP 4: Register User B through A's referral link (real form)
// ===============================================================
const emailB = `finalb${ts}@test.local`;
const regB = await browserRegister({ email: emailB, password: passW, firstName: 'Final', lastName: 'Beta', phone: '9876500002', ref: A.referral_code });
check(!!regB.row, 'S4 register B persisted in DB', regB.status);
check(regB.join === A.referral_code, 'S4 join code prefilled from ?ref= link', regB.join);
const B = regB.row || {};
check(/^U\d{5}M$/.test(String(B.uid || '')), 'S4 B UID format U#####M', B.uid);
check(/^MU\d{5}[A-Z]$/.test(String(B.referral_code || '')), 'S4 B referral code format MU#####X', B.referral_code);
const bRef = String(B.referred_by_user_id || B.referred_by_uid || B.referred_by || B.referrer_uid || '');
// The existing registration page stores the referrer's auth UID or public UID;
// both resolve to user A through findUser (consistent identifiers, existing logic).
check(bRef === A.uid || bRef === A.auth_id, 'S4 B direct referrer resolves to A (public UID or auth UID)', { stored: bRef, Auid: A.uid, Aauth: A.auth_id });

const teamA1 = await j('GET', '/api/team/' + encodeURIComponent(A.uid), null, tokA);
check(teamA1.status === 200 && teamA1.d.directTotal === 1 && teamA1.d.indirectTotal === 0 && teamA1.d.teamTotal === 1, 'S4 A team: direct=1 indirect=0 total=1', teamA1.d);

// ===============================================================
// STEP 5: B buys ₹200 package through the Product page UI
// ===============================================================
const loginB = await j('POST', '/api/auth/login', { email: emailB, password: passW });
check(loginB.status === 200 && !!loginB.d.token, 'S5 B login works', loginB.d);
const tokB = loginB.d.token;
const userB = { uid: loginB.d.uid, authUid: loginB.d.authUid, email: emailB, name: loginB.d.name, phone: loginB.d.phone };

let payId = null; // the demo checkout generates PAYPAL_DEMO_<ts>; captured from the alert
let buyAlert = '';
{
  const p = await loadPage('Product.html', { token: tokB, user: userB, waitMs: 3000 });
  const w = p.window;
  const buyBtn = [...w.document.querySelectorAll('.btn-buy')].find(b => String(b.getAttribute('onclick') || '').includes('Basic Pack'));
  check(!!buyBtn, 'S5 Product page has the ₹200 package BUY button', null);
  // The demo checkout generates its own PAYPAL_DEMO_ transaction id; intercept by
  // clicking approve and observing the success alert.
  buyBtn.click();
  await waitMs(800);
  const approve = w.document.getElementById('paypalDemoApprove');
  check(!!approve, 'S5 PayPal demo checkout opened', null);
  if (approve) approve.click();
  for (let i = 0; i < 30; i++) {
    await waitMs(500);
    buyAlert = p.alerts.find(a => /Payment Successful/.test(a)) || '';
    if (buyAlert) break;
  }
  check(!!buyAlert, 'S5 Payment Successful alert after settlement', p.alerts.slice(0, 3));
  // Section 9 requirement: the user-facing success message must be simple and
  // must NOT expose commission / settlement / transaction internals.
  check(!/Referral commission|Transaction ID|settled by|commission|settlement/i.test(buyAlert), 'S5 alert exposes NO commission/settlement/transaction internals', buyAlert);
  // The transaction id is internal now — capture it from the database instead
  // of the user-facing alert.
  const payRow = await one('SELECT payment_id FROM payments WHERE uid=? ORDER BY id DESC LIMIT 1', [B.uid]);
  payId = payRow ? payRow.payment_id : null;
  check(!!payId, 'S5 transaction ID captured from DB payments row', payId);
  check((p.window.__MODULE_ERRORS__ || []).length === 0, 'S5 Product page: no module errors', p.window.__MODULE_ERRORS__);
  p.dom.window.close();
}

// ===============================================================
// STEP 6: Database verification of settlement
// ===============================================================
const bAfter = await one('SELECT * FROM users WHERE uid=?', [B.uid]);
check(Number(bAfter.totaldeposit) === 200, 'S6 B deposit persisted in DB = 200', bAfter.totaldeposit);
check(String(bAfter.activation_status).toLowerCase() === 'active', 'S6 B activation_status = active', bAfter.activation_status);
check(Number(bAfter.balance || 0) === 0, 'S6 buyer B did NOT receive their own commission', bAfter.balance);

const payRows = await all('SELECT * FROM payments WHERE payment_id=?', [payId]);
check(payRows.length === 1 && Number(payRows[0].deposit_value_inr) === 200 && String(payRows[0].status) === 'settled', 'S6 payments row exactly 1, deposit_value_inr=200, settled', payRows.map(r => ({ id: r.payment_id, dep: r.deposit_value_inr, st: r.status })));

const rcRows = await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [B.uid]);
check(rcRows.length === 1, 'S6 exactly one referral_commissions row', rcRows.length);
const rc = rcRows[0] || {};
check(rc.referrer_uid === A.uid, 'S6 commission went to A (correct direct referrer)', { referrer: rc.referrer_uid, A: A.uid });
check(Number(rc.commission) === 120 && Number(rc.commission_rate) === 0.6 && Number(rc.direct) === 1 && Number(rc.indirect) === 0, 'S6 commission = 120 @0.6 direct-only (existing business rule)', { c: rc.commission, r: rc.commission_rate, d: rc.direct, i: rc.indirect });
check(rc.buyer_uid === B.uid, 'S6 commission row buyer = B', rc.buyer_uid);

const ppRows = await all('SELECT * FROM processed_payments WHERE buyer_uid=?', [B.uid]);
check(ppRows.length === 1 && String(ppRows[0].status) === 'settled', 'S6 processed_payments exactly 1, settled', ppRows.length);
const csRows = await all('SELECT * FROM company_settlements WHERE buyer_uid=?', [B.uid]);
check(csRows.length === 1 && Number(csRows[0].deposit_value_inr) === 200, 'S6 company_settlements exactly 1, deposit 200', csRows.length);

const aAfter = await one('SELECT * FROM users WHERE uid=?', [A.uid]);
check(Number(aAfter.balance) === 120, 'S6 A total balance = 120', aAfter.balance);
check(Number(aAfter.total_earning) === 120, 'S6 A total earning = 120', aAfter.total_earning);
check(Number(aAfter.today_earning) === 120, 'S6 A today earning = 120', aAfter.today_earning);
check(Number(aAfter.monthly_earning) === 120, 'S6 A monthly earning = 120', aAfter.monthly_earning);
const todayKey = new Date().toISOString().slice(0, 10);
const monthKey = todayKey.slice(0, 7);
const dateKeyOf = v => { if (v instanceof Date) return v.toISOString().slice(0, 10); return String(v || '').slice(0, 10); };
check(dateKeyOf(aAfter.today_earning_date) === todayKey, 'S6 today earning date marker = today', aAfter.today_earning_date);
check(String(aAfter.monthly_earning_month).slice(0, 7) === monthKey, 'S6 monthly earning month marker = current month', aAfter.monthly_earning_month);

// ===============================================================
// STEP 7: Dashboards show fresh DB values immediately (browser)
// ===============================================================
{
  const h = await loadPage('Home.html', { token: tokB, user: userB, waitMs: 4500 });
  check(textOf(h.window, 'total-deposit') === '₹200.00', 'S7 B Dashboard Total Deposit = ₹200 immediately', textOf(h.window, 'total-deposit'));
  check((h.window.__MODULE_ERRORS__ || []).length === 0 && h.pageErrors.length === 0, 'S7 B Home page: no script errors', h.pageErrors.slice(0, 2));
  h.dom.window.close();
}
{
  const h = await loadPage('Home.html', { token: tokA, user: userA, waitMs: 4500 });
  check(textOf(h.window, 'total-balance') === '₹120.00', 'S7 A Dashboard Total Balance = ₹120', textOf(h.window, 'total-balance'));
  check(textOf(h.window, 'total-earning') === '₹120.00', 'S7 A Dashboard Total Earning = ₹120', textOf(h.window, 'total-earning'));
  check(textOf(h.window, 'today-earning') === '₹120.00', 'S7 A Dashboard Today Earning = ₹120', textOf(h.window, 'today-earning'));
  check(textOf(h.window, 'monthly-earning') === '₹120.00', 'S7 A Dashboard Monthly Earning = ₹120', textOf(h.window, 'monthly-earning'));
  h.dom.window.close();
}

// ===============================================================
// STEP 8: Duplicate settlement is idempotent
// ===============================================================
const dup = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: payId, transactionId: payId, paymentStatus: 'successful', currency: 'INR', packageAmount: 200, packageName: 'Basic Pack' }, uid: B.uid }, tokB);
check(dup.d && dup.d.data && dup.d.data.duplicate === true, 'S8 duplicate submission rejected as duplicate', dup.d);
const bDup = await one('SELECT * FROM users WHERE uid=?', [B.uid]);
const aDup = await one('SELECT * FROM users WHERE uid=?', [A.uid]);
check(Number(bDup.totaldeposit) === 200, 'S8 no duplicate deposit', bDup.totaldeposit);
check(Number(aDup.balance) === 120, 'S8 no double credit to referrer', aDup.balance);
check((await all('SELECT * FROM payments WHERE payment_id=?', [payId])).length === 1, 'S8 still exactly 1 payments row', null);
check((await all('SELECT * FROM processed_payments WHERE buyer_uid=?', [B.uid])).length === 1, 'S8 still exactly 1 processed_payments row', null);
check((await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [B.uid])).length === 1, 'S8 still exactly 1 commission row', null);
check((await all('SELECT * FROM company_settlements WHERE buyer_uid=?', [B.uid])).length === 1, 'S8 still exactly 1 company_settlements row', null);

// ===============================================================
// STEP 9: Team statistics updated in browser after purchase/activation
// ===============================================================
{
  const t = await loadPage('Team.html', { token: tokA, user: userA, waitMs: 4000 });
  check(textOf(t.window, 'directRef') === '1', 'S9 Team A Direct Referrals = 1', textOf(t.window, 'directRef'));
  check(textOf(t.window, 'totalTeam') === '1', 'S9 Team A Total Team Size = 1', textOf(t.window, 'totalTeam'));
  check(textOf(t.window, 'activeDirectRef') === '1', 'S9 Team A Active Direct = 1 after B activated', textOf(t.window, 'activeDirectRef'));
  check(textOf(t.window, 'indirectRef') === '0', 'S9 Team A Indirect Referrals = 0', textOf(t.window, 'indirectRef'));
  t.dom.window.close();
}

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
console.log('IDS ' + JSON.stringify({ A: A.uid, B: B.uid, codeA: A.referral_code, emailA, emailB, payId }));
process.exit(fail ? 1 : 0);
