// ---------------------------------------------------------------------------
// PHASE 3 — FOUNDERS (U044) + SUPPORT TICKETS (U046) + LEGAL DOCS (U055) +
// DASHBOARD CUSTOMIZATION (U073) — isolated E2E.
// Proves, against the isolated test DB (earningpay_test @3999 — NEVER live):
//   1. Founders: six seeded founders readable publicly; Main-Admin-only
//      save/delete; support role and normal users rejected (403); edits
//      persist and the Team page reflects name changes.
//   2. Support tickets: user creates a ticket, sees only their own, admin
//      lists/replies/changes status, invalid input rejected, non-admin
//      cannot access the admin queue (403).
//   3. Legal docs: four documents seeded; public read; Main-Admin-only save;
//      edits persist.
//   4. Dashboard prefs: default all-visible; save hides widgets; Main-Admin
//      only; invalid widget ids silently dropped.
//   5. Audit rows written for founder_saved / legal_document_saved /
//      support_ticket_replied / dashboard_prefs_saved.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

const ts = Date.now();
let pass = 0, fail = 0;
function check(cond, label, extra) {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

let phoneSeq = 0;
async function registerUser(tag) {
  const email = `p3${tag}${ts}@test.local`;
  const phone = String(ts).slice(-10) + String(++phoneSeq).padStart(4, '0');
  const r = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: `Phase3 ${tag}`, phone });
  if (!(r.status === 200 && r.d.uid)) { check(false, `register user ${tag}`, r); process.exit(1); }
  const lt = await j('POST', '/api/auth/login', { email, password: 'pass1234' });
  return { uid: r.d.uid, token: lt.d.token, email };
}

// ---------- setup ----------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'main admin panel-login -> token', al.status);
const TOK = al.d.token;

const U1 = await registerUser('U1');
const U2 = await registerUser('U2');

const SUP = await registerUser('SUP');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP.uid, `${salt}:${hash}`, 'Support P3 (test)', SUP.email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP.uid, password: 'supportpw1' });
check(secLogin.status === 200 && !!secLogin.d.token, 'support admin panel-login -> token', secLogin.d);
const SECTOK = secLogin.d.token;

// ===========================================================================
// 1. FOUNDERS (U044)
// ===========================================================================
// The founders table is created+seeded lazily by the first public read, so
// touch the API first, THEN clear rows from previous runs of THIS suite
// (test DB only) and read again to re-seed.
await j('GET', '/api/founders');
await db.query('DELETE FROM founders');
let r = await j('GET', '/api/founders');
check(r.status === 200 && Array.isArray(r.d.data) && r.d.data.length === 6,
  'founders: six founders seeded on first read', r.d.data && r.d.data.length);
const seeded = r.d.data || [];
check(seeded.some(f => f.name === 'Kenji Sato') && seeded.some(f => f.name === 'Dr. Anmol Gaur'),
  'founders: seed matches the Team page founders');

// Public read hides inactive rows.
await db.query('UPDATE founders SET active=0 WHERE name=?', ['Henry']);
r = await j('GET', '/api/founders');
check(r.status === 200 && !(r.d.data || []).some(f => f.name === 'Henry'),
  'founders: inactive founder hidden from public read');
await db.query('UPDATE founders SET active=1 WHERE name=?', ['Henry']);

// Permission rules.
r = await j('GET', '/api/admin/founders', null, U1.token);
check(r.status === 403, 'founders: normal user cannot read admin list -> 403', r.status);
r = await j('POST', '/api/admin/founders/save', { name: 'Evil Entry' }, U1.token);
check(r.status === 403, 'founders: normal user cannot save -> 403', r.status);
r = await j('POST', '/api/admin/founders/save', { name: 'Evil Entry' }, SECTOK);
check(r.status === 403, 'founders: support role cannot save (Main Admin only) -> 403', r.status);
r = await j('POST', '/api/admin/founders/delete', { id: 1 }, SECTOK);
check(r.status === 403, 'founders: support role cannot delete -> 403', r.status);

// Validation.
r = await j('POST', '/api/admin/founders/save', { name: '' }, TOK);
check(r.status === 400, 'founders: empty name rejected -> 400', r.status);
r = await j('POST', '/api/admin/founders/save', { name: 'X', photoUrl: 'javascript:alert(1)' }, TOK);
check(r.status === 400, 'founders: non-http photo rejected -> 400', r.status);

// Main admin edit + persistence.
const henry = (await j('GET', '/api/admin/founders', null, TOK)).d.data.find(f => f.name === 'Henry');
r = await j('POST', '/api/admin/founders/save',
  { id: henry.id, name: 'Henry Test', localName: 'हेनरी', role: 'Co-Founder & CEO', country: 'India', flag: '🇮🇳', sortOrder: 2, active: true }, TOK);
check(r.status === 200 && r.d.success, 'founders: Main Admin can edit', r.d);
r = await j('GET', '/api/founders');
check((r.d.data || []).some(f => f.name === 'Henry Test'), 'founders: edit persists to public read');

// Team page renders the edited name (same data source).
{
  const env = await loadPage('Team.html', { waitMs: 3500 });
  const text = String(env.window.document.body.innerText || '');
  check(text.includes('Henry Test'), 'Team page shows the DB-edited founder name');
  check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), 'Team page: no script regression', (env.pageErrors || []).slice(0, 1));
  // Restore the original name for future runs.
  await j('POST', '/api/admin/founders/save',
    { id: henry.id, name: 'Henry', localName: 'हेनरी', role: 'Co-Founder & CEO', country: 'India', flag: '🇮🇳', sortOrder: 2, active: true }, TOK);
}

// New founder + delete.
r = await j('POST', '/api/admin/founders/save',
  { name: 'Test Founder P3', localName: 'T3', role: 'Advisor', country: 'Testland', flag: '🇹🇴', sortOrder: 50, active: true }, TOK);
check(r.status === 200 && !!r.d.id, 'founders: Main Admin can create', r.d);
const NEW_ID = r.d.id;
r = await j('GET', '/api/founders');
check((r.d.data || []).some(f => f.name === 'Test Founder P3'), 'founders: new founder appears publicly');
r = await j('POST', '/api/admin/founders/delete', { id: NEW_ID }, TOK);
check(r.status === 200 && r.d.deleted === 1, 'founders: Main Admin can delete', r.d);
r = await j('GET', '/api/founders');
check(!(r.d.data || []).some(f => f.name === 'Test Founder P3'), 'founders: deleted founder gone from public read');

// ===========================================================================
// 2. SUPPORT TICKETS (U046)
// ===========================================================================
r = await j('POST', '/api/support/tickets', { subject: 'Hi', message: 'Too short subject' }, U1.token);
check(r.status === 400, 'tickets: subject < 5 chars rejected -> 400', r.status);
r = await j('POST', '/api/support/tickets', { subject: 'Valid subject here', message: 'short' }, U1.token);
check(r.status === 400, 'tickets: message < 10 chars rejected -> 400', r.status);
r = await j('POST', '/api/support/tickets', { subject: 'Valid subject here', message: 'My deposit is missing', category: 'bogus' }, U1.token);
check(r.status === 400, 'tickets: unknown category rejected -> 400', r.status);

r = await j('POST', '/api/support/tickets',
  { subject: 'Deposit not credited', message: 'I paid ₹200 but the balance did not update.', category: 'deposit' }, U1.token);
check(r.status === 200 && !!r.d.ticketId, 'tickets: user creates a ticket', r.d);
const TICKET_DB = await one('SELECT * FROM support_tickets WHERE ticket_id=?', [r.d.ticketId]);
check(TICKET_DB && TICKET_DB.uid === U1.uid && TICKET_DB.status === 'open',
  'tickets: row stored with uid + open status', TICKET_DB && { uid: TICKET_DB.uid, status: TICKET_DB.status });

// Second user must not see the first user's ticket.
await j('POST', '/api/support/tickets',
  { subject: 'Other user ticket', message: 'Second user unrelated message', category: 'general' }, U2.token);
r = await j('GET', '/api/support/tickets', null, U2.token);
check((r.d.data || []).every(t => t.subject !== 'Deposit not credited'),
  'tickets: users only see their own tickets');

// Unauthenticated and non-admin access to the admin queue.
r = await j('GET', '/api/admin/support/tickets');
check(r.status === 401, 'tickets: admin queue requires login -> 401', r.status);
r = await j('GET', '/api/admin/support/tickets', null, U1.token);
check(r.status === 403, 'tickets: normal user cannot read admin queue -> 403', r.status);
r = await j('GET', '/api/admin/support/tickets', null, SECTOK);
check(r.status === 200, 'tickets: support role CAN read the queue (it is theirs)', r.status);

// Reply + status transition (support role is allowed).
const TICKET_ID = TICKET_DB.id;
r = await j('POST', '/api/admin/support/tickets/reply',
  { id: TICKET_ID, reply: 'Please share your payment screenshot.', status: 'pending' }, SECTOK);
check(r.status === 200 && r.d.success, 'tickets: support role replies + sets pending', r.d);
let row = await one('SELECT * FROM support_tickets WHERE id=?', [TICKET_ID]);
check(row.status === 'pending' && /payment screenshot/.test(row.admin_reply) && row.replied_by === SUP.uid,
  'tickets: reply + status persisted with responder uid', { status: row.status, replied_by: row.replied_by });

// Invalid reply payloads.
r = await j('POST', '/api/admin/support/tickets/reply', { id: TICKET_ID, reply: '', status: 'pending' }, TOK);
check(r.status === 400, 'tickets: empty reply rejected -> 400', r.status);
r = await j('POST', '/api/admin/support/tickets/reply', { id: TICKET_ID, reply: 'ok', status: 'banana' }, TOK);
check(r.status === 400, 'tickets: unknown status rejected -> 400', r.status);
r = await j('POST', '/api/admin/support/tickets/reply', { id: 99999999, reply: 'ghost reply', status: 'resolved' }, TOK);
check(r.status === 404, 'tickets: replying to a missing ticket -> 404', r.status);

// User sees the reply on their own list.
r = await j('GET', '/api/support/tickets', null, U1.token);
check((r.d.data || []).some(t => t.ticket_id === TICKET_DB.ticket_id && t.status === 'pending' && t.admin_reply),
  'tickets: user sees admin reply on their ticket');

// Status filter on the admin queue.
r = await j('GET', '/api/admin/support/tickets?status=pending', null, TOK);
check(r.status === 200 && (r.d.data || []).some(t => t.id === TICKET_ID),
  'tickets: admin status filter finds the pending ticket');
r = await j('GET', '/api/admin/support/tickets?status=banana', null, TOK);
check(r.status === 400, 'tickets: unknown status filter rejected -> 400', r.status);

// Resolve to close the loop.
r = await j('POST', '/api/admin/support/tickets/reply',
  { id: TICKET_ID, reply: 'Resolved — credit applied.', status: 'resolved' }, TOK);
check(r.status === 200, 'tickets: Main Admin resolves the ticket', r.d);

// ===========================================================================
// 3. LEGAL DOCUMENTS (U055)
// ===========================================================================
r = await j('GET', '/api/legal');
check(r.status === 200 && Array.isArray(r.d.data) && r.d.data.length === 4,
  'legal: four documents seeded', r.d.data && r.d.data.length);
check((r.d.data || []).some(d => d.slug === 'terms') && (r.d.data || []).some(d => d.slug === 'privacy'),
  'legal: terms + privacy present');

r = await j('POST', '/api/admin/legal/save', { slug: 'terms', title: 'T&C vTEST', body: 'Test terms body content' }, U1.token);
check(r.status === 403, 'legal: normal user cannot save -> 403', r.status);
r = await j('POST', '/api/admin/legal/save', { slug: 'terms', title: 'T&C vTEST', body: 'x' }, SECTOK);
check(r.status === 403, 'legal: support role cannot save (Main Admin only) -> 403', r.status);
r = await j('POST', '/api/admin/legal/save', { slug: 'bogus', title: 'Nope', body: 'x' }, TOK);
check(r.status === 400, 'legal: unknown slug rejected -> 400', r.status);
r = await j('POST', '/api/admin/legal/save', { slug: 'terms', title: 'T&C vTEST', body: 'Test terms body content' }, TOK);
check(r.status === 200 && r.d.success, 'legal: Main Admin saves a document', r.d);
r = await j('GET', '/api/legal');
check((r.d.data || []).some(d => d.slug === 'terms' && d.title === 'T&C vTEST' && d.body === 'Test terms body content'),
  'legal: edit persists to public read');
// Restore blank body so the suite is re-runnable.
await j('POST', '/api/admin/legal/save', { slug: 'terms', title: 'Terms & Conditions', body: '' }, TOK);

// ===========================================================================
// 4. DASHBOARD CUSTOMIZATION (U073)
// ===========================================================================
r = await j('GET', '/api/admin/dashboard/prefs', null, U1.token);
check(r.status === 403, 'dash prefs: normal user cannot read -> 403', r.status);
r = await j('POST', '/api/admin/dashboard/prefs', { hidden: ['stats'] }, U1.token);
check(r.status === 403, 'dash prefs: normal user cannot save -> 403', r.status);
r = await j('POST', '/api/admin/dashboard/prefs', { hidden: ['stats'] }, SECTOK);
check(r.status === 403, 'dash prefs: support role cannot save (Main Admin only) -> 403', r.status);

r = await j('GET', '/api/admin/dashboard/prefs', null, TOK);
check(r.status === 200 && Array.isArray(r.d.data.hidden), 'dash prefs: defaults readable', r.d.data);

r = await j('POST', '/api/admin/dashboard/prefs',
  { hidden: ['rules', 'top-referrer', 'bogus-widget'] }, TOK);
check(r.status === 200 && r.d.data.hidden.length === 2 &&
  r.d.data.hidden.includes('rules') && r.d.data.hidden.includes('top-referrer'),
  'dash prefs: save hides widgets; bogus ids silently dropped', r.d.data);
r = await j('GET', '/api/admin/dashboard/prefs', null, TOK);
check(r.d.data.hidden.includes('rules') && r.d.data.hidden.includes('top-referrer'),
  'dash prefs: layout persists');
// Reset to all-visible for future runs.
r = await j('POST', '/api/admin/dashboard/prefs', { hidden: [] }, TOK);
check(r.status === 200 && r.d.data.hidden.length === 0, 'dash prefs: reset to all visible', r.d.data);

// ===========================================================================
// 5. AUDIT ROWS
// ===========================================================================
for (const action of ['founder_saved', 'founder_deleted', 'support_ticket_replied', 'legal_document_saved', 'dashboard_prefs_saved']) {
  const cnt = await one('SELECT COUNT(*) c FROM admin_action_ledger_v2 WHERE action=?', [action]);
  check(Number(cnt.c) > 0, 'audit: ' + action + ' recorded');
}

// ===========================================================================
// 6. ADMIN PANEL PARSING (the new tabs must not break the panel)
// ===========================================================================
{
  const env = await loadPage('admin_2.html', { waitMs: 2500 });
  check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), 'admin panel: no script regression', (env.pageErrors || []).slice(0, 1));
  const ids = ['tab-founders', 'tab-legal', 'support-tickets-body', 'dash-widget-toggles'];
  for (const id of ids) check(!!env.window.document.getElementById(id), 'admin panel: #' + id + ' present');
}

await db.end();
console.log('\nPHASE3 CONTENT SUITE: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
