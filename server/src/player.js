/**
 * Custom-player stream resolution (server side).
 *
 * The AniFlick player plays direct HLS URLs instead of iframing third-party
 * player pages. Each source is resolved here, server-side, so the browser
 * only ever receives a plain .m3u8 (or per-quality HLS) URL:
 *
 * - Zoko: fetch the embed page, decode window.__P (base64 + XOR with
 *   'otaku-embed-v1') -> JSON with `src` (master .m3u8), `subtitles`
 *   (English VTT), `skip` (intro/outro times, often null). Proven by the
 *   repo's Zoko downloader (48+ episodes).
 * - Nitro (nxsha.space, Hindi): GET /api/sources with an AES-encrypted `q`
 *   param (CryptoJS passphrase scheme, EVP_BytesToKey/MD5 + AES-256-CBC;
 *   key recovered from the player's JS by static analysis — see
 *   ~/workspace/hindi-player-report-2026-11-29.md §2.2). Returns a direct
 *   master .m3u8 on wts.itsnitrox.tech. NOTE: that host Cloudflare-blocks
 *   datacenter IPs, so the server only RESOLVES the URL; the browser plays
 *   it. Subtitles come from /api/subtitles (English SRT via opensubtitles).
 * - Vidstream-3 (blakiteapi.xyz, Hindi): fetch the embed page, parse
 *   window.CFG (dataId + format + ranges) and build per-quality HLS URLs
 *   on hugh.cdn.rumble.cloud (same construction as the embed page's own
 *   buildQualities()).
 *
 * SECURITY: every URL fetched or returned is validated through
 * resolveProbeUrl (dub-check.js) — public https only, no private/loopback
 * hosts — and re-validated after redirects. Stream URLs are tokenized and
 * may expire, so they are cached at most 90s and never persisted or logged.
 * TVplus has no direct stream: it stays a sandboxed iframe fallback, and
 * its embed URL is built by the caller (index.js) from the title ids.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { resolveProbeUrl } from "./dub-check.js";
import { isBlakiteUnavailableHtml } from "./hindi.js";
import { ZOKO_EMBED_ORIGIN } from "./config.js";

const ZOKO_OBF_KEY = "otaku-embed-v1";
const NXS_API_ORIGIN_DEFAULT = "https://nxsha.space";
const BLAKITE_ORIGIN_DEFAULT = "https://blakiteapi.xyz";
const RUMBLE_VIDEO_BASE = "https://hugh.cdn.rumble.cloud/video/";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

/* AES passphrase for the nxsha.space API (CryptoJS string-passphrase
   scheme). Recovered from the player's JS by static analysis (REA) and
   recorded in the Hindi player report (§2.2). It is a public
   reverse-engineering artifact of a third-party site's own player code,
   not an AniFlick credential — it only lets the server ask that API for
   stream URLs, exactly as the embed page does in the browser. */
const NXS_AES_KEY = "38c8cd65d781936f4b9fe1fd985234fd7335699855051abf76ea3493bcfc0120";

const FETCH_TIMEOUT_MS = 12_000;
const CACHE_TTL_MS = 90 * 1000;
const CACHE_MAX = 200;

let zokoOrigin = ZOKO_EMBED_ORIGIN;
let nxshaOrigin = NXS_API_ORIGIN_DEFAULT;
let blakiteOrigin = BLAKITE_ORIGIN_DEFAULT;

const cache = new Map(); // key -> { at, value }
const inflight = new Map(); // key -> Promise

export function _setPlayerOriginsForTests({ zoko, nxsha, blakite } = {}) {
  if (zoko) zokoOrigin = String(zoko).replace(/\/+$/, "");
  if (nxsha) nxshaOrigin = String(nxsha).replace(/\/+$/, "");
  if (blakite) blakiteOrigin = String(blakite).replace(/\/+$/, "");
}

export function clearPlayerCaches() {
  cache.clear();
  inflight.clear();
}

function boundedSet(key, value) {
  if (cache.size >= CACHE_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of cache) {
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey != null) cache.delete(oldestKey);
  }
  cache.set(key, { at: Date.now(), value });
}

function cachedResolve(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.value);
  if (inflight.has(key)) return inflight.get(key);
  const task = (async () => {
    try {
      const value = await fn();
      boundedSet(key, value);
      return value;
    } catch {
      // A failed resolution is cached as null briefly (via the value itself)
      // so a dead upstream does not get hammered on every episode load.
      return null;
    }
  })().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

async function fetchText(url, { timeoutMs = FETCH_TIMEOUT_MS, headers = {} } = {}) {
  const safeUrl = resolveProbeUrl(url);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(safeUrl, {
      signal: ctl.signal,
      headers: { "User-Agent": UA, Accept: "text/html,application/json,*/*;q=0.8", ...headers },
    });
    // fetch() follows redirects: re-validate the FINAL URL.
    resolveProbeUrl(res.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Zoko                                                                */
/* ------------------------------------------------------------------ */

function decodeZokoPayload(blob) {
  const raw = Buffer.from(String(blob), "base64");
  const out = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw[i] ^ ZOKO_OBF_KEY.charCodeAt(i % ZOKO_OBF_KEY.length);
  return JSON.parse(out.toString("utf8"));
}

function cleanZokoSubtitles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list) {
    if (!s || typeof s.src !== "string" || !s.src) continue;
    try {
      resolveProbeUrl(s.src);
    } catch {
      continue;
    }
    out.push({
      lang: String(s.lang || "en"),
      label: String(s.label || "English"),
      default: s.default === true,
      src: s.src,
    });
  }
  return out;
}

/**
 * Resolve a Zoko track to its direct master .m3u8 + subtitles + skip data.
 * Returns null when the embed carries no stream (no real track here).
 */
export function resolveZokoStream({ malId, episode, track = "sub" } = {}) {
  const id = Math.trunc(Number(malId));
  const ep = Math.trunc(Number(episode));
  const trk = String(track || "sub").toLowerCase();
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(ep) || ep <= 0) return Promise.resolve(null);
  if (!["sub", "hsub", "dub"].includes(trk)) return Promise.resolve(null);
  return cachedResolve(`zoko:${id}:${ep}:${trk}`, async () => {
    const url = `${zokoOrigin}/stream/mal/${id}/${ep}/${trk}?color=cae962&autoplay=1&autoskip=1&autonext=1`;
    let html;
    try {
      html = await fetchText(url, { headers: { Referer: `${zokoOrigin}/` } });
    } catch {
      return null;
    }
    const m = html.match(/window\.__P="([^"]+)"/);
    if (!m) return null;
    let payload;
    try {
      payload = decodeZokoPayload(m[1]);
    } catch {
      return null;
    }
    if (!payload || typeof payload.src !== "string" || !payload.src) return null;
    try {
      resolveProbeUrl(payload.src);
    } catch {
      return null;
    }
    return {
      masterUrl: payload.src,
      subtitles: cleanZokoSubtitles(payload.subtitles),
      skip: payload.skip && typeof payload.skip === "object" ? payload.skip : null,
      videoId: payload.video_id ?? null,
    };
  });
}

/* ------------------------------------------------------------------ */
/* nxsha.space (Nitro / subtitles) — CryptoJS passphrase AES           */
/* ------------------------------------------------------------------ */

function evpBytesToKey(password, salt, keyLen = 32, ivLen = 16) {
  let out = Buffer.alloc(0);
  let prev = Buffer.alloc(0);
  while (out.length < keyLen + ivLen) {
    const h = createHash("md5");
    h.update(Buffer.concat([prev, Buffer.from(password, "utf8"), salt]));
    prev = h.digest();
    out = Buffer.concat([out, prev]);
  }
  return { key: out.subarray(0, keyLen), iv: out.subarray(keyLen, keyLen + ivLen) };
}

function cryptojsEncrypt(plaintext, passphrase = NXS_AES_KEY) {
  const salt = randomBytes(8);
  const { key, iv } = evpBytesToKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const blob = Buffer.concat([Buffer.from("Salted__"), salt, ct]);
  return blob.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function cryptojsDecrypt(b64url, passphrase = NXS_AES_KEY) {
  if (!b64url || typeof b64url !== "string") return null;
  try {
    const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const raw = Buffer.from(padded, "base64");
    if (raw.subarray(0, 8).toString() !== "Salted__") return null;
    const salt = raw.subarray(8, 16);
    const ct = raw.subarray(16);
    const { key, iv } = evpBytesToKey(passphrase, salt);
    const dec = createDecipheriv("aes-256-cbc", key, iv);
    const pt = Buffer.concat([dec.update(ct), dec.final()]).toString("utf8");
    const data = JSON.parse(pt);
    delete data._req_ts;
    delete data._req_salt;
    return data;
  } catch {
    return null;
  }
}

/** Encode a nxsha API query object the way the player JS does (exported for tests). */
export function encodeNxshaQ(obj) {
  const payload = { ...obj };
  payload._req_ts = Date.now();
  payload._req_salt = Array.from({ length: 10 }, () =>
    "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]
  ).join("");
  return cryptojsEncrypt(JSON.stringify(payload));
}

/** Decode a nxsha API `_hash` response (exported for tests). */
export function decodeNxshaHash(b64url) {
  return cryptojsDecrypt(b64url);
}

async function nxshaApi(path, obj, { timeoutMs = 15_000 } = {}) {
  const q = encodeNxshaQ(obj);
  const url = `${nxshaOrigin}${path}?q=${encodeURIComponent(q)}`;
  const text = await fetchText(url, { timeoutMs });
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!json || typeof json._hash !== "string") return null;
  const dec = decodeNxshaHash(json._hash);
  return dec && typeof dec === "object" ? dec : null;
}

/**
 * The nxsha.space embed page for a TMDB episode, forced to Hindi.
 * This is NOT a direct stream: the embed page plays in a real browser
 * (verified by ear for Frieren S1E1) but the EC2 datacenter IP is
 * Cloudflare-blocked from the nxsha API, so the server cannot resolve a
 * direct Nitro .m3u8 from EC2. The endpoint offers this URL as an
 * embed fallback for Hindi when neither Nitro nor Vidstream-3 resolves.
 */
export function nxshaEmbedUrl({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return null;
  }
  return `${NXS_API_ORIGIN_DEFAULT}/embed/tv/${id}/${s}/${ep}?lang=hi`;
}

/**
 * Resolve the Nitro (multi-lang) direct master .m3u8 for a TMDB episode.
 * Returns null when Nitro has no source for it.
 */
export function resolveNitroStream({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return Promise.resolve(null);
  }
  return cachedResolve(`nitro:${id}:${s}-${ep}`, async () => {
    let dec;
    try {
      dec = await nxshaApi("/api/sources", {
        tmdbId: id,
        imdb_id: "",
        type: "tv",
        season: s,
        episode: ep,
        ex_lang: true,
        provider: "nitro",
      });
    } catch {
      return null;
    }
    const srcs = (dec && Array.isArray(dec.sources) ? dec.sources : []).filter(
      (x) => x && x.type === "m3u8" && typeof x.url === "string" && x.url
    );
    if (!srcs.length) return null;
    try {
      resolveProbeUrl(srcs[0].url);
    } catch {
      return null;
    }
    return { masterUrl: srcs[0].url, label: String(srcs[0].label || "hguider") };
  });
}

/**
 * Resolve the English subtitle for a TMDB episode from nxsha subtitles
 * (opensubtitles SRT). The client converts SRT -> VTT. Returns null when
 * no English subtitle is listed.
 */
export function resolveNitroSubtitles({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return Promise.resolve(null);
  }
  return cachedResolve(`nitro-sub:${id}:${s}-${ep}`, async () => {
    let dec;
    try {
      dec = await nxshaApi("/api/subtitles", { tmdbId: id, imdb_id: "", type: "tv", season: s, episode: ep });
    } catch {
      return null;
    }
    const subs = dec && Array.isArray(dec.subtitles) ? dec.subtitles : [];
    const en = subs.find(
      (x) => x && typeof x.uri === "string" && String(x.language || "").toLowerCase().startsWith("en")
    );
    if (!en) return null;
    try {
      resolveProbeUrl(en.uri);
    } catch {
      return null;
    }
    return { title: String(en.title || "English"), language: "en", uri: en.uri, type: String(en.type || "") };
  });
}

/* ------------------------------------------------------------------ */
/* Vidstream-3 (blakiteapi.xyz)                                        */
/* ------------------------------------------------------------------ */

const BLAKITE_CODES = { 240: "oaa", 360: "baa", 480: "caa", 720: "gaa", 1080: "haa" };

/**
 * Build the per-quality HLS URLs from a blakite embed page's window.CFG —
 * the same construction as the embed page's own buildQualities().
 * Exported for tests.
 */
export function buildBlakiteQualities(cfg) {
  if (!cfg || typeof cfg.dataId !== "string" || !cfg.dataId) return [];
  const ORDER = [240, 360, 480, 720, 1080];
  const id = cfg.dataId;
  const isH = String(cfg.format || "").toUpperCase() === "M3U8";
  const hlsUrl = (c, r) =>
    `${RUMBLE_VIDEO_BASE}${id}.${c}.tar?r_file=chunklist.m3u8&r_type=application%2Fvnd.apple.mpegurl${
      r ? `&r_range=${r}` : ""
    }`;
  const mp4Url = (c) => `${RUMBLE_VIDEO_BASE}${id}.${c}.mp4`;
  const list = [];
  const seen = {};
  if (isH && cfg.ranges) {
    String(cfg.ranges)
      .split(/\r?\n/)
      .forEach((line) => {
        const m = line.match(/(\d+-\d+)\s*\(\s*(\d+)\s*p\s*\)/i);
        if (!m) return;
        const h = Number(m[2]);
        if (BLAKITE_CODES[h] && !seen[h]) {
          seen[h] = 1;
          list.push({ h, label: `${h}p`, type: "hls", url: hlsUrl(BLAKITE_CODES[h], m[1]) });
        }
      });
  }
  if (!list.length) {
    const n = Math.min(Number(cfg.qid) || ORDER.length, ORDER.length);
    for (let i = 0; i < n; i++) {
      const h = ORDER[i];
      list.push({
        h,
        label: `${h}p`,
        type: isH ? "hls" : "mp4",
        url: isH ? hlsUrl(BLAKITE_CODES[h], "") : mp4Url(BLAKITE_CODES[h]),
      });
    }
  }
  return list.sort((a, b) => a.h - b.h);
}

function parseBlakiteCfg(html) {
  const m = String(html || "").match(/window\.CFG\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/**
 * Resolve Vidstream-3 (Hindi) to per-quality HLS URLs for a TMDB episode.
 * Returns null when the title/episode is not available in Hindi.
 */
export function resolveVidstream3Stream({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return Promise.resolve(null);
  }
  return cachedResolve(`vidstream3:${id}:${s}-${ep}`, async () => {
    let html;
    try {
      html = await fetchText(`${blakiteOrigin}/embed/${id}/${s}-${ep}`);
    } catch {
      return null;
    }
    const cfg = parseBlakiteCfg(html);
    if (!cfg || String(cfg.err || "").trim() || !String(cfg.dataId || "").trim()) {
      // Definitive unavailable page (or unparseable page that says so).
      if (!cfg || isBlakiteUnavailableHtml(html)) return null;
      return null;
    }
    const qualities = buildBlakiteQualities(cfg);
    if (!qualities.length) return null;
    for (const q of qualities) {
      try {
        resolveProbeUrl(q.url);
      } catch {
        return null;
      }
    }
    return { qualities, defaultLabel: String(cfg.quality || qualities[qualities.length - 1].label) };
  });
}
