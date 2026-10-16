// ---------------------------------------------------------------------------
// 8-LANGUAGE SWITCHING SYSTEM — screen-level verification (EarningPay admin).
// Loads the real admin panel in jsdom against the live preview/test server and
// asserts for every language: sidebar/dashboard/table translation, dir/RTL,
// native labels in the switcher, per-admin persistence across a fresh load,
// zero network traffic during a switch, role/token/data integrity, dynamic
// (MutationObserver) translation, alert translation, and an on-screen
// hardcoded-string sweep (0 dictionary strings left untranslated).
// Isolated test DB (earningpay_test @3999) — never live. No writes of any kind.
// ---------------------------------------------------------------------------
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 'FETCH_FAIL', d: { error: String(e && e.message) } }; }
}

// Visible text = every text node EXCEPT inside <script>/<style>. The panel's
// inline scripts embed the whole translation dictionary, so raw
// body.textContent would "find" any translated string in the source literal.
function visText(win) {
  const it = win.document.createTreeWalker(win.document.body, 4 /* SHOW_TEXT */);
  let out = '', n;
  while ((n = it.nextNode())) {
    const par = n.parentElement;
    if (!par || par.tagName === 'SCRIPT' || par.tagName === 'STYLE') continue;
    out += ' ' + n.nodeValue;
  }
  return out;
}

// ===========================================================================
// SESSION + LOAD
// ===========================================================================
const al = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(al.status === 200 && !!al.d.token, 'main admin login', al.d);
const T = al.d.token;

const p = await loadPage('admin_2.html', { token: T, user: { uid: 'UM0001M' }, waitMs: 4500 });
const w = p.window;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'panel parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));

// ===========================================================================
// ENGINE + SWITCHER STRUCTURE
// ===========================================================================
check(typeof w.epSetLang === 'function' && typeof w.epGetLang === 'function', 'i18n engine exposed (epSetLang/epGetLang)');
check(w.epGetLang() === 'en', 'default language English when no preference stored', w.epGetLang());
check(!!w.EP_I18N && w.EP_I18N.srcCount >= 480, 'central dictionary rows >= 480', w.EP_I18N && w.EP_I18N.srcCount);
for (const id of ['ja', 'zh-CN', 'zh-HK', 'ne', 'ar']) {
  const n = w.EP_I18N.dict[id] ? Object.keys(w.EP_I18N.dict[id]).length : 0;
  check(n >= 481, `dict[${id}] complete (${n}/481)`, n);
}
const hingN = w.EP_I18N.dict.hinglish ? Object.keys(w.EP_I18N.dict.hinglish).length : 0;
check(hingN >= 300, `dict[hinglish] populated (${hingN} — remaining keys are already-Hinglish sources)`, hingN);
const dzN = w.EP_I18N.dict.dz ? Object.keys(w.EP_I18N.dict.dz).length : 0;
check(dzN === 0, `dz: zero fabricated entries — safe English fallback per no-invention rule (documented blocker)`, dzN);

const sel = w.document.getElementById('ep-lang-select');
check(!!sel, 'language switcher exists in the Main Dashboard header');
check(sel && sel.options.length === 8, 'exactly 8 language options', sel && sel.options.length);
const optVals = sel ? Array.from(sel.options).map(o => o.value) : [];
check(JSON.stringify(optVals) === JSON.stringify(['en', 'hinglish', 'ja', 'zh-CN', 'zh-HK', 'ne', 'dz', 'ar']),
  'option values exact (8 required languages)', optVals);
const optText = sel ? Array.from(sel.options).map(o => o.textContent.trim()) : [];
for (const label of ['English', 'Hinglish', '日本語', '简体中文', '繁體中文（香港）', 'नेपाली', 'རྫོང་ཁ', 'العربية']) {
  check(optText.includes(label), `native label visible: ${label}`, optText);
}
check(w.document.documentElement.getAttribute('lang') === 'en' && w.document.documentElement.getAttribute('dir') === 'ltr',
  'html lang/dir = en/ltr by default');

// Select-driven switch (the actual UI path an admin uses)
sel.value = 'zh-CN';
sel.dispatchEvent(new w.Event('change', { bubbles: true }));
check(w.epGetLang() === 'zh-CN', 'select change event switches language (real UI path)', w.epGetLang());
w.epSetLang('en');

// ===========================================================================
// BASELINE CAPTURES (English originals + integrity anchors)
// ===========================================================================
function findExact(doc, text) {
  for (const el of doc.querySelectorAll('#admin-nav-scroll span, #main-content h2 span, #main-content h2, #main-content p')) {
    if (!el.children.length && el.textContent.replace(/\s+/g, ' ').trim() === text) return el;
  }
  return null;
}
const navDash = findExact(w.document, '📊 Dashboard');
const headOv = findExact(w.document, 'Overview');
const statLabel = findExact(w.document, 'Total Users');
check(!!navDash, 'sidebar nav item found (📊 Dashboard)');
check(!!headOv && !!statLabel, 'dashboard heading + stat label found');
const statUsers = w.document.getElementById('stat-users');
const statUsersVal = statUsers ? statUsers.textContent : '';
check(/^\s*\d[\d,.]*\s*$/.test(statUsersVal), 'numeric stat captured (digits only)', statUsersVal);
const authBefore = w.localStorage.getItem('earningpay_local_auth');
const roleBefore = w.localStorage.getItem('earningpay_admin_role');
let netCount = 0;
const netLog = [];
const origFetch = w.fetch;
try {
  w.fetch = function (input, init) {
    netCount++;
    netLog.push(((init && init.method) || 'GET').toUpperCase() + ' ' + String((input && input.url) || input));
    return origFetch.call(w, input, init);
  };
} catch (e) {}

// ===========================================================================
// PER-LANGUAGE SWITCH — sidebar, dashboard heading, stat labels, RTL, data
// ===========================================================================
const cases = [
  { id: 'hinglish', nav: '📊 Dashboard', head: 'Overview', probe: 'Kul Users', dir: 'ltr', script: null },
  { id: 'ja', nav: '📊 ダッシュボード', head: '概要', probe: '総ユーザー数', dir: 'ltr', script: /[\u3040-\u30FF]/ },
  { id: 'zh-CN', nav: '📊 仪表盘', head: '概览', probe: '用户总数', dir: 'ltr', script: /[\u4E00-\u9FFF]/ },
  { id: 'zh-HK', nav: '📊 儀表板', head: '總覽', probe: '用戶總數', dir: 'ltr', script: /[\u4E00-\u9FFF]/ },
  { id: 'ne', nav: '📊 ड्यासबोर्ड', head: 'अवलोकन', probe: 'कुल प्रयोगकर्ता', dir: 'ltr', script: /[\u0900-\u097F]/ },
  { id: 'dz', nav: '📊 Dashboard', head: 'Overview', probe: 'Total Users', dir: 'ltr', script: null, fallback: true },
  { id: 'ar', nav: '📊 لوحة التحكم', head: 'نظرة عامة', probe: 'إجمالي المستخدمين', dir: 'rtl', script: /[\u0600-\u06FF]/ }
];
for (const c of cases) {
  const n0 = netCount; // sync window: no awaits → timers cannot interleave
  const r = w.epSetLang(c.id);
  const n1 = netCount;
  check(r === c.id && w.epGetLang() === c.id, `${c.id}: epSetLang applies immediately (no reload)`, w.epGetLang());
  check(w.document.documentElement.getAttribute('dir') === c.dir, `${c.id}: dir=${c.dir}`, w.document.documentElement.getAttribute('dir'));
  check(w.document.documentElement.getAttribute('data-ep-lang') === c.id, `${c.id}: data-ep-lang marker`);
  check(navDash.textContent.replace(/\s+/g, ' ').trim() === c.nav, `${c.id}: sidebar nav translated`, navDash.textContent);
  check(headOv.textContent.trim() === c.head, `${c.id}: dashboard heading translated`, headOv.textContent);
  check(statLabel.textContent.trim() === c.probe, `${c.id}: stat label translated`, statLabel.textContent);
  check((statUsers.textContent || '') === statUsersVal, `${c.id}: numeric stat value unchanged (${statUsersVal.trim()})`, statUsers.textContent);
  check(!visText(w).includes('undefined'), `${c.id}: no "undefined"/blank keys in visible UI`);
  check(sel.value === c.id, `${c.id}: switcher shows current language`, sel.value);
  check(w.localStorage.getItem('ep_lang:UM0001M') === c.id, `${c.id}: persisted for this admin (ep_lang:UM0001M)`, w.localStorage.getItem('ep_lang:UM0001M'));
  check(n1 === n0, `${c.id}: ZERO network requests during language switch`);
  check(w.localStorage.getItem('earningpay_local_auth') === authBefore, `${c.id}: session/auth storage untouched`);
  check(w.localStorage.getItem('earningpay_admin_role') === roleBefore, `${c.id}: admin role storage untouched`);
  if (c.script) check(c.script.test(visText(w)), `${c.id}: script characters render in visible UI`);
  if (c.id === 'ar') {
    check(w.document.documentElement.dir === 'rtl', 'ar: RIGHT-TO-LEFT active');
    check(!!w.document.getElementById('admin-sidebar') && !!w.document.getElementById('main-content'),
      'ar: layout structure preserved (sidebar + main content present)');
    check(!!w.document.getElementById('ep-lang-select'), 'ar: language switcher still reachable in RTL');
  }
  if (c.fallback) {
    check(navDash.textContent.includes('Dashboard'), 'dz: safe English fallback (no blank, no undefined — documented blocker: no verified Dzongkha source)');
  }
}

// ===========================================================================
// DYNAMIC CONTENT — MutationObserver must translate post-switch renderings
// ===========================================================================
w.epSetLang('ja');
const dyn = w.document.createElement('div');
dyn.textContent = 'Pending';
w.document.body.appendChild(dyn);
const dynInp = w.document.createElement('input');
dynInp.placeholder = 'Enter Password';
w.document.body.appendChild(dynInp);
await waitMs(150); // observer debounce is 30ms
check(dyn.textContent === '保留', 'observer: dynamically inserted node translated (Pending → 保留)', dyn.textContent);
check(dynInp.getAttribute('placeholder') === 'パスワードを入力', 'observer: dynamic placeholder translated', dynInp.getAttribute('placeholder'));
dyn.remove(); dynInp.remove();

// ===========================================================================
// ALERT / ERROR MESSAGE TRANSLATION (runtime strings)
// ===========================================================================
const a0 = p.alerts.length;
w.alert('Galat User ID ya Password!');
check(p.alerts[p.alerts.length - 1] === '正しいユーザーIDかパスワードではありません！',
  'ja: alert message translated exactly', p.alerts[p.alerts.length - 1]);
w.alert('Save failed: network down');
check(String(p.alerts[p.alerts.length - 1]).includes('保存失敗'),
  'ja: composed alert translated by key ("Save failed:" → 保存失敗:)', p.alerts[p.alerts.length - 1]);
w.epSetLang('en');
w.alert('Save failed: network down');
check(p.alerts[p.alerts.length - 1] === 'Save failed: network down', 'en: alert passes through untranslated (unchanged behavior)', p.alerts[p.alerts.length - 1]);
check(p.alerts.length === a0 + 3, 'alert count unchanged (no swallowed alerts)', p.alerts.length - a0);

// ===========================================================================
// SCREEN-LEVEL: real screens beyond the dashboard (ja, zh-CN, ar)
// ===========================================================================
const screenProbes = [
  {
    id: 'ja',
    users: '🔍 入金なしユーザーのみ表示',
    sys: 'INRゲートウェイ (RuPayX)',
    navBtn: '🎛️ システムコントロール'
  },
  {
    id: 'zh-CN',
    users: '🔍 仅显示无充值用户',
    sys: 'INR网关 (RuPayX)',
    navBtn: '🎛️ 系统控制'
  },
  {
    id: 'ar',
    users: '🔍 إظهار المستخدمين بدون إيداع فقط',
    sys: 'بوابة INR (RuPayX)',
    navBtn: '🎛️ ضوابط النظام'
  }
];
for (const s of screenProbes) {
  w.epSetLang(s.id);
  w.switchTab('users');
  await waitMs(400);
  check(visText(w).includes(s.users), `${s.id}: User Management screen translated`, s.users);
  w.switchTab('system-controls');
  await waitMs(1000); // nav click must still load the RuPayX card (regression guard)
  check(visText(w).includes(s.sys), `${s.id}: System Controls screen translated (RuPayX heading)`, s.sys);
  check(visText(w).includes(s.navBtn), `${s.id}: sidebar nav label translated`, s.navBtn);
  const card = w.document.getElementById('sc-rupayx');
  check(card && card.innerHTML !== 'Loading…', `${s.id}: RuPayX card still loads via nav click after language switch`, card && card.innerHTML.slice(0, 60));
}

// ===========================================================================
// HARDCODED-STRING SWEEP — every visible dictionary string must translate
// ===========================================================================
function collectVisibleKeys(win, dict) {
  const out = new Set();
  const it = win.document.createTreeWalker(win.document.body, 4 /* SHOW_TEXT */);
  let n;
  while ((n = it.nextNode())) {
    const par = n.parentElement;
    if (!par || par.tagName === 'SCRIPT' || par.tagName === 'STYLE') continue;
    const t = n.nodeValue.replace(/\s+/g, ' ').trim();
    if (t && dict[t] && dict[t] !== t) out.add(t);
  }
  for (const el of win.document.querySelectorAll('[placeholder],[title],[aria-label]')) {
    for (const a of ['placeholder', 'title', 'aria-label']) {
      const v = el.getAttribute(a);
      if (v && dict[v] && dict[v] !== v) out.add(v);
    }
  }
  return out;
}
for (const lang of ['hinglish', 'ja', 'zh-CN', 'zh-HK', 'ne', 'ar']) {
  w.epSetLang('en');
  const enKeys = collectVisibleKeys(w, w.EP_I18N.dict[lang]);
  w.epSetLang(lang);
  const stillKeys = collectVisibleKeys(w, w.EP_I18N.dict[lang]);
  const left = [...stillKeys];
  check(enKeys.size > 0, `sweep[${lang}]: ${enKeys.size} translatable strings visible on screen`, enKeys.size);
  check(left.length === 0, `sweep[${lang}]: 0 visible strings left untranslated`, left.slice(0, 12));
}

// ===========================================================================
// RESTORE ENGLISH — exact restoration of originals
// ===========================================================================
w.epSetLang('en');
check(navDash.textContent.replace(/\s+/g, ' ').trim() === '📊 Dashboard', 'restore en: sidebar nav exact original');
check(headOv.textContent.trim() === 'Overview', 'restore en: heading exact original', headOv.textContent);
check(statLabel.textContent.trim() === 'Total Users', 'restore en: stat label exact original', statLabel.textContent);
const smartPh = w.document.getElementById('ep-smart-search').getAttribute('placeholder');
check(smartPh === '🔍 Smart search — UID, naam, email, phone…', 'restore en: placeholder exact original', smartPh);
check(w.document.documentElement.dir === 'ltr' && w.document.documentElement.getAttribute('lang') === 'en', 'restore en: ltr back');
check(w.localStorage.getItem('ep_lang:UM0001M') === 'en', 'restore en: persisted');

// Per-admin independence: another admin's preference must not be touched
w.localStorage.setItem('ep_lang:OTHERADMIN', 'ar');
w.epSetLang('ja');
check(w.localStorage.getItem('ep_lang:OTHERADMIN') === 'ar' && w.localStorage.getItem('ep_lang:UM0001M') === 'ja',
  'preferences are independent per administrator',
  { other: w.localStorage.getItem('ep_lang:OTHERADMIN'), mine: w.localStorage.getItem('ep_lang:UM0001M') });
w.localStorage.removeItem('ep_lang:OTHERADMIN');
w.epSetLang('en');

// Every switch above asserted a zero-fetch SYNCHRONOUS window (netCount n0→n1
// with no awaits in between), which is the causality proof for "a language
// switch itself performs no requests". Any late background fetches must also
// be GET-only data refreshes — a switch may never trigger a mutation call.
check(netLog.every(u => u.startsWith('GET ')),
  `every network request during the run was a read-only GET (${netCount} total)`, netLog.filter(u => !u.startsWith('GET ')).slice(0, 6));
const switchEndpoints = netLog.filter(u => /payment|withdraw|deposit|commission|salary|purchase/i.test(u));
check(switchEndpoints.length === 0, `no financial endpoints called during the language phase`, switchEndpoints);
check(!(p.pageErrors || []).some(e => /undefined is not|Cannot read|TypeError/.test(e)),
  'no runtime errors from the i18n engine', (p.pageErrors || []).slice(0, 2));

// ===========================================================================
// PERSISTENCE ACROSS FULL RELOAD — fresh page, no manual call, language on
// ===========================================================================
const p2 = await loadPage('admin_2.html', {
  token: T, user: { uid: 'UM0001M' }, waitMs: 4000,
  onWindow: win => {
    win.localStorage.setItem('earningpay_admin_uid', 'UM0001M');
    win.localStorage.setItem('ep_lang:UM0001M', 'ne');
  }
});
const w2 = p2.window;
check(!(p2.pageErrors || []).some(e => /SyntaxError/.test(e)), 'reloaded panel parses', (p2.pageErrors || []).slice(0, 1));
check(w2.epGetLang() === 'ne', 'persistence: Nepali restored on fresh load without any call', w2.epGetLang());
const nav2 = findExact(w2.document, '📊 ड्यासबोर्ड') || findExact(w2.document, '📊 Dashboard');
check(nav2 && nav2.textContent.replace(/\s+/g, ' ').trim() === '📊 ड्यासबोर्ड',
  'persistence: sidebar renders Nepali after reload', nav2 && nav2.textContent);
check(w2.document.documentElement.getAttribute('lang') === 'ne', 'persistence: html lang=ne after reload');
check(w2.localStorage.getItem('ep_lang:UM0001M') === 'ne', 'persistence: stored value still ne (not overwritten by boot)');

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
