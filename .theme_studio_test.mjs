// ---------------------------------------------------------------------------
// THEME STUDIO regression (P2) + RuPayX safety wiring.
// Real checks only: API round-trips against the isolated test server, and the
// executed pages' injected <style> / live DOM (gallery cards, preview modal).
//   - 100+ complete presets (18 hex color keys each, all distinct + WCAG AA)
//     and 100+ REAL animation effects (validated catalog, distinct CSS)
//   - preset & animation save -> persistence -> website loader reflects it
//   - Admin Panel Theme Studio: gallery renders 6 themes; Preview is LOCAL
//     (zero save-POSTs while previewing); custom palette grid + anim controls
//   - RuPayX: token is write-only in settings; payout-status cannot succeed
//     without saved credentials (no fake success).
// Runs against earningpay_test (see .e2e_env.mjs) — NEVER the live database.
// ---------------------------------------------------------------------------
import fs from 'fs';
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';

const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const HEX6 = /^#[0-9a-fA-F]{6}$/;
const COLOR_KEYS = ['primary', 'secondary', 'tertiary', 'bg', 'surface', 'card', 'text', 'textMuted', 'textSoft', 'border', 'success', 'warning', 'error', 'gradientFrom', 'gradientTo', 'glow', 'panelAccent', 'panelHighlight'];
const PRESET_IDS = ['midnight-navy', 'luxury-gold', 'royal-purple', 'emerald-elite', 'graphite-silver', 'burgundy-luxe'];

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// ---------------------------------------------------------------------------
// 1. Public theme payload: 100+ complete, coordinated design systems
//    (distinct palettes, WCAG AA contrast) + 100+ real animation effects.
// ---------------------------------------------------------------------------
{
  const r = await j('GET', '/api/brand-theme');
  check(r.status === 200 && r.d && r.d.success, 'GET /api/brand-theme -> 200 success', r.status);
  const t = (r.d && r.d.data) || {};
  const presets = t.presets || [];
  check(presets.length >= 100, '100+ complete theme presets served', presets.length);
  check(PRESET_IDS.every(id => presets.some(p => p.id === id)), 'all six original preset ids still present', presets.map(p => p.id));
  const cats = new Set(presets.map(p => p.category));
  check(['dark', 'light', 'luxury', 'business', 'modern'].every(c => cats.has(c)),
    'premium/dark/light/luxury/business/modern styles all available', [...cats]);
  const lum = hex => { const n = parseInt(String(hex).slice(1), 16); const f = x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }; return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255); };
  const contrast = (a, b) => { const l1 = Math.max(lum(a), lum(b)), l2 = Math.min(lum(a), lum(b)); return (l1 + 0.05) / (l2 + 0.05); };
  const seenIds = new Set(), seenNames = new Set(), seenPairs = new Set();
  let dupPair = null, lowContrast = null;
  for (const p of presets) {
    const bad = COLOR_KEYS.filter(k => !HEX6.test(String(p.colors && p.colors[k] || '')));
    check(bad.length === 0, `preset "${p.id}" defines all 18 colors as #RRGGBB`, bad);
    check(!!p.name && !!p.description, `preset "${p.id}" has name + description`, p.id);
    seenIds.add(p.id); seenNames.add(p.name);
    const pair = String(p.colors.bg) + '|' + String(p.colors.primary);
    if (seenPairs.has(pair)) dupPair = dupPair || p.id;
    seenPairs.add(pair);
    const cr = contrast(String(p.colors.text), String(p.colors.bg));
    if (cr < 4.5) lowContrast = lowContrast || { id: p.id, ratio: cr.toFixed(2) };
  }
  check(seenIds.size === presets.length, 'preset ids are unique (no fake duplicates)', seenIds.size + '/' + presets.length);
  check(seenNames.size === presets.length, 'preset names are unique (no fake duplicates)', seenNames.size + '/' + presets.length);
  check(dupPair === null, 'every theme has a DISTINCT palette (no duplicate bg+primary pairs)', dupPair);
  check(lowContrast === null, 'every theme body text meets WCAG AA contrast (>=4.5) on its background', lowContrast);
  const anims = t.animationPresets || [];
  check(anims.length >= 100, '100+ animation effects served', anims.length);
  check(new Set(anims.map(a => a.id)).size === anims.length, 'animation effect ids are unique', new Set(anims.map(a => a.id)).size);
  check(new Set(anims.map(a => a.name)).size === anims.length, 'animation effect names are unique', new Set(anims.map(a => a.name)).size);
  const aCats = new Set(anims.map(a => a.category));
  check(['entrance', 'page', 'card', 'hover', 'button', 'nav', 'dialog', 'loading', 'feedback', 'gradient', 'text'].every(c => aCats.has(c)),
    'effects cover cards, buttons, nav, page, dialogs and loading states', [...aCats]);
  const normBodies = new Set();
  let badFx = null, dangling = null;
  for (const a of anims) {
    const css = String(a.css || '');
    const kf = [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map(m => m[1]);
    const refs = [...css.matchAll(/animation:\s*([\w-]+)/g)].map(m => m[1]);
    const hasTransition = /transition[:\s]/.test(css);
    if (!css || (kf.length === 0 && !hasTransition)) badFx = badFx || { id: a.id, why: 'no keyframes and no transition' };
    if (refs.some(r => !kf.includes(r))) dangling = dangling || { id: a.id, refs, kf };
    const body = css.replace(/@keyframes\s+[\w-]+/g, '@keyframes FX').replace(/epFx_[\w]+/g, 'FX').replace(/\s+/g, ' ').trim();
    normBodies.add(body);
  }
  check(badFx === null, 'every effect produces real CSS (keyframes or a transition spec)', badFx);
  check(dangling === null, 'every animation-name reference resolves to a declared keyframe (no dead effects)', dangling);
  check(normBodies.size >= anims.length, 'effects are genuinely distinct (no duplicated CSS bodies)', normBodies.size + '/' + anims.length);
  const a = t.animDefaults || {};
  check(['enabled', 'intensity', 'speed', 'cardHover', 'buttonHover', 'pageTransitions', 'glow', 'navTransitions'].every(k => a[k] !== undefined),
    'animDefaults declares all 8 animation settings', a);
  check(t.defaults && t.defaults.primary === '#D4AF37', 'official EarningPay palette is the default', t.defaults && t.defaults.primary);
}

// ---------------------------------------------------------------------------
// 2. Authz + save/persist/reset round-trips (main admin vs normal user).
// ---------------------------------------------------------------------------
const email = `studio${ts}@test.local`;
const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Studio User', phone: '9876500111' });
const userTok = reg.d && reg.d.token;
check(!!userTok, 'register -> token', reg.status);

let adminTok = null;
if (ADMIN_CREDS.email && ADMIN_CREDS.password) {
  const lr = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
  adminTok = lr.d && lr.d.token;
  check(!!adminTok, 'main admin panel-login -> token', lr.status);
} else {
  console.log('SKIP  no admin test credentials — save/reset rows skipped');
}

if (adminTok) {
  let r = await j('POST', '/api/admin/brand-theme/save', { preset: 'emerald-elite' }, userTok);
  check(r.status === 403, 'normal user studio save -> 403', r.status);

  r = await j('POST', '/api/admin/brand-theme/save', { preset: 'does-not-exist' }, adminTok);
  check(r.status === 400, 'unknown preset -> 400 (server validation)', r.status);

  r = await j('POST', '/api/admin/brand-theme/save', { animations: { intensity: 'chaotic' } }, adminTok);
  check(r.status === 400, 'invalid animation intensity -> 400', r.status);

  r = await j('POST', '/api/admin/brand-theme/save', { preset: 'emerald-elite', animations: { enabled: false, intensity: 'subtle', speed: 'fast', effects: ['card-hover-lift', 'spin-smooth', 'toast-rise'] } }, adminTok);
  check(r.status === 200 && r.d.data.preset === 'emerald-elite', 'save preset + animations -> 200', { status: r.status, data: r.d.data && { preset: r.d.data.preset, enabled: r.d.data.animations && r.d.data.animations.enabled } });
  check(String(r.d.data.bg).toUpperCase() === '#0D1210' && String(r.d.data.primary).toUpperCase() === '#10B981',
    'saving preset swaps the WHOLE palette (bg + primary)', { bg: r.d.data.bg, primary: r.d.data.primary });
  check(r.d.data.animations && r.d.data.animations.enabled === false && r.d.data.animations.speed === 'fast',
    'animation settings stored alongside preset', r.d.data.animations);
  check(r.d.data.animations && Array.isArray(r.d.data.animations.effects) && r.d.data.animations.effects.length === 3,
    'saved animation effect ids stored', r.d.data.animations && r.d.data.animations.effects);
  check(String(r.d.data.effectsCss || '').includes('epFx_card_hover_lift'),
    'server assembles effectsCss from the ACTIVE effects', String(r.d.data.effectsCss || '').slice(0, 90));

  r = await j('POST', '/api/admin/brand-theme/save', { animations: { effects: ['not-a-real-effect'] } }, adminTok);
  check(r.status === 400, 'unknown animation effect id -> 400 (server-side catalog validation)', { status: r.status, error: r.d.error });

  const again = await j('GET', '/api/brand-theme');
  check(again.d.data.preset === 'emerald-elite' && again.d.data.animations.enabled === false,
    'settings persist across reads (refresh simulation)', { preset: again.d.data.preset, enabled: again.d.data.animations.enabled });
  check(Array.isArray(again.d.data.animations.effects) && again.d.data.animations.effects.length === 3
    && /epFx_spin_smooth/.test(String(again.d.data.effectsCss || '')),
    'effects + assembled effectsCss persist across reads', again.d.data.animations.effects);
}

// ---------------------------------------------------------------------------
// 3. Website reflects the saved preset + animation settings (executed page).
// ---------------------------------------------------------------------------
if (adminTok) {
  const p = await loadPage('Home.html', { waitMs: 4500, stripImports: true });
  const w = p.window;
  check((p.pageErrors || []).length === 0, 'Home: no page errors with studio theme', (p.pageErrors || []).slice(0, 1));
  const s = w.document.getElementById('ep-user-theme');
  check(!!s, 'Home: theme loader injected #ep-user-theme', !!s);
  const css = (s && s.textContent) || '';
  check(/--ep-bg:\s*#0D1210/i.test(css), 'Home loader carries preset full palette (--ep-bg)', css.slice(0, 160));
  check(/--ep-card:\s*#18221E/i.test(css), 'Home loader carries preset card surface (--ep-card)', css.slice(0, 160));
  check(/background-color:\s*#0D1210\s*!important/i.test(css), 'Home body follows preset page background', css.slice(0, 320));
  check(/animation-duration:\s*\.001s!important/.test(css) && /prefers-reduced-motion:\s*reduce/.test(css),
    'Home loader applies saved (disabled) animations AND reduced-motion guard', css.slice(-260));
  check(/epFx_card_hover_lift/.test(css), 'Home loader carries the active Animation-Studio effects (effectsCss)', (css.match(/epFx_[a-z_]+/g) || []).slice(0, 4));
  check(/--ep-fx-mult:/.test(css), 'Home loader sets --ep-fx-mult (speed x intensity scaling)', (css.match(/--ep-fx-mult:[^;]*/) || [])[0]);
  p.dom.window.close();
} else {
  console.log('SKIP  website loader reflection checks (no admin session)');
}

// ---------------------------------------------------------------------------
// 4. Admin Panel Theme Studio: visible, 6 cards, local-only preview.
// ---------------------------------------------------------------------------
{
  const p = await loadPage('admin_2.html', { waitMs: 4500, stripImports: true });
  const w = p.window, doc = w.document;
  check((p.pageErrors || []).length === 0, 'admin: no page errors', (p.pageErrors || []).slice(0, 1));
  check(!!doc.getElementById('nav-theme-studio'), 'nav: "Theme Studio" entry present', null);
  check(!!doc.getElementById('tab-theme-studio'), 'tab: Theme Studio section present', null);
  check(typeof w.epLoadThemeStudio === 'function', 'epLoadThemeStudio defined', typeof w.epLoadThemeStudio);
  check(!!doc.getElementById('ts-anim-enabled') && !!doc.getElementById('ts-anim-intensity') && !!doc.getElementById('ts-anim-speed'),
    'Animation Settings controls present (checkboxes + intensity + speed)', null);
  check(!!doc.getElementById('ts-custom-grid') && !!doc.getElementById('ts-gallery'), 'gallery + custom palette containers present', null);

  // Spy on network so "Preview must not touch the live theme" is provable.
  const calls = [];
  const origFetch = w.fetch;
  if (typeof origFetch === 'function') {
    w.fetch = function (u, o) { calls.push({ url: String(u), method: (o && o.method) || 'GET' }); return origFetch.call(this, u, o); };
  }

  await w.epLoadThemeStudio();
  await waitMs(1500);
  const cards = doc.querySelectorAll('#ts-gallery > div');
  check(cards.length >= 100, 'gallery renders all 100+ theme cards', cards.length);
  check(!doc.getElementById('brand-theme-card'), 'duplicate Theme & Appearance card removed from System Controls', null);
  const active = (doc.getElementById('ts-active-name') || {}).textContent || '';
  check(active === 'Emerald Elite', 'active theme name shown after save', active);
  const previewBtns = doc.querySelectorAll('#ts-gallery button');
  check(previewBtns.length >= 200, 'every 100+ card has Preview + Apply buttons', previewBtns.length);
  const customInputs = doc.querySelectorAll('#ts-custom-grid input[type="color"]');
  check(customInputs.length === 18, 'custom palette exposes all 18 color pickers', customInputs.length);
  const animBox = doc.getElementById('ts-anim-enabled');
  check(animBox && animBox.checked === false, 'animation control reflects SAVED state (Enable animations OFF)', animBox && animBox.checked);

  w.epStudioPreview('luxury-gold');
  await waitMs(300);
  const modal = doc.getElementById('ts-preview-modal');
  check(!!modal && !modal.classList.contains('hidden'), 'preview opens a realistic sample modal', null);
  check(!!modal && /EARNINGPAY/.test(modal.innerHTML) && /Total Balance/.test(modal.innerHTML),
    'preview sample renders a realistic EarningPay interface (nav + balance + actions)', null);
  // Animation Library: real rows + stage-scoped local preview.
  check(doc.querySelectorAll('#ts-chips button').length === 6,
    'theme category filter chips rendered (All + 5 styles)', doc.querySelectorAll('#ts-chips button').length);
  const fxRows = doc.querySelectorAll('#ts-fx-list label');
  check(fxRows.length >= 100, 'Animation Library renders 100+ searchable effect rows', fxRows.length);
  check(/effects/.test((doc.getElementById('ts-fx-count') || {}).textContent || ''),
    'effect counter shows catalog + active counts', (doc.getElementById('ts-fx-count') || {}).textContent);
  w.epStudioPreviewFx('spin-smooth');
  await waitMs(200);
  const fxPrev = doc.getElementById('ep-fx-preview');
  check(!!fxPrev && /epFx_spin_smooth/.test(fxPrev.textContent || ''), 'effect preview injects its real keyframes', fxPrev && String(fxPrev.textContent || '').slice(0, 90));
  check(!!fxPrev && /#ts-fx-stage\s*\[class\*=/.test(fxPrev.textContent || ''), 'effect preview is SCOPED to the sample stage only (live site untouched)', fxPrev && String(fxPrev.textContent || '').slice(-150));
  const search = doc.getElementById('ts-search');
  search.value = 'Luxury Gold';
  w.epTsFilter();
  await waitMs(100);
  const visibleCards = Array.from(doc.querySelectorAll('#ts-gallery > div')).filter(el => !el.classList.contains('hidden'));
  check(visibleCards.length === 1, 'theme search filters the 100+ gallery down to the match', visibleCards.length);
  search.value = '';
  w.epTsFilter();
  const saveCalls = calls.filter(c => /brand-theme\/save/.test(c.url) && /POST/i.test(c.method || ''));
  check(saveCalls.length === 0, 'preview (theme + effect) made ZERO save/POST calls (live site unchanged)', saveCalls);
  if (origFetch) w.fetch = origFetch;

  check(!doc.getElementById('ts-compare-btn').disabled === false, 'Compare starts disabled until 2 themes are checked', doc.getElementById('ts-compare-btn').disabled);
  p.dom.window.close();
}

// ---------------------------------------------------------------------------
// 5. RuPayX safety: write-only token, and payout-status never "succeeds"
//    without configured credentials.
// ---------------------------------------------------------------------------
if (adminTok) {
  const s = await j('GET', '/api/admin/rupayx/settings', null, adminTok);
  check(s.status === 200 && s.d && s.d.data, 'admin RuPayX settings readable', s.status);
  const raw = JSON.stringify(s.d && s.d.data);
  check(!/"apiToken"\s*:/.test(raw) && !/"token"\s*:/.test(raw), 'RuPayX token never serialized to the panel (write-only)', raw.slice(0, 200));
  const tokenSet = !!(s.d.data && s.d.data.apiTokenSet);
  const ps = await j('GET', '/api/admin/rupayx/payout-status?payout_id=TEST_NO_MONEY', null, adminTok);
  if (!tokenSet) {
    check(ps.status !== 200 && /disabled/i.test(ps.d.error || ''), 'payout-status without credentials -> clear error, never a fake 200', { status: ps.status, error: ps.d.error });
  } else {
    check(ps.status !== 200, 'payout-status for unknown payout id -> not 200', ps.status);
  }
} else {
  console.log('SKIP  RuPayX safety checks (no admin session)');
}

// ---------------------------------------------------------------------------
// 6. Leave the test DB on the official palette (reset round-trip).
// ---------------------------------------------------------------------------
if (adminTok) {
  const r = await j('POST', '/api/admin/brand-theme/reset', {}, adminTok);
  check(r.status === 200 && r.d.data && r.d.data.primary === '#D4AF37' && r.d.data.preset === 'official',
    'reset -> official EarningPay palette restored', r.d.data && { preset: r.d.data.preset, primary: r.d.data.primary });
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
