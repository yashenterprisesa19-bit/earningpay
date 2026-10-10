// HOME LIVE-FEED SUITE — /api/home/live-feed + the Home.html widgets.
//
// Verifies the exact requirements of the homepage restoration:
//   1. Live Withdrawals / Live Deposits contain ONLY genuine database records
//      (row-for-row identical to the SQL that mirrors the endpoint rules).
//   2. Server-side phone masking, correct currency per row, DB timestamps.
//   3. Pending/rejected withdrawals and non-settled payments never appear.
//   4. The endpoint requires a session (no public leak of user data).
//   5. The page refreshes withdrawals every 5s and deposits every 8s
//      (measured from real refreshLiveFeed() fetch ticks in a
//      browser-like context — the homepage runs the GENUINE database
//      feed by default; only real transactions are ever displayed).
//   6. No fabricated rows anywhere: rendered rows are byte-for-byte the
//      API's genuine rows (or the honest empty state), and loading the
//      page creates no financial rows in MySQL.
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
const homeSrc = fs.readFileSync(new URL('./EarningPay_6Files local host/Home.html', import.meta.url), 'utf8');
check(/const EP_FEED_MODE = 'real'/.test(homeSrc),
  'source: homepage feed mode is the genuine database-backed feed', null);
check(!/const EP_FEED_MODE = 'demo'/.test(homeSrc),
  'source: demo/simulation feed is NOT active (no auto-generated rows displayed)', null);
check(/EP_FEED_MODE = 'demo'[\s\S]*EP_FEED_MODE = 'real'|EP_FEED_MODE = 'real'[\s\S]*EP_FEED_MODE = 'demo'/.test(homeSrc) ||
      /EP_FEED_MODE === 'demo'[\s\S]{0,400}refreshLiveFeed/.test(homeSrc),
  'source: real database-backed feed retained behind the mode switch', null);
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

// currency mixing check: every displayed currency matches its DB row's
// currency, row by row — applying the endpoint's own masking rule (rows
// whose owner's phone cannot be server-side masked are never returned,
// e.g. a NULL phone).
const depDb = await all(
  `SELECT p.currency, u.phone FROM payments p LEFT JOIN users u ON u.uid = p.uid
   WHERE LOWER(COALESCE(p.status,''))='settled' ORDER BY p.id DESC LIMIT 5`);
const depDbShown = depDb.filter(x => maskPhone(x.phone));
check(JSON.stringify((r.d.rows || []).map(x => x.currency)) ===
      JSON.stringify(depDbShown.map(x => String(x.currency || 'INR').toUpperCase())),
  'deposit currencies preserved row-by-row (no mixing/conversion; unmaskable rows excluded by the endpoint)',
  { api: (r.d.rows || []).map(x => x.currency), db: depDbShown.map(x => x.currency) });

// ---------------------------------------------------------------- 3. auth required
r = await j('GET', '/api/home/live-feed?kind=withdrawals');
check(r.status === 401, 'feed requires a session (no anonymous access)', r.status);

// ---------------------------------------------------------------- 4. Home.html UI + intervals
const wdCountBeforeUi = Number((await one('SELECT COUNT(*) c FROM withdrawals')).c);
const payCountBeforeUi = Number((await one('SELECT COUNT(*) c FROM payments')).c);
// Refresh cadence is measured from the page's own fetch ticks against
// /api/home/live-feed (real mode polls the API; it never invents rows).
const feedTicks = { withdrawals: [], deposits: [] };
const p = await loadPage('Home.html', {
  token: tok, user, waitMs: 17500,
  onWindow(w) {
    const origFetch = w.fetch.bind(w);
    w.fetch = function (url, opts) {
      try {
        const m = String(url).match(/home\/live-feed\?kind=(\w+)/);
        if (m) feedTicks[m[1]] = feedTicks[m[1]] || [], feedTicks[m[1]].push(Date.now());
      } catch (e) { /* ignore */ }
      return origFetch(url, opts);
    };
  }
});
const w = p.window;
check((w.__MODULE_ERRORS__ || []).length === 0, 'Home: no module errors', (w.__MODULE_ERRORS__ || []).slice(0, 2));
check(p.pageErrors.length === 0, 'Home: no page errors', p.pageErrors.slice(0, 2));

const src = p.html;
check(/const EP_FEED_MODE = 'real'/.test(src), 'source: homepage runs the genuine database feed (no simulated rows)', null);
check(!/const EP_FEED_MODE = 'demo'/.test(src), 'source: demo feed is NOT the active mode', null);
check(/setInterval\(\(\) => addDemoEntry\('withdrawals'\), 5000\)/.test(src),
  'source: demo Live Withdrawals interval is exactly 5000ms');
check(/setInterval\(\(\) => addDemoEntry\('deposits'\), 8000\)/.test(src),
  'source: demo Live Deposits interval is exactly 8000ms');
check(/setInterval\(\(\) => refreshLiveFeed\('withdrawals'\), 5000\)/.test(src) &&
      /setInterval\(\(\) => refreshLiveFeed\('deposits'\), 8000\)/.test(src),
  'source: genuine real-mode intervals retained behind the mode switch');

// measured cadence from the page's own live-feed fetch ticks over 17.5s
const gaps = a => a.slice(1).map((t, i) => t - a[i]);
const wdGaps = gaps(feedTicks.withdrawals || []);
const depGaps = gaps(feedTicks.deposits || []);
check((feedTicks.withdrawals || []).length >= 3, 'measured: >=3 withdrawal refresh ticks in 17.5s', (feedTicks.withdrawals || []).length);
check((feedTicks.deposits || []).length >= 2, 'measured: >=2 deposit refresh ticks in 17.5s', (feedTicks.deposits || []).length);
check(wdGaps.length >= 2 && wdGaps.every(g => g >= 4500 && g <= 5500),
  'measured: withdrawal refresh cadence is 5s', wdGaps);
check(depGaps.length >= 1 && depGaps.every(g => g >= 7500 && g <= 8500),
  'measured: deposit refresh cadence is 8s', depGaps);

// DEMO badges and the NOT REAL TRANSACTIONS notice were removed from the
// UI by request: neither may exist in the DOM or in rendered text.
const badgeW = w.document.getElementById('withdrawals-feed-badge');
const badgeD = w.document.getElementById('deposits-feed-badge');
const noticeW = w.document.getElementById('withdrawals-feed-notice');
const noticeD = w.document.getElementById('deposits-feed-notice');
check(!badgeW && !badgeD && !noticeW && !noticeD,
  'UI: no DEMO badges or notices exist in the DOM', null);
// Scan the rendered UI text only (the harness's innerText also exposes
// inline <script> sources, where DEMO appears in comments/identifiers).
const visibleText = (() => {
  const clone = w.document.body.cloneNode(true);
  [...clone.querySelectorAll('script, style, noscript')].forEach(el => el.remove());
  return clone.textContent || '';
})();
check(!/demo/i.test(visibleText),
  'UI: no DEMO text visible anywhere on the page',
  (visibleText.match(/.{0,40}demo.{0,40}/i) || [null])[0]);

const uiRows = id => [...w.document.querySelectorAll('#' + id + ' .withdrawal-item')];
const wdUi = uiRows('withdrawal-list');
const depUi = uiRows('deposit-list');
check(wdUi.length <= 5, 'UI: Live Withdrawals shows at most 5 entries', wdUi.length);
check(depUi.length <= 5, 'UI: Live Deposits shows at most 5 entries', depUi.length);
const phonesOf = rows => rows.map(el => ((el.querySelector('.phone') || {}).textContent || '').trim());
const amountsOf = rows => rows.map(el => ((el.querySelector('.amount') || {}).textContent || '').trim());

// Rendered rows must be EXACTLY the genuine API rows (real mode), or the
// honest empty state — never anything the page invented.
const apiWdNow = await j('GET', '/api/home/live-feed?kind=withdrawals', null, tok);
const apiDepNow = await j('GET', '/api/home/live-feed?kind=deposits', null, tok);
const expWdRows = (apiWdNow.d.rows || []).slice(0, 5);
const expDepRows = (apiDepNow.d.rows || []).slice(0, 5);

const wdPhones = phonesOf(wdUi);
if (expWdRows.length === 0) {
  check(wdUi.length === 1 && /No completed withdrawals yet/.test(wdPhones.join(' ')),
    'UI: Live Withdrawals shows the honest empty state when no completed withdrawals exist', wdPhones);
} else {
  check(JSON.stringify(wdPhones) === JSON.stringify(expWdRows.map(x => x.code + x.num)),
    'UI: Live Withdrawals rows are exactly the genuine API rows (nothing fabricated)',
    { got: wdPhones, want: expWdRows.map(x => x.code + x.num) });
  check(wdPhones.every(x => /^\+\d{1,3} \d{2,3}\*\*\*\d{4}$/.test(x)), 'UI: withdrawal phones are server-masked', wdPhones);
  check(new Set(wdPhones).size === wdPhones.length, 'UI: withdrawal numbers distinct in feed', wdPhones);
  const wdTexts = amountsOf(wdUi);
  const wantWdTexts = expWdRows.map(x => x.currency === 'USDT'
    ? '$' + Number(x.amount).toFixed(2) + ' USDT'
    : '₹' + Number(x.amount).toFixed(2));
  check(JSON.stringify(wdTexts) === JSON.stringify(wantWdTexts),
    'UI: withdrawal amounts are the genuine API amounts (row by row, own currency)',
    { got: wdTexts, want: wantWdTexts });
}

const depPhones = phonesOf(depUi);
if (expDepRows.length === 0) {
  check(depUi.length === 1 && /No deposits yet/.test(depPhones.join(' ')),
    'UI: Live Deposits shows the honest empty state when no settled deposits exist', depPhones);
} else {
  check(JSON.stringify(depPhones) === JSON.stringify(expDepRows.map(x => x.code + x.num)),
    'UI: Live Deposits rows are exactly the genuine API rows (nothing fabricated)',
    { got: depPhones, want: expDepRows.map(x => x.code + x.num) });
  check(depPhones.every(x => /^\+\d{1,3} \d{2,3}\*\*\*\d{4}$/.test(x)), 'UI: deposit phones are server-masked', depPhones);
  check(new Set(depPhones).size === depPhones.length, 'UI: deposit numbers distinct in feed', depPhones);
  const depTexts = amountsOf(depUi);
  const wantDepTexts = expDepRows.map(x => x.currency === 'USDT'
    ? '$' + Number(x.amount).toFixed(2) + ' USDT'
    : '₹' + Number(x.amount).toFixed(2));
  check(JSON.stringify(depTexts) === JSON.stringify(wantDepTexts),
    'UI: deposit amounts are the genuine API amounts (row by row, own currency)',
    { got: depTexts, want: wantDepTexts });
}

const body = w.document.body.innerText || '';
check(!/\+91 98\*\*\*1284|\+1 202\*\*\*5920/.test(body), 'UI: no legacy hardcoded identities', null);

// The page must never create financial rows (it only reads the API)
const wdCountAfterUi = Number((await one('SELECT COUNT(*) c FROM withdrawals')).c);
const payCountAfterUi = Number((await one('SELECT COUNT(*) c FROM payments')).c);
check(wdCountAfterUi === wdCountBeforeUi,
  'page load created NO withdrawal rows in MySQL', { before: wdCountBeforeUi, after: wdCountAfterUi });
check(payCountAfterUi === payCountBeforeUi,
  'page load created NO payment rows in MySQL', { before: payCountBeforeUi, after: payCountAfterUi });

p.dom.window.close();
await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
