// Pre-cleanup backup via the RUNNING app's own endpoints: create, then
// verify (checksum + scratch-restore). Prints booleans only.
import fs from 'fs';
const B = 'http://127.0.0.1:3000';
const creds = JSON.parse(fs.readFileSync('.e2e_admin_creds.json', 'utf8'));
const J = async (m, p, b, t) => {
  const h = { 'Content-Type': 'application/json' };
  if (t) h.Authorization = 'Bearer ' + t;
  const r = await fetch(B + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined });
  let d = {}; try { d = await r.json(); } catch (e) {}
  return { s: r.status, d };
};
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x).slice(0, 250) : '')); } };

const pl = await J('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(pl.s === 200 && !!pl.d.token, 'admin panel-login', pl.s);
const T = pl.d.token;

const c = await J('POST', '/api/admin/backups/create', {}, T);
check(c.s === 200 && !!c.d.data && !!c.d.data.file, 'backup created', c.s === 200 ? c.d : c.d);
const file = c.d.data && c.d.data.file;
if (file) {
  const v = await J('POST', '/api/admin/backups/verify', { file }, T);
  const dd = v.d.data || {};
  check(v.s === 200 && dd.checksumOk === true, 'backup checksum verified', dd);
  check(v.s === 200 && dd.importOk === true, 'backup scratch-restore import OK', dd);
  check(v.s === 200 && dd.integrity === true, 'backup integrity = VERIFIED', dd.error || dd.counts);
  console.log('BACKUP_FILE ' + file);
  console.log('BACKUP_COUNTS ' + JSON.stringify(dd.counts || {}));
}
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
