// Smoke test: does Product.html parse and expose buyPackage in jsdom?
import { ensureServer } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
const BASE = process.env.BASE || await ensureServer();
const p = await loadPage('Product.html', { waitMs: 3500, onWindow: w => { w.EP_API_BASE = BASE; } });
console.log('buyPackage type:', typeof p.window.buyPackage);
console.log('pageErrors:', JSON.stringify((p.pageErrors || []).slice(0, 3)));
process.exit(0);
