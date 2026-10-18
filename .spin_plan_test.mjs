// ---------------------------------------------------------------------------
// SPIN & WIN — OWNER-PLANNED 5-STEP SEQUENCE — isolated E2E.
// Runs against earningpay_test @3999 — NEVER the live database.
// Proves, on the real backend:
//   1. The sequence is server-enforced: spin 1 awards exactly slot A,
//      spin 2 exactly slot B, then the wheel returns to weighted-random.
//   2. Every spin is traceable (spin_history.source = planned/random).
//   3. Validation: unknown slot id -> 400; DISABLED slot id -> 400.
//   4. Permissions: support role cannot change the sequence (403).
//   5. Lock still wins: a locked wheel cannot spin even with plan remaining.
//   6. Exactly-once crediting: balance grows by exactly the sum of prizes.
//   7. Saving a new sequence resets the consumed counter (owner control).
//   8. Global settings are restored afterwards (other suites stay green).
//   9. FIX: a plan-only save (the admin panel's "Save Sequence" control) is
//      a PARTIAL update — it preserves enabled/locked/dailyLimit exactly,
//      instead of silently resetting the wheel to disabled/unlocked/limit 1.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());
const one = async (q, p = []) => { const [r] = await db.query(q, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, d: { error: String(e && e.message || e) } }; }
}

// ---------------- setup ----------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login', al.status);
const TOK = al.d.token;

// Snapshot global spin state so this suite is a good citizen.
let r = await j('GET', '/api/admin/spin', null, TOK);
check(r.status === 200, 'spin admin state readable', r.status);
const priorSettings = r.d.data.settings;

// Two dedicated test slots (labels unique to this run).
const mkSlot = async (label, prize, weight) => {
  const s = await j('POST', '/api/admin/spin/segment/save', { label, prizeInr: prize, weight, color: '#AA33FF', active: true, sortOrder: 90 }, TOK);
  check(s.status === 200 && !!s.d.id, 'create slot "' + label + '"', s.d);
  return s.d.id;
};
const SLOT_A = await mkSlot('PLAN-A ' + ts, 11, 1);
const SLOT_B = await mkSlot('PLAN-B ' + ts, 22, 1);
const SLOT_C = await mkSlot('PLAN-C ' + ts, 33, 1);

// Enable + generous daily limit for the test user flow.
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 5 }, TOK);
check(r.status === 200 && r.d.enabled === true, 'spin enabled with dailyLimit 5', r.d);

// ---------------- 1/2. sequence enforcement + traceability ----------------
r = await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_A, SLOT_B, null] }, TOK);
check(r.status === 200 && Array.isArray(r.d.plannedSequence) && r.d.plannedSequence.length === 3 && r.d.plannedUsed === 0,
  'planned sequence [A,B,random] saved with counter reset', r.d);

const email = `spinplan${ts}@test.local`;
const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Spin Plan', phone: String(ts).slice(-10) });
check(reg.status === 200 && !!reg.d.uid, 'register test user', reg.status);
const userTok = (await j('POST', '/api/auth/login', { email, password: 'pass1234' })).d.token;
const bal0 = await one('SELECT balance FROM users WHERE uid=?', [reg.d.uid]);

r = await j('POST', '/api/spin/spin', {}, userTok);
check(r.status === 200 && r.d.data && Number(r.d.data.segment.id) === SLOT_A && r.d.data.planned === true,
  'spin 1 awards exactly the planned slot A', r.d && r.d.data);
r = await j('POST', '/api/spin/spin', {}, userTok);
check(r.status === 200 && Number(r.d.data.segment.id) === SLOT_B && r.d.data.planned === true,
  'spin 2 awards exactly the planned slot B', r.d && r.d.data);
r = await j('POST', '/api/spin/spin', {}, userTok);
check(r.status === 200 && r.d.data.planned === false, 'spin 3 falls back to the weighted wheel (not planned)', r.d && r.d.data);

const [hist] = await db.query('SELECT segment_id, prize_inr, source FROM spin_history WHERE uid=? ORDER BY id ASC', [reg.d.uid]);
check(hist.length === 3, 'three spin_history rows recorded', hist.length);
check(Number(hist[0].segment_id) === SLOT_A && hist[0].source === 'planned', 'history: spin 1 = planned slot A', hist[0]);
check(Number(hist[1].segment_id) === SLOT_B && hist[1].source === 'planned', 'history: spin 2 = planned slot B', hist[1]);
check(String(hist[2].source) === 'random', 'history: spin 3 marked random', hist[2]);

// ---------------- 6. exactly-once crediting ----------------
const bal1 = await one('SELECT balance FROM users WHERE uid=?', [reg.d.uid]);
const prizeSum = hist.reduce((s, h) => s + Number(h.prize_inr || 0), 0);
check(Number(bal1.balance) === Number(bal0.balance) + prizeSum,
  'balance grew by EXACTLY the sum of awarded prizes (' + prizeSum + ')', { before: bal0.balance, after: bal1.balance });

// ---------------- 3. validation ----------------
r = await j('POST', '/api/admin/spin/settings', { plannedSequence: [999999] }, TOK);
check(r.status === 400, 'unknown slot id rejected (400)', r.status);
r = await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_C, SLOT_C, SLOT_C, SLOT_C, SLOT_C, SLOT_C] }, TOK);
check(r.status === 200 && r.d.plannedSequence.length === 5, 'sequence capped at 5 steps', r.d.plannedSequence);
r = await j('POST', '/api/admin/spin/segment/save', { id: SLOT_C, label: 'PLAN-C ' + ts, prizeInr: 33, weight: 1, active: false, sortOrder: 90 }, TOK);
check(r.status === 200, 'slot C disabled', r.status);
r = await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_C] }, TOK);
check(r.status === 400 && /disabled/i.test(r.d.error || ''), 'DISABLED slot id rejected (400)', r.d);

// ---------------- 4. permissions ----------------
{
  const sup = await j('POST', '/api/auth/register', { email: `spinplansup${ts}@test.local`, password: 'pass1234', name: 'Spin Sup', phone: String(7000000000 + Math.floor(Math.random() * 999999999)) });
  check(sup.status === 200 && !!sup.d.uid, 'register support-role user', sup.status);
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('supportpw2', salt, 64).toString('hex');
  await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
    [sup.d.uid, `${salt}:${hash}`, 'Spin Support', sup.d.email, 'support']);
  const sec = await j('POST', '/api/admin/panel-login', { userId: sup.d.uid, password: 'supportpw2' });
  const secTok = sec.d && sec.d.token;
  r = await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_A] }, secTok);
  check(r.status === 403, 'support role cannot change the planned sequence (403)', r.status);
}

// ---------------- 5. lock still wins over the plan ----------------
await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_A, SLOT_B] }, TOK); // reset counter, plan active
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: true, dailyLimit: 5 }, TOK);
check(r.status === 200 && r.d.locked === true, 'wheel locked while a plan is pending', r.d);
r = await j('POST', '/api/spin/spin', {}, userTok);
check(r.status === 403 && r.d.code === 'spin/locked', 'locked wheel refuses to spin (planned or not)', r.d);

// ---------------- 7. new sequence resets the consumed counter ----------------
r = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 5, plannedSequence: [SLOT_B, SLOT_A] }, TOK);
check(r.status === 200 && r.d.plannedUsed === 0 && r.d.plannedSequence[0] === SLOT_B, 'saving a new sequence resets the counter', r.d);
r = await j('POST', '/api/admin/spin/settings', { plannedSequence: null }, TOK);
check(r.status === 200 && Array.isArray(r.d.plannedSequence) && r.d.plannedSequence.length === 0, 'sequence can be cleared (random-only wheel)', r.d);

// ---------------- 9. FIX: plan-only save is a partial update ----------------
{
  // Baseline a known full configuration...
  const base = await j('POST', '/api/admin/spin/settings', { enabled: true, locked: false, dailyLimit: 5, plannedSequence: [SLOT_A] }, TOK);
  check(base.status === 200 && base.d.enabled === true && base.d.locked === false && Number(base.d.dailyLimit) === 5,
    '9a baseline full save applied', base.d);
  // ...then send ONLY plannedSequence, exactly like the panel's Save Sequence.
  const planOnly = await j('POST', '/api/admin/spin/settings', { plannedSequence: [SLOT_B] }, TOK);
  check(planOnly.status === 200, '9b plan-only save accepted', planOnly.d);
  check(planOnly.d.enabled === true, '9c FIX: plan-only save preserves enabled=true', planOnly.d);
  check(planOnly.d.locked === false, '9d FIX: plan-only save preserves locked=false', planOnly.d);
  check(Number(planOnly.d.dailyLimit) === 5, '9e FIX: plan-only save preserves dailyLimit=5', planOnly.d);
  check(Array.isArray(planOnly.d.plannedSequence) && planOnly.d.plannedSequence[0] === SLOT_B,
    '9f FIX: plan-only save still persists the new sequence', planOnly.d);
  check(Number(planOnly.d.plannedUsed) === 0, '9g FIX: plan-only save resets the consumed counter', planOnly.d);
}

// ---------------- restore global state ----------------
await j('POST', '/api/admin/spin/settings', { enabled: !!priorSettings.enabled, locked: !!priorSettings.locked, dailyLimit: Number(priorSettings.dailyLimit) || 1, plannedSequence: null }, TOK);
await db.query('DELETE FROM spin_segments WHERE id IN (?, ?, ?)', [SLOT_A, SLOT_B, SLOT_C]);
await db.query('DELETE FROM spin_history WHERE uid=?', [reg.d.uid]);

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
