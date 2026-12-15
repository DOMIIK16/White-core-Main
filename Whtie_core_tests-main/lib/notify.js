import { getSiteSettings } from "./settings.js";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function configFor(settings) {
  const stored = settings.alerts || {};
  return {
    telegramToken:
      stored.telegram_bot_token || process.env.TELEGRAM_BOT_TOKEN || "",
    telegramChatId:
      stored.telegram_chat_id || process.env.TELEGRAM_CHAT_ID || "",
    alertEmail: stored.alert_email || process.env.ALERT_EMAIL || "",
    resendKey: stored.resend_api_key || process.env.RESEND_API_KEY || "",
    alertFrom:
      stored.alert_from ||
      process.env.ALERT_FROM ||
      "White Core <onboarding@resend.dev>",
  };
}

export async function alertStatus() {
  const settings = await getSiteSettings();
  const config = configFor(settings);
  return {
    telegram: Boolean(config.telegramToken && config.telegramChatId),
    email: Boolean(config.resendKey && config.alertEmail),
    chatId: config.telegramChatId || "",
    alertEmail: config.alertEmail || "",
    from: config.alertFrom,
  };
}

async function sendTelegram(config, text) {
  if (!config.telegramToken || !config.telegramChatId) {
    return { channel: "telegram", sent: false, reason: "not configured" };
  }

  const response = await fetch(
    `https://api.telegram.org/bot${config.telegramToken}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: config.telegramChatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );

  if (!response.ok) {
    // Never include the bot token in an error that may be logged.
    throw new Error(`Telegram rejected the alert (${response.status}).`);
  }

  return { channel: "telegram", sent: true };
}

async function sendEmail(config, subject, text) {
  if (!config.resendKey || !config.alertEmail) {
    return { channel: "email", sent: false, reason: "not configured" };
  }

  const html = `<div style="font-family:system-ui,sans-serif;line-height:1.6">
    <h2 style="margin:0 0 12px">${escapeHtml(subject)}</h2>
    <p style="white-space:pre-line;margin:0">${escapeHtml(text)}</p>
  </div>`;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.resendKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: config.alertFrom,
      to: [config.alertEmail],
      subject,
      html,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Email provider rejected the alert (${response.status}).`);
  }

  return { channel: "email", sent: true };
}

/**
 * Sends an operator alert to every configured channel. Never throws: alerts
 * must not break a registration, payment or withdrawal request.
 */
export async function notifyOperators({ title, lines = [], url = null }) {
  try {
    const settings = await getSiteSettings();
    const config = configFor(settings);

    const safeLines = lines.filter(Boolean).map((line) => escapeHtml(line));
    const text = [
      `<b>${escapeHtml(title)}</b>`,
      ...safeLines,
      url ? `<a href="${escapeHtml(url)}">Open the admin console</a>` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const plain = [title, ...lines.filter(Boolean), url || ""]
      .filter(Boolean)
      .join("\n");

    const results = await Promise.allSettled([
      sendTelegram(config, text),
      sendEmail(config, title, plain),
    ]);

    for (const result of results) {
      if (result.status === "rejected") {
        console.error("Operator alert failed:", result.reason?.message);
      }
    }
  } catch (error) {
    console.error("Operator alert failed:", error.message);
  }
}

/** Explicit test used by the admin console; reports what actually sent. */
export async function sendTestAlert() {
  const settings = await getSiteSettings();
  const config = configFor(settings);
  const title = "White Core test alert";
  const text = `<b>${title}</b>\nAlerts are wired up correctly.`;
  const plain = `${title}\nAlerts are wired up correctly.`;

  const results = await Promise.allSettled([
    sendTelegram(config, text),
    sendEmail(config, title, plain),
  ]);

  return results.map((result) =>
    result.status === "fulfilled"
      ? result.value
      : { channel: "unknown", sent: false, reason: result.reason?.message },
  );
}
