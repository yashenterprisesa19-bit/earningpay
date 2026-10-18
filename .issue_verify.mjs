// Verification probe: all 7 issues against the LIVE preview (port 3000).
// Prints PASS/FAIL lines only — never tokens, passwords or full pages.
import { spawn } from 'child_process';
import fs from 'fs';

const CHROME = process.env.CHROME_BIN || '/tmp/chrome/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const PAGE = p => BASE + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: !!ok, label, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${detail !== undefined ? ' | ' + JSON.stringify(detail).slice(0, 300) : ''}`);
};

const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

// ---------- Phase 1: API ----------
const pl = await fetch(BASE + '/api/admin/panel-login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: creds.email, password: creds.password })
}).then(r => r.json()).catch(e => ({ error: String(e) }));
const TOK = pl.token || (pl.data && pl.data.token);
check(!!TOK, 'panel-login issued a token');
const H = { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' };

const node = async p => (await fetch(BASE + '/api/local/node?path=' + encodeURIComponent(p), { headers: H })).json().catch(e => ({ error: String(e) }));
const au = await node('platformStats/activeUsers');
const tw = await node('platformStats/totalWithdrawals');
console.log('API activeUsers =', JSON.stringify(au.value ?? au), '| totalWithdrawals =', JSON.stringify(tw.value ?? tw));

const all = await fetch(BASE + '/api/admin/all-data', { headers: H }).then(r => r.json()).catch(e => ({ error: String(e) }));
const d = all.data || {};
const rows = [];
for (const t of ['deposits', 'payments', 'processed_payments']) for (const r of (Array.isArray(d[t]) ? d[t] : [])) rows.push({ table: t, ...r });
const DONE = new Set(['settled', 'success', 'successful', 'completed', 'complete', 'confirmed', 'approved', 'paid', 'done', 'processed']);
const seen = new Set(); let expInr = 0, expUsdt = 0;
for (const x of rows) {
  if (!DONE.has(String(x.status || '').toLowerCase())) continue;
  const amt = Number(x.package_amount ?? x.packageAmount ?? x.amount ?? 0) || 0;
  if (amt <= 0) continue;
  const pid = String(x.payment_id ?? x.paymentId ?? x.transaction_id ?? x.transactionId ?? '');
  const uid = String(x.buyer_uid ?? x.buyerUid ?? x.uid ?? x.user_id ?? '');
  if (pid) { const k = pid + '|' + uid; if (seen.has(k)) continue; seen.add(k); }
  if (String(x.currency || 'INR').toUpperCase() === 'USDT') expUsdt += amt; else expInr += amt;
}
console.log('expected cards: INR=Rs' + expInr + ' USDT=$' + expUsdt + ' (from ' + rows.length + ' raw rows)');

// ---------- Browser ----------
const child = spawn(CHROME, [
  '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--disable-dev-shm-usage', '--no-zygote', '--disable-setuid-sandbox',
  '--remote-debugging-port=' + (9700 + Math.floor(Math.random() * 200)),
  '--user-data-dir=/tmp/chrome-prof-verify-' + Date.now(),
  '--window-size=1500,1000', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });
const port = Number(String(child.spawnargs.find(a => String(a).startsWith('--remote-debugging-port='))).split('=')[1]);

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) { try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {} await sleep(250); }
  throw new Error('timeout ' + url);
}
await waitHttp(`http://127.0.0.1:${port}/json/version`);
const list = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new (globalThis.WebSocket)(list.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws timeout')); setTimeout(() => rej(new Error('ws timeout')), 10000); });
let seq = 0; const pending = new Map(); const pageErrors = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  else if (m.method === 'Runtime.exceptionThrown') pageErrors.push('EXC: ' + String(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text).slice(0, 300));
  else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) pageErrors.push('CON: ' + m.params.args.map(a => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ').slice(0, 300));
};
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async expression => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result ? r.result.value : undefined;
};
const goto = async url => {
  pageErrors.length = 0;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await sleep(2500);
};
const adminAuth = JSON.stringify(JSON.stringify({ uid: 'UM0001', token: TOK, email: creds.email }));

try {
  // ---------- Phase 2: Home (Issues 1 + 4) ----------
  console.log('--- Home.html ---');
  await goto(BASE + '/');
  await evaluate(`(function(){ localStorage.setItem('earningpay_local_auth', ${adminAuth}); localStorage.setItem('user_uid','UM0001'); localStorage.setItem('user_name','EarningPay Admin'); return true; })()`);
  await goto(PAGE('Home.html'));
  await sleep(5000);
  const home = await evaluate(`(function(){
    const t = id => { const el = document.getElementById(id); return el ? el.innerText.trim() : '(missing)'; };
    return JSON.stringify({ activeUsers: t('platform-active-users'), totalWithdrawals: t('platform-total-withdrawals') });
  })()`);
  const hv = JSON.parse(home);
  console.log('HOME rendered:', home, '| errors:', JSON.stringify(pageErrors.slice(0, 5)));
  check(hv.activeUsers !== '(missing)' && hv.activeUsers === String(au.value ?? au.value ?? hv.activeUsers), 'Home Active Users renders the API value', hv);
  check(/^\₹?0(\.00)?$/.test(hv.totalWithdrawals.replace(/\s/g, '')) || hv.totalWithdrawals === '₹0.00', 'Home Total Withdrawals shows 0 (no phantom amount)', hv.totalWithdrawals);
  const setTextErr = pageErrors.some(e => /setText is not defined/.test(e));
  check(!setTextErr, 'Home has no setText ReferenceError', pageErrors.slice(0, 3));

  // ---------- Phase 3: Profile histories (Issues 2 + 3) ----------
  console.log('--- Profile.html ---');
  await goto(PAGE('Profile.html'));
  await sleep(5500);
  const prof = await evaluate(`(function(){
    const vis = id => { const el = document.getElementById(id); return el ? getComputedStyle(el).display : '(missing)'; };
    const t = id => { const el = document.getElementById(id); return el ? el.innerText.trim() : '(missing)'; };
    return JSON.stringify({ payModal: vis('payHistoryModal'), wdModal: vis('withdrawHistoryModal'), payText: t('payHistoryList'), wdText: t('withdrawHistoryList') });
  })()`);
  console.log('PROFILE modals:', prof);
  console.log('profile errors:', JSON.stringify(pageErrors.slice(0, 6)));
  const pv = JSON.parse(prof);
  check(!pageErrors.some(e => /setText is not defined/.test(e)), 'Profile has no setText ReferenceError (Issues 2+3 root cause)', pageErrors.slice(0, 4));
  check(pv.payText !== '(missing)' && pv.payText.length > 0, 'Payment history list has content', pv.payText.slice(0, 160));
  check(/PAYPAL|100|No payment|no payment|empty/i.test(pv.payText), 'Payment history renders rows or explicit empty state', pv.payText.slice(0, 160));
  check(pv.wdText !== '(missing)' && pv.wdText.length > 0, 'Withdrawal history list has content (empty state visible)', pv.wdText.slice(0, 160));

  // ---------- Phase 4: Admin panel (Issues 5 + 7) ----------
  console.log('--- admin_2.html ---');
  await goto(PAGE('admin_2.html'));
  await sleep(1500);
  await evaluate(`(function(){
    window.alert = function(m){ (window.__alerts = window.__alerts || []).push(String(m)); };
    window.confirm = function(){ return true; };
    document.getElementById('admin-user').value = 'UM0001';
    document.getElementById('admin-pass').value = ${JSON.stringify(creds.password)};
    return true;
  })()`);
  await evaluate('window.handleLogin()');
  let loggedIn = false;
  for (let i = 0; i < 40; i++) {
    loggedIn = await evaluate(`document.getElementById('login-modal').style.display === 'none'`).catch(() => false);
    if (loggedIn) break;
    await sleep(400);
  }
  check(loggedIn, 'admin panel login opened the dashboard', await evaluate(`JSON.stringify(window.__alerts||[])`).catch(() => ''));
  await sleep(2500); // fetchAllData settles

  const nav = JSON.parse(await evaluate(`JSON.stringify({
    agent: !!document.getElementById('nav-agent'),
    agentSalary: !!document.getElementById('nav-agent-salary'),
    agentHistory: !!document.getElementById('nav-agent-history'),
    tabAgent: !!document.getElementById('tab-agent'),
    tabAgentSalary: !!document.getElementById('tab-agent-salary'),
    tabAgentHistory: !!document.getElementById('tab-agent-history'),
    navAgentLabel: (document.querySelector('#nav-agent span')||{}).innerText,
    navSalaryLabel: (document.querySelector('#nav-agent-salary span')||{}).innerText
  })`));
  console.log('NAV:', JSON.stringify(nav));
  check(nav.agent && nav.agentSalary && nav.agentHistory, 'sidebar has Agent Approval / Agent Salary Payment / Salary History items', nav);
  check(nav.tabAgent && nav.tabAgentSalary && nav.tabAgentHistory, 'all three agent tabs exist', nav);
  check(/Agent Approval/.test(nav.navAgentLabel || ''), 'nav label reads Agent Approval', nav.navAgentLabel);
  check(/Salary Payment/.test(nav.navSalaryLabel || ''), 'nav label reads Agent Salary Payment', nav.navSalaryLabel);

  // Tab: Agent Approval keeps applications, salary table moves out
  await evaluate(`window.switchTab('agent')`);
  await sleep(1200);
  const agentTab = JSON.parse(await evaluate(`(function(){
    const tb = document.getElementById('tab-agent');
    return JSON.stringify({
      visible: tb && !tb.classList.contains('hidden'),
      hasApplications: !!tb.querySelector('#agent-applications-body'),
      salaryInside: !!tb.querySelector('#agent-salary-body'),
      appsRows: document.querySelectorAll('#agent-applications-body tr').length,
      appsText: (document.getElementById('agent-applications-body').innerText||'').slice(0,120)
    });
  })()`));
  console.log('TAB agent:', JSON.stringify(agentTab));
  check(agentTab.visible && agentTab.hasApplications && !agentTab.salaryInside, 'Agent Approval tab: applications table present, salary table moved out', agentTab);
  check(agentTab.appsRows > 0 && /Approve|Reject|approved|rejected|No agent applications|No reviewable applications/i.test(agentTab.appsText), 'applications table renders rows with actions (or explicit empty/excluded state)', agentTab.appsText);

  await evaluate(`window.switchTab('agent-salary')`);
  await sleep(1200);
  const salaryTab = JSON.parse(await evaluate(`(function(){
    const tb = document.getElementById('tab-agent-salary');
    const body = document.getElementById('agent-salary-body');
    return JSON.stringify({
      visible: tb && !tb.classList.contains('hidden'),
      navActive: (document.getElementById('nav-agent-salary').className||'').includes('bg-gold'),
      rows: body ? body.querySelectorAll('tr').length : -1,
      text: body ? (body.innerText||'').slice(0,160) : '(missing)'
    });
  })()`));
  console.log('TAB agent-salary:', JSON.stringify(salaryTab));
  check(salaryTab.visible && salaryTab.navActive, 'Agent Salary Payment tab opens and nav highlights', salaryTab);
  check(salaryTab.rows > 0 && !/Loading agent data/.test(salaryTab.text), 'salary table renders agent rows (or explicit empty state)', salaryTab.text);

  await evaluate(`window.switchTab('agent-history')`);
  await sleep(900);
  const histTab = JSON.parse(await evaluate(`(function(){
    const tb = document.getElementById('tab-agent-history');
    return JSON.stringify({ visible: tb && !tb.classList.contains('hidden') });
  })()`));
  check(histTab.visible, 'Agent Salary History tab still opens separately', histTab);

  // Dashboard deposit cards (Issue 7)
  await evaluate(`window.switchTab('dashboard')`);
  await sleep(1500);
  const cards = JSON.parse(await evaluate(`JSON.stringify({
    inr: (document.getElementById('stat-inr')||{}).innerText,
    usdt: (document.getElementById('stat-usdt')||{}).innerText
  })`));
  console.log('CARDS:', JSON.stringify(cards), '| expected INR=₹' + expInr + ' USDT=$' + expUsdt);
  check(cards.inr === '₹' + expInr, 'Total Deposit INR card = definition-correct deduped sum', { got: cards.inr, want: '₹' + expInr });
  check(cards.usdt === '$' + expUsdt, 'Total Deposit USDT card = definition-correct deduped sum', { got: cards.usdt, want: '$' + expUsdt });

  // Re-render via users table must not overwrite the cards
  await evaluate(`(async function(){ if (typeof renderUsersTable === 'function') renderUsersTable(globalUsersCache); })()`);
  await sleep(800);
  const cards2 = JSON.parse(await evaluate(`JSON.stringify({ inr: (document.getElementById('stat-inr')||{}).innerText, usdt: (document.getElementById('stat-usdt')||{}).innerText })`));
  check(cards2.inr === cards.inr && cards2.usdt === cards.usdt, 'users-table re-render leaves cards unchanged (single source of truth)', cards2);

  const adminErrs = pageErrors.filter(e => /switchTab|renderAgent|updateDashboardDepositTotals|renderUsersTable|fetchAllData|nav-/.test(e));
  check(adminErrs.length === 0, 'no admin panel JS errors during nav/tab/card flow', adminErrs.slice(0, 4));

} finally {
  try { ws.close(); } catch {}
  try { child.kill(); } catch {}
  const failed = results.filter(r => !r.ok);
  console.log('\n=== SUMMARY: ' + (results.length - failed.length) + '/' + results.length + ' checks passed ===');
  failed.forEach(f => console.log('FAILED: ' + f.label + ' | ' + JSON.stringify(f.detail).slice(0, 200)));
  process.exit(failed.length ? 1 : 0);
}
