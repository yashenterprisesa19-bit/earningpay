// Repro: Withdrawal modal tab selection + submission in a real browser context (jsdom).
import { loadPage } from './.e2e_browser.mjs';

import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
const email = `wdrepro${ts}@test.local`;

function log(label, extra) {
  console.log('--- ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Withdraw Repro', phone: '9876500011' });
log('register', { status: reg.status, uid: reg.d.uid, token: !!reg.d.token });
const tok = reg.d.token;
const user = { uid: reg.d.uid, authUid: reg.d.authUid, email };

const p = await loadPage('Home.html', { token: tok, user, waitMs: 4000 });
const w = p.window;
const doc = w.document;
const disp = id => { const el = doc.getElementById(id); return el ? el.style.display : 'MISSING'; };

log('page loaded', {
  moduleErrors: (w.__MODULE_ERRORS__ || []).slice(0, 3),
  pageErrors: p.pageErrors.slice(0, 3),
  consoleErrors: p.consoleLogs.slice(0, 5)
});
log('handlers', {
  openWithdrawModal: typeof w.openWithdrawModal,
  switchTab: typeof w.switchTab,
  handleUpiWithdraw: typeof w.handleUpiWithdraw,
  handleBankWithdraw: typeof w.handleBankWithdraw,
  handleUsdtWithdraw: typeof w.handleUsdtWithdraw,
  windowFirebaseFunctionsInstance: typeof w.firebaseFunctionsInstance,
  hasOwnFFI: Object.prototype.hasOwnProperty.call(w, 'firebaseFunctionsInstance')
});

// Open the modal
try { w.openWithdrawModal(); } catch (e) { log('openWithdrawModal THREW', String(e && e.stack || e)); }
await waitMs(300);
log('after open', { modal: disp('withdrawModal'), upi: disp('upiForm'), bank: disp('bankForm'), usdt: disp('usdtForm'),
  popup: disp('taskStatusModal'), popupTitle: (doc.getElementById('statusPopupTitle') || {}).innerText });

// Click UPI tab
const click = id => { const b = doc.getElementById(id); try { b.click(); } catch (e) { log(id + ' click THREW', String(e && e.stack || e)); } };
click('btnUpiTab');
await waitMs(200);
log('after UPI click', { upi: disp('upiForm'), bank: disp('bankForm'), usdt: disp('usdtForm'),
  upiActive: doc.getElementById('btnUpiTab').classList.contains('active'),
  popup: disp('taskStatusModal'), popupTitle: (doc.getElementById('statusPopupTitle') || {}).innerText,
  popupMsg: (doc.getElementById('statusPopupMessage') || {}).innerText });

// Click Bank tab
click('btnBankTab');
await waitMs(200);
log('after Bank click', { upi: disp('upiForm'), bank: disp('bankForm'), usdt: disp('usdtForm'),
  bankActive: doc.getElementById('btnBankTab').classList.contains('active'),
  popup: disp('taskStatusModal'), popupTitle: (doc.getElementById('statusPopupTitle') || {}).innerText });

// Click USDT tab
click('btnUsdtTab');
await waitMs(200);
log('after USDT click', { upi: disp('upiForm'), bank: disp('bankForm'), usdt: disp('usdtForm'),
  usdtActive: doc.getElementById('btnUsdtTab').classList.contains('active') });

// Go back to UPI and submit it
click('btnUpiTab');
await waitMs(100);
doc.getElementById('upiId').value = 'repro@upi';
doc.getElementById('upiAmount').value = '1000';
try {
  doc.getElementById('upiForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
} catch (e) { log('submit THREW', String(e && e.stack || e)); }
await waitMs(2500);
log('after UPI submit', { popup: disp('taskStatusModal'),
  popupTitle: (doc.getElementById('statusPopupTitle') || {}).innerText,
  popupMsg: (doc.getElementById('statusPopupMessage') || {}).innerText,
  alerts: p.alerts.slice(-3) });
log('console tail', p.consoleLogs.slice(-6));
log('pageErrors tail', p.pageErrors.slice(-4));
p.dom.window.close();
