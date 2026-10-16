// Reproduce the reported browser bugs against the live preview (before fixes).
import { loadPage, textOf, bodyHas } from './.e2e_browser.mjs';

import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const em = 'repro2_' + ts + '@test.local';
let r = await j('POST', '/api/auth/register', { email: em, password: 'pass123', name: 'Repro Two', phone: '9111111111' });
if (r.status !== 200) { console.log('register failed', r.status, r.d); process.exit(1); }
const uid = r.d.uid, tok = r.d.token;
const user = { uid, authUid: r.d.authUid, email: em, name: 'Repro Two', phone: '9111111111', token: tok };
console.log('user', uid, r.d.referralCode);

// --- PROFILE PAGE ---
{
  const p = await loadPage('Profile.html', { token: tok, user, waitMs: 4000 });
  console.log('== PROFILE ==');
  console.log('userName  :', JSON.stringify(textOf(p.window, 'userName')));
  console.log('userPhone :', JSON.stringify(textOf(p.window, 'userPhone')));
  console.log('userUid   :', JSON.stringify(textOf(p.window, 'userUid')));
  console.log('userNick  :', JSON.stringify(textOf(p.window, 'userNickname')));
  console.log('adminId   :', JSON.stringify(textOf(p.window, 'adminId')));
  console.log('agentStat :', JSON.stringify(textOf(p.window, 'agentStatus')));
  console.log('agentId   :', JSON.stringify(textOf(p.window, 'agentId')));
  console.log('moduleErr :', p.window.__MODULE_ERRORS__);
  console.log('pageErr   :', p.pageErrors.slice(0, 6));
  console.log('consoleErr:', p.consoleLogs.slice(0, 6));
  p.dom.window.close();
}

// --- TEAM PAGE ---
{
  const t = await loadPage('Team.html', { token: tok, user, waitMs: 4000 });
  const doc = t.window.document;
  console.log('== TEAM ==');
  console.log('refLink   :', JSON.stringify(textOf(t.window, 'refLink')));
  console.log('refCode   :', JSON.stringify(textOf(t.window, 'refCode')));
  console.log('body has "Your Referrer ID":', bodyHas(t.window, 'Referrer ID'));
  console.log('body has "COPY"/"Copy":', bodyHas(t.window, 'COPY') || bodyHas(t.window, 'Copy'));
  console.log('moduleErr :', t.window.__MODULE_ERRORS__);
  console.log('pageErr   :', t.pageErrors.slice(0, 6));
  console.log('consoleErr:', t.consoleLogs.slice(0, 6));
  t.dom.window.close();
}

// --- PURCHASE 200 then HOME DASHBOARD ---
const payId = 'REPRO_H_' + ts;
const s = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: payId, transactionId: payId, paymentStatus: 'successful', currency: 'INR', packageAmount: 200, packageName: 'Gold' }, uid }, tok);
console.log('== SETTLE ==', s.status, JSON.stringify(s.d).slice(0, 250));

{
  const h = await loadPage('Home.html', { token: tok, user, waitMs: 5000 });
  console.log('== HOME ==');
  for (const id of ['total-deposit', 'total-balance', 'total-earning', 'monthly-earning', 'yesterday-earning', 'today-earning']) {
    console.log(id.padEnd(18), JSON.stringify(textOf(h.window, id)));
  }
  console.log('moduleErr :', h.window.__MODULE_ERRORS__);
  console.log('pageErr   :', h.pageErrors.slice(0, 8));
  console.log('consoleErr:', h.consoleLogs.slice(0, 8));
  h.dom.window.close();
}
process.exit(0);
