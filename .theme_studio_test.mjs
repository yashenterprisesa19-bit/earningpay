// ---------------------------------------------------------------------------
// THEME STUDIO regression (P2) + RuPayX safety wiring.
// Real checks only: API round-trips against the isolated test server, and the
// executed pages' injected <style> / live DOM (gallery cards, preview modal).
//   - 6 complete presets (18 hex color keys each) + animation schema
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
// 1. Public theme payload: 6 complete, coordinated design systems.
// ---------------------------------------------------------------------------
{
  const r = await j('GET', '/api/brand-theme');
  check(r.status === 200 && r.d && r.d.success, 'GET /api/brand-theme -> 200 success', r.status);
  const t = (r.d && r.d.data) || {};
  const presets = t.presets || [];
  check(presets.length === 6, '6 complete theme presets served', presets.length);
  check(PRESET_IDS.every(id => presets.some(p => p.id === id)), 'all six required preset ids present', presets.map(p => p.id));
  for (const p of presets) {
    const bad = COLOR_KEYS.filter(k => !HEX6.test(String(p.colors && p.colors[k] || '')));
    check(bad.length === 0, `preset "${p.id}" defines all 18 colors as #RRGGBB`, bad);
    check(!!p.name && !!p.description, `preset "${p.id}" has name + description`, p.id);
  }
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

  r = await j('POST', '/api/admin/brand-theme/save', { preset: 'emerald-elite', animations: { enabled: false, intensity: 'subtle', speed: 'fast' } }, adminTok);
  check(r.status === 200 && r.d.data.preset === 'emerald-elite', 'save preset + animations -> 200', { status: r.status, data: r.d.data && { preset: r.d.data.preset, enabled: r.d.data.animations && r.d.data.animations.enabled } });
  check(String(r.d.data.bg).toUpperCase() === '#0D1210' && String(r.d.data.primary).toUpperCase() === '#10B981',
    'saving preset swaps the WHOLE palette (bg + primary)', { bg: r.d.data.bg, primary: r.d.data.primary });
  check(r.d.data.animations && r.d.data.animations.enabled === false && r.d.data.animations.speed === 'fast',
    'animation settings stored alongside preset', r.d.data.animations);

  const again = await j('GET', '/api/brand-theme');
  check(again.d.data.preset === 'emerald-elite' && again.d.data.animations.enabled === false,
    'settings persist across reads (refresh simulation)', { preset: again.d.data.preset, enabled: again.d.data.animations.enabled });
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
  check(cards.length === 6, 'gallery renders all 6 theme cards', cards.length);
  const active = (doc.getElementById('ts-active-name') || {}).textContent || '';
  check(active === 'Emerald Elite', 'active theme name shown after save', active);
  const previewBtns = doc.querySelectorAll('#ts-gallery button');
  check(previewBtns.length >= 12, 'every card has Preview + Apply buttons', previewBtns.length);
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
  const saveCalls = calls.filter(c => /brand-theme\/save/.test(c.url) && /POST/i.test(c.method || ''));
  check(saveCalls.length === 0, 'preview made ZERO save/POST calls (live site unchanged)', saveCalls);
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
