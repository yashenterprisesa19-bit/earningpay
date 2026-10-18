// ---------------------------------------------------------------------------
// UPDATES #19 (Themes) & #20 (Animations) — REAL verification suite.
// Not source greps: every check reads the live CSSOM of the executed page
// (document.styleSheets -> cssRules) and/or getComputedStyle of real elements.
//
// Themes proved:
//   - Admin brand theme (#ep-brand-theme) declares the official EarningPay
//     palette as CSS custom properties on :root, and the cascade makes it the
//     winning body/login/input styling (computed values + rule ownership).
//   - User pages carry the brand accent colors in COMPUTED styles of real
//     elements (gold rgb(212,175,55) accents, page body text color).
//
// Animations proved:
//   - Every @keyframes block is enumerated from the parsed CSSOM per page and
//     every `animation:`/`animation-name:` reference in that page's styles
//     resolves to a keyframe that exists (zero dangling names -> no dead
//     animations from typos).
//   - Transitions and animations are APPLIED to live elements: getComputedStyle
//     returns the matched declaration (animation-name/duration, transition
//     property/duration) for elements really present in the DOM.
// Honest limitation: jsdom does not advance animation timelines, so playback
// itself is browser-only; declarations, keyframe integrity, cascade ownership
// and applied computed values are what automation can prove here.
//
// Runs against earningpay_test on port 3999 — NEVER the live database.
// ---------------------------------------------------------------------------
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const DIR = process.cwd() + '/EarningPay_6Files local host';
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const read = f => fs.readFileSync(DIR + '/' + f, 'utf8');

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

// ---------- analyze(window): read the parsed CSSOM of the live page ----------
const SKIP = new Set(['none', 'inherit', 'initial', 'unset', 'auto', 'revert']);

// Real selector application + matched-declaration lookup against the parsed CSSOM.
const matchesRule = (el, selector) => {
  try { return !!selector && el.matches(selector); } catch (e) { return false; }
};
function ruleDecl(win, el, propRe) {
  const d = win.document;
  for (const sheet of [...d.styleSheets]) {
    let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
    let found = null;
    const walk = list => { for (const r of list) {
      if (found) return;
      if (r.cssRules && !r.selectorText) { walk(r.cssRules); continue; }
      if (r.selectorText && matchesRule(el, r.selectorText) && propRe.test(r.cssText || '')) { found = r.cssText; return; }
    } };
    try { walk(rules); } catch (e) {}
    if (found) return found;
  }
  return null;
}
function analyze(win) {
  const keyframes = new Set();
  const animRefs = [];   // { name, selector, sheet }
  const transRefs = [];  // { selector, text }
  const rootVars = {};
  const sheetInfo = [];
  const danglingRaw = []; // names captured but not parseable as ident (var(...)) — tracked for honesty
  const d = win.document;

  // Split a comma-separated animation list ONLY at top-level commas
  // (cubic-bezier(.25,1,.5,1) contains commas that must not split).
  const firstIdents = (v) => {
    const parts = []; let depth = 0, cur = '';
    for (const ch of String(v)) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur);
    return parts.map(p => p.trim().split(/\s+/)[0] || '').filter(Boolean);
  };

  for (const sheet of [...d.styleSheets]) {
    let rules;
    try { rules = sheet.cssRules; } catch (e) { continue; } // cross-origin (Tailwind CDN)
    const sheetId = (sheet.ownerNode && (sheet.ownerNode.id || sheet.ownerNode.tagName)) || 'inline';
    const walk = (list) => {
      for (const r of list) {
        const txt = r.cssText || '';
        const isKeyframes = r.type === 7 || /@keyframes/.test(txt.slice(0, 40));
        if (isKeyframes) {
          const m = txt.match(/@keyframes\s+([^\s{]+)/);
          if (m) keyframes.add(m[1]);
          continue;
        }
        if (r.cssRules && !r.selectorText) {
          // @media/@supports container: recurse, and also record transition
          // declarations it wraps (jsdom does not always expose media children).
          const cm = txt.match(/transition(?:-name)?\s*:\s*([^;}]+)/i);
          if (cm) transRefs.push({ selector: '@media-wrapped', text: cm[1].trim().slice(0, 80) });
          walk(r.cssRules); continue;
        }
        const sel = r.selectorText || '';
        const am = txt.match(/animation(?:-name)?\s*:\s*([^;}]+)/i);
        if (am) {
          for (const n of firstIdents(am[1])) {
            if (!n) continue;
            if (n.startsWith('var(')) { danglingRaw.push(n); continue; }
            animRefs.push({ name: n, selector: sel, sheet: sheetId });
          }
        }
        const tm = txt.match(/transition(?:-name)?\s*:\s*([^;}]+)/i);
        if (tm && sel) transRefs.push({ selector: sel, text: tm[1].trim().slice(0, 80) });
        if (/:root/.test(sel)) {
          for (const mm of txt.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) rootVars[mm[1]] = mm[2].trim();
        }
      }
    };
    try { walk(rules); sheetInfo.push(sheetId); } catch (e) {}
  }

  // all animation: references must resolve to a defined keyframe
  const dangling = animRefs.filter(a => !keyframes.has(a.name));
  return { keyframes, animRefs, transRefs, rootVars, dangling, danglingRaw, sheetInfo, d };
}

// =========================== setup: sessions ================================
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'admin panel-login -> token', al.status);
const TOK = al.d.token;

const ts = Date.now();
const reg = await j('POST', '/api/auth/register',
  { email: `theme${ts}@test.local`, password: 'pass1234', name: 'Theme Tester', phone: String(ts).slice(-10) + '7788' });
check(reg.status === 200 && !!reg.d.uid, 'register test user (for authenticated page loads)', reg.status);
const lt = await j('POST', '/api/auth/login', { email: `theme${ts}@test.local`, password: 'pass1234' });
const UTOK = lt.d.token;
check(!!UTOK, 'user login -> token', lt.status);

// =========================== 1) ADMIN PANEL (#19) ===========================
console.log('--- admin_2.html: brand theme cascade + transitions ---');
{
  const p = await loadPage('admin_2.html', { html: fs.readFileSync(process.cwd() + '/admin_2.html', 'utf8'),
    token: TOK, user: { uid: 'UM0001M' }, waitMs: 3500 });
  const w = p.window, d = w.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const A = analyze(w);

  // --- theme: official palette as live custom properties on :root ---
  check(!!d.getElementById('ep-brand-theme'), 'brand theme style element #ep-brand-theme present');
  const expected = {
    '--ep-bg': '#030B2A', '--ep-blue': '#1677FF', '--ep-purple': '#6A1BFF',
    '--ep-green': '#20D6A3', '--ep-white': '#F5F7FF', '--ep-border': '#164B9B'
  };
  for (const [k, v] of Object.entries(expected)) {
    check(A.rootVars[k] === v, `theme: :root declares ${k} = ${v}`, A.rootVars[k]);
  }
  // custom properties really resolve through getComputedStyle on :root
  const csRoot = w.getComputedStyle(d.documentElement);
  check(csRoot.getPropertyValue('--ep-bg').trim() === '#030B2A',
    'theme: getComputedStyle(:root) resolves --ep-bg', csRoot.getPropertyValue('--ep-bg'));

  // --- cascade: computed styles of LIVE elements carry the brand chain ---
  const csBody = w.getComputedStyle(d.body);
  check(csBody.color === 'var(--ep-white)', 'theme: body computed color = var(--ep-white)', csBody.color);
  check(A.rootVars['--ep-white'] === '#F5F7FF', 'theme: --ep-white resolves to official #F5F7FF', A.rootVars['--ep-white']);

  const gold = d.querySelector('.text-gold');
  check(!!gold, 'theme: .text-gold element exists (login header)');
  if (gold) {
    const c = w.getComputedStyle(gold).color;
    check(c === 'var(--ep-blue-bright)', 'theme: legacy .text-gold remapped to var(--ep-blue-bright)', c);
    check(A.rootVars['--ep-blue-bright'] === '#2196FF', 'theme: --ep-blue-bright = official #2196FF', A.rootVars['--ep-blue-bright']);
  }

  // brand rule owns the login modal border (official navy, not legacy amber)
  const lm = d.querySelector('#login-modal > div');
  check(!!lm, 'theme: login modal card exists');
  if (lm) {
    const bc = w.getComputedStyle(lm).borderColor;
    check(bc === 'rgba(22, 75, 155, 0.6)', 'theme: login card computed border = official navy rgba(22,75,155,.6)', bc);
  }

  // input theming applied (brand input rule matches a real input)
  const inp = d.getElementById('admin-user');
  check(!!inp, 'theme: admin user input exists');
  if (inp) {
    // cssstyle cannot materialise var() inside the border shorthand, so prove
    // the brand input rule matched this live input via its computable props.
    const cs = w.getComputedStyle(inp);
    check(cs.borderRadius === '12px', 'theme: input computed border-radius 12px (brand input rule applied)', cs.borderRadius);
    check(cs.backgroundColor === 'rgba(3, 11, 42, 0.75)',
      'theme: input computed background = brand navy rgba(3,11,42,.75)', cs.backgroundColor);
    check(!!ruleDecl(w, inp, /var\(--ep-border-dark\)/), 'theme: matched input rule declares var(--ep-border-dark) border', !!ruleDecl(w, inp, /var\(--ep-border-dark\)/));
  }

  // winning body background rule comes from the brand sheet (cascade order proof)
  {
    let lastBodyRule = null;
    for (const sheet of [...d.styleSheets]) {
      let rules; try { rules = sheet.cssRules; } catch (e) { continue; }
      const id = (sheet.ownerNode && sheet.ownerNode.id) || '';
      const walk = list => { for (const r of list) {
        if (r.cssRules && !r.selectorText) { walk(r.cssRules); continue; }
        if (r.selectorText && /(^|,)\s*body\s*(,|$)/.test(r.selectorText)) lastBodyRule = { txt: r.cssText, sheetId: id };
      } };
      try { walk(rules); } catch (e) {}
    }
    check(!!lastBodyRule && lastBodyRule.sheetId === 'ep-brand-theme',
      'theme: LAST matching body rule (cascade winner) belongs to #ep-brand-theme', lastBodyRule && lastBodyRule.sheetId);
    check(!!lastBodyRule && /var\(--ep-bg\)/.test(lastBodyRule.txt),
      'theme: winning body background references var(--ep-bg)', lastBodyRule && lastBodyRule.txt.slice(0, 100));
  }

  // --- animations: admin panel is transition-driven ---
  check(A.transRefs.length >= 3, `anim: admin declares >=3 transition rules (got ${A.transRefs.length})`, A.transRefs.length);
  const drawer = A.transRefs.find(t => /admin-sidebar/.test(t.selector));
  check(!!drawer && /transform/.test(drawer.text), 'anim: sidebar drawer transitions transform (mobile slide)', drawer && drawer.text);
  // apply a real table row and confirm the hover transition is matched
  const tbody = d.querySelector('#main-content table tbody, table tbody');
  if (tbody) {
    const tr = d.createElement('tr');
    tbody.appendChild(tr);
    // cssstyle does not implement the transition property in computed styles,
    // so prove application the real way: selector matches the live row AND the
    // parsed CSSOM rule declares the transition.
    const hit = ruleDecl(w, tr, /transition:\s*background\s+\.15s/);
    check(tr.matches('table tbody tr') && !!hit,
      'anim: parsed rule `table tbody tr { transition: background .15s }` matches the live row',
      hit && hit.slice(0, 90));
    tr.remove();
  } else check(false, 'anim: table tbody found for transition proof');
  const pulse = d.querySelector('.animate-pulse');
  check(!!pulse, 'anim: Tailwind animate-pulse live indicator element present', !!pulse);
  check(A.dangling.length === 0, 'anim: zero dangling animation references in admin styles', A.dangling.slice(0, 5));
}

// =========================== 2) HOME (#19 + #20) ============================
console.log('--- Home.html: theme accents + keyframes integrity ---');
const pages = {};
{
  const p = await loadPage('Home.html', { html: read('Home.html'), token: UTOK,
    user: { uid: reg.d.uid, email: `theme${ts}@test.local`, name: 'Theme Tester' }, waitMs: 3000 });
  const w = p.window, d = w.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Home parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const A = analyze(w);
  pages.Home = A;

  check(A.keyframes.size >= 9, `anim: Home CSSOM exposes >=9 @keyframes (got ${A.keyframes.size})`, [...A.keyframes]);
  for (const kf of ['fadeIn', 'globeFloat', 'highlightSweep', 'supportLivePulse']) {
    check(A.keyframes.has(kf), `anim: keyframe "${kf}" parsed in live CSSOM`, [...A.keyframes].slice(0, 12));
  }
  check(A.dangling.length === 0, 'anim: every Home animation reference resolves to a real keyframe', A.dangling.slice(0, 6));
  const used = new Set(A.animRefs.map(a => a.name));
  check(used.size >= 7, `anim: >=7 distinct animations referenced by Home styles (got ${used.size})`, [...used]);

  // theme: brand gold accent computed on a real element
  const globe = d.querySelector('.globe-icon');
  check(!!globe, 'theme: .globe-icon element exists');
  if (globe) {
    const c = w.getComputedStyle(globe).color;
    // jsdom does not resolve CSS var() in computed styles (it returns the raw
    // declaration). The brand-color rules now use var(--ep-primary, #D4AF37)
    // so the owner can retint the site; resolve the fallback by hand and prove
    // it still equals the official brand gold. Real browsers resolve the same
    // expression to rgb(212, 175, 55) directly.
    let resolvedGold = c;
    const goldFallback = /var\(\s*--ep-primary\s*,\s*(#[0-9A-Fa-f]{6})\s*\)/.exec(c);
    if (goldFallback) {
      const n = parseInt(goldFallback[1].slice(1), 16);
      resolvedGold = `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    }
    check(resolvedGold === 'rgb(212, 175, 55)', 'theme: Home computed accent resolves to brand gold rgb(212,175,55) (literal or var fallback)', { raw: c, resolved: resolvedGold });
    const decl = ruleDecl(w, globe, /animation:\s*globeFloat\s+3s/);
    check(globe.matches('.globe-icon') && !!decl,
      'anim: parsed rule declares `animation: globeFloat 3s` and matches the live .globe-icon',
      decl && decl.slice(0, 100));
  }
  const bc = w.getComputedStyle(d.body).color;
  check(bc === 'rgb(204, 204, 204)', 'theme: Home body computed text color', bc);

  // transition applied to a real feature icon
  const fi = d.querySelector('.feature-icon-box');
  check(!!fi, 'theme: .feature-icon-box exists');
  if (fi) {
    const decl = ruleDecl(w, fi, /transition:/);
    check(!!decl, 'anim: parsed rule declares a transition and matches the live .feature-icon-box', decl && decl.slice(0, 100));
  }
  // live pulse dot element
  check(!!d.querySelector('.support-live-dot'), 'anim: support live pulse dot element exists');
}

// =========================== 3) LOGIN + LANDING =============================
console.log('--- Login.html / index.html ---');
{
  const p = await loadPage('Login.html', { html: read('Login.html'), waitMs: 2500 });
  const w = p.window, d = w.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Login parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const A = analyze(w);
  check(A.keyframes.size >= 5, `anim: Login exposes >=5 @keyframes (got ${A.keyframes.size})`, [...A.keyframes]);
  check(A.dangling.length === 0, 'anim: Login animation references all resolve', A.dangling.slice(0, 6));
  check(A.animRefs.length >= 5, `anim: Login references >=5 animations (got ${A.animRefs.length})`, A.animRefs.length);
  check(!!d.querySelector('[onclick*="assword"], [id*="toggle"], [class*="toggle"]'),
    'theme: Login password-toggle control present (theme of auth screens intact)');

  const p2 = await loadPage('index.html', { html: read('index.html'), stripImports: true, waitMs: 2500 });
  const w2 = p2.window, d2 = w2.document;
  check(!(p2.pageErrors || []).some(e => /SyntaxError/.test(e)), 'index parses with no SyntaxError', (p2.pageErrors || []).slice(0, 1));
  const A2 = analyze(w2);
  check(A2.keyframes.size >= 7, `anim: landing exposes >=7 @keyframes (got ${A2.keyframes.size})`, [...A2.keyframes]);
  check(A2.dangling.length === 0, 'anim: landing animation references all resolve', A2.dangling.slice(0, 6));
  for (const kf of ['spinCoin', 'explode', 'fadeInForm']) {
    check(A2.keyframes.has(kf), `anim: landing keyframe "${kf}" parsed`, [...A2.keyframes].slice(0, 10));
  }
  check(!!d2.querySelector('[onclick*="assword"], [id*="toggle"], [class*="toggle"]'),
    'theme: landing password-toggle control present');
}

// =========================== 4) PRODUCT / PROFILE / TEAM ====================
console.log('--- Product.html / Profile.html / Team.html ---');
for (const file of ['Product.html', 'Profile.html', 'Team.html']) {
  const p = await loadPage(file, { html: read(file), token: UTOK,
    user: { uid: reg.d.uid, email: `theme${ts}@test.local`, name: 'Theme Tester' }, waitMs: 2800 });
  const w = p.window, d = w.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), `${file}: parses with no SyntaxError`, (p.pageErrors || []).slice(0, 1));
  const A = analyze(w);
  check(A.keyframes.size >= 1, `${file}: CSSOM exposes its @keyframes (got ${A.keyframes.size})`, [...A.keyframes]);
  check(A.keyframes.has('floatBubble'), `${file}: floatBubble keyframe parsed`, [...A.keyframes]);
  check(A.dangling.length === 0, `${file}: every animation reference resolves to a real keyframe`, A.dangling.slice(0, 6));
  // animation applied to a live element (find an element matching a referencing rule)
  let applied = null;
  for (const ref of A.animRefs) {
    if (!ref.selector || ref.selector.includes('::')) continue;
    const first = ref.selector.split(',')[0].trim();
    let el = null;
    try { el = d.querySelector(first); } catch (e) {}
    if (el) { applied = { ref, el }; break; }
  }
  if (applied) {
    const decl = ruleDecl(w, applied.el, new RegExp('animation:\\s*' + applied.ref.name + '\\b'));
    check(applied.el.matches(applied.ref.selector.split(',')[0].trim()) && !!decl,
      `${file}: parsed rule declares "animation: ${applied.ref.name}" and matches a live element`,
      decl && decl.slice(0, 100));
  } else {
    check(A.animRefs.length > 0 && A.dangling.length === 0,
      `${file}: animation references exist and all resolve (selectors target pseudo/dynamic nodes)`,
      A.animRefs.length);
  }
  // page accent theme present (each page styles its own accent)
  check(A.transRefs.length >= 1, `${file}: declares transition rules (got ${A.transRefs.length})`, A.transRefs.length);
}

// =========================== 5) PROFILE WHEEL TRANSITION =====================
{
  // The wheel moved to the HOME page (Spin & Win card overlay) — verify the
  // rotation transition and circular shape on the live element there.
  const p = await loadPage('Home.html', { html: read('Home.html'), token: UTOK,
    user: { uid: reg.d.uid, email: `theme${ts}@test.local`, name: 'Theme Tester' }, waitMs: 3000 });
  const w = p.window, d = w.document;
  const wheel = d.getElementById('ep-spin-wheel');
  check(!!wheel, 'anim: Home spin wheel element exists (wheel overlay)');
  if (wheel) {
    const st = String(wheel.getAttribute('style') || '');
    check(/transition\s*:\s*transform/i.test(st) && /5s/.test(st),
      'anim: wheel live inline style declares transform 5s rotation transition', st.slice(0, 120));
    const cs = w.getComputedStyle(wheel);
    check(cs.borderRadius === '50%', 'theme: wheel circular shape computed', cs.borderRadius);
  }
}

// =========================== AGGREGATE ======================================
const totalKf = Object.values(pages).reduce((n, a) => n + a.keyframes.size, 0);
const totalDangling = Object.values(pages).reduce((n, a) => n + a.dangling.length, 0);
check(totalDangling === 0, 'aggregate: Home has zero dangling animation references', totalDangling);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
