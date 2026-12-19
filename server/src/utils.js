import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { resolveTmdbInfo } from "./tmdb.js";
import { VERIFIED_ANILIST_BY_MAL } from "./catalog.js";
import { withHindiAvailability } from "./hindi.js";

const scrypt = promisify(scryptCallback);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 64;

export class ApiError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export const badRequest = (message, fields) => new ApiError(400, "BAD_REQUEST", message, fields);
export const unauthorized = (message = "Sign in to continue.") =>
  new ApiError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "Forbidden.") =>
  new ApiError(403, "FORBIDDEN", message);
export const notFound = (message = "Not found.") => new ApiError(404, "NOT_FOUND", message);
export const conflict = (code, message) => new ApiError(409, code, message);

/* 429 — carries an optional Retry-After (seconds) so a client can back off
   instead of guessing. */
export const tooManyRequests = (message = "Too many requests. Please try again later.", retryAfterSec = null) => {
  const err = new ApiError(429, "RATE_LIMITED", message);
  err.retryAfter = retryAfterSec;
  return err;
};

/* HTML-escaping for every user-supplied string the API serves (comment names
   and bodies). Stored raw, escaped at the API boundary; the browser inserts
   the decoded text with textContent, never innerHTML. */
export function escapeHtml(value) {
  if (value == null) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function nowIso() {
  return new Date().toISOString();
}

export function addMs(iso, ms) {
  return new Date(Date.parse(iso) + ms).toISOString();
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LEN, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, "base64");
  const expected = Buffer.from(hashB64, "base64");
  if (!salt.length || !expected.length) return false;
  let key;
  try {
    key = await scrypt(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT.maxmem,
    });
  } catch {
    return false;
  }
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/* Same amount of work for unknown accounts, so login timing does not leak. */
let decoyHash = null;
export async function burnPasswordCheck(password) {
  if (!decoyHash) decoyHash = await hashPassword(randomToken(24));
  await verifyPassword(password, decoyHash);
}

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

export function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

export function toInt(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function userView(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    avatarTone: row.avatar_tone ?? row.avatarTone ?? 1,
    createdAt: row.created_at ?? row.createdAt,
    updatedAt: row.updated_at ?? row.updatedAt,
  };
}

export function titleView(row) {
  if (!row) return null;
  // Older databases can retain a pre-correction season ID until the next seed.
  const anilistId = VERIFIED_ANILIST_BY_MAL.get(row.mal_id) ?? row.anilist_id ?? null;
  const coverLocal = row.cover_local || null;
  const coverRemote = row.cover_remote || null;
  const bannerLocal = row.banner_local || null;
  const bannerRemote = row.banner_remote || null;
  return {
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    year: row.year,
    episodes: row.episodes,
    runtimeMin: row.runtime_min,
    genres: row.genres ? row.genres.split(",").filter(Boolean) : [],
    is18plus: [row.genres, row.anilist_genres].some(value =>
      String(value || "").split(",").some(genre => genre.trim().toLowerCase() === "ecchi")),
    tone: row.tone,
    studio: row.studio,
    tagline: row.tagline,
    synopsis: row.synopsis,
    malId: row.mal_id != null ? Number(row.mal_id) : null,
    anilistId,
    // Real metadata (Phase 1). `name` already carries the real display title.
    oldTitle: row.old_title || null,
    realTitle: row.real_title || row.name,
    romajiTitle: row.romaji_title || null,
    nativeTitle: row.native_title || null,
    score: row.score != null ? Number(row.score) : null,
    status: row.status || null,
    studios: row.studios || null,
    anilistGenres: row.anilist_genres ? row.anilist_genres.split(",").filter(Boolean) : [],
    anilistEpisodes: row.anilist_episodes != null ? Number(row.anilist_episodes) : null,
    // Local image is primary; remote URL is the fallback. Never hotlink as primary.
    cover: coverLocal || coverRemote,
    coverLocal,
    coverRemote,
    banner: bannerLocal || bannerRemote,
    bannerLocal,
    bannerRemote,
    ...withHindiAvailability(
      { ...resolveTmdbInfo({
        anilistId,
        malId: row.mal_id != null ? Number(row.mal_id) : null,
        kind: row.kind,
        preferMal: true,
      }), anilistId, status: row.status || null }
    ),
  };
}
