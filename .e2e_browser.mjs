// Browser-level verification harness: executes the real EarningPay pages in jsdom
// against the live preview, with the same fetch/localStorage session a browser has.
// jsdom does not run <script type="module">, so module blocks are re-attached as
// deferred classic scripts (they contain no imports), matching browser timing.
// jsdom lives outside the repo (installed in /tmp/uitest) so the project deps are untouched.
import { JSDOM } from '/tmp/uitest/node_modules/jsdom/lib/api.js';
import { ensureServer } from './.e2e_env.mjs';

// Pages execute against the ISOLATED test server unless BASE is explicit.
const BASE = process.env.BASE || await ensureServer();
const DIR = process.env.PAGES_DIR || (process.cwd() + '/EarningPay_6Files local host');
import fs from 'fs';

export function transformModules(html, opts = {}) {
  const blocks = [];
  const out = html.replace(/<script type="module">([\s\S]*?)<\/script>/gi, (m, body) => {
    let code = body;
    if (opts.stripImports) {
      // jsdom cannot execute ESM imports (CDN URLs). Real browsers load the
      // libphonenumber CDN module; here we strip the import lines and provide
      // equivalent global stubs so the rest of the page logic runs.
      code = code.replace(/^\s*import\s[^;]*;\s*$/gm, '');
    }
    blocks.push(code);
    return '<!-- module-script-removed -->';
  });
  if (!blocks.length) return out;
  let prelude = '';
  if (opts.stripImports) {
    prelude = '<script>(function(){window.parsePhoneNumberFromString=function(s){s=String(s||"");return{isPossible:function(){return true},isValid:function(){return /^\\+[1-9]\\d{7,14}$/.test(s)},nationalNumber:s.replace(/^\\+/,"" )};};' +
      'window.getExampleNumber=function(){return{nationalNumber:"9876543210"}};' +
      'window.mobileExamples={};window.mobileMetadata={};' +
      'window.Metadata=function(){this.selectNumberingPlan=function(){};this.numberingPlan={possibleLengths:function(){return [10]}};};})();</script>';
  }
  const inject = prelude + '<script>window.__MODULE_ERRORS__=[];try{\n' +
    blocks.join('\n;\n') +
    '\n}catch(e){window.__MODULE_ERRORS__.push(String((e&&e.stack)||e));console.error("MODULE ERROR",e);}</' + 'script>';
  return out.replace(/<\/body>/i, inject + '</body>');
}

export async function loadPage(page, { token, user, waitMs = 3000, path, html: forcedHtml, stripImports = false, origin, onWindow } = {}) {
  // `origin` simulates the page being served from a different host (e.g. the
  // Netlify static site): location/origin come from `origin` while the page
  // HTML is always fetched from the preview backend and every fetch still
  // goes to the real preview backend through the wrapper below.
  const fetchUrl = path ? BASE + path : BASE + '/' + page;
  const url = origin
    ? origin.replace(/\/$/, '') + '/' + (path || page)
    : fetchUrl;
  const html = forcedHtml || await (await fetch(fetchUrl)).text();
  const alerts = [];
  const consoleLogs = [];
  const pageErrors = [];

  const dom = new JSDOM(transformModules(html, { stripImports }), {
    url,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // jsdom does not implement innerText. Emulate the browser behavior
      // (innerText mirrors textContent for these simple elements) so pages that
      // set .innerText behave exactly as they do in a real browser.
      try {
        Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
          configurable: true,
          get() { return this.textContent; },
          set(v) { this.textContent = String(v); }
        });
      } catch (e) {}
      window.fetch = (input, init) => {
        const u = String(input);
        const abs = /^https?:/.test(u) ? u : BASE + u;
        const h = Object.assign({}, (init && init.headers) || {});
        if (token && !h.Authorization && !h.authorization) h.Authorization = 'Bearer ' + token;
        return fetch(abs, Object.assign({}, init, { headers: h }));
      };
      window.alert = m => { alerts.push(String(m)); };
      window.confirm = () => true;
      window.prompt = () => null;
      window.scrollTo = () => {};
      try {
        if (!window.navigator.clipboard) {
          Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async t => { window.__copied = t; } } });
        }
      } catch (e) {}
      window.addEventListener('error', e => pageErrors.push(String((e.error && e.error.stack) || e.message)));
      window.addEventListener('unhandledrejection', e => pageErrors.push('unhandledrejection: ' + String((e.reason && e.reason.stack) || e.reason)));
      const origError = window.console.error.bind(window.console);
      window.console.error = (...a) => { consoleLogs.push(a.map(x => String((x && x.stack) || x)).join(' ')); origError(...a); };
      if (user) window.localStorage.setItem('earningpay_local_auth', JSON.stringify(Object.assign({ token }, user)));
      else if (token) window.localStorage.setItem('earningpay_local_auth', JSON.stringify({ token, uid: 'unknown' }));
      // Test hook: runs before any page script executes (after the fetch
      // wrapper above), e.g. to observe network activity.
      if (typeof onWindow === 'function') onWindow(window);
    }
  });

  const window = dom.window;
  await new Promise(r => setTimeout(r, waitMs));
  return { dom, window, alerts, consoleLogs, pageErrors, html, url };
}

export function textOf(window, id) {
  const el = window.document.getElementById(id);
  return el ? (el.innerText ?? el.textContent) : null;
}

export function bodyHas(window, needle) {
  const t = window.document.body.innerText || window.document.body.textContent || '';
  return t.includes(needle);
}
