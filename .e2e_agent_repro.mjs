// Quick reproduction for the reported bug: "Agent Applications section fails
// to display the data of users who have applied". Submits a real application
// through the real API on the ISOLATED test server, then inspects exactly what
// the Admin Panel receives from /api/admin/all-data.
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const creds = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

// 1. Register a fresh test user and submit an agent application.
const email = `repro${Date.now()}@test.local`;
const reg = await fetch(BASE + '/api/auth/register', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password: 'pass1234', name: 'Agent Repro', phone: '9876543210' })
}).then(r => r.json());
console.log('register:', reg.uid || reg);

const apply = await fetch(BASE + '/api/agent/apply', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + reg.token },
  body: JSON.stringify({ name: 'Agent Repro', phone: '9876543210' })
}).then(r => ({ status: r.status, data: r.json() }));
console.log('apply:', apply.status, JSON.stringify(await apply.data));

// 2. Verify the database row directly.
const db = await mysql.createConnection(dbConfig());
const [rows] = await db.query('SELECT uid,user_id,name,phone,email,status,agent_status,applied_at FROM agent_applications WHERE uid=?', [reg.uid]);
console.log('DB row:', JSON.stringify(rows));
await db.end();

// 3. Admin panel login + all-data, exactly what the panel fetches.
const login = await fetch(BASE + '/api/admin/panel-login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: 'UM0001', password: creds.password })
}).then(r => r.json());
if (!login.token) { console.log('ADMIN LOGIN FAILED', login); process.exit(1); }

const all = await fetch(BASE + '/api/admin/all-data', { headers: { Authorization: 'Bearer ' + login.token } }).then(r => r.json());
const d = all.data || {};
console.log('all-data agent_applications type:', Array.isArray(d.agent_applications) ? 'array' : typeof d.agent_applications,
  'len:', Array.isArray(d.agent_applications) ? d.agent_applications.length : '-');
const mine = (d.agent_applications || []).find(a => String(a.uid || a.user_id) === reg.uid);
console.log('application visible in all-data:', !!mine, mine ? JSON.stringify(mine).slice(0, 300) : '');
const userRow = (Array.isArray(d.users) ? d.users : Object.values(d.users || {})).find(u => String(u.uid || u.id) === reg.uid);
console.log('users row agent fields:', userRow ? JSON.stringify({ agent_status: userRow.agent_status, agentStatus: userRow.agentStatus }) : 'USER NOT IN all-data.users');
process.exit(0);
