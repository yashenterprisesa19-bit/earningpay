// ---------------------------------------------------------------------------
// RuPayX gateway DIAGNOSTIC probe (read-only diagnostics, no settlement):
// calls the real gateway with the saved merchant token (never printed) across
// candidate endpoint paths and prints HTTP status + response body so the
// adapter can be aligned with the gateway's ACTUAL contract.
// ---------------------------------------------------------------------------
const mysql = (await import('mysql2/promise')).default;
const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', database: 'earningpay_local' });
const [r] = await db.query('SELECT config_json FROM payment_options WHERE method=?', ['rupayx_inr']);
const cfg = JSON.parse(r[0].config_json);
await db.end();
const dbToken = String(cfg.api_token || '');
const envToken = String(process.env.RUPAYX_API_TOKEN || '');
console.log('token sources: db_len=' + dbToken.length + ' env_len=' + envToken.length + ' identical=' + (dbToken === envToken));
const TOKEN = dbToken || envToken;
const BASE = String(cfg.base_url || 'https://rupayex.net/api').replace(/\/+$/, '');

const redact = s => String(s).split(TOKEN).join('<TOKEN>').split(encodeURIComponent(TOKEN)).join('<TOKEN>');
const probe = async (label, method, url, body) => {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Api-Token': TOKEN },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000)
    });
    const text = await res.text();
    console.log('--- ' + label);
    console.log('    HTTP ' + res.status + ' ' + redact(text).slice(0, 500));
  } catch (e) {
    console.log('--- ' + label);
    console.log('    ERROR ' + (e && e.message ? e.message : e));
  }
};

const oid = 'RUPAYX_PROBE_' + Date.now();
const orderBody = { user_token: TOKEN, amount: 100, order_id: oid, redirect_url: 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app/Product.html', remark1: 'probe' };

// What the current adapter calls (base https://rupayex.net/api + /create-order)
await probe('POST ' + BASE + '/create-order  (current adapter path)', 'POST', BASE + '/create-order', orderBody);
// Documented variants worth testing
await probe('POST https://rupayex.net/api/create-order', 'POST', 'https://rupayex.net/api/create-order', orderBody);
await probe('POST https://rupayex.net/create-order', 'POST', 'https://rupayex.net/create-order', orderBody);
// Status endpoint shapes
await probe('GET  ' + BASE + '/order-status?user_token&order_id (current adapter path)', 'GET', BASE + '/order-status?user_token=' + encodeURIComponent(TOKEN) + '&order_id=' + oid);
await probe('GET  https://rupayex.net/api/order-status?user_token&order_id', 'GET', 'https://rupayex.net/api/order-status?user_token=' + encodeURIComponent(TOKEN) + '&order_id=' + oid);
// Auth header vs body token only
await probe('POST ' + BASE + '/create-order with api_token field instead', 'POST', BASE + '/create-order', { api_token: TOKEN, amount: 100, order_id: oid + '_b', redirect_url: 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app/Product.html', remark1: 'probe' });
