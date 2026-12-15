import { query } from "./db.js";

const SUPABASE_TIMEOUT_MS = 15_000;

function baseUrl() {
  const url = process.env.SUPABASE_URL;
  if (!url) {
    throw new Error("SUPABASE_URL is not set.");
  }
  return url.replace(/\/+$/, "");
}

function publicKey() {
  const key =
    process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!key) {
    throw new Error("SUPABASE_ANON_KEY (publishable key) is not set.");
  }
  return key;
}

function secretKey() {
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  if (!key) {
    throw new Error("SUPABASE_SERVICE_ROLE_KEY (secret key) is not set.");
  }
  return key;
}

async function call(path, { method = "GET", key, body } = {}) {
  return request(path, {
    method,
    apiKey: key,
    authorization: key,
    body,
  });
}

async function request(
  path,
  { method = "GET", apiKey = publicKey(), authorization, body } = {},
) {
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: {
      apikey: apiKey,
      ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { msg: text };
    }
  }

  if (!response.ok) {
    const error = new Error(
      data?.msg ||
        data?.error_description ||
        data?.message ||
        `Supabase request failed with status ${response.status}.`,
    );
    error.status = response.status;
    error.code = data?.error_code || null;
    throw error;
  }

  return data;
}

/**
 * Creates a user with the Supabase admin API and marks the email as confirmed.
 * The `handle_new_user` database trigger creates the matching profile row and
 * links the optional referral code.
 */
export function createUser({ email, password, metadata = {} }) {
  return call("/auth/v1/admin/users", {
    method: "POST",
    key: secretKey(),
    body: {
      email,
      password,
      email_confirm: true,
      user_metadata: metadata,
    },
  });
}

/** Verifies an email/password pair and returns the Supabase session payload. */
export function signInWithPassword({ email, password }) {
  return call("/auth/v1/token?grant_type=password", {
    method: "POST",
    key: publicKey(),
    body: { email, password },
  });
}

export function updateUserPassword(userId, password) {
  return call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "PUT",
    key: secretKey(),
    body: { password },
  });
}

export function deleteUser(userId) {
  return call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    key: secretKey(),
  });
}

export function updateUserEmail(userId, email) {
  return call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "PUT",
    key: secretKey(),
    body: { email, email_confirm: true },
  });
}

export function getUser(userId) {
  return call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    key: secretKey(),
  });
}

/** Sends the Supabase password recovery email. */
export function sendPasswordRecovery(email, redirectTo) {
  return call(`/auth/v1/recover`, {
    method: "POST",
    key: publicKey(),
    body: {
      email,
      ...(redirectTo ? { redirect_to: redirectTo } : {}),
    },
  });
}

export function getUserWithToken(accessToken) {
  return request(`/auth/v1/user`, { authorization: accessToken });
}

export function updatePasswordWithToken(accessToken, password) {
  return request(`/auth/v1/user`, {
    method: "PUT",
    authorization: accessToken,
    body: { password },
  });
}

/**
 * Revokes every Supabase refresh session for a user. Deleting the auth
 * sessions cascades to refresh tokens; existing access tokens expire on their
 * own. Pair this with bumping profiles.session_version so the app's signed
 * cookies are rejected immediately as well.
 */
export async function signOutAllSessions(userId) {
  await query(`DELETE FROM auth.sessions WHERE user_id = $1`, [userId]);
}

