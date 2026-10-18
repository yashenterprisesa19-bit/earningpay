// Heartbeat + CPU-profile probe: find what blocks the event loop after login.
process.on('SIGTERM', () => process.exit(9));
process.on('SIGINT', () => process.exit(9));
import inspector from 'inspector';
try { inspector.open(9231, '127.0.0.1', false); console.log('INSPECTOR', inspector.url()); } catch (e) { console.log('inspector open failed', e.message); }
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import fs from 'fs';

let phase = 'start';
const hb = setInterval(() => console.log('HBTICK', phase), 1500);
const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const waitMs = ms => new Promise(r => setTimeout(r, ms));

phase = 'loadPage';
const p = await loadPage('admin_2.html', { waitMs: 4000 });
console.log('page loaded; errors=', (p.pageErrors || []).length);
const w = p.window, doc = w.document;
phase = 'login';
doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
await w.handleLogin();
console.log('handleLogin done');
phase = 'post-login-wait';
await waitMs(5000);
console.log('post-login wait done');
phase = 'switchTab';
try { w.switchTab('users'); } catch (e) { console.log('switchTab threw', e && e.message); }
console.log('switchTab returned');
phase = 'payments-tab';
try { w.switchTab('payments'); } catch (e) { console.log('switchTab(payments) threw', e && e.message); }
await waitMs(800);
const optHtml = (doc.getElementById('payment-options-list') || {}).innerHTML || '';
console.log('payment option cards:', (optHtml.match(/glass-card/g) || []).length, '| has demo card:', /Online Checkout/.test(optHtml), '| has USDT card:', /USDT Transfer/.test(optHtml), '| address input:', !!doc.getElementById('payopt-usdt_trc20-address'));
const reqRows = doc.querySelectorAll('#deposit-requests-table-body tr').length;
console.log('deposit request rows:', reqRows);
const optPanelVisible = !(doc.getElementById('tab-payments') || {}).classList?.contains?.('hidden');
console.log('tab-payments visible:', optPanelVisible);
phase = 'after';
await waitMs(1000);
console.log('rows:', doc.querySelectorAll('#users-table-body tr').length);
clearInterval(hb);
process.exit(0);
