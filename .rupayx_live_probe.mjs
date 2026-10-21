// READ-ONLY live probes of documented RuPayX endpoints (no money moves):
//  1) documented GET /api/order-status with a nonexistent probe order_id
//  2) documented GET /api/order-status with a WRONG token (auth interpretation)
//  3) the previously-used (undocumented) /api/wallet-balance for comparison
// Prints HTTP status codes + truncated bodies only. Token never printed.
const TOKEN = process.env.RUPAYX_API_TOKEN || '';
const B = 'https://rupayex.net/api';
const probe = async (label, path, headers) => {
  const t0 = Date.now();
  try {
    const r = await fetch(B + path, { headers, signal: AbortSignal.timeout(15000) });
    const txt = (await r.text()).slice(0, 300);
    console.log(label + ' -> HTTP ' + r.status + ' (' + (Date.now() - t0) + 'ms)  body: ' + txt.replace(TOKEN, '<TOKEN>'));
  } catch (e) {
    console.log(label + ' -> ERROR ' + e.message);
  }
};
await probe('order-status probe (valid token, fake order)', '/order-status?user_token=' + encodeURIComponent(TOKEN) + '&order_id=RUPAYX_PROBE_' + Date.now(), { 'X-Api-Token': TOKEN });
await probe('order-status probe (WRONG token)', '/order-status?user_token=deadbeefdeadbeefdeadbeefdeadbeef&order_id=X', { 'X-Api-Token': 'deadbeefdeadbeefdeadbeefdeadbeef' });
await probe('wallet-balance (undocumented)', '/wallet-balance?user_token=' + encodeURIComponent(TOKEN), { 'X-Api-Token': TOKEN });
