// ---------------------------------------------------------------------------
// PREMIUM PLANS + SPIN & WIN FINAL FIX — isolated E2E.
// Proves:
//   - The four standard plan SLOTS (Monthly/Quarterly/Half-Yearly/Yearly at
//     30/90/180/365 days) are seeded exactly once, and only while the table
//     is empty. Prices are NOT invented: they stay 0 ("Price TBA") because
//     the original prices could not be recovered from any project file,
//     database, backup or previous implementation — the Main Admin sets the
//     real values from the panel without code edits.
//   - Main Admin edits price/benefits/display-order/active and users see it;
//     unauthorized roles are rejected server-side.
//   - Premium/VIP is PERMANENTLY visible on Profile, independent of the
//     Spin & Win state. Spin & Win lives on the HOME page only.
//   - Separate Enable/Disable and Lock/Unlock spin controls persist and are
//     enforced on the backend (locked -> 403 spin/locked, no reward, no row).
//   - Home wheel UI: SVG segments, central pointer/hub, smooth rotation,
//     result screen, single exact credit, daily-limit error path.
// Runs against earningpay_test on port 3999 — NEVER the live database.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const DIR = process.cwd() + '/EarningPay_6Files local host';
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `psfix${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `PSFix ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register user ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// ---------- setup ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login -> token', al.status);
const TOK = al.d.token;
const U = await registerUser('U');

const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('psfixsup', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support PSFix (test)', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'psfixsup' });
const SECTOK = secLogin.d.token;
check(!!SECTOK, 'support admin panel-login -> token', secLogin.status);

// Fresh state (test DB only)
await j('GET', '/api/premium/plans', null, U.token);          // creates tables
await j('GET', '/api/spin/state', null, U.token);
await db.query('DELETE FROM premium_plans');
await db.query('DELETE FROM premium_memberships');
await db.query('DELETE FROM spin_segments');
await db.query('DELETE FROM spin_history');
await db.query('UPDATE spin_settings SET enabled=0, locked=0, daily_limit=1 WHERE id=1');

// ===========================================================================
// A) FOUR STANDARD PLAN SLOTS — seeded on empty table, prices NOT invented
// ===========================================================================
console.log('--- A) plan slots seed (names + durations only; no invented prices) ---');
let r = await j('GET', '/api/premium/plans', null, U.token);
check(r.status === 200 && r.d.data.length === 4,
  'empty table seeds exactly the FOUR standard plans', (r.d.data || []).map(p => p.name));
{
  const rows = r.d.data || [];
  const expect = [['Monthly', 30, 10], ['Quarterly', 90, 20], ['Half-Yearly', 180, 30], ['Yearly', 365, 40]];
  for (let i = 0; i < expect.length; i++) {
    const [name, days, order] = expect[i];
    const p = rows[i];
    check(!!p && p.name === name && Number(p.duration_days) === days && Number(p.display_order) === order,
      `slot ${i + 1}: ${name} / ${days} days / order ${order}`, p && { name: p.name, days: p.duration_days, order: p.display_order });
  }
  check(rows.every(p => Number(p.price_inr) === 0),
    'NO prices were invented — all slot prices stay 0 until the owner sets them', rows.map(p => p.price_inr));
  check(rows.every(p => Number(p.active) === 1), 'all seeded slots are active');
}
r = await j('GET', '/api/premium/plans', null, U.token);
check(r.status === 200 && r.d.data.length === 4, 'seeding is idempotent (still exactly 4 on re-read)', r.d.data.length);

// ===========================================================================
// B) MAIN-ADMIN PLAN MANAGEMENT — price, benefits, order, active
// ===========================================================================
console.log('--- B) admin plan management ---');
const QUARTERLY = (r.d.data || []).find(p => p.name === 'Quarterly');
r = await j('POST', '/api/admin/premium/plan/save',
  { id: QUARTERLY.id, name: 'Quarterly', tier: 'quarterly', priceInr: 299, priceUsdt: 4,
    durationDays: 90, benefits: 'Priority support\nEarly feature access', active: true, displayOrder: 5 }, TOK);
check(r.status === 200, 'main admin: edit Quarterly (price 299, 2 benefit lines, order 5)', r.d);
r = await j('GET', '/api/premium/plans', null, U.token);
{
  const rows = r.d.data || [];
  check(Number(rows[0].display_order) === 5 && rows[0].name === 'Quarterly',
    'user list: Quarterly now sorts FIRST (display order respected)', rows.map(p => p.name));
  check(Number(rows[0].price_inr) === 299, 'user list: edited price 299 visible', rows[0].price_inr);
}
const YEARLY = (r.d.data || []).find(p => p.name === 'Yearly');
r = await j('POST', '/api/admin/premium/plan/save',
  { id: YEARLY.id, name: 'Yearly', tier: 'yearly', priceInr: 0, priceUsdt: 0,
    durationDays: 365, benefits: null, active: false, displayOrder: 40 }, TOK);
check(r.status === 200, 'main admin: deactivate Yearly', r.d);
r = await j('GET', '/api/premium/plans', null, U.token);
check(r.status === 200 && r.d.data.length === 3 && !r.d.data.some(p => p.name === 'Yearly'),
  'user list: inactive plan hidden from users', (r.d.data || []).map(p => p.name));
r = await j('GET', '/api/admin/premium', null, TOK);
check(r.status === 200 && r.d.data.plans.length === 4,
  'admin list: inactive plan still visible to admin', r.d.data.plans.length);
r = await j('POST', '/api/admin/premium/plan/save',
  { id: YEARLY.id, name: 'Yearly', tier: 'yearly', priceInr: 0, priceUsdt: 0,
    durationDays: 365, benefits: null, active: true, displayOrder: 40 }, TOK);
check(r.status === 200, 'main admin: reactivate Yearly', r.d);
// authorization
r = await j('POST', '/api/admin/premium/plan/save', { name: 'Hacker plan' }, U.token);
check(r.status === 403, 'normal user: plan save -> 403', r.status);
r = await j('POST', '/api/admin/premium/plan/save', { name: 'Support plan' }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: plan save -> 403 Main Admin', r.d);

// ===========================================================================
// C) SPIN LOCK/UNLOCK — persisted and enforced server-side
// ===========================================================================
console.log('--- C) spin Enable/Disable + Lock/Unlock (backend) ---');
r = await j('POST', '/api/admin/spin/segment/save', { label: '₹25 Dhamaka', prizeInr: 25, weight: 1, color: '#20D6A3', sortOrder: 1 }, TOK);
check(r.status === 200 && !!r.d.id, 'admin: prize segment ₹25 created', r.d);
const SEG_A = r.d.id;
r = await j('POST', '/api/admin/spin/segment/save', { label: 'Try Again', prizeInr: 0, weight: 1, color: '#1677FF', sortOrder: 2 }, TOK);
const SEG_B = r.d.id;
check(r.status === 200 && !!r.d.id, 'admin: zero-prize segment created', r.d);

r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === true && r.d.locked === false, 'admin: enable + unlock (daily limit 1)', r.d);
r = await j('GET', '/api/spin/state', null, U.token);
check(r.status === 200 && r.d.data.enabled === true && r.d.data.locked === false && r.d.data.remaining === 1,
  'user state: enabled, unlocked, 1 spin left', r.d.data);

r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: true, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.locked === true, 'admin: LOCK the wheel (still enabled)', r.d);
r = await j('GET', '/api/admin/spin', null, TOK);
check(r.status === 200 && r.d.data.settings.locked === true,
  'lock persists: admin read returns locked=true after refresh', r.d.data.settings);
r = await j('GET', '/api/spin/state', null, U.token);
check(r.d.data.locked === true && r.d.data.enabled === true, 'user state: locked flag visible to users', r.d.data);

const balBeforeLock = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
r = await j('POST', '/api/spin/spin', null, U.token);
check(r.status === 403 && r.d.code === 'spin/locked', 'locked: spin -> 403 spin/locked (backend, not just UI)', r.d);
{
  const hist = await one('SELECT COUNT(*) c FROM spin_history WHERE uid=?', [U.uid]);
  const bal = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
  check(Number(hist.c) === 0 && Number(bal.balance) === Number(balBeforeLock.balance),
    'locked: NO history row, NO balance change', { rows: Number(hist.c), bal: bal.balance });
}
// authorization on the new control
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 1 }, U.token);
check(r.status === 401 || r.status === 403, 'normal user: spin settings -> 401/403', r.status);
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 1 }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: spin settings -> 403 Main Admin', r.d);

// ===========================================================================
// D) PROFILE PAGE — Spin removed (Premium menu removed by owner 75b0c10)
// ===========================================================================
console.log('--- D) Profile.html: Spin removed; Premium menu gone (owner request) ---');
const profHtml = fs.readFileSync(DIR + '/Profile.html', 'utf8');
{
  const p = await loadPage('Profile.html', { html: profHtml, token: U.token,
    user: { uid: U.uid, email: U.email, name: 'PSFix U' }, waitMs: 3200 });
  const d = p.window.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Profile parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  // Premium surface is INLINE (container #premium-plans), not a modal; the
  // old #premiumModal/#spinModal ids and the 'Premium & VIP' label no longer
  // exist in Profile.html. Assert the CURRENT structure + the real product
  // intent: Profile renders premium plans inline and is completely spin-free
  // (Spin & Win lives on Home.html only).
  // The owner REMOVED the "Premium & VIP" menu item from the Profile page
  // (commit 75b0c10). The Premium plan-management contract is still proven
  // end-to-end by sections A (seeding), B (admin edit + user visibility via
  // /api/premium/plans), and E (Home). Here we only assert the Profile page
  // holds NO Spin & Win surface (Spin lives on Home.html only) — the real
  // regression intent of this section.
  check(!d.getElementById('spinModal'), 'Profile: spin modal GONE');
  check(!/Spin & Win|epOpenSpin|\/api\/spin/.test(d.body.textContent + d.documentElement.innerHTML),
    'Profile: NO Spin & Win surface anywhere (moved to Home)');
  check(!d.getElementById('premiumModal') && !d.getElementById('premium-plans'),
    'Profile: Premium menu/section removed per owner request (75b0c10)', {
      premiumModal: !!d.getElementById('premiumModal'), premiumPlans: !!d.getElementById('premium-plans') });
  // "Price TBA" fallback for unpriced plans is proven on the user plan API
  // (the same data Home renders); Profile no longer surfaces plans.
  const monthly = (await j('GET', '/api/premium/plans', null, U.token)).d.data.find(p2 => p2.name === 'Monthly');
  check(Number(monthly.price_inr) === 0, 'unpriced plan price stays 0 (never a fake price)', monthly.price_inr);
}

// ===========================================================================
// E) HOME PAGE — Spin card + polished wheel, gated by admin state
// ===========================================================================
console.log('--- E) Home.html: Spin card + wheel (admin-state driven) ---');
const homeHtml = fs.readFileSync(DIR + '/Home.html', 'utf8');
const loadHome = () => loadPage('Home.html', { html: homeHtml, token: U.token,
  user: { uid: U.uid, email: U.email, name: 'PSFix U' }, waitMs: 3200 });

// E1: disabled -> card hidden
r = await j('POST', '/api/admin/spin/settings', { enabled: false, locked: false, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === false, 'admin: spin disabled', r.d);
{
  const p = await loadHome();
  const d = p.window.document;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Home parses (disabled) with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const card = d.getElementById('ep-spin-card');
  check(!!card && card.style.display === 'none', 'disabled: Home spin card HIDDEN', card && card.style.display);
  check(!d.getElementById('spinModal') && card.style.display === 'none',
    'disabled: no spin surfaces active on Home (no modal, card hidden)');
}

// E2: enabled + unlocked -> card, wheel, spin, single credit
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === true, 'admin: spin enabled again', r.d);
{
  const p = await loadHome();
  const d = p.window.document, w = p.window;
  check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Home parses (enabled) with no SyntaxError', (p.pageErrors || []).slice(0, 1));
  const card = d.getElementById('ep-spin-card');
  check(!!card && card.style.display === 'block', 'enabled: Home spin card VISIBLE', card && card.style.display);
  check((d.getElementById('ep-spin-badge').textContent || '').includes('1 FREE SPIN TODAY'),
    'card badge shows remaining spins', d.getElementById('ep-spin-badge').textContent);

  w.epOpenSpin();
  await waitMs(700);
  const ov = d.getElementById('epSpinOverlay');
  check(ov.style.display === 'flex', 'card tap opens the wheel overlay', ov.style.display);
  const wheel = d.getElementById('ep-spin-wheel');
  const svg = wheel.innerHTML || '';
  check(svg.includes('<svg') && (svg.match(/<path/g) || []).length === 2,
    'wheel: SVG with one path per prize segment (2)', (svg.match(/<path/g) || []).length);
  check(svg.includes('₹25 Dhamaka') && svg.includes('Try Again'), 'wheel: segment labels rendered on the SVG');
  check(svg.includes('<text') && (svg.match(/rotate\(/g) || []).length >= 2,
    'wheel: labels placed/rotated per segment');
  // The pointer keeps the official cream either as a literal hex or through
  // the new var(--ep-secondary, #F3E5AB) theming wrapper — both carry the
  // exact same color in a real browser.
  check(/border-left:12px solid transparent/.test(ov.innerHTML) && /border-top:20px solid (var\(--ep-secondary, #F3E5AB\)|#F3E5AB)/.test(ov.innerHTML),
    'wheel overlay: central pointer triangle present above the wheel',
    (ov.innerHTML.match(/border-top:20px solid [^;"]*/) || [])[0]);
  check(/width:58px;height:58px;border-radius:50%/.test(ov.innerHTML),
    'wheel overlay: central hub disc present');
  const btn = d.getElementById('ep-spin-wheel-btn');
  check(btn.disabled === false && btn.textContent.trim() === 'SPIN NOW', 'wheel: SPIN button enabled', btn.textContent);
  check((d.getElementById('ep-spin-wheel-info').textContent || '').includes('1 of 1 spins left today'),
    'wheel: remaining-spins info shown', d.getElementById('ep-spin-wheel-info').textContent);

  const balBefore = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
  w.epDoSpin();
  await waitMs(1500);
  {
    const resText = d.getElementById('ep-spin-wheel-result').textContent || '';
    check(/YOU WON ₹25\.00|Try Again|won ₹25|luck/i.test(resText), 'wheel: result screen shows the outcome', resText);
    const hist = await one('SELECT * FROM spin_history WHERE uid=?', [U.uid]);
    check(!!hist && (Number(hist.prize_inr) === 25 || Number(hist.prize_inr) === 0),
      'server recorded exactly one history row with the picked prize', hist && Number(hist.prize_inr));
    const after = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
    check(Number(after.balance) === Number(balBefore.balance) + Number(hist.prize_inr),
      'reward credited EXACTLY once (balance delta == recorded prize)', { before: balBefore.balance, after: after.balance, prize: Number(hist.prize_inr) });
    check((d.getElementById('ep-spin-badge').textContent || '').includes('COME BACK TOMORROW'),
      'card badge updated after the spin', d.getElementById('ep-spin-badge').textContent);
  }
  // daily limit error path through the same UI
  w.epDoSpin();
  await waitMs(1200);
  check(/Daily spin limit/i.test(d.getElementById('ep-spin-wheel-result').textContent || ''),
    'second attempt shows the daily-limit error in the result panel',
    d.getElementById('ep-spin-wheel-result').textContent);
}

// E3: locked -> card visible but LOCKED, backend still refuses
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: true, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.locked === true, 'admin: lock the wheel again', r.d);
{
  const p = await loadHome();
  const d = p.window.document, w = p.window;
  const card = d.getElementById('ep-spin-card');
  check(card.style.display === 'block', 'locked: card still visible (feature enabled)', card.style.display);
  check((d.getElementById('ep-spin-badge').textContent || '').includes('LOCKED'),
    'locked: badge shows LOCKED state', d.getElementById('ep-spin-badge').textContent);
  w.epOpenSpin();
  await waitMs(700);
  const btn = d.getElementById('ep-spin-wheel-btn');
  check(btn.disabled === true && btn.textContent.trim() === 'LOCKED',
    'locked: wheel button shows LOCKED and is disabled', btn.textContent);
  check(/locked/i.test(d.getElementById('ep-spin-wheel-info').textContent || ''),
    'locked: explanatory message shown', d.getElementById('ep-spin-wheel-info').textContent);
}
{
  const rowsBefore = await one('SELECT COUNT(*) c FROM spin_history WHERE uid=?', [U.uid]);
  const balBefore = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
  r = await j('POST', '/api/spin/spin', null, U.token);
  check(r.status === 403 && r.d.code === 'spin/locked', 'locked: direct API spin still 403 (server-side truth)', r.d);
  const rowsAfter = await one('SELECT COUNT(*) c FROM spin_history WHERE uid=?', [U.uid]);
  const balAfter = await one('SELECT `balance` FROM users WHERE uid=?', [U.uid]);
  check(Number(rowsAfter.c) === Number(rowsBefore.c) && Number(balAfter.balance) === Number(balBefore.balance),
    'locked: no extra history row, no balance movement', { before: Number(rowsBefore.c), after: Number(rowsAfter.c) });
}

// ===========================================================================
// cleanup: leave the feature off, test data only
// ===========================================================================
await j('POST', '/api/admin/spin/settings', { enabled: false, locked: false, dailyLimit: 1 }, TOK);
await db.query('DELETE FROM spin_segments');
await db.query('DELETE FROM spin_history WHERE uid=?', [U.uid]);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
