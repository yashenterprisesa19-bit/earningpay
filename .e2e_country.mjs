// Country selector test: registration dropdown must offer exactly the 193 UN
// sovereign states (territories/dependencies removed), default to +91 India,
// and enforce the selected country's exact phone length in UI + submit.
import { loadPage } from './.e2e_browser.mjs';

let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (d !== undefined ? '  -> ' + JSON.stringify(d) : '')); } };

const REMOVED = ['AS', 'AI', 'AW', 'AC', 'BM', 'BQ', 'VG', 'KY', 'CK', 'CW', 'DG', 'FK', 'FO', 'RE', 'GF', 'PF', 'GI', 'GL', 'GP', 'GU', 'HK', 'XK', 'MO', 'MQ', 'MS', 'NC', 'NU', 'NF', 'MP', 'PS', 'PR', 'SH', 'PM', 'SX', 'TW', 'TK', 'TC', 'VI', 'WF'];

async function main() {
  const page = await loadPage('index.html', { stripImports: true, path: '/', waitMs: 3000 });
  const w = page.window;
  const doc = w.document;
  const checkNoErrs = () => check((w.__MODULE_ERRORS__ || []).length === 0, 'index.html module block executed with no errors', w.__MODULE_ERRORS__);

  checkNoErrs();

  const sel = doc.getElementById('countryCodeSelect');
  check(!!sel, 'countryCodeSelect hidden select exists');

  const opts = Array.from(sel.options);
  check(opts.length === 193, 'exactly 193 country options (sovereign states only)', opts.length);

  // Uniqueness: no duplicate ISO codes, no duplicate labels, all attrs present.
  const isos = opts.map(o => o.dataset.country);
  const labels = opts.map(o => o.text.trim());
  check(new Set(isos).size === 193, 'no duplicate data-country codes', isos.length - new Set(isos).size);
  check(new Set(labels).size === 193, 'no duplicate option labels', labels.length - new Set(labels).size);
  check(opts.every(o => /^\+\d{1,4}$/.test(o.value)), 'every option value is a dial code (+N)');
  check(labels.every(t => /^\+\d+ \(.+\)$/.test(t)), 'every label is "+code (Name)"', labels.filter(t => !/^\+\d+ \(.+\)$/.test(t)));
  check(opts.every(o => /^\+\d+/.test(o.text) && o.text.startsWith(o.value)), 'label dial code matches option value');

  // All removed territories/dependencies are gone from the select.
  const stillThere = REMOVED.filter(c => isos.includes(c));
  check(stillThere.length === 0, 'all 39 non-sovereign territories removed', stillThere);
  check(!labels.some(t => /Hong Kong|Taiwan|Kosovo|Puerto Rico|Palestine|Curaçao|Macau|Macao/.test(t)), 'no territory names present in list');

  // India default selection in the native select + custom dropdown display.
  const inIdx = isos.indexOf('IN');
  check(inIdx >= 0 && sel.selectedIndex === inIdx, 'India is the selected option by default', { selectedIndex: sel.selectedIndex, inIdx });
  check(sel.value === '+91', 'select value is +91', sel.value);
  const inOpt = opts[inIdx];
  check(inOpt.dataset.min === '10' && inOpt.dataset.max === '10', 'India data-min/max = 10/10', { min: inOpt.dataset.min, max: inOpt.dataset.max });
  const dd = doc.getElementById('dropdownSelected');
  check(dd.textContent.trim() === '+91 (India)', 'custom dropdown shows "+91 (India)"', dd.textContent);

  // Initial phone input validation state (libphonenumber stub gives 10-digit India example).
  const phone = doc.getElementById('phoneNumberInput');
  check(phone.maxLength === 10 && phone.minLength === 10, 'phone input maxLength/minLength = 10 for India', { max: phone.maxLength, min: phone.minLength });
  check(phone.placeholder === 'Enter 10 digit mobile number', 'phone placeholder has exact digit count', phone.placeholder);
  check(/\(\+91\)/.test(phone.title || ''), 'phone title carries selected dial code', phone.title);

  // Override the libphonenumber example stub with per-country lengths so we
  // verify updatePhoneValidation really recomputes on selection change.
  w.getExampleNumber = (iso) => {
    const map = { IN: '9876543210', BT: '17123456', AE: '501234567' }; // 10 / 8 / 9 digits
    return { nationalNumber: map[String(iso)] || '9876543210' };
  };

  // Open the custom dropdown and search for Bhutan.
  dd.click();
  const list = doc.getElementById('dropdownListContainer');
  check(list.classList.contains('active'), 'dropdown opens on click');
  const optionDivs = doc.getElementById('dropdownOptionsList').children;
  check(optionDivs.length === 193, 'dropdown renders all 193 options when opened', optionDivs.length);
  const search = doc.getElementById('dropdownSearchInput');
  search.value = 'bhutan';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  const filtered = Array.from(doc.getElementById('dropdownOptionsList').children);
  check(filtered.length === 1 && /Bhutan/.test(filtered[0].textContent), 'search "bhutan" filters to 1 option', filtered.map(d => d.textContent));

  // Select Bhutan -> dropdown label + dial code + exact length (8) update at once.
  filtered[0].click();
  check(sel.value === '+975', 'select value switched to +975', sel.value);
  check(dd.textContent.trim() === '+975 (Bhutan)', 'dropdown label switched to "+975 (Bhutan)"', dd.textContent);
  check(!list.classList.contains('active'), 'dropdown closes after selection');
  check(phone.maxLength === 8 && phone.minLength === 8, 'phone maxLength/minLength recomputed to 8 for Bhutan', { max: phone.maxLength, min: phone.minLength });
  check(phone.placeholder === 'Enter 8 digit mobile number', 'placeholder recomputed to 8 digits', phone.placeholder);
  check(/\(\+975\)/.test(phone.title || ''), 'title recomputed to +975', phone.title);

  // Submit with a 7-digit number -> exact-length rejection alert.
  const set = (id, v) => { const el = doc.getElementById(id); if (el) el.value = v; };
  set('firstName', 'Test'); set('lastName', 'User');
  set('phoneNumberInput', '1712345');
  phone.dispatchEvent(new w.Event('input', { bubbles: true }));
  let a0 = page.alerts.length;
  const form = doc.getElementById('registerForm');
  form.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  const afterWrong = page.alerts.slice(a0);
  check(afterWrong.some(a => /Please enter exactly 8 digits for the selected country\./.test(a)), 'wrong length (7) rejected with exact-digits alert', afterWrong);

  // Correct 8-digit number passes the length + parse gates (next gate = password).
  a0 = page.alerts.length;
  set('phoneNumberInput', '17123456');
  phone.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(phone.value === '17123456', 'input event keeps the 8 valid digits', phone.value);
  form.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  const afterOk = page.alerts.slice(a0);
  check(!afterOk.some(a => /exactly 8 digits/.test(a)), 'correct length not rejected', afterOk);
  check(afterOk.some(a => /Password must be at least 6 characters/.test(a)), 'validation advanced past phone (length+parse accepted)', afterOk);

  // Over-length input is truncated to the country length by the input handler.
  set('phoneNumberInput', '171234567890');
  phone.dispatchEvent(new w.Event('input', { bubbles: true }));
  check(phone.value === '17123456', 'input handler truncates to 8 digits', phone.value);

  // Switch back to India -> everything restores to 10 / +91.
  dd.click();
  search.value = 'india';
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  const ind = Array.from(doc.getElementById('dropdownOptionsList').children).find(d => /\(India\)/.test(d.textContent));
  check(!!ind, 'india findable via search');
  if (ind) ind.click();
  check(sel.value === '+91' && dd.textContent.trim() === '+91 (India)', 'India reselect restores +91 label', { v: sel.value, dd: dd.textContent });
  check(phone.maxLength === 10 && phone.placeholder === 'Enter 10 digit mobile number', 'India reselect restores 10-digit rule', { max: phone.maxLength, ph: phone.placeholder });

  checkNoErrs();

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('SCRIPT ERROR:', e); process.exit(2); });
