import express from "express";
import cookieSession from "cookie-session";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { query, withTransaction } from "./lib/db.js";
import {
  createUser,
  signInWithPassword,
  updateUserPassword,
  deleteUser,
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

// Authenticated pages must never be cached by the CDN or the browser.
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

async function callAsUser(userId, sql, params = []) {
  return withTransaction(async (client) => {
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: userId, role: "authenticated" }),
    ]);
    return client.query(sql, params);
  });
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

    // The handle_new_user trigger has created the profile by now. Record the
    // registration fee that still needs to be confirmed. The chosen tier is
    // stored on the payment only; confirm_payment applies it to the profile
    // once the money is confirmed, so unpaid sign-ups cannot unlock tier
    // perks, badges or higher commission rates.
    try {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO payments
             (user_id, purpose, tier_id, amount, currency, status, provider, metadata)
           VALUES ($1, 'registration', $2, $3, 'NGN', 'pending', 'manual', $4::jsonb)`,
          [
            authUser.id,
            tier.id,
            tier.registration_fee,
            JSON.stringify({ source: "web" }),
          ],
        );
      });
    } catch (error) {
      // The account exists and is usable; do not block the sign-up over a
      // bookkeeping row. The failure is logged for the operator.
      console.error("Could not record registration payment:", error);
    }

    req.session = { userId: authUser.id, email: authUser.email };
    setFlash(
      req,
      "success",
      `Welcome to White Core, ${form.username}! Your ${tier.name} plan activates once your registration payment is confirmed.`,
    );
    res.redirect("/user-page");
  }),
);

app.get("/login", (req, res) => {
  res.render("login", { error: null, email: "" });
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

    req.session = { userId: session.user.id, email: session.user.email };
    res.redirect("/user-page");
  }),
);

app.post("/logout", (req, res) => {
  req.session = null;
  res.redirect("/");
});

app.get(
  "/user-page",
  requireAuth,
  asyncRoute(async (req, res) => {
    const [dashboard, quests, miniLeaderboardResult] = await Promise.all([
      loadDashboard(req.session.userId),
      loadQuests(req.session.userId),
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
    const tab = ["settings", "quests"].includes(req.query.tab)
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
      miniLeaderboard,
      withdrawalMin: money(WITHDRAWAL_MIN),
      withdrawalMinRaw: WITHDRAWAL_MIN,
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
      setFlash(req, "success", "Password updated.");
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
      setFlash(req, "error", "We could not start that upgrade. Please try again.");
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
