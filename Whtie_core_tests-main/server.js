import express from "express";
import cookieSession from "cookie-session";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { query, withTransaction } from "./lib/db.js";
import {
  createUser,
  getUserWithToken,
  sendPasswordRecovery,
  signInWithPassword,
  signOutAllSessions,
  updatePasswordWithToken,
  updateUserPassword,
  deleteUser,
} from "./lib/supabase.js";
import { getSiteSettings, withdrawalMinimum } from "./lib/settings.js";
import { notifyOperators } from "./lib/notify.js";
import { clientIp, rateLimit } from "./lib/rate-limit.js";
import adminRouter from "./routes/admin.js";

const app = express();

const IS_VERCEL = Boolean(process.env.VERCEL);
const SESSION_SECRET = process.env.SESSION_SECRET;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;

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

// Vercel can bundle the app next to the project files or run it from the
// project root. Resolve both layouts so the EJS templates are always found.
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
function resolveDir(name) {
  const besideModule = path.join(moduleDir, name);
  return fs.existsSync(besideModule) ? besideModule : path.join(process.cwd(), name);
}

app.set("views", resolveDir("views"));

// Vercel serves everything inside /public from its CDN. This still makes
// local development and any non-Vercel host work normally.
app.use(express.static(resolveDir("public")));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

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

// Baseline browser hardening. CSP is intentionally left out because the
// existing pages use inline event handlers and third-party media.
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (IS_VERCEL) {
    res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Same-origin guard for state-changing requests. Modern browsers send Origin
// on form posts, so this blocks cross-site form submissions without adding a
// token to every existing template.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    return next();
  }

  const source = req.get("origin") || req.get("referer");
  if (!source) return next();

  let origin;
  try {
    origin = new URL(source).origin;
  } catch {
    return res.status(403).send("Invalid request origin.");
  }

  const allowed = new Set([`${req.protocol}://${req.get("host")}`]);
  if (process.env.APP_URL) {
    allowed.add(process.env.APP_URL.replace(/\/+$/, ""));
  }

  if (!allowed.has(origin)) {
    return res.status(403).send("Invalid request origin.");
  }

  next();
});

// Authenticated pages must never be cached by the CDN or the browser.
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Editable site settings are exposed to every template as `site`.
app.use(
  asyncRoute(async (req, res, next) => {
    res.locals.site = await getSiteSettings();
    res.locals.currentPath = req.path;
    next();
  }),
);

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

const requireAuth = asyncRoute(async (req, res, next) => {
  if (!req.session?.userId) {
    return res.redirect("/login");
  }

  const { rows } = await query(
    `SELECT suspended_at, suspension_reason, session_version
       FROM profiles WHERE id = $1`,
    [req.session.userId],
  );

  if (!rows[0]) {
    req.session = null;
    return res.redirect("/login");
  }

  if (
    Number(rows[0].session_version || 0) !==
    Number(req.session.sessionVersion || 0)
  ) {
    // A password change or "sign out all devices" bumped the version, so this
    // cookie is no longer valid even though it is correctly signed.
    req.session = null;
    return res.redirect("/login");
  }

  if (rows[0].suspended_at) {
    return res.status(403).render("suspended", {
      reason: rows[0].suspension_reason || null,
    });
  }

  next();
});

function appBaseUrl(req) {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, "");
  }
  return requestBaseUrl(req);
}

// Uses the current host even when APP_URL points at production, so a reset
// link requested on a preview deployment stays on that preview.
function requestBaseUrl(req) {
  return `${req.protocol}://${req.get("host")}`;
}

function money(value) {
  const amount = Number(value || 0);
  return amount.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const LAGOS_TZ = "Africa/Lagos";

function lagosDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: LAGOS_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

const QUEST_LEVELS = [
  { xp: 0, title: "Newcomer" },
  { xp: 100, title: "Scout" },
  { xp: 250, title: "Connector" },
  { xp: 500, title: "Influencer" },
  { xp: 1000, title: "Legend" },
];

function levelFor(xp) {
  let index = 0;
  for (let i = 0; i < QUEST_LEVELS.length; i += 1) {
    if (xp >= QUEST_LEVELS[i].xp) index = i;
  }
  const current = QUEST_LEVELS[index];
  const next = QUEST_LEVELS[index + 1] || null;
  const span = next ? next.xp - current.xp : 1;
  const earned = next ? xp - current.xp : 1;
  return {
    level: index + 1,
    title: current.title,
    nextXp: next ? next.xp : current.xp,
    percent: Math.min(100, Math.max(0, Math.round((earned / span) * 100))),
    maxed: !next,
  };
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;
const REFERRAL_PATTERN = /^[A-Z0-9]{6,16}$/;

function normaliseReferralCode(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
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

/** Calls the Paystack API with the secret key. */
async function paystackRequest(endpoint, method = "GET", body = null) {
  if (!PAYSTACK_SECRET_KEY) {
    throw new Error("Paystack secret key is not configured.");
  }

  const response = await fetch(`https://api.paystack.co${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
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

/** Redirects unpaid users to the pending-payment page. */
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
      return res.redirect("/payment/pending");
    }

    next();
  } catch (error) {
    console.error("Membership verification failed:", error);
    return res
      .status(503)
      .send("We couldn't verify your membership. Please try again shortly.");
  }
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

async function loadQuests(userId) {
  const [boardResult, xpResult, checkinResult, viewerResult, shareResult] =
    await Promise.all([
      query(
        `SELECT code, title, description, metric, cadence, goal, xp_reward, progress, claimed_at
           FROM public.mission_board($1)`,
        [userId],
      ),
      query(`SELECT public.user_total_xp($1)::int AS xp`, [userId]),
      query(
        `SELECT COALESCE(MAX(streak), 0)::int AS longest_streak,
                (SELECT to_char(c.check_in_date, 'YYYY-MM-DD')
                   FROM public.check_ins c
                  WHERE c.user_id = $1
                  ORDER BY c.check_in_date DESC
                  LIMIT 1) AS last_day,
                (SELECT c.streak
                   FROM public.check_ins c
                  WHERE c.user_id = $1
                  ORDER BY c.check_in_date DESC
                  LIMIT 1) AS last_streak,
                count(*)::int AS total_check_ins
           FROM public.check_ins c
          WHERE c.user_id = $1`,
        [userId],
      ),
      query(
        `SELECT p.username,
                tp.slug AS tier_slug,
                tp.name AS tier_name,
                (SELECT l.rank::int
                   FROM public.leaderboard l
                  WHERE l.username = p.username) AS rank
           FROM public.profiles p
           JOIN public.tier_plans tp ON tp.id = p.tier_id
          WHERE p.id = $1`,
        [userId],
      ),
      query(
        `SELECT 1
           FROM public.user_missions um
           JOIN public.missions m ON m.id = um.mission_id
          WHERE um.user_id = $1
            AND m.code = 'share_link'
            AND um.claimed_at IS NOT NULL
          LIMIT 1`,
        [userId],
      ),
    ]);

  const rawMissions = boardResult.rows;
  const missions = rawMissions
    .filter((mission) => mission.code !== "daily_checkin")
    .map((mission) => {
      const goal = Number(mission.goal);
      const progress = Number(mission.progress);
      return {
        ...mission,
        goal,
        xp_reward: Number(mission.xp_reward),
        progress: Math.min(progress, goal),
        rawProgress: progress,
        percent: Math.min(100, Math.round((progress / goal) * 100)),
        complete: progress >= goal,
        claimed: Boolean(mission.claimed_at),
        cadenceLabel:
          mission.cadence === "daily"
            ? "Daily"
            : mission.cadence === "monthly"
              ? "Monthly"
              : "One-time",
      };
    });

  const xp = Number(xpResult.rows[0]?.xp || 0);
  const levelInfo = levelFor(xp);

  const today = lagosDateKey();
  const yesterday = lagosDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const checkin = checkinResult.rows[0] || {};
  const checkedToday = checkin.last_day === today;
  const currentStreak =
    checkin.last_day === today || checkin.last_day === yesterday
      ? Number(checkin.last_streak || 0)
      : 0;

  const viewer = viewerResult.rows[0] || {};
  const activeReferrals = Number(
    rawMissions.find((mission) => mission.code === "first_referral")?.progress || 0,
  );
  const payoutReady =
    Number(
      rawMissions.find((mission) => mission.code === "payout_details")?.progress || 0,
    ) > 0;
  const shareClaimed = (shareResult.rowCount || 0) > 0;
  const dailyXp = Number(
    rawMissions.find((mission) => mission.code === "daily_checkin")?.xp_reward || 10,
  );

  const badges = [
    {
      code: "first_recruit",
      icon: "I",
      name: "First Recruit",
      description: "Activate your first referral",
      earned: activeReferrals >= 1,
    },
    {
      code: "core_connector",
      icon: "V",
      name: "Core Connector",
      description: "Activate 5 referrals",
      earned: activeReferrals >= 5,
    },
    {
      code: "silver",
      icon: "♛",
      name: "Silver",
      description: "Upgrade to the Silver tier",
      earned: viewer.tier_slug === "tier2",
    },
    {
      code: "payout_ready",
      icon: "₦",
      name: "Payout Ready",
      description: "Save a payout account",
      earned: payoutReady,
    },
    {
      code: "week_streak",
      icon: "✦",
      name: "Week Streak",
      description: "Check in 7 days in a row",
      earned: Number(checkin.longest_streak || 0) >= 7,
    },
    {
      code: "top_10",
      icon: "★",
      name: "Top 10",
      description: "Reach the all-time top 10",
      earned: viewer.rank != null && Number(viewer.rank) <= 10,
    },
    {
      code: "signal_booster",
      icon: "↗",
      name: "Signal Booster",
      description: "Share your link on any channel",
      earned: shareClaimed,
    },
  ];

  return {
    missions,
    xp,
    level: levelInfo.level,
    levelTitle: levelInfo.title,
    nextXp: levelInfo.nextXp,
    levelPercent: levelInfo.percent,
    maxed: levelInfo.maxed,
    currentStreak,
    longestStreak: Number(checkin.longest_streak || 0),
    totalCheckIns: Number(checkin.total_check_ins || 0),
    checkedToday,
    dailyXp,
    activeReferrals,
    badges,
    claimedCount: missions.filter((mission) => mission.claimed).length,
    totalMissions: missions.length,
  };
}

async function loadTeam(userId) {
  const teamResult = await query(
    `SELECT a.id, a.name, a.description, a.emblem, a.invite_code,
            a.owner_id, a.created_at,
            owner.username AS owner_username,
            (SELECT count(*)::int FROM profiles p WHERE p.alliance_id = a.id) AS member_count
       FROM alliances a
       JOIN profiles me ON me.alliance_id = a.id
       LEFT JOIN profiles owner ON owner.id = a.owner_id
      WHERE me.id = $1`,
    [userId],
  );

  const team = teamResult.rows[0] || null;

  const [membersResult, allTimeResult, monthlyResult, topResult] =
    await Promise.all([
      team
        ? query(
            `SELECT p.id, p.username, p.alliance_joined_at,
                    tp.name AS tier_name,
                    COALESCE(ps.referral_count, 0) AS referral_count
               FROM profiles p
               JOIN tier_plans tp ON tp.id = p.tier_id
               LEFT JOIN profile_stats ps ON ps.user_id = p.id
              WHERE p.alliance_id = $1
              ORDER BY (p.id = $2) DESC, p.alliance_joined_at NULLS LAST, p.created_at`,
            [team.id, team.owner_id],
          )
        : Promise.resolve({ rows: [] }),
      team
        ? query(
            `SELECT rank::int AS rank, referral_count, total_earnings
               FROM public.alliance_leaderboard WHERE id = $1`,
            [team.id],
          )
        : Promise.resolve({ rows: [] }),
      team
        ? query(
            `SELECT rank::int AS rank, referral_count, total_earnings
               FROM public.alliance_monthly_leaderboard WHERE id = $1`,
            [team.id],
          )
        : Promise.resolve({ rows: [] }),
      query(
        `SELECT rank::int AS rank, id, name, emblem, member_count,
                referral_count, total_earnings
           FROM public.alliance_monthly_leaderboard
          ORDER BY rank
          LIMIT 5`,
      ),
    ]);

  return {
    team,
    members: membersResult.rows,
    allTime: allTimeResult.rows[0] || null,
    monthly: monthlyResult.rows[0] || null,
    topTeams: topResult.rows,
    isOwner: Boolean(team && team.owner_id === userId),
  };
}

async function callAsUser(userId, sql, params = []) {
  return withTransaction(async (client) => {
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: "authenticated" }),
    ]);
    return client.query(sql, params);
  });
}

app.get(
  "/",
  asyncRoute(async (req, res) => {
    let tiers = [];
    try {
      const { rows } = await query(
        `SELECT slug, name, commission_rate, registration_fee
           FROM tier_plans
          WHERE is_active = true
          ORDER BY sort_order`,
      );
      tiers = rows;
    } catch (error) {
      console.error("Could not load homepage tiers:", error.message);
    }

    res.render("homepage", {
      tiers:
        tiers.length > 0
          ? tiers
          : [
              { slug: "tier1", name: "Member", commission_rate: 0.6 },
              { slug: "tier2", name: "Silver", commission_rate: 0.7 },
            ],
    });
  }),
);

app.get("/register", (req, res) => {
  if (!res.locals.site.registration.open) {
    return res.status(503).render("registration-closed", {
      message: res.locals.site.registration.closed_message,
    });
  }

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
    if (!res.locals.site.registration.open) {
      return res.status(503).render("registration-closed", {
        message: res.locals.site.registration.closed_message,
      });
    }

    const limit = rateLimit({
      key: `register:${clientIp(req)}`,
      limit: 6,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.ok) {
      return res.status(429).send("Too many sign-up attempts. Please try again later.");
    }

    const form = {
      email: String(req.body.email || "").trim(),
      username: String(req.body.username || "").trim(),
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
    if (!tier) {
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
      return fail("That username is already taken. Try another one.");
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
        return fail("That password is too weak. Choose a stronger one.");
      }
      return fail(
        "We could not create your account right now. Please try again.",
      );
    }

    // Record the registration fee as a pending Paystack payment. The chosen
    // tier is stored on the payment only; it is applied to the profile once
    // Paystack confirms the payment via /payment/callback.
    try {
      // Generate a unique reference for this payment.
      const reference = `WC-${randomUUID()}`;

      // Paystack expects the amount in kobo, not naira.
      const amountInKobo = Math.round(Number(tier.registration_fee) * 100);

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO payments
             (user_id, purpose, tier_id, amount, currency, status, provider, provider_reference, metadata)
           VALUES ($1, 'registration', $2, $3, 'NGN', 'pending', 'paystack', $4, $5::jsonb)`,
          [
            authUser.id,
            tier.id,
            tier.registration_fee,
            reference,
            JSON.stringify({ source: "web" }),
          ],
        );
      });

      // Ask Paystack to create the checkout session.
      const payment = await paystackRequest("/transaction/initialize", "POST", {
        email: authUser.email,
        amount: amountInKobo,
        currency: "NGN",
        reference,
        callback_url: `${appBaseUrl(req)}/payment/callback`,
        metadata: {
          payment_reference: reference,
          user_id: authUser.id,
          tier_id: tier.id,
          purpose: "registration",
        },
      });

      // Send the user to Paystack checkout.
      return res.redirect(payment.authorization_url);
    } catch (error) {
      console.error("Payment initialization failed:", error.message);

      // The account was created but payment couldn't be started. Leave the
      // payment pending so the operator can reconcile it manually.
      setFlash(
        req,
        "error",
        "Your account was created, but we couldn't start payment. Please contact support before registering again.",
      );
      res.redirect("/login");
    }
  }),
);

app.get("/login", (req, res) => {
  res.render("login", {
    error: null,
    email: "",
    flash: takeFlash(req),
  });
});

app.post(
  "/login",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "").trim();
    const password = String(req.body.password || "");
    const ip = clientIp(req);

    if (!email || !password) {
      return res.status(400).render("login", {
        error: "Enter your email and password.",
        email,
        flash: null,
      });
    }

    const ipLimit = rateLimit({
      key: `login-ip:${ip}`,
      limit: 30,
      windowMs: 15 * 60 * 1000,
    });
    const accountLimit = rateLimit({
      key: `login-account:${email.toLowerCase()}`,
      limit: 8,
      windowMs: 15 * 60 * 1000,
    });

    if (!ipLimit.ok || !accountLimit.ok) {
      return res.status(429).render("login", {
        error: "Too many sign-in attempts. Please wait a few minutes and try again.",
        email,
        flash: null,
      });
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
      return res.status(401).render("login", { error: message, email, flash: null });
    }

    if (!session?.user?.id) {
      return res
        .status(401)
        .render("login", { error: "Incorrect email or password.", email, flash: null });
    }

    const profile = await query(
      `SELECT suspended_at, suspension_reason, session_version
         FROM profiles WHERE id = $1`,
      [session.user.id],
    );

    if (!profile.rows[0]) {
      return res
        .status(401)
        .render("login", { error: "Incorrect email or password.", email, flash: null });
    }

    if (profile.rows[0].suspended_at) {
      return res.status(403).render("login", {
        error:
          profile.rows[0].suspension_reason ||
          "This account is suspended. Contact support for help.",
        email,
        flash: null,
      });
    }

    req.session = {
      userId: session.user.id,
      email: session.user.email,
      sessionVersion: Number(profile.rows[0].session_version || 0),
    };
    res.redirect("/user-page");
  }),
);

app.post("/logout", (req, res) => {
  req.session = null;
  res.redirect("/");
});

app.get("/forgot-password", (req, res) => {
  res.render("forgot-password", { error: null, sent: false, email: "" });
});

app.post(
  "/forgot-password",
  asyncRoute(async (req, res) => {
    const email = String(req.body.email || "").trim();
    const limit = rateLimit({
      key: `forgot:${clientIp(req)}`,
      limit: 5,
      windowMs: 60 * 60 * 1000,
    });

    if (!limit.ok) {
      return res.status(429).render("forgot-password", {
        error: "Too many reset requests. Please try again later.",
        sent: false,
        email,
      });
    }

    if (!email || !email.includes("@")) {
      return res.status(400).render("forgot-password", {
        error: "Enter the email address on your account.",
        sent: false,
        email,
      });
    }

    try {
      await sendPasswordRecovery(
        email,
        `${requestBaseUrl(req)}/reset-password`,
      );
    } catch (error) {
      // Log the real cause for the operator but never reveal whether an
      // address exists to the person requesting the reset.
      console.error("Password recovery email failed:", error.code || error.message);
    }

    res.render("forgot-password", { error: null, sent: true, email });
  }),
);

app.get("/reset-password", (req, res) => {
  res.render("reset-password");
});

app.post(
  "/reset-password",
  asyncRoute(async (req, res) => {
    const limit = rateLimit({
      key: `reset:${clientIp(req)}`,
      limit: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.ok) {
      return res
        .status(429)
        .json({ ok: false, error: "Too many attempts. Please try again later." });
    }

    const accessToken = String(req.body.accessToken || "");
    const password = String(req.body.password || "");

    if (accessToken.length < 20 || accessToken.length > 4096) {
      return res.status(400).json({
        ok: false,
        error: "That reset link is invalid or has expired. Request a new one.",
      });
    }
    if (password.length < 8) {
      return res
        .status(400)
        .json({ ok: false, error: "Your new password must be at least 8 characters." });
    }

    try {
      const user = await getUserWithToken(accessToken);
      if (!user?.id) throw new Error("Invalid recovery token.");
      await updatePasswordWithToken(accessToken, password);
      await query(
        `UPDATE profiles SET session_version = session_version + 1 WHERE id = $1`,
        [user.id],
      );
      await signOutAllSessions(user.id).catch((error) => {
        console.error("Could not revoke sessions after password reset:", error.message);
      });
      res.json({ ok: true });
    } catch (error) {
      console.error("Password reset failed:", error.code || error.message);
      res.status(400).json({
        ok: false,
        error: "That reset link is invalid or has expired. Request a new one.",
      });
    }
  }),
);

app.get(
  "/user-page",
  requireAuth,
  requirePaidMembership,
  asyncRoute(async (req, res) => {
    const [dashboard, quests, team, minimum, miniLeaderboardResult] =
      await Promise.all([
        loadDashboard(req.session.userId),
        loadQuests(req.session.userId),
        loadTeam(req.session.userId),
        withdrawalMinimum(),
        query(
          `SELECT rank::int AS rank, username, tier_slug, tier_name,
                  referral_count, total_earnings
             FROM public.leaderboard
            ORDER BY rank
            LIMIT 5`,
        ),
      ]);

    if (!dashboard) {
      req.session = null;
      return res.redirect("/login");
    }

    const { profile, referrals, nextTier } = dashboard;
    const miniLeaderboard = miniLeaderboardResult.rows.map((player) => ({
      ...player,
      earnings: money(player.total_earnings),
    }));
    const tab = ["settings", "quests", "team"].includes(req.query.tab)
      ? req.query.tab
      : "dashboard";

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
      quests,
      team,
      miniLeaderboard,
      withdrawalMin: money(minimum),
      withdrawalMinRaw: minimum,
      flash: takeFlash(req),
      tab,
      commissionPercent: Math.round(Number(profile.commission_rate) * 100),
    });
  }),
);

app.get(
  "/leaderboard",
  asyncRoute(async (req, res) => {
    const range = req.query.range === "month" ? "month" : "all";

    const [allTimeResult, monthlyResult] = await Promise.all([
      query(
        `SELECT rank::int AS rank, username, avatar_url, tier_slug, tier_name,
                referral_count, total_earnings
           FROM public.leaderboard
          ORDER BY rank`,
      ),
      query(
        `SELECT rank, username, avatar_url, tier_slug, tier_name,
                referral_count, total_earnings
           FROM public.monthly_leaderboard
          ORDER BY rank`,
      ),
    ]);

    const allTimeRanks = new Map(
      allTimeResult.rows.map((player) => [player.username, player.rank]),
    );
    const monthlyRows = monthlyResult.rows.map((player) => ({
      ...player,
      movement: allTimeRanks.has(player.username)
        ? allTimeRanks.get(player.username) - player.rank
        : null,
    }));

    let viewer = null;
    if (req.session?.userId) {
      const { rows } = await query(
        `SELECT p.username,
                tp.slug AS tier_slug,
                tp.name AS tier_name,
                COALESCE(ps.available_balance, 0) AS available_balance,
                COALESCE(ps.total_earned, 0) AS total_earned,
                COALESCE(ps.referral_count, 0) AS referral_count,
                (SELECT l.rank::int
                   FROM public.leaderboard l
                  WHERE l.username = p.username) AS rank
           FROM public.profiles p
           JOIN public.tier_plans tp ON tp.id = p.tier_id
           LEFT JOIN public.profile_stats ps ON ps.user_id = p.id
          WHERE p.id = $1`,
        [req.session.userId],
      );
      viewer = rows[0] || null;
    }

    const rows = (range === "month" ? monthlyRows : allTimeResult.rows).map(
      (player) => ({
        ...player,
        earnings: money(player.total_earnings),
      }),
    );

    res.render("leaderboard", {
      range,
      rows,
      viewer,
      myUsername: viewer?.username || null,
      totalPlayers: allTimeResult.rowCount,
      viewerEarnings: viewer ? money(viewer.total_earned) : null,
      viewerAvailable: viewer ? money(viewer.available_balance) : null,
      signedIn: Boolean(viewer),
    });
  }),
);

app.get(
  "/alliances",
  asyncRoute(async (req, res) => {
    const range = req.query.range === "month" ? "month" : "all";

    const [allTimeResult, monthlyResult] = await Promise.all([
      query(
        `SELECT rank::int AS rank, id, name, emblem, description,
                member_count, referral_count, total_earnings
           FROM public.alliance_leaderboard
          ORDER BY rank`,
      ),
      query(
        `SELECT rank::int AS rank, id, name, emblem, description,
                member_count, referral_count, total_earnings
           FROM public.alliance_monthly_leaderboard
          ORDER BY rank`,
      ),
    ]);

    let viewerTeam = null;
    if (req.session?.userId) {
      const { rows } = await query(
        `SELECT a.id, a.name, a.emblem, a.invite_code, a.owner_id,
                al.rank::int AS all_rank,
                al.referral_count AS all_referrals,
                ml.rank::int AS month_rank,
                ml.referral_count AS month_referrals,
                (SELECT count(*)::int FROM profiles p WHERE p.alliance_id = a.id) AS member_count
           FROM profiles me
           JOIN alliances a ON a.id = me.alliance_id
           LEFT JOIN public.alliance_leaderboard al ON al.id = a.id
           LEFT JOIN public.alliance_monthly_leaderboard ml ON ml.id = a.id
          WHERE me.id = $1`,
        [req.session.userId],
      );
      viewerTeam = rows[0] || null;
    }

    const allTimeRanks = new Map(
      allTimeResult.rows.map((team) => [team.id, team.rank]),
    );
    const monthlyRows = monthlyResult.rows.map((team) => ({
      ...team,
      movement: allTimeRanks.has(team.id)
        ? allTimeRanks.get(team.id) - team.rank
        : null,
    }));

    const rows = (range === "month" ? monthlyRows : allTimeResult.rows).map(
      (team) => ({
        ...team,
        earnings: money(team.total_earnings),
      }),
    );

    res.render("alliances", {
      range,
      rows,
      viewerTeam,
      totalTeams: allTimeResult.rowCount,
      signedIn: Boolean(req.session?.userId),
    });
  }),
);

app.get(
  "/alliances/:id",
  asyncRoute(async (req, res, next) => {
    const id = String(req.params.id || "");
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ) {
      return next();
    }

    const [teamResult, monthlyResult, membersResult, viewerResult] =
      await Promise.all([
        query(
          `SELECT rank::int AS rank, id, name, emblem, description,
                  member_count, referral_count, total_earnings
             FROM public.alliance_leaderboard
            WHERE id = $1`,
          [id],
        ),
        query(
          `SELECT rank::int AS rank, referral_count, total_earnings
             FROM public.alliance_monthly_leaderboard
            WHERE id = $1`,
          [id],
        ),
        query(
          `SELECT p.id, p.username, p.alliance_joined_at,
                  tp.slug AS tier_slug, tp.name AS tier_name,
                  COALESCE(ps.referral_count, 0) AS referral_count,
                  COALESCE(ps.total_earned, 0) AS total_earned
             FROM profiles p
             JOIN tier_plans tp ON tp.id = p.tier_id
             LEFT JOIN profile_stats ps ON ps.user_id = p.id
            WHERE p.alliance_id = $1
            ORDER BY p.alliance_joined_at NULLS LAST, p.created_at`,
          [id],
        ),
        req.session?.userId
          ? query(`SELECT alliance_id FROM profiles WHERE id = $1`, [
              req.session.userId,
            ])
          : Promise.resolve({ rows: [] }),
      ]);

    const team = teamResult.rows[0];
    if (!team) return next();

    res.render("alliance-detail", {
      team,
      monthly: monthlyResult.rows[0] || null,
      members: membersResult.rows,
      viewerInTeam: viewerResult.rows[0]?.alliance_id === id,
      signedIn: Boolean(req.session?.userId),
      teamEarnings: money(team.total_earnings),
    });
  }),
);

function friendlyTeamError(error) {
  const message = String(error.message || "");
  if (/not authenticated/i.test(message)) return "Please sign in again.";
  if (/already in a team/i.test(message)) {
    return "You are already in a team. Leave your current team first.";
  }
  if (/invalid invite code/i.test(message)) return "That invite code is not valid.";
  if (/3-40 characters/i.test(message)) {
    return "Team names must be 3–40 characters.";
  }
  if (/160 characters/i.test(message)) {
    return "Team descriptions must be 160 characters or fewer.";
  }
  if (/emblem/i.test(message)) return "Choose a shorter team emblem.";
  if (/only the team owner/i.test(message)) {
    return "Only the team owner can change the invite code.";
  }
  return "We could not update your team. Please try again.";
}

app.post(
  "/alliances/create",
  requireAuth,
  asyncRoute(async (req, res) => {
    const limit = rateLimit({
      key: `team-create:${req.session.userId}`,
      limit: 5,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.ok) {
      setFlash(req, "error", "Too many team attempts. Try again later.");
      return res.redirect("/user-page?tab=team");
    }

    const name = String(req.body.name || "").trim().slice(0, 40);
    const description = String(req.body.description || "").trim().slice(0, 160);
    const emblem = String(req.body.emblem || "").trim().slice(0, 8) || "⚔️";

    if (name.length < 3) {
      setFlash(req, "error", "Team names must be 3–40 characters.");
      return res.redirect("/user-page?tab=team");
    }

    try {
      await callAsUser(
        req.session.userId,
        `SELECT public.create_alliance($1, $2, $3)`,
        [name, description, emblem],
      );
      setFlash(req, "success", `${name} created. Share your invite code with your team.`);
    } catch (error) {
      console.error("Team creation failed:", error.message);
      setFlash(req, "error", friendlyTeamError(error));
    }

    res.redirect("/user-page?tab=team");
  }),
);

app.post(
  "/alliances/join",
  requireAuth,
  asyncRoute(async (req, res) => {
    const code = String(req.body.code || "").trim().toUpperCase().slice(0, 16);

    if (!/^[A-Z0-9]{4,16}$/.test(code)) {
      setFlash(req, "error", "Enter a valid invite code.");
      return res.redirect("/user-page?tab=team");
    }

    try {
      await callAsUser(
        req.session.userId,
        `SELECT public.join_alliance($1)`,
        [code],
      );
      setFlash(req, "success", "You joined the team. Time to climb together.");
    } catch (error) {
      console.error("Team join failed:", error.message);
      setFlash(req, "error", friendlyTeamError(error));
    }

    res.redirect("/user-page?tab=team");
  }),
);

app.post(
  "/alliances/leave",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      await callAsUser(req.session.userId, `SELECT public.leave_alliance()`);
      setFlash(req, "success", "You left your team.");
    } catch (error) {
      console.error("Team leave failed:", error.message);
      setFlash(req, "error", "We could not remove you from the team. Please try again.");
    }
    res.redirect("/user-page?tab=team");
  }),
);

app.post(
  "/alliances/regenerate-code",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const { rows } = await callAsUser(
        req.session.userId,
        `SELECT public.regenerate_alliance_code() AS code`,
      );
      setFlash(
        req,
        "success",
        `New invite code: ${rows[0]?.code}. The old code no longer works.`,
      );
    } catch (error) {
      console.error("Team code regeneration failed:", error.message);
      setFlash(req, "error", friendlyTeamError(error));
    }
    res.redirect("/user-page?tab=team");
  }),
);

app.post(
  "/quests/check-in",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const { rows } = await callAsUser(
        req.session.userId,
        `SELECT public.daily_check_in() AS result`,
      );
      const result = rows[0]?.result || {};

      if (result.ok) {
        setFlash(
          req,
          "success",
          `Checked in — ${result.streak}-day streak. +${result.xp} XP.`,
        );
      } else if (result.reason === "already_checked_in") {
        setFlash(req, "error", "You already checked in today. Come back tomorrow!");
      } else {
        setFlash(req, "error", "We could not record your check-in. Please try again.");
      }
    } catch (error) {
      console.error("Daily check-in failed:", error);
      setFlash(req, "error", "We could not record your check-in. Please try again.");
    }

    res.redirect("/user-page?tab=quests");
  }),
);

app.post(
  "/quests/claim",
  requireAuth,
  asyncRoute(async (req, res) => {
    const code = String(req.body.code || "").trim().slice(0, 40);

    if (!code) {
      setFlash(req, "error", "That mission could not be found.");
      return res.redirect("/user-page?tab=quests");
    }

    try {
      const { rows } = await callAsUser(
        req.session.userId,
        `SELECT public.claim_mission($1) AS result`,
        [code],
      );
      const result = rows[0]?.result || {};

      if (result.ok) {
        setFlash(req, "success", `Mission complete — +${result.xp} XP claimed!`);
      } else if (result.reason === "already_claimed") {
        setFlash(req, "error", "You already claimed that mission.");
      } else if (result.reason === "not_complete") {
        setFlash(req, "error", "That mission is not complete yet.");
      } else {
        setFlash(req, "error", "That mission could not be claimed.");
      }
    } catch (error) {
      console.error("Mission claim failed:", error);
      setFlash(req, "error", "That mission could not be claimed.");
    }

    res.redirect("/user-page?tab=quests");
  }),
);

app.post(
  "/quests/share",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      await callAsUser(req.session.userId, `SELECT public.track_share()`);
      res.json({ ok: true });
    } catch (error) {
      console.error("Share tracking failed:", error);
      res.status(500).json({ ok: false });
    }
  }),
);

app.post(
  "/withdraw",
  requireAuth,
  asyncRoute(async (req, res) => {
    const amount = Number(req.body.amount);
    const minimum = await withdrawalMinimum();

    const limit = rateLimit({
      key: `withdraw:${req.session.userId}`,
      limit: 6,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.ok) {
      setFlash(req, "error", "Too many withdrawal requests. Try again later.");
      return res.redirect("/user-page");
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      setFlash(req, "error", "Enter a valid withdrawal amount.");
      return res.redirect("/user-page");
    }
    if (amount < minimum) {
      setFlash(
        req,
        "error",
        `The minimum withdrawal amount is ${money(minimum)}.`,
      );
      return res.redirect("/user-page");
    }

    try {
      await withTransaction(async (client) => {
        // The database function reads the current user from the request JWT
        // claims, so expose the logged-in user id to this transaction.
        await client.query(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          [JSON.stringify({ sub: req.session.userId, role: "authenticated" })],
        );
        await client.query(`SELECT public.request_withdrawal($1::numeric)`, [
          amount,
        ]);
      });
      setFlash(
        req,
        "success",
        "Withdrawal request submitted. It will be processed after review.",
      );

      const user = await query(
        `SELECT username, email FROM profiles WHERE id = $1`,
        [req.session.userId],
      );
      void notifyOperators({
        title: "New withdrawal request",
        lines: [
          `User: ${user.rows[0]?.username || "Unknown"} <${user.rows[0]?.email || ""}>`,
          `Amount: ₦${money(amount)}`,
          "Status: pending review",
        ],
        url: `${requestBaseUrl(req)}/admin/withdrawals?status=open`,
      });
    } catch (error) {
      console.error("Withdrawal failed:", error);
      if (/withdrawal account is not set/i.test(error.message)) {
        setFlash(
          req,
          "error",
          "Add your payout bank account in Settings before requesting a withdrawal.",
        );
      } else if (/insufficient balance/i.test(error.message)) {
        const available = error.message.match(/insufficient balance:\s*([\d.]+)/i);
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
      await query(
        `UPDATE profiles SET username = $1 WHERE id = $2`,
        [username, req.session.userId],
      );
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
      await query(
        `UPDATE profiles SET full_name = $1 WHERE id = $2`,
        [displayName || null, req.session.userId],
      );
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
      const version = await query(
        `UPDATE profiles SET session_version = session_version + 1
          WHERE id = $1
          RETURNING session_version`,
        [req.session.userId],
      );
      req.session.sessionVersion = Number(version.rows[0]?.session_version || 0);
      await signOutAllSessions(req.session.userId).catch((error) => {
        console.error("Could not revoke sessions after password change:", error.message);
      });
      setFlash(req, "success", "Password updated. Other devices have been signed out.");
    } catch (error) {
      console.error("Password update failed:", error);
      setFlash(req, "error", "We could not update your password.");
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/settings/payout-account",
  requireAuth,
  asyncRoute(async (req, res) => {
    const currentPassword = String(req.body.currentPassword || "");
    const bankName = String(req.body.bankName || "").trim();
    const accountNumber = String(req.body.accountNumber || "").trim();
    const accountName = String(req.body.accountName || "").trim();

    if (!bankName || !accountNumber || !accountName) {
      setFlash(req, "error", "Fill in the bank name, account number and account name.");
      return res.redirect("/user-page?tab=settings");
    }
    if (!/^\d{6,20}$/.test(accountNumber.replace(/\s+/g, ""))) {
      setFlash(req, "error", "Enter a valid account number (6–20 digits).");
      return res.redirect("/user-page?tab=settings");
    }

    const profile = await query(`SELECT email FROM profiles WHERE id = $1`, [
      req.session.userId,
    ]);

    try {
      await signInWithPassword({
        email: profile.rows[0]?.email,
        password: currentPassword,
      });
    } catch {
      setFlash(req, "error", "Your password is incorrect.");
      return res.redirect("/user-page?tab=settings");
    }

    try {
      await query(
        `UPDATE profiles
            SET payout_bank_name = $1,
                payout_account_number = $2,
                payout_account_name = $3
          WHERE id = $4`,
        [bankName, accountNumber, accountName, req.session.userId],
      );
      setFlash(req, "success", "Payout account updated.");
    } catch (error) {
      console.error("Payout account update failed:", error);
      setFlash(req, "error", "We could not update your payout account.");
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/settings/send-reset",
  requireAuth,
  asyncRoute(async (req, res) => {
    const limit = rateLimit({
      key: `settings-reset:${req.session.userId}`,
      limit: 3,
      windowMs: 60 * 60 * 1000,
    });
    if (!limit.ok) {
      setFlash(req, "error", "Too many reset emails. Try again later.");
      return res.redirect("/user-page?tab=settings");
    }

    const { rows } = await query(`SELECT email FROM profiles WHERE id = $1`, [
      req.session.userId,
    ]);

    if (!rows[0]?.email) {
      setFlash(req, "error", "Your account has no email address on file.");
      return res.redirect("/user-page?tab=settings");
    }

    try {
      await sendPasswordRecovery(
        rows[0].email,
        `${requestBaseUrl(req)}/reset-password`,
      );
      setFlash(req, "success", "Password reset link sent to your email.");
    } catch (error) {
      console.error("Settings password recovery failed:", error.code || error.message);
      setFlash(
        req,
        "error",
        "We could not send the reset email. Contact support if this continues.",
      );
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.post(
  "/settings/sign-out-all",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      await query(
        `UPDATE profiles SET session_version = session_version + 1 WHERE id = $1`,
        [req.session.userId],
      );
      await signOutAllSessions(req.session.userId);
    } catch (error) {
      console.error("Global sign-out failed:", error.message);
    }

    req.session = {};
    setFlash(req, "success", "You have been signed out on every device.");
    res.redirect("/login");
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

      const user = await query(
        `SELECT username, email FROM profiles WHERE id = $1`,
        [req.session.userId],
      );
      void notifyOperators({
        title: "New tier upgrade request",
        lines: [
          `User: ${user.rows[0]?.username || "Unknown"} <${user.rows[0]?.email || ""}>`,
          `Upgrade: ${nextTier.name}`,
          `Fee: ₦${money(nextTier.registration_fee)} (pending)`,
        ],
        url: `${requestBaseUrl(req)}/admin/payments?status=pending`,
      });
    } catch (error) {
      console.error("Tier upgrade failed:", error);
      setFlash(req, "error", "We could not start that upgrade. Please try again.");
    }

    res.redirect("/user-page?tab=settings");
  }),
);

app.get(
  "/payment/callback",
  asyncRoute(async (req, res) => {
    const reference = req.query.reference || req.query.trxref;

    if (!reference || typeof reference !== "string") {
      return res.redirect("/payment/pending");
    }

    // 1. Find the payment in our database.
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
      console.error(`Payment not found for reference: ${reference}`);
      return res.redirect("/payment/pending");
    }

    const payment = paymentResult.rows[0];

    // 2. Verify directly with Paystack.
    let verified;
    try {
      verified = await paystackRequest(
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );
    } catch (error) {
      console.error(
        `Paystack verification failed for reference ${reference}:`,
        error.message,
      );
      return res.redirect("/payment/pending");
    }

    console.log(
      `Paystack verify for ${reference}:`,
      JSON.stringify({
        status: verified.status,
        reference: verified.reference,
        amount: verified.amount,
        currency: verified.currency,
        customerEmail: verified.customer?.email,
      }),
    );

    // 3. Check that the transaction matches our records.
    const expectedAmount = Math.round(Number(payment.amount) * 100);

    const paymentIsValid =
      payment.purpose === "registration" &&
      verified.status === "success" &&
      verified.reference === reference &&
      Number(verified.amount) === expectedAmount &&
      verified.currency === payment.currency.trim() &&
      verified.customer?.email?.toLowerCase() === payment.email.toLowerCase();

    if (!paymentIsValid) {
      console.error(`Payment validation failed for ${reference}:`, {
        purpose: payment.purpose,
        verifiedStatus: verified.status,
        verifiedReference: verified.reference,
        expectedAmount,
        verifiedAmount: verified.amount,
        currencyMatch: verified.currency === payment.currency.trim(),
        emailMatch:
          verified.customer?.email?.toLowerCase() ===
          payment.email.toLowerCase(),
      });
      return res.redirect("/payment/pending");
    }

    // 4. Update payment and membership together.
    await withTransaction(async (client) => {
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

      if (currentPayment.status === "pending") {
        await client.query(
          `UPDATE payments
           SET status = 'paid',
               paid_at = COALESCE(paid_at, NOW())
           WHERE id = $1`,
          [payment.id],
        );
      }

      // Activate the tier associated with this payment.
      await client.query(
        `UPDATE profiles
         SET tier_id = $2
         WHERE id = $1`,
        [payment.user_id, payment.tier_id],
      );
    });

    // 5. Create the user's session only after verification.
    req.session = {
      userId: payment.user_id,
      email: payment.email,
    };

    return res.redirect("/user-page");
  }),
);

app.get("/payment/pending", (req, res) => {
  res.status(402).send(`
    <!DOCTYPE html>
    <html>
      <head>
        <title>Payment Pending | White Core</title>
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
          If you've already paid, please wait a moment and try again.
        </p>

        <a href="/login" style="color: #b88746;">
          Return to Login
        </a>
      </body>
    </html>
  `);
});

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

// Legacy tier pickers now live inside the registration form. Forward the
// chosen tier so the matching plan stays selected.
app.get("/select-tier-plan", (req, res) => {
  res.redirect("/register");
});

app.post("/selected-tier-plan", (req, res) => {
  const tier = String(req.body.tier || "").trim();
  res.redirect(tier === "tier2" ? "/register?tier=tier2" : "/register");
});

app.get("/favicon.ico", (req, res) => {
  res.redirect(301, "/images/favicon.png");
});

app.get("/feedback", (req, res) => {
  res.render("feedback-page");
});

// Admin console: /admin-login and everything under /admin. The router has its
// own cookie session so operator sign-in never interferes with a normal user
// session in the same browser.
app.use(adminRouter);

app.get("/healthz", async (req, res) => {
  try {
    await query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (error) {
    console.error("Health check failed:", error.message);
    res.status(503).json({ status: "error", database: "unreachable" });
  }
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
