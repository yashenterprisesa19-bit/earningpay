// Full-pages browser regression: loads every served page in jsdom against the
// live preview and asserts it boots clean (no module/page errors), renders a
// real body, and exposes its key marker element. Public pages load without a
// session; app pages load with a fresh registered user's token.
import { loadPage, textOf } from './.e2e_browser.mjs';

import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
const ts = Date.now();
let pass = 0, fail = 0;
const check = (c, l, x) => { c ? (pass++, console.log('PASS  ' + l)) : (fail++, console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : ''))); };
const waitMs = ms => new Promise(r => setTimeout(r, ms));

async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// Fresh user for the authed pages
const email = `pages${ts}@test.local`;
const reg = await j('POST', '/api/auth/register', { email, password: 'pass1234', name: 'Pages User', phone: '9876500099' });
check(reg.status === 200 && !!reg.d.token, 'register for pages regression', reg.status);
const token = reg.d.token;
const user = { uid: reg.d.uid, authUid: reg.d.authUid, email };

const PUBLIC = [
  ['index.html', '#emailInput', 4000],
  ['Login.html', '#login-form', 4000],
  ['admin_2.html', '#login-modal', 4000]
];
const AUTHED = [
  ['Home.html', '#platform-active-users', 5000],
  ['Product.html', '#withdrawalList', 6000],
  ['Profile.html', '#agentApplyBtn', 8000],
  ['Team.html', '#directRef', 8000]
];

async function runPage(page, marker, wait, withSession) {
  // stripImports: the pages import libphonenumber from a CDN ESM URL; jsdom
  // cannot execute ESM, so the harness strips import lines and stubs them
  // (same treatment the other suites use for index.html).
  const p = await loadPage(page, withSession
    ? { token, user, waitMs: wait, stripImports: true }
    : { waitMs: wait, stripImports: true });
  const w = p.window;
  const mods = w.__MODULE_ERRORS__ || [];
  const body = (w.document.body && w.document.body.textContent) || '';
  check(mods.length === 0, `${page}: no module errors`, mods.slice(0, 2));
  check(p.pageErrors.length === 0, `${page}: no page errors`, p.pageErrors.slice(0, 2));
  check(body.trim().length > 500, `${page}: body rendered`, body.length);
  const el = w.document.querySelector(marker);
  check(!!el, `${page}: marker ${marker} present`);
  p.dom.window.close();
  return p;
}

for (const [page, marker, wait] of PUBLIC) await runPage(page, marker, wait, false);
for (const [page, marker, wait] of AUTHED) await runPage(page, marker, wait, true);

// Password visibility toggles on the login and registration pages:
// every password field must start hidden and flip show/hide on eye click.
for (const [page, inputId, eyeId] of [
  ['index.html', 'password', 'eye-create'],
  ['index.html', 'confirmPassword', 'eye-confirm'],
  ['Login.html', 'password', 'login-pass-eye']
]) {
  const p = await loadPage(page, { waitMs: 2500, stripImports: true });
  const w = p.window;
  const input = w.document.getElementById(inputId);
  const eye = w.document.getElementById(eyeId);
  check(!!input && !!eye, `${page}: #${inputId} has an eye toggle (#${eyeId})`, null);
  if (input && eye) {
    check(input.type === 'password', `${page}: #${inputId} starts hidden`, input.type);
    eye.click();
    check(input.type === 'text', `${page}: #${inputId} reveals after eye click`, input.type);
    eye.click();
    check(input.type === 'password', `${page}: #${inputId} hides after second eye click`, input.type);
  }
  p.dom.window.close();
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
