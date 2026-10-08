// Country-specific phone validation tests (Section 1).
// Verifies that registration phone rules come from REAL libphonenumber
// numbering metadata per country:
//   - mobile number-type lengths (IN 10, BT 8, NP 10, AE 9, MY 9-10, TH 9, DE 10-11)
//   - official example fallback (FR/US) and getExampleNumber fallback (JP)
//   - placeholder/min/max/title update immediately on country change
//   - submit length gate accepts every real length of variable-length plans
//   - switching back to India restores +91 and the 10-digit rule
import { loadPage } from './.e2e_browser.mjs';

let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (d !== undefined ? '  -> ' + JSON.stringify(d) : '')); } };

// Real-shaped mobile metadata entries: [cc, idd, general, planLengths, formats, nppfx, 0,0,0,0,0, types]
// types = [0, [pattern, possibleLengths]] with types[1] = MOBILE type (libphonenumber v4 layout).
const fix = (cc, lens) => {
  const e = [cc, '00', '.', lens.slice(), [], '0', 0, 0, 0, 0, 0, [0, ['.', lens.slice()]]];
  return e;
};

function pickCountry(w, doc, query, match) {
  const dd = doc.getElementById('dropdownSelected');
  const list = doc.getElementById('dropdownListContainer');
  if (!list.classList.contains('active')) dd.click();
  const search = doc.getElementById('dropdownSearchInput');
  search.value = query;
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  const divs = Array.from(doc.getElementById('dropdownOptionsList').children);
  const d = divs.find(x => match.test(x.textContent));
  if (!d) throw new Error('country option not found for query: ' + query);
  d.click();
}

function submitPhone(page, doc, w, digits) {
  const phone = doc.getElementById('phoneNumberInput');
  phone.value = digits;
  phone.dispatchEvent(new w.Event('input', { bubbles: true }));
  const a0 = page.alerts.length;
  const form = doc.getElementById('registerForm');
  form.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  return { alerts: page.alerts.slice(a0), value: phone.value };
}

async function main() {
  const page = await loadPage('index.html', { stripImports: true, path: '/', waitMs: 3000 });
  const w = page.window;
  const doc = w.document;
  const phone = doc.getElementById('phoneNumberInput');
  const sel = doc.getElementById('countryCodeSelect');

  check((w.__MODULE_ERRORS__ || []).length === 0, 'index.html module block executed with no errors', w.__MODULE_ERRORS__);

  // Initial state: India default, 10-digit rule from the stub example.
  check(phone.maxLength === 10 && phone.minLength === 10, 'initial India minLength/maxLength = 10', { max: phone.maxLength, min: phone.minLength });
  check(phone.placeholder === 'Enter 10 digit mobile number', 'initial placeholder = Enter 10 digit mobile number', phone.placeholder);

  // Install REAL-shaped metadata fixtures for the six required countries (+ DE as
  // a second variable-length plan). Decoy example values prove the metadata path
  // is the one being used, not the example path.
  w.mobileMetadata = {
    version: 4,
    country_calling_codes: {},
    countries: {
      IN: fix('91', [10]),
      BT: fix('975', [8]),
      NP: fix('977', [10]),
      AE: fix('971', [9]),
      MY: fix('60', [9, 10]),
      TH: fix('66', [9]),
      DE: fix('49', [10, 11]),
    },
  };
  w.mobileExamples = { FR: '412345678', US: '2025551212' };
  w.getExampleNumber = () => ({ nationalNumber: '1234567' }); // 7-digit decoy

  const expectUI = (query, match, label, { ph, min, max, title }) => {
    pickCountry(w, doc, query, match);
    check(sel.value === title.dial, `${label}: dial code ${title.dial}`, sel.value);
    check(phone.placeholder === ph, `${label}: placeholder "${ph}"`, phone.placeholder);
    check(phone.minLength === min && phone.maxLength === max, `${label}: minLength/maxLength = ${min}/${max}`, { min: phone.minLength, max: phone.maxLength });
    check(new RegExp('\\(' + title.dial.replace('+', '\\+') + '\\)').test(phone.title || ''), `${label}: title carries ${title.dial}`, phone.title);
  };

  const setNames = (id, v) => { const el = doc.getElementById(id); if (el) el.value = v; };
  setNames('firstName', 'Test'); setNames('lastName', 'User');

  // ---- Metadata-driven exact-length countries ----
  expectUI('india', /\(India\)/, 'IN', { ph: 'Enter 10 digit mobile number', min: 10, max: 10, title: { dial: '+91' } });
  expectUI('bhutan', /\(Bhutan\)/, 'BT', { ph: 'Enter 8 digit mobile number', min: 8, max: 8, title: { dial: '+975' } });
  expectUI('nepal', /\(Nepal\)/, 'NP', { ph: 'Enter 10 digit mobile number', min: 10, max: 10, title: { dial: '+977' } });
  expectUI('united arab', /\(United Arab Emirates\)/, 'AE', { ph: 'Enter 9 digit mobile number', min: 9, max: 9, title: { dial: '+971' } });
  expectUI('thailand', /\(Thailand\)/, 'TH', { ph: 'Enter 9 digit mobile number', min: 9, max: 9, title: { dial: '+66' } });

  // ---- Variable-length plans keep BOTH real lengths (no forced single length) ----
  expectUI('malaysia', /\(Malaysia\)/, 'MY', { ph: 'Enter 9-10 digit mobile number', min: 9, max: 10, title: { dial: '+60' } });
  expectUI('germany', /\(Germany\)/, 'DE', { ph: 'Enter 10-11 digit mobile number', min: 10, max: 11, title: { dial: '+49' } });

  // ---- Example-number fallback for countries without per-type metadata ----
  expectUI('france', /\(France\)/, 'FR', { ph: 'Enter 9 digit mobile number', min: 9, max: 9, title: { dial: '+33' } });
  expectUI('united states', /\(United States\)/, 'US', { ph: 'Enter 10 digit mobile number', min: 10, max: 10, title: { dial: '+1' } });
  // ---- getExampleNumber fallback (no fixture metadata, no example entry) ----
  expectUI('japan', /\(Japan\)/, 'JP', { ph: 'Enter 7 digit mobile number', min: 7, max: 7, title: { dial: '+81' } });

  // ---- Submit gate: exact-length countries ----
  pickCountry(w, doc, 'india', /\(India\)/);
  let r = submitPhone(page, doc, w, '987654321'); // 9 digits
  check(r.alerts.some(a => /Please enter exactly 10 digits for the selected country\./.test(a)), 'IN: 9 digits rejected with exact-10 alert', r.alerts);
  r = submitPhone(page, doc, w, '9876543210'); // 10 digits
  check(!r.alerts.some(a => /exactly|digits for the selected/.test(a)) && r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'IN: 10 digits accepted (advances past phone)', r.alerts);

  pickCountry(w, doc, 'bhutan', /\(Bhutan\)/);
  r = submitPhone(page, doc, w, '1712345'); // 7 digits
  check(r.alerts.some(a => /Please enter exactly 8 digits for the selected country\./.test(a)), 'BT: 7 digits rejected with exact-8 alert', r.alerts);
  r = submitPhone(page, doc, w, '17123456'); // 8 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'BT: 8 digits accepted', r.alerts);

  pickCountry(w, doc, 'nepal', /\(Nepal\)/);
  r = submitPhone(page, doc, w, '98412345'); // 8 digits (metadata-valid but not the mobile rule)
  check(r.alerts.some(a => /Please enter exactly 10 digits for the selected country\./.test(a)), 'NP: 8 digits rejected (mobile metadata = 10)', r.alerts);
  r = submitPhone(page, doc, w, '9841234567'); // 10 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'NP: 10 digits accepted', r.alerts);

  pickCountry(w, doc, 'united arab', /\(United Arab Emirates\)/);
  r = submitPhone(page, doc, w, '50123456'); // 8 digits
  check(r.alerts.some(a => /Please enter exactly 9 digits for the selected country\./.test(a)), 'AE: 8 digits rejected with exact-9 alert', r.alerts);
  r = submitPhone(page, doc, w, '501234567'); // 9 digits (UAE mobile numbering rule)
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'AE: 9 digits accepted', r.alerts);

  pickCountry(w, doc, 'thailand', /\(Thailand\)/);
  r = submitPhone(page, doc, w, '81234567'); // 8 digits
  check(r.alerts.some(a => /Please enter exactly 9 digits for the selected country\./.test(a)), 'TH: 8 digits rejected with exact-9 alert', r.alerts);
  r = submitPhone(page, doc, w, '812345678'); // 9 digits (Thai mobile numbering rule)
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'TH: 9 digits accepted', r.alerts);

  // ---- Submit gate: variable-length plans accept BOTH real lengths ----
  pickCountry(w, doc, 'malaysia', /\(Malaysia\)/);
  r = submitPhone(page, doc, w, '12345678'); // 8 digits
  check(r.alerts.some(a => /Please enter a phone number with 9 to 10 digits for the selected country\./.test(a)), 'MY: 8 digits rejected with 9-to-10 range alert', r.alerts);
  r = submitPhone(page, doc, w, '123456789'); // 9 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'MY: 9 digits accepted (variable-length plan)', r.alerts);
  r = submitPhone(page, doc, w, '1234567890'); // 10 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'MY: 10 digits accepted (variable-length plan)', r.alerts);

  pickCountry(w, doc, 'germany', /\(Germany\)/);
  r = submitPhone(page, doc, w, '151234567'); // 9 digits
  check(r.alerts.some(a => /Please enter a phone number with 10 to 11 digits for the selected country\./.test(a)), 'DE: 9 digits rejected with 10-to-11 range alert', r.alerts);
  r = submitPhone(page, doc, w, '1512345678'); // 10 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'DE: 10 digits accepted', r.alerts);
  r = submitPhone(page, doc, w, '15123456789'); // 11 digits
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'DE: 11 digits accepted', r.alerts);

  // ---- Input handler truncates to the country's max length ----
  pickCountry(w, doc, 'malaysia', /\(Malaysia\)/);
  const pEl = doc.getElementById('phoneNumberInput');
  pEl.value = '1234567890123';
  pEl.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(pEl.value === '1234567890', 'MY: input truncated to 10 digits (max of variable plan)', pEl.value);

  // ---- Switching back to India restores +91 and the 10-digit rule ----
  pickCountry(w, doc, 'india', /\(India\)/);
  check(sel.value === '+91' && doc.getElementById('dropdownSelected').textContent.trim() === '+91 (India)', 'back to India restores +91 label', sel.value);
  check(phone.maxLength === 10 && phone.minLength === 10 && phone.placeholder === 'Enter 10 digit mobile number', 'back to India restores 10-digit rule', { max: phone.maxLength, ph: phone.placeholder });
  r = submitPhone(page, doc, w, '9876543210');
  check(r.alerts.some(a => /Password must be at least 6 characters/.test(a)), 'India: 10-digit number still accepted after switching back', r.alerts);

  check((w.__MODULE_ERRORS__ || []).length === 0, 'no module errors after all interactions', w.__MODULE_ERRORS__);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('SCRIPT ERROR:', e); process.exit(2); });
