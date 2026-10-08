// Throwaway analysis: replicate index.html getSelectedPhoneRules against the
// real libphonenumber-js mobile metadata (downloaded to /tmp/phonecheck).
import mobileMetadata from '/tmp/phonecheck/meta.mjs';
import mobileExamples from '/tmp/phonecheck/examples.mjs';

function rules(iso) {
  let mobileLengths = [];
  const debug = {};
  try {
    const entry = mobileMetadata && mobileMetadata.countries && mobileMetadata.countries[iso];
    debug.entry = Array.isArray(entry) ? 'array(' + entry.length + ')' : typeof entry;
    const types = Array.isArray(entry) ? entry[11] : null;
    debug.types = Array.isArray(types) ? 'array(' + types.length + ')' : String(types);
    const mobileType = Array.isArray(types) ? types[1] : null;
    debug.mobileType = Array.isArray(mobileType) ? JSON.stringify(mobileType).slice(0, 160) : String(mobileType);
    if (Array.isArray(mobileType) && Array.isArray(mobileType[1])) {
      mobileLengths = mobileType[1].filter(n => Number.isInteger(n) && n >= 1 && n <= 15);
    }
  } catch (e) { debug.err = String(e); }
  let exampleLength = null;
  try {
    const sample = mobileExamples ? mobileExamples[iso] : null;
    const raw = (sample && typeof sample === 'object') ? (sample.mobile || sample.fixed_line || '') : sample;
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length) exampleLength = digits.length;
  } catch (e) {}
  return { iso, mobileLengths, exampleLength, debug };
}

for (const iso of ['IN', 'BT', 'NP', 'AE', 'MY', 'TH', 'US', 'GB', 'JP', 'HK']) {
  console.log(JSON.stringify(rules(iso)));
}
console.log('BT entry:', JSON.stringify(mobileMetadata.countries['BT']).slice(0, 500));
console.log('IN entry:', JSON.stringify(mobileMetadata.countries['IN']).slice(0, 500));
console.log('BT example:', JSON.stringify(mobileExamples['BT']));
console.log('keys sample:', Object.keys(mobileMetadata).slice(0, 10), 'countries?', !!mobileMetadata.countries);
