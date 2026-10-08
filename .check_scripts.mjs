// Syntax-check every inline <script> block in the EarningPay HTML pages.
import fs from 'fs';
const dir = 'EarningPay_6Files local host';
const files = ['Home.html', 'Login.html', 'Product.html', 'Profile.html', 'Team.html', 'index.html'];
const rootFiles = ['admin_2.html'];
let failed = 0, blocks = 0;
for (const f of [...files.map(x => ({ path: dir + '/' + x, name: x })), ...rootFiles.map(x => ({ path: x, name: x }))]) {
  const html = fs.readFileSync(f.path, 'utf8');
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let m, i = 0;
  while ((m = re.exec(html))) {
    i++;
    const attrs = m[1] || '';
    let code = m[2] || '';
    if (/\ssrc\s*=/.test(attrs)) continue;
    if (/\bimport\s/.test(code)) code = code.replace(/^\s*import\s[^;]*;\s*$/gm, '');
    blocks++;
    try { new Function(code); }
    catch (e) { failed++; console.log('FAIL ' + f.name + ' block#' + i + ': ' + e.message); }
  }
}
console.log('checked ' + blocks + ' script blocks, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
