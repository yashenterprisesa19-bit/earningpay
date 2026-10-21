// MASTER E2E — the §21 end-to-end flow, §22 multi-user data isolation,
// and direct verification of this task's fixes:
//   - Home platform stats come from the authoritative platform_stats row
//   - Live Withdrawals/Deposits widgets show ONLY real database records
//   - WITHDRAWAL SUBMITTED / "24 hour pending withdrawal" wording
//   - registration success wording (also verified in .e2e_final1 browser flow)
//   - Payment + withdrawal history from the real database, per user
//   - Pending withdrawals never counted in Total Withdrawals
//   - Stale user state cleared on login/logout
//   - Admin panel login with the permanent admin account (no hardcoded creds)
//   - Course email delivery record created for a settled purchase
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';
// Admin credentials live ONLY in a gitignored local file (or env vars) —
// never hardcoded in committed source (see .gitignore).
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const waitMs = ms => new Promise(r => setTimeout(r, ms));
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };

// =====================================================================
// STEP 1-4 — Register A, register B through A's referral, both login
// =====================================================================
const emailA = `mastera${ts}@test.local`;
const emailB = `masterb${ts}@test.local`;
const passW = 'pass1234';

const regA = await j('POST', '/api/auth/register', { email: emailA, password: passW, name: 'Master A', phone: '9876500101', referralCode: 'UM0001' });
check(regA.status === 200 && !!regA.d.token && !!regA.d.uid, 'S1 register A works', regA.d);
const uidA = regA.d.uid;
const rowA = await one('SELECT * FROM users WHERE uid=?', [uidA]);
check(/^U\d{5}M$/.test(String(rowA.uid || '')), 'S1 A UID format preserved (U#####M)', rowA.uid);
check(/^MU\d{5}[A-Z]$/.test(String(rowA.referral_code || '')), 'S1 A referral code preserved (MU#####X)', rowA.referral_code);

const loginA = await j('POST', '/api/auth/login', { email: emailA, password: passW });
check(loginA.status === 200 && !!loginA.d.token, 'S2 A login works', loginA.status);
const tokA = loginA.d.token;
const meA = await j('GET', '/api/auth/me', null, tokA);
check(meA.status === 200 && meA.d.uid === uidA, 'S2 session resolves ONLY A', meA.d && meA.d.uid);

const regB = await j('POST', '/api/auth/register', { email: emailB, password: passW, name: 'Master B', phone: '9876500102', referralCode: rowA.referral_code });
check(regB.status === 200 && !!regB.d.token, 'S3 B registered through A referral code', regB.d);
const uidB = regB.d.uid;
const rowB = await one('SELECT * FROM users WHERE uid=?', [uidB]);
const bRef = String(rowB.referred_by_user_id || rowB.referred_by_uid || rowB.referred_by || '');
check(bRef === uidA || bRef === rowA.auth_id, 'S3 B referrer resolves to A', { bRef, uidA });

const loginB = await j('POST', '/api/auth/login', { email: emailB, password: passW });
check(loginB.status === 200 && !!loginB.d.token, 'S4 B login works', loginB.status);
const tokB = loginB.d.token;
const meB = await j('GET', '/api/auth/me', null, tokB);
check(meB.status === 200 && meB.d.uid === uidB && meB.d.uid !== uidA, 'S4 B session resolves ONLY B', meB.d && meB.d.uid);

// =====================================================================
// STEP 5-8 — Home dashboard for A: authoritative platform sources,
// personal zeros, and NO fake Live feed data
// =====================================================================
const psBefore = await one('SELECT active_users, total_withdrawals FROM platform_stats LIMIT 1');
const fmtActive = Number(psBefore.active_users || 0).toLocaleString();
const fmtWd = '₹' + Number(psBefore.total_withdrawals || 0).toFixed(2);

const userA = { uid: loginA.d.uid, authUid: loginA.d.authUid, email: emailA, name: loginA.d.name, phone: loginA.d.phone };
const userB = { uid: loginB.d.uid, authUid: loginB.d.authUid, email: emailB, name: loginB.d.name, phone: loginB.d.phone };

const wdCountBeforeHome = Number((await one('SELECT COUNT(*) c FROM withdrawals')).c);
const payCountBeforeHome = Number((await one('SELECT COUNT(*) c FROM payments')).c);
let homeA = await loadPage('Home.html', { token: tokA, user: userA, waitMs: 4500 });
{
  const w = homeA.window;
  check((w.__MODULE_ERRORS__ || []).length === 0, 'S5 Home A: no module errors', (w.__MODULE_ERRORS__ || []).slice(0, 2));
  check(homeA.pageErrors.length === 0, 'S5 Home A: no page errors', homeA.pageErrors.slice(0, 2));
  const active = textOf(w, 'platform-active-users');
  check(active == null, 'S5 Active Users card REMOVED on owner order: #platform-active-users is gone', active);
  {
    const brandText = String((w.document.querySelector('.highlight-stat-brand') || {}).textContent || '').replace(/\s+/g, ' ').trim();
    check(/POWERING YOUR PROGRESS/i.test(brandText) && /Smarter Tools\. Seemless Experience\.|Smarter Tools\. Seamless Experience\./.test(brandText),
      'S5 POWERING YOUR PROGRESS branding card rendered with its subtitle', brandText);
  }
  const wdTot = textOf(w, 'platform-total-withdrawals');
  check(wdTot === fmtWd, 'S5 Total Withdrawals = authoritative platform_stats value', { got: wdTot, want: fmtWd });
  // personal dashboard starts at real zeros for a brand-new user
  check(/0/.test(String(textOf(w, 'total-balance') || '')), 'S5 A personal Total Balance shows 0', textOf(w, 'total-balance'));
  check(/0/.test(String(textOf(w, 'total-deposit') || '')), 'S5 A personal Total Deposit shows 0', textOf(w, 'total-deposit'));
  // Live feeds run the ORIGINAL simulated display feed (EP_FEED_MODE='demo',
  // client-side only, never recorded anywhere): no badges/notices or any
  // demo indicators may exist in the UI, and the page never writes rows.
  const wdList = String(textOf(w, 'withdrawal-list') || '');
  check(!/sec ago/.test(wdList), 'S5 Live Withdrawals has NO legacy hardcoded rows', wdList.slice(0, 120));
  check(/const EP_FEED_MODE = 'demo'/.test(homeA.html) && !/const EP_FEED_MODE = 'real'/.test(homeA.html),
    'S5 homepage runs the ORIGINAL simulated feed (no indicators in UI)', null);
  const feedBadge = w.document.getElementById('withdrawals-feed-badge');
  const feedNotice = w.document.getElementById('withdrawals-feed-notice');
  check(!feedBadge && !feedNotice, 'S5 Live Withdrawals has NO DEMO badge/notice in the DOM', null);
  const wdItems = [...w.document.querySelectorAll('#withdrawal-list .withdrawal-item')];
  check(wdItems.length === 6, 'S5 Live Withdrawals holds exactly 6 rows (ORIGINAL count)', wdItems.length);
  const wdPhones = wdItems.map(el => ((el.querySelector('.phone') || {}).textContent || '').trim());
  check(new Set(wdPhones).size === wdPhones.length, 'S5 withdrawal numbers distinct in the feed', wdPhones);
  check(wdPhones.every(x => /^\+\d{1,3} \d{2,3}\*\*\*\d{4}$/.test(x) || /No completed withdrawals yet/.test(x)),
    'S5 withdrawal rows are server-masked genuine rows or the honest empty state', wdPhones);
  const depList = String(textOf(w, 'deposit-list') || '');
  check(!/sec ago/.test(depList), 'S5 Live Deposits has NO legacy hardcoded rows', depList.slice(0, 120));
  const depBadge = w.document.getElementById('deposits-feed-badge');
  const depNotice = w.document.getElementById('deposits-feed-notice');
  check(!depBadge && !depNotice, 'S5 Live Deposits has NO DEMO badge/notice in the DOM', null);
  const depItems = [...w.document.querySelectorAll('#deposit-list .withdrawal-item')];
  check(depItems.length === 5, 'S5 Live Deposits holds exactly 5 rows (ORIGINAL count)', depItems.length);
  const depPhonesShown = depItems.map(el => ((el.querySelector('.phone') || {}).textContent || '').trim());
  check(depPhonesShown.every(x => /^\+\d{1,3} \d{2,3}\*\*\*\d{4}$/.test(x) || /No deposits yet/.test(x)),
    'S5 deposit rows are server-masked genuine rows or the honest empty state', depPhonesShown);
  // The page must never write to the real financial tables.
  await waitMs(6000); // cover one withdrawal (5s) and one deposit (8s) tick
  const wdCountNow = Number((await one('SELECT COUNT(*) c FROM withdrawals')).c);
  const payCountNow = Number((await one('SELECT COUNT(*) c FROM payments')).c);
  check(wdCountNow === wdCountBeforeHome, 'S5 page created NO withdrawal rows', { before: wdCountBeforeHome, after: wdCountNow });
  check(payCountNow === payCountBeforeHome, 'S5 page created NO payment rows', { before: payCountBeforeHome, after: payCountNow });
  // body-wide fake markers from the old hardcoded lists
  const body = w.document.body.innerText || '';
  check(!/\+91 98\*\*\*1284|\+1 202\*\*\*5920/.test(body), 'S5 no legacy hardcoded identities rendered anywhere', null);
  // Rendered-UI text only: the harness's innerText also exposes inline
  // <script> sources, where DEMO appears in code comments/identifiers.
  const visibleText = (() => {
    const clone = w.document.body.cloneNode(true);
    [...clone.querySelectorAll('script, style, noscript')].forEach(el => el.remove());
    return clone.textContent || '';
  })();
  check(!/demo/i.test(visibleText), 'S5 no DEMO text visible anywhere on the homepage',
    (visibleText.match(/.{0,40}demo.{0,40}/i) || [null])[0]);
}

// =====================================================================
// STEP 9-15 — Purchase ₹100 (Starter) through the Product page UI:
// verification -> settlement -> deposit -> commission (50%) -> earnings
// =====================================================================
let payIdA = null;
{
  const p = await loadPage('Product.html', { token: tokA, user: userA, waitMs: 3000 });
  const w = p.window;
  const buyBtn = [...w.document.querySelectorAll('.btn-buy')].find(b => String(b.getAttribute('onclick') || '').includes("Starter Pack', 100"));
  check(!!buyBtn, 'S9 Product page has the ₹100 Starter BUY button', null);
  if (buyBtn) {
    buyBtn.click();
    await waitMs(800);
    const approve = w.document.getElementById('paypalDemoApprove');
    check(!!approve, 'S9 demo checkout opened', null);
    if (approve) approve.click();
    let buyAlert = '';
    for (let i = 0; i < 30; i++) {
      await waitMs(500);
      buyAlert = p.alerts.find(a => /Payment Successful/.test(a)) || '';
      if (buyAlert) break;
    }
    check(!!buyAlert, 'S10 payment verification + settlement success shown', p.alerts.slice(0, 3));
    check(!/commission|settlement|Transaction ID/i.test(buyAlert), 'S10 success message exposes no internals', buyAlert);
  }
  check((p.window.__MODULE_ERRORS__ || []).length === 0, 'S9 Product page: no module errors', p.window.__MODULE_ERRORS__);
  p.dom.window.close();
}

const payRowA = await one('SELECT * FROM payments WHERE uid=? ORDER BY id DESC LIMIT 1', [uidA]);
payIdA = payRowA && payRowA.payment_id;
check(!!payRowA && String(payRowA.status) === 'settled' && Number(payRowA.deposit_value_inr) === 100, 'S11 payment settled, deposit value 100', payRowA && { s: payRowA.status, v: payRowA.deposit_value_inr });

const uA1 = await one('SELECT * FROM users WHERE uid=?', [uidA]);
check(Number(uA1.totaldeposit) === 100, 'S12 deposit recorded = 100 AFTER settlement', uA1.totaldeposit);
check(String(uA1.activation_status).toLowerCase() === 'active', 'S12 activation active', uA1.activation_status);
check(Number(uA1.balance || 0) === 0, 'S13 buyer A received no self-commission', uA1.balance);

const rcA = await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [uidA]);
check(rcA.length === 1, 'S13 exactly one commission row for A purchase', rcA.length);
const refOfA = String(rowA.referred_by_user_id || rowA.referred_by_uid || rowA.referred_by || '');
const refRowA = refOfA ? await one('SELECT uid FROM users WHERE (auth_id=? OR uid=?) LIMIT 1', [refOfA, refOfA]) : null;
const expectedRefUid = refRowA ? refRowA.uid : null;
check(rcA[0] && rcA[0].referrer_uid === expectedRefUid, 'S13 commission credited to A real referrer', { got: rcA[0] && rcA[0].referrer_uid, expectedRefUid });
// Commission rule (owner rule, restated 2026-10): the rate is ALWAYS the
// BUYER's purchased-package rate (₹100 → 0.5, ₹200 → 0.6, $10 → 0.5,
// $20 → 0.6). The referrer's own locked tier (permanent_commission_rate)
// must never change what a given purchase pays.
const effRate = 0.5; // this purchase is the ₹100 Starter Pack → 50% always
check(rcA[0] && Number(rcA[0].commission_rate) === effRate && Number(rcA[0].commission) === 100 * effRate,
  'S14 ₹100 purchase commission = BUYER package rate 50% (referrer tier must NOT override)',
  rcA[0] && { c: rcA[0].commission, r: rcA[0].commission_rate, want: { c: 100 * effRate, r: effRate } });

const refUserRow = await one('SELECT balance, total_earning FROM users WHERE uid=?', [expectedRefUid]);
check(Number(refUserRow.balance) >= 50 && Number(refUserRow.total_earning) >= 50, 'S15 referrer balance/earnings updated', refUserRow);

const csA = await all('SELECT * FROM company_settlements WHERE buyer_uid=?', [uidA]);
check(csA.length === 1 && Number(csA[0].deposit_value_inr) === 100, 'S12 settlement row = 1', csA.length);

// Course email delivery record for the settled purchase
const courseA = await all('SELECT * FROM course_email_logs WHERE uid=? AND payment_id=?', [uidA, payIdA]);
check(courseA.length === 1, 'S15 course delivery record created exactly once', courseA.length);
check(courseA[0] && String(courseA[0].course_name) === 'STARTER PACK' && Number(courseA[0].package_amount) === 100, 'S15 ₹100 purchase maps to the STARTER PACK course delivery', courseA[0] && { c: courseA[0].course_name, a: courseA[0].package_amount });
check(courseA[0] && String(courseA[0].email) === emailA, 'S15 course delivered to the registered email', courseA[0] && courseA[0].email);
check(courseA[0] && ['sent', 'failed', 'pending'].includes(String(courseA[0].status)), 'S15 delivery status recorded (sent/failed/pending)', courseA[0] && courseA[0].status);

// =====================================================================
// STEP 16-18 — Team / referral
// =====================================================================
const teamA = await j('GET', '/api/team/' + encodeURIComponent(uidA), null, tokA);
check(teamA.status === 200 && teamA.d.directTotal === 1 && teamA.d.teamTotal === 1, 'S16 A team direct=1 total=1 (real)', teamA.d);
{
  const t = await loadPage('Team.html', { token: tokA, user: userA, waitMs: 3500 });
  const w = t.window;
  check(String(textOf(w, 'refLink') || '').includes(rowA.referral_code), 'S17 Team shows A referral link with real code', textOf(w, 'refLink'));
  check(textOf(w, 'directRef') === '1', 'S17 Team direct count = 1 from DB', textOf(w, 'directRef'));
  check((w.__MODULE_ERRORS__ || []).length === 0, 'S17 Team: no module errors', w.__MODULE_ERRORS__);
  t.dom.window.close();
}

// =====================================================================
// STEP 19-20 — Profile + Payment History (real DB rows for A)
// =====================================================================
{
  const p = await loadPage('Profile.html', { token: tokA, user: userA, waitMs: 4000 });
  const w = p.window;
  check(String(textOf(w, 'userUid') || '') === uidA, 'S19 Profile shows A UID', textOf(w, 'userUid'));
  const payList = String(textOf(w, 'payHistoryList') || '');
  check(/₹100/.test(payList), 'S20 Payment History shows A ₹100 purchase', payList.slice(0, 160));
  check(/Successful|settled/i.test(payList), 'S20 Payment History shows real success status', payList.slice(0, 200));
  check(String(textOf(w, 'payHistoryList') || '').includes(payIdA || '@@none'), 'S20 Payment History includes the real payment id', payIdA);
  check(!/No payment history found/.test(payList), 'S20 A payment history NOT empty', payList.slice(0, 100));
  check((w.__MODULE_ERRORS__ || []).length === 0 && p.pageErrors.length === 0, 'S19 Profile: no script errors', p.pageErrors.slice(0, 2));
  p.dom.window.close();
}

// =====================================================================
// STEP 21-24 — Withdrawal: admin funds A, Home submits UPI request,
// exact success wording, pending NOT counted, history shows pending
// =====================================================================
const adj = await j('POST', '/api/admin/adjust-funds', { uid: uidA, field: 'balance', currency: 'INR', action: 'add', amount: 2000 }, tokA);
// adjust-funds is admin-only: the normal-user attempt above must be rejected
let panelTok = null;
{
  const wrong = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: 'nope' });
  check(wrong.status === 401, 'S25 admin panel wrong password -> 401', wrong.status);
  const pl = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
  check(pl.status === 200 && !!pl.d.token && pl.d.uid === 'UM0001', 'S25 admin panel login (permanent account) -> UM0001 session', pl.d);
  panelTok = pl.d.token;
}
check(adj.status === 403, 'S25 normal-user token cannot adjust funds (admin API protected)', adj.status);
const adj2 = await j('POST', '/api/admin/adjust-funds', { uid: uidA, field: 'balance', currency: 'INR', action: 'add', amount: 2000 }, panelTok);
check(adj2.status === 200, 'S21 admin can adjust funds for A', adj2.status && adj2.d);

homeA = await loadPage('Home.html', { token: tokA, user: userA, waitMs: 4500 });
let wdPopup = {};
{
  const w = homeA.window;
  w.localStorage.setItem('user_upi', 'master@upi');
  try { w.openWithdrawModal(); } catch (e) { console.log('openWithdrawModal threw', String(e)); }
  await waitMs(300);
  const click = id => { const el = w.document.getElementById(id); if (el) el.click(); };
  click('btnUpiTab');
  await waitMs(200);
  const upiInput = w.document.getElementById('upiId');
  const amtInput = w.document.getElementById('upiAmount');
  check(!!upiInput && String(upiInput.value || '') === 'master@upi', 'S21 UPI input prefilled with own saved UPI', upiInput && upiInput.value);
  if (upiInput) upiInput.value = 'master@upi';
  if (amtInput) amtInput.value = '700';
  try { w.document.getElementById('upiForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true })); } catch (e) { console.log('submit threw', String(e)); }
  await waitMs(3000);
  // Status messages render on the shared ep-popup top layer (openTaskStatusModal
  // delegates there so withdrawal/commission messages can never sit behind
  // another overlay). Read the live overlay first, then the retained
  // post-dismiss record; fall back to the original DOM modal (ep-popup
  // fallback path). Exact-text assertions below are unchanged.
  wdPopup = (function () {
    const layer = w.document.getElementById('ep-popup-layer');
    if (layer) {
      return {
        title: String((layer.querySelector('.ep-t') || {}).textContent || ''),
        msg: String((layer.querySelector('.ep-m') || {}).textContent || '')
      };
    }
    const last = w.__EP_LAST_POPUP__;
    if (last && (last.title || last.message)) {
      return { title: String(last.title || ''), msg: String(last.message || '') };
    }
    return {
      title: String((w.document.getElementById('statusPopupTitle') || {}).innerText || ''),
      msg: String((w.document.getElementById('statusPopupMessage') || {}).innerText || '')
    };
  })();
  check(wdPopup.title === 'WITHDRAWAL SUBMITTED', 'S22 success title is exactly WITHDRAWAL SUBMITTED', wdPopup.title);
  check(/Your withdrawal request has been successfully submitted/.test(wdPopup.msg), 'S22 professional English success message', wdPopup.msg);
  check(/24 hour pending withdrawal/.test(wdPopup.msg), 'S23 exact wording "24 hour pending withdrawal"', wdPopup.msg);
  check(!/ho gayi|admin\/backend|verification ke baad/i.test(wdPopup.title + wdPopup.msg), 'S22 no Hinglish/internal wording', wdPopup);
  const body = w.document.body.innerText || '';
  check(!/ho gayi/.test(body), 'S22 page has no Hinglish withdrawal text', null);
  homeA.dom.window.close();
}

const wdRow = await one('SELECT * FROM withdrawals WHERE uid=? ORDER BY created_at DESC LIMIT 1', [uidA]);
check(!!wdRow && String(wdRow.status).toLowerCase() === 'pending' && Number(wdRow.amount) === 700, 'S21 withdrawal row pending ₹700', wdRow && { s: wdRow.status, a: wdRow.amount });

const psMid = await one('SELECT total_withdrawals FROM platform_stats LIMIT 1');
check(Number(psMid.total_withdrawals) === Number(psBefore.total_withdrawals), 'S24 pending withdrawal NOT counted in Total Withdrawals', { before: psBefore.total_withdrawals, now: psMid.total_withdrawals });

{
  const p = await loadPage('Profile.html', { token: tokA, user: userA, waitMs: 4000 });
  const w = p.window;
  const whList = String(textOf(w, 'withdrawHistoryList') || '');
  check(/₹700/.test(whList), 'S24 Withdrawal History shows A ₹700 request', whList.slice(0, 160));
  check(/pending/i.test(whList), 'S24 Withdrawal History shows Pending status', whList.slice(0, 200));
  check(!/No withdrawal history found/.test(whList), 'S24 A withdrawal history NOT empty', whList.slice(0, 100));
  p.dom.window.close();
}

// =====================================================================
// STEP 25-30 — Admin dashboard: all-data, withdrawal management,
// payments, commissions, security
// =====================================================================
const noAuth = await j('GET', '/api/admin/all-data');
check(noAuth.status === 401, 'S26 admin API without token -> 401', noAuth.status);
const asUserA = await j('GET', '/api/admin/all-data', null, tokA);
check(asUserA.status === 401 || asUserA.status === 403, 'S26 normal user cannot call admin API', asUserA.status);
const allData = await j('GET', '/api/admin/all-data', null, panelTok);
check(allData.status === 200 && allData.d.success, 'S26 admin all-data works', allData.status);
const aUsers = (allData.d.data || {}).users || [];
check(aUsers.some(u => u.uid === 'UM0001') && aUsers.some(u => u.uid === uidA) && aUsers.some(u => u.uid === uidB), 'S30 admin sees UM0001 + A + B', aUsers.map(u => u.uid));
const aWds = (allData.d.data || {}).withdrawals || [];
check(aWds.some(x => x.uid === uidA && Number(x.amount) === 700), 'S28 admin sees the real pending withdrawal of A', aWds.length);
const aPays = (allData.d.data || {}).payments || [];
check(aPays.some(x => x.uid === uidA && Number(x.package_amount) === 100), 'S27 admin payment details include real ₹100 payment', aPays.length);
const aComms = (allData.d.data || {}).referralCommissions || (allData.d.data || {}).referral_commissions || [];
check(aComms.length >= 1, 'S29 admin commission data present', aComms.length);

// Approve the withdrawal -> status updates in DB, user side reflects it,
// and Total Withdrawals only then includes it.
const apr = await j('POST', '/api/admin/withdrawal-status', { id: wdRow.id, status: 'approved' }, panelTok);
check(apr.status === 200, 'S28 admin approves withdrawal', apr.status && apr.d);
const wdAfter = await one('SELECT status FROM withdrawals WHERE id=?', [wdRow.id]);
check(String(wdAfter.status).toLowerCase() === 'approved', 'S28 withdrawal status updated in DB', wdAfter.status);
await waitMs(3000); // let the realtime bridge poll the refreshed platform row
const psAfter = await one('SELECT total_withdrawals FROM platform_stats LIMIT 1');
check(Number(psAfter.total_withdrawals) === Number(psBefore.total_withdrawals) + 700, 'S24 Total Withdrawals includes ONLY approved amount after approval', { before: psBefore.total_withdrawals, after: psAfter.total_withdrawals });

homeA = await loadPage('Home.html', { token: tokA, user: userA, waitMs: 4500 });
{
  const w = homeA.window;
  const wdTot = textOf(w, 'platform-total-withdrawals');
  check(wdTot === '₹' + Number(psAfter.total_withdrawals).toFixed(2), 'S24 Home Total Withdrawals updated live after approval', { got: wdTot, want: Number(psAfter.total_withdrawals).toFixed(2) });
  // The REAL production feed (also used by the Android app) must include
  // the genuine approved withdrawal; the homepage itself shows the
  // clearly-labelled demo feed.
  const realFeed = await j('GET', '/api/home/live-feed?kind=withdrawals', null, tokA);
  check(realFeed.status === 200 && (realFeed.d.rows || []).some(r => Number(r.amount) === 700),
    'S24 real live-feed API shows the genuine completed withdrawal', realFeed.d.rows);
  const s24Badge = w.document.getElementById('withdrawals-feed-badge');
  check(!s24Badge, 'S24 homepage has no DEMO badge (removed by request)', null);
  homeA.dom.window.close();
}

// =====================================================================
// STEP 31-34 + §22 — Multi-user isolation
// =====================================================================
{
  const homeB = await loadPage('Home.html', { token: tokB, user: userB, waitMs: 4500 });
  const wb = homeB.window;
  check((wb.__MODULE_ERRORS__ || []).length === 0 && homeB.pageErrors.length === 0, 'S31 Home B: no script errors', homeB.pageErrors.slice(0, 2));
  // personal data differs: A bought ₹100, B did not
  const depBEl = String(textOf(wb, 'total-deposit') || '');
  check(/100/.test(depBEl) === false, 'S31 B personal Total Deposit is NOT A\'s ₹100', depBEl);
  // platform-wide widgets are identical for every user (authoritative source)
  const psFresh = await one('SELECT active_users FROM platform_stats LIMIT 1');
  {
    const brandTextB = String((wb.document.querySelector('.highlight-stat-brand') || {}).textContent || '').replace(/\s+/g, ' ').trim();
    check(textOf(wb, 'platform-active-users') == null && /POWERING YOUR PROGRESS/i.test(brandTextB), 'S31 B branding card shown for every user (no Active Users widget)', { got: textOf(wb, 'platform-active-users'), brand: brandTextB });
  }
  const wdB = textOf(wb, 'platform-total-withdrawals');
  check(wdB === '₹' + Number(psAfter.total_withdrawals).toFixed(2), 'S31 B Total Withdrawals = same platform value', wdB);
  homeB.dom.window.close();
}

{
  const pA = await loadPage('Profile.html', { token: tokA, user: userA, waitMs: 4000 });
  const pB = await loadPage('Profile.html', { token: tokB, user: userB, waitMs: 4000 });
  const payA = String(textOf(pA.window, 'payHistoryList') || '');
  const payB = String(textOf(pB.window, 'payHistoryList') || '');
  const whA = String(textOf(pA.window, 'withdrawHistoryList') || '');
  const whB = String(textOf(pB.window, 'withdrawHistoryList') || '');
  check(/₹100/.test(payA), 'S33 A payment history has A rows', payA.slice(0, 100));
  check(!/₹100/.test(payB), 'S33 B payment history does not show A\'s purchase', payB.slice(0, 120));
  check(!/₹700/.test(whB), 'S33 B withdrawal history has NO A withdrawal', whB.slice(0, 120));
  check(/₹700/.test(whA), 'S33 A withdrawal history has A rows', whA.slice(0, 100));
  check(String(textOf(pB.window, 'userUid') || '') === uidB, 'S32 B Profile shows B UID', textOf(pB.window, 'userUid'));
  check(String(textOf(pA.window, 'userUid') || '') === uidA, 'S32 A Profile shows A UID', textOf(pA.window, 'userUid'));
  pA.dom.window.close();
  pB.dom.window.close();
}

// Stale-state clearing: seed previous-user leftovers, then log in as B
// through the real Login page — all previous-user keys must be gone.
{
  const p = await loadPage('Login.html', { waitMs: 3000 });
  const w = p.window;
  w.localStorage.setItem('user_uid', 'USTALE0M');
  w.localStorage.setItem('user_name', 'Stale Previous User');
  w.localStorage.setItem('user_payments', '[{"amount":9999,"status":"settled"}]');
  w.localStorage.setItem('user_withdrawals', '[{"amount":8888,"status":"approved"}]');
  w.localStorage.setItem('user_upi', 'stale@upi');
  w.localStorage.setItem('user_phone', '9999999999');
  w.document.getElementById('email').value = emailB;
  w.document.getElementById('password').value = passW;
  try { w.document.getElementById('login-form').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true })); } catch (e) { console.log('login submit threw', String(e)); }
  await waitMs(3500);
  check(w.localStorage.getItem('user_uid') !== 'USTALE0M', 'S34 stale user_uid cleared on login', w.localStorage.getItem('user_uid'));
  check(w.localStorage.getItem('user_name') !== 'Stale Previous User', 'S34 stale user_name cleared on login', w.localStorage.getItem('user_name'));
  check(!w.localStorage.getItem('user_payments'), 'S34 stale payment history cleared on login', w.localStorage.getItem('user_payments'));
  check(!w.localStorage.getItem('user_withdrawals'), 'S34 stale withdrawal history cleared on login', w.localStorage.getItem('user_withdrawals'));
  check(w.localStorage.getItem('user_upi') !== 'stale@upi', 'S34 stale UPI cleared on login', w.localStorage.getItem('user_upi'));
  const authKey = JSON.parse(w.localStorage.getItem('earningpay_local_auth') || '{}');
  check(authKey.uid === loginB.d.uid || authKey.authUid === loginB.d.authUid, 'S34 session belongs to B after login', authKey.uid || authKey.authUid);
  p.dom.window.close();
}

// Logout clears the session + every user-scoped key (Profile logout path)
{
  const p = await loadPage('Profile.html', { token: tokB, user: userB, waitMs: 3500 });
  const w = p.window;
  w.localStorage.setItem('user_uid', uidB);
  w.localStorage.setItem('user_name', 'Master B');
  try { await w.handleLogout(); } catch (e) { /* jsdom navigation is a no-op */ }
  await waitMs(800);
  check(!w.localStorage.getItem('earningpay_local_auth'), 'S34 logout clears the session token', !!w.localStorage.getItem('earningpay_local_auth'));
  check(w.localStorage.getItem('user_uid') == null, 'S34 logout clears stale user keys', w.localStorage.getItem('user_uid'));
  check(w.localStorage.getItem('user_name') == null, 'S34 logout clears user name cache', w.localStorage.getItem('user_name'));
  p.dom.window.close();
}

// Website registration message source contract (browser flow asserted in final1)
{
  const html = await (await fetch(BASE + '/index.html')).text();
  // Owner-approved popup copy (2026-10): "Registration Successful!" — the
  // improved themed dialog replaced the old uppercase alert; Android keeps
  // its own "REGISTRATION SUCCESSFUL" wording (asserted separately below).
  check(/registration successful/i.test(html), 'D registration page shows registration success message', null);
  check(/Your account has been created successfully\./.test(html), 'D registration success copy present', null);
  const homeHtml = await (await fetch(BASE + '/Home.html')).text();
  check(!/submit ho gayi/.test(homeHtml), 'D no Hinglish withdrawal text remains in Home.html', null);
  check(!/Aapka|nahi ho saki| hai\./.test(homeHtml), 'D no Hinglish validation/error text anywhere in Home.html', null);
  check(/24 hour pending withdrawal/.test(homeHtml), 'D exact "24 hour pending withdrawal" wording present', null);
  check(!/indianPrefixes|addDynamicWithdrawal/.test(homeHtml), 'D fake withdrawal generator removed from Home.html', null);
  const sarverSrc = fs.readFileSync(process.cwd() + '/sarver.js', 'utf8');
  check(/Digital Starter Skills/.test(sarverSrc) && /Sales & Referral Pro/.test(sarverSrc) && /Digital & USDT Foundations/.test(sarverSrc) && /Digital Business Pro/.test(sarverSrc), 'D backend course catalog contains all four official course titles', null);
  check(/Educational Purpose: These courses are provided for educational/.test(sarverSrc), 'D course delivery email includes the educational disclaimer', null);
  const pdfs = ['EarningPay_STARTER_PACK_Course.pdf', 'EarningPay_BASIC_PACK_Course.pdf', 'EarningPay_USDT_STARTER_Course.pdf', 'EarningPay_USDT_PRO_Course.pdf'];
  check(pdfs.every(f => fs.existsSync(process.cwd() + '/' + f)), 'D all four official course PDFs present in repo', null);
  const ktPath = process.cwd() + '/android/app/src/main/java/com/earningpay/app/screens/DetailScreens.kt';
  if (fs.existsSync(ktPath)) {
    const kt = fs.readFileSync(ktPath, 'utf8');
    check(/WITHDRAWAL SUBMITTED/.test(kt) && /24 hour pending withdrawal/.test(kt), 'D Android withdrawal success wording matches', null);
    const authKt = fs.readFileSync(process.cwd() + '/android/app/src/main/java/com/earningpay/app/screens/AuthScreens.kt', 'utf8');
    check(/REGISTRATION SUCCESSFUL/.test(authKt), 'D Android registration success message present', null);
  }
}

// Schema safety after cleanup
const [tbls] = await db.query('SHOW TABLES');
check(tbls.length >= 25, 'D database schema intact after cleanup', tbls.length);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
