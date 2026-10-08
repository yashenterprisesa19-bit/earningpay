// Probe: record exactly when/why the phone input attributes change (or don't)
// while selecting countries in the real browser.
import { spawn } from 'child_process';

const CHROME = '/tmp/chrome/chrome-headless-shell-linux64/chrome-headless-shell';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const PORT = 9400 + Math.floor(Math.random() * 400);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error('timeout ' + url);
}

const child = spawn(CHROME, ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-zygote',
  '--remote-debugging-port=' + PORT, '--user-data-dir=/tmp/chrome-prof-p' + Date.now(), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
child.stderr.on('data', d => { const s = String(d); if (/crash|FATAL/.test(s)) console.log('chrome: ' + s.trim().slice(0, 200)); });

try {
  await waitHttp(`http://127.0.0.1:${PORT}/json/version`);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; setTimeout(rej, 8000); });
  let seq = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result ? r.result.value : undefined;
  };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: BASE + '/index.html' });
  await sleep(5000);

  // Install observers: attribute changes on the phone input + uncaught errors.
  console.log(await ev(`(function(){
    window.__log = []; window.__errs = [];
    window.addEventListener('error', e => window.__errs.push(String(e.message) + ' @' + (e.filename||'').slice(-40) + ':' + e.lineno));
    const p = document.getElementById('phoneNumberInput');
    new MutationObserver(muts => {
      for (const m of muts) window.__log.push({ attr: m.attributeName, val: p.getAttribute(m.attributeName), t: Date.now() % 100000 });
    }).observe(p, { attributes: true });
    const sel = document.getElementById('countryCodeSelect');
    window.__selLog = [];
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
    Object.defineProperty(sel, 'selectedIndex', {
      get() { return desc.get.call(this); },
      set(v) { window.__selLog.push({ set: v, iso: this.options[v] && this.options[v].dataset.country, t: Date.now() % 100000 }); desc.set.call(this, v); }
    });
    return 'installed; ph=' + p.placeholder + '; errs=' + JSON.stringify(window.__errs);
  })()`));

  const pick = async (country) => {
    await ev(`(function(){
      const dd = document.getElementById('dropdownSelected'); dd.click();
      const s = document.getElementById('dropdownSearchInput');
      s.value = ${JSON.stringify(country)};
      s.dispatchEvent(new Event('input', {bubbles:true}));
      const opts = Array.from(document.getElementById('dropdownOptionsList').children);
      if (opts[0]) opts[0].click();
    })()`);
    await sleep(300);
    return await ev(`JSON.stringify((function(){
      const p = document.getElementById('phoneNumberInput');
      const sel = document.getElementById('countryCodeSelect');
      return { ph: p.placeholder, max: p.maxLength, title: p.title, idx: sel.selectedIndex,
        iso: sel.options[sel.selectedIndex].dataset.country, dd: document.getElementById('dropdownSelected').textContent.trim() };
    })())`);
  };

  for (const c of ['bhutan', 'nepal', 'emirates', 'malaysia', 'bhutan']) {
    const r = await pick(c);
    console.log('pick ' + c + ' -> ' + r);
  }
  console.log('attr log: ' + await ev('JSON.stringify(window.__log.slice(-20))'));
  console.log('sel log:  ' + await ev('JSON.stringify(window.__selLog.slice(-20))'));
  console.log('errors:   ' + await ev('JSON.stringify(window.__errs)'));
} finally {
  try { child.kill('SIGKILL'); } catch {}
}
process.exit(0);
