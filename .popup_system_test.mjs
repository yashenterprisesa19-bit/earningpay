// ---------------------------------------------------------------------------
// POPUP SYSTEM REGRESSION — themed alerts/confirms/prompts, single top layer,
// queue/dedupe, status-dialog delegation, and the zero-raw-dialog guarantee
// across all six pages (5 website pages + Admin Panel).
//
// The jsdom harness inlines ep-popup.js at its <script src> tag position —
// the same execution order a real browser gets — with autoAnswer disabled so
// THIS suite drives every dialog itself. Existing suites keep the harness
// auto-answer, which mirrors their historical confirm->true / prompt->null /
// alert-captured stubs.
// Isolated DB: earningpay_test @3999 (NEVER live). No real money.
// ---------------------------------------------------------------------------
import { ensureServer, dbConfig } from './.e2e_env.mjs';
import { loadPage } from './.e2e_browser.mjs';
import mysql from 'mysql2/promise';
import fs from 'fs';

const BASE = process.env.BASE || await ensureServer();
const DIR = process.cwd() + '/EarningPay_6Files local host';
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

const PAGES = [
  ['index.html', DIR + '/index.html'],
  ['Home.html', DIR + '/Home.html'],
  ['Profile.html', DIR + '/Profile.html'],
  ['Product.html', DIR + '/Product.html'],
  ['Team.html', DIR + '/Team.html'],
  ['admin_2.html', process.cwd() + '/admin_2.html']
];

// A raw confirm()/prompt() call anywhere breaks with async dialogs — the
// conversion to await epConfirm/epPrompt must be complete.
function rawDialogLines(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/(^|[^.\w])confirm\s*\(/.test(l) && !/messages are translated/.test(l)) out.push('confirm:' + (i + 1) + ': ' + l.trim().slice(0, 120));
    if (/(^|[^.\w])prompt\s*\(/.test(l)) out.push('prompt:' + (i + 1) + ': ' + l.trim().slice(0, 120));
  }
  return out;
}

try {
  // ===================== source-level guarantees =====================
  const pop = fs.readFileSync(DIR + '/ep-popup.js', 'utf8');
  check(/2147483000/.test(pop), 'S1 shared system owns the documented top layer z-index 2147483000');
  check(/window\.alert = function/.test(pop), 'S2 window.alert overridden (every alert site themed, text preserved)');
  check(!/window\.confirm\s*=/.test(pop) && !/window\.prompt\s*=/.test(pop),
    'S3 window.confirm/prompt NOT overridden (raw future sites stay natively correct; conversion is suite-proven)');
  check(/max-width:400px|min\(360px,100%\)/.test(pop), 'S4 responsive card sizing for mobile + desktop');
  check(/prefers-reduced-motion/.test(pop), 'S5 reduced-motion aware (registration popup rule)');
  check(/__epAutoAnswer|MutationObserver|queue/.test(pop) && /enqueue/.test(pop), 'S6 single-dialog FIFO queue + duplicate drop present');

  for (const [name, path] of PAGES) {
    const text = fs.readFileSync(path, 'utf8');
    check(/<script src="ep-popup\.js"><\/script>/.test(text), `S7 ${name} includes the shared popup script`);
    const raw = rawDialogLines(text);
    check(raw.length === 0, `S8 ${name} has ZERO raw confirm()/prompt() call sites`, raw.slice(0, 4));
  }

  // No alert() immediately followed by navigation (would drop the message):
  for (const [name, path] of PAGES) {
    const lines = fs.readFileSync(path, 'utf8').split('\n');
    const bad = [];
    for (let i = 0; i < lines.length; i++) {
      if (/(^|[^.\w])alert\s*\(/.test(lines[i]) && !/await epAlert\(/.test(lines[i])) {
        const next = lines.slice(i + 1, i + 3).join(' ');
        if (/location\.(href|assign)\s*=|location\s*=/.test(next)) bad.push(i + 1);
      }
    }
    check(bad.length === 0, `S9 ${name} has no alert()→navigation race (all await epAlert)`, bad);
  }

  // Registration success popup (the visual reference) stays intact.
  const idx = fs.readFileSync(DIR + '/index.html', 'utf8');
  check(/epShowRegistrationSuccess/.test(idx) && /Registration Successful!/.test(idx),
    'S10 registration success reference popup intact (exact copy preserved)');

  // Admin i18n keeps translating the themed confirm/prompt texts.
  const admin = fs.readFileSync(process.cwd() + '/admin_2.html', 'utf8');
  check(/window\.epPopup\.confirm = window\.epConfirm/.test(admin),
    'S11 admin i18n chains translation into the themed confirm/prompt');

  // The script must be served by the real backend (real browsers fetch it).
  const served = await fetch(BASE + '/ep-popup.js');
  const servedText = await served.text();
  check(served.status === 200 && /window\.epPopup/.test(servedText),
    'S12 /ep-popup.js serves from the backend (200 + system source)', served.status);

  // ===================== runtime: Home.html =====================
  const db = await mysql.createConnection(dbConfig());
  const ts = String(Date.now()).slice(-9);
  const [regRows] = await db.query('SELECT 1');
  await db.end();
  const r1 = await j('POST', '/api/auth/register',
    { email: `pop${ts}@test.local`, password: 'pass1234', name: 'Popup Tester', phone: '95' + ts });
  check(r1.status === 200, 'setup: test user registered for the Home page session', r1.status);

  const hp = await loadPage('Home.html', {
    token: r1.d.token,
    user: { uid: r1.d.uid, email: `pop${ts}@test.local`, name: 'Popup Tester' },
    waitMs: 5500,
    autoAnswerPopups: false
  });
  check((hp.pageErrors || []).length === 0, 'R1 Home.html executes with no page errors', (hp.pageErrors || []).slice(0, 2));
  check(typeof hp.window.epAlert === 'function' && typeof hp.window.epConfirm === 'function' && typeof hp.window.epPrompt === 'function',
    'R2 shared popup API present on Home (epAlert/epConfirm/epPrompt)');

  // Themed alert renders on the top layer with the exact text.
  hp.window.alert('Balance updated successfully');
  await sleep(250);
  let layer = hp.window.document.getElementById('ep-popup-layer');
  check(!!layer, 'R3 themed alert() opens the shared layer (override active)', layer ? 'open' : 'missing');
  if (layer) {
    const z = Number(String(hp.window.getComputedStyle(layer).zIndex));
    check(z === 2147483000, 'R4 layer sits at z-index 2147483000', z);
    check(String((layer.querySelector('.ep-m') || {}).textContent || '') === 'Balance updated successfully',
      'R5 alert text preserved exactly', (layer.querySelector('.ep-m') || {}).textContent);
    // Foreground proof: the layer outranks EVERY z-index the page declares —
    // stylesheet rules (nav 10, page modals 100, support-chooser/panels 99999)
    // AND inline styles (spin overlay 20000). Collected from the style sheets
    // once (a full per-element computed-style sweep is needlessly slow).
    let maxZ = 0, maxSrc = '';
    const scanRules = (rules) => {
      for (const r of rules) {
        try {
          if (r.cssRules && r.cssRules.length) { scanRules(r.cssRules); continue; }
          // The popup's own layer rule is the measured subject, not a rival
          // overlay — exclude it so the comparison is against PAGE layers.
          if (r.selectorText && /ep-popup-layer/.test(String(r.selectorText))) continue;
          if (r.style && r.style.zIndex) {
            const zi = Number(r.style.zIndex);
            if (Number.isFinite(zi) && zi > maxZ) { maxZ = zi; maxSrc = r.selectorText || ''; }
          }
        } catch (e) {}
      }
    };
    for (const sh of hp.window.document.styleSheets) { try { scanRules(sh.cssRules || []); } catch (e) {} }
    for (const el of hp.window.document.querySelectorAll('[style]')) {
      const m = /z-index:\s*(\d+)/i.exec(el.getAttribute('style') || '');
      if (m && Number(m[1]) > maxZ) { maxZ = Number(m[1]); maxSrc = 'inline:' + (el.id || el.tagName); }
    }
    check(z > maxZ, 'R6 popup is ABOVE every declared page z-index (no stacking-context trap)', { popupZ: z, maxZ, maxSrc: String(maxSrc).slice(0, 60) });
    // Close via OK button.
    (layer.querySelector('.ep-ok') || {}).click && layer.querySelector('.ep-ok').click();
    await sleep(450);
    check(!hp.window.document.getElementById('ep-popup-layer'), 'R7 OK closes and removes the overlay');
  }

  // Status-dialog delegation (withdrawal/commission messages): same texts,
  // now on the shared top layer.
  hp.window.openTaskStatusModal('WITHDRAWAL SUBMITTED',
    'Your withdrawal request has been successfully submitted.\n24 hour pending withdrawal', true);
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  check(!!layer, 'R8 openTaskStatusModal delegates to the shared layer');
  if (layer) {
    check(String((layer.querySelector('.ep-t') || {}).textContent || '') === 'WITHDRAWAL SUBMITTED',
      'R9 status title exact: WITHDRAWAL SUBMITTED', (layer.querySelector('.ep-t') || {}).textContent);
    const msg = String((layer.querySelector('.ep-m') || {}).textContent || '');
    check(/Your withdrawal request has been successfully submitted/.test(msg) && /24 hour pending withdrawal/.test(msg),
      'R10 status message wording preserved exactly', msg);
    layer.querySelector('.ep-ok').click();
    await sleep(450);
  }
  const lastPop = hp.window.__EP_LAST_POPUP__ || {};
  check(lastPop.title === 'WITHDRAWAL SUBMITTED', 'R11 post-dismiss record retains the exact title', lastPop);

  // FIFO queue: one dialog at a time, second waits its turn.
  const q1 = hp.window.epAlert('Queue one');
  const q2 = hp.window.epAlert('Queue two');
  await sleep(250);
  let layers = hp.window.document.querySelectorAll('#ep-popup-layer');
  check(layers.length === 1 && String((layers[0].querySelector('.ep-m') || {}).textContent || '') === 'Queue one',
    'R12 queue shows ONE dialog at a time (no overlap)', { n: layers.length });
  (layers[0].querySelector('.ep-ok') || {}).click && layers[0].querySelector('.ep-ok').click();
  await sleep(500);
  layer = hp.window.document.getElementById('ep-popup-layer');
  check(!!layer && String((layer.querySelector('.ep-m') || {}).textContent || '') === 'Queue two',
    'R13 next queued dialog appears after the first closes', layer ? (layer.querySelector('.ep-m') || {}).textContent : null);
  if (layer) { layer.querySelector('.ep-ok').click(); await sleep(450); }
  await Promise.all([q1, q2]);

  // Duplicate suppression: identical requests (arriving while the first is
  // rendering OR waiting) collapse into ONE dialog; both callers still resolve
  // with that single result — no hang, no double notification.
  const d1 = hp.window.epAlert('Same exact message');
  const d2 = hp.window.epAlert('Same exact message');
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  check(!!layer, 'R14 duplicate alert opens its dialog');
  if (layer) { layer.querySelector('.ep-ok').click(); await sleep(550); }
  check(!hp.window.document.getElementById('ep-popup-layer'),
    'R15 duplicate request merged (single notification, no second dialog)');
  const dBoth = await Promise.all([d1, d2]);
  check(dBoth.length === 2 && dBoth.every(v => v === undefined),
    'R15b both duplicate callers resolve with the single dismissal', dBoth);

  // epConfirm semantics: Cancel -> false, Confirm -> true.
  let got;
  hp.window.epConfirm('Delete offer #7? This cannot be undone.').then(v => { got = v; });
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  check(!!layer && !!layer.querySelector('.ep-cancel') && !!layer.querySelector('.ep-ok'),
    'R16 confirm dialog offers Cancel + Confirm buttons');
  if (layer) layer.querySelector('.ep-cancel').click();
  await sleep(450);
  check(got === false, 'R17 Cancel resolves false (native confirm parity)', got);

  hp.window.epConfirm('Proceed with the action?').then(v => { got = v; });
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  if (layer) layer.querySelector('.ep-ok').click();
  await sleep(450);
  check(got === true, 'R18 Confirm resolves true (native confirm parity)', got);

  // epPrompt semantics: default value prefilled, typed value returns,
  // Escape resolves null (native prompt parity).
  let pr;
  hp.window.epPrompt('Notification title:', 'EarningPay Update').then(v => { pr = v; });
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  const input = layer && layer.querySelector('.ep-in');
  check(!!input && String(input.value) === 'EarningPay Update', 'R19 prompt prefills the default value', input && input.value);
  if (input) input.value = 'Custom Title';
  if (layer) layer.querySelector('.ep-ok').click();
  await sleep(450);
  check(pr === 'Custom Title', 'R20 prompt resolves the typed value', pr);

  hp.window.epPrompt('Type RESTORE to continue:').then(v => { pr = v; });
  await sleep(250);
  hp.window.document.dispatchEvent(new hp.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(450);
  check(pr === null, 'R21 Escape resolves prompt as null (native parity)', pr);

  // Escape also dismisses plain alerts.
  hp.window.epAlert('Dismiss me with Escape');
  await sleep(250);
  hp.window.document.dispatchEvent(new hp.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(450);
  check(!hp.window.document.getElementById('ep-popup-layer'), 'R22 Escape closes an alert');

  // Notifications carry typed styling (success vs error icons).
  hp.window.epNotify({ type: 'error', title: 'Payment Failed', message: 'Gateway rejected the order.' });
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  if (layer) {
    check(String((layer.querySelector('.ep-t') || {}).textContent || '') === 'Payment Failed'
      && String((layer.querySelector('.ep-m') || {}).textContent || '') === 'Gateway rejected the order.',
      'R23 error notification keeps exact backend wording');
    const eic = layer.querySelector('.ep-ic');
    check(!!eic && /ep-ic-err/.test(eic.className) && String(eic.textContent) === '\u2715',
      'R23e failed state renders the red cross badge (visually distinct from success/info)',
      eic ? { glyph: String(eic.textContent), cls: eic.className } : null);
    layer.querySelector('.ep-ok').click();
    await sleep(450);
  } else check(false, 'R23 error notification keeps exact backend wording', 'no layer');

  // epSuccess (server-confirmed payments, F-contract): green checkmark badge,
  // NO gold information icon, single OK button, resolvable promise.
  hp.window.epSuccess('Payment Successful');
  await sleep(250);
  layer = hp.window.document.getElementById('ep-popup-layer');
  if (layer) {
    const sic = layer.querySelector('.ep-ic');
    check(String(sic.textContent) === '\u2713' && /ep-ic-ok/.test(sic.className),
      'R23b epSuccess renders the green checkmark badge (not the gold info icon)',
      { glyph: String(sic.textContent), cls: sic.className });
    check(!layer.querySelector('.ep-cancel') && !!layer.querySelector('.ep-ok'),
      'R23c epSuccess offers a single OK button (nothing to cancel)');
    layer.querySelector('.ep-ok').click();
    await sleep(400);
  } else {
    check(false, 'R23b epSuccess renders the green checkmark badge (not the gold info icon)', 'no layer');
    check(false, 'R23c epSuccess offers a single OK button (nothing to cancel)', 'no layer');
  }
  let successResolved = false;
  hp.window.epSuccess('Payment Successful').then(() => { successResolved = true; });
  await sleep(250);
  const slayer = hp.window.document.getElementById('ep-popup-layer');
  if (slayer) slayer.querySelector('.ep-ok').click();
  await sleep(500);
  check(successResolved === true, 'R23d epSuccess promise resolves when acknowledged', successResolved);
  hp.window.dom ? hp.window.dom.close() : hp.dom.window.close();

  // ===================== runtime: admin_2.html =====================
  const ap = await loadPage('admin_2.html', { waitMs: 5000, autoAnswerPopups: false });
  check(typeof ap.window.epAlert === 'function' && typeof ap.window.epConfirm === 'function',
    'R24 shared popup API present on the Admin Panel');
  check((ap.window.__MODULE_ERRORS__ || []).length === 0, 'R25 admin panel module block clean', (ap.window.__MODULE_ERRORS__ || []).slice(0, 1));
  ap.window.alert('Agent approved successfully');
  await sleep(300);
  layer = ap.window.document.getElementById('ep-popup-layer');
  check(!!layer && String((layer.querySelector('.ep-m') || {}).textContent || '') === 'Agent approved successfully',
    'R26 admin alert themed on the shared layer with exact text', layer ? (layer.querySelector('.ep-m') || {}).textContent : null);
  if (layer) { layer.querySelector('.ep-ok').click(); await sleep(450); }
  let agot;
  ap.window.epConfirm('Delete this founder from the list?').then(v => { agot = v; });
  await sleep(300);
  layer = ap.window.document.getElementById('ep-popup-layer');
  check(!!layer, 'R27 admin themed confirm opens');
  if (layer) layer.querySelector('.ep-ok').click();
  await sleep(450);
  check(agot === true, 'R28 admin confirm resolves true', agot);
  ap.dom.window.close();

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.error('FATAL', e && e.stack || e);
  console.log(`\nRESULT: ${pass} passed, ${fail} failed (aborted)`);
  process.exit(1);
}
