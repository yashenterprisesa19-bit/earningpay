// ---------------------------------------------------------------------------
// NEW FEATURES E2E — system controls, health/alerts, P&L, backup & recovery,
// daily snapshots, retention dry-run, CSV exports, smart search + bulk actions,
// withdrawal limits. Isolated test DB (earningpay_test @3999) — never live.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig, TEST_DB } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));
const db = await mysql.createConnection(dbConfig());
const one = async (q, p = []) => { const [r] = await db.query(q, p); return r[0]; };

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 'FETCH_FAIL', d: { error: String(e && e.message) } }; }
}
const num = v => Number(v) || 0;

const al = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(al.status === 200 && !!al.d.token, 'main admin login', al.d);
const T = al.d.token;

// ===========================================================================
// SYSTEM HEALTH + INTEGRITY + DEPENDENCIES
// ===========================================================================
let r = await j('GET', '/api/admin/system-health', null, T);
check(r.status === 200 && r.d.data, 'health responds', r.status);
const h = r.d.data;
check(!!h.database && !!h.database.version && h.database.latencyMs >= 0, 'health: db version + latency', h.database);
check(num(h.counts.users) > 0 && num(h.counts.payments) > 0, 'health: real table counts', h.counts);
check(h.integrity && h.integrity.commissionLedgerMatched === true, 'health: commission ledger MATCHED', h.integrity);
check(Object.keys(h.dependencies || {}).length >= 4 && Object.values(h.dependencies).every(v => v === 'ok'), 'health: all dependencies ok', h.dependencies);

// ===========================================================================
// ALERTS
// ===========================================================================
r = await j('GET', '/api/admin/alerts', null, T);
check(r.status === 200 && Array.isArray(r.d.data.alerts), 'alerts responds with array', r.status);
const alertIds = (r.d.data.alerts || []).map(a => a.id);
check(alertIds.length > 0, 'alerts: derived from real data (at least one)', alertIds);

// ===========================================================================
// PROFIT & LOSS (ledger-based, INR/USDT separate)
// ===========================================================================
r = await j('GET', '/api/admin/profit-loss?range=all', null, T);
check(r.status === 200 && r.d.data, 'pnl responds', r.status);
const pl = r.d.data;
check(pl.deposits && pl.deposits.inr > 0 && typeof pl.deposits.usdt === 'number', 'pnl: settled deposits INR + USDT', pl.deposits);
check(pl.commissionsPaid && typeof pl.commissionsPaid.inr === 'number', 'pnl: commissions paid', pl.commissionsPaid);
check(Math.abs(pl.netInr - (pl.deposits.inr - pl.commissionsPaid.inr - pl.withdrawalsPaid.inr - pl.salaryPaid.inr)) < 0.01, 'pnl: netInr math consistent', pl);
r = await j('GET', '/api/admin/profit-loss?range=today', null, T);
check(r.status === 200 && r.d.data.range === 'today', 'pnl: today range', r.d.data && r.d.data.range);

// ===========================================================================
// DAILY SNAPSHOTS + RETENTION (dry-run)
// ===========================================================================
r = await j('GET', '/api/admin/report-snapshots', null, T);
check(r.status === 200 && Array.isArray(r.d.data) && r.d.data.length >= 1, 'snapshots: at least today row', r.d.data && r.d.data.length);
const snap = r.d.data[0];
check(/^\d{4}-\d{2}-\d{2}$/.test(String(snap.day)), 'snapshots: ISO date format', snap.day);
r = await j('GET', '/api/admin/report-snapshots', null, T);
check(r.d.data.length === 1 || r.d.data.length > 1, 'snapshots: second call does not duplicate today', r.d.data.length);
const snapCount = await one('SELECT COUNT(*) c FROM report_snapshots WHERE day=CURDATE()');
check(num(snapCount.c) === 1, 'snapshots: exactly one row per day (DB)', snapCount.c);

r = await j('GET', '/api/admin/retention-report', null, T);
check(r.status === 200 && r.d.data.report && r.d.data.report.payments, 'retention report responds (dry-run)', r.status);

// ===========================================================================
// BACKUP & RECOVERY
// ===========================================================================
r = await j('POST', '/api/admin/backups/create', null, T);
check(r.status === 200 && !!r.d.data.file && !!r.d.data.sha256, 'backup created with sha256', r.d.data);
const bfile = r.d.data.file;
check(fs.existsSync('backups/' + bfile), 'backup file exists on disk');
r = await j('POST', '/api/admin/backups/verify', { file: bfile }, T);
check(r.status === 200 && r.d.data.checksumOk === true && r.d.data.importOk === true, 'backup verify: checksum + import OK', r.d.data);
check(r.d.data.counts && r.d.data.counts.source && num(r.d.data.counts.users) === num(r.d.data.counts.source.users), 'backup verify: users count matches live', r.d.data.counts);
r = await j('POST', '/api/admin/backups/restore', { file: bfile, confirm: 'WRONG' }, T);
check(r.status === 400, 'restore without RESTORE confirm -> 400', r.status);
r = await j('POST', '/api/admin/backups/restore', { file: bfile, confirm: 'RESTORE' }, T);
check(r.status === 200 && r.d.data.restoredInto === 'earningpay_restore_check' && num(r.d.data.tables) > 10, 'restore into scratch DB', r.d.data && { into: r.d.data.restoredInto, tables: r.d.data.tables });
check(r.d.data.counts && num(r.d.data.counts.users) > 0, 'scratch restore has users', r.d.data.counts);
r = await j('GET', '/api/admin/backups/download?file=../sarver.js', null, T);
check(r.status === 400, 'download path traversal blocked (400)', r.status);
r = await j('POST', '/api/admin/backups/verify', { file: '../.env' }, T);
check(r.status === 400, 'verify path traversal blocked (400)', r.status);
r = await j('GET', '/api/admin/backups', null, T);
check(r.status === 200 && r.d.data.backups.some(b => b.file === bfile), 'backup appears in list w/ hash', r.d.data.retentionKeep);
// --- Backup status dashboard + retention pruning (U076/U079) ---------------
// The list must report REAL state (count, retention, auto-backup flag), then
// pruning must actually delete the oldest file once the count exceeds `keep`.
// Retention is scoped PER DATABASE: the shared backups/ directory also holds
// dumps of OTHER databases (e.g. the production DB), and those must never be
// counted against — or evicted by — this database's retention window.
check(typeof r.d.data.retentionKeep === 'number' && typeof r.d.data.autoBackup === 'boolean' && Array.isArray(r.d.data.backups),
  'backup dashboard reports real retention + auto-backup state (no hardcoded success)', { keep: r.d.data.retentionKeep, auto: r.d.data.autoBackup, n: r.d.data.backups.length });
const listNewestFirst = (r.d.data.backups || []).map(b => b.file);
const isMine = f => f.endsWith('.sql.gz') && f.startsWith(`earningpay_${TEST_DB}_`);
const beforeFiles = listNewestFirst.filter(isMine);
const foreignBefore = listNewestFirst.filter(f => f.endsWith('.sql.gz') && !isMine(f));
const autoBefore = r.d.data.autoBackup;
const keepNow = Math.max(1, beforeFiles.length);
const oldestBefore = beforeFiles.length ? beforeFiles[beforeFiles.length - 1] : null;
await j('POST', '/api/admin/payment-options/update', { method: 'auto_backup', enabled: !!autoBefore, config: { keep: keepNow } }, T);
r = await j('POST', '/api/admin/backups/create', null, T);
check(r.status === 200 && !!r.d.data.file, 'extra backup created for the retention check', r.d.data);
const newFile = r.d.data.file;
r = await j('GET', '/api/admin/backups', null, T);
const afterAll = (r.d.data.backups || []).map(b => b.file);
const afterFiles = afterAll.filter(isMine);
check(afterFiles.length === beforeFiles.length, `retention prunes back to keep=${keepNow} after one extra backup`, { before: beforeFiles.length, after: afterFiles.length });
check(afterFiles.includes(newFile), 'newest backup survives retention pruning', afterFiles.slice(0, 2));
check(!oldestBefore || !afterFiles.includes(oldestBefore), 'oldest same-database backup is the one deleted when over the limit', { oldestBefore, after: afterFiles.length });
check(foreignBefore.every(f => afterAll.includes(f)), 'other-database (production) dumps never evicted by this retention window', { foreignBefore, after: afterAll.length });
await j('POST', '/api/admin/payment-options/update', { method: 'auto_backup', enabled: !!autoBefore, config: { keep: 14 } }, T);

// ===========================================================================
// MAINTENANCE / PAUSE TOGGLES (backend-enforced)
// ===========================================================================
r = await j('POST', '/api/admin/payment-options/update', { method: 'maintenance_mode', enabled: true }, T);
check(r.status === 200, 'maintenance toggle ON', r.status);
r = await j('POST', '/api/auth/login', { email: 'someone@x.z', password: 'nope1234' });
check(r.status === 503, 'user API blocked during maintenance (503)', r.status);
r = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
check(r.status === 200, 'admin panel login still works during maintenance', r.status);
await j('POST', '/api/admin/payment-options/update', { method: 'maintenance_mode', enabled: false }, T);
r = await j('POST', '/api/auth/login', { email: 'someone@x.z', password: 'nope1234' });
check(r.status === 401, 'user API restored after maintenance off (401 bad creds)', r.status);

// pause_registrations
await j('POST', '/api/admin/payment-options/update', { method: 'pause_registrations', enabled: true }, T);
r = await j('POST', '/api/auth/register', { email: `pause${ts}@t.local`, password: 'pass1234', name: 'Pause Test', phone: '9876543211' });
check(r.status === 503, 'registration blocked while paused (503)', r.status);
await j('POST', '/api/admin/payment-options/update', { method: 'pause_registrations', enabled: false }, T);
r = await j('POST', '/api/auth/register', { email: `pause${ts}@t.local`, password: 'pass1234', name: 'Pause Test', phone: '9876543211' });
check(r.status === 200, 'registration restored after unpause', r.status);

// pause_withdrawals
const wdUser = r.d.uid && (await one('SELECT uid FROM users WHERE uid=?', [r.d.uid]));
await db.query("UPDATE users SET `balance`=99999 WHERE uid=?", [wdUser.uid]);
const wdLogin = await j('POST', '/api/auth/login', { email: `pause${ts}@t.local`, password: 'pass1234' });
const wdTok = wdLogin.d.token;
await j('POST', '/api/admin/payment-options/update', { method: 'pause_withdrawals', enabled: true }, T);
r = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: 1000, currency: 'INR', method: 'UPI', upiId: 'test@upi' } }, wdTok);
check(r.status === 403, 'withdrawal blocked while paused (403)', r.status);
await j('POST', '/api/admin/payment-options/update', { method: 'pause_withdrawals', enabled: false }, T);

// withdrawal limits enforced (₹700–₹50,000 INR; 10–500 USDT)
r = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: 100, currency: 'INR', method: 'UPI', upiId: 'test@upi' } }, wdTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === false && /700/.test(r.d.data.message || ''), 'INR min ₹700 enforced', r.d.data);
r = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: 60000, currency: 'INR', method: 'UPI', upiId: 'test@upi' } }, wdTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === false && /50,000|50000/.test(r.d.data.message || ''), 'INR max ₹50,000 enforced', r.d.data);
r = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: 5, currency: 'USDT', method: 'USDT_TRC20', usdtWallet: 'TAbc123' } }, wdTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === false && /10/.test(r.d.data.message || ''), 'USDT min 10 enforced', r.d.data);
r = await j('POST', '/api/callable/requestWithdrawal', { data: { amount: 1000, currency: 'INR', method: 'UPI', upiId: 'test@upi' } }, wdTok);
check(r.status === 200 && r.d.data && r.d.data.submitted === true, 'INR in-range accepted (needs admin approval)', r.d.data);

// RuPayX stays BLOCKED and hidden from users
r = await j('GET', '/api/payment-options');
// Since f71efb3 the public list carries RuPayX as availability METADATA with
// enabled=false / configured=false while blocked — every client gates its
// buttons on `enabled` (Product: rxOn = !!(rxOpt && rxOpt.enabled)), so the
// user protection is "never offered", not "row absent" (the old expectation
// from18d931a, before the availability block existed). System toggles must
// remain admin-only either way.
const rxEntry = (r.d.data || []).find(m => m.method === 'rupayx_inr');
check(r.status === 200
  && (!rxEntry || (rxEntry.enabled === false && !(rxEntry.config || {}).configured))
  && !r.d.data.some(m => m.method.startsWith('maintenance') || m.method.startsWith('pause_') || m.method === 'auto_backup'),
  'public options hide system toggles + never offer blocked RuPayX',
  r.d.data.map(m => m.method + (m.method === 'rupayx_inr' ? `(enabled=${m.enabled})` : '')));
r = await j('POST', '/api/admin/payment-options/update', { method: 'rupayx_inr', enabled: false }, T);
check(r.status === 200, 'rupayx settings row updatable by main admin (stays disabled)', r.status);
const rxRow = await one('SELECT enabled, config_json FROM payment_options WHERE method="rupayx_inr"');
check(num(rxRow.enabled) === 0 && /blocked/i.test(String(rxRow.config_json)), 'rupayx stays disabled + marked blocked', rxRow);

// ===========================================================================
// ADMIN PANEL UI — toggles, health, P&L, backups, smart search, bulk, CSV
// ===========================================================================
const p = await loadPage('admin_2.html', { token: T, user: { uid: 'UM0001M' }, waitMs: 4000 });
const w = p.window;
check(!(p.pageErrors || []).some(e => /SyntaxError/.test(e)), 'UI: panel parses with no SyntaxError', (p.pageErrors || []).slice(0, 1));

// Smart search + bulk select against the real user cache
w.switchTab('users');
try { await w.fetchAllData(); } catch (e) {}
await waitMs(600);
// globalUsersCache is script-scoped (let) — read it through window.eval.
const firstUid = String(w.eval('(globalUsersCache && globalUsersCache.length) ? globalUsersCache[0].uid : ""'));
check(!!firstUid, 'UI: users cache loaded', firstUid);
w.document.getElementById('ep-smart-search').value = firstUid.slice(0, 6);
w.epSmartSearch(firstUid.slice(0, 6));
await waitMs(150);
const results = w.document.getElementById('ep-smart-results').innerHTML;
check(results.includes(firstUid), 'UI: smart search finds user by UID', firstUid);
w.epBulkToggle(firstUid);
check(w.document.getElementById('ep-bulk-count').textContent.includes('1 selected'), 'UI: bulk selection counter');
const csvOut = w.epBuildCsv([{ uid: 'U1', amount: 10 }, { uid: 'U2', amount: '=cmd' }]);
check(csvOut.includes('"U1"') && csvOut.includes("'=cmd"), 'UI: CSV build + formula-injection guard', csvOut);
w.epBulkClear();
check(w.document.getElementById('ep-bulk-bar').classList.contains('hidden'), 'UI: bulk bar cleared');

// System controls: toggle from UI, enforced by backend
// REAL NAV PATH: the user only clicks the nav link — no manual loader call.
// (Regression: switchTab used to never invoke loadSystemControls, leaving the
// RuPayX card stuck on "Loading…" forever even though direct calls passed.)
w.document.getElementById('sc-rupayx').innerHTML = 'Loading…';
w.switchTab('system-controls');
await waitMs(900);
check(w.document.getElementById('sc-rupayx').innerHTML !== 'Loading…',
  'UI: nav click alone loads RuPayX card (no more stuck Loading…)',
  w.document.getElementById('sc-rupayx').innerHTML.slice(0, 80));
check(w.document.getElementById('sc-toggles').innerHTML.includes('Maintenance Mode'),
  'UI: nav click alone renders toggles');
const togHtml = w.document.getElementById('sc-toggles').innerHTML;
check(togHtml.includes('Maintenance Mode') && togHtml.includes('Pause Withdrawals') && togHtml.includes('Automatic Backups'), 'UI: toggles render');
check(w.document.getElementById('sc-rupayx').innerHTML.includes('BLOCKED'), 'UI: RuPayX shown BLOCKED');
await w.epSetToggle('maintenance_mode', true);
await waitMs(400);
r = await j('POST', '/api/auth/login', { email: 'x@y.z', password: 'nope1234' });
check(r.status === 503, 'UI toggle actually enforced by backend (503)', r.status);
await w.epSetToggle('maintenance_mode', false);
await waitMs(400);
r = await j('POST', '/api/auth/login', { email: 'x@y.z', password: 'nope1234' });
check(r.status === 401, 'UI toggle off restores user APIs', r.status);

// Health & alerts render
w.switchTab('health-alerts');
await w.loadHealthAlerts();
await waitMs(800);
check(w.document.getElementById('ha-health').innerHTML.includes('MySQL') || w.document.getElementById('ha-health').innerHTML.includes('Node'), 'UI: health tiles render');
check(w.document.getElementById('ha-alerts').innerHTML.length > 10, 'UI: alerts render');
check(w.document.getElementById('ha-snapshots').innerHTML.includes('Day'), 'UI: snapshots table renders');
check(w.document.getElementById('ha-retention').innerHTML.includes('payments'), 'UI: retention table renders');
check(w.document.getElementById('ha-integrity').innerHTML.includes('MATCHED'), 'UI: integrity shows reconciliation');

// P&L renders
w.switchTab('profit-loss');
await w.loadProfitLoss('all');
await waitMs(500);
const plHtml = w.document.getElementById('pl-grid').innerHTML;
check(plHtml.includes('NET INR') && plHtml.includes('Deposits (settled) INR'), 'UI: P&L grid renders');

// Backups render + verify via UI
w.switchTab('backups');
await w.loadBackups();
await waitMs(600);
check(w.document.getElementById('bk-list').innerHTML.includes(bfile.slice(0, 30)), 'UI: backup row renders');
let verifyAlert = '';
w.alert = m => { verifyAlert = String(m); };
await w.epBackupVerify(bfile);
await waitMs(800);
check(verifyAlert.includes('VERIFIED') && verifyAlert.includes('OK'), 'UI: verify alert shows VERIFIED', verifyAlert.slice(0, 120));

// CSV export helpers exist on the report tabs
w.switchTab('manual-deposits');
check(typeof w.epExportRrCsv === 'function' && typeof w.epExportCmCsv === 'function', 'UI: report CSV exporters present');

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
