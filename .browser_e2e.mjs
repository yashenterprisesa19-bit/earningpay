// Real-browser E2E driver: launches chrome-headless-shell, drives the live
// preview over CDP and asserts actual rendered UI behaviour (no jsdom).
// Run: node .browser_e2e.mjs [suite]
import { spawn } from 'child_process';
import fs from 'fs';
import mysql from 'mysql2/promise';

const CHROME = process.env.CHROME_BIN || '/tmp/chrome/chrome-headless-shell-linux64/chrome-headless-shell';
import { ensureServer, dbConfig } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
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
  // Total-suite safety net (catches true hangs, not slow stages). 150s was
  // sized for faster hardware; real Chrome + MySQL in this sandbox needs more.
  const watchdog = setTimeout(() => { console.error('WATCHDOG TIMEOUT'); process.exit(3); }, 300000);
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

    if (suite === 'sse') {
      // ---- Real-time (SSE) end-to-end: server broadcast -> page refetch ----
      // Instrument BEFORE Home.html loads: wrap EventSource (observe stream +
      // messages, without touching the page's own handlers) and wrap fetch
      // (timestamp every authoritative node read).
      await send('Page.enable');
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__epSseTest = { sources: [], msgs: [] };
          (function(){
            const OrigES = window.EventSource;
            if (OrigES) {
              const Wrapped = function(url, cfg) {
                const inst = new OrigES(url, cfg);
                const rec = { url: String(url) };
                window.__epSseTest.sources.push(rec);
                window.__epSseTest.live = inst;
                inst.addEventListener('message', function(ev) {
                  let d = null; try { d = JSON.parse(ev.data); } catch (e) {}
                  if (d && d.type) {
                    const entry = { type: d.type, t: performance.now() };
                    if (d.path) entry.path = String(d.path);
                    rec.msgs = rec.msgs || []; rec.msgs.push(entry);
                    window.__epSseTest.msgs.push(entry);
                  }
                });
                return inst;
              };
              Object.assign(Wrapped, OrigES);
              Wrapped.prototype = OrigES.prototype;
              window.EventSource = Wrapped;
            }
            window.__fetchLog = [];
            const origFetch = window.fetch;
            window.fetch = function(u, o) {
              try { window.__fetchLog.push({ u: String(u), m: String((o && o.method) || 'GET'), t: performance.now() }); } catch (e) {}
              return origFetch.apply(this, arguments);
            };
          })();
        `
      });

      // Session: register a fresh test user in the isolated DB and seed the
      // same localStorage key the page reads.
      const sseEmail = `besse${Date.now()}${Math.floor(Math.random() * 1000)}@test.local`;
      const reg = await fetch(BASE + '/api/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: sseEmail, password: 'pass1234', name: 'SSE Tester', phone: '9876543210' })
      }).then(r => r.json());
      check(!!reg.token, 'register session user for Home.html', { token: !!reg.token, uid: reg.uid });
      const sseSeed = JSON.stringify({ token: reg.token, uid: reg.uid, authUid: reg.authUid, email: sseEmail });

      await goto(BASE + '/Home.html');
      await evaluate(`localStorage.setItem('earningpay_local_auth', ${JSON.stringify(sseSeed)})`);
      await goto(BASE + '/Home.html');
      await sleep(6500); // boot + at least two 2s fallback poll cycles per path

      const boot = JSON.parse(await evaluate(`JSON.stringify({
        sources: window.__epSseTest.sources.map(s => s.url),
        msgs: window.__epSseTest.msgs,
        fetches: window.__fetchLog
      })`));
      const nodeFetches = boot.fetches.filter(f => f.u.includes('/api/local/node?path=') && f.m === 'GET');
      const nodeWrites = boot.fetches.filter(f => f.u.includes('/api/local/node?path=') && f.m !== 'GET');
      console.log('SSE boot writes: ' + JSON.stringify(nodeWrites.map(w => w.m + ' ' + w.u.split('path=')[1] + '@' + w.t.toFixed(0))));
      console.log('SSE boot data.changed paths: ' + JSON.stringify(boot.msgs.filter(m => m.type === 'data.changed').map(m => m.path)));
      check(nodeWrites.length <= 4, 'boot performs at most gated one-time writes (no refetch->write loop)', nodeWrites.length);
      console.log('SSE boot: sources=' + boot.sources.length + ' msgs=' + JSON.stringify(boot.msgs.map(m => m.type)) + ' nodeFetches=' + nodeFetches.length);
      check(boot.sources.length >= 1, 'page opened an EventSource', boot.sources);
      check(boot.sources.some(u => u.includes('/api/realtime/stream?token=')), 'stream URL = /api/realtime/stream with session token', boot.sources);
      check(boot.msgs.some(m => m.type === 'connected'), 'stream handshake: server sent connected', boot.msgs);
      check(nodeFetches.length >= 4, 'fallback polling performs authoritative node reads', nodeFetches.length);

      // --- Schedule-aware trigger: pick a start time where NO periodic
      //     2s poll can land inside the attribution window, so any node read
      //     shortly after the broadcast can only come from the SSE refetch.
      const P = JSON.parse(await evaluate(`(function(){
        const last = {}; for (const f of window.__fetchLog) if (f.u.includes('/api/local/node?path=') && f.m === 'GET') last[f.u] = f.t;
        const preds = [];
        for (const t of Object.values(last)) for (let k = 1; k <= 6; k++) preds.push(t + 2000 * k);
        return JSON.stringify({ preds: preds, now: performance.now() });
      })()`));
      let start = P.now + 300;
      for (let guard = 0; guard < 100; guard++) {
        const hit = P.preds.find(p => p >= start + 40 && p <= start + 1300);
        if (hit === undefined) break;
        start = hit + 1310;
      }
      console.log('SSE trigger planned at page-t=' + start.toFixed(0) + ' (now=' + P.now.toFixed(0) + ')');

      // Wait until the planned start, then trigger a REAL backend broadcast:
      // registering another test user emits { type: 'user.created' }.
      let pageNow = Number(await evaluate('performance.now()'));
      if (start - pageNow > 0) await sleep(Math.ceil(start - pageNow));
      const msgCountBefore = boot.msgs.length;
      const regEmail2 = `besseb${Date.now()}${Math.floor(Math.random() * 1000)}@test.local`;
      const reg2 = await fetch(BASE + '/api/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: regEmail2, password: 'pass1234', name: 'SSE Broadcast', phone: '9876543211' })
      }).then(r => r.json());
      check(!!reg2.uid, 'second registration accepted (broadcast trigger)', { uid: reg2.uid });
      await sleep(2200);

      const after = JSON.parse(await evaluate(`JSON.stringify({ msgs: window.__epSseTest.msgs, fetches: window.__fetchLog })`));
      const newMsgs = after.msgs.slice(msgCountBefore).filter(m => m.type !== 'connected');
      console.log('SSE post-trigger msgs: ' + JSON.stringify(newMsgs.map(m => m.type + '@' + m.t.toFixed(0))));
      check(newMsgs.some(m => m.type === 'user.created'), 'client received the user.created broadcast over SSE', newMsgs);

      const firstMsgT = newMsgs.length ? Math.min(...newMsgs.map(m => m.t)) : Infinity;
      const windowReads = after.fetches.filter(f =>
        f.u.includes('/api/local/node?path=') && f.m === 'GET' && f.t >= firstMsgT + 40 && f.t <= firstMsgT + 850);
      // Nothing scheduled a poll inside the chosen window (see start planning),
      // so these reads can only be the SSE-triggered authoritative refetch.
      const scheduledInWindow = P.preds.filter(p => p >= firstMsgT + 40 && p <= firstMsgT + 850);
      console.log('SSE refetch window reads=' + windowReads.length + ' scheduledPollsInWindow=' + scheduledInWindow.length);
      check(windowReads.length >= 1 && scheduledInWindow.length === 0,
        'broadcast caused immediate authoritative refetch (not explained by 2s polling)',
        { reads: windowReads.length, scheduled: scheduledInWindow.length });

      // --- Network loss: CDP emulation blacks out NEW connections but does
      //     not sever an already-open TCP stream, so first assert the page
      //     survives a blackout without churning sources, then simulate the
      //     socket drop a real network loss produces by dispatching the error
      //     event the browser fires natively, and require a backoff retry
      //     with a fresh server handshake.
      await send('Network.enable');
      const srcBefore = JSON.parse(await evaluate('window.__epSseTest.sources.length'));
      await send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await sleep(4000);
      const offlineSrc = JSON.parse(await evaluate('window.__epSseTest.sources.length'));
      const offlineFetches = JSON.parse(await evaluate('window.__fetchLog.length'));
      console.log('SSE offline: sources=' + offlineSrc + ' fetches=' + offlineFetches);
      check(offlineSrc === srcBefore, 'blackout causes no source churn (no reconnect storm)', { before: srcBefore, during: offlineSrc });
      check(offlineFetches > after.fetches.length, 'fallback refresh keeps running while offline', { before: after.fetches.length, during: offlineFetches });

      await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      const msgsBeforeDrop = JSON.parse(await evaluate('window.__epSseTest.msgs.length'));
      await evaluate('window.__epSseTest.live && window.__epSseTest.live.dispatchEvent(new Event("error"))');
      let reconnected = false, reconnectMsgs = [];
      for (let i = 0; i < 20 && !reconnected; i++) {
        await sleep(500);
        reconnectMsgs = JSON.parse(await evaluate(`JSON.stringify(window.__epSseTest.msgs.slice(${msgsBeforeDrop}))`));
        reconnected = reconnectMsgs.some(m => m.type === 'connected');
      }
      const srcAfter = JSON.parse(await evaluate('window.__epSseTest.sources.length'));
      console.log('SSE post-drop: sources=' + srcAfter + ' msgs=' + JSON.stringify(reconnectMsgs.map(m => m.type)));
      check(srcAfter >= srcBefore + 1, 'connection drop triggers retry attempt (new EventSource via backoff)', { before: srcBefore, after: srcAfter });
      check(reconnected, 'stream re-handshaked after connection drop', reconnectMsgs.map(m => m.type));
      // Fallback refresh must still be alive after the reconnect cycle.
      const finalFetches = JSON.parse(await evaluate('window.__fetchLog.length'));
      check(finalFetches > after.fetches.length, 'fallback polling continues after reconnect', { before: after.fetches.length, after: finalFetches });
    }

    if (suite === 'admin' || suite === 'adminnav') {
      // ---- Central Admin Panel: real-browser acceptance -------------------
      // Drives the actual rendered panel (login -> navigation -> agent
      // applications -> packages -> notifications -> support -> mobile
      // drawer) against the isolated test server and verifies every action
      // lands in MySQL / the public APIs the website and Android read.
      const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

      // Capture dialogs + page errors instead of blocking the browser.
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__alerts = []; window.__confirms = []; window.__epErrs = [];
          window.alert = function(m){ window.__alerts.push(String(m)); };
          window.confirm = function(m){ window.__confirms.push(String(m)); return true; };
          window.addEventListener('error', function(e){ try { window.__epErrs.push(String(e.message||e)); } catch(_){} });
          // ep-popup.js (page head) replaces window.alert with the real themed
          // popup, and every confirm site is now "await epConfirm(...)". After
          // load: re-wrap the themed alert to keep capturing message text, and
          // auto-answer themed dialogs so driver flows behave exactly like the
          // confirm->true / prompt->null stubs above.
          document.addEventListener('DOMContentLoaded', function(){
            var a = window.alert;
            window.alert = function(m){ try { window.__alerts.push(String(m)); } catch(_){} return a.apply(null, arguments); };
            ['epAlert','epSuccess'].forEach(function(n){
              var f = window[n]; if (typeof f !== 'function') return;
              window[n] = function(){ try { window.__alerts.push(String(arguments[0])); } catch(_){} return f.apply(null, arguments); };
              if (window.epPopup) window.epPopup[n === 'epAlert' ? 'alert' : 'success'] = window[n];
            });
            var mo = new MutationObserver(function(){
              var l = document.getElementById('ep-popup-layer');
              if (!l || l.__epAuto) return; l.__epAuto = 1;
              setTimeout(function(){
                try {
                  var input = l.querySelector('.ep-in');
                  var b = l.querySelector(input ? '.ep-cancel' : '.ep-ok');
                  if (b) b.click();
                } catch(_){}
              }, 30);
            });
            mo.observe(document.documentElement, { childList: true, subtree: true });
          });
        `
      });
      const alerts = async () => JSON.parse(await evaluate('JSON.stringify(window.__alerts)')) || [];
      const pageErrs = async () => JSON.parse(await evaluate('JSON.stringify(window.__epErrs)')) || [];
      const waitFor = async (expr, ms = 8000, step = 250) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          try { if (await evaluate(expr)) return true; } catch {}
          await sleep(step);
        }
        return false;
      };

      console.log('stage: admin login');
      await goto(BASE + '/admin_2.html');
      await sleep(2500);

      // Wrong password -> the real backend rejection surfaces as an alert
      // (the message the bug report quoted; it must NOT appear for the real
      // credentials, which is asserted next).
      await evaluate(`document.getElementById('admin-user').value='UM0001'; document.getElementById('admin-pass').value='not-the-real-password';`);
      await evaluate('window.handleLogin()');
      await waitFor(`(window.__alerts||[]).some(m => /Admin session failed/.test(m))`, 8000);
      let a = await alerts();
      check(a.some(m => /Admin session failed/.test(m)), 'wrong password -> explicit backend rejection (no silent failure)', a);

      // Verified admin account (password never printed) opens the panel.
      await evaluate(`document.getElementById('admin-user').value='UM0001'; document.getElementById('admin-pass').value=${JSON.stringify(creds.password)};`);
      await evaluate('window.handleLogin()');
      const loggedIn = await waitFor(`document.getElementById('login-modal').style.display === 'none'`, 15000, 300);
      check(loggedIn, 'admin login opens the panel with the verified UM0001 account');
      const TOK = String(await evaluate(`localStorage.getItem('earningpay_admin_token')`) || '');
      check(!!TOK, 'admin session token stored for authenticated panel API calls');

      // ---- Navigation structure: every management area has nav + tab ------
      const TABS = ['dashboard','users','agent','agent-salary','agent-history','deposits','settlements','commissions','withdrawals','packages','notifications','support','courses','audit','demo-reset'];
      const navInfo = JSON.parse(await evaluate(`JSON.stringify({
        sections: document.querySelectorAll('.admin-nav-section').length,
        navs: ${JSON.stringify(TABS)}.filter(t => !!document.getElementById('nav-' + t)),
        tabs: ${JSON.stringify(TABS)}.filter(t => !!document.getElementById('tab-' + t))
      })`));
      check(navInfo.sections >= 4, 'sidebar is organized into grouped section headers', navInfo.sections);
      check(navInfo.navs.length === TABS.length, 'every management area has its own nav item', { got: navInfo.navs.length, want: TABS.length });
      check(navInfo.tabs.length === TABS.length, 'every nav item opens a real (non-empty) tab section', { got: navInfo.tabs.length, want: TABS.length });

      for (const t of TABS) {
        await evaluate(`window.switchTab(${JSON.stringify(t)})`);
        await sleep(350);
        const st = JSON.parse(await evaluate(`JSON.stringify({
          visible: !document.getElementById('tab-${t}').classList.contains('hidden'),
          active: document.getElementById('nav-${t}').classList.contains('bg-gold'),
          content: (document.getElementById('tab-${t}').innerText || '').trim().length
        })`));
        check(st.visible && st.active && st.content > 0, 'nav item opens its populated page: ' + t, st);
      }

      // Focused mode: prove the full nav (including the Danger Zone /
      // Demo Reset Center tab) in real Chrome, then exit before the long
      // workflow stages — for environments where the whole 'admin' suite
      // exceeds the per-command time budget.
      if (suite === 'adminnav') {
        console.log('stage: demo reset center (browser)');
        await evaluate(`window.switchTab('demo-reset')`);
        await sleep(1500); // switchTab hook fires loadDemoResetCenter -> state API
        const dr = JSON.parse(await evaluate(`JSON.stringify({
          env: (document.getElementById('dr-env')||{}).textContent,
          cards: document.querySelectorAll('#dr-scopes > div').length,
          registryText: (document.getElementById('dr-registry')||{}).textContent.trim().length,
          lock: (document.getElementById('dr-lock')||{}).textContent
        })`));
        check(dr.env && dr.env !== '\u2026' && dr.env.length > 0, 'demo reset center shows the live environment in real Chrome', dr);
        check(dr.cards === 5, 'demo reset center renders all five reset scopes', dr.cards);
        check(dr.registryText > 0 && (dr.lock === 'free' || dr.lock === 'BUSY'), 'demo reset center loaded registry + lock state from the backend', dr);
        const featErrs = (await pageErrs()).filter(e => /switchTab|loadDemoReset|demoReset|renderAgent|loadPackages|handleLogin|fetchAllData/i.test(e));
        check(featErrs.length === 0, 'no uncaught errors across admin nav features', featErrs.slice(0, 3));
        console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
        clearTimeout(watchdog);
        try { ws.close(); } catch {}
        try { child.kill('SIGKILL'); } catch {}
        process.exit(fail ? 1 : 0);
      }

      // ---- Agent applications: submit -> panel -> approve/reject -----------
      console.log('stage: agent application workflow (browser)');
      const ts2 = Date.now();
      const mkUser = async (name) => {
        const email = `badmin${name}${ts2}${Math.floor(Math.random() * 1000)}@test.local`;
        const reg = await fetch(BASE + '/api/auth/register', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: 'pass1234', name: 'UI ' + name, phone: '9876543210' })
        }).then(r => r.json());
        return { ...reg, email };
      };
      const ua = await mkUser('appa');
      const ub = await mkUser('appb');
      check(!!ua.token && !!ub.token && !!ua.uid && !!ub.uid, 'registered two isolated applicant accounts', { a: ua.uid, b: ub.uid });
      for (const [usr, nm] of [[ua, 'UI Applicant A'], [ub, 'UI Applicant B']]) {
        const ap = await fetch(BASE + '/api/agent/apply', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + usr.token },
          body: JSON.stringify({ name: nm, phone: '9876543210' })
        }).then(r => r.json()).catch(() => ({}));
        check(!!ap.success, 'applicant submitted through the real apply API: ' + nm, ap);
      }
      const reload = `if (typeof window.fetchAllData === 'function') await window.fetchAllData(); return true;`;
      await evaluate(`(async () => { ${reload} })()`);
      await evaluate(`window.switchTab('agent')`);
      await sleep(800);
      const appRow = JSON.parse(await evaluate(`(function(){
        const html = document.getElementById('agent-applications-body')?.innerHTML || '';
        return JSON.stringify({
          hasA: html.indexOf(${JSON.stringify(ua.uid)}) >= 0,
          hasB: html.indexOf(${JSON.stringify(ub.uid)}) >= 0,
          approve: html.indexOf('Approve') >= 0,
          reject: html.indexOf('Reject') >= 0
        });
      })()`));
      check(appRow.hasA && appRow.hasB, 'pending applications render with real applicant data', appRow);
      check(appRow.approve && appRow.reject, 'application rows expose Approve + Reject actions', appRow);

      const clickRowAction = async (uid, label) => evaluate(`(function(){
        const btn = Array.from(document.querySelectorAll('#agent-applications-body button'))
          .find(b => (b.getAttribute('onclick')||'').indexOf(${JSON.stringify(uid)}) >= 0 && b.textContent.trim() === ${JSON.stringify(label)});
        if (btn) { btn.click(); return true; } return false;
      })()`);
      const clickedA = await clickRowAction(ua.uid, 'Approve');
      check(clickedA, 'Approve button found and clicked in the panel');
      const approvedAlert = await waitFor(`(window.__alerts||[]).some(m => /Agent approved successfully/.test(m))`, 14000);
      check(approvedAlert, 'panel Approve action completes through the backend', await alerts());
      const meA = await fetch(BASE + '/api/auth/me', { headers: { Authorization: 'Bearer ' + ua.token } }).then(r => r.json()).catch(() => ({}));
      check(String(meA.user && meA.user.agent_status) === 'approved' && /^AG/.test(String((meA.user && meA.user.agent_id) || '')),
        'approval persisted to MySQL + visible on the user-facing account endpoint',
        { status: meA.user && meA.user.agent_status, id: meA.user && meA.user.agent_id });

      const clickedB = await clickRowAction(ub.uid, 'Reject');
      check(clickedB, 'Reject button found and clicked in the panel');
      const rejectedAlert = await waitFor(`(window.__alerts||[]).some(m => /Agent rejected successfully/.test(m))`, 14000);
      check(rejectedAlert, 'panel Reject action completes through the backend', (await alerts()).slice(-2));
      const meB = await fetch(BASE + '/api/auth/me', { headers: { Authorization: 'Bearer ' + ub.token } }).then(r => r.json()).catch(() => ({}));
      check(String(meB.user && meB.user.agent_status) === 'rejected' && !(meB.user && meB.user.agent_id),
        'rejection persisted (no agent id issued)', { status: meB.user && meB.user.agent_status });

      // Re-render from the backend: statuses refresh in the panel list.
      await evaluate(`(async () => { ${reload} })()`);
      await evaluate(`window.switchTab('dashboard')`); await sleep(300);
      await evaluate(`window.switchTab('agent')`); await sleep(1200);
      const afterHtml = String(await evaluate(`document.getElementById('agent-applications-body')?.innerHTML || ''`));
      check(/approved/i.test(afterHtml) && /rejected/i.test(afterHtml), 'updated statuses refresh in the panel list', afterHtml.slice(0, 160));

      // ---- Packages: create / rename / disable through the UI -------------
      console.log('stage: packages ui');
      await evaluate(`window.switchTab('packages')`);
      await sleep(1500);
      const pkgCount = JSON.parse(await evaluate(`JSON.stringify({
        rows: document.querySelectorAll('#packages-body tr').length,
        txt: (document.getElementById('packages-body').innerText || '').length
      })`));
      check(pkgCount.rows >= 4, 'packages table renders the authoritative catalog', pkgCount);

      const pkgName = 'UI Test Pack ' + ts2;
      // Idempotent runs: remove leftovers from any crashed previous run first.
      try {
        const pre = await mysql.createConnection(dbConfig({ multipleStatements: false }));
        await pre.query("DELETE FROM packages WHERE name LIKE 'UI Test Pack%'");
        await pre.end();
      } catch (e) { console.log('packages pre-clean: ' + e.message); }
      await evaluate(`(function(){
        document.getElementById('pkg-new-name').value = ${JSON.stringify(pkgName)};
        document.getElementById('pkg-new-amount').value = '77.75';
        document.getElementById('pkg-new-currency').value = 'INR';
        document.getElementById('pkg-new-rate').value = '0.5';
        document.getElementById('pkg-new-course').value = 'UI_TEST_Course.pdf';
      })()`);
      await evaluate(`(function(){ window.createPackage(); return true; })()`);
      const created = await waitFor(`(document.getElementById('packages-body').innerHTML||'').indexOf(${JSON.stringify(pkgName)}) >= 0`, 6000);
      check(created, 'created package appears in the panel table', pkgName);
      const cat = await fetch(BASE + '/api/packages').then(r => r.json()).catch(() => ({ data: [] }));
      const np = (cat.data || []).find(p => p.name === pkgName);
      check(!!np && Number(np.amount) === 77.75 && Number(np.active) === 1,
        'new package stored in MySQL with the entered values', np);

      if (np) {
        await evaluate(`document.getElementById('pkg-name-${np.id}').value = ${JSON.stringify(pkgName + ' Renamed')}`);
        await evaluate(`(function(){ window.savePackage(${np.id}); return true; })()`);
        const renOk = await waitFor(`fetch('/api/packages').then(r=>r.json()).then(d => !!(d.data||[]).some(p => p.id === ${np.id} && p.name === ${JSON.stringify(pkgName + ' Renamed')}))`, 6000);
        check(renOk, 'inline rename saves to MySQL', np.id);
        await evaluate(`(function(){ window.togglePackageActive(${np.id}, 0); return true; })()`);
        const disOk = await waitFor(`fetch('/api/packages').then(r=>r.json()).then(d => !!(d.data||[]).some(p => p.id === ${np.id} && Number(p.active) === 0))`, 6000);
        check(disOk, 'Disable button flips availability in MySQL', np.id);
        const badge = await waitFor(`(document.getElementById('packages-body').innerText||'').indexOf('DISABLED') >= 0`, 5000);
        check(badge, 'disabled badge renders in the panel table');
        await evaluate(`(function(){ window.togglePackageActive(${np.id}, 1); return true; })()`);
        const reOk = await waitFor(`fetch('/api/packages').then(r=>r.json()).then(d => !!(d.data||[]).some(p => p.id === ${np.id} && Number(p.active) === 1))`, 6000);
        check(reOk, 're-Enable restores availability', np.id);
      }

      // ---- Notifications: compose -> send -> history -> delivery -----------
      console.log('stage: notifications ui');
      await evaluate(`window.switchTab('notifications')`);
      await sleep(900);
      await evaluate(`(function(){
        const s = document.getElementById('admin-notification-audience');
        s.value = 'selected'; s.dispatchEvent(new Event('change'));
      })()`);
      const uidBoxShown = await evaluate(`document.getElementById('admin-notification-uids-wrap').style.display === 'block'`);
      check(uidBoxShown, 'recipient selector reveals the targeted-UID box');
      const nTitle = 'UI Panel Broadcast ' + ts2;
      const nMsg = 'Real browser test message from the admin panel.';
      await evaluate(`(function(){
        const s = document.getElementById('admin-notification-audience');
        s.value = 'all'; s.dispatchEvent(new Event('change'));
        document.getElementById('admin-notification-title').value = ${JSON.stringify(nTitle)};
        const txt = document.getElementById('admin-notification-text');
        txt.value = ${JSON.stringify(nMsg)};
        txt.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('admin-notification-channel').value = 'website';
      })()`);
      const prevOk = await waitFor(`(document.getElementById('admin-notification-preview').innerText||'').indexOf(${JSON.stringify(nMsg)}) >= 0`, 4000);
      check(prevOk, 'compose preview reflects the message being sent');
      await evaluate(`(function(){ window.publishNotification(); return true; })()`);
      const sentAlert = await waitFor(`(window.__alerts||[]).some(m => /Notification sent/.test(m))`, 8000);
      check(sentAlert, 'publish succeeds through the backend (only after the API accepts it)', (await alerts()).slice(-2));
      const histOk = await waitFor(`(document.getElementById('notification-history').innerText||'').indexOf(${JSON.stringify(nTitle)}) >= 0`, 6000);
      check(histOk, 'sent notification appears in the panel history with its title');
      const chBadge = await evaluate(`(document.getElementById('notification-history').innerText||'').indexOf('WEBSITE') >= 0`);
      check(chBadge, 'history shows the website channel label');
      const hist = await fetch(BASE + '/api/admin/notifications', { headers: { Authorization: 'Bearer ' + TOK } }).then(r => r.json()).catch(() => ({ data: [] }));
      const nRec = (hist.data || []).find(n => n.title === nTitle);
      check(!!nRec && String(nRec.type || '').toLowerCase() === 'website',
        'notification row stored in MySQL with the website channel', nRec && { type: nRec.type });
      const feed = await fetch(BASE + '/api/local/node?path=notifications', { headers: { Authorization: 'Bearer ' + ua.token } }).then(r => r.text()).catch(() => '');
      check(feed.indexOf(nTitle) >= 0, 'notification is served through the data feed the website reads', { found: feed.indexOf(nTitle) >= 0 });

      // ---- Support settings: edit through the UI --------------------------
      console.log('stage: support ui');
      await evaluate(`window.switchTab('support')`);
      const loaded = await waitFor(`(document.getElementById('support-wa-number').value||'').length > 0`, 6000);
      check(loaded, 'support form prefills from the backend settings');
      const before = JSON.parse(await evaluate(`JSON.stringify({
        code: document.getElementById('support-wa-country').value,
        num: document.getElementById('support-wa-number').value,
        waCh: document.getElementById('support-wa-channel').value,
        tgS: document.getElementById('support-tg-support').value,
        tgCh: document.getElementById('support-tg-channel').value
      })`));
      check(!!before.num && !!before.waCh && !!before.tgS && !!before.tgCh, 'all four support fields carry real values', before);
      const newNum = String(ts2).slice(-10);
      const fullNew = String(before.code).replace('+', '') + newNum;
      await evaluate(`document.getElementById('support-wa-number').value = ${JSON.stringify(newNum)}`);
      await evaluate(`(function(){ window.saveSupportSettings(); return true; })()`);
      const saved = await waitFor(`fetch('/api/support-settings').then(r=>r.json()).then(d => String((d.data||{}).whatsappSupport||'') === ${JSON.stringify(fullNew)})`, 6000);
      check(saved, 'UI save persists to MySQL + public API serves the new number', fullNew);

      // ---- Courses tab + feature errors + mobile drawer -------------------
      await evaluate(`window.switchTab('courses')`);
      await sleep(1200);
      const coursesTxt = String(await evaluate(`document.getElementById('tab-courses').innerText || ''`));
      check(coursesTxt.length > 30 && !/Unable to load/i.test(coursesTxt), 'course management tab renders its real email log', { len: coursesTxt.length });

      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await sleep(700);
      const mob = JSON.parse(await evaluate(`JSON.stringify({
        toggle: getComputedStyle(document.getElementById('admin-mobile-toggle')).display !== 'none'
      })`));
      check(mob.toggle, 'hamburger toggle is visible on mobile viewport', mob);
      await evaluate(`document.getElementById('admin-mobile-toggle').click()`);
      await sleep(500);
      const opened = JSON.parse(await evaluate(`JSON.stringify({
        nav: document.getElementById('admin-sidebar').classList.contains('nav-open'),
        ov: document.getElementById('admin-nav-overlay').classList.contains('nav-open')
      })`));
      check(opened.nav && opened.ov, 'mobile drawer opens with backdrop overlay', opened);
      await evaluate(`window.switchTab('withdrawals')`);
      await sleep(500);
      const closedAfter = await evaluate(`!document.getElementById('admin-sidebar').classList.contains('nav-open')`);
      check(closedAfter, 'choosing a section closes the mobile drawer automatically');
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });

      const featErrs = (await pageErrs()).filter(e => /switchTab|renderAgent|loadPackages|createPackage|savePackage|publishNotification|saveSupport|loadNotification|setAgentStatus|handleLogin|fetchAllData|loadCourse/i.test(e));
      check(featErrs.length === 0, 'no uncaught errors in admin panel features', featErrs.slice(0, 3));

      // ---- Website propagation of the support change ----------------------
      console.log('stage: website propagation');
      const seed = JSON.stringify({ token: ua.token, uid: ua.uid, authUid: ua.authUid, email: ua.email });
      await goto(BASE + '/Home.html');
      await evaluate(`localStorage.setItem('earningpay_local_auth', ${JSON.stringify(seed)})`);
      await goto(BASE + '/Home.html');
      await sleep(4000);
      const waHref = String(await evaluate(`(document.getElementById('support-whatsapp')||{}).href || ''`));
      check(waHref.indexOf(fullNew) >= 0, 'website Home support link reflects the admin change', waHref);
      const notifList = String(await evaluate(`(document.getElementById('notificationList')||{}).innerHTML || ''`));
      check(notifList.indexOf(nTitle) >= 0, 'website notification list displays the sent broadcast', { found: notifList.indexOf(nTitle) >= 0 });

      // ---- Product page reflects the admin-managed catalog ---------------
      if (np) {
        const codeQ = JSON.stringify(String(np.code));
        await goto(BASE + '/Product.html');
        await sleep(2500);
        const cardOk = await waitFor(`(function(){ const c = document.querySelector('.package-card[data-pkg-code=' + ${codeQ} + ']'); return !!c && getComputedStyle(c).display !== 'none'; })()`, 7000);
        check(cardOk, 'admin-created package appears on the website Product page', np.code);
        const prod = JSON.parse(await evaluate(`(function(){
          const c = document.querySelector('.package-card[data-pkg-code=' + ${codeQ} + ']');
          const std = document.querySelector('.package-card[data-pkg-code="starter-inr"]');
          return JSON.stringify({
            name: c ? (c.querySelector('.name')||{}).textContent : '',
            price: c ? (c.querySelector('.price')||{}).textContent : '',
            buy: c ? ((c.querySelector('.btn-buy')||{}).getAttribute ? (c.querySelector('.btn-buy').getAttribute('onclick')||'') : '') : '',
            stdName: std ? (std.querySelector('.name')||{}).textContent : '',
            stdPrice: std ? (std.querySelector('.price')||{}).textContent : ''
          });
        })()`));
        check(prod.name.indexOf('UI Test Pack') === 0 && prod.price === '₹77.75',
          'Product card shows the admin-edited name + price', prod);
        check(prod.buy.indexOf('UI Test Pack') >= 0 && prod.buy.indexOf('77.75') >= 0,
          'BUY button purchases the admin-edited values', prod.buy);
        check(prod.stdName === 'Starter Pack' && prod.stdPrice === '₹100.00',
          'official package cards keep their original design + values', prod);

        // Disable through the API -> card disappears from the Product page.
        await fetch(BASE + '/api/admin/packages/' + np.id, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOK },
          body: JSON.stringify({ active: false })
        });
        await goto(BASE + '/Product.html');
        await sleep(2500);
        const hiddenOk = await waitFor(`(function(){ const c = document.querySelector('.package-card[data-pkg-code=' + ${codeQ} + ']'); return !c || getComputedStyle(c).display === 'none'; })()`, 7000);
        check(hiddenOk, 'disabling a package removes it from the Product page');
        await fetch(BASE + '/api/admin/packages/' + np.id, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOK },
          body: JSON.stringify({ active: true })
        });
      }

      // ---- Panel delete now that the website display is verified ----------
      if (nRec) {
        await fetch(BASE + '/api/admin/notifications/' + nRec.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOK } });
        const gone = await fetch(BASE + '/api/admin/notifications', { headers: { Authorization: 'Bearer ' + TOK } }).then(r => r.json()).catch(() => ({ data: [] }));
        check(!(gone.data || []).some(n => n.id === nRec.id), 'panel delete removes the row from MySQL');
      }

      // ---- Restore original support values (public API) -------------------
      const fullBefore = String(before.code).replace('+', '') + String(before.num);
      const put = await fetch(BASE + '/api/admin/support-settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOK },
        body: JSON.stringify({ whatsapp: fullBefore, telegram: before.tgS, whatsappChannel: before.waCh, telegramChannel: before.tgCh })
      }).then(r => r.json()).catch(() => ({}));
      check(!!put.success, 'original support values restored after the test', put);
      const restored = await fetch(BASE + '/api/support-settings').then(r => r.json()).catch(() => ({ data: {} }));
      check(String(restored.data && restored.data.whatsappSupport) === fullBefore, 'public endpoint serves the restored values', restored.data && restored.data.whatsappSupport);

      // ---- Cleanup: isolated test rows only -------------------------------
      try {
        const conn = await mysql.createConnection(dbConfig({ multipleStatements: false }));
        try { await conn.query('DELETE FROM agent_applications WHERE uid IN (?,?)', [ua.uid, ub.uid]); } catch (e) { console.log('cleanup agent_applications: ' + e.message); }
        try { await conn.query('DELETE FROM packages WHERE name LIKE ?', ['UI Test Pack%']); } catch (e) { console.log('cleanup packages: ' + e.message); }
        try { await conn.query('DELETE FROM users WHERE uid IN (?,?)', [ua.uid, ub.uid]); } catch (e) { console.log('cleanup users: ' + e.message); }
        await conn.end();
        const [left] = await (async () => { const c2 = await mysql.createConnection(dbConfig({ multipleStatements: false })); try { return await c2.query('SELECT id FROM packages WHERE name LIKE ?', ['UI Test Pack%']); } finally { await c2.end(); } })();
        check(left.length === 0, 'isolated test rows removed from MySQL (production data untouched)', left.length);
      } catch (e) {
        check(false, 'isolated test cleanup', String(e && e.message));
      }
    }

    if (suite === 'sidebar') {
      // ---- Sidebar scrolling: desktop wheel + mobile touch ---------------
      // Verifies the nav list is a bounded scroll container, wheel/touch
      // scrolling reaches the LAST nav item (Audit Log) and the Logout
      // footer, that clicks work after scrolling, and that the sidebar
      // scroll is independent from the main content scroll.
      const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.alert = function(){};
          window.confirm = function(){ return true; };
          // ep-popup.js overrides window.alert in the page head; re-assert the
          // silent stub after load and auto-answer themed dialogs so sidebar
          // clicks (e.g. Logout) keep the old confirm->true semantics.
          document.addEventListener('DOMContentLoaded', function(){
            window.alert = function(){};
            var mo = new MutationObserver(function(){
              var l = document.getElementById('ep-popup-layer');
              if (!l || l.__epAuto) return; l.__epAuto = 1;
              setTimeout(function(){
                try {
                  var input = l.querySelector('.ep-in');
                  var b = l.querySelector(input ? '.ep-cancel' : '.ep-ok');
                  if (b) b.click();
                } catch(_){}
              }, 30);
            });
            mo.observe(document.documentElement, { childList: true, subtree: true });
          });
        `
      });
      const waitFor = async (expr, ms = 8000, step = 250) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
          try { if (await evaluate(expr)) return true; } catch {}
          await sleep(step);
        }
        return false;
      };
      const probe = async () => JSON.parse(await evaluate(`JSON.stringify((function(){
        var sc = document.getElementById('admin-nav-scroll');
        var sb = document.getElementById('admin-sidebar');
        var last = document.getElementById('nav-audit');
        var logout = Array.prototype.slice.call(sb.querySelectorAll('button')).filter(function(b){ return /Logout/.test(b.textContent); })[0];
        function onScreen(el){
          if (!el) return false;
          var r = el.getBoundingClientRect();
          if (!r.height) return false;
          var cx = Math.min(Math.max(r.left + r.width / 2, 1), window.innerWidth - 2);
          var cy = Math.min(Math.max(r.top + r.height / 2, 1), window.innerHeight - 2);
          var hit = document.elementFromPoint(cx, cy);
          return !!hit && (hit === el || el.contains(hit));
        }
        return {
          winH: window.innerHeight,
          sbH: sb.clientHeight,
          scClientH: sc.clientHeight,
          scScrollH: sc.scrollHeight,
          scrollTop: sc.scrollTop,
          bounded: sc.scrollHeight > sc.clientHeight,
          overflowY: getComputedStyle(sc).overflowY,
          lastOnScreen: onScreen(last),
          logoutOnScreen: onScreen(logout)
        };
      })())`));
      const scTop = () => evaluate(`document.getElementById('admin-nav-scroll').scrollTop`);
      const wheel = (x, y, dy) => send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy, modifiers: 0, pointerType: 'mouse'
      });

      console.log('stage: sidebar desktop');
      // Common laptop viewport: at this height the full nav list does not
      // fit, which is exactly the reported user condition.
      await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
      await goto(BASE + '/admin_2.html');
      await sleep(2500);
      await evaluate(`document.getElementById('admin-user').value='UM0001'; document.getElementById('admin-pass').value=${JSON.stringify(creds.password)};`);
      await evaluate('window.handleLogin()');
      const loggedIn = await waitFor(`document.getElementById('login-modal').style.display === 'none'`, 15000, 300);
      check(loggedIn, 'admin panel logged in for sidebar test');

      const m0 = await probe();
      check(m0.overflowY === 'auto' || m0.overflowY === 'scroll', 'nav list declares an overflow-y scroll container', m0);
      check(m0.bounded, 'nav scroll area is height-bounded (scrollHeight > clientHeight)', m0);
      check(m0.bounded || m0.lastOnScreen, 'last nav item is either on screen or reachable by scrolling', m0);
      check(m0.logoutOnScreen, 'sidebar Logout footer visible without any scrolling', m0);

      // Wheel over the SIDEBAR scrolls it; the MAIN content keeps its own
      // scroll position (independence, requirement 5).
      const sbX = Math.round(await evaluate(`(function(){var r=document.getElementById('admin-nav-scroll').getBoundingClientRect(); return r.left + Math.min(80, r.width/2);})()`));
      const sbY = Math.round(await evaluate(`(function(){var r=document.getElementById('admin-nav-scroll').getBoundingClientRect(); return Math.min(r.top + 120, window.innerHeight - 10);})()`));
      await wheel(sbX, sbY, 400);
      await sleep(400);
      const st1 = await scTop();
      check(Number(st1) > 0, 'mouse wheel scrolls the sidebar nav (desktop)', { scrollTop: st1, at: [sbX, sbY] });

      // Scroll the nav to the very bottom: Audit Log must become clickable.
      await evaluate(`(function(){var sc=document.getElementById('admin-nav-scroll'); sc.scrollTop = sc.scrollHeight;})()`);
      await sleep(400);
      const m1 = await probe();
      check(m1.lastOnScreen, 'last nav item reachable after scrolling to the bottom', m1);
      check(m1.logoutOnScreen, 'Logout footer still visible after scrolling', m1);

      const box = JSON.parse(await evaluate(`JSON.stringify((function(){ var r = document.getElementById('nav-audit').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), inView: r.top >= 0 && r.bottom <= window.innerHeight }; })())`));
      if (box.inView) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
        await sleep(500);
        const auditOpen = await evaluate(`!document.getElementById('tab-audit').classList.contains('hidden')`);
        check(auditOpen, 'clicking the last nav item opens its page (hit-testing works)', box);
      } else {
        check(false, 'clicking the last nav item opens its page (hit-testing works)', box);
      }

      // Sidebar scroll must not move the main content scroll (and vice versa).
      const contentSel = `#main-content > div[class*="overflow-y-auto"]`;
      await evaluate(`(function(){var c=document.querySelector('${contentSel}'); if (c) c.scrollTop = 300;})()`);
      await sleep(300);
      const cAfterContent = await evaluate(`(function(){var c=document.querySelector('${contentSel}'); return c ? c.scrollTop : -1;})()`);
      const sBefore = await scTop();
      await wheel(sbX, sbY, 300);
      await sleep(400);
      const sAfter = await scTop();
      const cAfterSidebar = await evaluate(`(function(){var c=document.querySelector('${contentSel}'); return c ? c.scrollTop : -1;})()`);
      check(cAfterSidebar === cAfterContent, 'sidebar scrolling leaves the main content scroll position untouched', { contentBefore: cAfterContent, contentAfter: cAfterSidebar });
      check(Number(sAfter) >= Number(sBefore), 'sidebar scroll state independent from content scroll', { sidebarBefore: sBefore, sidebarAfter: sAfter });

      console.log('stage: sidebar mobile');
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await sleep(700);
      const toggleVisible = await evaluate(`getComputedStyle(document.getElementById('admin-mobile-toggle')).display !== 'none'`);
      check(toggleVisible, 'hamburger toggle visible on mobile viewport');
      await evaluate(`document.getElementById('admin-mobile-toggle').click()`);
      await sleep(600);
      const drawerOpen = await evaluate(`document.getElementById('admin-sidebar').classList.contains('nav-open')`);
      check(drawerOpen, 'drawer opens on mobile');

      // Fresh drawer: start the nav at the top before probing/interacting.
      await evaluate(`document.getElementById('admin-nav-scroll').scrollTop = 0;`);
      await sleep(300);
      const mm = await probe();
      check(mm.bounded, 'mobile drawer nav area is height-bounded', mm);
      check(mm.bounded || mm.lastOnScreen, 'last nav item is either on screen or reachable by touching', mm);

      // Real touch drag inside the drawer (drag up = scroll down).
      const tx = Math.round(await evaluate(`(function(){var r=document.getElementById('admin-nav-scroll').getBoundingClientRect(); return r.left + Math.min(100, r.width/2);})()`));
      const tTop = Math.round(await evaluate(`(function(){var r=document.getElementById('admin-nav-scroll').getBoundingClientRect(); return Math.max(r.top + 60, 80);})()`));
      const touchScrollBefore = await scTop();
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: tTop, id: 0 }] });
      for (let i = 1; i <= 6; i++) {
        await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx, y: tTop - i * 45, id: 0 }] });
        await sleep(60);
      }
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(500);
      const touchScrollAfter = await scTop();
      check(Number(touchScrollAfter) > Number(touchScrollBefore), 'touch drag scrolls the drawer nav (mobile)', { before: touchScrollBefore, after: touchScrollAfter });

      await evaluate(`(function(){var sc=document.getElementById('admin-nav-scroll'); sc.scrollTop = sc.scrollHeight;})()`);
      await sleep(400);
      const m2 = await probe();
      check(m2.lastOnScreen, 'last nav item reachable in the drawer after scrolling', m2);
      check(m2.logoutOnScreen, 'Logout reachable in the drawer after scrolling', m2);
      const drawerBox = JSON.parse(await evaluate(`JSON.stringify((function(){ var r = document.getElementById('nav-audit').getBoundingClientRect(); return { inView: r.top >= 0 && r.bottom <= window.innerHeight, y: Math.round(r.top + r.height/2) }; })())`));
      if (drawerBox.inView) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 140, y: drawerBox.y, id: 0 }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await sleep(500);
        const auditOpen = await evaluate(`!document.getElementById('tab-audit').classList.contains('hidden')`);
        check(auditOpen, 'tapping the last nav item opens its page', drawerBox);
      } else {
        check(false, 'tapping the last nav item opens its page', drawerBox);
      }
      const closedAfterNav = await evaluate(`!document.getElementById('admin-sidebar').classList.contains('nav-open')`);
      check(closedAfterNav, 'choosing a nav item still closes the mobile drawer');

      await send('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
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
