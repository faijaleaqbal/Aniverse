import express from "express";
import path from "node:path";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  HOST,
  PORT,
  SITE_ROOT,
  SESSION_COOKIE,
  SESSION_TTL_DAYS,
  SESSION_REFRESH_BELOW_MS,
  COOKIE_SECURE,
  IS_PROD,
  PASSWORD_MIN,
  PASSWORD_MAX,
  NAME_MIN,
  NAME_MAX,
  COMMENT_NAME_MAX,
  COMMENT_TEXT_MAX,
  COMMENT_RATE_LIMIT_MS,
  LOGIN_MAX_ATTEMPTS,
  LOGIN_WINDOW_MS,
  REGISTER_MAX_ATTEMPTS,
  REGISTER_WINDOW_MS,
  FORGOT_PASSWORD_MAX_ATTEMPTS,
  FORGOT_PASSWORD_WINDOW_MS,
  RESET_PASSWORD_MAX_ATTEMPTS,
  RESET_PASSWORD_WINDOW_MS,
  TRUST_PROXY,
  HISTORY_LIMIT,
  HISTORY_PER_USER_CAP,
  CONTINUE_LIMIT,
  PROGRESS_MAX_ATTEMPTS,
  PROGRESS_WINDOW_MS,
  COVER_MAX_ATTEMPTS,
  COVER_WINDOW_MS,
  ANIME_GG_MAX_ATTEMPTS,
  ANIME_GG_WINDOW_MS,
  DUB_CHECK_MAX_ATTEMPTS,
  DUB_CHECK_WINDOW_MS,
  HINDI_MAX_ATTEMPTS,
  HINDI_WINDOW_MS,
  ZOKO_EMBED_ORIGIN,
  ZOKO_DEFAULT_SOURCE,
  ZOKO_DEFAULT_TRACK,
  ZOKO_DEFAULT_COLOR,
} from "./config.js";
import { db } from "./db.js";
import { resolveSlug, VERIFIED_ANILIST_BY_MAL } from "./catalog.js";
import { buildEmbedUrl, ZOKO_SOURCES, ZOKO_TRACKS } from "./zoko.js";
import { checkDubAvailability } from "./dub-check.js";
import { resolveAnimegg } from "./animegg.js";
import { createRateLimiter } from "./ratelimit.js";
import { createBotGuard } from "./botguard.js";
import { mountOAuthRoutes } from "./oauth.js";
import { isPlaceholderEmail } from "./oauth-providers.js";
import { isMailConfigured, sendPasswordEmail } from "./mailer.js";
import {
  createResetToken,
  findValidResetToken,
  invalidateUserTokens,
  resetLink,
  applyPasswordReset,
} from "./password-reset.js";
import {
  AniListBusyError,
  searchAniList,
  relatedSearchTerms,
  SEARCH_PAGE_SIZE,
  getAniListRetryAfterMs,
  browseAniList,
  browseAniListSmart,
  withRealYearTotal,
  getLiveTitle,
  getAniListTitlesByIds,
  normalizeBrowseArgs,
  getLiveTrailer,
  getAiringSchedule,
  warmAniListCaches,
  azAniList,
  AZ_PAGE_SIZE,
  normalizeAzLetter,
  getAniListGenres,
  browseViewFormat,
} from "./anilist.js";
import {
  ApiError,
  badRequest,
  unauthorized,
  notFound,
  conflict,
  nowIso,
  addMs,
  randomToken,
  hashPassword,
  verifyPassword,
  burnPasswordCheck,
  normalizeEmail,
  cleanText,
  escapeHtml,
  tooManyRequests,
  parseCookies,
  toInt,
  userView,
  titleView,
} from "./utils.js";
import { getTurnstileSiteKey, verifyTurnstile } from "./turnstile.js";
import { passwordGuidance, isBreachedPassword, validateNewPassword } from "./password-policy.js";
import { CANONICAL_ORIGIN, catalogueCards, pageTemplate, renderDetailHtml, renderSitemap } from "./seo.js";
import { hindiMappedAniListIds, resolveTmdbInfo } from "./tmdb.js";
import { checkVidstream3Availability, startHindiRechecks, verifiedHindiMappingIds, withHindiAvailability } from "./hindi.js";

const app = express();

/* Behind Caddy the peer is the proxy; trust X-Forwarded-For only when the
   operator explicitly enables it (see config.TRUST_PROXY).
   SECURITY (audit C1): trust exactly ONE hop (Caddy), never `true`. With
   `trust proxy: true` Express uses the LEFTMOST X-Forwarded-For entry, which
   the client controls — Caddy appends the real IP but never strips a
   client-supplied one, so any attacker could spoof req.ip and bypass every
   IP-based rate limit. `1` makes Express use the LAST entry (the one Caddy
   appended) and ignore client-supplied entries. */
app.set("trust proxy", TRUST_PROXY ? 1 : false);

const PLAYER_ORIGINS = "https://zokoanime.video https://embed.animetvplus.site https://blakiteapi.xyz https://nxsha.space";
const cspHeader = (watch) => [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: https://s4.anilist.co",
  `frame-src https://challenges.cloudflare.com${watch ? ` ${PLAYER_ORIGINS}` : ""}`,
  "frame-ancestors 'none'",
  `connect-src 'self'${watch ? " https://zokoanime.video https://hugh.cdn.rumble.cloud" : ""}`,
  `media-src 'self' blob:${watch ? " https://hugh.cdn.rumble.cloud" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/* Security & default Cache-Control headers for all responses (Caddy copies
   upstream headers verbatim, so set once here). X-Content-Type-Options is
   set in-app (not only in Caddy) so the app is safe without the proxy too
   (audit C4-cover). */
app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", cspHeader(false));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  if (IS_PROD || req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  if (req.path.startsWith("/api/") || req.path.startsWith("/auth/")) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  }
  next();
});

/* Client IP for the rate limits. req.ip already honours X-Forwarded-For when
   trust proxy is on; normalise the IPv6-mapped loopback forms so one client
   cannot split its quota across ::1 / ::ffff:127.0.0.1. */
function clientIp(req) {
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || "unknown";
  return String(raw).replace(/^::ffff:/i, "").replace(/^\[|\]$/g, "");
}

/* In-memory throttles. A restart clears them — fine for abuse control. */
const loginIpLimiter = createRateLimiter({ max: LOGIN_MAX_ATTEMPTS, windowMs: LOGIN_WINDOW_MS });
const loginAccountLimiter = createRateLimiter({ max: LOGIN_MAX_ATTEMPTS, windowMs: LOGIN_WINDOW_MS });
const registerLimiter = createRateLimiter({ max: REGISTER_MAX_ATTEMPTS, windowMs: REGISTER_WINDOW_MS });
const commentLimiter = createRateLimiter({ max: 1, windowMs: COMMENT_RATE_LIMIT_MS });
const reportLimiter = createRateLimiter({ max: 5, windowMs: 60 * 1000 });
const ageLimiter = createRateLimiter({ max: 15, windowMs: 60 * 60 * 1000 });
const requestLimiter = createRateLimiter({ max: 1, windowMs: COMMENT_RATE_LIMIT_MS });
const voteLimiter = createRateLimiter({ max: 20, windowMs: 60 * 1000 });
const usernameLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
/* Forgot-password is limited per IP AND per email address (whichever trips
   first); the reset endpoint is limited per IP. */
const forgotPasswordIpLimiter = createRateLimiter({ max: FORGOT_PASSWORD_MAX_ATTEMPTS, windowMs: FORGOT_PASSWORD_WINDOW_MS });
const forgotPasswordEmailLimiter = createRateLimiter({ max: FORGOT_PASSWORD_MAX_ATTEMPTS, windowMs: FORGOT_PASSWORD_WINDOW_MS });
const resetPasswordLimiter = createRateLimiter({ max: RESET_PASSWORD_MAX_ATTEMPTS, windowMs: RESET_PASSWORD_WINDOW_MS });
/* Per-user progress sync + expensive unauthenticated probe/proxy routes
   (audit D2, C4-cover, hunter C). Generous caps — normal use stays far below. */
const progressLimiter = createRateLimiter({ max: PROGRESS_MAX_ATTEMPTS, windowMs: PROGRESS_WINDOW_MS });
const coverLimiter = createRateLimiter({ max: COVER_MAX_ATTEMPTS, windowMs: COVER_WINDOW_MS });
const animeggLimiter = createRateLimiter({ max: ANIME_GG_MAX_ATTEMPTS, windowMs: ANIME_GG_WINDOW_MS });
const dubCheckLimiter = createRateLimiter({ max: DUB_CHECK_MAX_ATTEMPTS, windowMs: DUB_CHECK_WINDOW_MS });
const hindiLimiter = createRateLimiter({ max: HINDI_MAX_ATTEMPTS, windowMs: HINDI_WINDOW_MS });

// Bot protection (scanner paths, bad/empty UA, coarse per-IP limits)
app.use(createBotGuard({ getIp: clientIp }));

// Body parser (default to {} for non-JSON requests so routes never 500 on req.body.*)
app.use(express.json({ limit: "100kb" }));
// Explicit browser opt-in header is required on every API mutation. Cross-origin
// scripts cannot set it without a successful CORS preflight (we expose no CORS).
app.use((req, res, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && /^\/api\//i.test(req.path)) {
    if (req.get("X-AniFlick-Request") !== "1" || req.get("Sec-Fetch-Site") === "cross-site") {
      return next(new ApiError(403, "CSRF", "Please reload the page and retry."));
    }
  }
  next();
});
app.use((req, res, next) => {
  if (req.body == null || typeof req.body !== "object") {
    req.body = {};
  }
  next();
});

// Cookie parsing middleware
app.use((req, res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  next();
});

// Session helpers
function setSessionCookie(res, token, expiresAt) {
  const expires = new Date(expiresAt).toUTCString();
  const flags = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${expires}`,
  ];
  if (COOKIE_SECURE) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function clearSessionCookie(res) {
  const flags = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ];
  if (COOKIE_SECURE) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

/* One session-creation path for local AND social login: same token shape,
   same 30-day TTL, same cookie. (Extracted from the identical blocks that
   register/login used to carry inline.) */
function createUserSession(req, res, userId) {
  const now = nowIso();
  const token = randomToken(32);
  const expiresAt = addMs(now, SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  db.transaction(() => {
    if (req.session) db.prepare("DELETE FROM sessions WHERE id = ?").run(req.session.id);
    db.prepare(`
    INSERT INTO sessions (id, user_id, expires_at, created_at, ip, user_agent)
    VALUES (?, ?, ?, ?, ?, ?)
    `).run(token, userId, expiresAt, now, req.ip || "", req.headers["user-agent"] || "");
  })();
  setSessionCookie(res, token, expiresAt);
  return { token, expiresAt };
}

// Authentication & Session Middleware
app.use((req, res, next) => {
  const token = req.cookies[SESSION_COOKIE];
  req.user = null;
  req.session = null;

  if (!token) return next();

  try {
    const session = db
      .prepare(`
        SELECT s.id, s.user_id, s.expires_at, s.created_at AS session_created_at,
               u.id as u_id, u.email, u.name, u.avatar_tone, u.created_at AS user_created_at, u.updated_at
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.id = ?
      `)
      .get(token);

    if (!session) {
      clearSessionCookie(res);
      return next();
    }

    const expiresTime = Date.parse(session.expires_at);
    if (Date.now() > expiresTime) {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(token);
      clearSessionCookie(res);
      return next();
    }

    req.session = { id: session.id, userId: session.user_id, expiresAt: session.expires_at };
    req.user = {
      id: session.u_id,
      email: session.email,
      name: session.name,
      avatarTone: session.avatar_tone,
      createdAt: session.user_created_at,
      updatedAt: session.updated_at,
    };

    // Auto-refresh session if close to expiry — but NEVER beyond the absolute
    // lifetime cap (created_at + SESSION_TTL_DAYS), so an actively-used
    // session still eventually expires instead of living forever (audit C3).
    if (expiresTime - Date.now() < SESSION_REFRESH_BELOW_MS) {
      const absoluteMax = Date.parse(session.session_created_at) + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
      if (absoluteMax <= Date.now()) {
        db.prepare("DELETE FROM sessions WHERE id = ?").run(token);
        req.session = null;
        req.user = null;
        clearSessionCookie(res);
        return next();
      }
      const wanted = Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
      const newExpires = new Date(Math.min(wanted, absoluteMax)).toISOString();
      db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(newExpires, token);
      setSessionCookie(res, token, newExpires);
    }
  } catch (err) {
    console.error("Session lookup failed");
  }

  next();
});

function requireAuth(req, res, next) {
  if (!req.user) {
    throw unauthorized("Please sign in to access this feature.");
  }
  next();
}

const AGE_COOKIE = "av_age_confirmation";
const tokenHash = token => createHash("sha256").update(token).digest("hex");
function ageConfirmed(req) {
  const token = req.cookies[AGE_COOKIE];
  return typeof token === "string" && token.length === 43 && !!db.prepare(
    "SELECT 1 FROM age_confirmations WHERE token_hash = ? AND expires_at > ?"
  ).get(tokenHash(token), nowIso());
}

function requireTitleAge(req, title) {
  if (!title) throw notFound("Title not found.");
  if (title.is18plus && !ageConfirmed(req)) {
    throw new ApiError(403, "AGE_CONFIRMATION_REQUIRED", "Confirm that you are 18 or older to watch this title.");
  }
}

async function titleByLiveId(id) {
  const index = catalogIndex();
  const row = index.byAnilist.get(id) || index.rows.find(item => titleView(item).anilistId === id);
  if (row) return titleView(row);
  const live = await getLiveTitle(id);
  return live && withCatalogSlug(live, index);
}

app.get("/api/player/authorize", async (req, res, next) => {
  try {
    const id = positiveParam(req.query.live);
    const title = id ? await titleByLiveId(id) : titleView(db.prepare("SELECT * FROM titles WHERE slug = ?").get(resolveSlug(String(req.query.slug || ""))));
    requireTitleAge(req, title);
    const episode = positiveParam(req.query.ep);
    if (!episode || episode > airedEpisodeLimit(title)) throw notFound("Episode not found.");
    res.json({ ok: true });
  } catch (err) { next(err); }
});

app.post("/api/age/confirm", (req, res) => {
  if (req.body.confirmed !== true) throw badRequest("Age confirmation is required.");
  if (ageConfirmed(req)) return res.json({ ok: true });
  const limit = ageLimiter.check(clientIp(req));
  if (!limit.allowed) throw tooManyRequests("Please wait before confirming again.", Math.ceil(limit.retryAfterMs / 1000));
  const token = randomToken(32);
  const expires = addMs(nowIso(), 30 * 24 * 60 * 60 * 1000);
  db.transaction(() => {
    db.prepare("DELETE FROM age_confirmations WHERE expires_at <= ?").run(nowIso());
    db.prepare("INSERT INTO age_confirmations VALUES (?, ?)").run(tokenHash(token), expires);
  })();
  res.cookie(AGE_COOKIE, token, { httpOnly: true, secure: COOKIE_SECURE, sameSite: "lax", path: "/", expires: new Date(expires) });
  res.json({ ok: true });
});

/* ==========================================================================
   AUTH ROUTES
   ========================================================================== */

app.get("/api/auth/turnstile-key", (req, res) => {
  const siteKey = getTurnstileSiteKey();
  if (!siteKey) {
    return res.json({ enabled: false });
  }
  res.json({ enabled: true, siteKey });
});
app.get("/api/auth/password-policy", (req, res) => res.json(passwordGuidance));

app.post("/api/auth/register", async (req, res, next) => {
  try {
    const ip = clientIp(req);
    /* 5 registration attempts per IP per hour — counted before any work so
       a flood cannot burn password hashing. */
    const rl = registerLimiter.check(`ip:${ip}`);
    if (!rl.allowed) {
      throw tooManyRequests(
        "Too many accounts created from this address. Please try again later.",
        Math.ceil(rl.retryAfterMs / 1000)
      );
    }
    await verifyTurnstile({ token: req.body["cf-turnstile-response"], remoteip: ip });

    const email = normalizeEmail(req.body.email);
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const name = cleanText(req.body.name);

    if (!email || !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) {
      throw badRequest("A valid email address is required.");
    }
    if (!name || name.length < NAME_MIN || name.length > NAME_MAX) {
      throw badRequest(`Display name must be between ${NAME_MIN} and ${NAME_MAX} characters.`);
    }
    if (!password || Array.from(password).length < PASSWORD_MIN || Array.from(password).length > PASSWORD_MAX) {
      throw badRequest(`Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.`);
    }

    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (existing) {
      /* Generic response (audit C4): no EMAIL_IN_USE code, no session — the
         caller cannot tell from the body whether the address was already
         registered. (The 201-vs-200 status still differs from a fresh
         registration; fully closing that needs dropping auto-sign-in.) */
      return res.status(200).json({
        ok: true,
        message: "An account with this email already exists. Please sign in instead.",
      });
    }
    /* Placeholder .invalid addresses belong to social accounts with no email
       (audit C9): they must never be registrable locally, or the victim's
       first social login breaks on a UNIQUE conflict. */
    if (isPlaceholderEmail(email)) {
      throw badRequest("That email address can't be used to register.");
    }

    await validateNewPassword(password);
    const passwordHash = await hashPassword(password);
    const now = nowIso();
    const avatarTone = Math.floor(Math.random() * 12) + 1;

    const result = db.prepare(`
      INSERT INTO users (email, password_hash, name, avatar_tone, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(email, passwordHash, name, avatarTone, now, now);

    const user = {
      id: result.lastInsertRowid,
      email,
      name,
      avatar_tone: avatarTone,
      created_at: now,
      updated_at: now,
    };

    // Create session (same path as local login and OAuth)
    createUserSession(req, res, user.id);
    res.status(201).json({ ok: true, user: userView(user) });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/login", async (req, res, next) => {
  try {
    const ip = clientIp(req);

    /* 5 attempts per 15 minutes, per IP AND per account — whichever trips
       first. The per-IP limiter counts every attempt up front (flood
       protection). The per-ACCOUNT limiter counts only FAILURES (audit C5):
       it is checked after the credential check, so a correct password always
       works even while the account bucket is tripped — otherwise anyone
       could lock any account out for 15 minutes with 5 Turnstile solves. */
    const email = normalizeEmail(req.body.email);
    const ipCheck = loginIpLimiter.check(`ip:${ip}`);
    if (!ipCheck.allowed) {
      throw tooManyRequests(
        "Too many sign-in attempts. Please wait a few minutes and try again.",
        Math.ceil(ipCheck.retryAfterMs / 1000)
      );
    }
    await verifyTurnstile({ token: req.body["cf-turnstile-response"], remoteip: ip });

    const password = typeof req.body.password === "string" ? req.body.password : "";

    if (!email || !password) {
      throw badRequest("Email and password are required.");
    }

    const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    if (!user) {
      await burnPasswordCheck(password);
      recordLoginFailure(email);
      throw unauthorized("Invalid email or password.");
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      recordLoginFailure(email);
      throw unauthorized("Invalid email or password.");
    }

    /* Success clears the per-ACCOUNT counter (the IP counter is left alone:
       one household behind a proxy must not be locked out because one member
       mistyped, but a correct password always earns a fresh set of tries). */
    loginAccountLimiter.reset(`acct:${email}`);

    let upgradeRequired = Array.from(password).length < PASSWORD_MIN || Boolean(user.password_upgrade_required);
    if (!upgradeRequired) {
      try { upgradeRequired = await isBreachedPassword(password); }
      catch { /* Existing accounts continue to work during a breach service outage. */ }
    }
    if (db.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id)?.password_hash !== user.password_hash) {
      throw unauthorized("Invalid email or password.");
    }
    if (upgradeRequired) db.prepare("UPDATE users SET password_upgrade_required = 1 WHERE id = ?").run(user.id);
    createUserSession(req, res, user.id);
    res.json({ ok: true, user: userView(user), passwordUpgradeRequired: upgradeRequired });
  } catch (err) {
    next(err);
  }
});

/* Count one failed sign-in against the per-account bucket; throw 429 once
   the bucket is tripped. Called only for failures, so a correct password
   is never blocked by a tripped bucket (audit C5). */
function recordLoginFailure(email) {
  const acctCheck = loginAccountLimiter.check(`acct:${email}`);
  if (!acctCheck.allowed) {
    throw tooManyRequests(
      "Too many sign-in attempts. Please wait a few minutes and try again.",
      Math.ceil(acctCheck.retryAfterMs / 1000)
    );
  }
}

app.post("/api/auth/logout", (req, res) => {
  if (req.session) {
    db.prepare("DELETE FROM sessions WHERE id = ?").run(req.session.id);
  }
  clearSessionCookie(res);
  const ageToken = req.cookies[AGE_COOKIE];
  if (ageToken) db.prepare("DELETE FROM age_confirmations WHERE token_hash = ?").run(tokenHash(ageToken));
  res.clearCookie(AGE_COOKIE, { path: "/", httpOnly: true, secure: COOKIE_SECURE, sameSite: "lax" });
  res.json({ ok: true });
});

/* App login exchange: the Android app opens the provider login in a Custom
   Tab; the OAuth callback redirects to aniflick://oauth?code=<one-time code>
   and the app exchanges that code here for a session. The code is
   single-use and expires in 5 minutes; the session token itself never
   appears in a URL. Returns the token in the JSON body (the app has no
   cookie jar for API calls). */
app.post("/api/auth/app-exchange", (req, res) => {
  const code = typeof req.body.code === "string" ? req.body.code : "";
  if (!code) throw badRequest("Missing code.");
  db.prepare("DELETE FROM app_auth_codes WHERE expires_at <= ?").run(nowIso());
  const row = db
    .prepare("SELECT code, user_id, expires_at FROM app_auth_codes WHERE code = ?")
    .get(code);
  db.prepare("DELETE FROM app_auth_codes WHERE code = ?").run(code);
  if (!row || Date.parse(row.expires_at) <= Date.now()) {
    throw unauthorized("Invalid or expired code.");
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(row.user_id);
  if (!user) throw unauthorized("Invalid or expired code.");
  const { token } = createUserSession(req, res, user.id);
  res.json({ ok: true, token, user: userView(user) });
});

/* Log out everywhere else (audit C3): deletes all of the user's sessions
   except the current one, so a stolen token can be evicted in-app. */
app.post("/api/auth/logout-all", requireAuth, (req, res) => {
  db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(req.user.id, req.session.id);
  res.json({ ok: true });
});

/* Change password while signed in (audit C8): requires the current password,
   sets the new hash, and logs the account out everywhere else. Social-only
   accounts (NULL password_hash) have no local password to change — they use
   the emailed reset link instead. */
app.post("/api/auth/change-password", requireAuth, async (req, res, next) => {
  try {
    const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
    const newPassword = typeof req.body.newPassword === "string" ? req.body.newPassword : "";
    if (!newPassword || Array.from(newPassword).length < PASSWORD_MIN || Array.from(newPassword).length > PASSWORD_MAX) {
      throw badRequest(`Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.`);
    }
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
    if (!user || !user.password_hash) {
      throw badRequest("Your account has no local password to change. Use the reset link instead.");
    }
    const valid = await verifyPassword(currentPassword, user.password_hash);
    if (!valid) {
      throw unauthorized("Your current password is incorrect.");
    }
    await validateNewPassword(newPassword);
    const passwordHash = await hashPassword(newPassword);
    db.transaction(() => {
      if (db.prepare("SELECT password_hash FROM users WHERE id = ?").get(req.user.id)?.password_hash !== user.password_hash) throw unauthorized("Your current password is incorrect.");
      db.prepare("UPDATE users SET password_hash = ?, password_upgrade_required = 0, updated_at = ? WHERE id = ?").run(
        passwordHash,
        nowIso(),
        req.user.id
      );
      db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").run(req.user.id, req.session.id);
    })();
    res.json({ ok: true, message: "Your password has been changed." });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/avatar", requireAuth, (req, res) => {
  const tone = req.body.avatarTone;
  if (typeof tone !== "number" || !Number.isInteger(tone) || tone < 1 || tone > 12) {
    throw badRequest("Avatar tone must be an integer between 1 and 12.");
  }
  const now = nowIso();
  db.prepare("UPDATE users SET avatar_tone = ?, updated_at = ? WHERE id = ?").run(
    tone,
    now,
    req.user.id
  );
  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ ok: true, user: userView(updated) });
});

app.post("/api/auth/username", requireAuth, (req, res) => {
  const rl = usernameLimiter.check(`user:${req.user.id}`);
  if (!rl.allowed) {
    throw tooManyRequests(
      "Too many username change attempts. Please wait a few minutes and try again.",
      Math.ceil(rl.retryAfterMs / 1000)
    );
  }

  const rawName = typeof req.body.name === "string" ? req.body.name : "";
  if (!rawName) {
    throw badRequest("Username is required.");
  }
  if (rawName.length < 3 || rawName.length > 20) {
    throw badRequest("Username must be between 3 and 20 characters.");
  }
  if (!/^[A-Za-z]/.test(rawName)) {
    throw badRequest("Username must start with a letter.");
  }
  if (!/^[A-Za-z][A-Za-z0-9_]{2,19}$/.test(rawName)) {
    throw badRequest("Username may only contain letters, numbers, and underscores (no spaces).");
  }

  const taken = db
    .prepare("SELECT id FROM users WHERE LOWER(name) = LOWER(?) AND id != ?")
    .get(rawName, req.user.id);
  if (taken) {
    throw conflict("USERNAME_TAKEN", "That username is already taken.");
  }

  const now = nowIso();
  db.prepare("UPDATE users SET name = ?, updated_at = ? WHERE id = ?").run(
    rawName,
    now,
    req.user.id
  );
  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ ok: true, user: userView(updated) });
});

/* ==========================================================================
   PASSWORD RESET (magic-link email)
   Privacy is the whole point of this flow:
   - The forgot-password response is IDENTICAL whether or not the email is
     registered — same status, same body. An attacker learns nothing from
     the response. (The per-IP / per-email rate limit also caps how many
     probes anyone can make in an hour.)
   - No email address or token ever appears in a log line (see mailer.js).
   - Only the token HASH is stored; the raw token exists only in the email.
   - A reset also works for social-only accounts (NULL password_hash): the
     same link lets them SET a password. The response never says which
     case applied.
   ========================================================================== */

/* The one generic message the forgot-password endpoint ever returns. */
const FORGOT_PASSWORD_MESSAGE = "If an account exists for that email, a reset link has been sent.";

app.post("/api/auth/forgot-password", async (req, res, next) => {
  try {
    /* 5 requests per hour per IP AND per email address — counted before
       any work, so a flood cannot burn token creation or mail sends. The
       limiter keys on the SUBMITTED email string, so it behaves the same
       for registered and unregistered addresses (no leak). */
    const email = normalizeEmail(req.body.email);
    const ip = clientIp(req);
    /* Public form: bots must pass the Turnstile bot check first (same as
       login/register). The response stays generic either way — a failed
       bot check is the only non-generic answer, by design. */
    await verifyTurnstile({
      token: req.body["cf-turnstile-response"],
      remoteip: ip,
    });
    const ipCheck = forgotPasswordIpLimiter.check(`ip:${ip}`);
    const emailCheck = forgotPasswordEmailLimiter.check(`email:${email}`);
    if (!ipCheck.allowed || !emailCheck.allowed) {
      const retryMs = Math.max(ipCheck.retryAfterMs, emailCheck.retryAfterMs);
      throw tooManyRequests(
        "Too many password reset requests. Please try again later.",
        Math.ceil(retryMs / 1000)
      );
    }

    /* Only a registered account with a REAL email gets a token + mail.
       Placeholder .invalid addresses (MAL/AniList accounts with no email)
       have nowhere to send to. When mail is unconfigured, no token is
       created at all — there is nothing to send, so nothing is stored. */
    const user = email
      ? db.prepare("SELECT id, email, name FROM users WHERE email = ?").get(email)
      : null;
    if (user && !isPlaceholderEmail(user.email) && isMailConfigured()) {
      /* One live reset link at a time: a new request revokes the previous
         link before minting a fresh one (audit D5). */
      invalidateUserTokens(user.id);
      const rawToken = createResetToken(user.id, "reset");
      /* Awaited (not fire-and-forget) so a transport failure is logged
         before the response — the response itself stays generic either
         way, and sendPasswordEmail never throws for mail failures. */
      await sendPasswordEmail({ to: user.email, link: resetLink(rawToken), purpose: "reset", name: user.name });
    }
    res.json({ ok: true, message: FORGOT_PASSWORD_MESSAGE });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/reset-password", async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const rl = resetPasswordLimiter.check(`ip:${ip}`);
    if (!rl.allowed) {
      throw tooManyRequests(
        "Too many password reset attempts. Please try again later.",
        Math.ceil(rl.retryAfterMs / 1000)
      );
    }

    const token = typeof req.body.token === "string" ? req.body.token : "";
    const newPassword = typeof req.body.newPassword === "string" ? req.body.newPassword : "";

    /* The password rules match registration exactly (same message), so a
       bad password is a validation error, not a token-state leak. */
    if (!newPassword || Array.from(newPassword).length < PASSWORD_MIN || Array.from(newPassword).length > PASSWORD_MAX) {
      throw badRequest(`Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.`);
    }

    /* ONE generic failure for every token problem — unknown, expired, or
       already used are indistinguishable by design. */
    const tokenRow = findValidResetToken(token);
    if (!tokenRow) {
      throw badRequest("This password link is invalid or has expired.");
    }

    /* The hash is computed BEFORE the transaction (scrypt is async;
       better-sqlite3 transactions are sync). The transaction sets the new
       password, marks this token used, deletes every other token for the
       user, and deletes all of the user's sessions. */
    await validateNewPassword(newPassword);
    const passwordHash = await hashPassword(newPassword);
    applyPasswordReset({ tokenId: tokenRow.id, userId: tokenRow.user_id, passwordHash });
    res.json({ ok: true, message: "Your password has been set. You can now sign in." });
  } catch (err) {
    next(err);
  }
});

// Rank before filtering so a finished newer episode never revives older progress.
/* Partition by the title's stable identity (AniList/MAL id), not by slug:
   the same show can be reachable through more than one catalog row/slug, and
   those used to produce duplicate Continue Watching cards for the same
   episode. The newest row for the identity wins; ties break on the episode
   number so a sync burst can't duplicate a card. */
const resumableProgressCte = `
  WITH ranked AS (
    SELECT p.*, ROW_NUMBER() OVER (
      PARTITION BY COALESCE(
        CASE
          WHEN t.anilist_id > 0 THEN 'ani:' || t.anilist_id
          WHEN p.title_slug LIKE 'live:%' THEN 'ani:' || SUBSTR(p.title_slug, 6)
          WHEN t.mal_id > 0 THEN 'mal:' || t.mal_id
          ELSE NULL
        END,
        p.title_slug
      )
      ORDER BY p.updated_at DESC, p.episode_num DESC
    ) AS resume_rank
    FROM watch_progress p
    LEFT JOIN titles t ON t.slug = p.title_slug
    WHERE p.user_id = ?
  ), resumable AS (
    SELECT * FROM ranked
    WHERE resume_rank = 1
      AND position_sec >= 5
      AND position_sec < (CASE WHEN duration_sec > 0 THEN duration_sec ELSE 1440 END) - 20
      AND position_sec < (CASE WHEN duration_sec > 0 THEN duration_sec ELSE 1440 END) * 0.90
  )
`;
const countResumable = db.prepare(`${resumableProgressCte} SELECT COUNT(*) AS count FROM resumable`);

app.get("/api/auth/me", (req, res) => {
  if (!req.user) {
    return res.json({ ok: true, user: null, ageConfirmed: ageConfirmed(req) });
  }

  const watchlistCount = db
    .prepare("SELECT COUNT(*) as count FROM watchlist WHERE user_id = ?")
    .get(req.user.id).count;

  const continueCount = countResumable.get(req.user.id).count;

  res.json({
    ok: true,
    user: userView(req.user),
    watchlistPublic: Boolean(accountWatchlistPublic(req.user.id)),
    passwordUpgradeRequired: Boolean(db.prepare("SELECT password_upgrade_required FROM users WHERE id = ?").get(req.user.id)?.password_upgrade_required),
    ageConfirmed: ageConfirmed(req),
    titleLang: userSettingsView(db.prepare("SELECT title_lang FROM user_settings WHERE user_id = ?").get(req.user.id)).title_lang,
    stats: {
      watchlistCount,
      continueCount,
    },
  });
});

/* HiAnime-style social logins (Google / Discord / MAL / AniList):
   GET /api/auth/providers (which are enabled), GET /auth/<provider> and
   GET /auth/<provider>/callback. Providers without credentials stay
   disabled and hidden. Social logins create sessions through the same
   createUserSession as local login. */
mountOAuthRoutes(app, { createSession: createUserSession });

/* ==========================================================================
   CATALOG & TITLES ROUTES
   ========================================================================== */

/* Per-title DUB counts come from the persisted per-episode probe results
   (dub_checks) — the same probe the watch page uses. Only CONFIRMED dubs
   (available = 1) are counted; failed/unknown probes never inflate it. This
   is what every badge/list/detail page displays, so they all agree. */
const dubCountStmt = db.prepare(
  "SELECT COUNT(*) AS c FROM dub_checks WHERE title_slug = ? AND available = 1"
);
const dubCountsAllStmt = db.prepare(
  "SELECT title_slug, COUNT(*) AS c FROM dub_checks WHERE available = 1 GROUP BY title_slug"
);
/* Per-episode rows for ONE title. The watch page seeds its per-episode dub
   cache from these on load so the track pill is correct on the first frame of
   a COLD episode (no fresh probe needed). Same table as the DUB count above —
   no new probe, no new source of truth. NULL = probe failed / unknown and is
   deliberately omitted (the client stays conservative: Sub until proven). */
const dubEpisodesStmt = db.prepare(
  "SELECT ep_num, available FROM dub_checks WHERE title_slug = ? AND available IS NOT NULL ORDER BY ep_num ASC"
);
function withDubCount(view) {
  if (!view) return view;
  view.dubCount = dubCountStmt.get(view.slug).c;
  return view;
}
const upsertDubCheck = db.prepare(`
  INSERT INTO dub_checks (title_slug, ep_num, available, reason, checked_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(title_slug, ep_num) DO UPDATE SET
    available = excluded.available,
    reason = excluded.reason,
    checked_at = excluded.checked_at
`);
function persistDubCheck(slug, epNum, result) {
  // A transient upstream error is not evidence that a verified track disappeared.
  if (typeof result.available !== "boolean") return;
  const available = result.available ? 1 : 0;
  upsertDubCheck.run(slug, epNum, available, result.reason || null, nowIso());
}

app.get("/api/titles", (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
  const genre = typeof req.query.genre === "string" ? req.query.genre.trim().toLowerCase() : "";
  const sort = req.query.sort || "newest";
  const limit = Math.min(Math.max(toInt(req.query.limit, 24), 1), 100);
  const offset = Math.max(toInt(req.query.offset, 0), 0);

  let whereClauses = [];
  let params = [];
  if (req.query.home === "1" && !ageConfirmed(req)) {
    whereClauses.push("LOWER(COALESCE(genres,'') || ',' || COALESCE(anilist_genres,'')) NOT LIKE '%ecchi%'");
  }

  if (q) {
    /* Search matches REAL titles only (english/romaji/native). The fictional
       placeholder names live in old_title and must NOT match (searching
       "Ronin" used to return One Piece). Synopsis/tagline are not titles. */
    whereClauses.push(
      "(LOWER(name) LIKE ? OR LOWER(real_title) LIKE ? OR LOWER(romaji_title) LIKE ? OR LOWER(native_title) LIKE ?)"
    );
    const pattern = `%${q}%`;
    params.push(pattern, pattern, pattern, pattern);
  }

  if (genre && genre !== "all") {
    whereClauses.push("LOWER(genres) LIKE ?");
    params.push(`%${genre}%`);
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

  let orderSql = "ORDER BY year DESC, slug ASC";
  if (sort === "oldest") orderSql = "ORDER BY year ASC, slug ASC";
  if (sort === "az") orderSql = "ORDER BY name ASC";

  const totalCount = db
    .prepare(`SELECT COUNT(*) as count FROM titles ${whereSql}`)
    .get(...params).count;

  const rows = db
    .prepare(`SELECT * FROM titles ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  const dubCounts = {};
  for (const r of dubCountsAllStmt.all()) dubCounts[r.title_slug] = r.c;

  res.json({
    ok: true,
    total: totalCount,
    limit,
    offset,
    titles: rows.map((r) => {
      const view = titleView(r);
      view.dubCount = dubCounts[r.slug] || 0;
      return view;
    }),
  });
});

app.get("/api/genres", async (req, res, next) => {
  try {
    /* The FULL AniList genre list (cached 24 h). A failure degrades to the
       known genres inside getAniListGenres — this route never 502s and never
       invents a genre. */
    const allGenres = await getAniListGenres();
    res.set("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
    res.json({
      ok: true,
      allGenres,
    });
  } catch (err) {
    next(err);
  }
});

app.get("/api/titles/:slug", async (req, res) => {
  const slug = resolveSlug(req.params.slug);
  const row = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
  if (!row) throw notFound("Title not found.");

  const episodes = db
    .prepare("SELECT ep_num, title, duration_sec, video_url FROM episodes WHERE title_slug = ? ORDER BY ep_num ASC")
    .all(slug);

  let userState = null;
  if (req.user) {
    const watchlistRow = db
      .prepare("SELECT status, is_public FROM watchlist WHERE user_id = ? AND title_slug = ?")
      .get(req.user.id, slug);

    const progress = db
      .prepare(`
        SELECT episode_num, position_sec, duration_sec, updated_at
        FROM watch_progress
        WHERE user_id = ? AND title_slug = ?
        ORDER BY updated_at DESC LIMIT 1
      `)
      .get(req.user.id, slug);

    userState = {
      inWatchlist: !!watchlistRow,
      watchlistStatus: watchlistRow ? watchlistRow.status : null,
      watchlistPublic: watchlistRow ? Boolean(watchlistRow.is_public) : Boolean(accountWatchlistPublic(req.user.id)),
      lastProgress: progress || null,
    };
  }

  const dubRows = dubEpisodesStmt.all(slug);
  const trailer = row.anilist_id ? await getLiveTrailer(row.anilist_id) : null;

  res.json({
    ok: true,
    title: { ...withDubCount(titleView(row)), trailer },
    episodes: titleView(row).is18plus && !ageConfirmed(req)
      ? episodes.map(episode => ({ ...episode, video_url: null })) : episodes,
    /* Seed data for the watch page's per-episode dub cache (probe-backed). */
    dubEpisodes: dubRows.filter((r) => r.available === 1).map((r) => r.ep_num),
    noDubEpisodes: dubRows.filter((r) => r.available === 0).map((r) => r.ep_num),
    userState,
  });
});

app.get("/api/titles/:slug/episodes/:ep", (req, res) => {
  const slug = resolveSlug(req.params.slug);
  const epNum = toInt(req.params.ep, 1);

  const title = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
  if (!title) throw notFound("Title not found.");
  requireTitleAge(req, titleView(title));

  const episode = db
    .prepare("SELECT * FROM episodes WHERE title_slug = ? AND ep_num = ?")
    .get(slug, epNum);

  if (!episode) throw notFound(`Episode ${epNum} not found.`);

  const prevEp = db
    .prepare("SELECT ep_num FROM episodes WHERE title_slug = ? AND ep_num < ? ORDER BY ep_num DESC LIMIT 1")
    .get(slug, epNum);

  const nextEp = db
    .prepare("SELECT ep_num FROM episodes WHERE title_slug = ? AND ep_num > ? ORDER BY ep_num ASC LIMIT 1")
    .get(slug, epNum);

  let progress = null;
  if (req.user) {
    progress = db
      .prepare("SELECT position_sec, duration_sec FROM watch_progress WHERE user_id = ? AND title_slug = ? AND episode_num = ?")
      .get(req.user.id, slug, epNum);
  }

  res.json({
    ok: true,
    title: titleView(title),
    episode: {
      epNum: episode.ep_num,
      title: episode.title,
      durationSec: episode.duration_sec,
      videoUrl: episode.video_url,
      prevEp: prevEp ? prevEp.ep_num : null,
      nextEp: nextEp ? nextEp.ep_num : null,
      savedPositionSec: progress ? progress.position_sec : 0,
    },
  });
});

/* ==========================================================================
   LIVE CATALOG (AniList) ROUTES
   The browser never talks to AniList directly — everything goes through these
   server-side endpoints. Every AniList query excludes adult titles, and every
   title object carries the server-computed `is18plus` flag (Ecchi genre).
   ========================================================================== */

/* The 18 curated catalog titles, indexed by MAL id and AniList id. This is
   the dedupe key that keeps a live AniList result and its catalog twin from
   showing up twice. Rebuilt per request — 18 rows, cheaper than a cache. */
function catalogIndex() {
  const rows = db.prepare("SELECT * FROM titles").all();
  const byMal = new Map();
  const byAnilist = new Map();
  for (const row of rows) {
    if (row.mal_id != null) byMal.set(Number(row.mal_id), row);
    const id = VERIFIED_ANILIST_BY_MAL.get(row.mal_id);
    if (id) byAnilist.set(id, row);
  }
  /* Probe-backed DUB counts by slug, so a live result that IS a catalog
     title carries the SAME dub number as its spotlight/detail cards. */
  const dubBySlug = new Map();
  for (const r of dubCountsAllStmt.all()) dubBySlug.set(r.title_slug, r.c);
  return { rows, byMal, byAnilist, dubBySlug };
}

/* Find the catalog row that owns this live title (MAL id first, AniList id
   as the fallback — the two catalogs disagree on some ids). */
function catalogRowFor(live, index) {
  if (!live) return null;
  if (live.malId != null) return index.byMal.get(live.malId) || null;
  if (live.anilistId != null && index.byAnilist.has(live.anilistId)) return index.byAnilist.get(live.anilistId);
  return null;
}

/* Attach the catalog slug (when this live title IS a catalog title) so the UI
   can link to the richer catalog detail page instead of the live one. The
   catalog twin's PROBE-BACKED dub count travels with it too, so a live card
   shows the same DUB number as the spotlight/detail/catalog cards. A pure
   live title has no row and never gets a DUB badge — its dub availability is
   unknown and must not be invented. */
function withCatalogSlug(live, index) {
  if (!live) return live;
  const row = catalogRowFor(live, index);
  if (row) {
    live.catalogSlug = row.slug;
    live.is18plus = live.is18plus || titleView(row).is18plus;
    live.dubCount = index.dubBySlug.get(row.slug) || 0;
    /* ONE source of truth for the SUB count. AniList leaves `episodes` null
       for long-running / still-airing titles (One Piece, the current
       seasons), which used to leave a bare "SUB" badge with no number. The
       catalog twin's curated episode count fills that gap, so the same title
       shows the same number on every surface (Browse, search, detail and
       More Like This). */
    if (row.episodes != null) {
      live.episodes = Number(row.episodes);
    }
    if (live.tmdbId == null) {
      Object.assign(
        live,
        resolveTmdbInfo({
          anilistId: row.anilist_id != null ? Number(row.anilist_id) : null,
          malId: row.mal_id != null ? Number(row.mal_id) : null,
          kind: row.kind,
          preferMal: true,
        })
      );
    }
  }
  Object.assign(live, withHindiAvailability(live));
  // Episode-one probes returned distinct English audio on Zoko for these live titles.
  if (live.malId === 1735 || live.malId === 32281) {
    live.dubAvailable = true;
    if (live.malId === 32281) live.dubCount = 1;
  }
  if (Array.isArray(live.recommendations)) {
    live.recommendations = live.recommendations.map((rec) =>
      rec ? { ...rec, ...withHindiAvailability(rec) } : rec
    );
  }
  if (live.anilistId && (live.tmdbId || live.hindiRanges)) {
    if (!hindiMetadata.has(live.anilistId) && hindiMetadata.size >= 640) {
      hindiMetadata.delete(hindiMetadata.keys().next().value);
    }
    const { recommendations, relations, characters, ...metadata } = live;
    hindiMetadata.set(live.anilistId, metadata);
  }
  return live;
}

/* Local catalog matches for a search query — the SAME matching rules as
   GET /api/titles?q= (real titles only, never the old placeholder names). */
function localSearchRows(q) {
  const pattern = `%${String(q).toLowerCase()}%`;
  return db
    .prepare(`
      SELECT * FROM titles
      WHERE LOWER(name) LIKE ? OR LOWER(real_title) LIKE ?
         OR LOWER(romaji_title) LIKE ? OR LOWER(native_title) LIKE ?
      ORDER BY year DESC, slug ASC
    `)
    .all(pattern, pattern, pattern, pattern);
}

/* AniList is down / rate-limited / slow: HTTP 502 {error:"search_busy"}.
   The UI shows "Service is busy — try again in a moment." and the local
   catalog keeps rendering. Never a stack trace, never a crash.
   retryAfterMs lets the UI show an honest countdown when the shared
   per-minute budget is empty instead of retrying into the same wall. */
function busyResponse(res) {
  return res.status(502).json({
    ok: false,
    error: "search_busy",
    retryAfterMs: getAniListRetryAfterMs(),
  });
}

/* GET /api/search?q=<query>&page=<n>
   LOCAL catalog matches first ("On AniFlick"), AniList results below
   ("More results") when grouped=1. The default flat results retain catalog
   twins with their slug for clients that only render the results array. */
app.get("/api/search", async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const page = Math.max(toInt(req.query.page, 1), 1);
    const grouped = req.query.grouped === "1";
    const index = catalogIndex();

    if (!q) {
      return res.json({
        ok: true,
        query: "",
        local: [],
        results: [],
        related: [],
        liveAvailable: true,
        pageInfo: { total: 0, currentPage: 1, lastPage: 1, hasNextPage: false },
      });
    }

    /* Live catalog first — but a transient AniList failure must NOT kill
       the search: the local catalog answers instead (degraded mode,
       liveAvailable: false). User order 2026-11-29: search showed
       "Service is busy" on a ~2min AniList blip even though the catalog
       was fine. */
    let live = null;
    let liveAvailable = true;
    try {
      live = await searchAniList(q);
    } catch (err) {
      if (err instanceof AniListBusyError) {
        liveAvailable = false;
        /* No query text in logs: searches are personal. The message + the
           retry window are enough to diagnose an upstream outage/rate limit. */
        console.warn(
          `[search] live catalog unavailable (${err.name}); retryAfterMs=${getAniListRetryAfterMs()}`
        );
      } else {
        throw err;
      }
    }

    const hideMature = req.query.home === "1" && !ageConfirmed(req);
    const localRows = localSearchRows(q).filter(row => !hideMature || !titleView(row).is18plus);
    if (!liveAvailable && !grouped) {
      const views = localRows.map((row) => withDubCount(titleView(row)));
      const total = views.length;
      const lastPage = Math.max(1, Math.ceil(total / SEARCH_PAGE_SIZE));
      const safePage = Math.min(page, lastPage);
      const start = (safePage - 1) * SEARCH_PAGE_SIZE;
      return res.json({
        ok: true,
        query: q,
        page: safePage,
        local: safePage === 1 ? views.slice(0, 12) : [],
        results: views.slice(start, start + SEARCH_PAGE_SIZE),
        related: relatedSearchTerms(views, q),
        liveAvailable: false,
        retryAfterMs: getAniListRetryAfterMs(),
        pageInfo: { total, currentPage: safePage, lastPage, hasNextPage: safePage < lastPage },
      });
    }
    const localBySlug = new Map(localRows.map((row) => [row.slug, row]));
    let allResults = [];
    for (const item of live?.items || []) {
      const row = catalogRowFor(item, index);
      if (hideMature && (item.is18plus || (row && titleView(row).is18plus))) continue;
      if (row) localBySlug.set(row.slug, row);
      allResults.push(withCatalogSlug(item, index));
    }

    const localViews = Array.from(localBySlug.values(), (row) => withDubCount(titleView(row)));
    const curated = localViews.slice(0, 12);
    if (grouped) {
      allResults = [...localViews.slice(curated.length), ...allResults.filter((item) => !item.catalogSlug)];
    }

    /* One stable result set for the whole query: every page is a slice of
       it, so the total never changes and no page repeats another page. */
    const total = allResults.length + (grouped ? curated.length : 0);
    const lastPage = Math.max(1, Math.ceil(allResults.length / SEARCH_PAGE_SIZE));
    const safePage = Math.min(page, lastPage);
    const start = (safePage - 1) * SEARCH_PAGE_SIZE;
    const results = allResults.slice(start, start + SEARCH_PAGE_SIZE);

    /* The curated shelf ("On AniFlick") belongs to the FIRST page only —
       repeating it on every page would show the same titles twice. */
    const local = safePage === 1 ? curated : [];
    const related = relatedSearchTerms(
      grouped ? [...curated, ...allResults] : (allResults.length ? allResults : localViews),
      q
    );

    res.set(
      "Cache-Control",
      liveAvailable && req.query.home !== "1" ? "public, max-age=120, stale-while-revalidate=300" : "no-store"
    );
    res.json({
      ok: true,
      query: q,
      page: safePage,
      local,
      results,
      related,
      liveAvailable,
      pageInfo: {
        total,
        currentPage: safePage,
        lastPage,
        hasNextPage: safePage < lastPage,
      },
    });
  } catch (err) {
    if (err instanceof AniListBusyError) return busyResponse(res);
    next(err);
  }
});

/* GET /api/browse?view=dubbed — the DUBBED shelf.
   Only curated catalog titles with a VERIFIED dub (dub_checks rows with
   available = 1) belong here. Live AniList titles have NO dub data at all —
   AniList knows nothing about dubs — so listing one as "dubbed" would invent
   availability. This view therefore reads the catalog, never AniList, and it
   keeps working while AniList is down. Filters / sorts / pagination behave
   like every other browse view. */
const hindiMetadata = new Map();

async function hindiCatalogue(index = catalogIndex()) {
  const curated = publicTitles().filter((title) => title.hindiAvailable);
  const ids = [...new Set([
    ...hindiMappedAniListIds((info) => withHindiAvailability(info).hindiAvailable),
    ...verifiedHindiMappingIds(),
  ])].filter((id) => !hindiMetadata.has(id));
  const titles = new Map(curated.map((title) => [title.anilistId || title.slug, title]));
  try {
    // Cards and detail routes also populate this map. Keep their metadata
    // usable when AniList is busy and recheck availability for every shelf read.
    const fresh = await getAniListTitlesByIds(ids);
    for (const media of fresh) withCatalogSlug(media, index);
  } catch (err) {
    console.warn("[hindi] live metadata unavailable, using cached metadata:", err?.message || err);
  }
  for (const media of hindiMetadata.values()) {
    const title = withHindiAvailability(media);
    if (title.hindiAvailable) titles.set(title.anilistId, title);
  }
  return [...titles.values()];
}

/* Keep verified editions, including mapped specials and OVAs. Exclude music,
   non-anime video game entries and unreleased or cancelled titles. */
const HIDDEN_HINDI_FORMATS = new Set(["MUSIC"]);
function isHiddenHindiEntry(title) {
  if (!title) return true;
  const format = String(title.format || "").toUpperCase();
  if (HIDDEN_HINDI_FORMATS.has(format)) return true;
  const status = String(title.status || "").toUpperCase();
  if (status === "NOT_YET_RELEASED" || status === "CANCELLED") return true;
  const labels = [...(Array.isArray(title.genres) ? title.genres : []),
    ...(Array.isArray(title.anilistGenres) ? title.anilistGenres : []),
    ...(Array.isArray(title.tags) ? title.tags : [])]
    .map((g) => String(g).toLowerCase());
  return labels.includes("video game");
}

function filterAudioCatalogue(titles, query, view) {
  const { genres, formats, statuses, tags, year, season, minScore, maxScore,
    startAfter, startBefore, perPage, page } = normalizeBrowseArgs(query);
  /* Free-text search over the shelf (the Hindi page's search box). */
  const q = String(query.q || "").trim().toLowerCase();
  const matches = titles.filter((title) => {
    if (view === "hindi-dubbed" && isHiddenHindiEntry(title)) return false;
    if (q) {
      const names = [title.name, title.englishTitle, title.romajiTitle, title.nativeTitle]
        .filter(Boolean)
        .map((n) => String(n).toLowerCase());
      if (!names.some((n) => n.includes(q))) return false;
    }
    const date = title.startDate;
    const fuzzyDate = date?.year ? date.year * 10000 + (date.month || 0) * 100 + (date.day || 0) : null;
    return (!genres.length || genres.some((genre) => title.genres?.includes(genre))) &&
      (!formats.length || formats.includes(title.format || (title.kind === "Film" ? "MOVIE" : "TV"))) &&
      (!statuses.length || statuses.includes(title.status)) &&
      (!tags.length || tags.some((tag) => title.tags?.includes(tag))) &&
      (!year || (title.seasonYear || title.year) === year) &&
      (!season || title.season === season) &&
      (minScore == null || (title.score != null && title.score > minScore)) &&
      (maxScore == null || (title.score != null && title.score < maxScore)) &&
      (startAfter == null || (fuzzyDate != null && fuzzyDate > startAfter)) &&
      (startBefore == null || (fuzzyDate != null && fuzzyDate < startBefore));
  });
  const sort = String(query.sort || "").toLowerCase();
  const compare = {
    az: (a, b) => a.name.localeCompare(b.name),
    name: (a, b) => a.name.localeCompare(b.name),
    top: (a, b) => (b.score || 0) - (a.score || 0),
    popular: (a, b) => (b.popularity || 0) - (a.popularity || 0),
    episodes: (a, b) => (b.episodes || 0) - (a.episodes || 0),
  }[sort] || ((a, b) => (b.year || 0) - (a.year || 0));
  matches.sort((a, b) => compare(a, b) || a.name.localeCompare(b.name));

  const total = matches.length;
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const currentPage = Math.min(page, lastPage);
  return {
    ok: true,
    page: currentPage,
    view,
    results: matches.slice((currentPage - 1) * perPage, currentPage * perPage),
    pageInfo: { total, currentPage, lastPage, hasNextPage: currentPage < lastPage, perPage },
  };
}

function catalogAudioBrowse(query, sub = false) {
  const rows = db.prepare(`
    SELECT t.*, COUNT(d.ep_num) AS dub_count
    FROM titles t
    LEFT JOIN dub_checks d ON d.title_slug = t.slug AND d.available = 1
    WHERE t.episodes > 0 AND COALESCE(t.status, '') NOT IN ('NOT_YET_RELEASED', 'CANCELLED')
    GROUP BY t.slug
    ${sub ? "" : "HAVING COUNT(d.ep_num) > 0"}
  `).all();
  const titles = rows.map((row) => ({ ...titleView(row), dubCount: sub ? 0 : row.dub_count }));
  return filterAudioCatalogue(titles, query, sub ? "english-sub" : "dubbed");
}

/* GET /api/browse?sort=&genre=&format=&status=&year=&page=
   One flexible list endpoint over the whole AniList catalog. */
app.get("/api/browse", async (req, res, next) => {
  try {
    const index = catalogIndex();
    const audio = String(req.query.audio || "").toLowerCase();
    const view = audio === "dub" ? "dubbed" : String(req.query.view || "").toLowerCase();

    if (audio === "sub") return res.json(catalogAudioBrowse(req.query, true));

    /* English dub checks come from the local catalogue. The Hindi shelf also
       includes live titles matched to the provider's availability map. */
    if (view === "hindi-dubbed") return res.json(filterAudioCatalogue(await hindiCatalogue(index), req.query, "hindi-dubbed"));
    if (view === "dubbed") return res.json(catalogAudioBrowse(req.query));

    /* A type view (?view=movie|ona|special|tv) is a format preset. It wins
       over a ?format= param so ?view=movie can never silently mean "TV". */
    const viewFormat = browseViewFormat(view);
    const isAllView = view === "all" || view === "subbed";
    const browseArgs = {
      sort: req.query.sort || undefined,
      genre: req.query.genre,
      format: viewFormat || req.query.format,
      status: req.query.status,
      year: req.query.year,
      tags: req.query.tags,
      season: req.query.season,
      minScore: req.query.minScore,
      maxScore: req.query.maxScore,
      startAfter: req.query.startAfter,
      startBefore: req.query.startBefore,
      perPage: req.query.perPage,
      page: req.query.page,
    };
    const live = await browseAniListSmart(browseArgs);
    if (live.limited) return res.status(422).json({ ok: false, error: "page_limit", pageInfo: live.pageInfo });
    // Count capped filter results independently from the sorted grid.
    const pageInfo = live.pageInfo;
    res.set("Cache-Control", req.query.home === "1" ? "private, no-store" : "public, max-age=120");
    res.json({
      ok: true,
      page: Math.max(toInt(req.query.page, 1), 1),
      ...(isAllView ? { view: "all" } : {}),
      results: live.results.map((item) => withCatalogSlug(item, index))
        .filter(item => req.query.home !== "1" || ageConfirmed(req) || !item.is18plus),
      pageInfo,
    });
  } catch (err) {
    if (err instanceof AniListBusyError) return res.status(503).json({ ok: false, error: "browse_unavailable" });
    next(err);
  }
});

/* GET /api/az?letter=<A-Z|0-9|all>&page=<n>
   A-Z index over the live catalog. AniList has no prefix search, so a letter
   is served from a SEARCH_MATCH snapshot (10 pages x 50, 30-min cache,
   in-flight dedup) filtered server-side to romaji/english prefix matches; a
   letter whose search snapshot comes back EMPTY falls back to TITLE_ROMAJI
   paging (A-Z only). A snapshot that hit the fetch cap is flagged `capped` —
   the total is a FLOOR and the UI must label it with a "+". letter=all is the
   plain TITLE_ROMAJI browse (the A-Z "All" view uses /api/browse?sort=az). */
app.get("/api/az", async (req, res, next) => {
  try {
    const letter = normalizeAzLetter(req.query.letter);
    if (!letter) {
      return res.status(400).json({ ok: false, error: "bad_letter" });
    }
    const page = Math.max(toInt(req.query.page, 1), 1);
    const index = catalogIndex();

    if (letter === "all") {
      const live = await browseAniList({ sort: "az", page });
      const pageInfo = await withRealYearTotal(live.pageInfo, { sort: "az", page });
      return res.json({
        ok: true,
        letter: "all",
        page: Math.max(toInt(req.query.page, 1), 1),
        results: live.results.map((item) => withCatalogSlug(item, index)),
        pageInfo,
      });
    }

    const snap = await azAniList(letter);
    const total = snap.total;
    const lastPage = Math.max(1, Math.ceil(total / AZ_PAGE_SIZE));
    const safePage = Math.min(page, lastPage);
    const start = (safePage - 1) * AZ_PAGE_SIZE;
    res.json({
      ok: true,
      letter,
      page: safePage,
      results: snap.items.slice(start, start + AZ_PAGE_SIZE).map((item) => withCatalogSlug(item, index)),
      pageInfo: {
        total,
        currentPage: safePage,
        lastPage,
        hasNextPage: safePage < lastPage,
        capped: !!snap.capped,
      },
    });
  } catch (err) {
    if (err instanceof AniListBusyError) return busyResponse(res);
    next(err);
  }
});

/* GET /api/live/:anilistId — one live title (1h cache). An adult title
   resolves to null here and answers 404 {error:"not_available"}, so it
   cannot be opened even by direct link. */
app.get("/api/live/:anilistId", async (req, res, next) => {
  try {
    const id = positiveParam(req.params.anilistId);
    if (id == null || id <= 0) {
      return res.status(404).json({ ok: false, error: "not_available" });
    }
    const title = await getLiveTitle(id);
    if (!title) {
      return res.status(404).json({ ok: false, error: "not_available" });
    }
    const index = catalogIndex();
    res.set("Cache-Control", "public, max-age=120");
    res.json({ ok: true, title: {
      ...withCatalogSlug(title, index),
      relations: title.relations?.map(item => withCatalogSlug(item, index)),
      recommendations: title.recommendations?.map(item => withCatalogSlug(item, index)),
    } });
  } catch (err) {
    if (err instanceof AniListBusyError) {
      const row = catalogIndex().byAnilist.get(positiveParam(req.params.anilistId));
      if (row) {
        const title = withDubCount(titleView(row));
        return res.set("Cache-Control", "no-store").json({ ok: true, title: { ...title, catalogSlug: title.slug } });
      }
      return busyResponse(res);
    }
    next(err);
  }
});

/* GET /api/airing?page=<n> — episodes aired in the last 7 days, newest
   first (10-minute cache). Adult media are skipped server-side. */
app.get("/api/airing", async (req, res, next) => {
  try {
    const index = catalogIndex();
    const live = await getAiringSchedule(toInt(req.query.page, 1), undefined, req.query.mode === "recent");
    res.set("Cache-Control", req.query.home === "1" ? "private, no-store" : "public, max-age=300, stale-while-revalidate=600");
    res.json({
      ok: true,
      page: Math.max(toInt(req.query.page, 1), 1),
      results: live.results.map((row) => ({
        airingAt: row.airingAt,
        episode: row.episode,
        media: withCatalogSlug(row.media, index),
      })).filter(row => req.query.home !== "1" || ageConfirmed(req) || !row.media.is18plus),
      pageInfo: live.pageInfo,
    });
  } catch (err) {
    if (err instanceof AniListBusyError) return busyResponse(res);
    next(err);
  }
});

/* GET /api/cover?url=<absolute https AniList image URL>
   Same-origin image proxy for live posters/banners: the browser cannot load
   AniList's CDN cross-site, so the site fetches the bytes itself and serves
   them from its own origin. Only AniList image hosts are allowed — this is
   not an open proxy. */
const COVER_PROXY_HOSTS = new Set(["s4.anilist.co"]);
const COVER_PROXY_MAX_BYTES = 8 * 1024 * 1024;
const COVER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const COVER_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const COVER_CACHE_MAX_ENTRIES = 400;
const coverCache = new Map();
const coverInflight = new Map();
let coverCacheBytes = 0;

function coverCacheGet(key) {
  const hit = coverCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > COVER_CACHE_TTL_MS) {
    coverCache.delete(key);
    coverCacheBytes = Math.max(0, coverCacheBytes - hit.buf.byteLength);
    return null;
  }
  return hit;
}

function coverCacheSet(key, buf, contentType) {
  if (!buf || buf.byteLength > COVER_PROXY_MAX_BYTES) return;
  const existing = coverCache.get(key);
  if (existing) {
    coverCache.delete(key);
    coverCacheBytes = Math.max(0, coverCacheBytes - existing.buf.byteLength);
  }
  while (
    (coverCache.size >= COVER_CACHE_MAX_ENTRIES || coverCacheBytes + buf.byteLength > COVER_CACHE_MAX_BYTES) &&
    coverCache.size > 0
  ) {
    const oldestKey = coverCache.keys().next().value;
    const oldest = coverCache.get(oldestKey);
    coverCache.delete(oldestKey);
    if (oldest) coverCacheBytes = Math.max(0, coverCacheBytes - oldest.buf.byteLength);
  }
  coverCache.set(key, { buf, contentType, at: Date.now() });
  coverCacheBytes += buf.byteLength;
}

async function fetchCoverUpstream(targetUrl) {
  const signal = AbortSignal.timeout(6000);
  let target = new URL(targetUrl);
  let upstream;
  // Check every redirect destination before contacting it.
  for (let hops = 0; ; hops++) {
    upstream = await fetch(target, {
      signal,
      redirect: "manual",
      headers: { Accept: "image/*", "User-Agent": "AniFlick/1.0 (poster proxy)" },
    });
    if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
    const location = upstream.headers.get("location");
    await upstream.body?.cancel();
    if (!location || hops >= 2) throw Object.assign(new Error("Invalid cover redirect"), { status: 502 });
    target = new URL(location, target);
    if (target.protocol !== "https:" || !COVER_PROXY_HOSTS.has(target.hostname)) {
      throw Object.assign(new Error("Disallowed cover redirect"), { status: 502 });
    }
  }
  if (!upstream.ok) {
    await upstream.body?.cancel();
    throw Object.assign(new Error("cover_unavailable"), { status: upstream.status });
  }
  const upstreamCt = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|gif|webp|avif)$/.test(upstreamCt) || !upstream.body) {
    await upstream.body?.cancel();
    throw Object.assign(new Error("cover_unavailable"), { status: 502 });
  }
  const size = Number(upstream.headers.get("content-length"));
  if (size > COVER_PROXY_MAX_BYTES) {
    await upstream.body.cancel();
    throw Object.assign(new Error("cover_too_large"), { status: 413 });
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of upstream.body) {
    length += chunk.byteLength;
    if (length > COVER_PROXY_MAX_BYTES) {
      throw Object.assign(new Error("cover_too_large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  return { buf: Buffer.concat(chunks, length), contentType: upstreamCt };
}

app.get("/api/cover", async (req, res, next) => {
  try {
    let target;
    try {
      target = new URL(String(req.query.url || ""));
    } catch {
      return res.status(400).json({ ok: false, error: "bad_url" });
    }
    if (target.protocol !== "https:" || !COVER_PROXY_HOSTS.has(target.hostname)) {
      return res.status(400).json({ ok: false, error: "bad_url" });
    }

    const cached = coverCacheGet(target.href);
    if (cached) {
      res.set("Content-Type", cached.contentType);
      res.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
      return res.send(cached.buf);
    }

    /* Unauthenticated image proxy: per-IP cap on cache misses (each miss
       costs an upstream fetch of up to 8 MB). */
    const rl = coverLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }

    let pending = coverInflight.get(target.href);
    if (!pending) {
      pending = fetchCoverUpstream(target.href)
        .then((result) => {
          coverCacheSet(target.href, result.buf, result.contentType);
          return result;
        })
        .finally(() => {
          coverInflight.delete(target.href);
        });
      coverInflight.set(target.href, pending);
    }

    try {
      const result = await pending;
      res.set("Content-Type", result.contentType);
      res.set("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
      return res.send(result.buf);
    } catch (err) {
      const status = err && Number.isFinite(err.status) ? err.status : 502;
      const error = status === 413 ? "cover_too_large" : "cover_unavailable";
      return res.status(status).json({ ok: false, error });
    }
  } catch (err) {
    next(err);
  }
});

app.get("/api/stream/:slug/:ep", (req, res) => {
  const slug = resolveSlug(req.params.slug);
  const epNum = toInt(req.params.ep, 1);
  const title = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
  if (!title) throw notFound("Title not found.");
  requireTitleAge(req, titleView(title));
  /* Episode-range validation (fix #11, 23 Nov audit): ep 9999 used to
     return 200 with a dead Zoko URL. The check is against the title's own
     declared episode count — NOT the episodes table, which is missing rows
     for Harlock (0 rows, 1 episode), so a row check would false-404 a real
     episode. A null count skips the upper check rather than breaking. */
  if (!Number.isInteger(epNum) || epNum < 1 || (title.episodes != null && epNum > title.episodes)) {
    throw notFound(`Episode ${epNum} not found.`);
  }

  const source = String(req.query.source || ZOKO_DEFAULT_SOURCE).toLowerCase();
  /* Validate the source up front (audit, hunter C): an unknown source used to
     throw inside buildEmbedUrl and answer 500 instead of 400. */
  if (!ZOKO_SOURCES.includes(source)) {
    return res.status(400).json({ ok: false, error: "Unsupported source." });
  }
  /* Query ids only override the catalog ids when they are valid positive
     numbers; garbage (e.g. mal_id=abc) used to shadow the catalog id with
     null and answer 400 for a real title. */
  const malIdParam = req.query.mal_id != null ? toInt(req.query.mal_id, null) : null;
  const anilistIdParam = req.query.anilist_id != null ? toInt(req.query.anilist_id, null) : null;
  if ((malIdParam > 0 && malIdParam !== title.mal_id) ||
      (anilistIdParam > 0 && anilistIdParam !== titleView(title).anilistId)) {
    throw badRequest("Player IDs must match the selected title.");
  }
  const malId = malIdParam != null && malIdParam > 0 ? malIdParam : (title.mal_id || null);
  const anilistId = anilistIdParam != null && anilistIdParam > 0 ? anilistIdParam : titleView(title).anilistId;
  const animeId = source === "anilist" ? anilistId : malId;

  if (!animeId) {
    return res.status(400).json({
      ok: false,
      error: "No MAL/AniList id mapped for this title.",
    });
  }
  /* Only a 3-8 digit hex colour is accepted; anything else falls back to the
     default instead of being passed through verbatim. */
  const colorRaw = String(req.query.color || ZOKO_DEFAULT_COLOR).replace(/^#/, "");
  const color = /^[0-9a-fA-F]{3,8}$/.test(colorRaw) ? colorRaw : ZOKO_DEFAULT_COLOR;
  const startTime = toInt(req.query.t, 0);

  const trackUrl = (track) =>
    buildEmbedUrl({
      origin: ZOKO_EMBED_ORIGIN,
      source,
      id: animeId,
      episode: epNum,
      track,
      color,
      autoplay: req.query.autoplay !== "0",
      autoskip: req.query.autoskip !== "0",
      autonext: req.query.autonext !== "0",
      startTime,
    });

  res.json({
    ok: true,
    slug,
    title: title.name,
    episode: epNum,
    source,
    malId,
    anilistId,
    streams: {
      zokoSub: trackUrl("sub"),
      zokoHsub: trackUrl("hsub"),
      zokoDub: trackUrl("dub"),
    },
  });
});

/* ==========================================================================
   DUB AVAILABILITY (ZokoAnime probe)
   ========================================================================== */

/* The embed serves a /dub URL for every title, but for some episodes the dub
   stream is byte-identical to sub (no real English dub exists). The watch page
   consults this before switching tracks so it can say so instead of silently
   playing Japanese. */
app.get("/api/dub-availability/:slug/:ep", async (req, res, next) => {
  try {
    /* Each probe costs ~8 upstream fetches; per-IP cap (audit, hunter C). */
    const rl = dubCheckLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    const slug = resolveSlug(req.params.slug);
    const epNum = toInt(req.params.ep, 1);
    const title = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
    if (!title) throw notFound("Title not found.");
    requireTitleAge(req, titleView(title));
    /* Same range validation as /api/stream (fix #11): without it a probe
       for a nonexistent episode would persist a bogus dub_checks row. */
    if (!Number.isInteger(epNum) || epNum < 1 || (title.episodes != null && epNum > title.episodes)) {
      throw notFound(`Episode ${epNum} not found.`);
    }
    if (!title.mal_id) {
      persistDubCheck(slug, epNum, { available: false, reason: "no-mal-id" });
      return res.json({ ok: true, slug, ep: epNum, available: false, reason: "no-mal-id" });
    }
    const result = await checkDubAvailability(title.mal_id, epNum);
    /* Persist every probe so the per-title DUB count (dub_checks) stays in
       sync with what the watch page verifies episode by episode. */
    persistDubCheck(slug, epNum, result);
    res.json({ ok: true, slug, ep: epNum, ...result });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   ANIMEGG FALLBACK (Anivexa-API proxy)
   ========================================================================== */

/* animegg is the 4th, manual-only fallback player. The browser CANNOT reach
   the self-hosted Anivexa instance (127.0.0.1:4100 on the production box), so
   the server proxies: one cheap availability check + one LIVE /watch call
   per request. Stream URLs carry a rotating `?for=` token and are NEVER
   cached or persisted; the availability list (which episodes the provider
   has) IS cached server-side, so repeated episode loads stay cheap.

   Availability + LIVE stream resolution: the watch page calls this on every
   episode — once in the background to decide whether the animegg pill is
   offered, and once for real when the viewer picks the player. Each call
   costs one cached /episodes check plus one LIVE /watch, so the URL is
   always fresh. */
app.get("/api/animegg/:anilistId/:ep", async (req, res, next) => {
  try {
    /* A live /watch call per request; per-IP cap (audit, hunter C). */
    const rl = animeggLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    const anilistId = toInt(req.params.anilistId, null);
    const epNum = toInt(req.params.ep, null);
    if (anilistId == null || anilistId <= 0 || epNum == null || epNum <= 0) {
      return res.status(400).json({ ok: false, error: "A numeric AniList id and episode number are required." });
    }
    requireTitleAge(req, await titleByLiveId(anilistId));
    const result = await resolveAnimegg(anilistId, epNum);
    return res.json({ ok: true, ...result });
  } catch (err) {
    /* Anivexa unreachable must degrade to "not available", never a 500. */
    if (err instanceof ApiError) return next(err);
    return res.json({
      ok: true,
      anilistId: toInt(req.params.anilistId, 0),
      ep: toInt(req.params.ep, 0),
      available: false,
      embedUrl: null,
      url: null,
      reason: "unavailable",
    });
  }
});

/* Slug-keyed availability, for the catalog titles whose AniList id lives in
   the DB (same resolution /api/stream uses). */
app.get("/api/animegg/by-slug/:slug/:ep", async (req, res, next) => {
  try {
    const rl = animeggLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    const epNum = toInt(req.params.ep, null);
    const slug = resolveSlug(req.params.slug);
    const title = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
    if (!title) throw notFound("Title not found.");
    requireTitleAge(req, titleView(title));
    const anilistId = titleView(title).anilistId;
    if (!anilistId) {
      return res.json({
        ok: true,
        slug,
        ep: epNum,
        available: false,
        embedUrl: null,
        url: null,
        reason: "no-anilist-id",
      });
    }
    const result = await resolveAnimegg(anilistId, epNum == null ? 1 : epNum);
    return res.json({ ok: true, slug, ...result });
  } catch (err) {
    if (err instanceof ApiError) return next(err);
    return res.json({
      ok: true,
      slug,
      ep: toInt(req.params.ep, 0),
      available: false,
      embedUrl: null,
      url: null,
      reason: "unavailable",
    });
  }
});

/* ==========================================================================
   HINDI PLAYER (Vidstream-3 / blakiteapi.xyz)
   ========================================================================== */

function parseHindiQuery(query = {}) {
  const tmdbId = toInt(query.tmdbId, null);
  const season = query.season != null && query.season !== "" ? toInt(query.season, null) : 1;
  const episode = query.episode != null && query.episode !== "" ? toInt(query.episode, null) : 1;
  if (tmdbId == null || tmdbId <= 0 || season == null || season < 0 || episode == null || episode <= 0) {
    return null;
  }
  return { tmdbId, season, episode, movie: query.movie === "1" };
}

app.get("/api/hindi/vidstream3", async (req, res, next) => {
  try {
    const rl = hindiLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) {
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    const parsed = parseHindiQuery(req.query);
    if (!parsed) {
      return res.status(400).json({ ok: false, error: "A positive tmdbId and episode and a non-negative season are required." });
    }
    const id = positiveParam(req.query.anilistId);
    const title = id && await titleByLiveId(id);
    requireTitleAge(req, title);
    const episode = positiveParam(req.query.titleEpisode);
    const range = episode && title.hindiRanges?.find(([first, last]) => episode >= first && episode <= last);
    const expected = range
      ? { tmdbId: range[2], season: range[3], episode: range[4] + episode - range[0], movie: range[3] === null }
      : { tmdbId: title.tmdbId, season: title.tmdbSeason ?? 1, episode: episode + (title.tmdbEpisodeOffset || 0), movie: title.tmdbMovie === true };
    const matches = !!episode && (!title.hindiRanges?.length || !!range) &&
      Number(expected.tmdbId) === parsed.tmdbId && expected.movie === parsed.movie &&
      (parsed.movie || (Number(expected.season) === parsed.season && Number(expected.episode) === parsed.episode));
    if (!matches) throw badRequest("Player ID must match the selected title.");
    const result = await checkVidstream3Availability(parsed);
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   PLAYER CONFIG ROUTE (ZokoAnime embed)
   ========================================================================== */

app.get("/api/player/config", (req, res) => {
  res.json({
    ok: true,
    embed: {
      origin: ZOKO_EMBED_ORIGIN,
      source: ZOKO_DEFAULT_SOURCE,
      defaultTrack: ZOKO_DEFAULT_TRACK,
      defaultColor: ZOKO_DEFAULT_COLOR,
      sources: ZOKO_SOURCES,
      tracks: ZOKO_TRACKS,
      autoplay: true,
      autoskip: true,
      autonext: true,
    },
  });
});

/* ==========================================================================
   WATCHLIST / MY LIST ROUTES
   ========================================================================== */

const WATCHLIST_STATUSES = ["watching", "on_hold", "plan_to_watch", "dropped", "completed"];
const WATCHLIST_STATUS_SET = new Set(WATCHLIST_STATUSES);

function parseWatchlistStatus(value, fallback = null) {
  if (value === undefined) return fallback;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return WATCHLIST_STATUS_SET.has(trimmed) ? trimmed : null;
}

function accountWatchlistPublic(userId) {
  return db.prepare("SELECT public_watchlist FROM user_settings WHERE user_id = ?").get(userId)?.public_watchlist ?? 1;
}

function parseIsPublic(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === 0 || value === 1) return value;
  return null;
}

app.get("/api/watchlist", requireAuth, (req, res) => {
  const rawStatus = req.query.status;
  let statusFilter = null;
  if (rawStatus !== undefined && String(rawStatus).trim() !== "") {
    statusFilter = parseWatchlistStatus(rawStatus);
    if (!statusFilter) {
      throw badRequest("Invalid watchlist status.");
    }
  }

  const rows = db.prepare(`
    SELECT t.*, w.added_at, w.status AS wl_status, w.is_public AS wl_is_public,
      (SELECT COUNT(*) FROM dub_checks d WHERE d.title_slug = t.slug AND d.available = 1) AS wl_dub_count
    FROM watchlist w
    JOIN titles t ON w.title_slug = t.slug
    WHERE w.user_id = ? ${statusFilter ? "AND w.status = ?" : ""}
    ORDER BY w.added_at DESC, w.title_slug ASC
  `).all(req.user.id, ...(statusFilter ? [statusFilter] : []));

  res.json({
    ok: true,
    items: rows.map((r) => ({
      ...titleView(r),
      dubCount: r.wl_dub_count,
      addedAt: r.added_at,
      status: r.wl_status || "watching",
      isPublic: Boolean(r.wl_is_public ?? 1),
    })),
  });
});

app.post("/api/watchlist/:slug", requireAuth, (req, res) => {
  const slug = resolveSlug(req.params.slug);
  const title = db.prepare("SELECT slug FROM titles WHERE slug = ?").get(slug);
  if (!title) throw notFound("Title not found.");

  const existing = db.prepare("SELECT status, is_public FROM watchlist WHERE user_id = ? AND title_slug = ?")
    .get(req.user.id, slug);
  const status = parseWatchlistStatus(req.body.status, existing?.status ?? "watching");
  if (!status) {
    throw badRequest("Invalid watchlist status.");
  }
  const isPublicInt = req.body.isPublic === undefined
    ? (existing?.is_public ?? accountWatchlistPublic(req.user.id)) : parseIsPublic(req.body.isPublic);
  if (isPublicInt === null) {
    throw badRequest("isPublic must be a boolean.");
  }

  const now = nowIso();
  db.prepare(`
    INSERT INTO watchlist (user_id, title_slug, added_at, status, is_public)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, title_slug) DO UPDATE SET
      status = excluded.status,
      is_public = excluded.is_public
  `).run(req.user.id, slug, now, status, isPublicInt);

  res.json({
    ok: true,
    inWatchlist: true,
    entry: {
      slug,
      status,
      isPublic: Boolean(isPublicInt),
    },
  });
});

app.delete("/api/watchlist/:slug", requireAuth, (req, res) => {
  const slug = resolveSlug(req.params.slug);
  db.prepare("DELETE FROM watchlist WHERE user_id = ? AND title_slug = ?").run(req.user.id, slug);
  res.json({ ok: true, inWatchlist: false });
});

/* ==========================================================================
   WATCH PROGRESS & HISTORY ROUTES
   ========================================================================== */

app.get("/api/progress/continue", (req, res) => {
  if (!req.user) {
    return res.json({ ok: true, items: [] });
  }

  const rows = db
    .prepare(`${resumableProgressCte}
      SELECT p.title_slug, p.episode_num, p.position_sec, p.duration_sec, p.updated_at,
             t.name as title_name, t.romaji_title, t.native_title, t.kind, t.tone, t.episodes, t.mal_id, t.anilist_id, e.title as episode_title,
             t.cover_local, t.cover_remote, t.banner_local, t.banner_remote, t.genres, t.anilist_genres
      FROM resumable p
      JOIN titles t ON p.title_slug = t.slug
      LEFT JOIN episodes e ON p.title_slug = e.title_slug AND p.episode_num = e.ep_num
      ORDER BY p.updated_at DESC, p.title_slug ASC
      LIMIT ?
    `)
    .all(req.user.id, CONTINUE_LIMIT);

  res.json({
    ok: true,
    items: rows.filter(r => req.query.home !== "1" || ageConfirmed(req) || !titleView(r).is18plus).map((r) => withDubCount({
      slug: r.title_slug,
      titleName: r.title_name,
      romajiTitle: r.romaji_title || null,
      nativeTitle: r.native_title || null,
      kind: r.kind,
      tone: r.tone,
      episodes: r.episodes != null ? Number(r.episodes) : null,
      episodeNum: r.episode_num,
      episodeTitle: r.episode_title || `Episode ${r.episode_num}`,
      positionSec: r.position_sec,
      durationSec: r.duration_sec,
      percent: Math.min(100, Math.round((r.position_sec / (r.duration_sec || 1)) * 100)),
      updatedAt: r.updated_at,
      cover: r.cover_local || r.cover_remote || null,
      banner: r.banner_local || r.banner_remote || null,
      ...withHindiAvailability(
        resolveTmdbInfo({
          anilistId: r.anilist_id != null ? Number(r.anilist_id) : null,
          malId: r.mal_id != null ? Number(r.mal_id) : null,
          kind: r.kind,
          preferMal: true,
        })
      ),
    })),
  });
});

app.post("/api/progress", requireAuth, (req, res) => {
  const { slug, episode, positionSec, durationSec } = req.body;
  if (!slug || episode == null || positionSec == null) {
    throw badRequest("Missing required playback progress fields.");
  }

  /* Per-user rate limit (audit D2): the player syncs ~every 5 s; 60/min is
     generous for seeking bursts and stops a scripted flood. */
  const rl = progressLimiter.check(`user:${req.user.id}`);
  if (!rl.allowed) {
    throw tooManyRequests(
      "Too many progress updates. Please wait a moment.",
      Math.ceil(rl.retryAfterMs / 1000)
    );
  }

  /* Validate the slug and episode range (audit C3): an unvalidated slug used
     to throw a 500 (FK constraint) and episode 99999 persisted a phantom
     history row. */
  const resolvedSlug = resolveSlug(slug);
  const title = db.prepare("SELECT slug, episodes FROM titles WHERE slug = ?").get(resolvedSlug);
  if (!title) throw notFound("Title not found.");
  const epNum = toInt(episode, 1);
  if (!Number.isInteger(epNum) || epNum < 1 || (title.episodes != null && epNum > title.episodes)) {
    throw badRequest(`Episode ${epNum} not found.`);
  }

  const pos = Math.max(0, toInt(positionSec, 0));
  const dur = Math.max(pos, toInt(durationSec, 1440));
  const now = nowIso();

  // Upsert progress
  db.prepare(`
    INSERT INTO watch_progress (user_id, title_slug, episode_num, position_sec, duration_sec, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, title_slug, episode_num) DO UPDATE SET
      position_sec = excluded.position_sec,
      duration_sec = excluded.duration_sec,
      updated_at = excluded.updated_at
  `).run(req.user.id, resolvedSlug, epNum, pos, dur, now);

  /* History (audit D2): a row on EVERY 5 s sync grew the table without bound
     (~288 rows/episode) while HISTORY_PER_USER_CAP sat unused. Insert only
     when this episode has no recent row with the same completion state, and
     prune to the cap after every insert. */
  const isCompleted = dur > 0 && pos / dur >= 0.9 ? 1 : 0;
  const last = db
    .prepare(`
      SELECT completed, watched_at FROM history
      WHERE user_id = ? AND title_slug = ? AND episode_num = ?
      ORDER BY watched_at DESC LIMIT 1
    `)
    .get(req.user.id, resolvedSlug, epNum);
  const recentSame =
    last &&
    last.completed === isCompleted &&
    Date.now() - Date.parse(last.watched_at) < 10 * 60 * 1000;
  if (!recentSame) {
    db.prepare(`
      INSERT INTO history (user_id, title_slug, episode_num, position_sec, completed, watched_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(req.user.id, resolvedSlug, epNum, pos, isCompleted, now);
    db.prepare(`
      DELETE FROM history WHERE user_id = ? AND id NOT IN (
        SELECT id FROM history WHERE user_id = ?
        ORDER BY watched_at DESC, id DESC LIMIT ?
      )
    `).run(req.user.id, req.user.id, HISTORY_PER_USER_CAP);
  }

  res.json({ ok: true });
});

app.get("/api/history", requireAuth, (req, res) => {
  const rows = db
    .prepare(`
      SELECT h.id, h.title_slug, h.episode_num, h.position_sec, h.completed, h.watched_at,
             t.name as title_name, t.romaji_title, t.native_title
      FROM history h
      JOIN titles t ON h.title_slug = t.slug
      WHERE h.user_id = ?
      ORDER BY h.watched_at DESC
      LIMIT ?
    `)
    .all(req.user.id, HISTORY_LIMIT);

  res.json({ ok: true, history: rows });
});

/* ==========================================================================
   COMMENTS / DISCUSSION ROUTES
   ========================================================================== */

/* One comment as the API serves it. Names and bodies are escaped HERE, at the
   API boundary, so no executable markup can leave the server even if a client
   later inserts the JSON with innerHTML. `is_guest` lets the UI badge guest
   posts. The browser still inserts the decoded text with textContent (never
   innerHTML) — two independent layers. */
function commentView(row) {
  const name = row.user_id != null
    ? (row.user_name || "User")
    : (row.guest_name || "Guest");
  return {
    id: row.id,
    content: escapeHtml(row.content),
    created_at: row.created_at,
    user_name: escapeHtml(name),
    avatar_tone: row.user_id != null ? row.avatar_tone : null,
    is_guest: row.user_id == null,
  };
}

app.get("/api/comments/:slug/:ep", (req, res) => {
  const { slug } = req.params;
  const epNum = toInt(req.params.ep, 1);

  const rows = db
    .prepare(`
      SELECT c.id, c.content, c.created_at, c.user_id, c.guest_name,
             u.name as user_name, u.avatar_tone
      FROM comments c
      LEFT JOIN users u ON c.user_id = u.id
      WHERE c.title_slug = ? AND c.episode_num = ?
      ORDER BY c.created_at DESC
      LIMIT 50
    `)
    .all(slug, epNum);

  res.json({ ok: true, comments: rows.map(commentView) });
});

/* Guest comments (Phase 3b): no account needed. A signed-in user's name is
   their account name; a guest supplies a display name (required, max 40).
   Both are rate-limited to one post per IP per 30 seconds. */
async function requireGuestTurnstile(req, res, next) {
  try {
    const rl = commentLimiter.check(`ip:${clientIp(req)}`);
    if (!rl.allowed) throw tooManyRequests("You're posting comments too quickly. Please wait a moment.", Math.ceil(rl.retryAfterMs / 1000));
    /* Guests post on a public form: they must pass the Turnstile bot check
       first. Signed-in users are already authenticated, so they skip it. */
    if (!req.user) {
      await verifyTurnstile({
        token: req.body["cf-turnstile-response"],
        remoteip: clientIp(req),
      });
    }
    next();
  } catch (err) {
    next(err);
  }
}

app.post("/api/comments/:slug/:ep", requireGuestTurnstile, (req, res) => {
  const { slug } = req.params;
  const epNum = toInt(req.params.ep, 1);

  /* Validate the slug and episode range (audit C3): an unvalidated slug used
     to throw a 500 (FK constraint) instead of a clean 404. */
  const resolvedSlug = resolveSlug(slug);
  const title = db.prepare("SELECT slug, episodes FROM titles WHERE slug = ?").get(resolvedSlug);
  if (!title) throw notFound("Title not found.");
  if (!Number.isInteger(epNum) || epNum < 1 || (title.episodes != null && epNum > title.episodes)) {
    throw badRequest(`Episode ${epNum} not found.`);
  }

  const content = cleanText(req.body.content);
  if (!content || content.length < 2 || content.length > COMMENT_TEXT_MAX) {
    throw badRequest(`Comment must be between 2 and ${COMMENT_TEXT_MAX} characters.`);
  }
  if ((content.match(/(?:https?:\/\/|www\.)/gi) || []).length > 2 || /(.)\1{19,}/u.test(content)) {
    throw badRequest("This comment looks like spam. Please revise it and try again.");
  }

  let userId = null;
  let guestName = null;
  let avatarTone = null;
  let authorName;

  if (req.user) {
    userId = req.user.id;
    authorName = req.user.name;
    avatarTone = req.user.avatarTone;
  } else {
    guestName = cleanText(req.body.name);
    if (!guestName || guestName.length > COMMENT_NAME_MAX) {
      throw badRequest(`Please enter a name (up to ${COMMENT_NAME_MAX} characters).`);
    }
    authorName = guestName;
  }

  const now = nowIso();
  const { id, deleteToken } = db.transaction(() => {
    const id = db.prepare(`
      INSERT INTO comments (user_id, guest_name, title_slug, episode_num, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(userId, guestName, resolvedSlug, epNum, content, now).lastInsertRowid;
    if (userId != null) return { id };
    const signingKey = randomToken(32);
    db.prepare("INSERT INTO guest_comment_keys VALUES (?, ?)").run(id, signingKey);
    return { id, deleteToken: createHmac("sha256", signingKey).update(String(id)).digest("base64url") };
  })();

  res.status(201).json({
    ok: true,
    comment: {
      id,
      content: escapeHtml(content),
      created_at: now,
      user_name: escapeHtml(authorName),
      avatar_tone: avatarTone,
      is_guest: userId == null,
    },
    ...(deleteToken ? { deleteToken } : {}),
  });
});

app.delete("/api/comments/:id", (req, res) => {
  const id = positiveParam(req.params.id);
  const comment = db.prepare("SELECT user_id FROM comments WHERE id = ?").get(id);
  if (!comment) throw notFound("Comment not found.");
  if (comment.user_id != null) {
    if (req.user?.id !== comment.user_id) throw notFound("Comment not found.");
  } else {
    const key = db.prepare("SELECT signing_key FROM guest_comment_keys WHERE comment_id = ?").get(id);
    const submitted = typeof req.body.deleteToken === "string" ? req.body.deleteToken : "";
    const expected = key && createHmac("sha256", key.signing_key).update(String(id)).digest("base64url");
    if (!expected || !/^[A-Za-z0-9_-]{43}$/.test(submitted) || !timingSafeEqual(Buffer.from(submitted), Buffer.from(expected))) {
      throw notFound("Comment not found.");
    }
  }
  db.prepare("DELETE FROM comments WHERE id = ?").run(id);
  res.json({ ok: true });
});

app.post("/api/comment-reports/:id", (req, res) => {
  const id = positiveParam(req.params.id);
  const rl = reportLimiter.check(`ip:${clientIp(req)}`);
  if (!rl.allowed) throw tooManyRequests("Too many reports. Please try again later.", Math.ceil(rl.retryAfterMs / 1000));
  if (!db.prepare("SELECT 1 FROM comments WHERE id = ?").get(id)) throw notFound("Comment not found.");
  db.prepare("INSERT OR IGNORE INTO comment_reports VALUES (?, ?)").run(id, nowIso());
  res.json({ ok: true });
});

/* ==========================================================================
   COMMUNITY VOTES ROUTES
   ========================================================================== */

const VOTE_VALUES = new Set(["boring", "great", "amazing"]);

function normalizeVoteSlug(rawSlug) {
  const resolved = resolveSlug(cleanText(rawSlug));
  if (!resolved || resolved.length > 200) {
    throw badRequest("Invalid title slug.");
  }
  return resolved;
}

function getVotesSummary(slug, userId) {
  const rows = db
    .prepare("SELECT vote, COUNT(*) AS c FROM votes WHERE title_slug = ? GROUP BY vote")
    .all(slug);

  const counts = { boring: 0, great: 0, amazing: 0 };
  for (const r of rows) {
    if (VOTE_VALUES.has(r.vote)) {
      counts[r.vote] = Number(r.c) || 0;
    }
  }
  const total = counts.boring + counts.great + counts.amazing;
  const score = total > 0
    ? Math.round(((counts.great * 5 + counts.amazing * 10) / total) * 10) / 10
    : null;

  let userVote = null;
  if (userId != null) {
    const mine = db
      .prepare("SELECT vote FROM votes WHERE user_id = ? AND title_slug = ?")
      .get(userId, slug);
    if (mine && VOTE_VALUES.has(mine.vote)) {
      userVote = mine.vote;
    }
  }

  return { ok: true, counts, total, score, userVote };
}

app.get("/api/votes/:slug", (req, res) => {
  const slug = normalizeVoteSlug(req.params.slug);
  res.json(getVotesSummary(slug, req.user ? req.user.id : null));
});

app.post("/api/votes/:slug", requireAuth, (req, res) => {
  const rl = voteLimiter.check(`user:${req.user.id}`);
  if (!rl.allowed) {
    throw tooManyRequests(
      "You're voting too quickly. Please wait a moment before voting again.",
      Math.ceil(rl.retryAfterMs / 1000)
    );
  }

  const slug = normalizeVoteSlug(req.params.slug);
  const vote = typeof req.body.vote === "string" ? req.body.vote.trim() : "";
  if (!VOTE_VALUES.has(vote)) {
    throw badRequest("Vote must be 'boring', 'great', or 'amazing'.");
  }

  const now = nowIso();
  db.prepare(`
    INSERT INTO votes (user_id, title_slug, vote, voted_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, title_slug) DO UPDATE SET
      vote = excluded.vote,
      voted_at = excluded.voted_at
  `).run(req.user.id, slug, vote, now);

  res.json(getVotesSummary(slug, req.user.id));
});

/* ==========================================================================
   USER SETTINGS ROUTES
   ========================================================================== */

const DEFAULT_USER_SETTINGS = {
  auto_next: 1,
  auto_play: 1,
  auto_skip_intro: 1,
  enable_dub: 1,
  play_original_audio: 0,
  title_lang: "en",
  public_profile: 1,
  public_watchlist: 1,
  public_activities: 1,
  public_friends: 1,
};

const SETTING_TOGGLE_KEYS = [
  "auto_next",
  "auto_play",
  "auto_skip_intro",
  "enable_dub",
  "play_original_audio",
  "public_profile",
  "public_watchlist",
  "public_activities",
  "public_friends",
];

function userSettingsView(row) {
  if (!row) {
    return { ...DEFAULT_USER_SETTINGS, updated_at: null };
  }
  return {
    auto_next: Number(row.auto_next),
    auto_play: Number(row.auto_play),
    auto_skip_intro: Number(row.auto_skip_intro),
    enable_dub: Number(row.enable_dub),
    play_original_audio: Number(row.play_original_audio),
    title_lang: row.title_lang === "jp" ? "jp" : "en",
    public_profile: Number(row.public_profile),
    public_watchlist: Number(row.public_watchlist),
    public_activities: Number(row.public_activities),
    public_friends: Number(row.public_friends),
    updated_at: row.updated_at || null,
  };
}

app.get("/api/settings", requireAuth, (req, res) => {
  const row = db.prepare("SELECT * FROM user_settings WHERE user_id = ?").get(req.user.id);
  res.json({ ok: true, settings: userSettingsView(row) });
});

app.post("/api/settings", requireAuth, (req, res) => {
  const existing = db.prepare("SELECT * FROM user_settings WHERE user_id = ?").get(req.user.id);
  const next = userSettingsView(existing);

  for (const key of SETTING_TOGGLE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(req.body, key) && req.body[key] !== undefined) {
      const val = req.body[key];
      if (val !== 0 && val !== 1) {
        throw badRequest(`${key} must be 0 or 1.`);
      }
      next[key] = val;
    }
  }

  if (Object.prototype.hasOwnProperty.call(req.body, "title_lang") && req.body.title_lang !== undefined) {
    const lang = req.body.title_lang;
    if (lang !== "en" && lang !== "jp") {
      throw badRequest("title_lang must be 'en' or 'jp'.");
    }
    next.title_lang = lang;
  }

  const now = nowIso();
  db.prepare(`
    INSERT INTO user_settings (
      user_id, auto_next, auto_play, auto_skip_intro, enable_dub,
      play_original_audio, title_lang, public_profile, public_watchlist, public_activities,
      public_friends, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      auto_next = excluded.auto_next,
      auto_play = excluded.auto_play,
      auto_skip_intro = excluded.auto_skip_intro,
      enable_dub = excluded.enable_dub,
      play_original_audio = excluded.play_original_audio,
      title_lang = excluded.title_lang,
      public_profile = excluded.public_profile,
      public_watchlist = excluded.public_watchlist,
      public_activities = excluded.public_activities,
      public_friends = excluded.public_friends,
      updated_at = excluded.updated_at
  `).run(
    req.user.id,
    next.auto_next,
    next.auto_play,
    next.auto_skip_intro,
    next.enable_dub,
    next.play_original_audio,
    next.title_lang,
    next.public_profile,
    next.public_watchlist,
    next.public_activities,
    next.public_friends,
    now
  );

  const saved = db.prepare("SELECT * FROM user_settings WHERE user_id = ?").get(req.user.id);
  res.json({ ok: true, settings: userSettingsView(saved) });
});

/* ==========================================================================
   ANIME REQUEST ROUTES (Phase 1 Batch E)
   ========================================================================== */

app.post("/api/requests", requireAuth, (req, res) => {
  const name = cleanText(req.body.name);
  if (!name) {
    throw badRequest("Anime name is required.");
  }
  if (name.length > 200) {
    throw badRequest("Anime name must be 200 characters or fewer.");
  }

  let referenceUrl = null;
  if (req.body.referenceUrl !== undefined && req.body.referenceUrl !== null) {
    if (typeof req.body.referenceUrl !== "string") {
      throw badRequest("Reference URL must be a valid http(s) URL.");
    }
    const trimmedRef = req.body.referenceUrl.trim();
    if (trimmedRef) {
      let parsed;
      try {
        parsed = new URL(trimmedRef);
      } catch {
        throw badRequest("Reference URL must be a valid http(s) URL.");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw badRequest("Reference URL must start with http:// or https://.");
      }
      if (trimmedRef.length > 500) {
        throw badRequest("Reference URL is too long.");
      }
      referenceUrl = trimmedRef;
    }
  }

  let details = null;
  if (req.body.details !== undefined && req.body.details !== null) {
    if (typeof req.body.details !== "string") {
      throw badRequest("Details must be text.");
    }
    const trimmedDetails = req.body.details.trim();
    if (trimmedDetails.length > 2000) {
      throw badRequest("Details must be 2000 characters or fewer.");
    }
    if (trimmedDetails) {
      details = trimmedDetails;
    }
  }

  const rl = requestLimiter.check(`user:${req.user.id}`);
  if (!rl.allowed) {
    throw tooManyRequests(
      "You're submitting requests too quickly. Please wait a moment before requesting again.",
      Math.ceil(rl.retryAfterMs / 1000)
    );
  }

  const now = nowIso();
  const result = db
    .prepare(`
      INSERT INTO anime_requests (user_id, name, reference_url, details, status, created_at)
      VALUES (?, ?, ?, ?, 'open', ?)
    `)
    .run(req.user.id, name, referenceUrl, details, now);

  res.status(201).json({ ok: true, id: Number(result.lastInsertRowid) });
});

/* ==========================================================================
   HEALTH ROUTE
   ========================================================================== */

app.get("/api/health", (req, res) => {
  const titleCount = db.prepare("SELECT COUNT(*) as c FROM titles").get().c;
  const episodeCount = db.prepare("SELECT COUNT(*) as c FROM episodes").get().c;
  res.json({
    ok: true,
    app: "AniFlick API",
    status: "healthy",
    titleCount,
    episodeCount,
    uptimeSec: Math.floor(process.uptime()),
  });
});

/* ==========================================================================
   STATIC SITE SERVING
   ========================================================================== */

/* The poster/banner assets are multi-hundred-KB. Re-downloading them on every
   navigation saturates the browser's 6 connections per origin and starves the
   API calls behind them, so they get a short shared cache. HTML is always
   revalidated so page markup never goes stale. */
const STATIC_MAX_AGE_MS = 5 * 60 * 1000;

/* Versioned assets (?v= cache-buster) are immutable (fix #5, 23 Nov audit):
   the version string IS the cache invalidation, so browsers never need to
   revalidate them. Done here, not in Caddy: Caddy's `header` runs before the
   reverse proxy copies upstream headers, so it ADDED a second Cache-Control
   instead of replacing the no-cache one (verified live — two headers, and
   no-cache wins). setHeaders has no access to the request, so this small
   middleware ahead of the static handler records the decision on res.locals. */
app.use((req, res, next) => {
  if (
    req.query.v != null &&
    (req.path.endsWith(".js") || req.path.endsWith(".css"))
  ) {
    res.locals.versionedAsset = true;
  }
  next();
});

/* Clean URLs (2026-11-29): every page answers at its extensionless path
   (/browse, /watch, /login, ...) and all internal links use it, so the
   address bar never shows .html. Old .html URLs 301-redirect to the clean
   path (query string preserved); /index.html -> /. 404.html is excluded —
   it is served directly by the 404 handler. Google Search Console
   verification files (/google<16 hex>.html) are excluded too — Google
   requires the file served at that exact URL, and a redirect to the
   extensionless path would fail verification. */
app.use((req, res, next) => {
  if ((req.method === "GET" || req.method === "HEAD") && req.path.endsWith(".html") && req.path !== "/404.html" && !/^\/google[0-9a-f]{16}\.html$/.test(req.path)) {
    const clean = req.path === "/index.html" ? "/" : req.path.slice(0, -".html".length);
    const qIndex = req.originalUrl.indexOf("?");
    const query = qIndex >= 0 ? req.originalUrl.slice(qIndex) : "";
    return res.redirect(301, clean + query);
  }
  next();
});

function positiveParam(value) {
  return typeof value === "string" && /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value)) && Number(value) <= 2147483647 ? Number(value) : null;
}

function pageNotFound(res) {
  return res.status(404).sendFile("404.html", { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT });
}

function airedEpisodeLimit(title) {
  if (title.status === "NOT_YET_RELEASED" || title.status === "CANCELLED") return 0;
  const next = title.nextAiringEpisode;
  if (Number(next?.episode) > 0) {
    const released = next.airingAt <= Date.now() / 1000 ? next.episode : next.episode - 1;
    return Math.min(released, Number(title.episodes) || released);
  }
  return Number(title.episodes) || (title.format === "MOVIE" && title.status === "FINISHED" ? 1 : 0);
}

app.get(["/watch", "/watch.html"], async (req, res, next) => {
  const episode = req.query.ep === undefined ? 1 : positiveParam(req.query.ep);
  if (!episode) return pageNotFound(res);
  let title;
  try {
    if (req.query.live !== undefined) {
      const id = positiveParam(req.query.live);
      if (!id) return pageNotFound(res);
      title = await titleByLiveId(id);
    } else {
      const raw = req.query.slug ?? req.query.id;
      if (typeof raw !== "string" || !raw.trim()) return pageNotFound(res);
      title = titleView(db.prepare("SELECT * FROM titles WHERE slug = ?").get(resolveSlug(raw)));
    }
    if (!title || episode > airedEpisodeLimit(title)) return pageNotFound(res);
    if (title.is18plus && !ageConfirmed(req)) {
      return res.set("Cache-Control", "private, no-store").status(403).sendFile("age-confirm.html", { root: SITE_ROOT });
    }
    res.set("Content-Security-Policy", cspHeader(true));
    res.set("Cache-Control", "private, no-store");
    return res.sendFile("watch.html", { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT });
  } catch (err) {
    return next(err);
  }
});

app.get(["/detail", "/detail.html"], async (req, res, next) => {
  if (req.query.live !== undefined) {
    const live = positiveParam(req.query.live);
    if (!live) return pageNotFound(res);
    const row = catalogIndex().byAnilist.get(live);
    if (!row) {
      try {
        if (!await getLiveTitle(live)) return pageNotFound(res);
        return res.sendFile("detail.html", { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT });
      } catch (err) { return next(err); }
    }
    // Keep the live URL. Resume history and reminders can use the live ID.
    return res.set("Cache-Control", "no-store").type("html").send(renderDetailHtml(withDubCount(titleView(row)), { liveId: live }));
  }
  const rawSlug =
    typeof req.query.slug === "string"
      ? req.query.slug.trim()
      : typeof req.query.id === "string"
        ? req.query.id.trim()
        : "";
  if (!rawSlug) return pageNotFound(res);
  const slug = resolveSlug(rawSlug);
  const row = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
  if (!row) return pageNotFound(res);
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  return res.type("html").send(renderDetailHtml(withDubCount(titleView(row))));
});

// Prevent alternate encoded/static paths from bypassing the watch route.
app.use((req, res, next) => {
  let requested;
  try { requested = path.posix.normalize(decodeURIComponent(req.path).replaceAll("\\", "/")).toLowerCase(); }
  catch { return next(); }
  if (requested === "/watch.html") {
    return res.redirect(302, `/watch${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`);
  }
  next();
});
app.use(
  express.static(SITE_ROOT, {
    maxAge: STATIC_MAX_AGE_MS,
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (res.locals.versionedAsset || filePath.endsWith(".woff2")) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (
        filePath.endsWith(".html") ||
        filePath.endsWith(".js") ||
        filePath.endsWith(".css") ||
        filePath.endsWith(`${path.sep}robots.txt`) ||
        filePath.endsWith(`${path.sep}sitemap.xml`)
      ) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      }
    },
  })
);

const NO_CACHE_FILE_OPTS = {
  cacheControl: false,
  headers: { "Cache-Control": "no-cache, no-store, must-revalidate" },
};

/* Named page routes (23 Nov): clean URLs — /home, /browse, /faq, … — with
   one explicit route per page instead of relying on the generic /:page
   fallback below. /home is new (the fallback can only serve /index);
   /watch and /detail serve their pages bare — the client script reads the
   query string (?live=…&ep=…), same as /watch.html does today. These sit
   after all /api/* routes and the static handler, so neither is affected. */
const NAMED_PAGES = {
  "my-list": "my-list.html",
  genres: "genres.html",
  profile: "profile.html",
  settings: "settings.html",
  faq: "faq.html",
  privacy: "privacy.html",
  terms: "terms.html",
  dmca: "dmca.html",
  about: "about.html",
  contact: "contact.html",
  news: "news.html",
  guides: "guides.html",
  login: "login.html",
  /* Turnstile-only page for the Android app's native login screen: the app
     renders its own email/password fields and embeds this page in a small
     WebView just for the bot check. */
  "turnstile-widget": "turnstile-widget.html",
  /* Password-reset landing page (magic-link target). The token is NOT
     validated on GET — the page is static; the POST endpoint validates. */
  "reset-password": "reset-password.html",
};
function publicTitles() {
  return db.prepare("SELECT * FROM titles ORDER BY name COLLATE NOCASE, slug").all().map(titleView);
}

const sitemapPages = ["/", "/home", "/browse", "/genres", "/az-list", "/schedule",
  "/hindi-dubbed-anime", "/about", "/contact", "/dmca", "/faq", "/guides", "/news", "/privacy", "/terms"];

app.get("/hindi-dubbed-anime", async (req, res) => {
  try {
    /* The shelf is still server-rendered (SEO + works without JS), but it now
       honours ?sort= and ?q= and hides entries that can never have a Hindi
       track (music clips, Video Game entries, unreleased
       titles). The client upgrades the same grid into a live, sortable,
       searchable list — the SSR cards are the initial paint, not a dead end. */
    const visible = (await hindiCatalogue()).filter((entry) => !isHiddenHindiEntry(entry));
    const sortParam = String(req.query.sort || "az").toLowerCase();
    const sorters = {
      az: (a, b) => String(a.name).localeCompare(String(b.name)),
      top: (a, b) => (b.score || 0) - (a.score || 0),
      newest: (a, b) => (b.seasonYear || b.year || 0) - (a.seasonYear || a.year || 0),
      episodes: (a, b) => (b.episodes || 0) - (a.episodes || 0),
    };
    const sortKey = Object.hasOwn(sorters, sortParam) ? sortParam : "az";
    const q = String(req.query.q || "").trim();
    const qLower = q.toLowerCase();
    const titles = visible
      .filter((entry) => !qLower || [entry.name, entry.englishTitle, entry.romajiTitle, entry.nativeTitle]
        .filter(Boolean)
        .some((name) => String(name).toLowerCase().includes(qLower)))
      .sort(sorters[sortKey]);

    const title = "Hindi Dubbed Anime | AniFlick";
    const intro = `Explore ${titles.length} anime with at least one episode verified in Hindi.`;
    const url = escapeHtml(CANONICAL_ORIGIN + "/hindi-dubbed-anime");
    const html = pageTemplate("browse")
      .replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
      .replace(/(property="og:title" content=")[^"]+/, `$1${title}`)
      .replace(/((?:name="description"|property="og:description") content=")[^"]+/g, `$1${intro}`)
      .replace(/((?:property="og:url" content|rel="canonical" href)=")[^"]+/g, (_, prefix) => prefix + url);
    const sortOption = (value, label) =>
      `<option value="${value}"${sortKey === value ? " selected" : ""}>${label}</option>`;
    const main = `<main class="container-main page-main-compact" id="hindi-catalogue-page">
      <h1 class="section-title">Hindi Dubbed Anime <span id="hindi-catalogue-count">(${titles.length})</span></h1>
      <p>${intro}</p>
      <div class="hindi-catalogue-toolbar">
        <label class="sr-only" for="hindi-catalogue-search">Search Hindi dubbed titles</label>
        <input id="hindi-catalogue-search" class="landing-search-input" type="search" value="${escapeHtml(q)}" placeholder="Search Hindi titles…" autocomplete="off">
        <label class="sr-only" for="hindi-catalogue-sort">Sort Hindi titles</label>
        <select id="hindi-catalogue-sort" class="sort-select-zoro" aria-label="Sort Hindi titles">
          ${sortOption("az", "Name A–Z")}
          ${sortOption("top", "Top rated")}
          ${sortOption("newest", "Newest")}
          ${sortOption("episodes", "Most episodes")}
        </select>
      </div>
      <div class="cards-grid-zoro" id="hindi-catalogue-grid" data-hindi-catalogue-grid>${catalogueCards(titles)}</div>
      <p class="text-zoro-sub" id="hindi-catalogue-note">Hindi availability is confirmed per title and can vary by episode. <a href="/browse?view=hindi-dubbed">Open in Browse →</a></p>
    </main>`;
    res.type("html").set("Cache-Control", "no-cache").send(html.replace(/<main\b[\s\S]*?<\/main>/, () => main));
  } catch (err) {
    console.error("[hindi-dubbed-anime] render failed:", err);
    const html = pageTemplate("browse");
    const main = `<main class="container-main page-main-compact"><h1 class="section-title">Hindi Dubbed Anime</h1>
      <p>The Hindi catalogue is temporarily busy. Please try again in a few moments.</p>
      <p><a class="btn-zoro-primary" href="/hindi-dubbed-anime">Retry</a> <a href="/browse?view=hindi-dubbed">Open Browse</a></p></main>`;
    res.status(503).type("html").set("Cache-Control", "no-store").send(html.replace(/<main\b[\s\S]*?<\/main>/, () => main));
  }
});

app.get("/schedule", (_req, res) => {
  const now = new Date();
  const dates = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(now.getTime() + index * 86400000);
    return day.toISOString().slice(0, 10);
  });
  let i = 0;
  const html = pageTemplate("schedule").replace("<!-- date range -->", "Today & upcoming 7 days (UTC)")
    .replaceAll('<time class="tab-day-date"></time>', () => {
      const date = dates[i++];
      return `<time class="tab-day-date" datetime="${date}">${date.slice(5)}</time>`;
    });
  res.type("html").set("Cache-Control", "no-cache").send(html);
});

app.get("/az-list", (req, res) => {
  const letters = ["All", "0-9", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const links = letters.map(letter => {
    const url = letter === "All" ? "/az-list" : "/az-list?letter=" + letter;
    return `<a class="az-chip" href="${url}">${letter}</a>`;
  });
  const letter = String(req.query.letter || "all").toUpperCase();
  const titles = publicTitles().filter(t => letter === "ALL" ||
    (letter === "0-9" ? /^\d/.test(t.name) : t.name.toUpperCase().startsWith(letter)));
  res.type("html").set("Cache-Control", "no-cache").send(pageTemplate("az-list")
    .replace("<!-- letter links -->", () => links.join(""))
    .replace("<!-- catalogue cards -->", () => catalogueCards(titles)));
});

app.get("/sitemap.xml", (_req, res) => {
  res.type("application/xml").set("Cache-Control", "no-cache").send(renderSitemap(publicTitles(), sitemapPages));
});

app.get(["/home", "/browse"], (req, res) => {
  const name = req.path.slice(1).toLowerCase().replace(/\/$/, "");
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  let titles = [];
  if (name === "home" || !Object.keys(req.query).length) {
    titles = publicTitles();
    if (name === "home" && !ageConfirmed(req)) titles = titles.filter(title => !title.is18plus);
  } else if (q && toInt(req.query.page, 1) === 1) {
    titles = localSearchRows(q).slice(0, 6).map(titleView);
  }
  const cards = catalogueCards(name === "home" ? titles.slice(0, 6) : titles);
  res.type("html").set("Cache-Control", name === "home" ? "private, no-store" : "no-cache").send(pageTemplate(name).replace("<!-- catalogue cards -->", () => cards));
});

for (const [name, file] of Object.entries(NAMED_PAGES)) {
  app.get(`/${name}`, (req, res) => {
    res.sendFile(file, { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT });
  });
}

app.get("/watchlist", (_req, res) => res.redirect(302, "/my-list"));

app.get("/register", (req, res) => {
  const qIndex = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(qIndex >= 0 ? req.originalUrl.slice(qIndex + 1) : "");
  if (!params.has("mode") && !params.has("tab")) {
    params.set("mode", "register");
  }
  return res.redirect(301, `/login?${params.toString()}`);
});

// Pretty detail page URL: /anime/<slug> (server-rendered meta + JSON-LD + canonical)
app.get("/anime/:slug", (req, res, next) => {
  const slug = resolveSlug(req.params.slug);
  const row = db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug);
  if (!row) return next();
  if (req.params.slug !== slug) {
    return res.redirect(301, `/anime/${encodeURIComponent(slug)}`);
  }
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  return res.type("html").send(renderDetailHtml(withDubCount(titleView(row))));
});

// Fallback for HTML routing if requested without extension.
// SECURITY (audit, hunter C): confine the resolved path to SITE_ROOT.
// res.sendFile with no `root` option used to serve ANY *.html on disk
// (GET /..%2f..%2f...%2fsecret returned 200 for a file outside the web root).
app.get("/:page", (req, res, next) => {
  if (req.params.page.toLowerCase() === "watch") {
    return res.redirect(302, `/watch${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`);
  }
  const pageFile = path.resolve(SITE_ROOT, `${req.params.page}.html`);
  if (!pageFile.startsWith(SITE_ROOT + path.sep)) return next();
  res.sendFile(`${req.params.page}.html`, { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT }, (err) => {
    if (err) next();
  });
});

/* Final 404 (fix #10, 23 Nov audit): API paths get JSON, everything else
   gets the branded 404 page — previously Express's raw "Cannot GET ..."
   text. 404.html uses root-relative asset paths because it can be served
   for a URL at any depth. */
app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({
      ok: false,
      error: { code: "NOT_FOUND", message: "Not found." },
    });
  }
  res.status(404).sendFile("404.html", { ...NO_CACHE_FILE_OPTS, root: SITE_ROOT });
});

/* ==========================================================================
   ERROR HANDLING
   ========================================================================== */

app.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    if (err.retryAfter != null) {
      res.set("Retry-After", String(err.retryAfter));
    }
    return res.status(err.status).json({
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        fields: err.fields,
      },
    });
  }

  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: { code: "BAD_REQUEST", message: "Invalid JSON request." } });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({
      ok: false,
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body is too large.",
      },
    });
  }

  console.error("Unhandled server error", { code: typeof err?.code === "string" && /^[A-Z_0-9]+$/.test(err.code) ? err.code : "UNKNOWN" });
  if (!req.path.startsWith("/api/") && req.accepts("html")) {
    try {
      const html = pageTemplate("browse");
      const main = `<main class="container-main page-main-compact"><h1 class="section-title">Temporarily Unavailable</h1>
        <p>Something went wrong loading this page. Please try again in a moment.</p>
        <p><a class="btn-zoro-primary" href="${escapeHtml(req.originalUrl || "/")}">Retry</a> <a href="/home">Go Home</a></p></main>`;
      return res.status(503).type("html").set("Cache-Control", "no-store").send(html.replace(/<main\b[\s\S]*?<\/main>/, () => main));
    } catch {}
  }
  res.status(500).json({
    ok: false,
    error: {
      code: "INTERNAL_ERROR",
      message: "An internal server error occurred.",
    },
  });
});

/* Expired sessions and expired reset tokens were never swept (audit D3/D5):
   the tables only grew. An hourly sweep removes them (token rows are deleted
   only after their 1h/24h expiry, so a live link is never revoked early).
   Runs once at startup and hourly; .unref() keeps it from holding the
   process (and the test suite) open. */
const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const sessionSweep = setInterval(() => {
  const now = nowIso();
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
  db.prepare("DELETE FROM password_reset_tokens WHERE expires_at <= ?").run(now);
  db.prepare("DELETE FROM age_confirmations WHERE expires_at <= ?").run(now);
}, SESSION_SWEEP_INTERVAL_MS);
sessionSweep.unref();
db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso());
db.prepare("DELETE FROM password_reset_tokens WHERE expires_at <= ?").run(nowIso());
db.prepare("DELETE FROM age_confirmations WHERE expires_at <= ?").run(nowIso());

// Start Server
if (process.argv[1] && process.argv[1].endsWith("index.js")) {
  startHindiRechecks(db);
  app.listen(PORT, HOST, () => {
    console.log(`AniFlick Server running at http://${HOST}:${PORT}`);
    console.log(`Serving frontend from: ${SITE_ROOT}`);
    if (process.env.ANILIST_WARM !== "0") {
      const warmTimer = setTimeout(() => { warmAniListCaches().catch(() => {}); }, 500);
      warmTimer.unref();
      const refreshTimer = setInterval(() => { warmAniListCaches().catch(() => {}); }, 25 * 60 * 1000);
      refreshTimer.unref();
    }
  });
}

export default app;
