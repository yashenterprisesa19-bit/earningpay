// Real-browser E2E driver: launches chrome-headless-shell, drives the live
// preview over CDP and asserts actual rendered UI behaviour (no jsdom).
// Run: node .browser_e2e.mjs [suite]
import { spawn } from 'child_process';

const CHROME = process.env.CHROME_BIN || '/tmp/chrome/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const PORT = 9400 + Math.floor(Math.random() * 400);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (d !== undefined ? '  -> ' + JSON.stringify(d) : '')); } };

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + url);
}

async function main() {
  const watchdog = setTimeout(() => { console.error('WATCHDOG TIMEOUT'); process.exit(3); }, 150000);
  console.log('stage: spawn chrome');
  const child = spawn(CHROME, [
    '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--disable-dev-shm-usage', '--no-zygote', '--disable-setuid-sandbox',
    '--enable-logging=stderr', '--v=0',
    '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/chrome-prof-' + Date.now(),
    '--window-size=1400,900', 'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeErr = '';
  child.stderr.on('data', d => { const s = String(d); if (/crash|FATAL|ERROR:/.test(s)) console.log('chrome: ' + s.trim().slice(0, 300)); });

  console.log('stage: wait http');
  const ver = await waitHttp(`http://127.0.0.1:${PORT}/json/version`);
  console.log('stage: chrome ready', ver.Browser || '');
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  console.log('stage: ws connect');
  const ws = new WebSocket(list.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(() => rej(new Error('ws open timeout')), 10000); });
  console.log('stage: ws open');

  let seq = 0;
  const pending = new Map();
  const events = [];
  let msgCount = 0;
  ws.onmessage = ev => {
    if (msgCount < 12) console.log('ws msg[' + msgCount + ']: ' + String(ev.data).slice(0, 160));
    msgCount++;
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
    else if (m.method) {
      events.push(m);
      if (m.method === 'Inspector.targetCrashed') {
        console.log('!! RENDERER CRASHED');
        for (const [, p] of pending) p.rej(new Error('renderer crashed'));
        pending.clear();
      }
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    if (msgCount < 12) console.log('evaluate: ' + String(expression).slice(0, 100));
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result ? r.result.value : undefined;
  };
  const goto = async (url) => {
    events.length = 0;
    await send('Page.enable');
    await send('Page.navigate', { url });
    for (let i = 0; i < 80; i++) {
      if (events.some(e => e.method === 'Page.loadEventFired')) break;
      await sleep(100);
    }
    if (events.some(e => e.method === 'Inspector.targetCrashed')) throw new Error('renderer crashed loading ' + url);
  };

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    const smoke = await evaluate('1+1');
    console.log('stage: smoke evaluate =', smoke);
    const suite = process.argv[2] || 'phone';

    if (suite === 'phone') {
      console.log('stage: navigate index.html');
      await goto(BASE + '/index.html');
      console.log('stage: loaded');
      await sleep(4000); // CDN ES modules (libphonenumber) must finish loading
      const setup = await evaluate(`(function(){
        window.__alerts = []; window.alert = function(m){ window.__alerts.push(String(m)); };
        const p = document.getElementById('phoneNumberInput');
        return JSON.stringify({ ph: p.placeholder, min: p.minLength, max: p.maxLength, title: p.title,
          dd: (document.getElementById('dropdownSelected')||{}).textContent,
          errs: (window.__MODULE_ERRORS__||[]).length });
      })()`);
      const s0 = JSON.parse(setup);
      console.log('INITIAL ' + JSON.stringify(s0));
      check(s0.ph === 'Enter 10 digit mobile number' && s0.min === 10 && s0.max === 10, 'India default shows 10-digit rule', s0);

      const pick = async (country) => {
        await evaluate(`(function(){
          const dd = document.getElementById('dropdownSelected'); dd.click();
          const s = document.getElementById('dropdownSearchInput');
          s.value = ${JSON.stringify(country)};
          s.dispatchEvent(new Event('input', {bubbles:true}));
          const opts = Array.from(document.getElementById('dropdownOptionsList').children);
          const target = opts[0]; if (target) target.click();
        })()`);
        await sleep(300);
        return JSON.parse(await evaluate(`(function(){
          const p = document.getElementById('phoneNumberInput');
          return JSON.stringify({ ph: p.placeholder, min: p.minLength, max: p.maxLength, title: p.title,
            code: document.getElementById('countryCodeSelect').value,
            dd: document.getElementById('dropdownSelected').textContent.trim() });
        })()`));
      };

      const submitPhone = async (digits) => {
        await evaluate(`(function(){
          const p = document.getElementById('phoneNumberInput');
          p.value = ${JSON.stringify(digits)};
          p.dispatchEvent(new Event('input', {bubbles:true}));
          document.getElementById('firstName').value = 'Test';
          document.getElementById('lastName').value = 'User';
          window.__alerts = [];
          document.getElementById('registerForm').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}));
        })()`);
        await sleep(400);
        return await evaluate('window.__alerts.slice()');
      };

      const cases = [
        ['bhutan', '+975', 8, 'Enter 8 digit mobile number'],
        ['nepal', '+977', 10, 'Enter 10 digit mobile number'],
        ['emirates', '+971', 9, 'Enter 9 digit mobile number'],
        ['malaysia', '+60', null, null],
        ['thailand', '+66', 9, 'Enter 9 digit mobile number'],
        ['india', '+91', 10, 'Enter 10 digit mobile number'],
        ['united states', '+1', 10, 'Enter 10 digit mobile number'],
        ['united kingdom', '+44', 10, 'Enter 10 digit mobile number'],
        ['japan', '+81', 10, 'Enter 10 digit mobile number']
      ];
      for (const [name, code, len, label] of cases) {
        const r = await pick(name);
        console.log('SELECT ' + name + ' -> ' + JSON.stringify(r));
        check(r.code === code, name + ' dial code switches to ' + code, r);
        if (r.code === '+975') {
          check(r.ph === label && r.min === 8 && r.max === 8, 'Bhutan placeholder/minLength/maxLength = 8 digits', r);
          const a7 = await submitPhone('1712345');
          check(a7.some(a => /exactly 8 digits/.test(a)), 'Bhutan 7-digit rejected with exact-8 alert', a7);
          const a8 = await submitPhone('17123456');
          check(!a8.some(a => /exactly 8 digits|digits only|correct number/.test(a)), 'Bhutan 8-digit accepted past phone gates', a8);
        } else if (len) {
          check(r.ph === label, name + ' placeholder = ' + label, r);
          check(r.min === len && r.max === len, name + ' minLength/maxLength = ' + len, r);
        } else {
          check(r.min === 9 && r.max === 10, name + ' keeps variable lengths 9-10', r);
        }
        if (name !== 'india') {
          const back = await evaluate(`document.getElementById('countryCodeSelect').value`);
        }
      }
      // No stale India rule after switching back and forth
      const bh = await pick('bhutan');
      check(bh.ph === 'Enter 8 digit mobile number' && bh.code === '+975', 'No stale 10-digit rule after country switching', bh);
      const errs = JSON.parse(await evaluate('JSON.stringify(window.__MODULE_ERRORS__||[])'));
      check(errs.length === 0, 'no module script errors in real browser', errs);
    }

    if (suite === 'pages') {
      // Establish a real session the way the app does: register through the
      // API, then seed the same localStorage key the pages read before each
      // navigation (Profile requires sign-in and redirects without it).
      const email = `bepages${Date.now()}${Math.floor(Math.random() * 1000)}@test.local`;
      const reg = await fetch(BASE + '/api/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'pass1234', name: 'Browser Pages', phone: '9876543210' })
      }).then(r => r.json());
      const seed = JSON.stringify({ token: reg.token, uid: reg.uid, authUid: reg.authUid, email });
      console.log('stage: pages session', !!reg.token);
      const pages = ['/', '/Login.html', '/Home.html', '/Product.html', '/Team.html', '/Profile.html', '/admin_2.html'];
      for (const p of pages) {
        await goto(BASE + p);
        await evaluate(`localStorage.setItem('earningpay_local_auth', ${JSON.stringify(seed)})`);
        await goto(BASE + p);
        await sleep(2500);
        const info = JSON.parse(await evaluate(`JSON.stringify({ title: document.title, len: (document.body&&document.body.innerText||'').length, hasMain: !!document.body })`));
        if (p === '/Login.html') {
          // The login page is intentionally minimal (< 200 visible chars);
          // assert the form itself rendered instead of a raw text length.
          const hasForm = await evaluate('!!document.getElementById("login-form")');
          check(hasForm, 'page renders login form: ' + p, info);
        } else {
          check(info.len > 200, 'page renders with content: ' + p, info);
        }
      }
    }

    console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
    clearTimeout(watchdog);
  } finally {
    try { ws.close(); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('DRIVER ERROR:', e); process.exit(2); });
