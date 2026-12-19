/* Cloudflare Turnstile helpers: public site-key lookup and server-side token
   verification. Keys are read from process.env at call time so tests and live
   environments stay dynamic. Never log TURNSTILE_SECRET_KEY. */
import { forbidden } from "./utils.js";

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 10000;
const TURNSTILE_FAIL_MSG = "Bot verification failed. Please try again.";

const knownCodes = new Set(["missing-input-secret", "invalid-input-secret", "missing-input-response",
  "invalid-input-response", "bad-request", "timeout-or-duplicate", "internal-error"]);
const windowMs = 5 * 60 * 1000;
let windowStarted = Date.now();
let attempts = 0;
let failures = 0;
let alerted = false;
let allowUnconfiguredForTests = false;
export function allowUnconfiguredTurnstileForTests() {
  if (process.env.NODE_ENV !== "test") throw new Error("Test-only Turnstile override");
  allowUnconfiguredForTests = true;
}

function recordVerification(codes = []) {
  if (Date.now() - windowStarted >= windowMs) {
    windowStarted = Date.now();
    attempts = failures = 0;
    alerted = false;
  }
  attempts++;
  if (!codes.length) return;
  failures++;
  // Codes are fixed labels, never the response body, token, IP or secret.
  console.warn(JSON.stringify({ event: "turnstile_siteverify_failure", codes, attempts, failures }));
  if (!alerted && attempts >= 10 && failures / attempts >= 0.5) {
    alerted = true;
    console.error(JSON.stringify({ event: "turnstile_siteverify_alert", attempts, failures, windowMs }));
  }
}

export function getTurnstileSiteKey() {
  return (process.env.TURNSTILE_SITE_KEY || "").trim();
}

export function getTurnstileSecretKey() {
  return (process.env.TURNSTILE_SECRET_KEY || "").trim();
}

export async function verifyTurnstile({ token, remoteip, fetchImpl = fetch } = {}) {
  const secret = getTurnstileSecretKey();
  if (!secret) {
    if (process.env.NODE_ENV === "test" && allowUnconfiguredForTests) return { ok: true, skipped: true };
    recordVerification(["missing-configuration"]);
    throw forbidden(TURNSTILE_FAIL_MSG);
  }

  const responseToken = typeof token === "string" ? token.trim() : "";
  if (!responseToken || responseToken.length > 2048) {
    throw forbidden(TURNSTILE_FAIL_MSG);
  }

  const payload = { secret, response: responseToken };
  if (remoteip && remoteip !== "unknown") {
    payload.remoteip = remoteip;
  }

  let data = null;
  try {
    const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error("siteverify-http-failure");
    data = await res.json().catch(() => null);
  } catch (err) {
    recordVerification(["siteverify-unavailable"]);
    throw forbidden(TURNSTILE_FAIL_MSG);
  }

  if (!data || data.success !== true) {
    const codes = Array.isArray(data?.["error-codes"]) ? data["error-codes"].filter(code => knownCodes.has(code)) : [];
    recordVerification(codes.length ? codes : ["invalid-siteverify-response"]);
    throw forbidden(TURNSTILE_FAIL_MSG);
  }

  const hostname = process.env.NODE_ENV === "production" ? "aniflick.duckdns.org" : process.env.TURNSTILE_HOSTNAME;
  if (hostname && data.hostname !== hostname) {
    recordVerification(["hostname-mismatch"]);
    throw forbidden(TURNSTILE_FAIL_MSG);
  }
  recordVerification();

  return { ok: true, skipped: false };
}
