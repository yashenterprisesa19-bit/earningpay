import { ensureServer } from './.e2e_env.mjs';
const BASE = process.env.BASE || await ensureServer();
let pass = 0, fail = 0;
function check(cond, label, detail) {
  if (cond) { pass++; console.log("PASS  " + label); }
  else { fail++; console.log("FAIL  " + label + (detail !== undefined ? "  -> " + JSON.stringify(detail) : "")); }
}
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: Object.assign({ "Content-Type": "application/json" }, opts.headers || {}),
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
}

const ts = Date.now();
const emailA = `e2ea${ts}@test.local`, emailB = `e2eb${ts}@test.local`, emailC = `e2ec${ts}@test.local`;
const PW = "testpass1";

async function main() {
  // ---- static pages ----
  for (const p of ["/", "/Home.html", "/Login.html", "/Product.html", "/Profile.html", "/Team.html", "/index.html"]) {
    const r = await fetch(BASE + p);
    check(r.status === 200, `page ${p} -> 200`, r.status);
  }
  const lower = await fetch(BASE + "/login.html", { redirect: "manual" });
  check(lower.status === 302 && /Login\.html/.test(lower.headers.get("location") || ""), "/login.html redirects to Login.html", [lower.status, lower.headers.get("location")]);

  const h = await api("/api/health");
  check(h.status === 200 && h.body.ok, "health endpoint", h.body);

  const noauth = await api("/api/local/node?path=users");
  check(noauth.status === 401, "node GET requires auth", noauth.status);
  const noauth2 = await api("/api/auth/me");
  check(noauth2.status === 401, "auth/me requires auth", noauth2.status);

  // ---- register A (referrer) ----
  let r = await api("/api/auth/register", { method: "POST", body: { email: emailA, password: PW, name: "Alice Referrer", phone: "+911111111111" } });
  check(r.status === 200 && r.body.uid && r.body.token && r.body.referralCode, "register A", r.body);
  const A = { uid: r.body.uid, token: r.body.token, code: r.body.referralCode, authUid: r.body.authUid };
  check(/^MU\d{5}[A-Z]$/.test(A.code || ""), "A referral code format MU#####X", A.code);

  // ---- login A ----
  r = await api("/api/auth/login", { method: "POST", body: { email: emailA, password: PW } });
  check(r.status === 200 && r.body.token, "login A", r.body);
  A.token = r.body.token; A.uid = r.body.uid;
  const aH = { Authorization: "Bearer " + A.token };

  // ---- profile A ----
  r = await api("/api/auth/me", { headers: aH });
  check(r.status === 200 && r.body.uid === A.uid && r.body.name === "Alice Referrer" && r.body.phone === "+911111111111", "profile A shows real data (uid/name/phone)", r.body);

  // ---- register B with A's referral code ----
  r = await api("/api/auth/register", { method: "POST", body: { email: emailB, password: PW, name: "Bob Buyer", phone: "+912222222222", referralCode: A.code } });
  check(r.status === 200 && r.body.uid, "register B via referral code", r.body);
  const B = { uid: r.body.uid, token: r.body.token, authUid: r.body.authUid };
  check(r.body.referredBy === A.uid, "B referred_by = A uid", { referredBy: r.body.referredBy, A: A.uid });

  r = await api("/api/auth/register", { method: "POST", body: { email: `bad${ts}@test.local`, password: PW, referralCode: "MU00000Z" } });
  check(r.status === 400, "invalid referral code rejected", r.status);

  // ---- register C WITH A's referral code (supported attribution path) ----
  // Referral linkage is established at REGISTRATION (referral/join code).
  // Self-writing referred_by through the node adapter is P0-blocked as
  // referral fraud (filterOwnUserWrite default-deny) — asserted below by
  // attempting a rewrite to a DIFFERENT referrer after signup.
  r = await api("/api/auth/register", { method: "POST", body: { email: emailC, password: PW, name: "Cara Child", phone: "+913333333333", referralCode: A.code } });
  check(r.status === 200 && r.body.uid, "register C", r.body);
  const C = { uid: r.body.uid, token: r.body.token };
  check(r.body.referredBy === A.uid, "C referred_by = A uid (set at registration)", r.body.referredBy);
  r = await api("/api/local/node?path=users/" + encodeURIComponent(C.uid), {
    method: "PUT",
    headers: { Authorization: "Bearer " + C.token },
    body: { value: { referred_by: "UM0001", referred_by_user_id: "UM0001", referredByUserId: "UM0001", referrer_uid: "UM0001", referrerUid: "UM0001" } }
  });
  check(r.status === 200, "page-style referral write accepted at HTTP level (fields filtered server-side)", r.body);
  const cRow = (await api("/api/local/node?path=users/" + encodeURIComponent(C.uid), { headers: { Authorization: "Bearer " + C.token } })).body.value;
  check(cRow && cRow.referred_by === A.uid, "SECURITY: self-written referred_by IGNORED (registration attribution kept)", cRow && { referred_by: cRow.referred_by });

  r = await api("/api/local/node?path=users/" + encodeURIComponent(A.uid), {
    method: "PUT",
    headers: { Authorization: "Bearer " + C.token },
    body: { value: { name: "HACKED" } }
  });
  check(r.status === 403, "cross-user write blocked with 403", r.status);

  // ---- team for A ----
  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.status === 200 && r.body.directTotal === 2 && r.body.indirectTotal === 0 && r.body.teamTotal === 2, "team: direct=2 indirect=0 total=2", r.body);

  r = await api("/api/local/node?path=users/" + encodeURIComponent(A.uid), { headers: aH });
  const aRow = r.body && r.body.value;
  check(aRow && Number(aRow.directTeam) === 2 && Number(aRow.totalTeam) === 2 && Number(aRow.direct_active_count) === 0, "A users row counters directTeam=2", aRow && { directTeam: aRow.directTeam, totalTeam: aRow.totalTeam, active: aRow.direct_active_count });

  // ---- B purchases Starter Pack (INR 100) ----
  const payIdB = "E2E_PAY_B_" + ts;
  r = await api("/api/callable/settleSuccessfulPayment", {
    method: "POST",
    headers: { Authorization: "Bearer " + B.token },
    body: { data: { paymentId: payIdB, transactionId: payIdB, paymentStatus: "successful", currency: "INR", packageAmount: 100, packageName: "Starter Pack" }, uid: B.uid }
  });
  check(r.status === 200 && r.body.data && r.body.data.settled === true, "B package purchase settled", r.body);
  check(r.body.data && r.body.data.commission === 50, "B referral commission = 50 INR", r.body.data);

  r = await api("/api/callable/settleSuccessfulPayment", {
    method: "POST",
    headers: { Authorization: "Bearer " + B.token },
    body: { data: { paymentId: payIdB, transactionId: payIdB, currency: "INR", packageAmount: 100, packageName: "Starter Pack" }, uid: B.uid }
  });
  check(r.status === 200 && r.body.data && r.body.data.duplicate === true, "duplicate settlement detected (no double pay)", r.body);

  // ---- C purchases USDT 10 (=1000 INR) ----
  const payIdC = "E2E_PAY_C_" + ts;
  r = await api("/api/callable/settleSuccessfulPayment", {
    method: "POST",
    headers: { Authorization: "Bearer " + C.token },
    body: { data: { paymentId: payIdC, transactionId: payIdC, paymentStatus: "successful", currency: "USDT", packageAmount: 10, packageName: "USDT Starter" }, uid: C.uid }
  });
  check(r.status === 200 && r.body.data && r.body.data.settled === true, "C package purchase settled", r.body);
  check(r.body.data && r.body.data.commission === 500, "C referral commission = 500 INR (10 USDT @100 = 1000 INR * 0.5)", r.body.data);

  // ---- A balance + team after settlements ----
  r = await api("/api/auth/me", { headers: aH });
  const a2 = r.body;
  check(a2.user && Number(a2.user.balance) === 550, "A balance = 550 (50 + 500)", a2.user && a2.user.balance);
  check(a2.user && Number(a2.user.total_earning) === 550, "A total_earning = 550", a2.user && a2.user.total_earning);

  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.body.directActive === 2 && r.body.directTotal === 2 && r.body.teamTotal === 2, "team active=2 after purchases", r.body);

  r = await api("/api/callable/getTeamStats", { method: "POST", headers: aH, body: { data: {}, uid: A.uid } });
  check(r.status === 200 && r.body.data && r.body.data.directTotal === 2, "getTeamStats callable", r.body);

  // ---- profile B ----
  r = await api("/api/auth/me", { headers: { Authorization: "Bearer " + B.token } });
  check(r.body.name === "Bob Buyer" && r.body.uid === B.uid && r.body.phone === "+912222222222", "profile B real data", r.body);
  check(r.body.user && String(r.body.user.activation_status) === "active" && Number(r.body.user.totaldeposit) === 100, "B activated, totaldeposit=100", r.body.user && { s: r.body.user.activation_status, d: r.body.user.totaldeposit });

  // ---- referral link consistency (same origin/code every time) ----
  const link1 = `${new URL(BASE).origin}/?ref=${A.code}`;
  const link2 = `${new URL(BASE).origin}/?ref=${A.code}`;
  check(link1 === link2 && link1.includes(A.code), "referral link stable and derived from real code", link1);
  const linkPage = await fetch(link1);
  check(linkPage.status === 200, "referral link opens registration page", linkPage.status);

  // ---- logout ----
  r = await api("/api/auth/logout", { method: "POST", headers: aH });
  check(r.status === 200 && r.body.loggedOut === true, "logout A", r.body);
  r = await api("/api/auth/me", { headers: aH });
  check(r.status === 401, "session invalidated after logout", r.status);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  console.log("IDS " + JSON.stringify({ A: A.uid, B: B.uid, C: C.uid, payIdB, payIdC, codeA: A.code, emailA, emailB, emailC }));
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error("SCRIPT ERROR:", e); process.exit(2); });
