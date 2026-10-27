// ---------------------------------------------------------------------------
// FIX C — PERMANENT THEME LIBRARY (save / apply / restore / duplicate / preview)
// Isolated E2E against earningpay_test @3999. Verifies that saving or applying
// a theme never destroys another saved theme, that an old theme can be
// restored, that previewing does not change the active theme, that every
// destructive write archives a snapshot first, and that only the Main Admin
// can manage the library. Restores the shared test DB's original theme at the
// end and removes the entries this suite created.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import crypto from 'crypto';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8')); }
  catch (e) { return { email: process.env.EP_ADMIN_EMAIL || '', password: process.env.EP_ADMIN_PASSWORD || '' }; }
})();

let pass = 0, fail = 0;
const check = (c, l, x) => {
  if (c) { pass++; console.log('PASS  ' + l); }
  else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); }
};
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());
const one = async (sql, p = []) => { const [r] = await db.query(sql, p); return r[0]; };
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const publicTheme = async () => (await j('GET', '/api/brand-theme')).d.data || {};
const library = async (tok) => (await j('GET', '/api/admin/brand-theme/library', null, tok)).d.data || {};
const entryById = async (entries, id) => (entries || []).find(e => Number(e.id) === Number(id)) || null;

// ---------------- setup ----------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && al.d.role === 'main', 'main admin panel-login', al.d && al.d.role);
const TOK = al.d.token;

const ts = Date.now();
const email = `thlib${ts}@test.local`;
const phone = String(ts).slice(-10) + '0001';
const supReg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Support Theme', phone });
const SUP_UID = supReg.d && supReg.d.uid;
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync('supportpw1', salt, 64).toString('hex');
await db.query('INSERT INTO admin_users (user_id, password_hash, name, email, role, active) VALUES (?,?,?,?,?,1)',
  [SUP_UID, `${salt}:${hash}`, 'Support Theme', email, 'support']);
const secLogin = await j('POST', '/api/admin/panel-login', { userId: SUP_UID, password: 'supportpw1' });
const SECTOK = secLogin.d && secLogin.d.token;

// ---------------- 0. authorization + baseline ----------------
let r = await j('GET', '/api/admin/brand-theme/library');
check(r.status === 401, 'library: no token -> 401', r.status);
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: 'Nope' });
check(r.status === 401, 'library save-as: no token -> 401', r.status);
check(!!SECTOK, 'support admin login for authorization checks', secLogin.d && secLogin.d.role);
r = await j('GET', '/api/admin/brand-theme/library', null, SECTOK);
check(r.status === 403, 'library: support role -> 403', r.status);
r = await j('POST', '/api/admin/brand-theme/library/apply', { id: 1 }, SECTOK);
check(r.status === 403, 'library apply: support role -> 403', r.status);
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: 'X' }, SECTOK);
check(r.status === 403, 'library save-as: support role -> 403', r.status);

const original = await publicTheme();
check(!!original.preset, 'public theme read works unauthenticated', original.preset);
const originalSnapshot = { preset: original.preset, colors: original.colors, animations: original.animations };
// Save the untouched original look first so this suite can restore it exactly.
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: `FixC Original ${ts}` }, TOK);
check(r.status === 200 && r.d.data && r.d.data.saved, 'save-as: original look captured for restore', r.d.data && r.d.data.saved);
const ORIGINAL_ID = r.d.data && r.d.data.saved && r.d.data.saved.id;
r = await j('GET', '/api/admin/brand-theme/library', null, TOK);
check(r.status === 200 && r.d.data && Array.isArray(r.d.data.entries), 'library: main admin can list', r.d.data && Object.keys(r.d.data));
const base = await library(TOK);
const createdIds = [ORIGINAL_ID];

// ---------------- 1. two themes saved independently ----------------
r = await j('POST', '/api/admin/brand-theme/save', { preset: 'midnight-navy' }, TOK);
check(r.status === 200 && r.d.data && r.d.data.preset === 'midnight-navy', 'activate preset midnight-navy', r.d.data && r.d.data.preset);
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: `FixC Theme A ${ts}` }, TOK);
check(r.status === 200 && r.d.data && r.d.data.saved, 'save theme A', r.d.data && r.d.data.saved);
const A_ID = r.d.data && r.d.data.saved && r.d.data.saved.id;
createdIds.push(A_ID);
r = await j('POST', '/api/admin/brand-theme/save', { preset: 'luxury-gold' }, TOK);
check(r.status === 200 && r.d.data && r.d.data.preset === 'luxury-gold', 'activate preset luxury-gold', r.d.data && r.d.data.preset);
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: `FixC Theme B ${ts}` }, TOK);
check(r.status === 200 && r.d.data && r.d.data.saved, 'save theme B', r.d.data && r.d.data.saved);
const B_ID = r.d.data && r.d.data.saved && r.d.data.saved.id;
createdIds.push(B_ID);

let lib = await library(TOK);
const eA = await entryById(lib.entries, A_ID);
const eB = await entryById(lib.entries, B_ID);
check(!!eA && eA.preset === 'midnight-navy', 'themes saved INDEPENDENTLY: A keeps midnight-navy after B was saved', eA);
check(!!eB && eB.preset === 'luxury-gold', 'themes saved INDEPENDENTLY: B keeps luxury-gold', eB);
check(eA && eB && eA.preset !== eB.preset, 'saving a new theme does not overwrite an old saved theme');

// ---------------- 2. apply / restore ----------------
r = await j('POST', '/api/admin/brand-theme/library/apply', { id: A_ID }, TOK);
check(r.status === 200 && r.d.data && r.d.data.preset === 'midnight-navy', 'apply theme A -> active becomes midnight-navy', r.d.data && r.d.data.preset);
let live = await publicTheme();
check(live.preset === 'midnight-navy', 'APPLIED theme A is served by the public /api/brand-theme (persists on reload)', live.preset);

r = await j('POST', '/api/admin/brand-theme/library/apply', { id: B_ID }, TOK);
check(r.status === 200 && r.d.data && r.d.data.preset === 'luxury-gold', 'apply theme B -> active becomes luxury-gold', r.d.data && r.d.data.preset);
live = await publicTheme();
check(live.preset === 'luxury-gold', 'public theme now serves B', live.preset);
lib = await library(TOK);
const eA2 = await entryById(lib.entries, A_ID);
check(!!eA2 && eA2.preset === 'midnight-navy', 'applying B did NOT overwrite saved theme A', eA2);

// RESTORE: switch back to A — the old theme must come back exactly.
r = await j('POST', '/api/admin/brand-theme/library/apply', { id: A_ID }, TOK);
check(r.status === 200, 'RESTORE: re-apply theme A', r.status);
live = await publicTheme();
check(live.preset === 'midnight-navy' && String(live.primary).toLowerCase() === String(eA2.primary).toLowerCase(),
  'RESTORE: old theme restored with its exact colors', { preset: live.preset, primary: live.primary, saved: eA2 && eA2.primary });

// ---------------- 3. preview never changes the active theme ----------------
const beforePreview = await publicTheme();
r = await j('GET', `/api/admin/brand-theme/library/entry?id=${B_ID}`, null, TOK);
check(r.status === 200 && r.d.data && r.d.data.config && r.d.data.config.preset === 'luxury-gold',
  'PREVIEW: entry config loads for client-side preview', r.d.data && r.d.data.config && r.d.data.config.preset);
await waitMs(200);
const afterPreview = await publicTheme();
check(afterPreview.preset === beforePreview.preset && JSON.stringify(afterPreview.primary) === JSON.stringify(beforePreview.primary),
  'PREVIEW: active theme unchanged after previewing another theme', { before: beforePreview.preset, after: afterPreview.preset });

// ---------------- 4. destructive writes archive a snapshot first ----------------
// Move the ACTIVE look to a distinct state first, so the archive that follows
// cannot be a deduplication skip — the assertion proves the real behaviour.
r = await j('POST', '/api/admin/brand-theme/library/apply', { id: B_ID }, TOK);
check(r.status === 200 && r.d.data.preset === 'luxury-gold', 'stage a distinct active look (luxury-gold) before the overwrite', r.d.data && r.d.data.preset);
const snapsBefore = Number((await one("SELECT COUNT(*) c FROM theme_library WHERE kind='snapshot'")).c);
r = await j('POST', '/api/admin/brand-theme/save', { preset: 'royal-purple' }, TOK);
check(r.status === 200 && r.d.data.preset === 'royal-purple', 'overwrite active theme with royal-purple', r.d.data && r.d.data.preset);
const snapsAfter = Number((await one("SELECT COUNT(*) c FROM theme_library WHERE kind='snapshot'")).c);
check(snapsAfter > snapsBefore, 'archived a snapshot BEFORE overwriting the active theme', { before: snapsBefore, after: snapsAfter });
const snapRows = await db.query("SELECT config_json FROM theme_library WHERE kind='snapshot' ORDER BY id DESC LIMIT 5");
const snapPresets = (snapRows[0] || []).map(x => { try { return JSON.parse(String(x.config_json)).preset; } catch (e) { return null; } });
check(snapPresets.includes('luxury-gold'), 'snapshot preserves the pre-overwrite look (luxury-gold recoverable)', snapPresets);

// Apply A again = recovery from the overwrite through the library itself.
r = await j('POST', '/api/admin/brand-theme/library/apply', { id: A_ID }, TOK);
live = await publicTheme();
check(live.preset === 'midnight-navy', 'recovery: A re-applied after the destructive save', live.preset);

// ---------------- 5. duplicate + update + delete ----------------
r = await j('POST', '/api/admin/brand-theme/library/duplicate', { id: A_ID, name: `FixC Copy ${ts}` }, TOK);
check(r.status === 200 && r.d.data && r.d.data.duplicated, 'duplicate creates a new independent entry', r.d.data && r.d.data.duplicated);
const COPY_ID = r.d.data && r.d.data.duplicated && r.d.data.duplicated.id;
createdIds.push(COPY_ID);
lib = await library(TOK);
const eCopy = await entryById(lib.entries, COPY_ID);
check(!!eCopy && eCopy.preset === 'midnight-navy', 'duplicate carries the source config', eCopy);

// duplicate name is auto-suffixed, never silently merged/overwritten
r = await j('POST', '/api/admin/brand-theme/library/save-as', { name: `FixC Theme A ${ts}` }, TOK);
const dupeName = r.d.data && r.d.data.saved && r.d.data.saved.name;
check(r.status === 200 && dupeName !== `FixC Theme A ${ts}`, 'save-as never overwrites an existing name (auto-suffix)', dupeName);
if (r.d.data && r.d.data.saved) createdIds.push(r.d.data.saved.id);

r = await j('POST', '/api/admin/brand-theme/library/delete', { id: COPY_ID }, TOK);
check(r.status === 400 && /confirm/i.test(r.d.error || ''), 'delete without confirm -> 400', r.d);
r = await j('POST', '/api/admin/brand-theme/library/delete', { id: COPY_ID, confirm: 'DELETE' }, TOK);
check(r.status === 200, 'delete with confirm removes the entry', r.status);
lib = await library(TOK);
check(!(lib.entries || []).some(e => Number(e.id) === Number(COPY_ID)), 'deleted entry gone from library', null);

// update: writing the active config into a saved entry keeps a snapshot of it
r = await j('POST', '/api/admin/brand-theme/library/update', { id: A_ID }, TOK);
check(r.status === 200, 'update: write current active config into an entry', r.status);

// ---------------- 6. persistence after "reload" ----------------
live = await publicTheme();
const again = await publicTheme();
check(JSON.stringify(live.colors) === JSON.stringify(again.colors) && live.preset === again.preset,
  'theme persists across repeated reads (reload)', { preset: again.preset });

// ---------------- restore the shared test DB ----------------
if (ORIGINAL_ID) {
  r = await j('POST', '/api/admin/brand-theme/library/apply', { id: ORIGINAL_ID }, TOK);
  check(r.status === 200, 'cleanup: original theme restored', r.status);
}
const restored = await publicTheme();
check(restored.preset === originalSnapshot.preset, 'cleanup: active preset back to baseline', { was: originalSnapshot.preset, now: restored.preset });

// remove every entry this suite created (snapshots made by it stay in the bounded history)
for (const id of createdIds) {
  if (!id) continue;
  await j('POST', '/api/admin/brand-theme/library/delete', { id, confirm: 'DELETE' }, TOK);
}
// Snapshots this suite generated are named after its entries — remove those
// test artifacts too (bounded history rows belong to real themes, not to us).
await db.query('DELETE FROM theme_library WHERE name LIKE ? OR name LIKE ?', [`%FixC%${ts}%`, `FixC Original ${ts}`]);
lib = await library(TOK);
const leftovers = (lib.entries || []).filter(e => String(e.name || '').includes('FixC') && String(e.name || '').includes(String(ts)));
check(leftovers.length === 0, 'cleanup: no FixC library entries left behind', leftovers.map(e => e.name));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
