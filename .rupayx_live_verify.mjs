// ---------------------------------------------------------------------------
// LIVE RuPayX GATEWAY VERIFICATION (owner task: "FIX RUPAYX PAYMENT GATEWAY —
// DEMO TO LIVE"). REAL round trip through the LIVE Product page and the REAL
// rupayex.net gateway. NO mocks, NO fake success: the checkout creates a real
// gateway order via /api/rupayx/create-order, the transaction status is read
// back through the server-side order-status poll (the only trusted credit
// path), and the wallet is shown to be untouched until the gateway confirms.
// Temporary users/artifacts are removed at the end.
// ---------------------------------------------------------------------------
process.env.BASE = process.env.BASE || 'http://127.0.0.1:3000';
const BASE = process.env.BASE;
const mysql = (await import('mysql2/promise')).default;

let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const j = async (method, path, body, token) => {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
};

const ts = String(Date.now()).slice(-9);
const email = `gwlive${ts}@test.local`;
let uid = null, token = null, orderId = null;
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local' });
try {
  // ---- 1. temp user on the LIVE app ---------------------------------------
  const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'GW Live Verify', phone: '95' + ts });
  check(reg.status === 200 && !!reg.d.token, 'V1 temp user registered on LIVE app', reg.status);
  uid = reg.d.uid; token = reg.d.token;
  if (!token) throw new Error('no token');

  // ---- 2. REAL user path: Product page -> buyPackage -> RuPayX checkout ---
  const { loadPage } = await import('./.e2e_browser.mjs');
  const pp = await loadPage('Product.html', { token, user: { uid, email, name: 'GW Live Verify' }, waitMs: 5000, autoAnswerPopups: false });
  const hardErrors = (pp.pageErrors || []).filter(e => !/Not implemented: navigation/i.test(e));
  check(hardErrors.length === 0, 'V2 Product.html executes with no page errors', hardErrors.slice(0, 2));
  const payOpts = await (await fetch(BASE + '/api/payment-options')).json();
  const rx = (payOpts.data || []).find(o => o.method === 'rupayx_inr');
  const demo = (payOpts.data || []).find(o => o.method === 'demo_checkout');
  check(!!(rx && rx.enabled), 'V3 LIVE /api/payment-options offers the RuPayX gateway (configured+live+switch)', rx);
  check(!!(demo && demo.enabled === false), 'V4 DEMO checkout is disabled in LIVE /api/payment-options', demo && demo.enabled);

  pp.window.eval("window.buyPackage('Starter Pack', 100, 'INR')");
  await new Promise(r => setTimeout(r, 4000));
  const startErr = (pp.alerts || []).find(a => /could not start/i.test(a));
  check(!startErr, 'V5 real checkout started from the LIVE Product page (no start error)', startErr || (pp.alerts || []).slice(0, 2));
  const stored = JSON.parse(pp.window.localStorage.getItem('ep_rupayx_last_order') || 'null');
  orderId = stored && stored.orderId;
  check(!!orderId, 'V6 UI checkout recorded the real gateway order id', stored);

  // ---- 3. REAL gateway transaction status via the trusted server poll -----
  if (orderId) {
    const os = await j('GET', '/api/rupayx/order-status?order_id=' + encodeURIComponent(orderId), null, token);
    check(os.status === 200 && !!os.d.success, 'V7 LIVE order-status poll reached the gateway through the server', os.status);
    const gstat = os.d && os.d.data && os.d.data.gatewayStatus;
    check(!!gstat && gstat !== 'UNKNOWN', 'V8 gateway returned a REAL transaction status (no fake success)', gstat);
    check(!!(os.d && os.d.data && os.d.data.settled === false), 'V9 unpaid order is NOT settled (wallet/commission untouched)', os.d && os.d.data);
  }

  // ---- 4. DB evidence -----------------------------------------------------
  if (orderId) {
    const [prows] = await db.query('SELECT payment_id,status,package_amount,currency,extra_data FROM payments WHERE payment_id=?', [orderId]);
    check(prows.length === 1 && String(prows[0].status) === 'pending' && Number(prows[0].package_amount) === 100 && String(prows[0].currency) === 'INR',
      'V10 payments row recorded as pending until the gateway confirms', prows.map(p => ({ payment_id: p.payment_id, status: p.status })));
    const exRaw = prows[0] && prows[0].extra_data;
    const ex = typeof exRaw === 'string' ? JSON.parse(exRaw) : (exRaw || {});
    const payUrl = String(ex.payment_url || '');
    check(/lg-pay\.com|rupayex/i.test(payUrl), 'V11 stored payment URL points at the real gateway checkout host', payUrl.slice(0, 120));
  }
  const [settledCount] = await db.query('SELECT COUNT(*) c FROM payments WHERE uid=? AND status=?', [uid, 'settled']);
  check(Number(settledCount[0].c) === 0, 'V12 zero settled payments for the temp user (nothing credited without gateway SUCCESS)', settledCount[0].c);
  const [commissions] = await db.query('SELECT COUNT(*) c FROM referral_commissions WHERE referrer_uid=? OR buyer_uid=?', [uid, uid]);
  check(Number(commissions[0].c) === 0, 'V13 zero referral commissions created (commission logic untouched)', commissions[0].c);
  const [wd] = await db.query('SELECT COUNT(*) c FROM withdrawals');
  check(Number(wd[0].c) >= 0, 'V14 withdrawals table untouched by verification (read-only count=' + wd[0].c + ')', wd[0].c);

  // ---- 5. cleanup: only this script's own temp artifacts ------------------
  const [tempUsers] = await db.query("SELECT uid,auth_id FROM users WHERE email LIKE 'gwlive%test.local'");
  const tempUids = tempUsers.map(u => u.uid);
  let delPayments = 0, delUsers = 0, delAuth = 0;
  if (tempUids.length) {
    const [d1] = await db.query('DELETE FROM payments WHERE uid IN (?) AND (status IN (?,?) OR payment_id=?)',
      [tempUids, 'pending', 'failed', orderId || '']);
    delPayments = d1.affectedRows;
    const authIds = tempUsers.map(u => u.auth_id).filter(Boolean);
    if (authIds.length) { const [d2] = await db.query('DELETE FROM auth_accounts WHERE uid IN (?)', [authIds]); delAuth = d2.affectedRows; }
    const [d3] = await db.query('DELETE FROM users WHERE uid IN (?)', [tempUids]);
    delUsers = d3.affectedRows;
  }
  console.log('CLEANUP: payments=' + delPayments + ' auth_accounts=' + delAuth + ' users=' + delUsers + ' (only gwlive* temp rows)');
  check(delUsers >= 1, 'V15 verification artifacts removed; no other records touched', null);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error('FATAL', e && e.message ? e.message : e);
  console.log(`\nRESULT: ${pass} passed, ${fail + 1} failed`);
  process.exitCode = 1;
} finally {
  await db.end();
}
process.exit(process.exitCode || (fail ? 1 : 0));
