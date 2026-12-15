import { query } from "./db.js";

const DEFAULT_WITHDRAWAL_MIN = Number(process.env.WITHDRAWAL_MIN ?? 4000);

export const SITE_DEFAULTS = {
  announcement: { enabled: false, message: "", tone: "info" },
  hero: {
    badge: "Get-Paid-To-Platform",
    headline: "Refer friends and earn massive rewards",
    tagline: "Your Network. Your Growth.",
  },
  support: {
    email: process.env.SUPPORT_EMAIL || "support@whitecore.com",
    whatsapp: process.env.SUPPORT_WHATSAPP || "",
  },
  registration: {
    open: true,
    closed_message:
      "Registration is paused while we review new accounts. Please check back shortly.",
  },
  withdrawal: { minimum: DEFAULT_WITHDRAWAL_MIN },
  alerts: {
    telegram_bot_token: "",
    telegram_chat_id: "",
    alert_email: "",
    resend_api_key: "",
    alert_from: "White Core <onboarding@resend.dev>",
  },
};

const CACHE_MS = 15_000;
let cache = { at: 0, value: null };

function normalise(value, key) {
  const defaults = SITE_DEFAULTS[key];
  if (!defaults || typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ...defaults };
  }
  return { ...defaults, ...value };
}

/** Returns every site setting merged over the built-in defaults. */
export async function getSiteSettings({ force = false } = {}) {
  if (!force && cache.value && Date.now() - cache.at < CACHE_MS) {
    return cache.value;
  }

  const settings = Object.fromEntries(
    Object.entries(SITE_DEFAULTS).map(([key, value]) => [key, { ...value }]),
  );

  try {
    const { rows } = await query(`SELECT key, value FROM public.site_settings`);
    for (const row of rows) {
      if (row.key in settings) {
        settings[row.key] = normalise(row.value, row.key);
      }
    }
  } catch (error) {
    // New tables may not exist yet during a first deploy. Defaults keep the
    // public site usable and the operator sees the real error in the logs.
    console.error("Could not load site settings:", error.message);
    return cache.value || settings;
  }

  cache = { at: Date.now(), value: settings };
  return settings;
}

export function invalidateSiteSettings() {
  cache = { at: 0, value: null };
}

export async function saveSiteSetting(key, value) {
  if (!(key in SITE_DEFAULTS)) {
    throw new Error(`Unknown site setting "${key}".`);
  }

  await query(
    `INSERT INTO public.site_settings (key, value, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(normalise(value, key))],
  );

  invalidateSiteSettings();
}

export async function withdrawalMinimum() {
  const site = await getSiteSettings();
  const minimum = Number(site.withdrawal?.minimum);
  if (Number.isFinite(minimum) && minimum > 0) return minimum;
  return DEFAULT_WITHDRAWAL_MIN;
}
