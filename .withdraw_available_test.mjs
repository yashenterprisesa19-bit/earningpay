// ---------------------------------------------------------------------------
// WITHDRAWAL AVAILABLE-BALANCE REGRESSION — owner's ₹700 balance / ₹700 limit
// scenario (report: "max available shows ₹600").
//
// Investigation outcome (verified with code + live data, 2026-10-19):
// The withheld ₹100 is the INTENTIONAL U006 principal lock —
//   available = balance - totaldeposit  (until 30 active directs or a
//   Main-Admin unlock-principal) — applied exactly once and identically on
//   the website (Home getAvailableWithdrawableInr) and the server
//   (sarver.js requestWithdrawal, pre-check + FOR UPDATE re-check).
// The owner's account (UM0001): balance 700 (all admin adjust-funds credits +
// earnings per admin_action_ledger_v2), totaldeposit 100 (its own ₹100
// settled package purchase 2026-10-18), 0 active directs, never unlocked →
// 700 - 100 = 600 exactly. No deposit path credits the wallet, pending
// requests deduct balance up front (balance_deducted), and FE === BE — no
// double subtraction, no reserved/bonus mixing, no stale fields.
//
// These tests pin the exact owner numbers, prove the website and server show
// the same figure, prove the ₹700 request succeeds through the supported
// unlock path, and cover min/max/duplicate/reservation/refund edges.
// Isolated DB: earningpay_test @3999 (NEVER live). No real money moves.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

// Probe helper: an amount above min limit that exceeds the available balance
// returns the server-computed maximum WITHOUT creating a withdrawal row.
async function probe(token, amount = 700) {
  const r = await j('POST', '/api/callable/requestWithdrawal',
    { data: { amount, currency: 'INR', method: 'UPI', upiId: 'probe@upi' } }, token);
  const d = r.d.data || {};
  const m = String(d.message || '').match(/maximum available withdrawal ₹([\d.]+)/);
  return { submitted: d.submitted, msg: String(d.message || ''), max: m ? Number(m[1]) : null };
}

async function requestWd(token, amount, upiId = 'own@upi') {
  const r = await j('POST', '/api/callable/requestWithdrawal',
    { data: { amount, currency: 'INR', method: 'UPI', upiId } }, token);
  return r.d.data || {};
}

async function homeAvailable(W) {
  const hp = await loadPage('Home.html', {
    token: W.token, user: { uid: W.uid, email: W.email, name: W.name }, waitMs: 5500
  });
  const errs = hp.pageErrors || [];
  let avail = null, unlocked = null;
  try { avail = hp.window.eval('getAvailableWithdrawableInr()'); unlocked = hp.window.eval('isPrincipalUnlocked()'); } catch (e) { /* page failed */ }
  return { errs, avail, unlocked };
}

try {
  const ts = String(Date.now()).slice(-9);

  // ---------- admin panel token (unlock + reject need Main Admin) ----------
  const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
  check(al.status === 200 && !!al.d.token, 'setup: admin panel-login -> token', al.status);
  const TOK = al.d.token;

  // ---------- W1: the owner's exact scenario (700 wallet / 100 locked) ----
  const r1 = await j('POST', '/api/auth/register',
    { email: `wdr${ts}@test.local`, password: 'pass1234', name: 'WDR One', phone: '98' + ts });
  check(r1.status === 200, 'setup: W1 registered', r1.status);
  const W1 = { uid: r1.d.uid, token: r1.d.token, email: `wdr${ts}@test.local`, name: 'WDR One' };

  let rr = await j('POST', '/api/admin/adjust-funds',
    { uid: W1.uid, field: 'balance', currency: 'INR', action: 'add', amount: 700 }, TOK);
  check(rr.status === 200, 'seed: wallet balance +₹700', rr.status);
  rr = await j('POST', '/api/admin/adjust-funds',
    { uid: W1.uid, field: 'deposit', currency: 'INR', action: 'add', amount: 100 }, TOK);
  check(rr.status === 200, 'seed: locked package principal +₹100', rr.status);
  let u1 = await one('SELECT balance, totaldeposit, principal_unlock_amount FROM users WHERE uid=?', [W1.uid]);
  check(Number(u1.balance) === 700 && Number(u1.totaldeposit) === 100, 'seed: W1 balance=700 totaldeposit=100 (owner numbers)', u1);

  // ---------- LOCKED STATE: the owner's exact repro ------------------------
  let p = await probe(W1.token);
  check(p.submitted === false && p.max === 600, 'L1 server available = ₹600.00 (700 − 100 locked principal, single subtraction)', p);
  check(p.msg.includes('Insufficient Available Balance') && p.msg.includes('maximum available withdrawal ₹600.00'), 'L2 server refusal message carries the exact ₹600.00 maximum', p.msg);
  let wc = await one('SELECT COUNT(*) c FROM withdrawals WHERE uid=?', [W1.uid]);
  check(Number(wc.c) === 0, 'L3 probe created no withdrawal row (non-destructive)', wc.c);

  // Website must show the SAME figure as the server enforces.
  let hp = await homeAvailable(W1);
  check(hp.errs.length === 0, 'L4 Home.html executes with no page errors', hp.errs.slice(0, 2));
  check(Number(hp.avail) === 600, 'L5 website available === server available (600.00)', hp.avail);
  check(hp.unlocked === false, 'L6 website principal lock active (0 directs < 30)', hp.unlocked);

  // The owner's literal attempt: withdraw ₹700 while locked.
  const attempt = await requestWd(W1.token, 700);
  check(attempt.submitted === false && String(attempt.message || '').includes('maximum available withdrawal ₹600.00'),
    'L7 owner repro: ₹700 request refused with "maximum available withdrawal ₹600.00"', attempt);
  wc = await one('SELECT COUNT(*) c FROM withdrawals WHERE uid=?', [W1.uid]);
  check(Number(wc.c) === 0, 'L8 refused attempt wrote no withdrawal row', wc.c);

  // ---------- min / max limits untouched -----------------------------------
  let e = await requestWd(W1.token, 699);
  check(e.submitted === false && String(e.message || '').includes('Minimum withdrawal ₹700 hai'),
    'E1 minimum withdrawal limit preserved (₹699 rejected: min ₹700)', e);
  e = await requestWd(W1.token, 50001);
  check(e.submitted === false && String(e.message || '').includes('Maximum withdrawal ₹50000 hai'),
    'E2 maximum withdrawal limit preserved (₹50,001 rejected: max ₹50,000)', e);

  // ---------- supported path to ₹700: Main-Admin principal unlock ----------
  const un = await j('POST', '/api/admin/unlock-principal', { uid: W1.uid, mode: 'full', currency: 'INR' }, TOK);
  check(un.status === 200 && un.d.success !== false, 'U1 admin full principal unlock succeeds', un.d);
  u1 = await one('SELECT balance, totaldeposit, principal_unlock_amount FROM users WHERE uid=?', [W1.uid]);
  check(Number(u1.totaldeposit) === 0 && Number(u1.balance) === 700, 'U2 principal released (totaldeposit 100 -> 0), wallet untouched (700)', u1);

  // Probe ABOVE the available figure (701 > 700) so the probe keeps hitting
  // the refusal path and stays non-destructive while still returning the
  // server-computed maximum. (A probe of exactly 700 would be <= available
  // and would itself submit a withdrawal — first run proved it.)
  p = await probe(W1.token, 701);
  wc = await one('SELECT COUNT(*) c FROM withdrawals WHERE uid=?', [W1.uid]);
  check(p.max === 700 && p.submitted === false && Number(wc.c) === 0,
    'U3 server available now ₹700.00 (probe non-destructive)', p);

  hp = await homeAvailable(W1);
  check(hp.errs.length === 0, 'U4 Home.html executes with no page errors after unlock', hp.errs.slice(0, 2));
  check(Number(hp.avail) === 700, 'U5 website available === server available (700.00)', hp.avail);

  // THE owner's goal: a ₹700 request against a ₹700 limit must succeed.
  const wd = await requestWd(W1.token, 700);
  check(wd.submitted === true && String(wd.message || '').includes('submitted'),
    'U6 ₹700 withdrawal request ACCEPTED when available = ₹700', wd);
  const wrow = await one("SELECT * FROM withdrawals WHERE uid=? AND LOWER(status)='pending' ORDER BY id DESC LIMIT 1", [W1.uid]);
  check(!!wrow && Number(wrow.amount) === 700 && wrow.method === 'UPI' && Number(wrow.balance_deducted) === 1,
    'U7 pending row: ₹700 UPI, balance deducted exactly once', wrow ? { amount: wrow.amount, method: wrow.method, deducted: wrow.balance_deducted } : null);
  u1 = await one('SELECT balance FROM users WHERE uid=?', [W1.uid]);
  check(Number(u1.balance) === 0, 'U8 wallet 700 -> 0 after the request (funds reserved)', u1.balance);

  // Reservation: the pending request's money cannot be spent again.
  p = await probe(W1.token);
  check(p.submitted === false && p.max === 0, 'U9 reservation: available ₹0.00 while ₹700 request is pending', p);

  // ---------- W2: duplicate protection + reservation release ---------------
  const r2 = await j('POST', '/api/auth/register',
    { email: `wdr2${ts}@test.local`, password: 'pass1234', name: 'WDR Two', phone: '99' + ts });
  check(r2.status === 200, 'setup: W2 registered', r2.status);
  const W2 = { uid: r2.d.uid, token: r2.d.token, email: `wdr2${ts}@test.local`, name: 'WDR Two' };
  rr = await j('POST', '/api/admin/adjust-funds',
    { uid: W2.uid, field: 'balance', currency: 'INR', action: 'add', amount: 1500 }, TOK);
  check(rr.status === 200, 'seed: W2 wallet balance +₹1500 (no principal)', rr.status);
  let u2 = await one('SELECT balance, totaldeposit FROM users WHERE uid=?', [W2.uid]);
  check(Number(u2.balance) === 1500 && Number(u2.totaldeposit) === 0, 'seed: W2 balance=1500 totaldeposit=0 → available 1500', u2);

  const d1 = await requestWd(W2.token, 700);
  check(d1.submitted === true, 'D1 first ₹700 request accepted (available 1500 ≥ 700)', d1);
  const d2 = await requestWd(W2.token, 700);
  check(d2.submitted === false && String(d2.message || '').includes('duplicate pending withdrawal'),
    'D2 identical second request blocked by the duplicate-pending guard', d2);

  const drow = await one("SELECT * FROM withdrawals WHERE uid=? AND LOWER(status)='pending' ORDER BY id DESC LIMIT 1", [W2.uid]);
  check(!!drow && Number(drow.amount) === 700, 'D3 exactly one pending ₹700 row exists', drow ? drow.amount : null);
  u2 = await one('SELECT balance FROM users WHERE uid=?', [W2.uid]);
  check(Number(u2.balance) === 800, 'D4 pending request holds ₹700 (1500 -> 800)', u2.balance);

  // Admin rejects → reservation refunded exactly once (existing rule).
  const rj = await j('POST', '/api/admin/withdrawal-status', { id: drow.id, status: 'rejected' }, TOK);
  check(rj.status === 200 && rj.d.refunded === true, 'D5 admin rejection refunds the reservation', rj.d);
  u2 = await one('SELECT balance FROM users WHERE uid=?', [W2.uid]);
  check(Number(u2.balance) === 1500, 'D6 wallet restored to ₹1500 after rejection (release path)', u2.balance);
  wc = await one("SELECT COUNT(*) c FROM withdrawals WHERE uid=? AND LOWER(status)='pending'", [W2.uid]);
  check(Number(wc.c) === 0, 'D7 no pending row remains after rejection', wc.c);

  // ---------- FE/BE parity spot-check on the refusal message ---------------
  // Website surfaces its own ₹600/₹700 text via the same state the server has.
  hp = await homeAvailable(W2);
  check(hp.errs.length === 0 && Number(hp.avail) === 1500, 'P1 website available === server available for W2 (1500)', hp.avail);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} finally {
  await db.end();
}
process.exit(fail ? 1 : 0);
