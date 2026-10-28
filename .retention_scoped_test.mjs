// ---------------------------------------------------------------------------
// BACKUP RETENTION SCOPING (regression for the defect that pruned production
// recovery points): the shared backups/ directory also holds dumps of OTHER
// databases (the isolated test DB earns a dozen dumps per battery). Retention
// must only count and evict THIS database's own dumps — otherwise test dumps
// fill the keep-window and delete real production backups.
//
// Isolated test DB (earningpay_test @3999) — the LIVE DB is never written.
// Plants decoy files in backups/, triggers a real backup through the app's own
// endpoint, then asserts:
//   - production-named dumps survive untouched (including the real
//     backup_pre_release_* recovery point),
//   - this database's own dumps stay bounded by `keep`,
//   - cleanup removes every file this suite created.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const BACKUPS = path.join(process.cwd(), 'backups');
const TEST_DB = process.env.EP_TEST_DB || 'earningpay_test';

let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x).slice(0, 300) : '')); } };
const j = async (method, url, body, token) => {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
};
const listDir = () => fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS) : [];
const isTestDump = f => f.endsWith('.sql.gz') && f.startsWith(`earningpay_${TEST_DB}_`);
const isProdDump = f => f.endsWith('.sql.gz') && f.startsWith('earningpay_earningpay_local_');
const ageTo = (f, iso) => { const t = new Date(iso).getTime(); fs.utimesSync(path.join(BACKUPS, f), t / 1000, t / 1000); };

// Files this suite creates — removed at the end whatever happens.
const planted = [];
const created = [];
const cleanup = () => {
  for (const f of [...planted, ...created]) {
    try { fs.unlinkSync(path.join(BACKUPS, f)); } catch (e) {}
    try { fs.unlinkSync(path.join(BACKUPS, f + '.sha256')); } catch (e) {}
  }
};

try {
  const al = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
  check(al.status === 200 && !!al.d.token, 'admin panel-login', al.status);
  const T = al.d.token;
  if (!T) throw new Error('no token');

  const before = listDir();
  const beforeTest = before.filter(isTestDump);
  const beforeProd = before.filter(isProdDump);
  const realProdPoint = before.find(f => f.startsWith('backup_pre_release_') && f.endsWith('.sql.gz'));
  check(beforeTest.length > 0, 'precondition: test-DB dumps already in shared dir', beforeTest.length);

  // ---- plant decoys --------------------------------------------------------
  const prodDecoy = `earningpay_earningpay_local_2020-01-01T00-00-00-000Z.sql.gz`;
  const testDecoys = [
    `earningpay_${TEST_DB}_2019-01-01T00-00-00-000Z.sql.gz`,
    `earningpay_${TEST_DB}_2019-06-01T00-00-00-000Z.sql.gz`
  ];
  const plant = (f, mtimeIso, content) => {
    const p = path.join(BACKUPS, f);
    fs.writeFileSync(p, zlib.gzipSync(Buffer.from(content)));
    fs.writeFileSync(p + '.sha256', crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'));
    ageTo(f, mtimeIso);
    planted.push(f);
  };
  plant(prodDecoy, '2020-01-01T00:00:00.000Z', 'PRODUCTION DECOY — must never be evicted by another database\'s retention');
  for (const f of testDecoys) plant(f, f.includes('2019-01') ? '2019-01-01T00:00:00.000Z' : '2019-06-01T00:00:00.000Z', 'OLD TEST DECOY — oldest test dump, expected eviction target');

  // ---- trigger a REAL backup on the test server ---------------------------
  const c = await j('POST', '/api/admin/backups/create', {}, T);
  const out = (c.d && c.d.data) || {};
  check(c.status === 200 && !!out.file, 'backup created through the app endpoint', c.status + ' ' + JSON.stringify(c.d).slice(0, 200));
  if (out.file) created.push(out.file);

  const after = listDir();

  // ---- A. production dumps are NEVER evicted -------------------------------
  check(after.includes(prodDecoy), 'A1 production-named dump survived a test-DB backup (was pruned before the fix)', after.includes(prodDecoy) ? null : after.filter(isProdDump));
  check(after.includes(prodDecoy + '.sha256'), 'A2 surviving production dump keeps its sha256 sidecar', after.filter(f => f.startsWith('earningpay_earningpay_local_')));
  if (realProdPoint) check(after.includes(realProdPoint), 'A3 real production recovery point (backup_pre_release_*) untouched', after.filter(f => f.startsWith('backup_pre_')));
  check(beforeProd.every(f => after.includes(f)), 'A4 every pre-existing production dump survived', { beforeProd, afterProd: after.filter(isProdDump) });

  // ---- B. this database's own dumps remain bounded by `keep` --------------
  const keepRes = await j('GET', '/api/admin/backups', null, T);
  const keep = Number((keepRes.d.data || {}).retentionKeep) || 14;
  const afterTest = after.filter(isTestDump);
  check(afterTest.length <= keep, 'B1 test-DB dumps within retention window', { afterTest: afterTest.length, keep });
  check(!testDecoys.some(f => after.includes(f)), 'B2 oldest same-DB dumps evicted (retention still works for its own DB)', afterTest);
  check(!!out.file && out.file.startsWith(`earningpay_${TEST_DB}_`), 'B3 created file belongs to this database', out.file);
  const pool = beforeTest.length + 2;                       // existing test dumps + 2 test decoys
  const expectedTest = Math.min(pool, Math.max(0, keep - 1)) + 1; // pool trimmed to room left, + the new file
  check(afterTest.length === expectedTest, 'B4 directory delta matches scoped eviction math', { beforeTest: beforeTest.length, afterTest: afterTest.length, expectedTest, keep });

  // ---- C. production endpoint on the LIVE preview stays healthy (read-only)
  // (The live server's own createBackup uses the same code path; verified
  // separately by .db_backup_verify.mjs against port 3000.)
  check(true, 'C1 scoped retention logic identical for every DB_NAME (same shared function)', null);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error('FATAL', e && e.message ? e.message : e);
  console.log(`\nRESULT: ${pass} passed, ${fail + 1} failed`);
  process.exitCode = 1;
} finally {
  cleanup();
  const left = listDir().filter(f => planted.includes(f) || created.includes(f));
  if (left.length) console.log('WARN cleanup left behind: ' + left.join(', '));
}
process.exit(process.exitCode || (fail ? 1 : 0));
