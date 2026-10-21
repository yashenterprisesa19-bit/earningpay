// Minimal reproduction: who holds the users-row lock during a settlement?
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const ts = Date.now();

const db = await mysql.createConnection(dbConfig());
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
const TOK = al.d.token;

const R = await j('POST', '/api/auth/register', { email: `lockrepro${ts}@t.local`, password: 'pass1234', name: 'LockRepro', phone: `97${String(ts).slice(-8)}` });
const RU = R.d.uid;
await db.query(`UPDATE users SET totaldeposit=80, total_deposit=80, total_usdt_deposit=0.8, permanent_commission_rate=0.5, activation_currency='INR',
  activation_package=100, activation_status='active', balance=0, total_earning=0, principal_unlock_amount=0,
  principal_unlocked=0 WHERE uid=?`, [RU]);
// 30 already-deposited users become direct referrals of R.
// Keep ALL referral columns consistent: writing only `referred_by` leaves the
// other columns pointing at the previous referrer, which later breaks
// team-count reconciliation (any-match vs priority-match attribution).
await db.query(`UPDATE users SET referred_by=?, referred_by_user_id=?, referredByUserId=?, referrer_uid=NULL WHERE uid IN (
  SELECT uid FROM (SELECT uid FROM users WHERE totaldeposit>0 AND uid<>? LIMIT 30) t)`, [RU, RU, RU, RU]);
const [[{ c }]] = await db.query(
  `SELECT COUNT(*) c FROM users WHERE referred_by=? AND (totaldeposit>0 OR activation_status='active')`, [RU]);
console.log('active directs for R:', c);

const B = await j('POST', '/api/auth/register', { email: `lockbuyer${ts}@t.local`, password: 'pass1234', name: 'LockBuyer', phone: `96${String(ts).slice(-8)}` });
await db.query('UPDATE users SET referred_by=?, referred_by_user_id=?, referredByUserId=? WHERE uid=?', [RU, RU, RU, B.d.uid]);

// settle while polling for open transactions and locks
const t0 = Date.now();
const settleP = j('POST', '/api/callable/settleSuccessfulPayment',
  { data: { paymentId: 'LK' + ts, transactionId: 'LK' + ts, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter' } }, B.d.token
).then(r => { console.log('settle done in', Date.now() - t0, 'ms ->', r.status, JSON.stringify(r.d).slice(0, 140)); return r; });

for (let i = 0; i < 20; i++) {
  await new Promise(r => setTimeout(r, 2000));
  const [trx] = await db.query('SELECT trx_id, trx_state, trx_rows_locked, trx_rows_modified, LEFT(IFNULL(trx_query,\'\'),90) q FROM information_schema.innodb_trx');
  const [pl] = await db.query("SELECT id, db, command, time, LEFT(IFNULL(info,''),80) info FROM information_schema.processlist WHERE command<>'Sleep' AND info IS NOT NULL");
  console.log(`t+${(Date.now() - t0) / 1000}s trx:`, JSON.stringify(trx));
  if (i % 3 === 0) console.log(`t+${(Date.now() - t0) / 1000}s proc:`, JSON.stringify(pl.slice(0, 6)));
}
await settleP;
const [[u]] = await db.query('SELECT balance, totaldeposit, principal_unlock_amount FROM users WHERE uid=?', [RU]);
console.log('R final:', u);
await db.end();
process.exit(0);
