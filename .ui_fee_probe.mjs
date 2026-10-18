// Final UI wiring check: (1) Payments tab Save button for the withdrawal-fee
// card actually persists percent via the real admin endpoint; (2) the
// withdrawal details modal renders fee/net for a row that has a fee.
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
const TOK = al.d.token;

const p = await loadPage('admin_2.html', { waitMs: 4000 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin_2.html parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(3500);
check(!!w.localStorage.getItem('earningpay_admin_token'), 'UI login stored token');
try { w.switchTab('payments'); } catch (e) { console.log('switchTab threw', e.message); }
await waitMs(500);

// (1) Fee card Save — set 7% and persist through the real endpoint.
const pctEl = doc.getElementById('payopt-withdrawal_fee-percent');
check(!!pctEl, 'fee percent input rendered on Payments tab', !!pctEl);
pctEl.value = '7';
try { await w.savePaymentOption('withdrawal_fee'); } catch (e) { console.log('savePaymentOption threw', e.message); }
await waitMs(2500);
check(p.alerts.some(a => /Payment option saved/.test(a)), 'save confirmed via UI alert', p.alerts.slice(-1));
let g = await j('GET', '/api/payment-options');
const feeRow = (g.d.data || []).find(o => o && o.method === 'withdrawal_fee');
check(!!feeRow && Number(feeRow.config.percent) === 7, 'server persisted 7% from the UI Save button', feeRow);
// Re-rendered card reflects the saved value:
const pctEl2 = doc.getElementById('payopt-withdrawal_fee-percent');
check(!!pctEl2 && Number(pctEl2.value) === 7, 're-rendered card shows saved 7%', pctEl2 && pctEl2.value);

// (2) Withdrawal details modal shows fee/net for a fee-bearing row.
const feeWd = (await db.query('SELECT * FROM withdrawals WHERE fee_amount > 0 ORDER BY id DESC LIMIT 1'))[0][0];
check(!!feeWd, 'a withdrawal row with fee>0 exists in test DB', feeWd && { fee: feeWd.fee_amount });
if (feeWd) {
  try { w.viewWithdrawalDetails({ ...feeWd }); } catch (e) { console.log('viewWithdrawalDetails threw', e.message); }
  await waitMs(400);
  const html = (doc.getElementById('withdrawal-details-content') || {}).innerHTML || '';
  check(/Withdrawal Fee/.test(html) && /Admin pays/.test(html), 'details modal renders fee + admin-pays net', html.slice(0, 200));
  const modalOpen = !doc.getElementById('withdrawal-modal').classList.contains('hidden');
  check(modalOpen, 'withdrawal modal opens');
}

// Restore defaults (fee OFF, 0%) for other suites.
await j('POST', '/api/admin/payment-options/update', { method: 'withdrawal_fee', enabled: false, config: { percent: 0 } }, TOK);
g = await j('GET', '/api/payment-options');
const feeFinal = (g.d.data || []).find(o => o && o.method === 'withdrawal_fee');
check(!!feeFinal && feeFinal.enabled === false && Number(feeFinal.config.percent) === 0, 'fee restored to default OFF (0%)', feeFinal);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
