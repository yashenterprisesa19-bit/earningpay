// Temporary smoke: new admin extras endpoints (system health, alerts, P&L,
// retention, snapshots, backups, maintenance toggle, public options filter).
import { ensureServer } from './.e2e_env.mjs';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));
const j = async (m, u, b, t) => {
  const h = { 'Content-Type': 'application/json' };
  if (t) h.Authorization = 'Bearer ' + t;
  try {
    const r = await fetch(BASE + u, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) {
    console.log('FETCH FAIL at', m, u, '->', String((e.cause && e.cause.code) || e.message));
    return { status: 'FETCH_FAIL', d: {} };
  }
};

const al = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
console.log('panel-login:', al.status, al.d.error || 'ok');
const T = al.d.token;
let r = await j('GET', '/api/admin/system-health', null, T);
console.log('health:', r.status, r.d.error || (JSON.stringify(r.d.data && { db: r.d.data.database.version.slice(0, 8), lat: r.d.data.database.latencyMs, users: r.d.data.counts.users, recon: r.d.data.integrity.commissionLedgerMatched, deps: Object.keys(r.d.data.dependencies).length, backups: r.d.data.backups.count })));
r = await j('GET', '/api/admin/alerts', null, T);
console.log('alerts:', r.status, ((r.d.data && r.d.data.alerts) || []).length + ' alerts');
r = await j('GET', '/api/admin/profit-loss?range=all', null, T);
console.log('pnl:', r.status, JSON.stringify(r.d.data && { dep: r.d.data.deposits, com: r.d.data.commissionsPaid, net: r.d.data.netInr }));
r = await j('GET', '/api/admin/retention-report', null, T);
console.log('retention:', r.status, JSON.stringify(r.d.data && r.d.data.report.payments));
r = await j('GET', '/api/admin/report-snapshots', null, T);
console.log('snapshots:', r.status, 'rows:' + (((r.d.data && (r.d.data.data || r.d.data)) || []).length));
r = await j('POST', '/api/admin/backups/create', null, T);
console.log('backup create:', r.status, r.d.data && { tail: r.d.data.file.slice(-28), mb: (r.d.data.bytes / 1048576).toFixed(1) });
const bfile = r.d.data && r.d.data.file;
r = await j('POST', '/api/admin/backups/verify', { file: bfile }, T);
console.log('backup verify:', r.status, r.d.data && { checksum: r.d.data.checksumOk, import: r.d.data.importOk, users: r.d.data.counts.users, src: r.d.data.counts.source && r.d.data.counts.source.users });
r = await j('POST', '/api/admin/backups/restore', { file: bfile, confirm: 'RESTORE' }, T);
console.log('backup restore:', r.status, r.d.data && { into: r.d.data.restoredInto, tables: r.d.data.tables, users: r.d.data.counts.users });
r = await j('GET', '/api/admin/backups/download?file=../sarver.js', null, T);
console.log('traversal blocked (want 400):', r.status);
r = await j('POST', '/api/admin/payment-options/update', { method: 'maintenance_mode', enabled: true }, T);
console.log('maintenance ON:', r.status);
r = await j('POST', '/api/auth/login', { email: 'x@y.z', password: 'nope123' });
console.log('user login during maintenance (want 503):', r.status, r.d.error && r.d.error.slice(0, 30));
r = await j('POST', '/api/admin/panel-login', { userId: creds.email, password: creds.password });
console.log('admin panel login during maintenance (want 200):', r.status);
r = await j('POST', '/api/admin/payment-options/update', { method: 'maintenance_mode', enabled: false }, T);
console.log('maintenance OFF:', r.status);
r = await j('POST', '/api/auth/login', { email: 'x@y.z', password: 'nope123' });
console.log('user login after off (want 401):', r.status, r.d.error && r.d.error.slice(0, 24));
r = await j('GET', '/api/payment-options');
console.log('public options methods:', r.d.data && r.d.data.map(x => x.method).join(','));
process.exit(0);
