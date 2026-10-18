// One-time reconciliation of STALE MIRROR COLUMNS in the isolated TEST DB
// (earningpay_test only). Canonical columns (`balance`, `totaldeposit`) are
// never modified — only their derived mirrors (balance_inr, totalbalance,
// balance_usdt, total_deposit, total_usdt_deposit) are re-derived from the
// canonical value, exactly as syncUserMoneyMirrors does on every write.
// Residue was created 2026-10-14..17 by code paths that predate the mirror
// fix; the spin-credit leak fixed in sarver.js was the last live writer.
import { dbConfig } from './.e2e_env.mjs';
import mysql from 'mysql2/promise';

const db = await mysql.createConnection(dbConfig());
try {
  const [[depBefore]] = await db.query(
    'SELECT COUNT(*) c FROM users WHERE total_deposit IS NOT NULL AND total_deposit <> totaldeposit'
  );
  const [[balBefore]] = await db.query(
    'SELECT COUNT(*) c FROM users WHERE balance_inr IS NOT NULL AND balance_inr <> balance'
  );
  console.log('before: deposit-mirror drift =', depBefore.c, ', balance-mirror drift =', balBefore.c);

  const [depRes] = await db.query(
    'UPDATE users SET total_deposit = totaldeposit, total_usdt_deposit = ROUND(totaldeposit / 100, 4) ' +
    'WHERE total_deposit IS NOT NULL AND total_deposit <> totaldeposit'
  );
  const [balRes] = await db.query(
    'UPDATE users SET balance_inr = balance, totalbalance = balance, balance_usdt = ROUND(balance / 100, 4) ' +
    'WHERE (balance_inr IS NOT NULL AND balance_inr <> balance) ' +
    '   OR (totalbalance IS NOT NULL AND totalbalance <> balance) ' +
    '   OR (balance_usdt IS NOT NULL AND ABS(balance_usdt - ROUND(balance / 100, 4)) > 0.001)'
  );
  console.log('repaired: deposit rows =', depRes.affectedRows, ', balance rows =', balRes.affectedRows);

  const [[depAfter]] = await db.query(
    'SELECT COUNT(*) c FROM users WHERE total_deposit IS NOT NULL AND total_deposit <> totaldeposit'
  );
  const [[balAfter]] = await db.query(
    'SELECT COUNT(*) c FROM users WHERE balance_inr IS NOT NULL AND balance_inr <> balance ' +
    'OR (balance_usdt IS NOT NULL AND ABS(balance_usdt - ROUND(balance / 100, 4)) > 0.001)'
  );
  console.log('after: deposit-mirror drift =', depAfter.c, ', balance-mirror drift =', balAfter.c);
} finally {
  await db.end();
}