import { ensureServer } from './.e2e_env.mjs';
const BASE = await ensureServer();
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
const res2 = await fetch(BASE + '/api/local/node?path=' + encodeURIComponent('users/' + reg.uid), {
  method: 'PATCH', headers: H, body: JSON.stringify({ value: { upi_id: 'x@y' } })
});
console.log('control status', res2.status, 'body', JSON.stringify(await res2.json()));
process.exit(0);
