// E2E master test: registration -> login -> profile -> team referral hierarchy
// -> package purchase -> commission -> earnings (date rollover) -> agent flow.
// Covers STEPS 1-10 of the final master task.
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
const iso = (d = new Date()) => d.toISOString().slice(0, 10);
const isoDaysAgo = n => iso(new Date(Date.now() - n * 86400000));
const prevMonthLabel = () => { const n = new Date(); return iso(new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1))).slice(0, 7); };
const num = v => Number(v) || 0;
const dkey = v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || "").slice(0, 10));

async function main() {
  const ts = Date.now();
  const PW = "testpass1";
  const mysql = (await import("mysql2/promise")).default;
  const fs = (await import("fs")).default;
  // Credentials live ONLY in the gitignored local file / env — never in source.
  const ADMIN_CREDS = (() => {
    try { return JSON.parse(fs.readFileSync(new URL("./.e2e_admin_creds.json", import.meta.url), "utf8")); }
    catch (e) { return { email: process.env.EP_ADMIN_EMAIL || "", password: process.env.EP_ADMIN_PASSWORD || "" }; }
  })();
  const db = await mysql.createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "earningpay_test",
    connectionLimit: 2
  });

  // ---------------------------------------------------------------
  // Setup: the platform admin identity is the PERMANENT admin account
  // (UM0001 bound to the real admin email in auth_accounts). This
  // suite only VERIFIES that mapping — it never rewrites
  // users.auth_id or creates throwaway admin credentials (that used
  // to break the permanent mapping for every later suite).
  // ---------------------------------------------------------------
  const [adminMapRows] = await db.query(
    "SELECT a.email FROM users u JOIN auth_accounts a ON a.uid = u.auth_id WHERE u.uid='UM0001' LIMIT 1");
  check(adminMapRows.length === 1 && adminMapRows[0].email === ADMIN_CREDS.email,
    "setup: UM0001 bound to the real admin email (permanent mapping intact)", adminMapRows[0]);
  const [adminRow] = await db.query("SELECT uid,referral_code FROM users WHERE uid='UM0001' LIMIT 1");
  check(adminRow.length === 1 && adminRow[0].referral_code === "UM0001", "setup: platform admin UM0001 exists in DB", adminRow[0]);

  // ===============================================================
  // STEP 1 + 2: Register User A, log in, session, logout, login again
  // ===============================================================
  const emailA = `m4a${ts}@test.local`;
  let r = await api("/api/auth/register", { method: "POST", body: { email: emailA, password: PW, name: "Master Alpha", phone: "+911234567890" } });
  check(r.status === 200 && r.body.token && /^U\d{5}M$/.test(r.body.uid), "STEP1 register User A (UID auto-generated)", r.body);
  const A = { uid: r.body.uid, code: r.body.referralCode };

  r = await api("/api/auth/login", { method: "POST", body: { email: emailA, password: PW } });
  check(r.status === 200 && r.body.token && r.body.uid === A.uid, "STEP2 login User A resolves registered user", r.body);
  let aTok = r.body.token;
  const aH = { Authorization: "Bearer " + aTok };

  r = await api("/api/auth/me", { headers: aH });
  check(r.status === 200 && r.body.uid === A.uid, "STEP2 session validation (/api/auth/me)", r.body && r.body.uid);

  r = await api("/api/auth/logout", { method: "POST", headers: aH });
  check(r.status === 200 && r.body.loggedOut === true, "STEP2 logout invalidates session", r.body);
  r = await api("/api/auth/me", { headers: aH });
  check(r.status === 401, "STEP2 old session rejected after logout", r.status);
  r = await api("/api/auth/login", { method: "POST", body: { email: emailA, password: PW } });
  check(r.status === 200 && r.body.token, "STEP2 login again after logout", r.body);
  aTok = r.body.token; aH.Authorization = "Bearer " + aTok;

  // ===============================================================
  // STEP 3: Profile shows Full Name, Phone Number, UID (DB values)
  // ===============================================================
  r = await api("/api/auth/me", { headers: aH });
  const meA = r.body || {};
  check(meA.name === "Master Alpha" && meA.phone === "+911234567890" && meA.uid === A.uid, "STEP3 profile shows Full Name + Phone + UID from DB", meA);
  check(meA.user && String(meA.user.referral_code || "") === A.code, "STEP3 A referral code persisted in DB row", meA.user && meA.user.referral_code);
  check(/^MU\d{5}[A-Z]$/.test(A.code), "STEP3 referral code format MU#####X", A.code);

  // ===============================================================
  // STEP 4: Team page shows Referral ID + Link + Copy + 4 statistics
  // ===============================================================
  const teamHtml = await (await fetch(BASE + "/Team.html")).text();
  check(!teamHtml.includes('id="refCode"') && !/Your Referrer ID|Your Referral ID/.test(teamHtml), "STEP4 Team page has NO Referrer/Referral ID block (link only)");
  check(teamHtml.includes('id="refLink"') && teamHtml.includes("Your Referral Link"), "STEP4 Team page has Referral Link element");
  check(teamHtml.includes('id="copyBtn"') && teamHtml.includes("copyToClipboard"), "STEP4 Team page has Copy Referral Link button");
  check(teamHtml.includes("Direct Referrals") && teamHtml.includes("Indirect Referrals") && teamHtml.includes("Active Direct") && teamHtml.includes("Total Team Size"), "STEP4 Team page shows all four statistics");
  check(/REFERRAL_LINK_BASE = .*location\.origin/.test(teamHtml), "STEP4 referral link uses current application origin (not hardcoded localhost)");
  check(!teamHtml.includes("gstatic.com/firebasejs"), "STEP4 Team page reads local DB (no remote Firebase SDK)");

  const linkA = BASE + "/?ref=" + encodeURIComponent(A.code);
  const linkRes = await fetch(linkA);
  check(linkRes.status === 200 && (await linkRes.text()).includes("p.get('ref')"), "STEP4 referral link opens registration page with ref param");

  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.status === 200 && r.body.directTotal === 0 && r.body.indirectTotal === 0 && r.body.teamTotal === 0 && r.body.directActive === 0, "STEP4 team stats from DB start at 0/0/0/0", r.body);
  const profileHtml = await (await fetch(BASE + "/Profile.html")).text();
  check(profileHtml.includes('id="userUid"') && profileHtml.includes('id="userName"') && profileHtml.includes('id="userPhone"'), "STEP3 Profile page has Name/Phone/UID elements");
  check(!/Referral (ID|Code)/i.test(profileHtml), "STEP3 Profile page does NOT display referral code");
  check(!profileHtml.includes('id="adminId"') && !/Admin ID/.test(profileHtml), "STEP10 Profile page does NOT display Admin ID (removed from user UI)");

  // ===============================================================
  // STEP 5: Register User B via A's referral code/link
  // ===============================================================
  r = await api("/api/auth/register", { method: "POST", body: { email: `m4b${ts}@test.local`, password: PW, name: "Master Beta", phone: "+912233445566", referralCode: A.code } });
  check(r.status === 200 && r.body.referredBy === A.uid, "STEP5 User B registers through A's referral code", r.body);
  const B = { uid: r.body.uid, code: r.body.referralCode };

  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.body.directTotal === 1 && r.body.indirectTotal === 0 && r.body.teamTotal === 1, "STEP5 A: direct=1 indirect=0 total=1", r.body);
  let [aRow] = await db.query("SELECT directTeam, indirectTeam, totalTeam, activeDepositedReferrals FROM users WHERE uid=?", [A.uid]);
  check(num(aRow[0]?.directTeam) === 1 && num(aRow[0]?.indirectTeam) === 0 && num(aRow[0]?.totalTeam) === 1, "STEP5 A users-row counters mirror DB", aRow[0]);

  // ===============================================================
  // STEP 6: Register User C via B's referral code -> A's indirect grows
  // ===============================================================
  r = await api("/api/auth/register", { method: "POST", body: { email: `m4c${ts}@test.local`, password: PW, name: "Master Cara", phone: "+913344556677", referralCode: B.code } });
  check(r.status === 200 && r.body.referredBy === B.uid, "STEP6 User C registers through B's referral code", r.body);
  const C = { uid: r.body.uid };

  const bH = { Authorization: "Bearer " + (await api("/api/auth/login", { method: "POST", body: { email: `m4b${ts}@test.local`, password: PW } })).body.token };
  r = await api("/api/team/" + encodeURIComponent(B.uid), { headers: bH });
  check(r.body.directTotal === 1 && r.body.indirectTotal === 0 && r.body.teamTotal === 1, "STEP6 B: direct=1 indirect=0 total=1", r.body);
  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.body.directTotal === 1 && r.body.indirectTotal === 1 && r.body.teamTotal === 2, "STEP6 A: direct=1 indirect=1 total=2 (upline propagated)", r.body);
  [aRow] = await db.query("SELECT directTeam, indirectTeam, totalTeam FROM users WHERE uid=?", [A.uid]);
  check(num(aRow[0]?.directTeam) === 1 && num(aRow[0]?.indirectTeam) === 1 && num(aRow[0]?.totalTeam) === 2, "STEP6 A users-row indirect counter updated automatically", aRow[0]);

  // ===============================================================
  // STEP 7: C completes a valid package purchase (INR 100)
  // ===============================================================
  const cH = { Authorization: "Bearer " + (await api("/api/auth/login", { method: "POST", body: { email: `m4c${ts}@test.local`, password: PW } })).body.token };
  const payId = "M4_PAY_" + ts;
  const [bBefore] = await db.query("SELECT balance, total_earning FROM users WHERE uid=?", [B.uid]);
  const [aBefore] = await db.query("SELECT balance, total_earning FROM users WHERE uid=?", [A.uid]);
  const [cBefore] = await db.query("SELECT totaldeposit FROM users WHERE uid=?", [C.uid]);

  r = await api("/api/callable/settleSuccessfulPayment", { method: "POST", headers: cH, body: { data: { paymentId: payId, transactionId: payId, currency: "INR", packageAmount: 100, packageName: "Master Pack 100" }, uid: C.uid } });
  const settle = r.body && r.body.data;
  check(r.status === 200 && settle && settle.settled === true, "STEP7 purchase settled transactionally", r.body);
  check(settle && settle.commission === 50 && settle.referrerRate === 0.5, "STEP7 commission = 50 INR (existing 50% rule for INR 100)", settle);

  const [cRow] = await db.query("SELECT totaldeposit, totalDeposit, activation_status FROM users WHERE uid=?", [C.uid]);
  check(num(cRow[0]?.totaldeposit) === 100 && num(cRow[0]?.totalDeposit) === 100 && cRow[0]?.activation_status === "active", "STEP7 C deposit stored in DB (=100) and activated", cRow[0]);
  const [payRows] = await db.query("SELECT status, deposit_value_inr FROM payments WHERE payment_id=?", [payId]);
  check(payRows.length === 1 && payRows[0].status === "settled" && num(payRows[0].deposit_value_inr) === 100, "STEP7 payments row persisted", payRows);
  const [csRows] = await db.query("SELECT deposit_value_inr, settled_at FROM company_settlements WHERE payment_id=?", [payId]);
  check(csRows.length === 1 && num(csRows[0].deposit_value_inr) === 100 && csRows[0].settled_at, "STEP7 company settlement persisted", csRows);
  const [ppRows] = await db.query("SELECT payment_id FROM processed_payments WHERE payment_id=?", [payId]);
  check(ppRows.length === 1, "STEP7 processed_payments row persisted", ppRows.length);

  // Commission persistence: direct referrer B credited; indirect per existing
  // business logic (the EarningPay rules pay the DIRECT referrer only).
  const [rcRows] = await db.query("SELECT referrer_uid, buyer_uid, commission, commission_rate, direct, indirect FROM referral_commissions WHERE payment_id=?", [payId]);
  check(rcRows.length === 1 && rcRows[0].referrer_uid === B.uid && rcRows[0].buyer_uid === C.uid && num(rcRows[0].commission) === 50 && num(rcRows[0].commission_rate) === 0.5, "STEP7 referral_commissions row: referrer B, 50 INR @0.5", rcRows);
  check(rcRows.length === 1 && rcRows[0].direct === 1 && rcRows[0].indirect === 0, "STEP7 commission flagged direct (existing rules are direct-only)", rcRows[0]);
  check(!rcRows.some(x => x.referrer_uid === A.uid), "STEP7 no indirect commission row for A (matches existing business logic)");

  const [bAfter] = await db.query("SELECT balance, total_earning, totalEarning, today_earning, todayEarning, today_earning_date, monthly_earning, monthlyEarning, monthly_earning_month FROM users WHERE uid=?", [B.uid]);
  const b1 = bAfter[0], b0 = bBefore[0];
  check(num(b1.balance) === num(b0.balance) + 50, "STEP7 B balance increased by exactly 50", { before: b0.balance, after: b1.balance });
  check(num(b1.total_earning) === num(b0.total_earning) + 50 && num(b1.totalEarning) === num(b1.total_earning), "STEP7 B total earning +50 (snake/camel in sync)", b1);
  check(num(b1.today_earning) === 50 && num(b1.todayEarning) === 50 && dkey(b1.today_earning_date) === iso(), "STEP7 B today earning = 50 with today's date (display mirrors synced)", b1);
  check(num(b1.monthly_earning) === 50 && num(b1.monthlyEarning) === 50 && String(b1.monthly_earning_month).slice(0, 7) === iso().slice(0, 7), "STEP7 B monthly earning = 50 for current month", b1);

  const [aAfter] = await db.query("SELECT balance, total_earning FROM users WHERE uid=?", [A.uid]);
  check(num(aAfter[0].balance) === num(aBefore[0].balance) && num(aAfter[0].total_earning) === num(aBefore[0].total_earning), "STEP7 A (indirect) unchanged under existing direct-only rules", { before: aBefore[0], after: aAfter[0] });

  r = await api("/api/team/" + encodeURIComponent(B.uid), { headers: bH });
  check(r.body.directTotal === 1 && r.body.directActive === 1 && r.body.teamTotal === 1, "STEP7 B active users updated (C active)", r.body);
  r = await api("/api/team/" + encodeURIComponent(A.uid), { headers: aH });
  check(r.body.directTotal === 1 && r.body.indirectTotal === 1 && r.body.directActive === 0 && r.body.teamTotal === 2, "STEP7 A team stats intact (B not active)", r.body);

  const [cDeposit] = await db.query("SELECT totaldeposit, totalDeposit FROM users WHERE uid=?", [C.uid]);
  check(num(cDeposit[0].totaldeposit) === 100 && num(cDeposit[0].totalDeposit) === 100 && num(cBefore[0].totaldeposit) === 0, "STEP7 dashboard Total Deposit source of truth = 100 in users row", { before: cBefore[0], after: cDeposit[0] });

  // Dashboard read path (same node read Home.html uses) reflects the deposit.
  const dash = await api("/api/local/node?path=users/" + encodeURIComponent(C.uid), { headers: cH });
  check(num(dash.body?.value?.totaldeposit) === 100, "STEP8 dashboard Total Deposit reads DB value 100", dash.body?.value?.totaldeposit);

  // ===============================================================
  // STEP 8: Repeat the same payment -> no duplicate settlement anywhere
  // ===============================================================
  r = await api("/api/callable/settleSuccessfulPayment", { method: "POST", headers: cH, body: { data: { paymentId: payId, transactionId: payId, currency: "INR", packageAmount: 100, packageName: "Master Pack 100" }, uid: C.uid } });
  const dup = r.body && r.body.data;
  check(r.status === 200 && dup && (dup.duplicate === true || dup.settled !== true), "STEP8 duplicate submission rejected", dup);
  const [c2] = await db.query("SELECT totaldeposit FROM users WHERE uid=?", [C.uid]);
  const [b2] = await db.query("SELECT balance, total_earning FROM users WHERE uid=?", [B.uid]);
  const [cntPay] = await db.query("SELECT COUNT(*) n FROM payments WHERE payment_id=?", [payId]);
  const [cntRc] = await db.query("SELECT COUNT(*) n FROM referral_commissions WHERE payment_id=?", [payId]);
  const [cntCs] = await db.query("SELECT COUNT(*) n FROM company_settlements WHERE payment_id=?", [payId]);
  check(num(c2[0].totaldeposit) === 100, "STEP8 no duplicate deposit", c2[0].totaldeposit);
  check(num(b2[0].balance) === num(bAfter[0].balance) && num(b2[0].total_earning) === num(bAfter[0].total_earning), "STEP8 no double credit to B", b2[0]);
  check(cntPay[0].n === 1 && cntRc[0].n === 1 && cntCs[0].n === 1, "STEP8 exactly one row per table for the payment", { payments: cntPay[0].n, commissions: cntRc[0].n, settlements: cntCs[0].n });

  // ===============================================================
  // STEP 9: date-based earning calculations (controlled timestamps)
  // ===============================================================
  await db.query("UPDATE users SET today_earning=50, todayEarning=50, today_earning_date=?, todayEarningDate=?, yesterday_earning=0, yesterdayEarning=0 WHERE uid=?", [isoDaysAgo(1), isoDaysAgo(1), B.uid]);
  let me9 = (await api("/api/auth/me", { headers: bH })).body.user;
  check(num(me9.today_earning) === 0 && num(me9.todayEarning) === 0 && num(me9.yesterday_earning) === 50 && num(me9.yesterdayEarning) === 50, "STEP9 previous day's earning moved to Yesterday on read", { today: me9.today_earning, yesterday: me9.yesterday_earning });

  await db.query("UPDATE users SET today_earning_date=?, todayEarningDate=? WHERE uid=?", [isoDaysAgo(3), isoDaysAgo(3), B.uid]);
  me9 = (await api("/api/auth/me", { headers: bH })).body.user;
  check(num(me9.today_earning) === 0 && num(me9.yesterday_earning) === 0 && num(me9.yesterdayEarning) === 0, "STEP9 stale Yesterday entry aged out after another day", { yesterday: me9.yesterday_earning });

  await db.query("UPDATE users SET monthly_earning=50, monthlyEarning=50, monthly_earning_month=?, monthlyEarningMonth=?, previous_monthly_earning=0, previousMonthlyEarning=0 WHERE uid=?", [prevMonthLabel(), prevMonthLabel(), B.uid]);
  me9 = (await api("/api/auth/me", { headers: bH })).body.user;
  check(String(me9.monthly_earning_month).slice(0, 7) === iso().slice(0, 7) && num(me9.monthly_earning) === 0 && num(me9.previous_monthly_earning) === 50, "STEP9 expired month archived and monthly earning reset", { month: me9.monthly_earning_month, monthly: me9.monthly_earning, prev: me9.previous_monthly_earning });

  // ===============================================================
  // STEP 10: Agent application -> admin approval -> Profile shows it
  // ===============================================================
  r = await api("/api/agent/apply", { method: "POST", headers: cH, body: {} });
  check(r.status === 200 && r.body.success === true, "STEP10 agent application submitted", r.body);
  const [appRows] = await db.query("SELECT status FROM agent_applications WHERE uid=?", [C.uid]);
  check(appRows.length === 1 && appRows[0].status === "pending", "STEP10 application stored in database", appRows);

  r = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_CREDS.email, password: ADMIN_CREDS.password } });
  check(r.status === 200 && r.body.uid === "UM0001", "STEP10 admin logs in from real DB account", r.body);
  const admH = { Authorization: "Bearer " + r.body.token };

  r = await api("/api/agent/approve", { method: "POST", headers: cH, body: { uid: C.uid, action: "approve" } });
  check(r.status === 403, "STEP10 non-admin cannot approve agent (admin-only protected)", r.status);

  r = await api("/api/agent/approve", { method: "POST", headers: admH, body: { uid: C.uid, action: "approve" } });
  check(r.status === 200 && r.body.success === true && r.body.status === "approved" && /^AG\d{5}[A-Z]$/.test(r.body.agentId || "") && r.body.adminUid === "UM0001", "STEP10 admin approves agent with generated Agent ID", r.body);

  const meC = (await api("/api/auth/me", { headers: cH })).body;
  const cu = meC.user || {};
  check(String(cu.agent_status) === "approved" && num(cu.agent_approved) === 1 && num(cu.is_agent) === 1, "STEP10 user became Agent in DB", { status: cu.agent_status, approved: cu.agent_approved, is_agent: cu.is_agent });
  check(/^AG\d{5}[A-Z]$/.test(String(cu.agent_id || "")) && String(cu.agent_approved_by) === "UM0001", "STEP10 agent_id + approving Admin ID persisted in DB", { agent_id: cu.agent_id, approved_by: cu.agent_approved_by });
  check(meC.adminUid === "UM0001", "STEP10 /api/auth/me exposes DB-backed Admin ID for Profile", meC.adminUid);
  const [appRows2] = await db.query("SELECT status FROM agent_applications WHERE uid=?", [C.uid]);
  check(appRows2[0]?.status === "approved", "STEP10 application record marked approved for admin review trail", appRows2);

  const health = (await api("/api/health")).body;
  check(health && health.ok === true, "health at end");

  // The permanent admin mapping (UM0001 ↔ real admin email) is left
  // untouched — it is required production state, not test state.
  const [mapFinal] = await db.query(
    "SELECT a.email FROM users u JOIN auth_accounts a ON a.uid = u.auth_id WHERE u.uid='UM0001' LIMIT 1");
  check(mapFinal.length === 1 && mapFinal[0].email === ADMIN_CREDS.email,
    "admin permanent mapping intact after the suite", mapFinal[0]);

  await db.end();
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error("SCRIPT ERROR:", e); process.exit(2); });
