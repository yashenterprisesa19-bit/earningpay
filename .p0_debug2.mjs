// Reproduce the filtered-write 500 and capture the server's stack trace.
import { spawn } from 'child_process';
import mysql from 'mysql2/promise';

const TEST_DB = process.env.EP_TEST_DB || 'earningpay_test';
const PORT = 4999;
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const boot = await mysql.createConnection({ host: '127.0.0.1', user: 'root' });
await boot.query(`CREATE DATABASE IF NOT EXISTS \`${TEST_DB}\` CHARACTER SET utf8mb4`);
await boot.end();

const srv = spawn(process.execPath, ['sarver.js'], {
  env: Object.assign({}, process.env, { DB_NAME: TEST_DB, PORT: String(PORT), FRONTEND_URL: BASE }),
  stdio: ['ignore', 'pipe', 'pipe']
});
let errLog = '';
srv.stdout.on('data', d => { errLog += String(d); });
srv.stderr.on('data', d => { errLog += String(d); });

for (let i = 0; i < 60; i++) {
  try { const r = await fetch(BASE + '/api/packages'); if (r.ok) break; } catch {}
  await sleep(300);
}

const J = { 'Content-Type': 'application/json' };
const reg = await fetch(BASE + '/api/auth/register', {
  method: 'POST', headers: J,
  body: JSON.stringify({ email: `dbg${Date.now()}@test.local`, password: 'pass1234', name: 'Dbg', phone: '9876543210' })
}).then(r => r.json());
const H = { Authorization: 'Bearer ' + reg.token, 'Content-Type': 'application/json' };
const res = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users/' + reg.uid), {
  method: 'PATCH', headers: H, body: JSON.stringify({ value: { balance: 99999 } })
});
console.log('status', res.status, 'body', JSON.stringify(await res.json()));
await sleep(500);
const lines = errLog.split('\n').filter(l => /node WRITE|r is not defined/.test(l));
console.log('--- server error ---');
console.log(errLog.split('\n').slice(-40).join('\n'));
srv.kill();
process.exit(0);
