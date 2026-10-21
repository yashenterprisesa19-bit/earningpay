// Pre-commit secret scan: every candidate file must NOT contain the live
// gateway token (read from env; value never printed) or obvious credential
// material. Prints file names + PASS/FAIL only.
import { execSync } from 'child_process';
import fs from 'fs';
const TOKEN = process.env.RUPAYX_API_TOKEN || '';
const list = execSync('git status --porcelain', { encoding: 'utf8' })
  .split('\n').filter(Boolean)
  .map(l => l.slice(3).replace(/^"|"$/g, ''))
  .filter(f => !f.endsWith('/'));
let bad = 0;
const tokenNeedle = TOKEN.toLowerCase();
for (const f of list) {
  if (!fs.existsSync(f)) { console.log('SKIP (gone) ' + f); continue; }
  const s = fs.readFileSync(f, 'utf8');
  const hasToken = TOKEN.length >= 16 && s.toLowerCase().includes(tokenNeedle);
  // obvious credential material: literal password assignments of real-looking
  // secrets (skip obvious test fixtures like pass1234/testpass1).
  const credRe = /(password|passwd|secret|api[_-]?key)\s*[:=]\s*["'][A-Za-z0-9+/=_-]{16,}["']/ig;
  const creds = (s.match(credRe) || []).filter(m => !/pass1234|testpass1|supportpw1|psfixsup|dummy|example|placeholder|process\.env/i.test(m));
  if (hasToken || creds.length) { bad++; console.log('FAIL ' + f + (hasToken ? ' [LIVE_TOKEN]' : '') + (creds.length ? ' [CRED_LIKE:' + creds.length + ']' : '')); }
  else console.log('PASS ' + f);
}
console.log(bad ? 'SCAN_RESULT: ' + bad + ' file(s) FAILED' : 'SCAN_RESULT: CLEAN');
process.exit(bad ? 1 : 0);
