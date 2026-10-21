// ---------------------------------------------------------------------------
// RuPayX gateway probe 2: replicate the APP's exact create-order body and
// bisect which field the gateway rejects (the adapter saw 2xx/4xx JSON with
// no payment_url/message/status — the shape of a Laravel-style validation
// error). Token never printed.
// ---------------------------------------------------------------------------
const mysql = (await import('mysql2/promise')).default;
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local' });
const [r] = await db.query('SELECT config_json FROM payment_options WHERE method=?', ['rupayx_inr']);
const cfg = JSON.parse(r[0].config_json);
await db.end();
const TOKEN = String(cfg.api_token || process.env.RUPAYX_API_TOKEN || '');
const BASE = 'https://rupayex.net/api';
const redact = s => String(s).split(TOKEN).join('<TOKEN>').split(encodeURIComponent(TOKEN)).join('<TOKEN>');

const call = async (label, body) => {
  const res = await fetch(BASE + '/create-order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Token': TOKEN },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const text = await res.text();
  console.log('--- ' + label);
  console.log('    HTTP ' + res.status + ' ' + redact(text).slice(0, 400));
};

const n = Date.now();
const REDIR_HTTP_LOCAL = 'http://127.0.0.1:3000/Product.html';
const REDIR_HTTPS_PREVIEW = 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app/Product.html';

// A. exact shape the APP sends (http localhost redirect + 11-digit mobile)
await call('A app-exact: http-local redirect + 11-digit customer_mobile',
  { user_token: TOKEN, amount: 100, order_id: 'RUPAYX_APP_' + n + 'a', redirect_url: REDIR_HTTP_LOCAL, remark1: 'Starter Pack', customer_mobile: '95123456789' });
// B. http-local redirect only (no mobile)
await call('B http-local redirect only',
  { user_token: TOKEN, amount: 100, order_id: 'RUPAYX_APP_' + n + 'b', redirect_url: REDIR_HTTP_LOCAL, remark1: 'Starter Pack' });
// C. https redirect + 11-digit mobile
await call('C https redirect + 11-digit mobile',
  { user_token: TOKEN, amount: 100, order_id: 'RUPAYX_APP_' + n + 'c', redirect_url: REDIR_HTTPS_PREVIEW, remark1: 'Starter Pack', customer_mobile: '95123456789' });
// D. https redirect + 10-digit mobile
await call('D https redirect + 10-digit mobile',
  { user_token: TOKEN, amount: 100, order_id: 'RUPAYX_APP_' + n + 'd', redirect_url: REDIR_HTTPS_PREVIEW, remark1: 'Starter Pack', customer_mobile: '9812345678' });
// E. https redirect only (no mobile) — the known-good baseline
await call('E https redirect only (baseline)',
  { user_token: TOKEN, amount: 100, order_id: 'RUPAYX_APP_' + n + 'e', redirect_url: REDIR_HTTPS_PREVIEW, remark1: 'Starter Pack' });
