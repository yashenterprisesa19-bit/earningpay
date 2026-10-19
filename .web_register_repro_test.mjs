// ---------------------------------------------------------------------------
// WEB-REGISTRATION FLOW — post-fix verification (owner-reported zero-counters).
//
// ROOT CAUSE (reproduced 6/6 on 2026-10-19, commit 0e4f727): index.html's
// registration form called POST /api/auth/register with ONLY {email,password}
// and then tried to write referral attribution client-side via
// PUT /api/local/node?path=users/<uid> — a path that default-DENIES referred_by*
// fields (filterOwnUserWrite). The server row therefore kept referred_by=NULL:
// referrer counters stayed 0 and settlement found no referrer => no commission.
//
// FIX: index.html now sends {email,password,referralCode,name,phone} so the
// server attributes the referral atomically (referred_by + upline counters),
// and sarver.js refreshes the upline for EVERY attributed join (incl. the
// default BIP code when it resolves to a real user).
//
// This suite runs the page's EXACT new HTTP sequence on the isolated DB
// (earningpay_test @3999 — NEVER live) and proves attribution + counters.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';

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

const ts = String(Date.now()).slice(-9);
const counters = row => ({
  direct: Number(row.directTeam || 0), indirect: Number(row.indirectTeam || 0),
  total: Number(row.totalTeam || 0), activeDirect: Number(row.activeDepositedReferrals || 0)
});

// ---- R1 via API (Android-style) --------------------------------------------
const r1Email = `wfR${ts}@test.local`;
const r1reg = await j('POST', '/api/auth/register', { email: r1Email, password: 'pass1234', name: 'WF R', phone: '97' + ts });
check(r1reg.status === 200 && !!r1reg.d.uid, 'setup: R1 registered', r1reg.d);
const R1 = { uid: r1reg.d.uid, token: r1reg.d.token };
const r1Code = String((await one('SELECT referral_code FROM users WHERE uid=?', [R1.uid])).referral_code);

// ---- U2 via the FIXED WEB PAGE flow (index.html, verbatim) ----------------
const u2Email = `wf2${ts}@test.local`;
const u2reg = await j('POST', '/api/auth/register', {
  email: u2Email, password: 'pass1234',
  referralCode: r1Code,          // <-- THE FIX: join code now sent to the server
  name: 'WF Two', phone: '98' + ts
});
check(u2reg.status === 200 && !!u2reg.d.uid, 'web flow: register WITH referralCode accepted', u2reg.d);
check(u2reg.d.referredBy === R1.uid || u2reg.d.referredBy === r1Code, 'web flow: register response confirms attribution', { referredBy: u2reg.d.referredBy, uid: R1.uid });

const U2 = { uid: u2reg.d.uid, token: u2reg.d.token };
const u2Row = await one('SELECT * FROM users WHERE uid=?', [U2.uid]);
check(String(u2Row.referred_by) === R1.uid, 'FIX-A: U2.referred_by = R1 uid in the database', { referred_by: u2Row.referred_by });

const r1After = counters(await one('SELECT * FROM users WHERE uid=?', [R1.uid]));
check(r1After.direct === 1 && r1After.total === 1 && r1After.activeDirect === 0,
  'FIX-B: R1 counters IMMEDIATELY after web registration: direct=1, total=1, activeDirect=0 (no deposit yet)', r1After);

// The page's post-registration profile write must not break anything.
const put = await j('PUT', '/api/local/node?path=' + encodeURIComponent('users/' + U2.uid), {
  uid: U2.uid, custom_uid: U2.uid, name: 'WF Two', phone: '98' + ts,
  referred_by_user_id: 'SOMEONE_ELSE', // hostile/stale client value — must be ignored
  directTeam: 99, activeDepositedReferrals: 99 // legacy mirrors — recomputed from tree
}, U2.token);
check(put.status === 200, 'web flow: post-registration profile write accepted', put.d);
const u2AfterWrite = await one('SELECT * FROM users WHERE uid=?', [U2.uid]);
check(String(u2AfterWrite.referred_by) === R1.uid, 'FIX-C: client write cannot re-point attribution (referred_by still R1)', { referred_by: u2AfterWrite.referred_by });

// Settlement now finds the referrer and credits commission.
const payId = 'WF_' + Date.now();
const s = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: payId, transactionId: payId, currency: 'INR', packageAmount: 100, packageName: 'WF pkg' }, uid: U2.uid }, U2.token);
const rc = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [payId]);
check(!!rc && rc.referrer_uid === R1.uid && Number(rc.commission) === 50, 'FIX-D: settlement credits R1 ₹50 (50% of ₹100) — commission WORKS for web registrations', rc && { ref: rc.referrer_uid, c: rc.commission });

const r1Final = counters(await one('SELECT * FROM users WHERE uid=?', [R1.uid]));
check(r1Final.direct === 1 && r1Final.activeDirect === 1 && r1Final.total === 1,
  'FIX-E: R1 stored counters after U2 deposit: direct=1, activeDirect=1, total=1', r1Final);
const r1Bal = await one('SELECT balance, total_earning FROM users WHERE uid=?', [R1.uid]);
check(Number(r1Bal.balance) === 50 && Number(r1Bal.total_earning) >= 50, 'FIX-F: R1 wallet + earnings updated', r1Bal);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
