import {
  API_RATE_MAX,
  API_RATE_WINDOW_MS,
  GLOBAL_RATE_MAX,
  GLOBAL_RATE_WINDOW_MS,
} from "./config.js";
import { createRateLimiter } from "./ratelimit.js";

const SCANNER_EXT_RE = /\.(php|asp|aspx|jsp|cgi|sql|bak|env)$/i;
const ENV_VARIANT_RE = /(?:^|\/)\.env(?:\.[^/]*)?$/i;

const BLOCKED_SEGMENTS = new Set([
  "wp-admin",
  "wp-login",
  "wp-content",
  "wp-includes",
  "xmlrpc",
  "phpmyadmin",
  "adminer",
  ".git",
  ".svn",
  ".aws",
  ".ssh",
  "vendor",
  "cgi-bin",
]);

const ALLOWLISTED_BOTS = [
  "googlebot",
  "bingbot",
  "duckduckbot",
  "applebot",
  "yandexbot",
  "baiduspider",
  "facebookexternalhit",
  "twitterbot",
  "whatsapp",
  "telegrambot",
  "discordbot",
  "linkedinbot",
  "slackbot",
  "pinterestbot",
  "redditbot",
];

const BAD_UA_TERMS = [
  "sqlmap",
  "nikto",
  "nmap",
  "masscan",
  "zgrab",
  "hydra",
  "dirbuster",
  "gobuster",
  "wfuzz",
  "nuclei",
  "apachebench",
  "zmeu",
  "havij",
  "acunetix",
  "netsparker",
  "wpscan",
  "joomscan",
  "droopescan",
];

/**
 * Safely URI-decodes a request path without throwing on malformed percent sequences.
 */
export function decodePathSafe(rawPath) {
  if (typeof rawPath !== "string") return "/";
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

/**
 * Normalizes an IP address string (strips IPv4-mapped IPv6 prefix and brackets).
 */
export function normalizeIp(rawIp) {
  return String(rawIp || "").replace(/^::ffff:/i, "").replace(/^\[|\]$/g, "");
}

/**
 * Returns true if the IP represents localhost loopback (127.0.0.1 or ::1).
 */
export function isLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  return ip === "127.0.0.1" || ip === "::1";
}

/**
 * Returns true for common vulnerability-scanner probe paths (case-insensitive,
 * evaluated on the decoded path). Allows /.well-known/ and normal HTML/static/API paths.
 */
export function isScannerPath(rawPath) {
  const decoded = decodePathSafe(rawPath).toLowerCase();
  const normalized = decoded.replace(/\/+$/, "") || "/";

  if (SCANNER_EXT_RE.test(normalized) || ENV_VARIANT_RE.test(normalized)) {
    return true;
  }

  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (BLOCKED_SEGMENTS.has(seg)) {
      return true;
    }
    // Block dotfile/dotdir segments (e.g. /.env, /.htaccess) while preserving
    // /.well-known/ at root and leaving "." / ".." traversal segments to 404.
    if (seg.startsWith(".") && seg !== "." && seg !== "..") {
      if (!(i === 0 && seg === ".well-known")) {
        return true;
      }
    }
  }

  return false;
}

function readUserAgentString(ua) {
  if (Array.isArray(ua)) return ua.join(" ");
  return typeof ua === "string" ? ua : "";
}

/**
 * Returns true when User-Agent matches an allowlisted crawler or link-preview bot.
 * Allowlisted bots bypass bad-UA checks and bot-guard rate limits (not scanner paths).
 */
export function isAllowlistedBot(userAgent) {
  const lower = readUserAgentString(userAgent).toLowerCase();
  if (!lower) return false;
  return ALLOWLISTED_BOTS.some((bot) => lower.includes(bot));
}

/**
 * Returns true when User-Agent matches a known scanner/attack tool.
 * Checks the allowlist first so an allowlisted bot is never classified as bad.
 */
export function isBadUserAgent(userAgent) {
  const ua = readUserAgentString(userAgent);
  if (isAllowlistedBot(ua)) return false;
  const lower = ua.toLowerCase();
  return BAD_UA_TERMS.some((term) => lower.includes(term));
}

/**
 * Returns true if the request path targets the /api/* or /auth/* namespaces.
 */
export function isApiOrAuthPath(reqPath) {
  const lower = String(reqPath || "").toLowerCase();
  return lower === "/api" || lower.startsWith("/api/") || lower === "/auth" || lower.startsWith("/auth/");
}

/**
 * Returns true for GET /api/health checks, which are exempt from empty-UA
 * blocking and bot-guard rate limits.
 */
export function isHealthCheck(req) {
  return req.method === "GET" && req.path === "/api/health";
}

function defaultGetIp(req) {
  return normalizeIp(req.ip || (req.socket && req.socket.remoteAddress) || "unknown");
}

/**
 * Creates the Express bot-protection middleware:
 * 1) Scanner-path block -> 403 { ok: false, error: "forbidden" }
 * 2) Allowlist-first UA check + bad/empty UA block -> 403 { ok: false, error: "forbidden" }
 * 3) Coarse per-IP rate limits (/api/* & /auth/* vs pages/static) -> 429 { ok: false, error: "too_many_requests" }
 */
export function createBotGuard({
  apiMax = API_RATE_MAX,
  apiWindowMs = API_RATE_WINDOW_MS,
  globalMax = GLOBAL_RATE_MAX,
  globalWindowMs = GLOBAL_RATE_WINDOW_MS,
  getIp = defaultGetIp,
} = {}) {
  const apiLimiter = createRateLimiter({ max: apiMax, windowMs: apiWindowMs });
  const globalLimiter = createRateLimiter({ max: globalMax, windowMs: globalWindowMs });

  return function botGuardMiddleware(req, res, next) {
    if (isScannerPath(req.path)) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }

    const ua = readUserAgentString(req.headers && req.headers["user-agent"]);
    const allowlisted = isAllowlistedBot(ua);
    const health = isHealthCheck(req);

    if (!allowlisted) {
      if (!ua.trim()) {
        if (health) return next();
        return res.status(403).json({ ok: false, error: "forbidden" });
      }
      if (isBadUserAgent(ua)) {
        return res.status(403).json({ ok: false, error: "forbidden" });
      }
    }

    // Allowlisted crawlers and GET /api/health are exempt from coarse rate limits.
    if (allowlisted || health) {
      return next();
    }

    /* Exempt loopback IPs (127.0.0.1, ::1) from the coarse rate limiters only
       (scanner-path and UA blocks above still apply to loopback). Direct local
       access (e.g. health probes, local test traffic) stays unthrottled; behind
       Caddy, req.ip is the real remote client and X-Forwarded-For spoofing cannot
       forge loopback because `trust proxy = 1` selects the Caddy-appended entry. */
    const ip = getIp(req);
    if (isLoopbackIp(ip)) {
      return next();
    }

    const limiter = isApiOrAuthPath(req.path) ? apiLimiter : globalLimiter;
    const rl = limiter.check(ip);
    if (!rl.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil(rl.retryAfterMs / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({ ok: false, error: "too_many_requests" });
    }

    next();
  };
}
