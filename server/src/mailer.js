/* Outgoing mail (password-reset + set-password magic links), via Nodemailer
   SMTP. Configuration is ONLY environment variables — no credentials in
   code or git:

     SMTP_HOST     SMTP server hostname (required for mail to send)
     SMTP_PORT     port, default 587
     SMTP_SECURE   "true" for implicit TLS (port 465); default false
     SMTP_USER     SMTP username (optional — some relays need none)
     SMTP_PASS     SMTP password
     MAIL_FROM     sender address shown in the inbox (required)

   Privacy rules (hard requirements, not style):
   - Nothing in this module ever logs a recipient address, a token, or a
     link. The only log lines are fixed strings plus nodemailer's error
     CODE (e.g. EAUTH, ECONNECTION), which carries no personal data.
   - When SMTP is unconfigured the app still runs: sendMail returns
     { sent: false, reason: "unconfigured" } and logs one generic warning
     per process (not per attempt — a forgot-password flood must not fill
     the log).
   - Credentials are read from process.env at USE time (same pattern as
     oauth-providers.js), so the enabled/disabled state follows the live
     environment.
*/
import nodemailer from "nodemailer";

const RESET_TTL_LABEL = "1 hour";
const SETUP_TTL_LABEL = "24 hours";

let cachedTransport = null;
let cachedTransportKey = null;
let warnedUnconfigured = false;
/* Test seam (same pattern as animegg._setAnivexaBaseUrlForTests): the e2e
   suite injects a capture transport so no real SMTP is ever used in tests.
   Production never calls it. */
let testTransport = null;

export function _setMailTransportForTests(transport) {
  testTransport = transport || null;
}

function mailConfig() {
  const host = (process.env.SMTP_HOST || "").trim();
  const from = (process.env.MAIL_FROM || "").trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE === "true";
  const user = (process.env.SMTP_USER || "").trim();
  const pass = process.env.SMTP_PASS || "";
  return { host, from, port: Number.isFinite(port) && port > 0 ? port : 587, secure, user, pass };
}

export function isMailConfigured() {
  if (testTransport) return true;
  const { host, from } = mailConfig();
  return Boolean(host && from);
}

function getTransport() {
  if (testTransport) return testTransport;
  const cfg = mailConfig();
  const key = [cfg.host, cfg.port, cfg.secure, cfg.user].join("|");
  if (!cachedTransport || cachedTransportKey !== key) {
    const options = { host: cfg.host, port: cfg.port, secure: cfg.secure };
    if (cfg.user) options.auth = { user: cfg.user, pass: cfg.pass };
    cachedTransport = nodemailer.createTransport(options);
    cachedTransportKey = key;
  }
  return cachedTransport;
}

/* Send one message. Never throws for a missing/broken mail setup — it
   returns { sent: false } and the caller carries on (the forgot-password
   endpoint always answers the same generic message either way). */
export async function sendMail({ to, subject, text, html }) {
  if (!isMailConfigured()) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn("Mail is not configured (SMTP_HOST / MAIL_FROM missing) — email not sent.");
    }
    return { sent: false, reason: "unconfigured" };
  }
  try {
    const { from } = mailConfig();
    await getTransport().sendMail({ from, to, subject, text, ...(html ? { html } : {}) });
    return { sent: true };
  } catch (err) {
    /* Log the error CODE only — the message can carry server text that
       echoes the recipient or the SMTP dialogue. */
    console.error("Mail send failed:", err && err.code ? String(err.code) : "unknown");
    return { sent: false, reason: "send_failed" };
  }
}

/* The two password emails. Plain text plus an HTML version in the AniFlick
   theme (dark obsidian + lime), same structure as Brevo's reset mail:
   wordmark, heading, greeting, body, expiry, one big button, ignore line,
   plain-link fallback, help footer. Table layout + inline styles only —
   mail clients strip <style>. The name is user-controlled, so it is
   HTML-escaped before use; the link is server-generated. */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function passwordEmailHtml({ link, purpose, name }) {
  const isSetup = purpose === "setup";
  const heading = isSetup ? "Set your password" : "Reset your password";
  const button = isSetup ? "SET YOUR PASSWORD" : "RESET YOUR PASSWORD";
  const ttl = isSetup ? SETUP_TTL_LABEL : RESET_TTL_LABEL;
  const body = isSetup
    ? "You signed in to AniFlick with a social account. You can also set a password, so you can sign in with your email address. Click the button below to set one."
    : "We received your request to reset your AniFlick account password. Click the button below to set a new one.";
  const ignore = isSetup
    ? "If you didn't sign up for AniFlick, you can ignore this email. Nothing will change unless you use the link."
    : "If you didn't ask for this, you can safely ignore this email — your password won't change.";
  const greeting = name ? `Hi ${escapeHtml(name)},` : "Hi there,";
  const safeLink = escapeHtml(link);
  return [
    "<!DOCTYPE html>",
    "<html><body style=\"margin:0;padding:0;background-color:#0c0d12;\">",
    "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background-color:#0c0d12;\">",
    "<tr><td align=\"center\" style=\"padding:32px 16px;\">",
    "<table role=\"presentation\" width=\"600\" cellpadding=\"0\" cellspacing=\"0\" style=\"width:100%;max-width:600px;background-color:#171a23;border:1px solid #262a35;border-radius:12px;\">",
    "<tr><td align=\"center\" style=\"padding:36px 32px 8px 32px;\"><span style=\"font-family:Arial,Helvetica,sans-serif;font-size:40px;font-weight:800;letter-spacing:-1px;color:#ffffff;\">ani<span style=\"color:#cae962;\">!</span>flick</span></td></tr>",
    `<tr><td align="center" style="padding:16px 32px 0 32px;"><span style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:700;color:#cae962;">${heading}</span></td></tr>`,
    `<tr><td style="padding:24px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#e5e7eb;">${greeting}</td></tr>`,
    `<tr><td style="padding:12px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#c9cdd6;">${body}</td></tr>`,
    `<tr><td style="padding:12px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#9ca3af;">This link expires in ${ttl}.</td></tr>`,
    `<tr><td align="center" style="padding:28px 32px 8px 32px;"><a href="${safeLink}" style="display:inline-block;background-color:#cae962;color:#0c0d12;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;letter-spacing:1px;text-decoration:none;padding:14px 36px;border-radius:999px;">${button}</a></td></tr>`,
    `<tr><td style="padding:20px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#c9cdd6;">${ignore}</td></tr>`,
    `<tr><td style="padding:20px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#9ca3af;">Button not working? Copy and paste this link into your browser:<br><a href="${safeLink}" style="color:#cae962;word-break:break-all;">${safeLink}</a></td></tr>`,
    "<tr><td style=\"padding:28px 32px 32px 32px;border-top:1px solid #262a35;\"><p style=\"margin:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#e5e7eb;\">Need help?</p><p style=\"margin:8px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#9ca3af;\">Join our <a href=\"https://discord.com/invite/48yKxyar5g\" style=\"color:#cae962;\">Discord server</a> and ask there.</p><p style=\"margin:16px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6b7280;\">AniFlick — Watch Anime Online Free</p></td></tr>",
    "</table></td></tr></table></body></html>",
  ].join("\n");
}

export function passwordEmailText({ link, purpose, name }) {
  const greeting = name ? `Hi ${name},` : "Hi there,";
  if (purpose === "setup") {
    return {
      subject: "Set a password for your AniFlick account",
      text: [
        greeting,
        "",
        "You signed in to AniFlick with a social account.",
        "You can also set a password, so you can sign in with your email address.",
        "",
        `Use this link to set a password (it works for ${SETUP_TTL_LABEL}):`,
        "",
        link,
        "",
        "If you didn't sign up for AniFlick, you can ignore this email.",
        "Nothing will change unless you use the link.",
      ].join("\n"),
    };
  }
  return {
    subject: "Reset your AniFlick password",
    text: [
      greeting,
      "",
      "You asked to reset your AniFlick password.",
      "",
      `Use this link to set a new password (it works for ${RESET_TTL_LABEL}):`,
      "",
      link,
      "",
      "If you didn't ask for this, you can ignore this email — your password won't change.",
    ].join("\n"),
  };
}

export async function sendPasswordEmail({ to, link, purpose, name }) {
  const { subject, text } = passwordEmailText({ link, purpose, name });
  const html = passwordEmailHtml({ link, purpose, name });
  return sendMail({ to, subject, text, html });
}
