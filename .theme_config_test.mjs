// ---------------------------------------------------------------------------
// BRAND THEME suite (U019/U043 completion) — REAL verification.
// Covers: public read with official-palette fallbacks, Main-Admin-only saves,
// #RRGGBB validation (no code execution path), persistence across re-reads,
// audit-ledger rows, reset-to-defaults, and LIVE application on a real page
// execution (jsdom) via the injected :root override + CSS var resolution.
// Runs against the isolated test DB through .e2e_env.mjs — NEVER the live DB.
// ---------------------------------------------------------------------------
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const HEX6 = /^#[0-9a-fA-F]{6}$/;

async function j(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  return { status: res.status, d };
}

// 1. Public read — official palette defaults, every value a valid hex, and the
//    derived rgb channel list must match the primary hex exactly.
{
  const r = await j('GET', '/api/brand-theme');
  check(r.status === 200 && r.d && r.d.success, 'public GET /api/brand-theme -> 200 success', r.status);
  const t = r.d && r.d.data || {};
  for (const k of ['primary', 'secondary', 'tertiary', 'panelAccent', 'panelHighlight']) {
    check(HEX6.test(String(t[k] || '')), 'theme key ' + k + ' is a #RRGGBB hex', t[k]);
  }
  const n = parseInt(String(t.primary || '').slice(1), 16);
  const want = ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255);
  check(t.primaryRgb === want, 'primaryRgb derived channels match primary hex', { got: t.primaryRgb, want });
}

// 2. An ordinary authenticated user must NOT be able to change the theme.
let userTok = null;
{
  const reg = await j('POST', '/api/auth/register', { email: `themecfg${ts}@test.local`, password: 'pass1234', name: 'Theme Cfg', phone: '9876543210' });
  userTok = reg.d && (reg.d.token || (reg.d.data && reg.d.data.token));
  check(!!userTok, 'register -> token for authz check', reg.status);
  const r = await j('POST', '/api/admin/brand-theme/save', { primary: '#000000' }, userTok);
  check(r.status === 403, 'normal user theme save -> 403', r.status);
}

// 3. Main Admin login (panel path used by the real Admin Panel).
let TOK = null;
{
  const r = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
  check(r.status === 200 && r.d && r.d.token, 'main admin panel-login -> token', r.status);
  TOK = r.d && r.d.token;
}

// 4. Validation first: junk must be rejected BEFORE any persistence.
{
  const r = await j('POST', '/api/admin/brand-theme/save', { primary: 'javascript:alert(1)' }, TOK);
  check(r.status === 400, 'non-hex theme value -> 400 rejected', r.status);
  const r2 = await j('POST', '/api/admin/brand-theme/save', { secondary: '#ZZZZZZ' }, TOK);
  check(r2.status === 400, 'malformed hex -> 400 rejected', r2.status);
}

// 5. Save a real custom theme, re-read it from a FRESH GET (persistence),
//    confirm the audit ledger recorded it, then verify a live page picks it up.
const CUSTOM = { primary: '#336699', secondary: '#AABBCC', tertiary: '#112233', panelAccent: '#00AAFF', panelHighlight: '#FF00AA' };
{
  const r = await j('POST', '/api/admin/brand-theme/save', CUSTOM, TOK);
  check(r.status === 200 && r.d && r.d.success, 'main admin theme save -> 200', r.status);
  check(r.d && r.d.data && r.d.data.primary === '#336699', 'save response echoes stored primary', r.d && r.d.data);

  const g = await j('GET', '/api/brand-theme');
  const t = g.d && g.d.data || {};
  // The server stores hex canonically lowercased — compare case-insensitively.
  const low = v => String(v || '').toLowerCase();
  check(low(t.primary) === '#336699' && low(t.secondary) === '#aabbcc' && low(t.tertiary) === '#112233'
    && low(t.panelAccent) === '#00aaff' && low(t.panelHighlight) === '#ff00aa',
    'fresh GET returns every persisted color (survives re-read)', t);
  const n = parseInt(String(t.primary || '').slice(1), 16);
  check(t.primaryRgb === ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255),
    'primaryRgb follows the CUSTOM primary (51,102,153)', t.primaryRgb);

  // audit row (sensitive admin action is logged, colors are not secrets)
  try {
    const db = await mysql.createConnection({ host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', database: process.env.DB_NAME || 'earningpay_test' });
    const [rows] = await db.query("SELECT admin_uid, metadata_json FROM admin_action_ledger_v2 WHERE action='brand_theme_updated' ORDER BY id DESC LIMIT 1");
    await db.end();
    check(!!rows[0] && !!rows[0].admin_uid, 'audit: brand_theme_updated row recorded with admin UID', rows[0] && { admin: rows[0].admin_uid, meta: String(rows[0].metadata_json || '').slice(0, 120) });
  } catch (e) { check(false, 'audit: brand_theme_updated row recorded', String(e.message || e)); }
}

// 6. LIVE page application: run the real Home.html and prove the injected
//    override carries the SAVED custom colors into :root custom properties.
{
  const p = await loadPage('Home.html', { html: fs.readFileSync(process.cwd() + '/EarningPay_6Files local host/Home.html', 'utf8'), token: userTok, user: { uid: 'U00000M', email: `themecfg${ts}@test.local`, name: 'Theme Cfg' }, waitMs: 3500 });
  const w = p.window, d = w.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Home parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const s = d.getElementById('ep-user-theme');
  check(!!s, 'theme loader injected <style id="ep-user-theme"> on Home', !!s);
  check(s && /--ep-primary:\s*#336699/i.test(s.textContent || ''), 'injected override carries SAVED primary #336699', s && s.textContent);
  const rootPrimary = w.getComputedStyle(d.documentElement).getPropertyValue('--ep-primary').trim();
  check(rootPrimary.toLowerCase() === '#336699', ':root resolves --ep-primary to the saved color (jsdom custom-prop read)', rootPrimary);
  // brand gold rules are var-wrapped with the official fallback intact
  const wrapCount = (fs.readFileSync(process.cwd() + '/EarningPay_6Files local host/Home.html', 'utf8').match(/var\(--ep-primary, #D4AF37\)/g) || []).length;
  check(wrapCount >= 50, 'Home brand rules use var(--ep-primary, #D4AF37) fallbacks (count)', wrapCount);
}

// 7. Reset to official defaults — persistence of the RESET too.
{
  const r = await j('POST', '/api/admin/brand-theme/reset', null, TOK);
  check(r.status === 200 && r.d && r.d.data && r.d.data.primary === '#D4AF37', 'reset -> official defaults in response', r.d && r.d.data);
  const g = await j('GET', '/api/brand-theme');
  const t = g.d && g.d.data || {};
  check(t.primary === '#D4AF37' && t.secondary === '#F3E5AB' && t.tertiary === '#996515',
    'fresh GET after reset returns official palette (reset persisted)', t);
  try {
    const db = await mysql.createConnection({ host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', database: process.env.DB_NAME || 'earningpay_test' });
    const [rows] = await db.query("SELECT admin_uid FROM admin_action_ledger_v2 WHERE action='brand_theme_reset' ORDER BY id DESC LIMIT 1");
    await db.end();
    check(!!rows[0] && !!rows[0].admin_uid, 'audit: brand_theme_reset row recorded', rows[0]);
  } catch (e) { check(false, 'audit: brand_theme_reset row recorded', String(e.message || e)); }
}

// 8. Every served user page carries the wiring (loader + var-wrapped rules).
for (const page of ['index.html', 'Login.html', 'Home.html', 'Product.html', 'Profile.html', 'Team.html']) {
  const html = fs.readFileSync(process.cwd() + '/EarningPay_6Files local host/' + page, 'utf8');
  check(html.includes("/api/brand-theme"), page + ': theme loader calls /api/brand-theme');
  check(/var\(--ep-primary, #[dD]4[aA][fF]37\)/.test(html), page + ': brand primary rules are var-wrapped with fallback');
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);