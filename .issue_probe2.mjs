// Empirical baseline probe for Issues 1-4: API node reads + rendered DOM.
// Prints no credentials, tokens or passwords.
import { spawn } from 'child_process';

const CHROME = process.env.CHROME_BIN || '/tmp/chrome/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const PAGE = p => BASE + '/' + p; // express.static serves FRONTEND_DIR as web root
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fs = await import('fs');

// ---------- Phase 1: API ----------
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
async function apiLogin(email, password) {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  }).then(r => r.json()).catch(e => ({ error: String(e) }));
  return r;
}
const adminLogin = await apiLogin(creds.email, creds.password);
console.log('admin login ok =', !!adminLogin.token, '| uid =', adminLogin.uid || (adminLogin.user && adminLogin.user.uid) || '(none)');
const testLogin = await apiLogin('russiaofficial.in1@gmail.com', 'pass1234');
console.log('test-user login ok =', !!testLogin.token);

const sessions = [];
if (adminLogin.token) sessions.push({ label: 'admin', token: adminLogin.token, uid: 'UM0001' });
if (testLogin.token) sessions.push({ label: 'testuser', token: testLogin.token, uid: testLogin.uid });

for (const s of sessions) {
  const H = { Authorization: 'Bearer ' + s.token };
  const pay = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('payments'), { headers: H }).then(r => r.json());
  const wd = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('withdrawals'), { headers: H }).then(r => r.json());
  const payRows = pay && pay.value && typeof pay.value === 'object' ? Object.values(pay.value) : [];
  const wdRows = wd && wd.value && typeof wd.value === 'object' ? Object.values(wd.value) : [];
  console.log(`[${s.label}] payments rows = ${payRows.length} uids =`, payRows.map(r => r.uid), '| withdrawals rows =', wdRows.length);
  const ps = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('platformStats'), { headers: H }).then(r => r.json());
  const psu = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('platformStats/activeUsers'), { headers: H }).then(r => r.json());
  const pst = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('platformStats/totalWithdrawals'), { headers: H }).then(r => r.json());
  console.log(`[${s.label}] platformStats.activeUsers raw =`, JSON.stringify(psu.value), '| totalWithdrawals raw =', JSON.stringify(pst.value));
}

// ---------- Phase 2: browser ----------
const child = spawn(CHROME, [
  '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--disable-dev-shm-usage', '--no-zygote', '--disable-setuid-sandbox',
  '--remote-debugging-port=' + (9600 + Math.floor(Math.random() * 300)),
  '--user-data-dir=/tmp/chrome-prof-probe-' + Date.now(),
  '--window-size=1400,900', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });
const actualPort = Number((function () {
  const a = child.spawnargs || [];
  const x = a.find(s => String(s).startsWith('--remote-debugging-port='));
  return x ? String(x).split('=')[1] : '0';
})());

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + url);
}
const ver = await waitHttp(`http://127.0.0.1:${actualPort}/json/version`);
console.log('chrome ready:', ver.Browser || '');
const list = await (await fetch(`http://127.0.0.1:${actualPort}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new (globalThis.WebSocket)(list.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws timeout')), 10000); });
let seq = 0; const pending = new Map(); const events = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  else if (m.method) events.push(m);
};
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const pageErrors = [];
const origOnMessage = ws.onmessage;
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Runtime.exceptionThrown') pageErrors.push('EXC: ' + JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text).slice(0, 300));
  if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
    pageErrors.push('CON: ' + m.params.args.map(a => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ').slice(0, 300));
  }
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  else if (m.method) events.push(m);
};
const evaluate = async expression => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result ? r.result.value : undefined;
};
const goto = async url => {
  events.length = 0;
  await send('Page.enable');
  await send('Page.navigate', { url });
  for (let i = 0; i < 80; i++) { if (events.some(e => e.method === 'Page.loadEventFired')) break; await sleep(100); }
};
const session = sessions[0];

try {
  // Seed localStorage on the origin BEFORE page scripts run.
  await goto(BASE + '/');
  if (session) {
    await evaluate(`(function(){
      localStorage.setItem('earningpay_local_auth', ${JSON.stringify(JSON.stringify({ uid: session.uid, token: session.token, email: creds.email }))});
      localStorage.setItem('user_uid', ${JSON.stringify(session.uid)});
      localStorage.setItem('user_name', 'EarningPay Admin');
      return true;
    })()`);
  }

  // --- Home stats (Issue 1 & 4) ---
  await send('Runtime.enable');
  await goto(PAGE('Home.html'));
  await sleep(4500);
  console.log('HOME url/title =', await evaluate('JSON.stringify({href: location.href, title: document.title})'));
  console.log('page errors so far:', JSON.stringify(pageErrors.slice(0, 6)));
  const home = await evaluate(`(function(){
    const t = id => { const el = document.getElementById(id); return el ? el.innerText.trim() : '(missing)'; };
    return JSON.stringify({ activeUsers: t('platform-active-users'), totalWithdrawals: t('platform-total-withdrawals') });
  })()`);
  console.log('HOME rendered:', home);

  // --- Profile histories (Issue 2 & 3) ---
  pageErrors.length = 0;
  await goto(PAGE('Profile.html'));
  await sleep(5000);
  console.log('PROFILE url/title =', await evaluate('JSON.stringify({href: location.href, title: document.title})'));
  console.log('profile errors:', JSON.stringify(pageErrors.slice(0, 8)));
  const prof = await evaluate(`(function(){
    const g = id => { const el = document.getElementById(id); return el ? el.innerHTML.slice(0, 600) : '(missing)'; };
    const fb = window.__earningPayFirebase || null;
    return JSON.stringify({
      hasFirebase: !!fb,
      authUid: fb && fb.auth && fb.auth.currentUser ? fb.auth.currentUser.uid : null,
      storedUid: localStorage.getItem('user_uid'),
      pay: g('payHistoryList'),
      wd: g('withdrawHistoryList')
    });
  })()`);
  console.log('PROFILE rendered:', prof);

  // --- Open both modals like a user would (menu clicks) ---
  const modals = await evaluate(`(function(){
    function openModal(id){var el=document.getElementById(id); if(el) el.style.display='flex';}
    try { openModal('payHistoryModal'); openModal('withdrawHistoryModal'); } catch(e) {}
    const vis = id => { const el = document.getElementById(id); return el ? getComputedStyle(el).display : '(missing)'; };
    const t = id => { const el = document.getElementById(id); return el ? el.innerText.trim().slice(0,300) : '(missing)'; };
    return JSON.stringify({ payModal: vis('payHistoryModal'), wdModal: vis('withdrawHistoryModal'), payText: t('payHistoryList'), wdText: t('withdrawHistoryList') });
  })()`);
  console.log('MODALS:', modals);
} finally {
  try { ws.close(); } catch {}
  try { child.kill(); } catch {}
  process.exit(0);
}
