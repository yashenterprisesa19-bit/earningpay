// ---------------------------------------------------------------------------
// SOCIAL CONTACT LINKS (Instagram / Facebook / YouTube Channel) — regression
// suite for the Support & Contact feature, against the isolated test DB
// (earningpay_test @3999 — NEVER live). Covers:
//   1. Server-side authorization: non-admin cannot read/write the admin API.
//   2. URL/platform validation: https-only, per-platform host allowlist,
//      no embedded credentials, unknown platform, max-12 cap -> 400 each.
//   3. Add / edit / disable / delete round-trips persist in the DB row.
//   4. ALL FOUR pages (Home, Product, Profile, Team) render the SAME saved
//      state: real platform icons, target/rel hardening, disabled + deleted
//      entries vanish, stale URLs do not reappear, empty state is clean, and
//      the existing WhatsApp link/functionality stays intact.
//   5. Admin Panel wiring: platform picker, add/edit/toggle/delete-with-
//      confirm controls, and page-side icon maps exist in the real sources.
//   6. Original settings restored at the end (DB left as found).
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const ADMIN_CREDS = JSON.parse(fs.readFileSync(new URL('./.e2e_admin_creds.json', import.meta.url), 'utf8'));

let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  try {
    const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, d: { error: String((e && e.message) || e) } }; }
}

const PAGES = ['Home', 'Product', 'Profile', 'Team'];
const IG = 'https://www.instagram.com/earningpay';
const FB = 'https://www.facebook.com/earningpay';
const YT = 'https://www.youtube.com/@earningpay';
const IG2 = 'https://www.instagram.com/earningpay.official';

// ---- setup: admin session + regular user session -------------------------
const al = await j('POST', '/api/admin/panel-login', { userId: ADMIN_CREDS.email, password: ADMIN_CREDS.password });
check(al.status === 200 && !!al.d.token, 'admin panel login', al.status);
const ATOK = al.d.token;

const USER_EMAIL = `soc${Date.now()}@test.local`;
const ru = await j('POST', '/api/auth/register', { email: USER_EMAIL, password: 'pass1234', name: 'Soc User', phone: String(Date.now()).slice(-10) });
check(ru.status === 200 && !!ru.d.uid, 'regular user registered', ru.status);
const ult = await j('POST', '/api/auth/login', { email: USER_EMAIL, password: 'pass1234' });
const UTOK = ult.d.token;
check(!!UTOK, 'regular user can log in', ult.status);

async function adminGet() { const r = await j('GET', '/api/admin/support-settings', null, ATOK); return r.d.data || {}; }
async function pubGet() { const r = await j('GET', '/api/support-settings'); return r.d.data || {}; }

const orig = await adminGet();
const baseBody = () => ({
  whatsapp: orig.whatsapp || '819056050721',
  telegram: orig.telegramSupport || 'https://t.me/EarningPayService1',
  whatsappChannel: orig.whatsappChannel || 'https://whatsapp.com/channel/0029Vb83jtg42Dch8OMtEi2z',
  telegramChannel: orig.telegramChannel || 'https://t.me/EarningPay20'
});
const restore = async () => { await j('PUT', '/api/admin/support-settings', { ...baseBody(), social: Array.isArray(orig.social) ? orig.social : [] }, ATOK); };

try {
  // ---- 1. authorization --------------------------------------------------
  check((await j('GET', '/api/admin/support-settings', null, UTOK)).status === 403, 'non-admin GET admin support-settings -> 403');
  check((await j('PUT', '/api/admin/support-settings', { ...baseBody(), social: [] }, UTOK)).status === 403, 'non-admin PUT admin support-settings -> 403');

  // ---- 2. server-side validation ----------------------------------------
  const bad = [
    ['unknown platform rejected', [{ platform: 'tiktok', url: 'https://www.tiktok.com/@ep' }]],
    ['javascript: URL rejected', [{ platform: 'instagram', url: 'javascript:alert(1)' }]],
    ['non-https URL rejected', [{ platform: 'instagram', url: 'http://www.instagram.com/x' }]],
    ['cross-host URL rejected (instagram -> facebook.com)', [{ platform: 'instagram', url: 'https://www.facebook.com/x' }]],
    ['embedded credentials rejected', [{ platform: 'youtube', url: 'https://user:pass@www.youtube.com/@ep' }]],
    ['script-injection URL rejected', [{ platform: 'facebook', url: 'https://www.facebook.com/x?q=<script>alert(1)</script>' }]],
    ['more than 12 entries rejected', Array.from({ length: 13 }, (_, i) => ({ platform: 'instagram', url: 'https://www.instagram.com/p' + i }))]
  ];
  for (const [label, social] of bad) {
    const r = await j('PUT', '/api/admin/support-settings', { ...baseBody(), social }, ATOK);
    check(r.status === 400, 'validation: ' + label + ' -> 400', r.status && r.d && r.d.error);
  }
  // rejected writes must not have modified the stored list
  check(JSON.stringify((await pubGet()).social || []) === JSON.stringify(orig.social || []), 'failed validation did not corrupt stored social list', (await pubGet()).social);

  // ---- 3. add three platforms (admin UI "Add + Save" flow) ---------------
  let r = await j('PUT', '/api/admin/support-settings', { ...baseBody(), social: [
    { platform: 'instagram', url: IG },
    { platform: 'facebook', url: FB },
    { platform: 'youtube', url: YT }
  ] }, ATOK);
  check(r.status === 200 && r.d.success, 'admin saves 3 social links', r);

  let a = await adminGet();
  check(a.social.length === 3 && a.social.every(e => e.id && e.enabled === true), 'admin GET: 3 persisted entries with ids, enabled', a.social);
  check([IG, FB, YT].every(u => a.social.some(e => e.url.replace(/\/$/, '') === u)), 'admin GET: exact URLs persisted', a.social.map(e => e.url));
  let p = await pubGet();
  check(JSON.stringify(p.social.map(e => e.url).sort()) === JSON.stringify([IG, FB, YT].slice().sort()), 'public API serves the same 3 links', p.social);
  check(String(p.whatsappSupport) === String(a.whatsappSupport), 'WhatsApp setting untouched by social changes', { pub: p.whatsappSupport, adm: a.whatsappSupport });

  // ---- 4. all FOUR pages render the saved state ---------------------------
  const socialAnchors = doc => [...doc.querySelectorAll('[data-ep-social]')];
  const waIntact = doc => [...doc.querySelectorAll('a[href]')].some(el => /whatsapp|wa\.me/i.test(el.getAttribute('href') || '')) || doc.body.innerHTML.includes('fa-whatsapp');
  let envs = [];
  for (const page of PAGES) {
    const env = await loadPage(page + '.html', { token: ult.d.token, user: { uid: ru.d.uid }, waitMs: 4500 });
    envs.push([page, env]);
    check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), page + ': page parses (no script regression)', (env.pageErrors || []).slice(0, 1));
    const doc = env.window.document;
    const links = socialAnchors(doc);
    const igEl = links.find(el => (el.querySelector('i')?.className || '').includes('fab fa-instagram'));
    const fbEl = links.find(el => (el.querySelector('i')?.className || '').includes('fab fa-facebook-f'));
    const ytEl = links.find(el => (el.querySelector('i')?.className || '').includes('fa fa-youtube'));
    check(!!igEl && igEl.getAttribute('href').replace(/\/$/, '') === IG, page + ': Instagram entry rendered from API with its real logo', igEl && igEl.getAttribute('href'));
    check(!!igEl && igEl.getAttribute('target') === '_blank' && /noopener/.test(igEl.getAttribute('rel') || ''), page + ': social link opens safely (target=_blank + rel=noopener)', igEl && { t: igEl.getAttribute('target'), r: igEl.getAttribute('rel') });
    check(!!fbEl && (fbEl.querySelector('i')?.className || '').includes('fab fa-facebook-f'), page + ': Facebook entry with its real logo', fbEl && fbEl.getAttribute('href'));
    check(!!ytEl && (ytEl.querySelector('i')?.className || '').includes('fa fa-youtube'), page + ': YouTube entry with its real logo', ytEl && ytEl.getAttribute('href'));
    check(waIntact(doc), page + ': existing WhatsApp support link still present');
  }

  // ---- 5. edit + disable + delete round-trip -----------------------------
  const [igEntry, fbEntry, ytEntry] = a.social;
  r = await j('PUT', '/api/admin/support-settings', { ...baseBody(), social: [
    { id: igEntry.id, platform: 'instagram', url: IG2 },
    { id: fbEntry.id, platform: 'facebook', url: FB, enabled: false }
    // youtube entry omitted = deleted
  ] }, ATOK);
  check(r.status === 200 && r.d.success, 'admin saves edit + disable + delete in one round-trip', r);

  p = await pubGet();
  const igSaved = (p.social || []).find(e => e.platform === 'instagram');
  const fbSaved = (p.social || []).find(e => e.platform === 'facebook');
  check(!!igSaved && igSaved.url.replace(/\/$/, '') === IG2, 'edited Instagram URL persisted', igSaved);
  check(!!fbSaved && fbSaved.enabled === false, 'Facebook disabled (enabled:false) persisted', fbSaved);
  check(!(p.social || []).some(e => e.platform === 'youtube'), 'deleted YouTube entry is gone from the API', p.social);

  // fresh page loads must reflect the NEW state — no stale/hardcoded override
  let renewed = [];
  for (const page of PAGES) {
    const env = await loadPage(page + '.html', { token: ult.d.token, user: { uid: ru.d.uid }, waitMs: 4500 });
    renewed.push([page, env]);
    check(!(env.pageErrors || []).some(e => /SyntaxError/.test(e)), page + ': reloaded page still parses', (env.pageErrors || []).slice(0, 1));
    const doc = env.window.document;
    const links = socialAnchors(doc);
    const igLinks = links.filter(el => (el.querySelector('i')?.className || '').includes('fa-instagram'));
    check(igLinks.length >= 1 && igLinks.every(el => el.getAttribute('href').replace(/\/$/, '') === IG2), page + ': edited URL shown, stale URL not resurrected', links.map(el => el.getAttribute('href')));
    check(!links.some(el => (el.querySelector('i')?.className || '').includes('facebook')), page + ': disabled Facebook entry not rendered', links.map(el => el.getAttribute('href')));
    check(!links.some(el => (el.querySelector('i')?.className || '').includes('youtube')), page + ': deleted YouTube entry not rendered', links.map(el => el.getAttribute('href')));
    check(waIntact(doc), page + ': WhatsApp link intact after changes');
  }

  // ---- 6. empty state -----------------------------------------------------
  r = await j('PUT', '/api/admin/support-settings', { ...baseBody(), social: [] }, ATOK);
  check(r.status === 200 && r.d.success, 'admin clears all social links', r);
  check((await pubGet()).social.length === 0, 'public API reports empty social list');
  const envEmpty = await loadPage('Home.html', { token: ult.d.token, user: { uid: ru.d.uid }, waitMs: 4500 });
  check(socialAnchors(envEmpty.window.document).length === 0, 'Home renders ZERO social entries when none are configured', socialAnchors(envEmpty.window.document).length);
  check(!!envEmpty && waIntact(envEmpty.window.document), 'Home WhatsApp + defaults intact in empty state');
  check(!(envEmpty.pageErrors || []).some(e => /SyntaxError/.test(e)), 'empty-state Home parses', (envEmpty.pageErrors || []).slice(0, 1));

  // ---- 7. persistence across a server-side re-read (refresh simulation) ---
  const again = await pubGet();
  const againA = await adminGet();
  check(JSON.stringify(again.social) === JSON.stringify(againA.social), 'public + admin reads agree after refresh', { pub: again.social, adm: againA.social });

  // ---- 8. Admin Panel + page source wiring -------------------------------
  const panelSrc = fs.readFileSync(new URL('./admin_2.html', import.meta.url), 'utf8');
  for (const key of ['value="instagram"', 'value="facebook"', 'value="youtube"', 'epSocialAdd', 'epSocialEdit', 'epSocialToggle', 'epSocialDelete', 'ss-social-list', 'ss-social-empty']) {
    check(panelSrc.includes(key), 'Admin Panel contains ' + key);
  }
  // The delete action must still be gated by a confirmation — now the themed
  // `await epConfirm(...)` inside (possibly async) epSocialDelete.
  check(/epSocialDelete\s*=\s*(?:async\s+)?function[\s\S]{0,700}(?:epConfirm\(|[^.\w]confirm\()/.test(panelSrc), 'delete entry asks for confirmation before removing');
  for (const page of PAGES) {
    const src = fs.readFileSync(new URL(`./EarningPay_6Files local host/${page}.html`, import.meta.url), 'utf8');
    check(src.includes('fab fa-instagram') && src.includes('fab fa-facebook-f') && src.includes('fa fa-youtube'), page + ': real platform icon map embedded');
    check(src.includes('data-ep-social') && src.includes("/api/support-settings"), page + ': renders from the shared support-settings API');
    check(src.includes('fa-whatsapp'), page + ': original WhatsApp icon still present');
  }
} finally {
  // ---- 9. restore original settings (DB left as found) -------------------
  const rr = await restore();
  const back = await pubGet();
  check((await j('GET', '/api/admin/support-settings', null, ATOK)).status === 200 && JSON.stringify(back.social || []) === JSON.stringify(orig.social || []),
    'ORIGINAL support settings restored (DB left as found)', back.social);
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);