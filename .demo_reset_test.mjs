// ---------------------------------------------------------------------------
// DEMO DATA & RESET CENTER — regression suite (owner request 2026-10-20)
//
// Proves, against the isolated earningpay_test database (never live):
//   S1  reset endpoints refuse non-admin callers
//   S2  run requires confirm:"RESET"
//   S3  the Main Admin can never be marked as demo
//   S4  explicit marking registry + environment reporting
//   S5  dry-run preview reports exact record counts + cross-boundary rows
//   S6  preview changes nothing
//   S8  wallets scope deletes only demo rows, zeroes demo money, keeps
//       real users / cross-boundary commission / calculated counters intact
//   S9  concurrent operations are refused while the named lock is held
//   S10 stats scope zeroes derived counters only (money untouched)
//   S11 users scope removes demo accounts (+auth rows), preserves real
//       users and admin authentication
//   S12 full reset needs the typed RESET, preserves packages, commission
//       rates, payment configuration and real referral history
//   S13 the recovery snapshot contains the exact deleted rows and no
//       credential material
//   S14 every operation lands in the audit trail with counts + environment
//   S16 settlement idempotency and the50% ₹100 commission rule still hold
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';
import zlib from 'zlib';

const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const rows2 = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };
// Raw balance writes must keep the balance_inr / balance_usdt / totalbalance
// mirrors consistent — the same invariant every production writer upholds
// (verified by .e2e_postcleanup's whole-table mirror check).
const setBalance = async (uid, val) => {
  await db.query('UPDATE users SET balance=?, balance_inr=?, totalbalance=?, balance_usdt=? WHERE uid=?',
    [val, val, val, Number((val / 100).toFixed(4)), uid]);
};

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

try {
  // Self-cleaning start: this suite owns the registry in the isolated test DB.
  await db.query('DELETE FROM demo_users');
  const ts = String(Date.now()).slice(-9);
  const ADMIN = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

  // ---- setup: admin session + isolated actors --------------------------------
  const pl = await j('POST', '/api/admin/panel-login', { userId: ADMIN.email, password: ADMIN.password });
  check(pl.status === 200 && !!pl.d.token, 'setup: admin panel login', pl.status);
  const TOK = pl.d.token;

  const rr = await j('POST', '/api/auth/register', { email: `drR${ts}@test.local`, password: 'pass1234', name: 'DR Real', phone: '96' + ts });
  check(rr.status === 200, 'setup: real referrer registered', rr.status);
  const R = { uid: rr.d.uid, token: rr.d.token };
  const rCode = String((await one('SELECT referral_code FROM users WHERE uid=?', [R.uid])).referral_code);
  const d1 = await j('POST', '/api/auth/register', { email: `drD1${ts}@test.local`, password: 'pass1234', referralCode: rCode, name: 'DR Demo1', phone: '95' + ts });
  const D1 = { uid: d1.d.uid, token: d1.d.token };
  const d2 = await j('POST', '/api/auth/register', { email: `drD2${ts}@test.local`, password: 'pass1234', name: 'DR Demo2', phone: '94' + ts });
  const D2 = { uid: d2.d.uid, token: d2.d.token };

  // Real settlements (the ₹100 D1 purchase credits a commission to REAL R).
  const pay1 = 'DR_' + ts + '_1', pay2 = 'DR_' + ts + '_2';
  const s1 = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: pay1, transactionId: pay1, currency: 'INR', packageAmount: 100, packageName: 'DR pkg' }, uid: D1.uid }, D1.token);
  check(s1.status === 200 && !s1.d.error, 'setup: D1 ₹100 settled through the real service', s1.d);
  const s2 = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: pay2, transactionId: pay2, currency: 'INR', packageAmount: 200, packageName: 'DR pkg2' }, uid: D2.uid }, D2.token);
  check(s2.status === 200 && !s2.d.error, 'setup: D2 ₹200 settled', s2.d);

  // Real user money that must survive everything + demo rows across tables.
  const rBalNow = Number((await one('SELECT balance FROM users WHERE uid=?', [R.uid])).balance);
  await setBalance(R.uid, rBalNow + 500);
  const wdCols = 'id, uid, user_id, amount, currency, method, status, balance_deducted, balance_refunded, created_at, updated_at';
  await db.query(`INSERT INTO withdrawals (${wdCols}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['WD_DR_' + ts, R.uid, R.uid, 100, 'INR', 'UPI', 'pending', 1, 0, Date.now(), Date.now()]);
  await db.query(`INSERT INTO withdrawals (${wdCols}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['WDD1_' + ts, D1.uid, D1.uid, 50, 'INR', 'UPI', 'pending', 1, 0, Date.now(), Date.now()]);
  // An APPROVED demo withdrawal: it counts toward the platform's Total
  // Withdrawals stat, so the post-reset recalculation is observable.
  await db.query(`INSERT INTO withdrawals (${wdCols}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['WDDA_' + ts, D1.uid, D1.uid, 25, 'INR', 'UPI', 'approved', 1, 0, Date.now(), Date.now()]);
  await db.query('INSERT INTO deposits (deposit_id, uid, currency, amount) VALUES (?,?,?,?)', ['DEP_' + ts, D1.uid, 'INR', 100]);
  await db.query('INSERT INTO support_tickets (ticket_id, uid, subject, message, created_at, updated_at) VALUES (?,?,?,?,?,?)', ['TK' + ts, D1.uid, 'Demo issue', 'help', Date.now(), Date.now()]);
  await db.query('INSERT INTO notifications (user_id) VALUES (?)', [D1.uid]);
  await db.query('INSERT IGNORE INTO agent_applications (uid) VALUES (?)', [D2.uid]);
  await db.query('INSERT IGNORE INTO spin_history (uid, spin_day, created_at) VALUES (?,?,?)', [D1.uid, new Date(), Date.now()]);
  await db.query('INSERT IGNORE INTO referral_stats (uid) VALUES (?)', [D1.uid]);
  await db.query('INSERT IGNORE INTO user_team_stats (uid, updated_at) VALUES (?,NOW())', [D1.uid]);
  await db.query('UPDATE users SET total_earning = 250, totalEarning = 250 WHERE uid=?', [D1.uid]);

  // ---- S1 authorization -------------------------------------------------------
  const noAuth = await j('GET', '/api/admin/demo-reset/state');
  check(noAuth.status === 401 || noAuth.status === 403, 'S1 unauthenticated request refused', noAuth.status);
  const userAuth = await j('GET', '/api/admin/demo-reset/state', null, D2.token);
  check(userAuth.status === 401 || userAuth.status === 403, 'S1 regular user refused on reset endpoints', userAuth.status);

  // ---- S2 confirmation contract ----------------------------------------------
  const noConfirm = await j('POST', '/api/admin/demo-reset/run', { scope: 'wallets' }, TOK);
  check(noConfirm.status === 400, 'S2 run without confirm:"RESET" refused', noConfirm.status);

  // ---- S3 admin protection ----------------------------------------------------
  const mkAdmin = await j('POST', '/api/admin/demo-reset/mark', { uids: ['UM0001'] }, TOK);
  check(mkAdmin.status === 200 && (mkAdmin.d.refused || []).includes('UM0001'), 'S3 Main Admin can never be marked as demo', mkAdmin.d);

  // ---- S4 marking registry ----------------------------------------------------
  const mk = await j('POST', '/api/admin/demo-reset/mark', { uids: [D1.uid, D2.uid], note: 'suite seeds' }, TOK);
  check(mk.status === 200 && (mk.d.marked || []).length === 2, 'S4 demo users marked in the registry', mk.d);
  const st = await j('GET', '/api/admin/demo-reset/state', null, TOK);
  check(st.status === 200 && st.d.environment === 'earningpay_test' && (st.d.demoUsers || []).length === 2,
    'S4 state reports live environment + registry', { env: st.d.environment, n: (st.d.demoUsers || []).length });

  // ---- S5/S6 dry-run preview --------------------------------------------------
  const balBefore = await one('SELECT balance, totaldeposit, total_earning FROM users WHERE uid=?', [D1.uid]);
  const pv = await j('POST', '/api/admin/demo-reset/preview', { scope: 'wallets' }, TOK);
  check(pv.status === 200 && pv.d.dryRun === true, 'S5 preview flagged as dry run', pv.d && pv.d.dryRun);
  check(pv.d.tableCounts.withdrawals.rows === 2, 'S5 preview counts demo withdrawals exactly', pv.d.tableCounts.withdrawals);
  check(pv.d.tableCounts.deposits.rows === 1, 'S5 preview counts demo deposits', pv.d.tableCounts.deposits);
  check(pv.d.tableCounts.processed_payments.rows === 2, 'S5 preview counts demo settlements', pv.d.tableCounts.processed_payments);
  check(pv.d.tableCounts.withdrawals.ownerColumn === 'uid', 'S5 owner-column contract shown in the report', pv.d.tableCounts.withdrawals);
  check(pv.d.crossBoundaryLeftUntouched.referralCommissionRowsFromRealReferrers === 1,
    'S5 cross-boundary commission (real referrer) reported, not taken', pv.d.crossBoundaryLeftUntouched);
  const balAfterPv = await one('SELECT balance, totaldeposit, total_earning FROM users WHERE uid=?', [D1.uid]);
  check(JSON.stringify(balBefore) === JSON.stringify(balAfterPv), 'S6 preview changed nothing', { balBefore, balAfterPv });

  // ---- S8 wallets scope -------------------------------------------------------
  const rw = await j('POST', '/api/admin/demo-reset/run', { scope: 'wallets', confirm: 'RESET' }, TOK);
  check(rw.status === 200 && rw.d.success === true, 'S8 wallets reset succeeds', rw.d && rw.d.error);
  check(rw.d.deleted.withdrawals === 2 && rw.d.deleted.deposits === 1 && rw.d.deleted.processed_payments === 2,
    'S8 deleted counts reported accurately', rw.d.deleted);
  check(!!rw.d.backupId, 'S8 recovery-point snapshot recorded before deletion', rw.d.backupId);
  const d1After = await one('SELECT balance, totaldeposit, total_deposit, total_earning FROM users WHERE uid=?', [D1.uid]);
  check(Number(d1After.balance) === 0 && Number(d1After.totaldeposit) === 0, 'S8 demo wallet + Total Deposit zeroed server-side', d1After);
  check(Number(d1After.totaldeposit) === Number(d1After.total_deposit), 'S8 canonical + mirror deposit columns stay consistent', d1After);
  check(Number(d1After.total_earning) === 250,
    'S8 wallets scope leaves calculated earning counters to the stats scope', d1After);
  const wdLeft = await rows2('SELECT id FROM withdrawals WHERE uid IN (?,?)', [D1.uid, D2.uid]);
  check(wdLeft.length === 0, 'S8 demo withdrawal rows gone', wdLeft.length);
  const rWd = await one('SELECT id FROM withdrawals WHERE uid=?', [R.uid]);
  check(!!rWd, 'S8 real user withdrawal untouched', !!rWd);
  const rBal = await one('SELECT balance FROM users WHERE uid=?', [R.uid]);
  check(Number(rBal.balance) >= 500, 'S8 real user balance untouched', rBal);
  const xcomm = await rows2('SELECT id FROM referral_commissions WHERE buyer_uid=? AND referrer_uid=?', [D1.uid, R.uid]);
  check(xcomm.length === 1, 'S8 cross-boundary commission row preserved', xcomm.length);

  // I-5: dashboard totals RECALCULATED (not hand-zeroed) with the existing
  // logic — platform_stats.total_withdrawals must now equal an independent
  // replication of the server's completed-withdrawal formula over the rows
  // that remain after the demo withdrawal was deleted.
  const [[pw]] = await db.query('SELECT total_withdrawals FROM platform_stats LIMIT 1');
  const [[sums]] = await db.query(
    "SELECT COALESCE(SUM(amount),0) AS totalAmount, " +
    "COALESCE(SUM(CASE WHEN UPPER(currency)='USDT' THEN amount ELSE 0 END),0) AS usdtAmount " +
    "FROM withdrawals WHERE LOWER(COALESCE(status,'')) IN " +
    "('approved','completed','complete','processed','paid','success','successful','sent','done')");
  const expectedTw = Number(sums.totalAmount) + Number(sums.usdtAmount) * 99;
  check(Math.abs(Number(pw.total_withdrawals) - expectedTw) < 0.01,
    'S8b platform Total Withdrawals recalculated from the surviving ledger rows',
    { platform: Number(pw.total_withdrawals), expected: expectedTw });

  // ---- S9 concurrency lock ----------------------------------------------------
  const lockConn = await mysql.createConnection(dbConfig());
  await lockConn.query("SELECT GET_LOCK('ep_demo_reset_center', 0) AS l");
  const busy = await j('POST', '/api/admin/demo-reset/run', { scope: 'stats', confirm: 'RESET' }, TOK);
  check(busy.status === 409, 'S9 concurrent operation refused while the lock is held', busy.status);
  await lockConn.query("SELECT RELEASE_LOCK('ep_demo_reset_center')");
  await lockConn.end();

  // ---- S10 stats scope (calculated vs stored) ---------------------------------
  await setBalance(D1.uid, 75);
  const rs = await j('POST', '/api/admin/demo-reset/run', { scope: 'stats', confirm: 'RESET' }, TOK);
  check(rs.status === 200 && rs.d.success === true, 'S10 stats reset succeeds', rs.d && rs.d.error);
  const d1s = await one('SELECT total_earning, totalEarning, balance FROM users WHERE uid=?', [D1.uid]);
  check(Number(d1s.total_earning) === 0 && Number(d1s.totalEarning) === 0, 'S10 derived earning counters zeroed', d1s);
  check(Number(d1s.balance) === 75, 'S10 stats scope never touches money', d1s);

  // ---- S11 users scope --------------------------------------------------------
  const ru2 = await j('POST', '/api/admin/demo-reset/run', { scope: 'users', confirm: 'RESET' }, TOK);
  check(ru2.status === 200 && ru2.d.usersDeleted === 2, 'S11 demo accounts removed', ru2.d);
  check(!(await one('SELECT uid FROM users WHERE uid=?', [D1.uid])), 'S11 demo user row deleted from users');
  check(!(await one('SELECT uid FROM auth_accounts WHERE uid=?', [D1.uid])), 'S11 demo auth row deleted');
  check(!!(await one('SELECT uid FROM users WHERE uid=?', [R.uid])), 'S11 real user survives');
  const relogin = await j('POST', '/api/admin/panel-login', { userId: ADMIN.email, password: ADMIN.password });
  check(relogin.status === 200 && !!relogin.d.token, 'S11 admin authentication preserved', relogin.status);

  // ---- S12 full reset ---------------------------------------------------------
  const d3 = await j('POST', '/api/auth/register', { email: `drD3${ts}@test.local`, password: 'pass1234', name: 'DR Demo3', phone: '93' + ts });
  const D3 = { uid: d3.d.uid };
  await j('POST', '/api/admin/demo-reset/mark', { uids: [D3.uid] }, TOK);
  await db.query('INSERT INTO deposits (deposit_id, uid, currency, amount) VALUES (?,?,?,?)', ['DEP3_' + ts, D3.uid, 'INR', 100]);
  await db.query('INSERT INTO support_tickets (ticket_id, uid, subject, message, created_at, updated_at) VALUES (?,?,?,?,?,?)', ['TK3' + ts, D3.uid, 't', 'm', Date.now(), Date.now()]);
  const badAll = await j('POST', '/api/admin/demo-reset/run', { scope: 'all', confirm: 'YES' }, TOK);
  check(badAll.status === 400, 'S12 full reset requires the exact typed RESET', badAll.status);
  const pkgBefore = JSON.stringify(await rows2('SELECT code, amount, currency, commission_rate, active FROM packages ORDER BY code'));
  const optBefore = JSON.stringify(await rows2('SELECT * FROM payment_options ORDER BY method'));
  const ra = await j('POST', '/api/admin/demo-reset/run', { scope: 'all', confirm: 'RESET' }, TOK);
  check(ra.status === 200 && ra.d.success === true, 'S12 full reset succeeds with typed RESET', ra.d && ra.d.error);
  check(!!ra.d.backup && !!ra.d.backup.file && ra.d.backup.verified === true && !!ra.d.backup.sha256,
    'S12 run executed a VERIFIED mysqldump backup (checksum + scratch restore) before deleting',
    ra.d.backup === null ? 'backup=null (hook not reached)' : ra.d.backup);
  check(JSON.stringify(await rows2('SELECT code, amount, currency, commission_rate, active FROM packages ORDER BY code')) === pkgBefore,
    'S12 packages + commission rates untouched');
  check(JSON.stringify(await rows2('SELECT * FROM payment_options ORDER BY method')) === optBefore,
    'S12 payment configuration untouched');
  check(!(await one('SELECT uid FROM users WHERE uid=?', [D3.uid])), 'S12 full reset removed the demo account');
  check(!!(await one('SELECT uid FROM users WHERE uid=?', [R.uid])), 'S12 real user survives the full reset');
  check(!!(await one("SELECT uid FROM users WHERE uid='UM0001'")),
    'S12 Main Admin account intact');
  const rCommLeft = await rows2('SELECT id FROM referral_commissions WHERE referrer_uid=?', [R.uid]);
  check(rCommLeft.length === 1, 'S12 real referrer commission history survives the full reset', rCommLeft.length);
  const st2 = await j('GET', '/api/admin/demo-reset/state', null, TOK);
  check(st2.status === 200 && (st2.d.demoUsers || []).length === 0, 'S12 registry empty after full reset', st2.d.demoUsers);

  // ---- S13 recovery snapshot --------------------------------------------------
  const bk = await one('SELECT * FROM demo_reset_backups WHERE id=?', [rw.d.backupId]);
  check(!!bk && !!bk.snapshot_gzip, 'S13 recovery snapshot stored', !!bk);
  if (bk && bk.snapshot_gzip) {
    const snap = JSON.parse(zlib.gunzipSync(bk.snapshot_gzip).toString('utf8'));
    const wdSnap = (snap.tables.withdrawals || []).map(r => String(r.id));
    check(wdSnap.includes('WDD1_' + ts), 'S13 snapshot contains the exact deleted rows (restorable)', wdSnap);
    check(JSON.stringify(snap).indexOf('password_hash') < 0, 'S13 snapshot carries no credential material');
  }

  // ---- S14 audit trail --------------------------------------------------------
  const aud = await rows2("SELECT action, admin_uid, metadata_json FROM admin_action_ledger_v2 WHERE action LIKE 'demo_reset%' ORDER BY id ASC");
  const names = aud.map(a => a.action);
  check(names.includes('demo_reset_mark') && names.includes('demo_reset_wallets') &&
    names.includes('demo_reset_users') && names.includes('demo_reset_all'),
    'S14 audit entries recorded per operation', names);
  const walletAudit = aud.find(a => a.action === 'demo_reset_wallets');
  const meta = JSON.parse(walletAudit.metadata_json);
  check(!!meta.environment && !!meta.rowCounts && Number(meta.demoUserCount) === 2 && !!walletAudit.admin_uid,
    'S14 audit carries admin id, environment and affected counts', meta);

  // ---- S16 business logic preserved ------------------------------------------
  const f1 = await j('POST', '/api/auth/register', { email: `drF1${ts}@test.local`, password: 'pass1234', name: 'DR Fresh', phone: '92' + ts });
  const F1 = { uid: f1.d.uid, token: f1.d.token };
  const fp = 'DRF_' + ts;
  const fs1 = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: fp, transactionId: fp, currency: 'INR', packageAmount: 100, packageName: 'Fresh pkg' }, uid: F1.uid }, F1.token);
  const fs2 = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: fp, transactionId: fp, currency: 'INR', packageAmount: 100, packageName: 'Fresh pkg' }, uid: F1.uid }, F1.token);
  const settled1 = fs1.d.settled === true || (fs1.d.data && fs1.d.data.settled === true);
  const dup2 = fs2.d.duplicate === true || (fs2.d.data && fs2.d.data.duplicate === true);
  check(fs1.status === 200 && settled1 && dup2, 'S16 settlement idempotency preserved after resets', { a: fs1.d, b: fs2.d });
  const f1Code = String((await one('SELECT referral_code FROM users WHERE uid=?', [F1.uid])).referral_code);
  const f2 = await j('POST', '/api/auth/register', { email: `drF2${ts}@test.local`, password: 'pass1234', referralCode: f1Code, name: 'DR Fresh2', phone: '91' + ts });
  const F2 = { uid: f2.d.uid, token: f2.d.token };
  const gp = 'DRG_' + ts;
  await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: gp, transactionId: gp, currency: 'INR', packageAmount: 100, packageName: 'Fresh pkg' }, uid: F2.uid }, F2.token);
  const comm = await one('SELECT commission, commission_rate FROM referral_commissions WHERE payment_id=?', [gp]);
  check(!!comm && Number(comm.commission) === 50 && Number(comm.commission_rate) === 0.5,
    'S16 ₹100 package still pays the configured50% commission after resets', comm);

  // Cleanup: only the registry marks go. The fresh users' settlements,
  // commission rows and gateway payment rows are left as a MATCHED pair —
  // deleting one side breaks the system-health ledger reconciliation
  // (refSum vs paySum), and the referrer's credited balance pairs with its
  // commission row. Same residue model as every other suite in this repo.
  await j('POST', '/api/admin/demo-reset/unmark', { uids: [F1.uid, F2.uid] }, TOK);
  await db.query('DELETE FROM demo_users WHERE uid IN (?,?)', [F1.uid, F2.uid]);

  // ---- UI (jsdom): the panel section renders + registry flow works ----------
  const uiU = await j('POST', '/api/auth/register', { email: `drUI${ts}@test.local`, password: 'pass1234', name: 'DR UI', phone: '90' + ts });
  check(uiU.status === 200, 'UI: demo candidate registered', uiU.status);
  const up = await loadPage('admin_2.html', { waitMs: 5000, autoAnswerPopups: true });
  check((up.pageErrors || []).length === 0, 'UI admin panel executes with no page errors', (up.pageErrors || []).slice(0, 2));
  await up.window.localStorage.setItem('earningpay_admin_token', TOK);
  await up.window.eval("window.switchTab('demo-reset'); window.loadDemoResetCenter(); 'ok'");
  await new Promise(r => setTimeout(r, 900));
  const uiState = JSON.parse(await up.window.eval(`JSON.stringify({
    visible: !document.getElementById('tab-demo-reset').classList.contains('hidden'),
    nav: !!document.getElementById('nav-demo-reset'),
    cards: document.querySelectorAll('#dr-scopes > div').length,
    env: (document.getElementById('dr-env')||{}).textContent,
    lock: (document.getElementById('dr-lock')||{}).textContent
  })`));
  check(uiState.visible && uiState.nav, 'UI Demo Reset Center opens from the Danger Zone nav item', uiState);
  check(uiState.cards === 5, 'UI all five reset scopes rendered', uiState.cards);
  check(uiState.env === 'earningpay_test', 'UI environment banner shows the live database', uiState.env);
  await up.window.eval(`(function(){ document.getElementById('dr-uid').value = ${JSON.stringify(uiU.d.uid)}; window.demoResetMark(); return true; })()`);
  await new Promise(r => setTimeout(r, 1000));
  const regTxt = String(await up.window.eval(`(document.getElementById('dr-registry')||{}).textContent || ''`));
  check(regTxt.indexOf(uiU.d.uid) >= 0, 'UI marking a demo user updates the registry table', regTxt.slice(0, 90));
  await up.window.eval(`(function(){ window.demoResetUnmark(${JSON.stringify(uiU.d.uid)}); return true; })()`);
  await new Promise(r => setTimeout(r, 1200));
  const regTxt2 = String(await up.window.eval(`(document.getElementById('dr-registry')||{}).textContent || ''`));
  check(regTxt2.indexOf(uiU.d.uid) < 0, 'UI unmarking removes the row and deletes no data', regTxt2.slice(0, 90));

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} finally {
  await db.end();
}
process.exit(fail ? 1 : 0);
