import express from "express";
import cookieSession from "cookie-session";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { query, withTransaction } from "./lib/db.js";
import {
  createUser,
  signInWithPassword,
  updateUserPassword,
  deleteUser,
  requestPasswordReset,
} from "./lib/supabase.js";

const app = express();

const IS_VERCEL = Boolean(process.env.VERCEL);
const WITHDRAWAL_MIN = Number(process.env.WITHDRAWAL_MIN ?? 4000);
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET) {
  if (IS_VERCEL) {
    throw new Error(
      "SESSION_SECRET is not set. Add a long random string to your Vercel environment variables.",
    );
  }
  console.warn(
    "[warning] SESSION_SECRET is not set. Using an insecure development secret.",
  );
}

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.set("view engine", "ejs");

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
function resolveDir(name) {
  const besideModule = path.join(moduleDir, name);
  return fs.existsSync(besideModule)
    ? besideModule
    : path.join(process.cwd(), name);
}

app.set("views", resolveDir("views"));

app.use(express.static(resolveDir("public")));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use(
  cookieSession({
    name: "wc_session",
    keys: [SESSION_SECRET || "white-core-insecure-development-secret"],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: "lax",
    secure: IS_VERCEL || process.env.NODE_ENV === "production",
  }),
);

app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function takeFlash(req) {
  const flash = req.session?.flash || null;
  if (req.session && req.session.flash) {
    delete req.session.flash;
  }
  return flash;
}

function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    return res.redirect("/login");
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session?.userId) {
    return res.redirect("/login");
  }

  const adminId = process.env.ADMIN_USER_ID;

  if (!adminId || req.session.userId !== adminId) {
    return res.status(403).send("Access denied.");
  }

  next();
}

async function requirePaidMembership(req, res, next) {
  try {
    const result = await query(
      `SELECT id
   FROM payments
   WHERE user_id = $1
     AND purpose = 'registration'
     AND status = 'paid'
     AND provider = 'paystack'
   LIMIT 1`,
      [req.session.userId],
    );
    if (result.rowCount === 0) {
      return res.redirect("/select-tier-page");
    }

    next();
  } catch (error) {
    console.error("Membership verification failed:", error);

    return res
      .status(503)
      .send("We couldn't verify your membership. Please try again shortly.");
  }
}

function appBaseUrl(req) {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, "");
  }
  return `${req.protocol}://${req.get("host")}`;
}

function money(value) {
  const amount = Number(value || 0);
  return amount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;
const REFERRAL_PATTERN = /^[A-Z0-9]{6,16}$/;

function normaliseReferralCode(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

async function paystackRequest(endpoint, method = "GET", body = null) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY;

  if (!secretKey) {
    throw new Error("Paystack secret key is missing.");
  }

  const response = await fetch(`https://api.paystack.co${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const result = await response.json();

  if (!response.ok || !result.status) {
    throw new Error(result.message || "Paystack request failed.");
  }

  return result.data;
}

async function findTierBySlug(slug) {
  const { rows } = await query(
    `SELECT id, slug, name, commission_rate, registration_fee, sort_order
       FROM tier_plans
      WHERE slug = $1 AND is_active = true
      LIMIT 1`,
    [slug],
  );
  return rows[0] || null;
}

async function findNextTier(currentTierId) {
  const { rows } = await query(
    `SELECT id, slug, name, commission_rate, registration_fee, sort_order
       FROM tier_plans
      WHERE is_active = true
        AND sort_order > (SELECT sort_order FROM tier_plans WHERE id = $1)
      ORDER BY sort_order
      LIMIT 1`,
    [currentTierId],
  );
  return rows[0] || null;
}

async function loadDashboard(userId) {
  const profileResult = await query(
    `SELECT p.id,
            p.username,
            p.full_name,
            p.email,
            p.referral_code,
            p.payout_bank_name,
            p.payout_account_number,
            p.payout_account_name,
            tp.id            AS tier_id,
            tp.slug          AS tier_slug,
            tp.name          AS tier_name,
            tp.commission_rate,
            COALESCE(ps.available_balance, 0)   AS available_balance,
            COALESCE(ps.total_earned, 0)        AS total_earned,
            COALESCE(ps.pending_withdrawals, 0) AS pending_withdrawals,
            COALESCE(ps.referral_count, 0)      AS referral_count
       FROM profiles p
       JOIN tier_plans tp ON tp.id = p.tier_id
       LEFT JOIN profile_stats ps ON ps.user_id = p.id
      WHERE p.id = $1`,
    [userId],
  );

  const profile = profileResult.rows[0];
  if (!profile) return null;

  const referralResult = await query(
    `SELECT p.username,
            COALESCE(NULLIF(btrim(p.full_name), ''), p.username) AS display_name,
            tp.name AS tier_name,
            r.status,
            r.registration_fee,
            r.commission_amount,
            r.created_at
       FROM referrals r
       JOIN profiles p ON p.id = r.referred_id
       LEFT JOIN tier_plans tp ON tp.id = r.tier_id
      WHERE r.referrer_id = $1
      ORDER BY r.created_at DESC`,
    [userId],
  );

  return {
    profile,
    referrals: referralResult.rows,
    nextTier: await findNextTier(profile.tier_id),
  };
}

app.get("/", (req, res) => {
  res.render("homepage");
});

app.get("/register", (req, res) => {
  res.render("register", {
    error: null,
    form: {
      email: "",
      username: "",
      referralCode: normaliseReferralCode(req.query.ref),
      tier: String(req.query.tier || "").trim() === "tier2" ? "tier2" : "tier1",
    },
  });
});

app.post(
  "/register",
  asyncRoute(async (req, res) => {
    const form = {
      email: String(req.body.email || "")
        .trim()
        .toLowerCase(),
      username: String(req.body.username || "")
        .trim()
        .replace(/^./, (char) => char.toUpperCase()),
      referralCode: normaliseReferralCode(req.body.referralCode),
      tier: String(req.body.tier || "tier1").trim(),
    };
    const password = String(req.body.password || "");
    const confirmPassword = String(req.body.confirmPassword || "");

    const fail = (message) =>
      res.status(400).render("register", { error: message, form });

    if (!form.email || !form.email.includes("@")) {
      return fail("Enter a valid email address.");
    }

    if (!USERNAME_PATTERN.test(form.username)) {
      return fail(
        "Username must be 3–20 characters and use letters, numbers or underscores only.",
      );
    }

    if (password.length < 8) {
      return fail("Password must be at least 8 characters long.");
    }

    if (password !== confirmPassword) {
      return fail("Passwords do not match.");
    }

    const tier = await findTierBySlug(form.tier);

    if (!tier || !tier.registration_fee || Number(tier.registration_fee) <= 0) {
      return fail("Choose a valid tier plan.");
    }

    if (form.referralCode) {
      if (!REFERRAL_PATTERN.test(form.referralCode)) {
        return fail("That referral code is not valid.");
      }

      const referrer = await query(
        `SELECT 1 FROM profiles WHERE referral_code = $1`,
        [form.referralCode],
      );

      if (referrer.rowCount === 0) {
        return fail("That referral code does not exist.");
      }
    }

    const usernameTaken = await query(
      `SELECT 1 FROM profiles WHERE lower(username) = lower($1)`,
      [form.username],
    );

    if (usernameTaken.rowCount > 0) {
      return fail("That username is already taken.");
    }

    let authUser;

    try {
      authUser = await createUser({
        email: form.email,
        password,
        metadata: {
          username: form.username,
          ...(form.referralCode ? { referral_code: form.referralCode } : {}),
        },
      });
    } catch (error) {
      console.error("Registration failed:", error);

      if (error.code === "email_exists" || error.status === 422) {
        return fail("An account with that email already exists.");
      }

      if (error.code === "weak_password") {
        return fail("That password is too weak.");
      }

      return fail("We could not create your account. Please try again.");
    }

    try {
      const reference = `WC-${randomUUID()}`;

      // Paystack expects the amount in kobo, not naira.
      const amountInKobo = Math.round(Number(tier.registration_fee) * 100);

      // Create a pending payment record.
      const paymentResult = await query(
        `INSERT INTO payments
           (user_id, purpose, tier_id, amount, currency, status,
            provider, provider_reference, metadata)
         VALUES ($1, 'registration', $2, $3, 'NGN', 'pending',
                 'paystack', $4, $5::jsonb)
         RETURNING id`,
        [
          authUser.id,
          tier.id,
          tier.registration_fee,
          reference,
          JSON.stringify({ source: "web" }),
        ],
      );

      const paymentId = paymentResult.rows[0].id;

      const payment = await paystackRequest("/transaction/initialize", "POST", {
        email: authUser.email,
        amount: amountInKobo,
        currency: "NGN",
        reference,
        callback_url: `${appBaseUrl(req)}/payment/callback`,
        metadata: {
          payment_id: paymentId,
          user_id: authUser.id,
          tier_id: tier.id,
          purpose: "registration",
        },
      });

      // Send the user to Paystack checkout.
      return res.redirect(payment.authorization_url);
    } catch (error) {
      console.error("Payment initialization failed:", error);

      return res.status(500).render("register", {
        error:
          "Your account was created, but we couldn't start payment. Please contact support before registering again.",
        form: {
          email: form.email,
          username: form.username,
          referralCode: form.referralCode,
          tier: form.tier,
        },
      });
    }
  }),
);

app.get("/login", (req, res) => {
  res.render("login", { error: null, email: "" });
});

app.get("/forgot-password", (req, res) => {
  res.render("forgot-password", {
    error: null,
    success: null,
    email: "",
  });
});

app.post(
  "/forgot-password",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "")
      .trim()
      .toLowerCase();

    if (!email || !email.includes("@")) {
      return res.status(400).render("forgot-password", {
        error: "Enter a valid email address.",
        success: null,
        email,
      });
    }

    try {
      await requestPasswordReset({
        email,
        redirectTo: `${appBaseUrl(req)}/reset-password`,
      });

      return res.render("forgot-password", {
        error: null,
        success:
          "If an account exists with that email, a password reset link will be sent shortly.",
        email: "",
      });
    } catch (error) {
      console.error("Password reset request failed:", error);

      return res.status(500).render("forgot-password", {
        error: "We couldn't send your reset email. Please try again.",
        success: null,
        email,
      });
    }
  }),
);

app.get("/reset-password", (req, res) => {
  res.render("reset-password", {
    supabaseUrl: process.env.SUPABASE_URL.replace(/\/+$/, ""),
    supabaseKey:
      process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY,
  });
});

app.post(
  "/login",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "").trim();
    const password = String(req.body.password || "");

    if (!email || !password) {
      return res
        .status(400)
        .render("login", { error: "Enter your email and password.", email });
    }

    let session;
    try {
      session = await signInWithPassword({ email, password });
    } catch (error) {
      console.error("Login failed:", error.code || error.message);
      let message = "Incorrect email or password.";
      if (error.code === "email_not_confirmed") {
        message = "Please confirm your email address before signing in.";
      }
      return res.status(401).render("login", { error: message, email });
    }

    if (!session?.user?.id) {
      return res
        .status(401)
        .render("login", { error: "Incorrect email or password.", email });
    }

    req.session = {
      userId: session.user.id,
      email: session.user.email,
    };

    const paymentResult = await query(
      `SELECT id
   FROM payments
   WHERE user_id = $1
     AND purpose = 'registration'
     AND status = 'paid'
     AND provider = 'paystack'
   LIMIT 1`,
      [session.user.id],
    );

    if (paymentResult.rowCount === 0) {
      return res.redirect("/select-tier-page");
    }

    return res.redirect("/user-page");
  }),
);

app.post("/logout", (req, res) => {
  req.session = null;
  res.redirect("/");
});

app.get(
  "/payment/callback",
  asyncRoute(async (req, res) => {
    const reference = req.query.reference;

    if (!reference || typeof reference !== "string") {
      return res.redirect("/payment/pending");
    }

    const paymentResult = await query(
      `SELECT
         p.id,
         p.user_id,
         p.tier_id,
         p.amount,
         p.currency,
         p.status,
         p.purpose,
         pr.email
       FROM payments p
       JOIN profiles pr ON pr.id = p.user_id
       WHERE p.provider = 'paystack'
         AND p.provider_reference = $1
       LIMIT 1`,
      [reference],
    );

    if (paymentResult.rowCount === 0) {
      return res.redirect("/payment/pending");
    }

    const payment = paymentResult.rows[0];

    const verified = await paystackRequest(
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );

    const expectedAmount = Math.round(Number(payment.amount) * 100);

    const paymentIsValid =
      payment.purpose === "registration" &&
      verified.status === "success" &&
      verified.reference === reference &&
      verified.amount === expectedAmount &&
      verified.currency === payment.currency.trim() &&
      verified.customer?.email?.toLowerCase() === payment.email.toLowerCase();

    if (!paymentIsValid) {
      return res.redirect("/payment/pending");
    }

    await withTransaction(async (client) => {
      // Lock the payment record.
      const lockedPayment = await client.query(
        `SELECT id, user_id, tier_id, status
     FROM payments
     WHERE id = $1
     FOR UPDATE`,
        [payment.id],
      );

      if (lockedPayment.rowCount === 0) {
        throw new Error("Payment record not found.");
      }

      const currentPayment = lockedPayment.rows[0];

      if (
        currentPayment.status !== "pending" &&
        currentPayment.status !== "paid"
      ) {
        throw new Error("This payment cannot be activated.");
      }

      // Lock the user's profile.
      const lockedProfile = await client.query(
        `SELECT id
     FROM profiles
     WHERE id = $1
     FOR UPDATE`,
        [payment.user_id],
      );

      if (lockedProfile.rowCount === 0) {
        throw new Error("User profile not found.");
      }

      // Check whether another registration payment was already completed.
      const previousPaidPayment = await client.query(
        `SELECT id
     FROM payments
     WHERE user_id = $1
       AND purpose = 'registration'
       AND status = 'paid'
       AND id <> $2
     LIMIT 1`,
        [payment.user_id, payment.id],
      );

      // Record this successful transaction.
      if (currentPayment.status === "pending") {
        await client.query(
          `UPDATE payments
       SET status = 'paid',
           paid_at = COALESCE(paid_at, NOW())
       WHERE id = $1`,
          [payment.id],
        );
      }

      if (previousPaidPayment.rowCount === 0) {
        await client.query(
          `UPDATE profiles
       SET tier_id = $2
       WHERE id = $1`,
          [payment.user_id, payment.tier_id],
        );
      }
    });
    // 5. Create the user's session only after verification.
    req.session = {
      userId: payment.user_id,
      email: payment.email,
    };

    return res.redirect("/user-page");
  }),
);

app.get(
  "/user-page",
  requireAuth,
  requirePaidMembership,
  asyncRoute(async (req, res) => {
    const dashboard = await loadDashboard(req.session.userId);
    if (!dashboard) {
      req.session = null;
      return res.redirect("/login");
    }

    const { profile, referrals, nextTier } = dashboard;

    res.render("user-page", {
      currentUser: profile,
      stats: {
        available_balance: money(profile.available_balance),
        pending_withdrawals: money(profile.pending_withdrawals),
        total_earned: money(profile.total_earned),
        referral_count: profile.referral_count,
      },
      referralLink: `${appBaseUrl(req)}/register?ref=${encodeURIComponent(
        profile.referral_code,
      )}`,
      referrals,
      nextTier,
      withdrawalMin: money(WITHDRAWAL_MIN),
      withdrawalMinRaw: WITHDRAWAL_MIN,
      flash: takeFlash(req),
      tab: req.query.tab === "settings" ? "settings" : "dashboard",
      commissionPercent: Math.round(Number(profile.commission_rate) * 100),
    });
  }),
);

async function sendTelegramWithdrawalAlert(data) {
  const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  const CHAT_ID = process.env.TELEGRAM_ADMIN_CHAT_ID;

  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn("Telegram credentials missing in .env");
    return;
  }

  const remainingBalance = Number(data.remaining_balance || 0);
  const requestedAmount = Number(data.amount || 0);
  const previousBalance = remainingBalance + requestedAmount;

  const message = `
<b>💸 NEW WITHDRAWAL REQUEST</b>

<b>Request ID:</b> <code>${data.withdrawal_id}</code>
<b>Name:</b> ${data.full_name || "N/A"} (@${data.username || "no_username"})
<b>Email:</b> ${data.email || "N/A"}
<b>Phone:</b> ${data.phone || "N/A"}

<b>💰 FINANCIALS</b>
<b>Amount Requested:</b> ₦${requestedAmount.toLocaleString()}
<b>Previous Balance:</b> ₦${previousBalance.toLocaleString()}
<b>Remaining Balance:</b> ₦${remainingBalance.toLocaleString()}

<b>🏦 PAYOUT DETAILS</b>
<b>Bank:</b> ${data.bank_name}
<b>Account No:</b> <code>${data.account_number}</code>
<b>Account Name:</b> ${data.account_name}
  `;

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: CHAT_ID,
          text: message,
          parse_mode: "HTML",
        }),
      },
    );

    const result = await response.json();
    if (!result.ok) {
      console.error("Telegram API Error:", result.description);
    }
  } catch (err) {
    console.error("Telegram Network Error:", err);
  }
}

app.post(
  "/withdraw",
  requireAuth,
  asyncRoute(async (req, res) => {
    const amount = Number(req.body.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      setFlash(req, "error", "Enter a valid withdrawal amount.");
      return res.redirect("/user-page");
    }
    if (amount < WITHDRAWAL_MIN) {
      setFlash(
        req,
        "error",
        `The minimum withdrawal amount is ${money(WITHDRAWAL_MIN)}.`,
      );
      return res.redirect("/user-page");
    }

    try {
      let alertPayload;

      await withTransaction(async (client) => {
        await client.query(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          [JSON.stringify({ sub: req.session.userId, role: "authenticated" })],
        );

        const { rows: wRows } = await client.query(
          `SELECT public.request_withdrawal($1::numeric) AS withdrawal_id`,
          [amount],
        );
        const withdrawalId = wRows[0].withdrawal_id;

        const { rows: detailRows } = await client.query(
          `SELECT 
             w.id AS withdrawal_id,
             w.amount,
             w.bank_name,
             w.account_number,
             w.account_name,
             p.full_name,
             p.username,
             p.email,
             p.phone,
             (
               SELECT COALESCE(SUM(t.amount), 0)
               FROM public.transactions t
               WHERE t.user_id = p.id
                 AND t.status IN ('completed', 'pending')
             ) AS remaining_balance
           FROM public.withdrawals w
           JOIN public.profiles p ON p.id = w.user_id
           WHERE w.id = $1`,
          [withdrawalId],
        );

        alertPayload = detailRows[0];
      });

      if (alertPayload) {
        await sendTelegramWithdrawalAlert(alertPayload);
      }

      setFlash(
        req,
        "success",
        "Withdrawal request submitted. It will be processed after review.",
      );
    } catch (error) {
      console.error("Withdrawal failed:", error);
      if (/withdrawal account is not set/i.test(error.message)) {
        setFlash(
          req,
          "error",
          "Add your payout bank account in Settings before requesting a withdrawal.",
        );
      } else if (/insufficient balance/i.test(error.message)) {
        const available = error.message.match(
          /insufficient balance:\s*([\d.]+)/i,
        );
        setFlash(
          req,
          "error",
          available
            ? `Insufficient balance. Available: ${money(available[1])}.`
            : "Insufficient balance for that withdrawal.",
        );
      } else {
        setFlash(
          req,
          "error",
          "We could not submit that withdrawal request. Please try again.",
        );
      }
    }

    res.redirect("/user-page");
  }),
);

app.post(
  "/settings/username",
  requireAuth,
  asyncRoute(async (req, res) => {
    const username = String(req.body.username || "").trim();

    if (!USERNAME_PATTERN.test(username)) {
      setFlash(
        req,
        "error",
        "Username must be 3–20 characters and use letters, numbers or underscores only.",
      );
      return res.redirect("/user-page?tab=settings");
    }

    try {
      await query(`UPDATE profiles SET username = $1 WHERE id = $2`, [
        username,
        req.session.userId,
      ]);
      setFlash(req, "success", "Username updated.");
    } catch (error) {
      if (error.code === "23505") {
        setFlash(req, "error", "That username is already taken.");
      } else {
        console.error("Username update failed:", error);
        setFlash(req, "error", "We could not update your username.");
      }
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/settings/display-name",
  requireAuth,
  asyncRoute(async (req, res) => {
    const displayName = String(req.body.displayName || "")
      .trim()
      .slice(0, 60);

    try {
      await query(`UPDATE profiles SET full_name = $1 WHERE id = $2`, [
        displayName || null,
        req.session.userId,
      ]);
      setFlash(req, "success", "Display name updated.");
    } catch (error) {
      console.error("Display name update failed:", error);
      setFlash(req, "error", "We could not update your display name.");
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/settings/password",
  requireAuth,
  asyncRoute(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");

    if (newPassword.length < 8) {
      setFlash(req, "error", "The new password must be at least 8 characters.");
      return res.redirect("/user-page?tab=settings");
    }

    const profile = await query(`SELECT email FROM profiles WHERE id = $1`, [
      req.session.userId,
    ]);
    const email = profile.rows[0]?.email;

    try {
      await signInWithPassword({ email, password: currentPassword });
    } catch {
      setFlash(req, "error", "Your current password is incorrect.");
      return res.redirect("/user-page?tab=settings");
    }

    try {
      await updateUserPassword(req.session.userId, newPassword);
      setFlash(req, "success", "Password updated.");
    } catch (error) {
      console.error("Password update failed:", error);
      setFlash(req, "error", "We could not update your password.");
    }

    res.redirect("/user-page?tab=settings");
  }),
);

// Get Nigerian banks from Paystack
app.get(
  "/api/banks",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const banks = await paystackRequest("/bank?currency=NGN&perPage=100");

      res.json({
        success: true,
        banks: banks.map((bank) => ({
          name: bank.name,
          code: bank.code,
        })),
      });
    } catch (error) {
      console.error("Bank list error:", error);
      res.status(500).json({
        success: false,
        message: "We couldn't load the banks.",
      });
    }
  }),
);

// Verify a bank account through Paystack
app.post(
  "/api/verify-bank-account",
  requireAuth,
  asyncRoute(async (req, res) => {
    const accountNumber = String(req.body.accountNumber || "").trim();
    const bankCode = String(req.body.bankCode || "").trim();

    if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 10-digit account number and select a bank.",
      });
    }

    try {
      const account = await paystackRequest(
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      );

      return res.json({
        success: true,
        accountName: account.account_name,
        accountNumber: account.account_number,
      });
    } catch (error) {
      console.error("Account verification error:", error);

      return res.status(400).json({
        success: false,
        message:
          "We couldn't verify this account. Check the bank and account number.",
      });
    }
  }),
);

app.post(
  "/settings/payout-account",
  requireAuth,
  asyncRoute(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || "");
    const bankCode = String(req.body.bankCode || "").trim();
    const accountNumber = String(req.body.accountNumber || "").trim();

    if (!bankCode || !/^\d{10}$/.test(accountNumber)) {
      setFlash(
        req,
        "error",
        "Select a bank and enter a valid 10-digit account number.",
      );
      return res.redirect("/user-page?tab=settings");
    }

    // 1. Retrieve the user's email.
    const profile = await query(`SELECT email FROM profiles WHERE id = $1`, [
      req.session.userId,
    ]);

    const email = profile.rows[0]?.email;

    if (!email) {
      setFlash(req, "error", "We could not verify your account.");
      return res.redirect("/user-page?tab=settings");
    }

    // 2. Verify the user's current password.
    try {
      await signInWithPassword({
        email,
        password: currentPassword,
      });
    } catch {
      setFlash(req, "error", "Your password is incorrect.");
      return res.redirect("/user-page?tab=settings");
    }

    try {
      // 3. Verify the bank account directly with Paystack.
      const account = await paystackRequest(
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      );

      if (
        !account.account_name ||
        String(account.account_number) !== accountNumber
      ) {
        setFlash(
          req,
          "error",
          "Paystack could not verify these account details.",
        );
        return res.redirect("/user-page?tab=settings");
      }

      // 4. Retrieve the actual bank name from Paystack.
      const banks = await paystackRequest("/bank?currency=NGN&perPage=100");

      const selectedBank = banks.find((bank) => String(bank.code) === bankCode);

      if (!selectedBank) {
        setFlash(req, "error", "The selected bank is not valid.");
        return res.redirect("/user-page?tab=settings");
      }

      // 5. Save the verified details.
      await query(
        `UPDATE profiles
            SET payout_bank_name = $1,
                payout_account_number = $2,
                payout_account_name = $3
          WHERE id = $4`,
        [
          selectedBank.name,
          account.account_number,
          account.account_name,
          req.session.userId,
        ],
      );

      setFlash(req, "success", "Your verified payout account has been saved.");
    } catch (error) {
      console.error("Payout account verification failed:", error);

      setFlash(
        req,
        "error",
        "We couldn't verify or save your bank account. Please check your details and try again.",
      );
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/upgrade-tier",
  requireAuth,
  asyncRoute(async (req, res) => {
    const dashboard = await loadDashboard(req.session.userId);
    if (!dashboard) {
      req.session = null;
      return res.redirect("/login");
    }

    const { nextTier } = dashboard;
    if (!nextTier) {
      setFlash(req, "error", "You are already on the highest tier.");
      return res.redirect("/user-page?tab=settings");
    }

    try {
      const pending = await query(
        `SELECT 1 FROM payments
          WHERE user_id = $1 AND purpose = 'tier_upgrade'
            AND tier_id = $2 AND status = 'pending'`,
        [req.session.userId, nextTier.id],
      );

      if (pending.rowCount === 0) {
        await query(
          `INSERT INTO payments
             (user_id, purpose, tier_id, amount, currency, status, provider, metadata)
           VALUES ($1, 'tier_upgrade', $2, $3, 'NGN', 'pending', 'manual', $4::jsonb)`,
          [
            req.session.userId,
            nextTier.id,
            nextTier.registration_fee,
            JSON.stringify({ source: "web" }),
          ],
        );
      }

      setFlash(
        req,
        "success",
        `Upgrade request created for ${nextTier.name}. Your tier becomes active once the payment is confirmed.`,
      );
    } catch (error) {
      console.error("Tier upgrade failed:", error);
      setFlash(
        req,
        "error",
        "We could not start that upgrade. Please try again.",
      );
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/delete-account",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      await deleteUser(req.session.userId);
      req.session = null;
      res.redirect("/?deleted=1");
    } catch (error) {
      console.error("Account deletion failed:", error);
      setFlash(
        req,
        "error",
        "We could not delete your account. Please contact support.",
      );
      res.redirect("/user-page?tab=settings");
    }
  }),
);

app.get(
  "/select-tier-page",
  requireAuth,
  asyncRoute(async (req, res) => {
    // Check whether the user has already paid.
    const paidPayment = await query(
      `SELECT id
       FROM payments
       WHERE user_id = $1
         AND purpose = 'registration'
         AND status = 'paid'
         AND provider = 'paystack'
       LIMIT 1`,
      [req.session.userId],
    );

    if (paidPayment.rowCount > 0) {
      return res.redirect("/user-page");
    }

    // Find the user's latest pending registration payment.
    const pendingPayment = await query(
      `SELECT tp.slug
       FROM payments p
       JOIN tier_plans tp ON tp.id = p.tier_id
       WHERE p.user_id = $1
         AND p.purpose = 'registration'
         AND p.status = 'pending'
         AND p.provider = 'paystack'
       ORDER BY p.created_at DESC
       LIMIT 1`,
      [req.session.userId],
    );

    if (pendingPayment.rowCount === 0) {
      return res.redirect("/payment/pending");
    }

    // Retrieve the actual tier prices from the database.
    const tierPlans = await query(
      `SELECT slug, registration_fee
       FROM tier_plans
       WHERE is_active = true
         AND slug IN ('tier1', 'tier2')`,
    );

    const fees = {};

    tierPlans.rows.forEach((tier) => {
      fees[tier.slug] = Number(tier.registration_fee);
    });

    res.render("select-tier-page", {
      form: {
        tier: pendingPayment.rows[0].slug,
      },
      fees,
    });
  }),
);

app.post(
  "/select-tier-page",
  requireAuth,
  asyncRoute(async (req, res) => {
    const selectedTier = String(req.body.tier || "").trim();

    // Make sure the selected tier is valid.
    if (!["tier1", "tier2"].includes(selectedTier)) {
      return res.status(400).send("Please select a valid tier.");
    }

    // Check whether the user has already paid.
    const paidPayment = await query(
      `SELECT id
       FROM payments
       WHERE user_id = $1
         AND purpose = 'registration'
         AND status = 'paid'
         AND provider = 'paystack'
       LIMIT 1`,
      [req.session.userId],
    );

    if (paidPayment.rowCount > 0) {
      return res.redirect("/user-page");
    }

    // Retrieve the selected tier from the database.
    const tier = await findTierBySlug(selectedTier);

    if (!tier) {
      return res.status(400).send("Selected tier is unavailable.");
    }

    // Retrieve the user's email.
    const userResult = await query(
      `SELECT email
       FROM profiles
       WHERE id = $1`,
      [req.session.userId],
    );

    const user = userResult.rows[0];

    if (!user) {
      req.session = null;
      return res.redirect("/login");
    }

    try {
      // Generate a fresh Paystack reference.
      const reference = `WC-${randomUUID()}`;

      // Convert the registration fee from naira to kobo.
      const amountInKobo = Math.round(Number(tier.registration_fee) * 100);

      // Create a pending payment record.
      const paymentResult = await query(
        `INSERT INTO payments
          (user_id, purpose, tier_id, amount, currency,
           status, provider, provider_reference, metadata)
         VALUES
          ($1, 'registration', $2, $3, 'NGN',
           'pending', 'paystack', $4, $5::jsonb)
         RETURNING id`,
        [
          req.session.userId,
          tier.id,
          tier.registration_fee,
          reference,
          JSON.stringify({ source: "payment_retry" }),
        ],
      );

      const paymentId = paymentResult.rows[0].id;

      const payment = await paystackRequest("/transaction/initialize", "POST", {
        email: user.email,
        amount: amountInKobo,
        currency: "NGN",
        reference,
        callback_url: `${appBaseUrl(req)}/payment/callback`,
        metadata: {
          payment_id: paymentId,
          user_id: req.session.userId,
          tier_id: tier.id,
          purpose: "registration",
        },
      });

      return res.redirect(payment.authorization_url);
    } catch (error) {
      console.error("Payment retry failed:", error);

      return res
        .status(500)
        .send("We couldn't initialize your payment. Please try again.");
    }
  }),
);

// ========================================
// ADMIN DASHBOARD
// ========================================

app.get(
  "/admin",
  requireAdmin,
  asyncRoute(async (req, res) => {
    const result = await query(`
      SELECT
        w.id,
        w.user_id,
        w.amount,
        w.status,
        w.bank_name,
        w.account_number,
        w.account_name,
        w.rejection_reason,
        w.requested_at,
        w.processed_at,
        p.username,
        p.full_name,
        p.email,
        p.phone
      FROM withdrawals w
      JOIN profiles p ON p.id = w.user_id
      ORDER BY
        CASE
          WHEN w.status = 'pending' THEN 1
          WHEN w.status = 'approved' THEN 2
          ELSE 3
        END,
        w.requested_at DESC
    `);

    const statsResult = await query(`
      SELECT
        COUNT(*) AS total_requests,

        COUNT(*) FILTER (
          WHERE status = 'pending'
        ) AS pending_requests,

        COUNT(*) FILTER (
          WHERE status = 'approved'
        ) AS approved_requests,

        COUNT(*) FILTER (
          WHERE status = 'paid'
        ) AS paid_requests,

        COUNT(*) FILTER (
          WHERE status = 'rejected'
        ) AS rejected_requests

      FROM withdrawals
    `);

    res.render("admin", {
      withdrawals: result.rows,
      stats: statsResult.rows[0],
      flash: takeFlash(req),
    });
  }),
);

// ========================================
// APPROVE WITHDRAWAL
// ========================================

app.post(
  "/admin/withdrawals/:id/approve",
  requireAdmin,
  asyncRoute(async (req, res) => {
    try {
      await withTransaction(async (client) => {
        const withdrawal = await client.query(
          `SELECT id, status
           FROM withdrawals
           WHERE id = $1
           FOR UPDATE`,
          [req.params.id],
        );

        if (withdrawal.rowCount === 0) {
          throw new Error("Withdrawal not found.");
        }

        if (withdrawal.rows[0].status !== "pending") {
          throw new Error("Only pending withdrawals can be approved.");
        }

        await client.query(
          `UPDATE withdrawals
           SET status = 'approved',
               processed_at = NOW(),
               processed_by = $1
           WHERE id = $2`,
          [req.session.userId, req.params.id],
        );
      });

      setFlash(req, "success", "Withdrawal approved successfully.");
    } catch (error) {
      console.error("Withdrawal approval failed:", error);
      setFlash(req, "error", error.message);
    }

    res.redirect("/admin");
  }),
);

// ========================================
// MARK WITHDRAWAL AS PAID
// ========================================

app.post(
  "/admin/withdrawals/:id/paid",
  requireAdmin,
  asyncRoute(async (req, res) => {
    try {
      await withTransaction(async (client) => {
        const withdrawal = await client.query(
          `SELECT id, status
           FROM withdrawals
           WHERE id = $1
           FOR UPDATE`,
          [req.params.id],
        );

        if (withdrawal.rowCount === 0) {
          throw new Error("Withdrawal not found.");
        }

        if (withdrawal.rows[0].status !== "approved") {
          throw new Error("Only approved withdrawals can be marked as paid.");
        }

        const transaction = await client.query(
          `UPDATE transactions
           SET status = 'completed',
               description = 'Withdrawal payment completed'
           WHERE reference_id = $1
             AND type = 'withdrawal'
             AND status = 'pending'`,
          [req.params.id],
        );

        if (transaction.rowCount !== 1) {
          throw new Error(
            "The withdrawal transaction could not be verified. No changes were made.",
          );
        }

        await client.query(
          `UPDATE withdrawals
           SET status = 'paid',
               processed_at = NOW(),
               processed_by = $1
           WHERE id = $2`,
          [req.session.userId, req.params.id],
        );
      });

      setFlash(req, "success", "Withdrawal marked as paid.");
    } catch (error) {
      console.error("Withdrawal payment update failed:", error);
      setFlash(req, "error", error.message);
    }

    res.redirect("/admin");
  }),
);

// ========================================
// REJECT WITHDRAWAL
// ========================================

app.post(
  "/admin/withdrawals/:id/reject",
  requireAdmin,
  asyncRoute(async (req, res) => {
    try {
      const reason = String(req.body.reason || "")
        .trim()
        .slice(0, 300);

      await withTransaction(async (client) => {
        const withdrawal = await client.query(
          `SELECT id, status
           FROM withdrawals
           WHERE id = $1
           FOR UPDATE`,
          [req.params.id],
        );

        if (withdrawal.rowCount === 0) {
          throw new Error("Withdrawal not found.");
        }

        if (!["pending", "approved"].includes(withdrawal.rows[0].status)) {
          throw new Error("This withdrawal cannot be rejected.");
        }

        const transaction = await client.query(
          `UPDATE transactions
           SET status = 'failed',
               description = 'Withdrawal rejected'
           WHERE reference_id = $1
             AND type = 'withdrawal'
             AND status = 'pending'`,
          [req.params.id],
        );

        if (transaction.rowCount !== 1) {
          throw new Error(
            "The withdrawal transaction could not be verified. No changes were made.",
          );
        }

        await client.query(
          `UPDATE withdrawals
           SET status = 'rejected',
               rejection_reason = $1,
               processed_at = NOW(),
               processed_by = $2
           WHERE id = $3`,
          [
            reason || "Withdrawal request rejected.",
            req.session.userId,
            req.params.id,
          ],
        );
      });

      setFlash(
        req,
        "success",
        "Withdrawal rejected. The user's balance has been restored.",
      );
    } catch (error) {
      console.error("Withdrawal rejection failed:", error);
      setFlash(req, "error", error.message);
    }

    res.redirect("/admin");
  }),
);

app.get("/favicon.ico", (req, res) => {
  res.redirect(301, "/images/favicon.png");
});

app.get("/feedback", (req, res) => {
  res.render("feedback-page");
});

app.get("/healthz", async (req, res) => {
  try {
    await query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (error) {
    console.error("Health check failed:", error.message);
    res.status(503).json({ status: "error", database: "unreachable" });
  }
});

app.get("/payment/pending", (req, res) => {
  res.status(402).send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Payment Pending | White Core </title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
      </head>

      <body style="
        background: #120b08;
        color: #e1dcc9;
        font-family: Arial, sans-serif;
        text-align: center;
        padding: 80px 20px;
      ">
        <h1>Payment Not Confirmed</h1>

        <p>
          We couldn't confirm your registration payment.
          If you've already paid, please wait a moment then retry login.
        </p>

        <p>
          If you haven't paid yet, please complete your payment to activate your account.
        </p>

        <a href="/select-tier-page" style="color: #b88746;">
          Retry payment
        </a>
      </body>
    </html>
  `);
});

app.use((req, res) => {
  res.status(404).send("Page not found.");
});

app.use((error, req, res, next) => {
  console.error("Unhandled request error:", error);
  if (res.headersSent) {
    return next(error);
  }
  res.status(500).send("Something went wrong. Please try again.");
});

if (!IS_VERCEL) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`Server running on http://localhost:${port}`);
  });
}

export default app;
