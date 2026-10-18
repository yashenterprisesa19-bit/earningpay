// Probe the live preview API for Issues 1/4/7. Never prints credentials.
import fs from 'fs';
const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const login = await fetch(BASE + '/api/admin/panel-login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: creds.email, password: creds.password })
}).then(r => r.json());
const tok = login.token || login.d?.token;
if (!tok) { console.log('LOGIN FAIL', JSON.stringify(login).slice(0, 200)); process.exit(1); }
const H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };

const node = async p => (await fetch(BASE + '/api/local/node?path=' + encodeURIComponent(p), { headers: H })).json();
console.log('platformStats/activeUsers      =', JSON.stringify(await node('platformStats/activeUsers')));
console.log('platformStats/totalWithdrawals =', JSON.stringify(await node('platformStats/totalWithdrawals')));

const all = await fetch(BASE + '/api/admin/all-data', { headers: H }).then(r => r.json());
const d = all.data || {};
const num = v => Number(v) || 0;
const users = Array.isArray(d.users) ? d.users : [];
const inrFromUsers = users.reduce((s, u) => s + num(u.totaldeposit ?? u.total_deposit ?? u.deposit ?? u.inr_deposit ?? u.totalDeposit ?? u.deposit_amount), 0);
const usdtFromUsers = users.reduce((s, u) => s + num(u.total_usdt_deposit ?? u.usdt_deposit ?? u.totalUsdtDeposit ?? u.usdtDeposit), 0);
console.log('users rows =', users.length, '| INR per renderUsersTable =', inrFromUsers, '| USDT per renderUsersTable =', usdtFromUsers);

const rows = [];
for (const t of ['deposits', 'payments', 'processed_payments']) for (const r of (Array.isArray(d[t]) ? d[t] : [])) rows.push({ table: t, ...r });
console.log('merged deposit rows =', rows.length);
// Reproduce EXACTLY what updateDashboardDepositTotals computes today:
const buggyInr = rows.reduce((s, x) => s + (String(x.currency || '').toUpperCase() === 'USDT' ? 0 : Number(x.amount || 0)), 0);
const buggyUsdt = rows.reduce((s, x) => s + (String(x.currency || '').toUpperCase() === 'USDT' ? Number(x.amount || 0) : 0), 0);
console.log('BUGGY card values: INR = Rs' + buggyInr + ', USDT = $' + buggyUsdt);
// Expected with correct field + completed-only + cross-table dedup:
const DONE = new Set(['settled', 'success', 'successful', 'completed', 'complete', 'approved', 'paid', 'done', 'processed']);
const seen = new Set(); let goodInr = 0, goodUsdt = 0;
for (const x of rows) {
  const id = String(x.payment_id ?? x.paymentId ?? x.transaction_id ?? x.transactionId ?? x.deposit_id ?? x.id ?? '');
  const st = String(x.status || '').toLowerCase();
  if (!DONE.has(st)) continue;
  const amt = Number(x.amount ?? x.package_amount ?? x.packageAmount ?? 0) || 0;
  const key = (id || '') + '|' + String(x.uid ?? x.user_id ?? x.buyer_uid ?? '');
  if (seen.has(key)) continue; seen.add(key);
  if (String(x.currency || '').toUpperCase() === 'USDT') goodUsdt += amt; else goodInr += amt;
}
console.log('EXPECTED card values: INR = Rs' + goodInr + ', USDT = $' + goodUsdt);
console.log('platformStats totalDeposits =', d.platformStats && d.platformStats.totalDeposits, '| activeUsers =', d.platformStats && d.platformStats.activeUsers, '| totalWithdrawals =', d.platformStats && d.platformStats.totalWithdrawals);
console.log('row statuses =', JSON.stringify(rows.map(r => r.table + ':' + r.status)));
