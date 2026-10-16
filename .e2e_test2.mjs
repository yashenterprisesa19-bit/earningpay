import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
const check = (c, l, d) => { if (c) { pass++; console.log("PASS  " + l); } else { fail++; console.log("FAIL  " + l + (d !== undefined ? "  -> " + JSON.stringify(d) : "")); } };
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: Object.assign({ "Content-Type": "application/json" }, opts.headers || {}),
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body };
}

async function main() {
  // Fresh test referrer A (the database was cleaned of old temporary test
  // accounts, so the fixture registers itself; all assertions unchanged).
  const ts0 = Date.now();
  const email = `e2ea${ts0}@test.local`;
  let r = await api("/api/auth/register", { method: "POST", body: { email, password: "testpass1", name: "Referrer A", phone: "+91111222333" } });
  check(r.status === 200 && r.body.token && r.body.referralCode, "register fresh referrer A", r.body);
  r = await api("/api/auth/login", { method: "POST", body: { email, password: "testpass1" } });
  check(r.status === 200 && r.body.token, "login referrer A", r.body);
  const H = { Authorization: "Bearer " + r.body.token };
  const code = r.body.referralCode;
  const uidA = r.body.uid;

  // 1. referralCodeIndex lookup (primary path used by index.html Join Code verification)
  r = await api("/api/local/node?path=referralCodeIndex/" + encodeURIComponent(code), { headers: H });
  const entry = r.body && r.body.value;
  check(r.status === 200 && entry && String(entry.authUid || "").startsWith("auth_"), "referralCodeIndex entry has authUid", entry);
  check(entry && entry.customUid === uidA, "referralCodeIndex entry customUid matches", entry);

  // 2. legacy filtered users query (fallback path used by index.html)
  r = await api("/api/local/node?path=users&orderByChild=referral_code&equalTo=" + encodeURIComponent(code), { headers: H });
  const rows = r.body && r.body.value;
  const keys = rows ? Object.keys(rows) : [];
  check(r.status === 200 && keys.length === 1 && keys[0] === uidA, "referral_code filtered query returns exactly the referrer", keys);

  // 3. team size before the new registration
  r = await api("/api/team/" + encodeURIComponent(uidA), { headers: H });
  check(r.status === 200, "team readable before registration", r.body);
  const beforeDirect = r.body.directTotal;
  const beforeTeam = r.body.teamTotal;

  // 4. register a NEW user through that join code (simulates opening a referral link)
  const ts = Date.now();
  r = await api("/api/auth/register", { method: "POST", body: { email: `e2ed${ts}@test.local`, password: "testpass1", name: "D Link Child", phone: "+914444444444", referralCode: code } });
  check(r.status === 200 && r.body.referredBy === uidA, "new user registers through referral link code", r.body);

  // 5. referrer's team grew by exactly one direct member
  r = await api("/api/team/" + encodeURIComponent(uidA), { headers: H });
  check(r.status === 200 && r.body.directTotal === beforeDirect + 1 && r.body.teamTotal === beforeTeam + 1, "referrer team grew by exactly 1 direct", { beforeDirect, after: r.body.directTotal, beforeTeam, teamTotal: r.body.teamTotal });

  // 5. cross-user data isolation: another authenticated user cannot read A's team via team endpoint
  //    (team endpoint intentionally serves the caller's own team unless admin)
  const r2 = await api("/api/auth/register", { method: "POST", body: { email: `e2eb${ts0}@test.local`, password: "testpass1", name: "Other User", phone: "+916666666666" } });
  const HB = { Authorization: "Bearer " + r2.body.token };
  r = await api("/api/team/" + encodeURIComponent(uidA), { headers: HB });
  check(r.status === 200 && r.body.userUid !== uidA, "team endpoint serves caller's own team, not another user's", r.body);

  // 6. settlement still healthy after all flows (health + no 500s)
  r = await api("/api/health");
  check(r.status === 200 && r.body.ok, "health after flows", r.body);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error("SCRIPT ERROR:", e); process.exit(2); });
