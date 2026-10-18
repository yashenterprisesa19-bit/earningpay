// ---------------------------------------------------------------------------
// GROWTH & ENGAGEMENT — Premium/VIP + Offers + Spin & Win — isolated E2E.
// Proves: admin-configurable plans/offers/wheel, Main-Admin-only mutations
// (support role + normal users rejected), user-facing reads, grant/revoke,
// idempotent grant, per-day spin limit + concurrent-spin safety, default-OFF
// spin, balance credit without touching deposit/commission columns, audit rows.
// Runs against earningpay_test on port 3999 — NEVER the live database.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `growth${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `Growth ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register user ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// ---------- setup: main admin + support admin + users ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login -> token', al.status);
const TOK = al.d.token;

const U1 = await registerUser('U1');   // premium + offers assertions
const SP1 = await registerUser('SP1'); // spin
const SP2 = await registerUser('SP2'); // concurrent spin

const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support Growth (test)', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
check(secLogin.status === 200 && !!secLogin.d.token, 'support admin panel-login -> token', secLogin.d);
const SECTOK = secLogin.d.token;

// Fresh state: this suite is global-feature based (plans/offers/segments), so
// rows from PREVIOUS runs of this suite are cleared in the TEST database only.
// The GET calls above/below lazily create the tables first.
await j('GET', '/api/premium/plans', null, U1.token);
await j('GET', '/api/offers', null, U1.token);
await j('GET', '/api/spin/state', null, SP1.token);
await db.query('DELETE FROM premium_plans');
await db.query('DELETE FROM premium_memberships');
await db.query('DELETE FROM offers');
await db.query('DELETE FROM spin_segments');
await db.query('DELETE FROM spin_history');
await db.query('UPDATE spin_settings SET enabled=0, locked=0, daily_limit=1 WHERE id=1');

// ===========================================================================
// PREMIUM / VIP
// ===========================================================================
let r = await j('GET', '/api/premium/plans', null, U1.token);
check(r.status === 200 && Array.isArray(r.d.data), 'user: GET /api/premium/plans -> 200 list', r.status);
r = await j('GET', '/api/premium/status', null, U1.token);
check(r.status === 200 && r.d.data && r.d.data.isPremium === false, 'user: no membership before grant', r.d.data);

// authorization first
r = await j('POST', '/api/admin/premium/plan/save', { name: 'Hacker Plan' }, U1.token);
check(r.status === 403, 'normal user: plan save -> 403', r.status);
r = await j('GET', '/api/admin/premium', null, U1.token);
check(r.status === 403, 'normal user: admin premium read -> 403', r.status);
r = await j('POST', '/api/admin/premium/plan/save', { name: 'Support Plan' }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: plan save -> 403 Main Admin', r.d);

// main admin creates a plan
r = await j('POST', '/api/admin/premium/plan/save',
  { name: 'Gold VIP', tier: 'gold', priceInr: 999, priceUsdt: 12, durationDays: 30, benefits: 'VIP badge + priority support' }, TOK);
check(r.status === 200 && !!r.d.id, 'main admin: create Gold VIP plan', r.d);
const PLAN_ID = r.d.id;

// validation
r = await j('POST', '/api/admin/premium/plan/save', { name: '', durationDays: 30 }, TOK);
check(r.status === 400, 'plan save: empty name -> 400', r.status);
r = await j('POST', '/api/admin/premium/plan/save', { name: 'X', durationDays: 5000 }, TOK);
check(r.status === 400, 'plan save: duration > 3650 -> 400', r.status);

r = await j('GET', '/api/premium/plans', null, U1.token);
check(r.status === 200 && r.d.data.some(p => p.name === 'Gold VIP'), 'user: active plan visible', r.d.data);

// grant + idempotency + audit
r = await j('POST', '/api/admin/premium/grant', { uid: U1.uid, planId: PLAN_ID, reason: 'owner promo', reference: 'g-1-' + ts }, TOK);
check(r.status === 200 && !!r.d.membershipId && r.d.planName === 'Gold VIP', 'main admin: grant membership', r.d);
r = await j('POST', '/api/admin/premium/grant', { uid: U1.uid, planId: PLAN_ID, reference: 'g-1-' + ts }, TOK);
check(r.status === 200 && r.d.replay === true, 'grant: same reference replays (no duplicate)', r.d);
{
  const rows = await all('SELECT * FROM premium_memberships WHERE uid=?', [U1.uid]);
  check(rows.length === 1, 'grant replay did NOT create a second membership row', rows.length);
}
r = await j('GET', '/api/premium/status', null, U1.token);
check(r.status === 200 && r.d.data.isPremium === true && r.d.data.membership.planName === 'Gold VIP'
  && Number(r.d.data.membership.daysLeft) >= 29,
  'user: premium status active (Gold VIP, ~30 days)', r.d.data);

{
  const lg = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='premium_grant' AND reference_id=?", ['g-1-' + ts]);
  check(!!lg && lg.admin_uid && lg.target_uid === U1.uid && !!lg.created_at,
    'audit: premium_grant records admin UID + target UID + timestamp', lg && { admin: lg.admin_uid, target: lg.target_uid, at: lg.created_at });
}

// grant errors
r = await j('POST', '/api/admin/premium/grant', { uid: 'NOPE' + ts, planId: PLAN_ID }, TOK);
check(r.status === 404, 'grant: unknown uid -> 404', r.status);
r = await j('POST', '/api/admin/premium/grant', { uid: U1.uid, planId: 999999 }, TOK);
check(r.status === 404, 'grant: unknown plan -> 404', r.status);
r = await j('POST', '/api/admin/premium/grant', { uid: U1.uid, planId: PLAN_ID }, SECTOK);
check(r.status === 403, 'support role: grant -> 403', r.status);

// revoke
r = await j('POST', '/api/admin/premium/revoke', { uid: U1.uid, reason: 'test revoke' }, TOK);
check(r.status === 200 && Number(r.d.revoked) === 1, 'main admin: revoke -> 1 revoked', r.d);
r = await j('GET', '/api/premium/status', null, U1.token);
check(r.status === 200 && r.d.data.isPremium === false, 'user: status inactive after revoke', r.d.data);
r = await j('POST', '/api/admin/premium/revoke', { uid: U1.uid }, TOK);
check(r.status === 404, 'revoke again -> 404 (nothing active)', r.status);
r = await j('POST', '/api/admin/premium/revoke', { uid: U1.uid }, SECTOK);
check(r.status === 403, 'support role: revoke -> 403', r.status);

// ===========================================================================
// OFFERS / PROMOTIONS
// ===========================================================================
r = await j('GET', '/api/offers', null, U1.token);
check(r.status === 200 && Array.isArray(r.d.data), 'user: GET /api/offers -> 200 list', r.status);
r = await j('POST', '/api/admin/offers/save', { title: 'Hacker offer' }, U1.token);
check(r.status === 403, 'normal user: offer save -> 403', r.status);
r = await j('POST', '/api/admin/offers/save', { title: 'Support offer' }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: offer save -> 403 Main Admin', r.d);

const now = Date.now();
r = await j('POST', '/api/admin/offers/save',
  { title: 'Diwali Bonus Offer', subtitle: 'Flat 10% extra on every INR package', badge: 'LIMITED',
    body: 'Offer sirf is week valid hai.', startsAt: now - 3600000, endsAt: now + 7 * 86400000, active: true }, TOK);
check(r.status === 200 && !!r.d.id, 'main admin: create offer', r.d);
const OFFER_ID = r.d.id;

r = await j('POST', '/api/admin/offers/save', { title: '', startsAt: now, endsAt: now + 1000 }, TOK);
check(r.status === 400, 'offer save: empty title -> 400', r.status);
r = await j('POST', '/api/admin/offers/save', { title: 'Bad window', startsAt: now + 5000, endsAt: now }, TOK);
check(r.status === 400, 'offer save: ends <= starts -> 400', r.status);

r = await j('GET', '/api/offers', null, U1.token);
check(r.status === 200 && r.d.data.some(o => o.title === 'Diwali Bonus Offer'), 'user: active in-window offer visible', r.d.data);

// expired + inactive offers stay hidden from users
r = await j('POST', '/api/admin/offers/save',
  { title: 'Expired Offer', startsAt: now - 7200000, endsAt: now - 3600000, active: true }, TOK);
const EXP_ID = r.d.id;
r = await j('POST', '/api/admin/offers/save',
  { title: 'Draft Offer', startsAt: now - 1000, endsAt: now + 86400000, active: false }, TOK);
const DRAFT_ID = r.d.id;
r = await j('GET', '/api/offers', null, U1.token);
const titles = (r.d.data || []).map(o => o.title);
check(titles.includes('Diwali Bonus Offer') && !titles.includes('Expired Offer') && !titles.includes('Draft Offer'),
  'user: only active + in-window offers shown', titles);

// panel read + support read (non-financial, mirrors notifications policy)
r = await j('GET', '/api/admin/offers', null, TOK);
check(r.status === 200 && r.d.data.some(o => o.title === 'Expired Offer'), 'panel: all offers incl. expired listed', r.d.status);
r = await j('GET', '/api/admin/offers', null, SECTOK);
check(r.status === 200, 'support role: offer READ allowed (non-financial, like notifications)', r.status);

// delete
r = await j('POST', '/api/admin/offers/delete', { id: OFFER_ID }, TOK);
check(r.status === 200 && Number(r.d.deleted) === 1, 'main admin: delete offer', r.d);
r = await j('GET', '/api/offers', null, U1.token);
check(!(r.d.data || []).some(o => o.title === 'Diwali Bonus Offer'), 'user: deleted offer gone', r.d.data);
r = await j('POST', '/api/admin/offers/delete', { id: OFFER_ID }, TOK);
check(r.status === 404, 'delete again -> 404', r.status);
r = await j('POST', '/api/admin/offers/delete', { id: EXP_ID }, SECTOK);
check(r.status === 403, 'support role: offer delete -> 403', r.status);
// cleanup drafts
await j('POST', '/api/admin/offers/delete', { id: EXP_ID }, TOK);
await j('POST', '/api/admin/offers/delete', { id: DRAFT_ID }, TOK);
{
  const lg = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='offer_saved' ORDER BY id DESC LIMIT 1");
  check(!!lg && lg.admin_uid && !!lg.created_at, 'audit: offer_saved row recorded', lg && { admin: lg.admin_uid });
}

// ===========================================================================
// SPIN & WIN — disabled by default
// ===========================================================================
r = await j('GET', '/api/spin/state', null, SP1.token);
check(r.status === 200 && r.d.data && r.d.data.enabled === false, 'user: spin state -> disabled by default', r.d.data);
r = await j('POST', '/api/spin/spin', null, SP1.token);
check(r.status === 403 && r.d.code === 'spin/disabled', 'user: spin while disabled -> 403 spin/disabled', r.d);
r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 1 }, TOK);
check(r.status === 400, 'admin: enabling with zero segments -> 400', r.d);
r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 1 }, SECTOK);
check(r.status === 403 && /Main Admin/i.test(r.d.error || ''), 'support role: spin settings -> 403 Main Admin', r.d);
r = await j('POST', '/api/admin/spin/segment/save', { label: 'Support seg', prizeInr: 1, weight: 1 }, SECTOK);
check(r.status === 403, 'support role: segment save -> 403', r.status);
r = await j('POST', '/api/admin/spin/segment/save', { label: '', prizeInr: 1, weight: 1 }, TOK);
check(r.status === 400, 'segment save: empty label -> 400', r.status);
r = await j('POST', '/api/admin/spin/segment/save', { label: 'Zero weight', prizeInr: 1, weight: 0 }, TOK);
check(r.status === 400, 'segment save: weight 0 -> 400', r.status);

r = await j('POST', '/api/admin/spin/segment/save', { label: '₹10 Cash', prizeInr: 10, weight: 7, color: '#20D6A3', sortOrder: 1 }, TOK);
check(r.status === 200 && !!r.d.id, 'admin: create prize segment (₹10, w=7)', r.d);
const SEG_A = r.d.id;
r = await j('POST', '/api/admin/spin/segment/save', { label: 'Try Again', prizeInr: 0, weight: 3, color: '#1677FF', sortOrder: 2 }, TOK);
check(r.status === 200 && !!r.d.id, 'admin: zero-prize segment (w=3)', r.d);
const SEG_B = r.d.id;

r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === true, 'admin: Spin & Win enabled (daily limit 1)', r.d);
r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 0 }, TOK);
check(r.status === 400, 'admin: dailyLimit 0 -> 400', r.status);
r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 99 }, TOK);
check(r.status === 400, 'admin: dailyLimit 99 -> 400', r.status);

r = await j('GET', '/api/spin/state', null, SP1.token);
check(r.status === 200 && r.d.data.enabled === true && r.d.data.remaining === 1 && r.d.data.segments.length === 2,
  'user: state enabled, 1 spin left, 2 segments', r.d.data);

// concurrent spin on a fresh user: row lock must allow exactly one
{
  const [s1, s2] = await Promise.all([
    j('POST', '/api/spin/spin', null, SP2.token),
    j('POST', '/api/spin/spin', null, SP2.token)
  ]);
  const ok = [s1, s2].filter(x => x.status === 200).length;
  const rows = await all('SELECT * FROM spin_history WHERE uid=?', [SP2.uid]);
  check(ok === 1 && rows.length === 1,
    'concurrent double-spin: exactly ONE succeeds, one history row', { ok, rows: rows.length, s1: s1.status, s2: s2.status });
  const sp2 = await one('SELECT `balance`, `totaldeposit`, `total_earning` FROM users WHERE uid=?', [SP2.uid]);
  const prize = rows.length ? Number(rows[0].prize_inr) : 0;
  check(Number(sp2.balance) === prize,
    'spin credited exactly the prize to balance (no extra money)', { balance: sp2.balance, prize });
  check(Number(sp2.totaldeposit) === 0 && Number(sp2.total_earning) === 0,
    'spin touched NO deposit/earning columns', sp2);
}

// daily limit for SP1
const before1 = await one('SELECT `balance` FROM users WHERE uid=?', [SP1.uid]);
r = await j('POST', '/api/spin/spin', null, SP1.token);
check(r.status === 200 && r.d.data && (r.d.data.segment.id === SEG_A || r.d.data.segment.id === SEG_B),
  'user: first spin succeeds with a configured segment', r.d.data);
const prize1 = r.d.data.segment.prizeInr;
{
  const hist = await one('SELECT * FROM spin_history WHERE uid=? ORDER BY id DESC LIMIT 1', [SP1.uid]);
  check(!!hist && String(hist.uid) === SP1.uid && Number(hist.prize_inr) === prize1 && !!hist.created_at && !!hist.spin_day,
    'history row: uid + day + prize + timestamp recorded', hist && { uid: hist.uid, day: String(hist.spin_day), prize: Number(hist.prize_inr) });
  const after1 = await one('SELECT `balance` FROM users WHERE uid=?', [SP1.uid]);
  check(Number(after1.balance) === Number(before1.balance) + prize1,
    'balance grew by exactly the prize', { before: before1.balance, after: after1.balance, prize1 });
}
r = await j('POST', '/api/spin/spin', null, SP1.token);
check(r.status === 429 && /Daily spin limit/i.test(r.d.error || ''), 'second spin same day -> 429 daily limit', r.d);

// admin panel read + history
r = await j('GET', '/api/admin/spin', null, TOK);
check(r.status === 200 && r.d.data.settings.enabled === true && r.d.data.segments.length >= 2
  && r.d.data.recent.length >= 2, 'panel: settings + segments + recent spins', r.d.data && { recent: r.d.data.recent.length });

// disable again -> spins refused
r = await j('POST', '/api/admin/spin/settings', { enabled: false, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === false, 'admin: spin disabled again', r.d);
r = await j('POST', '/api/spin/spin', null, SP1.token);
check(r.status === 403, 'user: spin after disable -> 403', r.status);

{
  const lg = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='spin_settings' ORDER BY id DESC LIMIT 1");
  check(!!lg && lg.admin_uid && !!lg.created_at, 'audit: spin_settings row recorded', lg && { admin: lg.admin_uid });
}

// ===========================================================================
// ADMIN PANEL UI — Growth & Engagement nav + tabs render and work for real
// ===========================================================================
console.log('--- admin_2.html Growth tabs (premium removed by owner / offers / spin) ---');
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const p = await loadPage('admin_2.html', { token: TOK, user: { uid: 'UM0001M' }, waitMs: 4500 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'panel parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));

doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(3000);
check(!!w.localStorage.getItem('earningpay_admin_token'), 'UI login stored token');
try { await w.fetchAllData(); } catch (e) { console.log('fetchAllData threw', e.message); }

// nav entries exist and open their tabs (Premium & VIP entry points were
// REMOVED from the Admin Panel at the owner's explicit request, 2026-10;
// the retained legacy backend under U036 must keep working via API.)
for (const tab of ['offers', 'spin']) {
  const nav = doc.getElementById('nav-' + tab);
  check(!!nav, 'nav item rendered: nav-' + tab, !!nav);
}
check(!doc.getElementById('nav-premium') && !doc.getElementById('tab-premium'),
  'premium nav + tab removed from the Admin Panel (owner request)',
  { nav: !!doc.getElementById('nav-premium'), tab: !!doc.getElementById('tab-premium') });
check(!doc.getElementById('pp-table-body') && !doc.getElementById('pm-table-body') && !doc.getElementById('pg-plan'),
  'premium plan/membership forms removed from the panel DOM',
  { pp: !!doc.getElementById('pp-table-body'), pm: !!doc.getElementById('pm-table-body'), pg: !!doc.getElementById('pg-plan') });

// grant must still work through the retained API so the Profile phase below
// sees an active membership (same endpoint the UI used)
r = await j('POST', '/api/admin/premium/grant',
  { uid: U1.uid, planId: PLAN_ID, reason: 'grant after panel UI removal', reference: 'g-ui-' + Date.now() }, TOK);
check(r.status === 200, 'premium grant still works via retained API (U036)', r.status);
r = await j('GET', '/api/premium/status', null, U1.token);
check(r.status === 200 && r.d.data.isPremium === true, 'premium active for the Profile phase', r.d.data);

// Offers tab: create an offer through the real form
try { w.switchTab('offers'); } catch (e) { console.log('switchTab offers threw', e.message); }
await waitMs(800);
check(!doc.getElementById('tab-offers').classList.contains('hidden'), 'offers tab opens');
doc.getElementById('of-title').value = 'UI Offer Flash';
doc.getElementById('of-subtitle').value = 'Created from the panel form';
doc.getElementById('of-start').value = new Date(Date.now() - 3600000).toISOString().slice(0, 16);
doc.getElementById('of-end').value = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
try { await w.saveOffer(); } catch (e) { console.log('saveOffer threw', e.message); }
await waitMs(900);
r = await j('GET', '/api/offers', null, U1.token);
check(r.status === 200 && (r.d.data || []).some(o => o.title === 'UI Offer Flash'),
  'offer created via UI is visible to users', (r.d.data || []).map(o => o.title));
check(doc.getElementById('of-table-body').innerHTML.includes('UI Offer Flash'), 'offers table shows the new row');

// Spin tab: settings + segments + history render from API data
try { w.switchTab('spin'); } catch (e) { console.log('switchTab spin threw', e.message); }
await waitMs(800);
check(!doc.getElementById('tab-spin').classList.contains('hidden'), 'spin tab opens');
const sgBody = doc.getElementById('sg-table-body').innerHTML;
check(sgBody.includes('₹10 Cash') && sgBody.includes('Try Again'), 'segments table renders both wheel segments', sgBody.slice(0, 160));
check(doc.getElementById('sp-enabled').checked === false, 'settings show spin DISABLED again (final API state)');
const shBody = doc.getElementById('sh-table-body').innerHTML;
check(shBody.includes(SP1.uid) || shBody.includes(SP2.uid), 'spin history table renders recorded spins', shBody.slice(0, 160));
check(!(p.pageErrors || []).some(e => /TypeError|Cannot read/.test(e)), 'no runtime errors in Growth tabs', (p.pageErrors || []).slice(0, 2));

// cleanup UI-created offer so the suite stays repeatable
{
  const rows = await all('SELECT id FROM offers WHERE title=?', ['UI Offer Flash']);
  for (const row of rows) await j('POST', '/api/admin/offers/delete', { id: row.id }, TOK);
}

// ===========================================================================
// Profile.html USER SURFACE — Premium status, Offers, Spin wheel (real page)
// ===========================================================================
console.log('--- Profile.html user surface (premium menu REMOVED at owner request, spin removed) ---');
const profHtml = fs.readFileSync(process.cwd() + '/EarningPay_6Files local host/Profile.html', 'utf8');

// An offer that the Profile Promotion modal must render
r = await j('POST', '/api/admin/offers/save',
  { title: 'Profile Offer Fest', subtitle: 'Shown inside the Promotion modal', badge: 'HOT',
    startsAt: Date.now() - 3600000, endsAt: Date.now() + 86400000, active: true }, TOK);
check(r.status === 200 && !!r.d.id, 'profile phase: offer created for UI rendering', r.d);
const PROF_OFFER_ID = r.d.id;

// --- load 1: premium + offers as U1 (premium granted via panel UI above) ---
const pp = await loadPage('Profile.html', { html: profHtml, token: U1.token,
  user: { uid: U1.uid, email: U1.email, name: 'Growth U1' }, waitMs: 3500 });
const pw = pp.window, pd = pw.document;
check(!(pp.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Profile.html parses with no SyntaxError', (pp.pageErrors || []).slice(0, 1));
// Owner request 2026-10: the "Premium & VIP" Profile menu option (and its
// modal) is REMOVED. The Promotion modal and every other menu must remain.
check(!pd.getElementById('premiumModal') && !!pd.getElementById('offerList') && !pd.getElementById('spinModal'),
  'Profile: Premium modal REMOVED (owner request), offer list present, spin still absent');
check(!pd.body.textContent.includes('Premium & VIP') && !pd.body.textContent.includes('Spin & Win'),
  'Profile: "Premium & VIP" completely absent from the page, Spin & Win still absent',
  { premium: pd.body.textContent.includes('Premium & VIP'), spin: pd.body.textContent.includes('Spin & Win') });
const menuLabels = Array.from(pd.querySelectorAll('.menu-grid .menu-item')).map(el => ((el.querySelector('.menu-left span') || {}).textContent || '').trim());
for (const keep of ['Promotion', 'Set Nickname', 'Add Bank Account', 'Add UPI ID', 'Add USDT', 'Payment History', 'Withdrawal History', 'Change Password', 'Support Tickets', 'Terms & Privacy']) {
  check(menuLabels.includes(keep), 'Profile: preserved menu item still present: ' + keep, menuLabels);
}
check(!menuLabels.some(l => /premium/i.test(l)), 'Profile: NO premium-labelled menu entry remains in the grid', menuLabels);
check(!profHtml.includes('Premium & VIP') && !profHtml.includes("openModal('premiumModal')"),
  'Profile.html source: no "Premium & VIP" markup or premiumModal opener remains');
check(profHtml.includes('requestAgentApplication'), 'Profile: agent application (Program) entry preserved');

r = await j('GET', '/api/premium/status', null, U1.token);
check(r.status === 200 && r.d.data.isPremium === true,
  'premium status API still works after the Profile UI removal (retained backend U036)', r.d.data);

try { await pw.loadOffers(); } catch (e) { console.log('loadOffers threw', e.message); }
await waitMs(600);
check((pd.getElementById('offerList').innerHTML || '').includes('Profile Offer Fest'),
  'promotion modal: live offer rendered for the user', (pd.getElementById('offerList').innerHTML || '').slice(0, 120));

// Premium & VIP must STAY REMOVED regardless of Spin & Win ON/OFF (independent features)
r = await j('POST', '/api/admin/spin/settings', { enabled: true, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === true, 'profile phase: spin enabled for independence check', r.d);
const pp2 = await loadPage('Profile.html', { html: profHtml, token: U1.token,
  user: { uid: U1.uid, email: U1.email, name: 'Growth U1' }, waitMs: 3000 });
const pd2 = pp2.window.document;
check(!pd2.getElementById('premiumModal') && !pd2.body.textContent.includes('Premium & VIP') && !pd2.getElementById('spinModal'),
  'profile phase: Premium & VIP stays REMOVED after reload even while Spin is enabled (spin lives on Home only)',
  { modal: !!pd2.getElementById('premiumModal'), text: pd2.body.textContent.includes('Premium & VIP') });
r = await j('POST', '/api/admin/spin/settings', { enabled: false, dailyLimit: 1 }, TOK);
check(r.status === 200 && r.d.enabled === false, 'profile phase: spin disabled again (suite leaves the feature off)', r.d);

// cleanup: offer created for this phase
await j('POST', '/api/admin/offers/delete', { id: PROF_OFFER_ID }, TOK);

// ===========================================================================
// ISOLATION — new features never mutated business columns of a user
// ===========================================================================
{
  const u1 = await one('SELECT `totaldeposit`, `balance`, `referred_by`, `activation_status`, `total_earning` FROM users WHERE uid=?', [U1.uid]);
  check(Number(u1.totaldeposit) === 0 && Number(u1.balance) === 0 && Number(u1.total_earning) === 0
    && u1.activation_status === 'inactive' && u1.referred_by == null,
    'premium/offer flows never touched deposit/balance/earning/referral/activation columns', u1);
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
