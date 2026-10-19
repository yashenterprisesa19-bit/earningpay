// ---------------------------------------------------------------------------
// COMPLETE FINANCIAL LIFECYCLE — owner Phase-7 end-to-end spec.
// Isolated DB: earningpay_test @3999 (NEVER live). Backups taken this turn:
//   /tmp/ep_test_backup_webfix_*.sql.gz, /tmp/ep_local_backup_webfix_*.sql.gz
//
// Tree:  R1 -> U2 -> U3 -> U4   (exact owner expectations)
// Extra: U5 (direct of R1, $20 USDT) funds the withdrawal scenario.
// Covers: registration attribution, Active-Direct rules, all four package
// rates, duplicate protection, pending/failed payments, INR/USDT separation,
// withdrawal lifecycle (request -> reject refund -> re-request -> approve),
// ledger/wallet/report reconciliation, and the refunds/reversals audit.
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
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

const ts = String(Date.now()).slice(-9);
let uniq = 0;
async function register(tag, referralCode) {
  const email = `fl${tag}${ts}${uniq++}@test.local`;
  const r = await j('POST', '/api/auth/register', {
    email, password: 'pass1234', name: 'FL ' + tag, phone: '9' + ts.slice(-8) + (uniq % 10),
    ...(referralCode ? { referralCode } : {})
  });
  if (!(r.status === 200 && r.d.uid)) { check(false, 'register ' + tag, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}
const settle = (user, paymentId, currency, packageAmount) =>
  j('POST', '/api/callable/settleSuccessfulPayment',
    { data: { paymentId, transactionId: paymentId, currency, packageAmount, packageName: `FL ${currency} ${packageAmount}` }, uid: user.uid },
    user.token);
const row = uid => one('SELECT * FROM users WHERE uid=?', [uid]);
const counters = r => ({
  direct: Number(r.directTeam || 0), indirect: Number(r.indirectTeam || 0),
  total: Number(r.totalTeam || 0), activeDirect: Number(r.activeDepositedReferrals || 0)
});

try {
  // ===== 1. TREE R1 -> U2 -> U3 -> U4 (registration only) ===================
  const R1 = await register('R');
  const r1Code = String((await row(R1.uid)).referral_code);
  // Snapshot each user's counters IMMEDIATELY after every registration — the
  // owner's spec requires verifying the state at each step, not a post-hoc read.
  const U2 = await register('2', r1Code);
  let s1 = counters(await row(R1.uid));
  check(s1.direct === 1 && s1.indirect === 0 && s1.total === 1 && s1.activeDirect === 0, 'T1 R1 right after U2 registers: direct=1, indirect=0, total=1, activeDirect=0', s1);
  const u2Code = String((await row(U2.uid)).referral_code);
  const U3 = await register('3', u2Code);
  s1 = counters(await row(R1.uid));
  check(s1.direct === 1 && s1.indirect === 1 && s1.total === 2, 'T3 R1 right after U3 registers: direct=1, indirect=1, total=2', s1);
  let s2 = counters(await row(U2.uid));
  check(s2.direct === 1 && s2.indirect === 0 && s2.total === 1 && s2.activeDirect === 0, 'T2 U2 right after U3 registers: direct=1, total=1, activeDirect=0', s2);
  const u3Code = String((await row(U3.uid)).referral_code);
  const U4 = await register('4', u3Code);

  let c1 = counters(await row(R1.uid)), c2 = counters(await row(U2.uid)), c3 = counters(await row(U3.uid)), c4 = counters(await row(U4.uid));
  check(c1.direct === 1 && c1.indirect === 2 && c1.total === 3, 'T4 R1 after U4: direct=1, indirect=2, total=3', c1);
  check(c2.direct === 1 && c2.indirect === 1 && c2.total === 2, 'T5 U2 after U4: direct=1, indirect=1, total=2', c2);
  check(c3.direct === 1 && c3.indirect === 0 && c3.total === 1, 'T6 U3 after U4: direct=1, indirect=0, total=1', c3);
  check(c4.direct === 0 && c4.indirect === 0 && c4.total === 0, 'T7 U4 leaf: 0/0/0', c4);
  // API responses agree (not just DB)
  const t1 = await j('GET', '/api/team/' + R1.uid, null, R1.token);
  check(t1.d.directTotal === 1 && t1.d.indirectTotal === 2 && t1.d.teamTotal === 3, 'T8 /api/team/R1 live matches stored (1/2/3)', t1.d);

  // ===== 2. U2 buys ₹100 (50%) ==============================================
  const p2 = `FL_U2_${Date.now()}`;
  let s = await settle(U2, p2, 'INR', 100);
  check(s.status === 200 && !s.d.error, 'P1 U2 ₹100 settlement accepted', s.d);
  const rc2 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [p2]);
  check(!!rc2 && rc2.referrer_uid === R1.uid && near(rc2.commission, 50) && near(rc2.commission_rate, 0.5), 'P2 expected ₹50 / actual ' + (rc2 && rc2.commission) + ' (rate 0.5, buyer-package rule)', rc2 && { c: rc2.commission, r: rc2.commission_rate });
  c1 = counters(await row(R1.uid));
  check(c1.activeDirect === 1, 'P3 Active Direct R1 = 1 after U2 qualifying deposit', c1);
  const u2RowA = await row(U2.uid);
  check(String(u2RowA.activation_status).toLowerCase() === 'active' && Number(u2RowA.totaldeposit) === 100, 'P4 U2 activated, principal ₹100 locked', { a: u2RowA.activation_status, d: u2RowA.totaldeposit });

  // ===== 3. U3 buys ₹200 (60%) ==============================================
  const p3 = `FL_U3_${Date.now()}`;
  s = await settle(U3, p3, 'INR', 200);
  const rc3 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [p3]);
  check(!!rc3 && rc3.referrer_uid === U2.uid && near(rc3.commission, 120) && near(rc3.commission_rate, 0.6), 'P5 expected ₹120 / actual ' + (rc3 && rc3.commission) + ' to U2 (rate 0.6)', rc3 && { c: rc3.commission });
  c2 = counters(await row(U2.uid));
  c1 = counters(await row(R1.uid));
  check(c2.activeDirect === 1, 'P6 Active Direct U2 = 1 after U3 deposit', c2);
  // Tree already has U4 registered (T4: indirect=2, total=3) — only the
  // commission side must be unaffected by this indirect settlement.
  check(c1.indirect === 2 && c1.total === 3, 'P7 R1 tree counters unchanged by indirect settlement (indirect=2, total=3)', c1);
  const r1Bal1 = Number((await row(R1.uid)).balance);
  check(near(r1Bal1, 50), 'P8 R1 balance unchanged ₹50 after indirect settlement', r1Bal1);

  // ===== 4. U4 buys $10 USDT (50%) — currency separation ===================
  const p4 = `FL_U4_${Date.now()}`;
  s = await settle(U4, p4, 'USDT', 10);
  const rc4 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [p4]);
  check(!!rc4 && rc4.referrer_uid === U3.uid && String(rc4.currency) === 'USDT' && near(rc4.commission, 500), 'U1 USDT $10 -> U3 credited ₹500 (deposit value $10x100, EXISTING conversion rule) + ledger currency=USDT', rc4 && { c: rc4.commission, cur: rc4.currency });
  // Separation contract: the USDT purchase credits EXACTLY one ₹500 value
  // (no second USDT credit). balance_usdt is the documented mirror of the
  // same money (balance / USDT_TO_INR — syncUserMoneyMirrors), so it must
  // equal balance/100, and effectiveBalanceInr must not double-count it.
  const u3Row = await row(U3.uid);
  check(near(u3Row.balance, 500) && near(u3Row.balance_inr, 500) && near(Number(u3Row.total_earning || 0), 500),
    'U2 U3 credited exactly ₹500 once (wallet + earnings), no double credit', { b: u3Row.balance, e: u3Row.total_earning });
  check(near(Number(u3Row.balance_usdt || 0), Number(u3Row.balance) / 100),
    'U2b balance_usdt is the exact mirror of balance (÷100), not extra money', { u: u3Row.balance_usdt, expect: Number(u3Row.balance) / 100 });
  const u4Row = await row(U4.uid);
  check(String(u4Row.activation_status).toLowerCase() === 'active' && String(u4Row.activation_currency) === 'USDT', 'U3 U4 activated with USDT currency', u4Row.activation_currency);

  // USDT-activated U5 buys $20 (60%) as R1's second direct — funds withdrawal test
  const U5 = await register('5', r1Code);
  const p5 = `FL_U5_${Date.now()}`;
  s = await settle(U5, p5, 'USDT', 20);
  const rc5 = await one('SELECT * FROM referral_commissions WHERE payment_id=?', [p5]);
  check(!!rc5 && near(rc5.commission, 1200), 'U4 expected ₹1200 / actual ' + (rc5 && rc5.commission) + ' for $20 USDT (60%)', rc5 && rc5.commission);
  const r1After5 = await row(R1.uid);
  check(near(r1After5.balance, 1250) && near(r1After5.total_earning, 1250), 'U5 R1 balance/earnings = 50+1200 = 1250', { b: r1After5.balance, e: r1After5.total_earning });
  c1 = counters(await row(R1.uid));
  check(c1.direct === 2 && c1.activeDirect === 2 && c1.total === 4, 'U6 R1 counters: direct=2, activeDirect=2, total=4', c1);

  // ===== 5. DUPLICATES ======================================================
  const balBefore = Number((await row(R1.uid)).balance);
  s = await settle(U2, p2, 'INR', 100);
  check(/duplicate/i.test(JSON.stringify(s.d)), 'D1 duplicate settlement detected', s.d);
  check(near(Number((await row(R1.uid)).balance), balBefore), 'D2 R1 balance unchanged after duplicate', { before: balBefore, after: Number((await row(R1.uid)).balance) });
  check((await all('SELECT * FROM referral_commissions WHERE payment_id=?', [p2])).length === 1, 'D3 exactly one commission row per payment', null);
  check((await all('SELECT * FROM processed_payments WHERE payment_id=?', [p2])).length === 1, 'D4 exactly one processed_payments row', null);
  // duplicate registration (same email) rejected
  const dupeReg = await j('POST', '/api/auth/register', { email: R1.email, password: 'pass1234' });
  check(dupeReg.status === 409, 'D5 duplicate registration rejected (409)', dupeReg.status);

  // ===== 6. PENDING / FAILED payments ======================================
  // Manual USDT deposit request: pending must NOT activate or commission.
  const admin = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
  const adm = await j('POST', '/api/admin/panel-login', { userId: admin.email, password: admin.password });
  const ATOK = adm.d.token;
  check(!!ATOK, 'A1 admin panel login', adm.status);
  await j('POST', '/api/admin/payment-options/update', { method: 'usdt_trc20', enabled: true }, ATOK);

  const U6 = await register('6', r1Code);
  const r1PrePending = counters(await row(R1.uid));
  const txH = 'FLTX' + Date.now();
  const dr = await j('POST', '/api/callable/submitDepositRequest', { data: { packageAmount: 10, packageName: 'FL pending', txHash: txH, amountSent: 10 }, uid: U6.uid }, U6.token);
  check(dr.status === 200 && dr.d.data && dr.d.data.status === 'pending', 'N1 deposit request created PENDING', dr.d);
  const u6Pending = await row(U6.uid);
  check(String(u6Pending.activation_status || '').toLowerCase() !== 'active' && Number(u6Pending.totaldeposit) === 0, 'N2 pending payment does NOT activate', { a: u6Pending.activation_status, d: u6Pending.totaldeposit });
  check(counters(await row(R1.uid)).activeDirect === r1PrePending.activeDirect, 'N3 pending payment does NOT raise Active Direct', null);
  check((await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [U6.uid])).length === 0, 'N4 pending payment settles NO commission', null);
  // duplicate tx hash rejected
  const dr2 = await j('POST', '/api/callable/submitDepositRequest', { data: { packageAmount: 10, txHash: txH }, uid: U6.uid }, U6.token);
  check(dr2.status === 409, 'N5 duplicate tx hash rejected (409)', dr2.status);
  // reject: still no activation/commission
  const rej = await j('POST', '/api/admin/deposit-request/review', { requestId: dr.d.data.requestId, action: 'reject' }, ATOK);
  check(rej.status === 200, 'N6 admin rejects request', rej.d);
  const u6Rej = await row(U6.uid);
  check(String(u6Rej.activation_status || '').toLowerCase() !== 'active' && Number(u6Rej.totaldeposit) === 0, 'N7 rejected payment does NOT activate', null);
  check((await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [U6.uid])).length === 0, 'N8 rejected payment settles NO commission', null);
  // approve path: a second request settles exactly once
  const txH2 = 'FLTXB' + Date.now();
  const dr3 = await j('POST', '/api/callable/submitDepositRequest', { data: { packageAmount: 10, txHash: txH2, amountSent: 10 }, uid: U6.uid }, U6.token);
  const appr = await j('POST', '/api/admin/deposit-request/review', { requestId: dr3.d.data.requestId, action: 'approve' }, ATOK);
  check(appr.status === 200, 'N9 admin approves second request', appr.d);
  const u6Act = await row(U6.uid);
  check(String(u6Act.activation_status).toLowerCase() === 'active', 'N10 approved request activates buyer', u6Act.activation_status);
  const rc6rows = await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [U6.uid]);
  check(rc6rows.length === 1 && near(rc6rows[0].commission, 500), 'N11 exactly one commission (₹500) after approval', rc6rows.map(r => r.commission));
  // re-approve is idempotent
  const appr2 = await j('POST', '/api/admin/deposit-request/review', { requestId: dr3.d.data.requestId, action: 'approve' }, ATOK);
  check(appr2.status === 200 && !!(appr2.d.settlement && appr2.d.settlement.duplicate === true),
    'N12 re-approve replay returns settlement.duplicate=true (idempotent, no double credit)', { st: appr2.status, settlement: appr2.d.settlement });
  check((await all('SELECT * FROM referral_commissions WHERE buyer_uid=?', [U6.uid])).length === 1, 'N13 still exactly one commission row', null);

  // ===== 7. WITHDRAWAL lifecycle ===========================================
  // R1 balance 1250+500(U6) = 1750, principal 0 -> available 1750 INR.
  const r1W = await row(R1.uid);
  const avail = Number(r1W.balance);
  const wAmt = 700; // INR minimum
  let wd = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: wAmt, currency: 'INR', method: 'UPI', upiId: 'fl@upi' }, uid: R1.uid }, R1.token);
  check(wd.status === 200 && wd.d.data && wd.d.data.submitted !== false, 'W1 withdrawal ₹700 requested', wd.d);
  const wRow = await one('SELECT * FROM withdrawals WHERE uid=? ORDER BY id DESC LIMIT 1', [R1.uid]);
  check(!!wRow && String(wRow.status).toLowerCase() === 'pending' && Number(wRow.balance_deducted) === 1, 'W2 pending + balance deducted exactly once', wRow && { s: wRow.status, d: wRow.balance_deducted });
  check(near(Number((await row(R1.uid)).balance), avail - wAmt), 'W3 balance reduced by exactly ₹700', Number((await row(R1.uid)).balance));
  // duplicate pending same-amount request blocked
  const wd2 = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: wAmt, currency: 'INR', method: 'UPI', upiId: 'fl@upi' }, uid: R1.uid }, R1.token);
  check(!wd2.d.data || wd2.d.data.submitted === false || /duplicate/i.test(JSON.stringify(wd2.d)), 'W4 duplicate pending withdrawal blocked', wd2.d);
  // reject -> refund exactly once
  const wr = await j('POST', '/api/admin/withdrawal-status', { id: wRow.id, status: 'rejected' }, ATOK);
  check(wr.status === 200 && wr.d.refunded === true, 'W5 admin rejects + refunds', wr.d);
  check(near(Number((await row(R1.uid)).balance), avail), 'W6 balance restored exactly after rejection refund', Number((await row(R1.uid)).balance));
  const wRow2 = await one('SELECT * FROM withdrawals WHERE id=?', [wRow.id]);
  check(Number(wRow2.balance_refunded) === 1, 'W7 balance_refunded flag set (refund once)', wRow2.balance_refunded);
  // second status flip on same request refused (no double refund)
  const wr2 = await j('POST', '/api/admin/withdrawal-status', { id: wRow.id, status: 'rejected' }, ATOK);
  check(wr2.status !== 200, 'W8 re-reject refused (no double refund)', wr2.status);
  check(near(Number((await row(R1.uid)).balance), avail), 'W9 balance still exactly restored', Number((await row(R1.uid)).balance));
  // re-request + approve -> deducted, NOT refunded
  let wd3 = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: wAmt, currency: 'INR', method: 'UPI', upiId: 'fl@upi' }, uid: R1.uid }, R1.token);
  const wRow3 = await one('SELECT * FROM withdrawals WHERE uid=? AND status="pending" ORDER BY id DESC LIMIT 1', [R1.uid]);
  const wa = await j('POST', '/api/admin/withdrawal-status', { id: wRow3.id, status: 'approved' }, ATOK);
  check(wa.status === 200, 'W10 re-request approved', wa.d);
  check(near(Number((await row(R1.uid)).balance), avail - wAmt), 'W11 approved withdrawal keeps the deduction (no refund)', Number((await row(R1.uid)).balance));
  const wRow4 = await one('SELECT * FROM withdrawals WHERE id=?', [wRow3.id]);
  check(Number(wRow4.balance_refunded || 0) !== 1 && ['approved', 'completed', 'paid'].includes(String(wRow4.status).toLowerCase()), 'W12 approved row: not refunded, terminal status', { s: wRow4.status, r: wRow4.balance_refunded });

  // ===== 8. RECONCILIATION =================================================
  // Ledger <-> wallets: every commission row's sum per referrer == credited balance increments (minus withdrawals).
  // Scope: THIS suite's users only — the shared test DB carries historical
  // rows from other suites (incl. admin-adjusted balances) that this run did
  // not create and must not reconcile.
  const flUids = [R1.uid, U2.uid, U3.uid, U4.uid, U5.uid, U6.uid];
  const ledger = await all('SELECT referrer_uid, SUM(commission) c FROM referral_commissions WHERE referrer_uid IN (?) GROUP BY referrer_uid', [flUids]);
  let ledgerOk = true;
  check(ledger.length === 3, 'R0 exactly three FL referrers have ledger rows (R1, U2, U3)', ledger.map(l => l.referrer_uid));
  for (const l of ledger) {
    const u = await row(l.referrer_uid);
    const wds = await all('SELECT COALESCE(SUM(amount),0) a FROM withdrawals WHERE uid=? AND status IN ("approved","completed","paid","processing")', [l.referrer_uid]);
    const expected = Number(l.c) - Number(wds[0].a);
    if (!near(Number(u.balance), expected)) { ledgerOk = false; console.log('   mismatch', l.referrer_uid, 'ledger', l.c, 'withdrawn', wds[0].a, 'balance', u.balance); }
  }
  check(ledgerOk, 'R1 for every FL referrer: sum(referral_commissions) - paid withdrawals == wallet balance', null);
  // Admin commission report agrees with the ledger
  const cr = await j('GET', '/api/admin/commission-report?range=all', null, ATOK);
  const crd = (cr.d && cr.d.data) || {};
  const rec = crd.reconciliation || {};
  const crTotal = Number(rec.ledgerSum ?? (crd.allTime && crd.allTime.sum) ?? 0);
  const dbTotal = Number((await one('SELECT SUM(commission) c FROM referral_commissions')).c);
  check(near(crTotal, dbTotal), 'R2 admin commission report allTime ledger sum == DB ledger total (' + dbTotal + ')', { api: crTotal, db: dbTotal });
  check(rec.matched === true, 'R2b report reconciliation flag: ledger == payments.commission (gateway-linked)', rec);
  check(Array.isArray(crd.duplicates) && crd.duplicates.length === 0, 'R2c report finds NO duplicate payment_id in the ledger', crd.duplicates);
  // company settlements recorded per payment (net = gross - commission)
  const cs = await one('SELECT COUNT(*) c FROM company_settlements');
  check(Number(cs.c) >= 5, 'R3 company settlement rows recorded for every settlement', cs.c);
  // payments table: exactly THIS run's four orders (the shared test DB also
  // carries FL_* rows from earlier runs — scope to this run's payment ids).
  const ownPids = [p2, p3, p4, p5];
  const payRows = await all('SELECT * FROM payments WHERE payment_id IN (?)', [ownPids]);
  check(payRows.length === 4 && payRows.every(r => String(r.status) === 'settled'), 'R4 payments: 4 settled rows, one per payment of THIS run', payRows.map(r => r.status));
  check(payRows.filter(r => String(r.currency) === 'USDT').length === 2 && payRows.filter(r => String(r.currency) === 'INR').length === 2, 'R5 INR/USDT recorded separately (2 INR + 2 USDT own orders)', null);
  // U6's admin-approved manual deposit settles as its own USDT order row.
  const u6Pay = await all("SELECT * FROM payments WHERE payment_id LIKE 'USDTDEP\\_%' AND uid=?", [U6.uid]);
  check(u6Pay.length === 1 && String(u6Pay[0].currency) === 'USDT' && String(u6Pay[0].status) === 'settled', 'R5b manual USDT deposit settled as its own USDT order row', u6Pay.map(r => ({ c: r.currency, s: r.status })));
  // platform stats active users grew by activated FL users
  const ps = await j('GET', '/api/local/node?path=platformStats', null, ATOK);
  const psData = ps.d && (ps.d.value || ps.d.data || ps.d);
  const liveActive = Number((psData && (psData.activeUsers ?? psData.active_users)) || 0);
  const [[dbActive]] = await db.query("SELECT COUNT(*) c FROM users WHERE LOWER(COALESCE(activation_status,'')) IN ('active','activated','successful','paid') OR COALESCE(totaldeposit,total_deposit,0) > 0");
  check(liveActive === Number(dbActive.c), 'R6 platform activeUsers == DB count (' + dbActive.c + ')', { api: liveActive, db: Number(dbActive.c) });

  // ===== 9. Rendered UI (real pages) ========================================
  const tp = await loadPage('Team.html', { token: R1.token, user: { uid: R1.uid, email: R1.email, name: 'FL R' }, waitMs: 5000 });
  const td = tp.window.document;
  const txtOf = id => ((td.getElementById(id) || {}).textContent || '').trim();
  await new Promise(r => setTimeout(r, 800));
  // Live tree now includes U6 (R1's 3rd direct, activated in phase 6):
  // direct = U2,U5,U6 = 3; active = all three = 3; indirect = U3,U4 = 2; total = 5.
  check(txtOf('directRef').includes('3'), 'UI1 Team page Direct = 3 (U2,U5,U6)', txtOf('directRef'));
  check(txtOf('activeDirectRef').includes('3'), 'UI2 Team page Active Direct = 3', txtOf('activeDirectRef'));
  check(txtOf('indirectRef').includes('2'), 'UI3 Team page Indirect = 2', txtOf('indirectRef'));
  check(txtOf('totalTeam').includes('5'), 'UI4 Team page Total Team = 5', txtOf('totalTeam'));

  // ===== 10. REFUNDS/REVERSALS AUDIT (existing behaviour only) =============
  // The ONLY reversal that exists: withdrawal rejection refund (W1-W9 above).
  // Payment refunds / partial refunds / commission clawback: NO endpoints exist.
  const refundRoutes = ['/api/admin/payment-refund', '/api/payments/refund', '/api/admin/refund', '/api/admin/commission-reverse'];
  let anyRefund = false;
  for (const rt of refundRoutes) { const rr = await j('POST', rt, { paymentId: 'x' }, ATOK); if (rr.status !== 404) anyRefund = true; }
  check(!anyRefund, 'AUDIT-1 no payment-refund/reversal endpoints exist (documented gap — NOT implemented per instruction #9)', null);

  console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
} finally {
  await db.end();
}
process.exit(fail ? 1 : 0);
