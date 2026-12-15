import crypto from "node:crypto";

import { query } from "./db.js";

const ADMIN_EMAIL = String(
  process.env.ADMIN_EMAIL || "admin@whitecore.com",
).toLowerCase();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || "Whitecore@4321?");

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

/** Constant-time credential check. */
export function validAdminCredentials(email, password) {
  const emailOk = crypto.timingSafeEqual(
    digest(String(email || "").trim().toLowerCase()),
    digest(ADMIN_EMAIL),
  );
  const passwordOk = crypto.timingSafeEqual(
    digest(String(password || "")),
    digest(ADMIN_PASSWORD),
  );
  return emailOk && passwordOk;
}

export function adminEmail() {
  return ADMIN_EMAIL;
}

export function usingDefaultAdminCredentials() {
  return (
    !process.env.ADMIN_EMAIL &&
    !process.env.ADMIN_PASSWORD &&
    ADMIN_PASSWORD === "Whitecore@4321?"
  );
}

export function requireAdmin(req, res, next) {
  if (req.session?.admin === true) {
    return next();
  }

  const nextPath = req.originalUrl.startsWith("/admin")
    ? `?next=${encodeURIComponent(req.originalUrl)}`
    : "";
  return res.redirect(`/admin-login${nextPath}`);
}

export function setAdminFlash(req, type, message) {
  req.session.flash = { type, message };
}

export function takeAdminFlash(req) {
  const flash = req.session?.flash || null;
  if (req.session?.flash) delete req.session.flash;
  return flash;
}

export async function recordAudit(
  req,
  { action, entityType = null, entityId = null, details = {} },
) {
  try {
    await query(
      `INSERT INTO public.admin_audit_log
         (actor_email, action, entity_type, entity_id, details, ip)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [
        req.session?.adminEmail || ADMIN_EMAIL,
        action,
        entityType,
        entityId === null || entityId === undefined ? null : String(entityId),
        JSON.stringify(details),
        req.ip || null,
      ],
    );
  } catch (error) {
    // An audit failure must not hide a completed action, but it must be loud.
    console.error("Could not write admin audit entry:", error.message);
  }
}
