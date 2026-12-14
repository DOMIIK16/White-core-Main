import { query } from "./lib/db.js";

const show = async (label, sql, params = []) => {
  const { rows } = await query(sql, params);
  console.log(`\n=== ${label} (${rows.length}) ===`);
  console.table(rows);
};

await show(
  "counts",
  `SELECT
     (SELECT count(*)::int FROM profiles) AS profiles,
     (SELECT count(*)::int FROM referrals) AS referrals,
     (SELECT count(*)::int FROM payments) AS payments,
     (SELECT count(*)::int FROM transactions) AS transactions,
     (SELECT count(*)::int FROM withdrawals) AS withdrawals`,
);

await show(
  "all profiles + stats",
  `SELECT p.username, p.email, p.referral_code, p.referred_by IS NOT NULL AS was_referred,
          tp.name AS tier, ps.available_balance, ps.total_earned, ps.referral_count
     FROM profiles p
     JOIN tier_plans tp ON tp.id = p.tier_id
     LEFT JOIN profile_stats ps ON ps.user_id = p.id
    ORDER BY p.created_at`,
);

await show(
  "all payments",
  `SELECT p.id, p.created_at, p.paid_at, p.purpose, p.status, p.amount,
          pr.username, tp.name AS tier
     FROM payments p
     JOIN profiles pr ON pr.id = p.user_id
     LEFT JOIN tier_plans tp ON tp.id = p.tier_id
    ORDER BY p.created_at`,
);

await show(
  "all referrals",
  `SELECT r.id, r.created_at, r.status, r.registration_fee, r.commission_rate, r.commission_amount,
          r.activated_at, rp.username AS referrer, dp.username AS referred
     FROM referrals r
     JOIN profiles rp ON rp.id = r.referrer_id
     JOIN profiles dp ON dp.id = r.referred_id
    ORDER BY r.created_at`,
);

await show(
  "all transactions",
  `SELECT t.id, t.created_at, t.type, t.amount, t.status, t.reference_id,
          pr.username, t.description
     FROM transactions t
     JOIN profiles pr ON pr.id = t.user_id
    ORDER BY t.created_at`,
);

await show(
  "paid registration payments without a commission",
  `SELECT p.id AS payment_id, p.created_at, p.amount, p.status,
          pr.username AS payer,
          r.id AS referral_id, r.status AS referral_status,
          rp.username AS referrer,
          (SELECT count(*) FROM transactions t
            WHERE t.reference_id = r.id AND t.type = 'referral_commission') AS commission_rows
     FROM payments p
     JOIN profiles pr ON pr.id = p.user_id
     JOIN referrals r ON r.referred_id = p.user_id
     JOIN profiles rp ON rp.id = r.referrer_id
    WHERE p.purpose = 'registration'
      AND p.status = 'paid'
      AND (r.status <> 'active'
           OR NOT EXISTS (SELECT 1 FROM transactions t
                           WHERE t.reference_id = r.id AND t.type = 'referral_commission'))
    ORDER BY p.created_at`,
);

process.exit(0);
