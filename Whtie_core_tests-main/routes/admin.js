import express from "express";
import cookieSession from "cookie-session";

import { query, withTransaction } from "../lib/db.js";
import {
  deleteUser,
  getUser,
  sendPasswordRecovery,
  signOutAllSessions,
  updateUserEmail,
  updateUserPassword,
} from "../lib/supabase.js";
import {
  adminEmail,
  recordAudit,
  requireAdmin,
  setAdminFlash,
  takeAdminFlash,
  usingDefaultAdminCredentials,
  validAdminCredentials,
} from "../lib/admin.js";
import {
  alertStatus,
  sendTestAlert,
} from "../lib/notify.js";
import {
  getSiteSettings,
  saveSiteSetting,
  SITE_DEFAULTS,
} from "../lib/settings.js";
import { clientIp, rateLimit, resetRateLimit } from "../lib/rate-limit.js";

const router = express.Router();

const IS_VERCEL = Boolean(process.env.VERCEL);
const SESSION_SECRET =
  process.env.SESSION_SECRET || "white-core-insecure-development-secret";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;
const PAGE_SIZE = 25;

const adminSession = cookieSession({
  name: "wc_admin",
  keys: [`${SESSION_SECRET}:admin`],
  maxAge: 8 * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: "lax",
  secure: IS_VERCEL || process.env.NODE_ENV === "production",
});

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

function money(value) {
  return Number(value || 0).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const dateFormatter = new Intl.DateTimeFormat("en-NG", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Africa/Lagos",
});

function fmt(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dateFormatter.format(date);
}

function requestBaseUrl(req) {
  return `${req.protocol}://${req.get("host")}`;
}

function safeAdminRedirect(value, fallback) {
  return typeof value === "string" &&
    value.startsWith("/admin") &&
    !value.startsWith("//")
    ? value
    : fallback;
}

function isUuid(value) {
  return UUID_PATTERN.test(String(value || ""));
}

function pageNumber(value) {
  const page = Number.parseInt(value, 10);
  return Number.isFinite(page) && page > 0 ? page : 1;
}

function flashAndRedirect(req, res, type, message, path) {
  setAdminFlash(req, type, message);
  return res.redirect(path);
}

function render(req, res, view, locals = {}) {
  res.render(`admin/${view}`, {
    flash: takeAdminFlash(req),
    adminEmail: req.session?.adminEmail || adminEmail(),
    defaultCredentials: usingDefaultAdminCredentials(),
    money,
    fmt,
    ...locals,
  });
}

// ---------------------------------------------------------------------------
// Sign in / out
// ---------------------------------------------------------------------------
router.use("/admin-login", adminSession);

router.get("/admin-login", (req, res) => {
  if (req.session?.admin === true) return res.redirect("/admin");
  res.render("admin-login", {
    error: null,
    email: "",
    next: safeAdminRedirect(req.query.next, "/admin"),
  });
});

router.post(
  "/admin-login",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "").trim();
    const password = String(req.body.password || "");
    const next = safeAdminRedirect(req.body.next, "/admin");
    const ip = clientIp(req);

    const limit = rateLimit({
      key: `admin-login:${ip}`,
      limit: 8,
      windowMs: 15 * 60 * 1000,
    });

    if (!limit.ok) {
      return res.status(429).render("admin-login", {
        error: `Too many attempts. Try again in ${limit.retryAfterSeconds} seconds.`,
        email,
        next,
      });
    }

    if (!validAdminCredentials(email, password)) {
      await recordAudit(req, {
        action: "admin.login_failed",
        details: { email: email.slice(0, 120) },
      });
      return res.status(401).render("admin-login", {
        error: "Incorrect admin email or password.",
        email,
        next,
      });
    }

    resetRateLimit(`admin-login:${ip}`);
    req.session = {
      admin: true,
      adminEmail: adminEmail(),
      loggedInAt: Date.now(),
    };

    await recordAudit(req, { action: "admin.login", details: {} });
    res.redirect(next);
  }),
);

router.post("/admin-logout", adminSession, (req, res) => {
  req.session = null;
  res.redirect("/admin-login");
});

router.use("/admin", adminSession, requireAdmin);

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
router.get(
  "/admin",
  asyncRoute(async (req, res) => {
    const [
      userStats,
      referralStats,
      paymentStats,
      withdrawalStats,
      payoutStats,
      commissionStats,
      teamStats,
      signupSeries,
      recentPayments,
      recentWithdrawals,
      recentAudit,
      alerts,
    ] = await Promise.all([
      query(
        `SELECT count(*)::int AS users,
                count(*) FILTER (WHERE suspended_at IS NOT NULL)::int AS suspended
           FROM public.profiles`,
      ),
      query(
        `SELECT count(*)::int AS active_referrals,
                count(*) FILTER (WHERE status = 'pending')::int AS pending_referrals
           FROM public.referrals`,
      ),
      query(
        `SELECT count(*)::int AS pending_count,
                COALESCE(sum(amount), 0)::numeric(12,2) AS pending_value
           FROM public.payments WHERE status = 'pending'`,
      ),
      query(
        `SELECT count(*)::int AS open_count,
                COALESCE(sum(amount), 0)::numeric(12,2) AS open_value
           FROM public.withdrawals WHERE status IN ('pending', 'approved')`,
      ),
      query(
        `SELECT COALESCE(sum(amount), 0)::numeric(12,2) AS paid_out
           FROM public.withdrawals WHERE status = 'paid'`,
      ),
      query(
        `SELECT COALESCE(sum(amount), 0)::numeric(12,2) AS commissions
           FROM public.transactions
          WHERE type = 'referral_commission' AND status = 'completed'`,
      ),
      query(`SELECT count(*)::int AS teams FROM public.alliances`),
      query(
        `SELECT to_char(d::date, 'Dy') AS label,
                count(p.id)::int AS count
           FROM generate_series(current_date - 6, current_date, interval '1 day') d
           LEFT JOIN public.profiles p ON p.created_at::date = d::date
          GROUP BY d
          ORDER BY d`,
      ),
      query(
        `SELECT p.id, p.user_id, p.amount, p.status, p.purpose, p.created_at,
                pr.username, pr.email, tp.name AS tier_name
           FROM public.payments p
           JOIN public.profiles pr ON pr.id = p.user_id
           LEFT JOIN public.tier_plans tp ON tp.id = p.tier_id
          ORDER BY p.created_at DESC
          LIMIT 8`,
      ),
      query(
        `SELECT w.id, w.user_id, w.amount, w.status, w.requested_at,
                pr.username, w.bank_name
           FROM public.withdrawals w
           JOIN public.profiles pr ON pr.id = w.user_id
          ORDER BY w.requested_at DESC
          LIMIT 8`,
      ),
      query(
        `SELECT id, actor_email, action, entity_type, entity_id, created_at
           FROM public.admin_audit_log
          ORDER BY created_at DESC, id DESC
          LIMIT 8`,
      ),
      alertStatus(),
    ]);

    const signups = signupSeries.rows;
    const signupMax = Math.max(1, ...signups.map((day) => day.count));

    render(req, res, "dashboard", {
      section: "dashboard",
      stats: {
        ...userStats.rows[0],
        ...referralStats.rows[0],
        ...paymentStats.rows[0],
        ...withdrawalStats.rows[0],
        ...payoutStats.rows[0],
        ...commissionStats.rows[0],
        ...teamStats.rows[0],
      },
      signups,
      signupMax,
      recentPayments: recentPayments.rows,
      recentWithdrawals: recentWithdrawals.rows,
      recentAudit: recentAudit.rows,
      alerts,
    });
  }),
);

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------
router.get(
  "/admin/payments",
  asyncRoute(async (req, res) => {
    const status = ["pending", "paid", "failed", "refunded", "all"].includes(
      req.query.status,
    )
      ? req.query.status
      : "pending";
    const q = String(req.query.q || "").trim().slice(0, 80);
    const page = pageNumber(req.query.page);

    const where = [];
    const params = [];
    if (status !== "all") {
      params.push(status);
      where.push(`p.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(pr.username ILIKE $${params.length} OR pr.email ILIKE $${params.length})`,
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const countResult = await query(
      `SELECT count(*)::int AS total
         FROM public.payments p
         JOIN public.profiles pr ON pr.id = p.user_id
         ${whereSql}`,
      params,
    );
    const total = countResult.rows[0]?.total || 0;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const safePage = Math.min(page, pages);

    const { rows } = await query(
      `SELECT p.id, p.amount, p.status, p.purpose, p.provider,
              p.created_at, p.paid_at, p.metadata,
              pr.id AS user_id, pr.username, pr.email,
              tp.name AS tier_name
         FROM public.payments p
         JOIN public.profiles pr ON pr.id = p.user_id
         LEFT JOIN public.tier_plans tp ON tp.id = p.tier_id
         ${whereSql}
        ORDER BY p.created_at DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(safePage - 1) * PAGE_SIZE}`,
      params,
    );

    render(req, res, "payments", {
      section: "payments",
      status,
      q,
      page: safePage,
      pages,
      total,
      payments: rows,
    });
  }),
);

router.post(
  "/admin/payments/:id/confirm",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = safeAdminRedirect(
      req.body.redirect,
      "/admin/payments?status=pending",
    );

    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "That payment was not found.", back);
    }

    try {
      const payment = await query(
        `SELECT p.id, p.amount, p.purpose, pr.username, pr.email
           FROM public.payments p
           JOIN public.profiles pr ON pr.id = p.user_id
          WHERE p.id = $1`,
        [id],
      );

      await withTransaction(async (client) => {
        await client.query(`SELECT public.confirm_payment($1)`, [id]);
      });

      const row = payment.rows[0];
      await recordAudit(req, {
        action: "payment.confirm",
        entityType: "payment",
        entityId: id,
        details: {
          username: row?.username,
          purpose: row?.purpose,
          amount: row?.amount,
        },
      });

      setAdminFlash(req, "success", "Payment confirmed and tier applied.");
    } catch (error) {
      console.error("Admin payment confirmation failed:", error.message);
      setAdminFlash(
        req,
        "error",
        error.message.includes("not pending")
          ? "That payment is no longer pending."
          : "Could not confirm that payment.",
      );
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/payments/:id/cancel",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = safeAdminRedirect(
      req.body.redirect,
      "/admin/payments?status=pending",
    );

    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "That payment was not found.", back);
    }

    try {
      const { rows } = await query(
        `UPDATE public.payments
            SET status = 'failed'
          WHERE id = $1 AND status = 'pending'
          RETURNING id, amount, purpose, user_id`,
        [id],
      );

      if (!rows[0]) {
        setAdminFlash(req, "error", "That payment is no longer pending.");
      } else {
        await recordAudit(req, {
          action: "payment.cancel",
          entityType: "payment",
          entityId: id,
          details: { amount: rows[0].amount, purpose: rows[0].purpose },
        });
        setAdminFlash(req, "success", "Pending payment cancelled.");
      }
    } catch (error) {
      console.error("Admin payment cancellation failed:", error.message);
      setAdminFlash(req, "error", "Could not cancel that payment.");
    }

    res.redirect(back);
  }),
);

// ---------------------------------------------------------------------------
// Withdrawals
// ---------------------------------------------------------------------------
router.get(
  "/admin/withdrawals",
  asyncRoute(async (req, res) => {
    const status = [
      "pending",
      "approved",
      "paid",
      "rejected",
      "cancelled",
      "all",
    ].includes(req.query.status)
      ? req.query.status
      : "open";
    const q = String(req.query.q || "").trim().slice(0, 80);
    const page = pageNumber(req.query.page);

    const where = [];
    const params = [];
    if (status === "open") {
      where.push(`w.status IN ('pending', 'approved')`);
    } else if (status !== "all") {
      params.push(status);
      where.push(`w.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(pr.username ILIKE $${params.length} OR pr.email ILIKE $${params.length})`,
      );
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const countResult = await query(
      `SELECT count(*)::int AS total
         FROM public.withdrawals w
         JOIN public.profiles pr ON pr.id = w.user_id
         ${whereSql}`,
      params,
    );
    const total = countResult.rows[0]?.total || 0;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const safePage = Math.min(page, pages);

    const { rows } = await query(
      `SELECT w.*, pr.username, pr.email
         FROM public.withdrawals w
         JOIN public.profiles pr ON pr.id = w.user_id
         ${whereSql}
        ORDER BY w.requested_at DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(safePage - 1) * PAGE_SIZE}`,
      params,
    );

    render(req, res, "withdrawals", {
      section: "withdrawals",
      status,
      q,
      page: safePage,
      pages,
      total,
      withdrawals: rows,
    });
  }),
);

router.post(
  "/admin/withdrawals/:id/status",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const status = String(req.body.status || "").trim();
    const reason = String(req.body.reason || "").trim().slice(0, 240);
    const back = safeAdminRedirect(
      req.body.redirect,
      "/admin/withdrawals?status=open",
    );

    if (!isUuid(id) || !["approved", "paid", "rejected", "cancelled"].includes(status)) {
      return flashAndRedirect(req, res, "error", "Invalid withdrawal action.", back);
    }

    if ((status === "rejected" || status === "cancelled") && reason.length < 3) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Add a short reason before rejecting or cancelling.",
        back,
      );
    }

    try {
      const before = await query(
        `SELECT w.amount, w.status, pr.username
           FROM public.withdrawals w
           JOIN public.profiles pr ON pr.id = w.user_id
          WHERE w.id = $1`,
        [id],
      );

      await query(
        `SELECT public.set_withdrawal_status($1, $2, $3, NULL)`,
        [id, status, reason || null],
      );

      await recordAudit(req, {
        action: `withdrawal.${status}`,
        entityType: "withdrawal",
        entityId: id,
        details: {
          username: before.rows[0]?.username,
          amount: before.rows[0]?.amount,
          previousStatus: before.rows[0]?.status,
          reason: reason || null,
        },
      });

      setAdminFlash(req, "success", `Withdrawal marked ${status}.`);
    } catch (error) {
      console.error("Admin withdrawal update failed:", error.message);
      setAdminFlash(
        req,
        "error",
        error.message.includes("already final")
          ? "That withdrawal is already final."
          : "Could not update that withdrawal.",
      );
    }

    res.redirect(back);
  }),
);

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
router.get(
  "/admin/users",
  asyncRoute(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 80);
    const tier = String(req.query.tier || "").trim();
    const state = ["active", "suspended"].includes(req.query.state)
      ? req.query.state
      : "all";
    const page = pageNumber(req.query.page);

    const where = [];
    const params = [];
    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(p.username ILIKE $${params.length} OR p.email ILIKE $${params.length} OR p.referral_code ILIKE $${params.length})`,
      );
    }
    if (tier) {
      params.push(tier);
      where.push(`tp.slug = $${params.length}`);
    }
    if (state === "active") where.push(`p.suspended_at IS NULL`);
    if (state === "suspended") where.push(`p.suspended_at IS NOT NULL`);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const countResult = await query(
      `SELECT count(*)::int AS total
         FROM public.profiles p
         JOIN public.tier_plans tp ON tp.id = p.tier_id
         ${whereSql}`,
      params,
    );
    const total = countResult.rows[0]?.total || 0;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const safePage = Math.min(page, pages);

    const { rows } = await query(
      `SELECT p.id, p.username, p.full_name, p.email, p.created_at,
              p.suspended_at, p.referral_code,
              tp.slug AS tier_slug, tp.name AS tier_name,
              COALESCE(ps.available_balance, 0) AS available_balance,
              COALESCE(ps.total_earned, 0) AS total_earned,
              COALESCE(ps.referral_count, 0) AS referral_count,
              a.name AS alliance_name
         FROM public.profiles p
         JOIN public.tier_plans tp ON tp.id = p.tier_id
         LEFT JOIN public.profile_stats ps ON ps.user_id = p.id
         LEFT JOIN public.alliances a ON a.id = p.alliance_id
         ${whereSql}
        ORDER BY p.created_at DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(safePage - 1) * PAGE_SIZE}`,
      params,
    );

    const tiers = await query(
      `SELECT slug, name FROM public.tier_plans ORDER BY sort_order`,
    );

    render(req, res, "users", {
      section: "users",
      q,
      tier,
      state,
      page: safePage,
      pages,
      total,
      users: rows,
      tiers: tiers.rows,
    });
  }),
);

router.get(
  "/admin/users/:id",
  asyncRoute(async (req, res, next) => {
    const id = String(req.params.id || "");
    if (!isUuid(id)) return next();

    const profileResult = await query(
      `SELECT p.*, tp.slug AS tier_slug, tp.name AS tier_name,
              tp.commission_rate, tp.registration_fee,
              COALESCE(ps.available_balance, 0) AS available_balance,
              COALESCE(ps.total_earned, 0) AS total_earned,
              COALESCE(ps.pending_withdrawals, 0) AS pending_withdrawals,
              COALESCE(ps.referral_count, 0) AS referral_count,
              a.name AS alliance_name, a.id AS alliance_id,
              r.username AS referred_by_username,
              public.user_total_xp(p.id)::int AS xp
         FROM public.profiles p
         JOIN public.tier_plans tp ON tp.id = p.tier_id
         LEFT JOIN public.profile_stats ps ON ps.user_id = p.id
         LEFT JOIN public.alliances a ON a.id = p.alliance_id
         LEFT JOIN public.profiles r ON r.id = p.referred_by
        WHERE p.id = $1`,
      [id],
    );

    const profile = profileResult.rows[0];
    if (!profile) return next();

    const [
      authUser,
      referrals,
      payments,
      withdrawals,
      transactions,
      missions,
      checkins,
      audit,
      tiers,
    ] = await Promise.all([
      getUser(id).catch((error) => {
        console.error("Could not load auth user:", error.message);
        return null;
      }),
      query(
        `SELECT r.id, r.referred_id, r.status, r.registration_fee, r.commission_amount,
                r.commission_rate, r.created_at, r.activated_at,
                p.username, p.email
           FROM public.referrals r
           JOIN public.profiles p ON p.id = r.referred_id
          WHERE r.referrer_id = $1
          ORDER BY r.created_at DESC
          LIMIT 50`,
        [id],
      ),
      query(
        `SELECT p.id, p.amount, p.status, p.purpose, p.created_at, p.paid_at,
                tp.name AS tier_name
           FROM public.payments p
           LEFT JOIN public.tier_plans tp ON tp.id = p.tier_id
          WHERE p.user_id = $1
          ORDER BY p.created_at DESC
          LIMIT 50`,
        [id],
      ),
      query(
        `SELECT id, amount, status, bank_name, account_number, account_name,
                rejection_reason, requested_at, processed_at
           FROM public.withdrawals
          WHERE user_id = $1
          ORDER BY requested_at DESC
          LIMIT 50`,
        [id],
      ),
      query(
        `SELECT id, type, amount, status, description, created_at
           FROM public.transactions
          WHERE user_id = $1
          ORDER BY created_at DESC
          LIMIT 50`,
        [id],
      ),
      query(
        `SELECT m.title, m.cadence, um.period_key, um.progress, um.claimed_at
           FROM public.user_missions um
           JOIN public.missions m ON m.id = um.mission_id
          WHERE um.user_id = $1
          ORDER BY um.updated_at DESC
          LIMIT 30`,
        [id],
      ),
      query(
        `SELECT count(*)::int AS total,
                COALESCE(max(streak), 0)::int AS longest,
                max(check_in_date) AS last_check_in
           FROM public.check_ins WHERE user_id = $1`,
        [id],
      ),
      query(
        `SELECT id, actor_email, action, entity_type, entity_id, details, created_at
           FROM public.admin_audit_log
          WHERE entity_type = 'user' AND entity_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT 30`,
        [id],
      ),
      query(`SELECT id, name, slug FROM public.tier_plans ORDER BY sort_order`),
    ]);

    render(req, res, "user-detail", {
      section: "users",
      profile,
      authUser,
      referrals: referrals.rows,
      payments: payments.rows,
      withdrawals: withdrawals.rows,
      transactions: transactions.rows,
      missions: missions.rows,
      checkins: checkins.rows[0],
      audit: audit.rows,
      tiers: tiers.rows,
      redirectTo: `/admin/users/${id}`,
    });
  }),
);

router.post(
  "/admin/users/:id/profile",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/users/${id}`;
    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "User not found.", "/admin/users");
    }

    const username = String(req.body.username || "").trim();
    const fullName = String(req.body.fullName || "").trim().slice(0, 80);
    const email = String(req.body.email || "").trim().slice(0, 160);
    const phone = String(req.body.phone || "").trim().slice(0, 40);
    const tierId = String(req.body.tierId || "").trim();
    const bankName = String(req.body.bankName || "").trim().slice(0, 80);
    const accountNumber = String(req.body.accountNumber || "").trim().slice(0, 40);
    const accountName = String(req.body.accountName || "").trim().slice(0, 80);

    if (!USERNAME_PATTERN.test(username)) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Username must be 3–20 characters and use letters, numbers or underscores only.",
        back,
      );
    }
    if (!email.includes("@") || email.length < 5) {
      return flashAndRedirect(req, res, "error", "Enter a valid email address.", back);
    }
    if (!/^\d+$/.test(tierId)) {
      return flashAndRedirect(req, res, "error", "Choose a valid tier.", back);
    }

    try {
      const current = await query(
        `SELECT id, username, email, tier_id FROM public.profiles WHERE id = $1`,
        [id],
      );
      if (!current.rows[0]) throw new Error("User not found.");

      const tier = await query(`SELECT id, name FROM public.tier_plans WHERE id = $1`, [
        Number(tierId),
      ]);
      if (!tier.rows[0]) throw new Error("Choose a valid tier.");

      if (email.toLowerCase() !== String(current.rows[0].email || "").toLowerCase()) {
        await updateUserEmail(id, email);
      }

      await query(
        `UPDATE public.profiles
            SET username = $1,
                full_name = $2,
                email = $3,
                phone = $4,
                tier_id = $5,
                payout_bank_name = $6,
                payout_account_number = $7,
                payout_account_name = $8
          WHERE id = $9`,
        [
          username,
          fullName || null,
          email,
          phone || null,
          Number(tierId),
          bankName || null,
          accountNumber || null,
          accountName || null,
          id,
        ],
      );

      await recordAudit(req, {
        action: "user.update",
        entityType: "user",
        entityId: id,
        details: {
          previousUsername: current.rows[0].username,
          username,
          email,
          tier: tier.rows[0].name,
          account: accountNumber ? `••••${accountNumber.slice(-4)}` : null,
        },
      });

      setAdminFlash(req, "success", "User details updated.");
    } catch (error) {
      console.error("Admin user update failed:", error.message);
      const message =
        error.code === "23505"
          ? "That username or email is already in use."
          : error.message === "Choose a valid tier."
            ? error.message
            : "Could not update that user. No profile changes were saved.";
      setAdminFlash(req, "error", message);
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/users/:id/balance",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/users/${id}`;
    const direction = req.body.direction === "debit" ? "debit" : "credit";
    const amount = Math.abs(Number(req.body.amount));
    const reason = String(req.body.reason || "").trim().slice(0, 140);

    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "User not found.", "/admin/users");
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
      return flashAndRedirect(req, res, "error", "Enter a valid adjustment amount.", back);
    }
    if (reason.length < 3) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Add a short reason for the balance adjustment.",
        back,
      );
    }

    const delta = direction === "debit" ? -amount : amount;

    try {
      const result = await withTransaction(async (client) => {
        await client.query(`SELECT 1 FROM public.profiles WHERE id = $1 FOR UPDATE`, [
          id,
        ]);

        const balance = await client.query(
          `SELECT COALESCE(sum(amount) FILTER (
                    WHERE status IN ('completed', 'pending')
                  ), 0)::numeric(12,2) AS available
             FROM public.transactions
            WHERE user_id = $1`,
          [id],
        );
        const available = Number(balance.rows[0]?.available || 0);
        const next = Math.round((available + delta) * 100) / 100;

        if (next < 0) {
          throw new Error("That debit is larger than the available balance.");
        }

        await client.query(
          `INSERT INTO public.transactions
             (user_id, type, amount, status, description)
           VALUES ($1, 'adjustment', $2, 'completed', $3)`,
          [id, delta, `Admin ${direction}: ${reason}`],
        );

        return { previous: available, next };
      });

      await recordAudit(req, {
        action: "user.balance_adjustment",
        entityType: "user",
        entityId: id,
        details: {
          direction,
          amount: amount.toFixed(2),
          reason,
          previousBalance: result.previous.toFixed(2),
          newBalance: result.next.toFixed(2),
        },
      });

      setAdminFlash(
        req,
        "success",
        `Balance ${direction === "credit" ? "credited" : "debited"} by ₦${money(amount)}. New available balance: ₦${money(result.next)}.`,
      );
    } catch (error) {
      console.error("Admin balance adjustment failed:", error.message);
      setAdminFlash(req, "error", error.message);
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/users/:id/password",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/users/${id}`;
    const password = String(req.body.newPassword || "");

    if (!isUuid(id) || password.length < 8) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "The new password must be at least 8 characters.",
        isUuid(id) ? back : "/admin/users",
      );
    }

    try {
      await updateUserPassword(id, password);
      await query(
        `UPDATE public.profiles SET session_version = session_version + 1 WHERE id = $1`,
        [id],
      );
      await signOutAllSessions(id).catch((error) => {
        console.error("Could not revoke user sessions:", error.message);
      });
      await recordAudit(req, {
        action: "user.password_reset",
        entityType: "user",
        entityId: id,
        details: {},
      });
      setAdminFlash(req, "success", "Password reset and existing sessions revoked.");
    } catch (error) {
      console.error("Admin password reset failed:", error.message);
      setAdminFlash(req, "error", "Could not reset that password.");
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/users/:id/send-reset",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/users/${id}`;
    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "User not found.", "/admin/users");
    }

    try {
      const { rows } = await query(`SELECT email FROM public.profiles WHERE id = $1`, [
        id,
      ]);
      if (!rows[0]?.email) throw new Error("That user has no email address.");
      await sendPasswordRecovery(
        rows[0].email,
        `${requestBaseUrl(req)}/reset-password`,
      );
      await recordAudit(req, {
        action: "user.password_email",
        entityType: "user",
        entityId: id,
        details: { email: rows[0].email },
      });
      setAdminFlash(req, "success", "Password reset email requested.");
    } catch (error) {
      console.error("Admin password email failed:", error.message);
      setAdminFlash(
        req,
        "error",
        "Could not send that reset email. Check Supabase email/SMTP settings.",
      );
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/users/:id/suspend",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/users/${id}`;
    const suspend = req.body.action === "suspend";
    const reason = String(req.body.reason || "").trim().slice(0, 200);

    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "User not found.", "/admin/users");
    }
    if (suspend && reason.length < 3) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Add a reason before suspending an account.",
        back,
      );
    }

    try {
      const { rows } = await query(
        `UPDATE public.profiles
            SET suspended_at = CASE WHEN $2 THEN now() ELSE NULL END,
                suspension_reason = CASE WHEN $2 THEN $3 ELSE NULL END
          WHERE id = $1
          RETURNING username, email`,
        [id, suspend, reason || null],
      );
      if (!rows[0]) throw new Error("User not found.");

      await recordAudit(req, {
        action: suspend ? "user.suspend" : "user.unsuspend",
        entityType: "user",
        entityId: id,
        details: { username: rows[0].username, reason: reason || null },
      });

      setAdminFlash(req, "success", suspend ? "Account suspended." : "Account restored.");
    } catch (error) {
      console.error("Admin suspension update failed:", error.message);
      setAdminFlash(req, "error", "Could not update that account.");
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/users/:id/delete",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const confirmation = String(req.body.confirmation || "").trim();

    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "User not found.", "/admin/users");
    }

    try {
      const { rows } = await query(
        `SELECT username, email FROM public.profiles WHERE id = $1`,
        [id],
      );
      if (!rows[0]) throw new Error("User not found.");
      if (confirmation.toLowerCase() !== rows[0].username.toLowerCase()) {
        return flashAndRedirect(
          req,
          res,
          "error",
          "Type the username exactly to delete this account.",
          `/admin/users/${id}`,
        );
      }

      await recordAudit(req, {
        action: "user.delete",
        entityType: "user",
        entityId: id,
        details: { username: rows[0].username, email: rows[0].email },
      });
      await deleteUser(id);
      setAdminFlash(req, "success", "User deleted.");
      return res.redirect("/admin/users");
    } catch (error) {
      console.error("Admin user deletion failed:", error.message);
      setAdminFlash(req, "error", "Could not delete that user.");
      return res.redirect(`/admin/users/${id}`);
    }
  }),
);

// ---------------------------------------------------------------------------
// Alliances
// ---------------------------------------------------------------------------
router.get(
  "/admin/alliances",
  asyncRoute(async (req, res) => {
    const [{ rows }, stats] = await Promise.all([
      query(
        `SELECT a.*, owner.username AS owner_username,
                (SELECT count(*)::int FROM public.profiles p WHERE p.alliance_id = a.id) AS member_count,
                (SELECT count(*)::int FROM public.referrals r
                   JOIN public.profiles p ON p.id = r.referrer_id
                  WHERE p.alliance_id = a.id AND r.status = 'active') AS referral_count
           FROM public.alliances a
           LEFT JOIN public.profiles owner ON owner.id = a.owner_id
          ORDER BY member_count DESC, a.created_at DESC`,
      ),
      query(
        `SELECT (SELECT count(*)::int FROM public.alliances) AS teams,
                (SELECT count(*)::int FROM public.profiles WHERE alliance_id IS NOT NULL) AS members`,
      ),
    ]);

    render(req, res, "alliances", {
      section: "alliances",
      alliances: rows,
      stats: stats.rows[0],
    });
  }),
);

router.get(
  "/admin/alliances/:id",
  asyncRoute(async (req, res, next) => {
    const id = String(req.params.id || "");
    if (!isUuid(id)) return next();

    const teamResult = await query(
      `SELECT a.*, owner.username AS owner_username
         FROM public.alliances a
         LEFT JOIN public.profiles owner ON owner.id = a.owner_id
        WHERE a.id = $1`,
      [id],
    );
    const team = teamResult.rows[0];
    if (!team) return next();

    const members = await query(
      `SELECT p.id, p.username, p.email, p.alliance_joined_at, p.suspended_at,
              tp.name AS tier_name,
              COALESCE(ps.referral_count, 0) AS referral_count,
              COALESCE(ps.total_earned, 0) AS total_earned
         FROM public.profiles p
         JOIN public.tier_plans tp ON tp.id = p.tier_id
         LEFT JOIN public.profile_stats ps ON ps.user_id = p.id
        WHERE p.alliance_id = $1
        ORDER BY (p.id = $2) DESC, p.alliance_joined_at NULLS LAST, p.created_at`,
      [id, team.owner_id],
    );

    render(req, res, "alliance-detail", {
      section: "alliances",
      team,
      members: members.rows,
    });
  }),
);

router.post(
  "/admin/alliances/:id",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const back = `/admin/alliances/${id}`;
    const name = String(req.body.name || "").trim().slice(0, 40);
    const description = String(req.body.description || "").trim().slice(0, 160);
    const emblem = String(req.body.emblem || "").trim().slice(0, 8);
    const ownerId = String(req.body.ownerId || "").trim();

    if (!isUuid(id) || name.length < 3) {
      return flashAndRedirect(req, res, "error", "Enter a team name of 3–40 characters.", back);
    }

    try {
      if (ownerId && isUuid(ownerId)) {
        const member = await query(
          `SELECT 1 FROM public.profiles WHERE id = $1 AND alliance_id = $2`,
          [ownerId, id],
        );
        if (!member.rowCount) throw new Error("The owner must be a team member.");
      }

      await query(
        `UPDATE public.alliances
            SET name = $1,
                description = $2,
                emblem = $3,
                owner_id = COALESCE($4::uuid, owner_id)
          WHERE id = $5`,
        [name, description, emblem || "⚔️", ownerId || null, id],
      );

      await recordAudit(req, {
        action: "alliance.update",
        entityType: "alliance",
        entityId: id,
        details: { name, emblem, ownerId: ownerId || null },
      });
      setAdminFlash(req, "success", "Team updated.");
    } catch (error) {
      console.error("Admin team update failed:", error.message);
      setAdminFlash(req, "error", error.message);
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/alliances/:id/remove-member",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    const memberId = String(req.body.memberId || "");
    const back = `/admin/alliances/${id}`;

    if (!isUuid(id) || !isUuid(memberId)) {
      return flashAndRedirect(req, res, "error", "Team member not found.", back);
    }

    try {
      await withTransaction(async (client) => {
        const team = await client.query(
          `SELECT owner_id FROM public.alliances WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!team.rows[0]) throw new Error("Team not found.");

        const removed = await client.query(
          `UPDATE public.profiles
              SET alliance_id = NULL, alliance_joined_at = NULL
            WHERE id = $1 AND alliance_id = $2
            RETURNING username`,
          [memberId, id],
        );
        if (!removed.rowCount) throw new Error("That user is not in this team.");

        if (team.rows[0].owner_id === memberId) {
          const next = await client.query(
            `SELECT id FROM public.profiles
              WHERE alliance_id = $1
              ORDER BY alliance_joined_at NULLS LAST, created_at
              LIMIT 1`,
            [id],
          );
          await client.query(
            `UPDATE public.alliances SET owner_id = $1 WHERE id = $2`,
            [next.rows[0]?.id || null, id],
          );
        }

        await recordAudit(req, {
          action: "alliance.remove_member",
          entityType: "alliance",
          entityId: id,
          details: { memberId, username: removed.rows[0].username },
        });
      });
      setAdminFlash(req, "success", "Member removed from the team.");
    } catch (error) {
      console.error("Admin team member removal failed:", error.message);
      setAdminFlash(req, "error", error.message);
    }

    res.redirect(back);
  }),
);

router.post(
  "/admin/alliances/:id/delete",
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || "");
    if (!isUuid(id)) {
      return flashAndRedirect(req, res, "error", "Team not found.", "/admin/alliances");
    }

    try {
      const team = await query(`SELECT name FROM public.alliances WHERE id = $1`, [id]);
      if (!team.rows[0]) throw new Error("Team not found.");

      await withTransaction(async (client) => {
        await client.query(
          `UPDATE public.profiles
              SET alliance_id = NULL, alliance_joined_at = NULL
            WHERE alliance_id = $1`,
          [id],
        );
        await client.query(`DELETE FROM public.alliances WHERE id = $1`, [id]);
      });

      await recordAudit(req, {
        action: "alliance.delete",
        entityType: "alliance",
        entityId: id,
        details: { name: team.rows[0].name },
      });
      setAdminFlash(req, "success", "Team deleted and members detached.");
    } catch (error) {
      console.error("Admin team deletion failed:", error.message);
      setAdminFlash(req, "error", error.message);
    }

    res.redirect("/admin/alliances");
  }),
);

// ---------------------------------------------------------------------------
// Tier plans
// ---------------------------------------------------------------------------
router.get(
  "/admin/tiers",
  asyncRoute(async (req, res) => {
    const { rows } = await query(
      `SELECT tp.*,
              (SELECT count(*)::int FROM public.profiles p WHERE p.tier_id = tp.id) AS user_count
         FROM public.tier_plans tp
        ORDER BY tp.sort_order, tp.id`,
    );
    render(req, res, "tiers", { section: "tiers", tiers: rows });
  }),
);

router.post(
  "/admin/tiers/:id",
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const name = String(req.body.name || "").trim().slice(0, 40);
    const fee = Number(req.body.registrationFee);
    const ratePercent = Number(req.body.commissionPercent);
    const sortOrder = Number.parseInt(req.body.sortOrder, 10);
    const active = req.body.isActive === "on" || req.body.isActive === "true";

    if (!Number.isFinite(id) || !name) {
      return flashAndRedirect(req, res, "error", "Enter a tier name.", "/admin/tiers");
    }
    if (!Number.isFinite(fee) || fee < 0) {
      return flashAndRedirect(req, res, "error", "Enter a valid registration fee.", "/admin/tiers");
    }
    if (!Number.isFinite(ratePercent) || ratePercent <= 0 || ratePercent > 100) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Commission must be between 0 and 100 percent.",
        "/admin/tiers",
      );
    }

    try {
      const { rows } = await query(
        `UPDATE public.tier_plans
            SET name = $1,
                registration_fee = $2,
                commission_rate = $3,
                sort_order = $4,
                is_active = $5
          WHERE id = $6
          RETURNING slug`,
        [
          name,
          fee.toFixed(2),
          (ratePercent / 100).toFixed(4),
          Number.isFinite(sortOrder) ? sortOrder : 0,
          active,
          id,
        ],
      );
      if (!rows[0]) throw new Error("Tier not found.");

      await recordAudit(req, {
        action: "tier.update",
        entityType: "tier",
        entityId: id,
        details: {
          slug: rows[0].slug,
          name,
          fee: fee.toFixed(2),
          commissionPercent: ratePercent,
          active,
        },
      });
      setAdminFlash(req, "success", "Tier plan updated.");
    } catch (error) {
      console.error("Admin tier update failed:", error.message);
      setAdminFlash(req, "error", "Could not update that tier.");
    }

    res.redirect("/admin/tiers");
  }),
);

// ---------------------------------------------------------------------------
// Site settings
// ---------------------------------------------------------------------------
router.get(
  "/admin/site",
  asyncRoute(async (req, res) => {
    const settings = await getSiteSettings({ force: true });
    const alerts = await alertStatus();
    render(req, res, "site", {
      section: "site",
      settings,
      alerts,
      defaults: SITE_DEFAULTS,
    });
  }),
);

router.post(
  "/admin/site/announcement",
  asyncRoute(async (req, res) => {
    const message = String(req.body.message || "").trim().slice(0, 280);
    const tone = ["info", "success", "warning"].includes(req.body.tone)
      ? req.body.tone
      : "info";
    const enabled = req.body.enabled === "on" && message.length > 0;

    await saveSiteSetting("announcement", { enabled, message, tone });
    await recordAudit(req, {
      action: "site.announcement",
      entityType: "site",
      entityId: "announcement",
      details: { enabled, tone },
    });
    flashAndRedirect(req, res, "success", "Announcement updated.", "/admin/site");
  }),
);

router.post(
  "/admin/site/hero",
  asyncRoute(async (req, res) => {
    const badge = String(req.body.badge || "").trim().slice(0, 40);
    const headline = String(req.body.headline || "").trim().slice(0, 120);
    const tagline = String(req.body.tagline || "").trim().slice(0, 120);

    if (!headline) {
      return flashAndRedirect(req, res, "error", "Enter a hero headline.", "/admin/site");
    }

    await saveSiteSetting("hero", {
      badge: badge || SITE_DEFAULTS.hero.badge,
      headline,
      tagline: tagline || SITE_DEFAULTS.hero.tagline,
    });
    await recordAudit(req, {
      action: "site.hero",
      entityType: "site",
      entityId: "hero",
      details: { headline },
    });
    flashAndRedirect(req, res, "success", "Homepage hero updated.", "/admin/site");
  }),
);

router.post(
  "/admin/site/support",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "").trim().slice(0, 160);
    const whatsapp = String(req.body.whatsapp || "").trim().slice(0, 40);

    if (email && (!email.includes("@") || email.length < 5)) {
      return flashAndRedirect(req, res, "error", "Enter a valid support email.", "/admin/site");
    }

    await saveSiteSetting("support", { email, whatsapp });
    await recordAudit(req, {
      action: "site.support",
      entityType: "site",
      entityId: "support",
      details: { email, whatsapp },
    });
    flashAndRedirect(req, res, "success", "Support contacts updated.", "/admin/site");
  }),
);

router.post(
  "/admin/site/registration",
  asyncRoute(async (req, res) => {
    const open = req.body.open === "on";
    const closedMessage = String(req.body.closedMessage || "")
      .trim()
      .slice(0, 280);

    await saveSiteSetting("registration", {
      open,
      closed_message:
        closedMessage || SITE_DEFAULTS.registration.closed_message,
    });
    await recordAudit(req, {
      action: "site.registration",
      entityType: "site",
      entityId: "registration",
      details: { open },
    });
    flashAndRedirect(
      req,
      res,
      "success",
      open ? "Registration is open." : "Registration is closed.",
      "/admin/site",
    );
  }),
);

router.post(
  "/admin/site/withdrawal",
  asyncRoute(async (req, res) => {
    const minimum = Number(req.body.minimum);

    if (!Number.isFinite(minimum) || minimum < 100 || minimum > 10_000_000) {
      return flashAndRedirect(
        req,
        res,
        "error",
        "Withdrawal minimum must be between ₦100 and ₦10,000,000.",
        "/admin/site",
      );
    }

    await saveSiteSetting("withdrawal", { minimum });
    await recordAudit(req, {
      action: "site.withdrawal",
      entityType: "site",
      entityId: "withdrawal",
      details: { minimum },
    });
    flashAndRedirect(req, res, "success", "Withdrawal minimum updated.", "/admin/site");
  }),
);

router.post(
  "/admin/site/alerts",
  asyncRoute(async (req, res) => {
    const settings = await getSiteSettings({ force: true });
    const next = { ...settings.alerts };

    if (req.body.clearTelegram === "on") {
      next.telegram_bot_token = "";
      next.telegram_chat_id = "";
    } else {
      const token = String(req.body.telegramBotToken || "").trim();
      const chatId = String(req.body.telegramChatId || "").trim();
      if (token) next.telegram_bot_token = token.slice(0, 200);
      if (chatId) next.telegram_chat_id = chatId.slice(0, 100);
    }

    if (req.body.clearEmail === "on") {
      next.alert_email = "";
      next.resend_api_key = "";
    } else {
      const alertEmail = String(req.body.alertEmail || "").trim();
      const resendKey = String(req.body.resendApiKey || "").trim();
      const alertFrom = String(req.body.alertFrom || "").trim().slice(0, 160);
      if (alertEmail) {
        if (!alertEmail.includes("@")) {
          return flashAndRedirect(req, res, "error", "Enter a valid alert email.", "/admin/site");
        }
        next.alert_email = alertEmail.slice(0, 160);
      }
      if (resendKey) next.resend_api_key = resendKey.slice(0, 200);
      if (alertFrom) next.alert_from = alertFrom;
    }

    await saveSiteSetting("alerts", next);
    await recordAudit(req, {
      action: "site.alerts",
      entityType: "site",
      entityId: "alerts",
      details: {
        telegramConfigured: Boolean(next.telegram_bot_token && next.telegram_chat_id),
        emailConfigured: Boolean(next.alert_email && next.resend_api_key),
      },
    });
    flashAndRedirect(req, res, "success", "Alert settings saved.", "/admin/site");
  }),
);

router.post(
  "/admin/alerts/test",
  asyncRoute(async (req, res) => {
    const results = await sendTestAlert();
    const sent = results.filter((result) => result.sent).map((result) => result.channel);
    const failed = results.filter((result) => !result.sent);

    if (sent.length) {
      setAdminFlash(
        req,
        "success",
        `Test alert sent via ${sent.join(" and ")}.`,
      );
    } else {
      const reason = failed
        .map((result) => `${result.channel}: ${result.reason || "not configured"}`)
        .join("; ");
      setAdminFlash(req, "error", `No alert was sent (${reason}).`);
    }

    await recordAudit(req, {
      action: "alerts.test",
      entityType: "site",
      entityId: "alerts",
      details: { sent },
    });
    res.redirect("/admin/site");
  }),
);

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------
router.get(
  "/admin/audit",
  asyncRoute(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 80);
    const action = String(req.query.action || "").trim().slice(0, 60);
    const page = pageNumber(req.query.page);

    const where = [];
    const params = [];
    if (q) {
      params.push(`%${q}%`);
      where.push(
        `(actor_email ILIKE $${params.length} OR entity_id ILIKE $${params.length} OR details::text ILIKE $${params.length})`,
      );
    }
    if (action) {
      params.push(`${action}%`);
      where.push(`action ILIKE $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const countResult = await query(
      `SELECT count(*)::int AS total FROM public.admin_audit_log ${whereSql}`,
      params,
    );
    const total = countResult.rows[0]?.total || 0;
    const pages = Math.max(1, Math.ceil(total / 50));
    const safePage = Math.min(page, pages);

    const { rows } = await query(
      `SELECT * FROM public.admin_audit_log
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT 50 OFFSET ${(safePage - 1) * 50}`,
      params,
    );

    render(req, res, "audit", {
      section: "audit",
      q,
      action,
      page: safePage,
      pages,
      total,
      entries: rows,
    });
  }),
);

export default router;
