// HOME LIVE-FEED SUITE — /api/home/live-feed + the Home.html widgets.
//
// Verifies the exact requirements of the homepage restoration:
//   1. Live Withdrawals / Live Deposits contain ONLY genuine database records
//      (row-for-row identical to the SQL that mirrors the endpoint rules).
//   2. Server-side phone masking, correct currency per row, DB timestamps.
//   3. Pending/rejected withdrawals and non-settled payments never appear.
//   4. The endpoint requires a session (no public leak of user data).
//   5. The page refreshes withdrawals every 5s and deposits every 8s
//      (measured from real fetch timestamps in a browser-like context).
//   6. No fabricated demo rows or fake masked identities anywhere.
import { loadPage, textOf } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app';
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local', decimalNumbers: true });
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
const all = async (sql, p = []) => { const [r] = await db.query(sql, p); return r; };

// Mirror of sarver.js COMPLETED_WITHDRAWAL_STATUSES (single source of truth
// checked below against the server file).
const COMPLETED = ['approved', 'completed', 'complete', 'processed', 'paid', 'success', 'successful', 'sent', 'done'];

// Mirror of the endpoint's server-side maskPhone().
function maskPhone(phone) {
  const raw = String(phone || '').replace(/[^\d+]/g, '');
  if (!raw) return null;
  let cc = '+91';
  let digits = raw.replace(/\D/g, '');
  if (raw[0] === '+' && raw.length > 10) {
    digits = raw.slice(-10);
    const parsedCc = raw.slice(1, raw.length - 10).replace(/^0+/, '');
    if (parsedCc) cc = '+' + parsedCc;
  }
  if (digits.length < 10) return null;
  return { code: cc + ' ' + digits.slice(0, 2) + '***', num: digits.slice(-4) };
}

// ---------------------------------------------------------------- source checks
const srvSrc = fs.readFileSync(new URL('./sarver.js', import.meta.url), 'utf8');
check(/const COMPLETED_WITHDRAWAL_STATUSES = \['approved'/.test(srvSrc) && !/['"]pending['"]/.test(
  (srvSrc.match(/const COMPLETED_WITHDRAWAL_STATUSES = \[[^\]]*\]/) || [''])[0]),
  'source: completed-status list never includes pending/rejected',
  (srvSrc.match(/const COMPLETED_WITHDRAWAL_STATUSES = \[[^\]]*\]/) || [''])[0]);
const statusesIn = COMPLETED.map(s => `'${s}'`).join(',');

// ---------------------------------------------------------------- expected rows
async function expectedWithdrawals() {
  const rows = await all(
    `SELECT w.amount, w.currency, w.created_at AS ts, u.phone
     FROM withdrawals w LEFT JOIN users u ON u.uid = w.uid
     WHERE LOWER(COALESCE(w.status,'')) IN (${statusesIn})
     ORDER BY w.created_at DESC LIMIT 6`);
  const out = [];
  for (const r of rows) {
    const m = maskPhone(r.phone);
    if (m) out.push({ code: m.code, num: m.num, amount: Number(r.amount), currency: String(r.currency || 'INR').toUpperCase(), ts: Number(r.ts) || 0 });
  }
  return out;
}
async function expectedDeposits() {
  const rows = await all(
    `SELECT p.package_amount AS amount, p.currency,
            COALESCE(UNIX_TIMESTAMP(p.created_at), UNIX_TIMESTAMP(p.settled_at), 0) * 1000 AS ts,
            u.phone
     FROM payments p LEFT JOIN users u ON u.uid = p.uid
     WHERE LOWER(COALESCE(p.status,'')) = 'settled'
     ORDER BY p.id DESC LIMIT 5`);
  const out = [];
  for (const r of rows) {
    const m = maskPhone(r.phone);
    if (m) out.push({ code: m.code, num: m.num, amount: Number(r.amount), currency: String(r.currency || 'INR').toUpperCase(), ts: Number(r.ts) || 0 });
  }
  return out;
}

const expWd = await expectedWithdrawals();
const expDep = await expectedDeposits();
console.log(`  expected: ${expWd.length} completed withdrawal row(s), ${expDep.length} settled deposit row(s)`);

// ---------------------------------------------------------------- register user
const email = `feed${ts}@test.local`;
const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Feed Tester', phone: '9876500099' });
check(reg.status === 200 && !!reg.d.token, 'register fresh user for feed session', reg.status);
const tok = reg.d.token;
const user = { uid: reg.d.uid, authUid: reg.d.authUid, email, name: 'Feed Tester', phone: '9876500099' };

// ---------------------------------------------------------------- 1. withdrawals API
let r = await j('GET', '/api/home/live-feed?kind=withdrawals', null, tok);
check(r.status === 200, 'withdrawals feed responds 200 with session', r.status);
check(r.d.kind === 'withdrawals', 'withdrawals feed kind', r.d.kind);
check(Array.isArray(r.d.rows) && r.d.rows.length <= 6, 'withdrawals feed has <=6 rows', r.d.rows && r.d.rows.length);
check(JSON.stringify(r.d.rows) === JSON.stringify(expWd),
  'withdrawals feed == exact completed DB rows (amount/currency/mask/ts)',
  { got: r.d.rows, want: expWd });
for (const row of (r.d.rows || [])) {
  check(/^\+\d{1,3} \d{2}\*\*\*$/.test(row.code) && /^\d{4}$/.test(row.num), 'row has server-masked phone parts', row);
  check(Number.isFinite(row.amount) && row.amount > 0, 'row amount is a real number', row.amount);
  check(['INR', 'USDT'].includes(row.currency), 'row currency INR or USDT', row.currency);
  check(row.ts > 1600000000000 && row.ts <= Date.now() + 60000, 'row timestamp is genuine (recent epoch ms)', row.ts);
}

// pending/rejected timestamps can never leak into the feed
const ineligibleTs = (await all(
  `SELECT created_at AS ts FROM withdrawals
   WHERE LOWER(COALESCE(status,'')) NOT IN (${statusesIn}) AND created_at IS NOT NULL`))
  .map(x => Number(x.ts));
check((r.d.rows || []).every(row => !ineligibleTs.includes(Number(row.ts))),
  'no pending/rejected/cancelled withdrawal appears in the feed',
  { rows: (r.d.rows || []).length, ineligible: ineligibleTs.length });

// ---------------------------------------------------------------- 2. deposits API
r = await j('GET', '/api/home/live-feed?kind=deposits', null, tok);
check(r.status === 200, 'deposits feed responds 200 with session', r.status);
check(r.d.kind === 'deposits', 'deposits feed kind', r.d.kind);
check(Array.isArray(r.d.rows) && r.d.rows.length <= 5, 'deposits feed has <=5 rows', r.d.rows && r.d.rows.length);
check(JSON.stringify(r.d.rows) === JSON.stringify(expDep),
  'deposits feed == exact settled DB rows (amount/currency/mask/ts, no conversion)',
  { got: r.d.rows, want: expDep });

const nonSettled = (await all(
  `SELECT COALESCE(UNIX_TIMESTAMP(created_at),0)*1000 AS ts FROM payments WHERE LOWER(COALESCE(status,'')) <> 'settled'`))
  .map(x => Number(x.ts));
check((r.d.rows || []).every(row => !nonSettled.includes(Number(row.ts))),
  'no pending/failed deposit appears in the feed',
  { rows: (r.d.rows || []).length, ineligible: nonSettled.length });

// currency mixing check: every displayed currency matches its DB row's currency
const depDb = await all(`SELECT currency FROM payments WHERE LOWER(COALESCE(status,''))='settled' ORDER BY id DESC LIMIT 5`);
check(JSON.stringify((r.d.rows || []).map(x => x.currency)) ===
      JSON.stringify(depDb.map(x => String(x.currency || 'INR').toUpperCase())),
  'deposit currencies preserved row-by-row (no mixing/conversion)',
  { api: (r.d.rows || []).map(x => x.currency), db: depDb.map(x => x.currency) });

// ---------------------------------------------------------------- 3. auth required
r = await j('GET', '/api/home/live-feed?kind=withdrawals');
check(r.status === 401, 'feed requires a session (no anonymous access)', r.status);

// ---------------------------------------------------------------- 4. Home.html UI + intervals
const feedTimes = [];
const p = await loadPage('Home.html', {
  token: tok, user, waitMs: 17500,
  onWindow(w) {
    const orig = w.fetch.bind(w);
    w.fetch = (input, init) => {
      const u = String(input);
      if (u.includes('/home/live-feed')) {
        feedTimes.push({ t: Date.now(), kind: u.includes('kind=deposits') ? 'deposits' : 'withdrawals' });
      }
      return orig(input, init);
    };
  }
});
const w = p.window;
check((w.__MODULE_ERRORS__ || []).length === 0, 'Home: no module errors', (w.__MODULE_ERRORS__ || []).slice(0, 2));
check(p.pageErrors.length === 0, 'Home: no page errors', p.pageErrors.slice(0, 2));

const src = p.html;
check(/setInterval\(\(\) => refreshLiveFeed\('withdrawals'\), 5000\)/.test(src),
  'source: Live Withdrawals interval is exactly 5000ms');
check(/setInterval\(\(\) => refreshLiveFeed\('deposits'\), 8000\)/.test(src),
  'source: Live Deposits interval is exactly 8000ms');

// measured fetch cadence over the 17.5s window
const wdT = feedTimes.filter(x => x.kind === 'withdrawals').map(x => x.t);
const depT = feedTimes.filter(x => x.kind === 'deposits').map(x => x.t);
const gaps = a => a.slice(1).map((t, i) => t - a[i]);
const wdGaps = gaps(wdT), depGaps = gaps(depT);
check(wdT.length >= 3, 'measured: >=3 withdrawal fetches in 17.5s', wdT.length);
check(depT.length >= 3, 'measured: >=3 deposit fetches in 17.5s', depT.length);
check(wdGaps.length >= 2 && wdGaps.every(g => g >= 3500 && g <= 7000) && wdGaps.some(g => g >= 4500 && g <= 5500),
  'measured: withdrawal refresh cadence is 5s', wdGaps);
check(depGaps.length >= 1 && depGaps.every(g => g >= 6000 && g <= 10500) && depGaps.some(g => g >= 7500 && g <= 8500),
  'measured: deposit refresh cadence is 8s', depGaps);

// rendered lists must equal the DB truth
const wdList = String(textOf(w, 'withdrawal-list') || '');
const depList = String(textOf(w, 'deposit-list') || '');
check(!/sec ago/.test(wdList + depList), 'UI: no fake demo timestamps', (wdList + depList).slice(0, 160));
const body = w.document.body.innerText || '';
check(!/\+91 98\*\*\*1284|\+1 202\*\*\*5920/.test(body), 'UI: no legacy fake masked identities', null);

if (expWd.length === 0) {
  check(/No completed withdrawals yet/.test(wdList), 'UI: honest empty state for withdrawals', wdList.slice(0, 120));
} else {
  const items = [...w.document.querySelectorAll('#withdrawal-list .withdrawal-item')];
  check(items.length === expWd.length, 'UI: withdrawal row count matches DB', { ui: items.length, db: expWd.length });
  const uiPhones = items.map(el => (el.querySelector('.phone') || {}).textContent || '');
  const uiAmounts = items.map(el => (el.querySelector('.amount') || {}).textContent || '');
  for (let i = 0; i < expWd.length; i++) {
    const e = expWd[i];
    const phoneOk = uiPhones[i].replace(/\s+/g, ' ').trim() === (e.code + e.num);
    const label = e.currency === 'USDT' ? '$' + e.amount.toFixed(2) + ' USDT' : '₹' + e.amount.toFixed(2);
    check(phoneOk && uiAmounts[i].trim() === label,
      `UI: withdrawal row ${i} shows DB phone+amount`,
      { ui: [uiPhones[i], uiAmounts[i]], want: [e.code + e.num, label] });
  }
}
if (expDep.length === 0) {
  check(/No deposits yet/.test(depList), 'UI: honest empty state for deposits', depList.slice(0, 120));
} else {
  const items = [...w.document.querySelectorAll('#deposit-list .withdrawal-item')];
  check(items.length === expDep.length, 'UI: deposit row count matches DB', { ui: items.length, db: expDep.length });
  const uiPhones = items.map(el => (el.querySelector('.phone') || {}).textContent || '');
  const uiAmounts = items.map(el => (el.querySelector('.amount') || {}).textContent || '');
  for (let i = 0; i < expDep.length; i++) {
    const e = expDep[i];
    const phoneOk = uiPhones[i].replace(/\s+/g, ' ').trim() === (e.code + e.num);
    const label = e.currency === 'USDT' ? '$' + e.amount.toFixed(2) + ' USDT' : '₹' + e.amount.toFixed(2);
    check(phoneOk && uiAmounts[i].trim() === label,
      `UI: deposit row ${i} shows DB phone+amount`,
      { ui: [uiPhones[i], uiAmounts[i]], want: [e.code + e.num, label] });
  }
}

p.dom.window.close();
await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
