import { getPool, query } from "./lib/db.js";

const fnSql = `
CREATE OR REPLACE FUNCTION public.apply_paid_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_referral_id uuid;
  v_referrer_id uuid;
  v_commission_rate numeric(5,4);
  v_commission numeric(12,2);
begin
  if new.status <> 'paid' then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if old.status = 'paid' then
      return new;
    end if;
  end if;

  if new.paid_at is null then
    update public.payments set paid_at = now() where id = new.id;
  end if;

  if new.tier_id is not null then
    update public.profiles
      set tier_id = new.tier_id
      where id = new.user_id;
  end if;

  if new.purpose = 'registration' then
    select r.id, r.referrer_id
      into v_referral_id, v_referrer_id
      from public.referrals r
      where r.referred_id = new.user_id
        and r.status = 'pending'
      for update;

    if found then
      select tp.commission_rate
        into v_commission_rate
        from public.profiles p
        join public.tier_plans tp on tp.id = p.tier_id
        where p.id = v_referrer_id;

      update public.referrals
        set status = 'active',
            tier_id = new.tier_id,
            registration_fee = new.amount,
            commission_rate = v_commission_rate,
            activated_at = now()
        where id = v_referral_id;

      v_commission := round(new.amount * coalesce(v_commission_rate, 0), 2);

      if v_commission > 0 then
        insert into public.transactions (
          user_id, type, amount, status, reference_id, description
        ) values (
          v_referrer_id, 'referral_commission', v_commission, 'completed',
          v_referral_id, 'Referral commission'
        )
        on conflict (reference_id) where type = 'referral_commission' and status <> 'failed'
        do nothing;
      end if;
    end if;
  end if;

  return new;
end;
$function$;
`;

await query(fnSql);

await query(`DROP TRIGGER IF EXISTS on_payment_paid_update ON public.payments`);
await query(`
  CREATE TRIGGER on_payment_paid_update
  AFTER UPDATE OF status ON public.payments
  FOR EACH ROW
  WHEN (new.status = 'paid' AND old.status IS DISTINCT FROM 'paid')
  EXECUTE FUNCTION public.apply_paid_payment();
`);

await query(`DROP TRIGGER IF EXISTS on_payment_paid_insert ON public.payments`);
await query(`
  CREATE TRIGGER on_payment_paid_insert
  AFTER INSERT ON public.payments
  FOR EACH ROW
  WHEN (new.status = 'paid')
  EXECUTE FUNCTION public.apply_paid_payment();
`);

console.log("trigger function and triggers created.");

const triggers = await query(
  `SELECT t.tgname, p.proname AS function_name
     FROM pg_trigger t
     JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'public.payments'::regclass AND NOT t.tgisinternal
    ORDER BY t.tgname`,
);
console.log("triggers on payments:", triggers.rows);

// --- Transactional test 1: confirm_payment path still works, no duplicates ---
const testPending = "877729ce-e577-44f1-9b68-b6689d18ba3f"; // Jayjaygraphix, pending
const client = await getPool().connect();
try {
  await client.query("BEGIN");
  await client.query(`SELECT public.confirm_payment($1)`, [testPending]);
  const res = await client.query(
    `SELECT r.status, r.commission_amount,
            (SELECT count(*)::int FROM public.transactions t
              WHERE t.reference_id = r.id AND t.type = 'referral_commission') AS tx
       FROM public.referrals r
       JOIN public.payments p ON p.user_id = r.referred_id
      WHERE p.id = $1`,
    [testPending],
  );
  console.log("confirm_payment test (will roll back):", res.rows[0]);
  if (res.rows[0]?.status !== "active" || res.rows[0]?.tx !== 1) {
    throw new Error("confirm_payment test failed");
  }
} finally {
  await client.query("ROLLBACK");
  client.release();
}
console.log("confirm_payment path OK (rolled back).");

// --- Transactional test 2: manual status flip triggers the same logic ---
const testPending2 = "f890a628-c8e0-4115-868d-ab23faa27608"; // Jayjohnson, pending
const client2 = await getPool().connect();
try {
  await client2.query("BEGIN");
  await client2.query(`UPDATE public.payments SET status = 'paid' WHERE id = $1`, [testPending2]);
  const res = await client2.query(
    `SELECT r.status, r.commission_amount, p.paid_at IS NOT NULL AS has_paid_at,
            (SELECT count(*)::int FROM public.transactions t
              WHERE t.reference_id = r.id AND t.type = 'referral_commission') AS tx
       FROM public.referrals r
       JOIN public.payments p ON p.user_id = r.referred_id
      WHERE p.id = $1`,
    [testPending2],
  );
  console.log("manual paid test (will roll back):", res.rows[0]);
  if (res.rows[0]?.status !== "active" || res.rows[0]?.tx !== 1 || !res.rows[0]?.has_paid_at) {
    throw new Error("manual paid trigger test failed");
  }
} finally {
  await client2.query("ROLLBACK");
  client2.release();
}
console.log("manual status change path OK (rolled back).");

// --- Repair the two paid-but-not-credited registrations ---
const brokenIds = [
  "4eecf2dc-8ca6-4859-ba38-981a4a03fe2a", // Merlin
  "a677e583-9a16-4f18-a9cf-96ec06e443c3", // Tests1
];

const repairer = await getPool().connect();
try {
  await repairer.query("BEGIN");
  await repairer.query(
    `UPDATE public.payments SET status = 'pending' WHERE id = ANY($1::uuid[])`,
    [brokenIds],
  );
  await repairer.query(
    `UPDATE public.payments SET status = 'paid' WHERE id = ANY($1::uuid[])`,
    [brokenIds],
  );
  await repairer.query("COMMIT");
  console.log("repaired payments:", brokenIds);
} catch (error) {
  await repairer.query("ROLLBACK");
  throw error;
} finally {
  repairer.release();
}

// --- Verify final state ---
const payments = await query(
  `SELECT p.id, p.status, p.paid_at, p.amount, pr.username
     FROM public.payments p JOIN public.profiles pr ON pr.id = p.user_id
    ORDER BY p.created_at`,
);
console.log("payments:");
console.table(payments.rows);

const referrals = await query(
  `SELECT r.status, r.registration_fee, r.commission_rate, r.commission_amount,
          r.activated_at, rp.username AS referrer, dp.username AS referred
     FROM public.referrals r
     JOIN public.profiles rp ON rp.id = r.referrer_id
     JOIN public.profiles dp ON dp.id = r.referred_id
    ORDER BY r.created_at`,
);
console.log("referrals:");
console.table(referrals.rows);

const tx = await query(
  `SELECT t.type, t.amount, t.status, pr.username
     FROM public.transactions t JOIN public.profiles pr ON pr.id = t.user_id
    ORDER BY t.created_at`,
);
console.log("transactions:");
console.table(tx.rows);

const stats = await query(
  `SELECT p.username, ps.available_balance, ps.total_earned, ps.referral_count
     FROM public.profiles p LEFT JOIN public.profile_stats ps ON ps.user_id = p.id
    ORDER BY p.created_at`,
);
console.log("profile_stats:");
console.table(stats.rows);

process.exit(0);
