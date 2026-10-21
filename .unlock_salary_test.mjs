// ---------------------------------------------------------------------------
// PRINCIPAL UNLOCK + AGENT SALARY + DEPOSITS TABLE — isolated E2E (test DB)
// Requirement 3 (principal unlock), requirement 4 (salary direct credit),
// requirement 2 (deposits table amount/date rendering).
// Runs against earningpay_test on port 3999 — NEVER the live database.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const waitMs = ms => new Promise(r => setTimeout(r, ms));

const db = await mysql.createConnection(dbConfig());
async function one(sql, p = []) { const [r] = await db.query(sql, p); return r[0]; }
async function all(sql, p = []) { const [r] = await db.query(sql, p); return r; }

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// ---------- setup: admin + user A ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.token, 'admin panel-login -> token', al.status);
const TOK = al.d.token;

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `unlock${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `Unlock ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register user ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

const A = await registerUser('A');
const seedFunds = async (uid, bal, dep) => {
  if (bal) await j('POST', '/api/admin/adjust-funds', { uid, field: 'balance', currency: 'INR', action: 'add', amount: bal }, TOK);
  if (dep) await j('POST', '/api/admin/adjust-funds', { uid, field: 'deposit', currency: 'INR', action: 'add', amount: dep }, TOK);
};
await seedFunds(A.uid, 500, 100);
let ua = await one('SELECT `balance`, `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.balance) === 500 && Number(ua.totaldeposit) === 100, 'seed: A balance=500 totaldeposit=100', ua);

// Non-destructive availability probe: any amount >= min limit that exceeds the
// available balance returns the server-computed maximum WITHOUT creating a row.
async function probeAvailable(token) {
  const r = await j('POST', '/api/callable/requestWithdrawal',
    { data: { amount: 700, currency: 'INR', method: 'UPI', upiId: 'probe@upi' } }, token);
  const msg = String((r.d.data || {}).message || '');
  const m = msg.match(/maximum available withdrawal ₹([\d.]+)/);
  return { submitted: (r.d.data || {}).submitted, max: m ? Number(m[1]) : null, msg };
}

// ---------- authorization ----------
let r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full' });
check(r.status === 401 || r.status === 403, 'unlock without token -> 401/403', r.status);
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full' }, A.token);
check(r.status === 403, 'unlock as normal user -> 403', r.status);
ua = await one('SELECT `balance`, `totaldeposit` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.balance) === 500 && Number(ua.totaldeposit) === 100, 'no change after unauthorized attempts', ua);

// ---------- partial unlock + availability ----------
let p0 = await probeAvailable(A.token);
check(p0.max === 400, 'baseline available = 400 (500 - 100 locked)', p0);

r = await j('POST', '/api/admin/unlock-principal',
  { uid: A.uid, mode: 'partial', amount: 30, reason: 'owner request test', currency: 'INR', reference: 'ref-' + ts + '-1' }, TOK);
check(r.status === 200 && r.d.success && Number(r.d.unlocked) === 30, 'admin partial unlock 30 -> success', r.d);
ua = await one('SELECT `balance`, `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.totaldeposit) === 70, 'totaldeposit 100 -> 70', ua.totaldeposit);
check(Number(ua.balance) === 500, 'balance UNCHANGED (no new money)', ua.balance);
check(Number(ua.principal_unlock_amount) === 30, 'cumulative unlocked = 30', ua.principal_unlock_amount);

const ledger1 = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='principal_unlock' AND reference_id=? ", ['ref-' + ts + '-1']);
check(!!ledger1 && Number(ledger1.amount) === 30, 'audit ledger row (amount=30, reference)', ledger1 && ledger1.amount);
check(!!ledger1 && !!ledger1.admin_uid && ledger1.target_uid === A.uid && !!ledger1.created_at && String(ledger1.action) === 'principal_unlock',
  'audit records admin UID + target UID + timestamp + action', ledger1 && { admin: ledger1.admin_uid, target: ledger1.target_uid, at: ledger1.created_at, action: ledger1.action });
{
  let meta = {};
  try { meta = JSON.parse(ledger1.metadata_json || '{}'); } catch {}
  check(Number(meta.lockedBefore) === 100 && Number(meta.lockedAfter) === 70 && meta.mode === 'partial' && !!meta.reason,
    'audit metadata: before/after/mode/reason', meta);
}

let p1 = await probeAvailable(A.token);
check(p1.max === 430, 'available after unlock = 430', p1);

// ---------- idempotency: same reference replays, never double-unlocks ----------
r = await j('POST', '/api/admin/unlock-principal',
  { uid: A.uid, mode: 'partial', amount: 30, reason: 'owner request test', currency: 'INR', reference: 'ref-' + ts + '-1' }, TOK);
check(r.status === 200 && r.d.replay === true && Number(r.d.unlocked) === 30, 'same reference -> replay:true', r.d);
ua = await one('SELECT `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.totaldeposit) === 70 && Number(ua.principal_unlock_amount) === 30, 'replay did NOT unlock again', ua);

// ---------- second partial + full unlock ----------
r = await j('POST', '/api/admin/unlock-principal',
  { uid: A.uid, mode: 'partial', amount: 30, currency: 'INR', reference: 'ref-' + ts + '-2' }, TOK);
check(r.status === 200, 'second partial unlock 30 (new reference)', r.d);
ua = await one('SELECT `totaldeposit`, `principal_unlock_amount`, `balance` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.totaldeposit) === 40 && Number(ua.principal_unlock_amount) === 60, 'totaldeposit=40 cumulative=60', ua);
let p2 = await probeAvailable(A.token);
check(p2.max === 460, 'available after 60 unlocked = 460', p2);

r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full', currency: 'INR', reference: 'ref-' + ts + '-3' }, TOK);
check(r.status === 200 && Number(r.d.unlocked) === 40, 'full unlock releases remaining 40', r.d);
ua = await one('SELECT `totaldeposit`, `principal_unlock_amount`, `balance` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.totaldeposit) === 0, 'full unlock -> totaldeposit 0', ua.totaldeposit);
check(Number(ua.principal_unlock_amount) === 100, 'cumulative unlocked = full original 100', ua.principal_unlock_amount);
check(Number(ua.balance) === 500, 'balance STILL 500 after all unlocks', ua.balance);
let p3 = await probeAvailable(A.token);
check(p3.max === 500, 'available = full balance 500 after full unlock', p3);

// ---------- edge cases ----------
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full', currency: 'INR' }, TOK);
check(r.status === 400 && /No locked principal/.test(r.d.error || ''), 'unlock again -> 400 no locked principal', r.d);
await seedFunds(A.uid, 0, 50); // re-lock 50
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'partial', amount: 999, currency: 'INR' }, TOK);
check(r.status === 400 && /exceeds locked principal/.test(r.d.error || ''), 'amount > locked -> 400', r.d);
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'partial', amount: 0, currency: 'INR' }, TOK);
check(r.status === 400, 'amount 0 -> 400', r.status);
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'partial', amount: -5, currency: 'INR' }, TOK);
check(r.status === 400, 'negative amount -> 400', r.status);
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'weird', amount: 10, currency: 'INR' }, TOK);
check(r.status === 400 && /Mode/.test(r.d.error || ''), 'invalid mode -> 400', r.d);
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full', currency: 'USDT' }, TOK);
check(r.status === 400 && /INR/.test(r.d.error || ''), 'USDT unlock currency rejected -> 400', r.d);
r = await j('POST', '/api/admin/unlock-principal', { uid: 'NOPE' + ts, mode: 'full' }, TOK);
check(r.status === 404, 'unknown uid -> 404', r.status);
r = await j('POST', '/api/admin/unlock-principal', { mode: 'full' }, TOK);
check(r.status === 400, 'missing uid -> 400', r.status);
// 50 still locked from the re-seed above; clean it so later probes are exact.
r = await j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'full', currency: 'INR', reference: 'ref-' + ts + '-4' }, TOK);
check(r.status === 200 && Number(r.d.unlocked) === 50, 'cleanup full unlock of re-seeded 50', r.d);

// ---------- concurrency: parallel unlocks can never exceed locked principal ----------
await seedFunds(A.uid, 0, 100);
const [c1, c2] = await Promise.all([
  j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'partial', amount: 70, currency: 'INR', reference: 'cc1-' + ts }, TOK),
  j('POST', '/api/admin/unlock-principal', { uid: A.uid, mode: 'partial', amount: 70, currency: 'INR', reference: 'cc2-' + ts }, TOK)
]);
ua = await one('SELECT `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [A.uid]);
const totalUnlocked = Number(ua.principal_unlock_amount);
const successCount = [c1, c2].filter(x => x.status === 200 && !x.d.replay).length;
// Row lock serializes the two transactions: one 70 applies, the second sees
// only 30 locked and is rejected — exactly one success, never a double release.
check(Number(ua.totaldeposit) === 30 && successCount === 1,
  'concurrent 70+70 on 100 locked -> exactly one applied, 30 remains locked',
  { locked: ua.totaldeposit, totalUnlocked, successCount, c1: c1.status, c2: c2.status });

// ---------- MANUAL-ONLY POLICY: automatic unlock REMOVED ----------
// Static proof that no automatic execution path remains in the server source
// (settlement hooks, scheduled jobs, background tasks all funnel through the
// removed helper — there is nothing else to disable).
{
  const src = fs.readFileSync(new URL('./sarver.js', import.meta.url), 'utf8');
  check(!/async function unlockPrincipalIfEligible/.test(src),
    'sarver.js: automatic unlock helper fully removed', (src.match(/unlockPrincipalIfEligible/g) || []).length);
  check(!/await unlockPrincipalIfEligible\(/.test(src),
    'sarver.js: no automatic unlock invocation anywhere (settlement/jobs/API)');
}
const B = await registerUser('B');
await seedFunds(B.uid, 0, 50);
const directs = [];
for (let i = 0; i < 30; i++) {
  const d = await registerUser('d' + i);
  directs.push(d.uid);
}
const markDirects = async (uids, refUid) => {
  // Mirror convention (same as every production writer): totaldeposit is
  // always dual-written with total_deposit + total_usdt_deposit.
  await db.query(`UPDATE users SET referred_by=?, totaldeposit=100, total_deposit=100, total_usdt_deposit=1 WHERE uid IN (${uids.map(() => '?').join(',')})`,
    [refUid, ...uids]);
};
await markDirects(directs, B.uid);
// The old guard ("30 active directs -> rejected, releases on next settlement")
// died with the automatic unlock: at the highest eligibility the Main Admin can
// release the principal manually, exactly like for any other user.
r = await j('POST', '/api/admin/unlock-principal', { uid: B.uid, mode: 'full', currency: 'INR', reference: 'b-full-' + ts }, TOK);
check(r.status === 200 && Number(r.d.unlocked) === 50,
  '30 active directs: Main Admin manual full unlock ALLOWED (manual-only policy)', r.d);
{
  const ub = await one('SELECT `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [B.uid]);
  check(Number(ub.totaldeposit) === 0 && Number(ub.principal_unlock_amount) === 50,
    'B unlocked via panel: 0 locked / cumulative 50', ub);
}

// AUTO-unlock REMOVED: 29 seeded directs + a manual partial unlock, then
// buyer1's settlement makes him the 30th ACTIVE direct (his own deposit
// counts). Under the manual-only policy NOTHING may unlock automatically —
// the settlement response must report principalUnlocked=false and E's principal
// must stay exactly as the manual unlock left it. buyer2's later settlement
// proves no automatic execution fires on later settlements either.
const E = await registerUser('E');
// E is an activated INR package owner (80 still locked, earns 50% commission)
// with 29 active directs — one short of the automatic unlock threshold.
await db.query(
  `UPDATE users SET totaldeposit=80, total_deposit=80, total_usdt_deposit=0.8, permanent_commission_rate=0.5, activation_currency='INR', activation_package=100,
     activation_status='active', balance=0, balance_inr=0, totalbalance=0, total_earning=0,
     principal_unlock_amount=0, principalUnlockAmount=0, principal_unlocked=0
   WHERE uid=?`,
  [E.uid]);
await markDirects(directs.slice(0, 29), E.uid);
r = await j('POST', '/api/admin/unlock-principal', { uid: E.uid, mode: 'partial', amount: 30, currency: 'INR', reference: 'e1-' + ts }, TOK);
check(r.status === 200 && Number(r.d.unlocked) === 30, '29 directs: manual partial unlock 30 allowed', r.d);

const buyer1 = await registerUser('b1');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [E.uid, buyer1.uid]);
let sr = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'PUT1' + ts, transactionId: 'PUT1' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' } }, buyer1.token);
check(sr.status === 200 && sr.d.data && sr.d.data.settled, 'buyer1 settlement settles', sr.d);
check(sr.d.data && sr.d.data.principalUnlocked === false,
  'buyer1 settlement response: principalUnlocked=false (no auto unlock)', sr.d.data);
let ue = await one('SELECT `balance`, `totaldeposit`, `principal_unlock_amount`, `total_earning` FROM users WHERE uid=?', [E.uid]);
check(Number(ue.totaldeposit) === 50,
  '30th direct (buyer1): NO auto unlock — principal STILL locked (50)', ue.totaldeposit);
check(Number(ue.principal_unlock_amount) === 30,
  '30th direct: cumulative stays 30 (manual only, zero automatic credit)', ue.principal_unlock_amount);
check(Number(ue.balance) === 50 && Number(ue.total_earning) === 50,
  '30th direct: balance = commission only (50), principal NOT auto-credited', ue);

await markDirects([directs[29]], E.uid); // 31st active direct
const buyer2 = await registerUser('b2');
await db.query('UPDATE users SET referred_by=? WHERE uid=?', [E.uid, buyer2.uid]);
sr = await j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'PUT2' + ts, transactionId: 'PUT2' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' } }, buyer2.token);
check(sr.status === 200 && sr.d.data && sr.d.data.settled, 'buyer2 settlement settles', sr.d);
check(sr.d.data && sr.d.data.principalUnlocked === false,
  'buyer2 settlement response: principalUnlocked=false (still no auto unlock)', sr.d.data);
ue = await one('SELECT `balance`, `totaldeposit`, `principal_unlock_amount`, `principal_unlocked`, `total_earning` FROM users WHERE uid=?', [E.uid]);
check(Number(ue.totaldeposit) === 50, 'buyer2 settlement: principal STILL locked (no auto unlock)', ue.totaldeposit);
check(Number(ue.principal_unlock_amount) === 30,
  'buyer2 settlement: cumulative stays 30 (no automatic credit ever)', ue.principal_unlock_amount);
check(Number(ue.balance) === 100,
  'balance = 100 commission only — principal never auto-credited', ue.balance);
check(Number(ue.total_earning) === 100, 'total_earning counts commission ONLY (100), not principal', ue.total_earning);
check(!(ue.principal_unlocked === 1 || ue.principal_unlocked === true),
  'principal_unlocked flag NOT set by settlement (manual-only)', ue.principal_unlocked);
let pe = await probeAvailable(E.token);
check(pe.max === 100, 'E available = 100 (balance; 30-direct withdrawal rule untouched)', pe);

// Main Admin releases the remaining principal manually — the ONE unlock path,
// available at ANY threshold now that settlement never executes it.
r = await j('POST', '/api/admin/unlock-principal', { uid: E.uid, mode: 'full', currency: 'INR', reference: 'e2-' + ts }, TOK);
check(r.status === 200 && Number(r.d.unlocked) === 50,
  'Main Admin manually unlocks E at 30+ directs (manual-only policy)', r.d);
ue = await one('SELECT `totaldeposit`, `principal_unlock_amount` FROM users WHERE uid=?', [E.uid]);
check(Number(ue.totaldeposit) === 0 && Number(ue.principal_unlock_amount) === 80,
  'E after manual unlock: 0 locked, cumulative 80 (30 manual + 50 final)', ue);
{
  const eLedger = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='principal_unlock' AND reference_id=?", ['e2-' + ts]);
  check(!!eLedger && eLedger.target_uid === E.uid && !!eLedger.admin_uid && !!eLedger.created_at,
    'audit row for the 30+ unlock: admin UID + target UID + timestamp', eLedger && { admin: eLedger.admin_uid, target: eLedger.target_uid, at: eLedger.created_at });
}
const pe2 = await probeAvailable(E.token);
check(pe2.max === 100, 'available unchanged after unlock at 30+ directs (withdrawal rule preserved)', pe2);

// ---------- agent salary: direct credit exactly once ----------
const C = await registerUser('C');
await db.query('UPDATE users SET activation_package=100, activation_currency="INR" WHERE uid=?', [C.uid]);
const today = new Date().toISOString().slice(0, 10);
const seedSalary = async (uid) => {
  await db.query('DELETE FROM agent_daily_stats WHERE uid=? AND stat_date=?', [uid, today]); // clean prior attempt rows for THIS test user only
  await db.query('INSERT INTO agent_daily_stats (uid, stat_date, members, team_deposit) VALUES (?,?,?,?)', [uid, today, 10, 1000]);
  await db.query('DELETE FROM agent_salary_history WHERE uid=? AND salary_date=?', [uid, today]);
  await db.query('UPDATE users SET balance=0, balance_inr=0, totalbalance=0 WHERE uid=?', [uid]);
};
await seedSalary(C.uid);
r = await j('POST', '/api/admin/agent-salary/check', { uid: C.uid }, TOK);
check(r.status === 200 && r.d.data && r.d.data.eligible === true && Number(r.d.data.salary) === 250,
  'salary check: eligible agent, salary 250', r.d.data);
r = await j('POST', '/api/admin/agent-salary/pay', { uid: C.uid }, TOK);
check(r.status === 200 && r.d.success, 'salary pay -> success', r.d);
let uc = await one('SELECT `balance` FROM users WHERE uid=?', [C.uid]);
check(Number(uc.balance) === 250, 'salary credited DIRECTLY to wallet (250), no withdrawal', uc.balance);
const hist = await one('SELECT * FROM agent_salary_history WHERE uid=? AND salary_date=?', [C.uid, today]);
check(!!hist && String(hist.status) === 'paid' && Number(hist.salary) === 250 && !!hist.paid_by, 'salary history row recorded', hist && { status: hist.status, salary: hist.salary });
const salLedger = await one("SELECT * FROM admin_action_ledger_v2 WHERE action='agent_salary_paid' AND target_uid=? ORDER BY id DESC LIMIT 1", [C.uid]);
check(!!salLedger && Number(salLedger.amount) === 250, 'salary ledger/audit row (amount=250)', salLedger && salLedger.amount);
const wdRows = await all('SELECT id FROM withdrawals WHERE uid=?', [C.uid]);
check(wdRows.length === 0, 'NO withdrawal request needed/created for salary', wdRows.length);
r = await j('POST', '/api/admin/agent-salary/pay', { uid: C.uid }, TOK);
check(r.status === 400 && /already paid/i.test(r.d.error || ''), 'second salary pay -> 400 already paid', r.d);
uc = await one('SELECT `balance` FROM users WHERE uid=?', [C.uid]);
check(Number(uc.balance) === 250, 'balance still 250 after duplicate attempt (exactly once)', uc.balance);

// parallel double-pay on a fresh eligible agent
const D = await registerUser('D');
await db.query('UPDATE users SET activation_package=100, activation_currency="INR" WHERE uid=?', [D.uid]);
await seedSalary(D.uid);
const [d1, d2] = await Promise.all([
  j('POST', '/api/admin/agent-salary/pay', { uid: D.uid }, TOK),
  j('POST', '/api/admin/agent-salary/pay', { uid: D.uid }, TOK)
]);
const dSuccess = [d1, d2].filter(x => x.status === 200 && x.d.success).length;
let ud = await one('SELECT `balance` FROM users WHERE uid=?', [D.uid]);
check(dSuccess === 1 && Number(ud.balance) === 250,
  'parallel salary pay: exactly one success, credited once', { dSuccess, balance: ud.balance, s1: d1.status, s2: d2.status });

// ineligible agent rejected
const F = await registerUser('F');
await db.query('UPDATE users SET activation_package=100 WHERE uid=?', [F.uid]);
r = await j('POST', '/api/admin/agent-salary/pay', { uid: F.uid }, TOK);
check(r.status === 400 && /not eligible/i.test(r.d.error || ''), 'ineligible agent -> 400 not eligible', r.d);

// ---------- Admin UI: unlock modal + deposits table rendering ----------
console.log('--- admin_2.html UI (unlock modal + deposits table) ---');
const p = await loadPage('admin_2.html', { waitMs: 4000 });
const w = p.window, doc = w.document;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin_2.html parsed with no SyntaxError', (p.pageErrors || []).slice(0, 2));

doc.getElementById('admin-user').value = ADMIN_CREDS.email;
doc.getElementById('admin-pass').value = ADMIN_CREDS.password;
try { await w.handleLogin(); } catch (e) { console.log('handleLogin threw', e.message); }
await waitMs(3500);
check(!!w.localStorage.getItem('earningpay_admin_token'), 'UI login stored token');
try { await w.fetchAllData(); } catch (e) { console.log('fetchAllData threw', e.message); }

// Unlock button exists on user rows
try { w.switchTab('users'); } catch (e) { console.log('switchTab threw', e.message); }
await waitMs(300);
const unlockBtn = doc.querySelector('button[onclick*="openPrincipalUnlockModal"]');
check(!!unlockBtn, 'Unlock Principal button rendered on user rows', !!unlockBtn);

// Deposits table: SQL DATETIME, ISO and epoch-ms dates + package_amount fallback
w.renderDepositsHistory([
  { id: 'PAYDT1', uid: A.uid, package_amount: 100, currency: 'INR', created_at: '2026-10-13 08:00:00', status: 'settled' },
  { id: 'PAYDT2', uid: A.uid, package_amount: 200, currency: 'INR', created_at: 1760000000000, status: 'settled' },
  { id: 'PAYDT3', uid: A.uid, package_amount: 10, currency: 'USDT', created_at: '2026-10-13T08:00:00.000Z', status: 'settled' },
  { id: 'PAYDT4', uid: A.uid, amount: 50, currency: 'INR', created_at: '2026-10-13 08:00:00', status: 'pending' }
]);
const depBody = (doc.getElementById('deposits-table-body') || {}).innerHTML || '';
check(depBody.includes('₹100'), 'deposits table: package_amount 100 shows', depBody.slice(0, 200));
check(depBody.includes('₹200'), 'deposits table: package_amount 200 shows', depBody.slice(0, 300));
check(depBody.includes('$10'), 'deposits table: USDT $10 shows', depBody.slice(0, 400));
check(depBody.includes('₹50'), 'deposits table: legacy amount field fallback works', depBody.slice(0, 500));
check(!/Invalid Date/.test(depBody), 'deposits table: no Invalid Date (SQL DATETIME/ISO/epoch)', (depBody.match(/Invalid Date/) || [])[0]);
check(!/NaN/.test(depBody), 'deposits table: no NaN values', (depBody.match(/NaN/) || [])[0]);

// Unlock modal opens with real backend numbers and submits through the real UI
const modalUser = await one('SELECT uid FROM users WHERE uid=?', [A.uid]);
try { w.openPrincipalUnlockModal(A.uid, 'Unlock UI Test'); } catch (e) { console.log('openPrincipalUnlockModal threw', e.message); }
const um = doc.getElementById('unlock-principal-modal');
check(um && !um.classList.contains('hidden'), 'unlock modal opens', !!um);
const summary = (doc.getElementById('unlock-summary') || {}).textContent || '';
check(/Lock status/.test(summary) && /Still locked/.test(summary) && /Already unlocked/.test(summary),
  'unlock summary shows lock status + locked/unlocked figures', summary.slice(0, 200));
w.confirm = () => true;
await seedFunds(A.uid, 0, 60); // A had 30 locked -> now 90 for the UI submit
try { w.openPrincipalUnlockModal(A.uid, 'Unlock UI Test'); } catch (e) {}
doc.getElementById('unlock-mode').value = 'partial';
doc.getElementById('unlock-amount-val').value = '25';
doc.getElementById('unlock-reason').value = 'UI e2e test';
try { await w.submitPrincipalUnlock(); } catch (e) { console.log('submitPrincipalUnlock threw', e.message); }
await waitMs(1200);
ua = await one('SELECT `totaldeposit` FROM users WHERE uid=?', [A.uid]);
check(Number(ua.totaldeposit) === 65, 'UI unlock through real modal: 90 - 25 = 65 locked', ua.totaldeposit);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
