// ---------------------------------------------------------------------------
// Product.html checkout gate probe: payment-option awareness end to end.
// Verifies chooser / USDT manual modal / INR-unavailable / all-disabled paths
// against the isolated test server, then restores default option state.
// ---------------------------------------------------------------------------
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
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

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
const TOK = al.d.token;
check(!!TOK, 'admin panel-login', al.status);

// A real registered buyer (Product.html resolves the session via /api/auth/me).
const reg = await j('POST', '/api/auth/register', { email: `prodpay${ts}@test.local`, password: 'pass1234', name: 'ProdPay Probe', phone: `95${String(ts).slice(-8)}` });
const login = await j('POST', '/api/auth/login', { email: `prodpay${ts}@test.local`, password: 'pass1234' });
const BUYER_TOKEN = login.d.token;
check(!!BUYER_TOKEN, 'buyer registered + logged in', reg.status);

const openProduct = () => loadPage('Product.html', { token: BUYER_TOKEN, waitMs: 3000, onWindow: w => { w.EP_API_BASE = BASE; } });

// ---------- both options ON ----------
await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: true }, TOK);
await j('POST', '/api/admin/payment-options/update', { method: 'usdt_trc20', enabled: true, config: { usdtAddress: 'TProbeWallet123' } }, TOK);

let p = await openProduct();
let w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Product.html parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
check(typeof w.buyPackage === 'function', 'buyPackage exposed');

w.buyPackage('Starter Pack', 10, 'USDT');
await waitMs(1600);
// The chooser renders data-choice buttons (there never was a #chooseDemo id —
// this selector was stale and the probe had not been in the standard battery).
const chooserBtns = () => [...doc.querySelectorAll('button[data-choice]')].map(b => b.getAttribute('data-choice'));
check(chooserBtns().includes('demo') && chooserBtns().includes('usdt'),
  'both ON: method chooser appears for USDT package', chooserBtns());
const usdtBtn = doc.querySelector('button[data-choice="usdt"]');
if (usdtBtn) usdtBtn.click();
await waitMs(900);
check(!!doc.querySelector('#usdtManualTx'), 'USDT transfer modal opens from chooser');
check((doc.body.textContent || '').includes('TProbeWallet123'), 'wallet address shown in manual modal');
check((doc.body.textContent || '').includes('reviewed by an admin'), 'manual modal explains admin review');
if (doc.querySelector('#usdtManualCancel')) doc.querySelector('#usdtManualCancel').click();
await waitMs(300);
check(!doc.querySelector('#usdtManualTx'), 'manual modal closes via Cancel');

// ---------- demo OFF ----------
await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: false }, TOK);
p = await openProduct(); w = p.window; doc = w.document;
w.buyPackage('Starter Pack', 10, 'USDT');
await waitMs(1600);
check(!doc.querySelector('button[data-choice="demo"]') && !!doc.querySelector('#usdtManualTx'), 'demo OFF: USDT pkg goes straight to manual modal', { chooser: !!doc.querySelector('button[data-choice="demo"]'), manual: !!doc.querySelector('#usdtManualTx') });
if (doc.querySelector('#usdtManualCancel')) doc.querySelector('#usdtManualCancel').click();
await waitMs(300);
w.buyPackage('Starter', 100, 'INR');
await waitMs(1600);
check(p.alerts.some(a => /INR online checkout is currently unavailable/.test(a)), 'demo OFF: INR pkg directed to USDT/support', p.alerts.slice(-2));

// ---------- both OFF ----------
await j('POST', '/api/admin/payment-options/update', { method: 'usdt_trc20', enabled: false }, TOK);
p = await openProduct(); w = p.window;
p.alerts.length = 0;
w.buyPackage('Starter', 100, 'INR');
await waitMs(1600);
check(p.alerts.some(a => /Payments are temporarily unavailable/.test(a)), 'both OFF: payments unavailable notice', p.alerts.slice(-2));

// ---------- restore defaults for the other suites ----------
const restore = await j('POST', '/api/admin/payment-options/update', { method: 'demo_checkout', enabled: true }, TOK);
check(restore.status === 200 && restore.d.data.enabled === true, 'restored demo_checkout ON', restore.d.data);
await j('POST', '/api/admin/payment-options/update', { method: 'usdt_trc20', enabled: false }, TOK);
const g = await j('GET', '/api/payment-options');
const demoRow = (g.d.data || []).find(o => o.method === 'demo_checkout');
const usdtRow = (g.d.data || []).find(o => o.method === 'usdt_trc20');
check(demoRow && demoRow.enabled === true && usdtRow && usdtRow.enabled === false, 'final state: demo ON, USDT OFF (defaults)', g.d.data);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
