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

const ts = Date.now();
const PW = "testpass1";

async function main() {
  // Referrer A (fresh fixture — old temporary test accounts were cleaned up)
  const emailA = `e2ea${ts}@test.local`;
  let r = await api("/api/auth/register", { method: "POST", body: { email: emailA, password: PW, name: "Referrer A", phone: "+91111222444" } });
  check(r.status === 200 && r.body.uid && r.body.referralCode, "register referrer A", r.body);
  r = await api("/api/auth/login", { method: "POST", body: { email: emailA, password: PW } });
  check(r.status === 200 && r.body.token && r.body.referralCode, "login referrer A", r.body);
  const A = { uid: r.body.uid, code: r.body.referralCode, token: r.body.token };
  const balanceBefore = Number((await api("/api/auth/me", { headers: { Authorization: "Bearer " + A.token } })).body.user.balance);

  // ---- Register new account E under A, then attempt the legacy page-style
  // identity/referral rewrite exactly like the old index.html sent. The P0
  // hardening (filterOwnUserWrite) must drop client identity, auth and
  // referral fields: the row stays at its registration uid and keeps its
  // registration-time attribution.
  const emailE = `e2ee${ts}@test.local`;
  r = await api("/api/auth/register", { method: "POST", body: { email: emailE, password: PW, name: "Eve Pagestyle", phone: "+915555555555", referralCode: A.code } });
  check(r.status === 200 && r.body.uid && r.body.authUid, "register E", r.body);
  check(r.body.referredBy === A.uid, "E referred_by = A uid (set at registration)", r.body.referredBy);
  const E = { uid1: r.body.uid, authUid: r.body.authUid, token: r.body.token };

  // Legacy index.html payload: auth_id = its own public uid (the value that
  // polluted rows before) + an attempted uid move + an attempted referrer
  // steal to a different account.
  const pageUid = "U" + String(10000 + Math.floor(Math.random() * 90000)) + "M";
  r = await api("/api/local/node?path=users/" + encodeURIComponent(E.uid1), {
    method: "PUT",
    headers: { Authorization: "Bearer " + E.token },
    body: {
      value: {
        auth_id: E.uid1,
        authId: E.uid1,
        uid: pageUid,
        custom_uid: pageUid,
        name: "Eve Pagestyle",
        phone: "+915555555555",
        email: emailE,
        referred_by: "UM0001",
        referred_by_user_id: "UM0001",
        referredByUserId: "UM0001",
        referrer_uid: "UM0001",
        referrerUid: "UM0001",
        referral_status: "verified"
      }
    }
  });
  check(r.status === 200, "page-style profile write accepted (fields filtered server-side)", r.body);

  const moved = await api("/api/local/node?path=users/" + encodeURIComponent(pageUid), { headers: { Authorization: "Bearer " + E.token } });
  check(!(moved.body && moved.body.value), "SECURITY: row NOT moved to the client-chosen uid (no users/<pageUid> row)", moved.body);

  r = await api("/api/local/node?path=users/" + encodeURIComponent(E.uid1), { headers: { Authorization: "Bearer " + E.token } });
  const row = r.body && r.body.value;
  check(row && row.auth_id === E.authUid, "server stamped auth_id with session auth id (client value ignored)", row && row.auth_id);
  check(row && String(row.uid || row.custom_uid) === String(E.uid1) && row.referred_by === A.uid,
    "identity + referral fields unchanged (client uid/referred_by filtered)", row && { uid: row.uid, referred_by: row.referred_by });

  // ---- LOGIN replica: Login.html's exact post-sign-in verification ----
  r = await api("/api/auth/login", { method: "POST", body: { email: emailE, password: PW } });
  check(r.status === 200 && r.body.token, "login E (session creation)", r.body);
  const user = { uid: r.body.uid, authUid: r.body.authUid };
  const H = { Authorization: "Bearer " + r.body.token };
  check(user.uid === E.uid1, "login returns the ORIGINAL public uid (identity move blocked)", user);

  const snap = await api("/api/local/node?path=users/" + encodeURIComponent(user.uid), { headers: H });
  check(snap.status === 200 && snap.body.value, "profile snapshot exists for users/<uid>", snap.status);
  const profile = snap.body.value;

  // The exact Login.html check (fixed comparison)
  const storedAuthId = profile.auth_id || profile.authId || profile.auth_uid || profile.uid || "";
  const sessionAuthId = user.authUid || user.auth_uid || "";
  const verificationFailed = !!(storedAuthId && storedAuthId !== user.uid && storedAuthId !== sessionAuthId);
  check(!verificationFailed, "Login.html verification passes (no 'Account verification failed')", { storedAuthId, userUid: user.uid, sessionAuthId });

  // Login.html missing-fields initialization (same fields, same rule)
  const missingFields = {};
  if (profile.balance === undefined) missingFields.balance = 0;
  if (profile.total_earning === undefined) missingFields.total_earning = 0;
  if (profile.earningmonth === undefined) missingFields.earningmonth = 0;
  if (profile.today_earning === undefined) missingFields.today_earning = 0;
  if (profile.yesterday_earning === undefined) missingFields.yesterday_earning = 0;
  if (profile.totaldeposit === undefined) missingFields.totaldeposit = 0;
  if (profile.isDeposited === undefined) missingFields.isDeposited = false;
  if (Object.keys(missingFields).length > 0) {
    r = await api("/api/local/node?path=users/" + encodeURIComponent(user.uid), { method: "PUT", headers: H, body: { value: missingFields } });
    check(r.status === 200, "login-time profile initialization write", r.body);
  } else {
    check(true, "login-time profile initialization (no missing fields)");
  }
  const after = (await api("/api/local/node?path=users/" + encodeURIComponent(user.uid), { headers: H })).body.value;
  check(after && after.auth_id === E.authUid, "auth_id still correct after login initialization", after && after.auth_id);

  // ---- /api/auth/me -> Profile data ----
  r = await api("/api/auth/me", { headers: H });
  check(r.status === 200 && r.body.uid === E.uid1 && r.body.name === "Eve Pagestyle" && r.body.phone === "+915555555555", "/api/auth/me returns Profile data", r.body);

  // ---- logout -> session invalid -> login again ----
  r = await api("/api/auth/logout", { method: "POST", headers: H });
  check(r.status === 200 && r.body.loggedOut === true, "logout", r.body);
  r = await api("/api/auth/me", { headers: H });
  check(r.status === 401, "session invalid after logout", r.status);
  r = await api("/api/auth/login", { method: "POST", body: { email: emailE, password: PW } });
  check(r.status === 200 && r.body.token, "login again after logout", r.body);
  const H2 = { Authorization: "Bearer " + r.body.token };
  r = await api("/api/auth/me", { headers: H2 });
  check(r.status === 200 && r.body.uid === E.uid1, "/api/auth/me works on the new session", r.body && r.body.uid);

  // ---- purchase + commission settlement re-test (E under A) ----
  const payId = "E2E_PAY_E_" + ts;
  r = await api("/api/callable/settleSuccessfulPayment", {
    method: "POST",
    headers: H2,
    body: { data: { paymentId: payId, transactionId: payId, paymentStatus: "successful", currency: "INR", packageAmount: 100, packageName: "Starter Pack" }, uid: user.uid }
  });
  check(r.status === 200 && r.body.data && r.body.data.settled === true, "purchase settled", r.body);
  check(r.body.data && r.body.data.commission === 50, "commission = 50 INR to referrer", r.body.data);

  const a2 = (await api("/api/auth/me", { headers: { Authorization: "Bearer " + A.token } })).body;
  check(Number(a2.user.balance) === balanceBefore + 50, "referrer balance increased by exactly 50", { before: balanceBefore, after: a2.user.balance });

  // duplicate protection still intact
  r = await api("/api/callable/settleSuccessfulPayment", { method: "POST", headers: H2, body: { data: { paymentId: payId, transactionId: payId, currency: "INR", packageAmount: 100, packageName: "Starter Pack" }, uid: user.uid } });
  check(r.status === 200 && r.body.data && r.body.data.duplicate === true, "duplicate settlement rejected", r.body);

  const h = await api("/api/health");
  check(h.status === 200 && h.body.ok, "health", h.body);

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error("SCRIPT ERROR:", e); process.exit(2); });
