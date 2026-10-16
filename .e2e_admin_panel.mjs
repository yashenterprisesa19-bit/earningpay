// ---------------------------------------------------------------------------
// ADMIN PANEL CENTRAL-CONTROL ACCEPTANCE SUITE (isolated DB + own server)
//
// Covers the new admin-managed areas end-to-end at the API/DB layer:
//   1. Packages: catalog seed, admin create/rename/disable, purchase gating,
//      commission-rate immutability, auth boundaries.
//   2. Notifications: channels (website/android/shared), targeted audience,
//      validation, persistence, deletion.
//   3. Support settings: public propagation, validation, restore.
//   4. Course email logs: list + retry validation.
//   5. Agent applications: submit -> list -> approve/reject -> user mirror,
//      duplicate-pending guard, admin self-application block, permissions.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (d !== undefined ? '  -> ' + JSON.stringify(d) : '')); } };
const ts = Date.now();

const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const db = await mysql.createConnection(dbConfig({ multipleStatements: false }));
const one = async (q, p) => { const [r] = await db.query(q, p); return r[0]; };
const all = async (q, p) => { const [r] = await db.query(q, p); return r; };
const num = v => Number(v) || 0;

async function j(method, path, body, token) {
  const r = await fetch(BASE + path, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
async function register(name) {
  const email = `ap${name}${ts}${Math.floor(Math.random() * 1000)}@test.local`;
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'AP ' + name, phone: '9876543210' });
  return { ...r.d, email };
}

// ---- admin session ---------------------------------------------------------
const login = await j('POST', '/api/admin/panel-login', { userId: 'UM0001', password: creds.password });
check(!!login.d.token, 'admin panel login (UM0001)', login.status);
const TOK = login.d.token;
if (!TOK) { console.log('FATAL: no admin session'); process.exit(1); }

// ===========================================================================
// 1. PACKAGES
// ===========================================================================
console.log('\n--- PACKAGES ---');
let r = await j('GET', '/api/packages');
check(r.status === 200 && Array.isArray(r.d.data) && r.d.data.length >= 4, 'public catalog returns seeded packages', { s: r.status, n: r.d.data && r.d.data.length });
const official = (r.d.data || []).filter(p => ['starter-inr', 'basic-inr', 'starter-usdt', 'pro-usdt'].includes(p.code));
check(official.length === 4, 'four official package rows exist with original codes', official.map(p => p.code));
check(official.some(p => p.code === 'starter-inr' && num(p.amount) === 100 && p.currency === 'INR' && num(p.commission_rate) === 0.5),
  'Starter Pack keeps original price/currency/commission', official.find(p => p.code === 'starter-inr'));

// remove any leftover from previous runs so unique-currency+amount is clean
await db.query("DELETE FROM packages WHERE name LIKE 'AP Test Pack%' OR name='Test Pack X'");
// create
r = await j('POST', '/api/admin/packages', { name: 'AP Test Pack', amount: 50.25, currency: 'INR', commission_rate: 0.5, course_file: 'EarningPay_STARTER_PACK_Course.pdf' }, TOK);
check(r.status === 200 && r.d.data && r.d.data.id, 'admin creates package', r);
const testPkg = r.d.data;
// invalid creates
r = await j('POST', '/api/admin/packages', { name: '', amount: 50, currency: 'INR', commission_rate: 0.5 }, TOK);
check(r.status === 400, 'create rejects empty name', r.status);
r = await j('POST', '/api/admin/packages', { name: 'X', amount: -5, currency: 'INR', commission_rate: 0.5 }, TOK);
check(r.status === 400, 'create rejects negative amount', r.status);
r = await j('POST', '/api/admin/packages', { name: 'X', amount: 5, currency: 'EUR', commission_rate: 0.5 }, TOK);
check(r.status === 400, 'create rejects unsupported currency', r.status);
r = await j('POST', '/api/admin/packages', { name: 'X', amount: 7.31, currency: 'INR', commission_rate: 5 }, TOK);
check(r.status === 400, 'create rejects commission rate > 1', r.status);
r = await j('POST', '/api/admin/packages', { name: 'dupe', amount: 50.25, currency: 'INR', commission_rate: 0.5 }, TOK);
check(r.status === 409, 'duplicate currency+amount rejected (409)', r.status);
// permissions
const uA = await register('pkgA');
r = await j('POST', '/api/admin/packages', { name: 'Evil', amount: 1, currency: 'INR', commission_rate: 0.5 }, uA.token);
check(r.status === 403, 'non-admin cannot create packages', r.status);
// rename + DB truth
r = await j('PUT', '/api/admin/packages/' + testPkg.id, { name: 'AP Test Pack v2' }, TOK);
check(r.status === 200 && r.d.data.name === 'AP Test Pack v2', 'admin renames package', r.d.data);
check(String((await one('SELECT name FROM packages WHERE id=?', [testPkg.id])).name) === 'AP Test Pack v2', 'rename persisted in MySQL');
// commission_rate immutable
r = await j('PUT', '/api/admin/packages/' + testPkg.id, { commission_rate: 0.99 }, TOK);
check(r.status === 400, 'commission_rate is not editable through the panel', { s: r.status, e: r.d.error });
check(num((await one('SELECT commission_rate FROM packages WHERE id=?', [testPkg.id])).commission_rate) === 0.5, 'commission_rate unchanged in DB');
// disable + public reflection
r = await j('PUT', '/api/admin/packages/' + testPkg.id, { active: false }, TOK);
check(r.status === 200 && num(r.d.data.active) === 0, 'admin disables package', r.d.data && r.d.data.active);
r = await j('GET', '/api/packages');
check(num((r.d.data || []).find(p => p.id === testPkg.id).active) === 0, 'public catalog reflects disabled state');
r = await j('PUT', '/api/admin/packages/999999', { active: false }, TOK);
check(r.status === 404, 'updating unknown package -> 404', r.status);

// purchase gating: disable the OFFICIAL 100 INR package, try to settle, re-enable
const gateUser = await register('gate');
const gatePay = 'APGATE_' + ts;
let gatePkg = official.find(p => p.code === 'starter-inr');
await j('PUT', '/api/admin/packages/' + gatePkg.id, { active: false }, TOK);
r = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: gatePay, transactionId: gatePay, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' }, uid: gateUser.uid }, gateUser.token);
check(r.status >= 400 && /unavailable/i.test(String(r.d.error || r.d.message || '')), 'disabled package refuses new purchase', r);
check(!(await one('SELECT payment_id FROM payments WHERE payment_id=?', [gatePay])), 'no payment row written for refused purchase');
await j('PUT', '/api/admin/packages/' + gatePkg.id, { active: true }, TOK);
r = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: gatePay, transactionId: gatePay, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' }, uid: gateUser.uid }, gateUser.token);
check(r.status === 200 && r.d.data && r.d.data.settled === true, 'same purchase settles after re-enable', r.d);
const dup = await j('POST', '/api/callable/settleSuccessfulPayment', { data: { paymentId: gatePay, transactionId: gatePay, paymentStatus: 'successful', currency: 'INR', packageAmount: 100, packageName: 'Starter Pack' }, uid: gateUser.uid }, gateUser.token);
check(dup.status === 200 && dup.d.data && dup.d.data.duplicate === true, 'duplicate settlement still blocked after catalog changes', dup.d.data);
check(num((await one('SELECT totaldeposit FROM users WHERE uid=?', [gateUser.uid])).totaldeposit) === 100, 'deposit recorded exactly once');

// ===========================================================================
// 2. NOTIFICATIONS
// ===========================================================================
console.log('\n--- NOTIFICATIONS ---');
r = await j('POST', '/api/admin/notifications', { title: 'AP Website Note', message: 'website only ' + ts, channel: 'website' }, TOK);
check(r.status === 200 && r.d.channel === 'website' && r.d.audience === 'all', 'website-channel broadcast accepted', r.d);
const nWeb = r.d.id;
check(String((await one('SELECT user_id, type, title FROM notifications WHERE id=?', [nWeb])).type) === 'website', 'website channel stored in type column');
r = await j('POST', '/api/admin/notifications', { title: 'AP Android Note', message: 'android only ' + ts, channel: 'android' }, TOK);
check(r.status === 200 && r.d.channel === 'android', 'android-channel broadcast accepted', r.d);
const nApp = r.d.id;
r = await j('POST', '/api/admin/notifications', { message: 'legacy shared ' + ts }, TOK);
check(r.status === 200 && r.d.channel === 'shared', 'legacy {message} payload still works (shared)', r.d);
const nShared = r.d.id;
check(String((await one('SELECT type FROM notifications WHERE id=?', [nShared])).type) === 'announcement', 'shared channel keeps legacy announcement type');

const uB = await register('notifB');
r = await j('POST', '/api/admin/notifications', { message: 'targeted ' + ts, audience: 'selected', uids: [uB.uid, uB.uid, ''] }, TOK);
check(r.status === 200 && r.d.recipients === 1, 'targeted send dedupes UIDs', r.d);
const nTarget = r.d.id;
check(String((await one('SELECT user_id FROM notifications WHERE id=?', [nTarget])).user_id) === uB.uid, 'targeted row stores the exact recipient');
r = await j('POST', '/api/admin/notifications', { message: 'x', audience: 'selected', uids: [] }, TOK);
check(r.status === 400, 'selected audience without UIDs rejected', r.status);
r = await j('POST', '/api/admin/notifications', { message: 'x'.repeat(2001) }, TOK);
check(r.status === 400, 'oversized message rejected', r.status);
r = await j('POST', '/api/admin/notifications', { message: 'x', channel: 'carrier-pigeon' }, TOK);
check(r.status === 200 && r.d.channel === 'shared', 'unknown channel falls back to shared', r.d);
r = await j('POST', '/api/admin/notifications', { message: 'no perms' }, uB.token);
check(r.status === 403, 'non-admin cannot send notifications', r.status);
// history + delete
r = await j('GET', '/api/admin/notifications', null, TOK);
check(r.status === 200 && (r.d.data || []).some(n => n.id === nWeb), 'admin history shows the website-channel note');
r = await j('DELETE', '/api/admin/notifications/' + nWeb, null, TOK);
check(r.status === 200 && !(await one('SELECT id FROM notifications WHERE id=?', [nWeb])), 'notification deleted from MySQL', { status: r.status, d: r.d });
r = await j('DELETE', '/api/admin/notifications/' + nApp, null, TOK);
await j('DELETE', '/api/admin/notifications/' + nShared, null, TOK);
await j('DELETE', '/api/admin/notifications/' + nTarget, null, TOK);

// ===========================================================================
// 3. SUPPORT SETTINGS
// ===========================================================================
console.log('\n--- SUPPORT SETTINGS ---');
r = await j('GET', '/api/support-settings');
check(r.status === 200 && r.d.data && r.d.data.whatsappSupport && r.d.data.telegramSupport, 'public support settings readable WITHOUT auth', r.d.data);
const s0 = r.d.data;
r = await j('PUT', '/api/admin/support-settings', { whatsapp: '91' + String(ts).slice(-10), telegram: s0.telegramSupport, whatsappChannel: s0.whatsappChannel, telegramChannel: s0.telegramChannel }, TOK);
check(r.status === 200 && r.d.success, 'admin updates WhatsApp support number', r.d);
const newWa = '91' + String(ts).slice(-10);
r = await j('GET', '/api/support-settings');
check(String(r.d.data.whatsappSupport) === newWa, 'public endpoint reflects the change immediately', r.d.data);
r = await j('PUT', '/api/admin/support-settings', { whatsapp: newWa, telegram: 'http://insecure.example', whatsappChannel: s0.whatsappChannel, telegramChannel: s0.telegramChannel }, TOK);
check(r.status === 400, 'non-https Telegram link rejected', r.d.error);
r = await j('PUT', '/api/admin/support-settings', { whatsapp: 'abc', telegram: s0.telegramSupport, whatsappChannel: s0.whatsappChannel, telegramChannel: s0.telegramChannel }, TOK);
check(r.status === 400, 'invalid WhatsApp number rejected', r.d.error);
r = await j('PUT', '/api/admin/support-settings', { whatsapp: newWa, telegram: s0.telegramSupport, whatsappChannel: s0.whatsappChannel, telegramChannel: s0.telegramChannel }, uB.token);
check(r.status === 403, 'non-admin cannot change support settings', r.status);
// restore original values
r = await j('PUT', '/api/admin/support-settings', { whatsapp: s0.whatsappSupport, telegram: s0.telegramSupport, whatsappChannel: s0.whatsappChannel, telegramChannel: s0.telegramChannel }, TOK);
check(r.status === 200, 'original support values restored', r.status);

// ===========================================================================
// 4. COURSE EMAILS
// ===========================================================================
console.log('\n--- COURSE EMAILS ---');
r = await j('GET', '/api/admin/course-emails', null, TOK);
check(r.status === 200 && Array.isArray(r.d.data), 'course email log list works', r.status);
const gateLog = (r.d.data || []).find(l => String(l.payment_id) === gatePay);
check(!!gateLog, 'settled purchase produced a course email log row', r.d.data && r.d.data.length);
r = await j('POST', '/api/admin/course-emails/retry', {}, TOK);
check(r.status === 400, 'retry without paymentId rejected', r.status);
r = await j('GET', '/api/admin/course-emails', null, uB.token);
check(r.status === 403, 'non-admin cannot read course email logs', r.status);

// ===========================================================================
// 5. AGENT APPLICATION WORKFLOW
// ===========================================================================
console.log('\n--- AGENT WORKFLOW ---');
const ag1 = await register('agent1');
const ag2 = await register('agent2');
r = await j('POST', '/api/agent/apply', { name: 'AP Agent One', phone: '9876543210' }, ag1.token);
check(r.status === 200 && r.d.success, 'test user submits agent application', r.d);
const dbApp = await one('SELECT uid, user_id, name, phone, status, agent_status, applied_at FROM agent_applications WHERE uid=?', [ag1.uid]);
check(!!dbApp && dbApp.status === 'pending' && dbApp.name === 'AP Agent One' && dbApp.phone === '9876543210' && Number(dbApp.applied_at) > 0,
  'application row persisted with real applicant data', dbApp);
r = await j('POST', '/api/agent/apply', { name: 'again' }, ag1.token);
check(r.status === 400 && /pending/i.test(String(r.d.error || '')), 'duplicate pending application rejected', r.d);
// visible in admin all-data (what the panel reads)
r = await j('GET', '/api/admin/all-data', null, TOK);
const seen = (r.d.data && r.d.data.agent_applications || []).find(a => String(a.uid || a.user_id) === ag1.uid);
check(!!seen && seen.status === 'pending', 'application visible in /api/admin/all-data (panel source)', seen);
// user mirror
check(['pending'].includes(String((await one('SELECT agent_status FROM users WHERE uid=?', [ag1.uid])).agent_status)), 'pending status mirrored onto users row');
// permissions
r = await j('POST', '/api/agent/approve', { uid: ag1.uid, action: 'approve' }, ag1.token);
check(r.status === 403, 'non-admin cannot approve agents', r.status);
// second applicant rejected
r = await j('POST', '/api/agent/apply', { name: 'AP Agent Two', phone: '9876543211' }, ag2.token);
check(r.status === 200, 'second applicant submits', r.status);
r = await j('POST', '/api/agent/approve', { uid: ag2.uid, action: 'reject' }, TOK);
check(r.status === 200, 'admin rejects second application', r.d);
const ag2User = await one('SELECT agent_status, agent_id FROM users WHERE uid=?', [ag2.uid]);
check(String(ag2User.agent_status) === 'rejected' && !ag2User.agent_id, 'rejection mirrored to user; no agent id issued', ag2User);
check(String((await one('SELECT status FROM agent_applications WHERE uid=?', [ag2.uid])).status) === 'rejected', 'rejection recorded in agent_applications');
// approve first applicant with capacity
r = await j('POST', '/api/agent/approve', { uid: ag1.uid, action: 'approve', dailyCapacity: 25 }, TOK);
check(r.status === 200, 'admin approves first application', r.d);
const ag1User = await one('SELECT agent_status, agent_approved, agent_id, agent_daily_capacity FROM users WHERE uid=?', [ag1.uid]);
check(String(ag1User.agent_status) === 'approved' && num(ag1User.agent_approved) === 1 && /^AG/.test(String(ag1User.agent_id || '')) && num(ag1User.agent_daily_capacity) === 25,
  'approval mirrored to user with generated agent id + capacity', ag1User);
check(String((await one('SELECT status, agent_status FROM agent_applications WHERE uid=?', [ag1.uid])).status) === 'approved', 'approval recorded in agent_applications');
// user-side status — exactly what the website (Profile.html) and Android
// (AppState -> /api/auth/me) read for the approval badge + agent id.
r = await j('GET', '/api/auth/me', null, ag1.token);
const meU = r.d.user || {};
check(r.status === 200 && String(meU.agent_status) === 'approved' && /^AG/.test(String(meU.agent_id || '')),
  'user account shows approved agent status + agent id', { status: meU.agent_status, agentId: meU.agent_id });
// Android Agent Center contract: salary data + history + rules
r = await j('POST', '/api/agent/status', {}, ag1.token);
check(r.status === 200 && r.d.success && r.d.data && r.d.data.approvedLevel === 25 && Array.isArray(r.d.history) && Array.isArray(r.d.rules),
  'agent status endpoint returns salary data/history/rules (Android Agent Center)',
  r.d && r.d.data ? { level: r.d.data.approvedLevel, history: r.d.history.length, rules: r.d.rules.length } : r.d);
// salary check works for the approved agent
r = await j('POST', '/api/admin/agent-salary/check', { uid: ag1.uid }, TOK);
check(r.status === 200 && r.d.data && typeof r.d.data.eligible === 'boolean' && r.d.data.approvedLevel === 25,
  'salary check computes for approved agent (capacity 25)', r.d.data && { eligible: r.d.data.eligible, level: r.d.data.approvedLevel });
// admin cannot apply as agent
r = await j('POST', '/api/agent/apply', { name: 'Admin Self' }, TOK);
check(r.status === 403, 'admin accounts cannot submit agent applications', r.d);

// ===========================================================================
// CLEANUP (isolated test DB only)
// ===========================================================================
console.log('\n--- CLEANUP ---');
await db.query('DELETE FROM packages WHERE id=?', [testPkg.id]);
await db.query('DELETE FROM agent_applications WHERE uid IN (?,?)', [ag1.uid, ag2.uid]);
await db.query("DELETE FROM notifications WHERE message LIKE ?", ['%' + ts + '%']);
await db.query('DELETE FROM agent_salary_history WHERE uid=?', [ag1.uid]);
const cleaned = !(await one('SELECT id FROM packages WHERE id=?', [testPkg.id])) && !(await one('SELECT uid FROM agent_applications WHERE uid=?', [ag1.uid]));
check(cleaned, 'test rows removed from isolated DB (official packages untouched)');

await db.end();
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
