// LIVE preview smoke: the owner's exact complaint — register via the web-flow
// body on the REAL preview + REAL preview DB, verify counters immediately,
// then delete both test users so the DB is left as found.
const B = 'https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app';
let pass = 0, fail = 0;
const check = (c, l, x) => { if (c) { pass++; console.log('PASS  ' + l); } else { fail++; console.log('FAIL  ' + l + (x !== undefined ? '  ' + JSON.stringify(x) : '')); } };
async function j(method, url, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(B + url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const ts = String(Date.now()).slice(-9);
// 1. referrer (API registration, like Android)
const r1 = await j('POST', '/api/auth/register', { email: `lsmR${ts}@live.local`, password: 'pass1234', name: 'Live Smoke R', phone: '98' + ts });
check(r1.status === 200 && !!r1.d.uid, 'L1 referrer registered on PREVIEW', r1.d);
// 2. referred via the FIXED PAGE body: {email,password,referralCode,name,phone}
const r1me = await j('GET', '/api/auth/me', null, r1.d.token);
const r1Code = r1me.d.user && (r1me.d.user.referral_code || r1me.d.user.referralCode);
const u2 = await j('POST', '/api/auth/register', { email: `lsm2${ts}@live.local`, password: 'pass1234', referralCode: r1Code, name: 'Live Smoke Two', phone: '99' + ts });
check(u2.status === 200 && !!u2.d.uid, 'L2 referred registered with join code on PREVIEW', u2.d);
check(u2.d.referredBy === r1.d.uid, 'L3 register response confirms attribution', { referredBy: u2.d.referredBy, r1: r1.d.uid });
// 3. referrer's counters IMMEDIATELY (the owner's zero-counters complaint)
const me2 = await j('GET', '/api/auth/me', null, r1.d.token);
const u = me2.d.user || {};
const pick = (...ks) => { for (const k of ks) if (u[k] !== undefined && u[k] !== null) return Number(u[k]); return null; };
const direct = pick('directTeam', 'direct_referrals', 'directReferrals');
const total = pick('totalTeam', 'totalTeamSize');
const active = pick('activeDepositedReferrals', 'direct_active_count', 'activeDirect');
check(direct === 1, 'L4 LIVE referrer Direct Referrals = 1 immediately', { direct, row: { d: u.directTeam, dr: u.direct_referrals } });
check(total === 1, 'L5 LIVE referrer Total Team = 1 immediately', { total });
check(active === 0, 'L6 LIVE Active Direct = 0 (no deposit yet)', { active });
// 4. Team API + live tree agree
const tm = await j('GET', '/api/team/' + r1.d.uid, null, r1.d.token);
check(tm.status === 200 && tm.d.directTotal === 1 && tm.d.teamTotal === 1, 'L7 /api/team live = 1/1', tm.d);
// 5. cleanup: both test users delete their own accounts (permanent cascade)
const d2 = await j('DELETE', '/api/auth/account/' + encodeURIComponent(u2.d.uid), null, u2.d.token);
const d1 = await j('DELETE', '/api/auth/account/' + encodeURIComponent(r1.d.uid), null, r1.d.token);
check(d2.status === 200 && d1.status === 200, 'L8 cleanup: both test users deleted', { d2: d2.status, d1: d1.status });
console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
