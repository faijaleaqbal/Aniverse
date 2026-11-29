/**
 * Hindi player server-side helpers (Vidstream-3 / blakiteapi.xyz).
 *
 * OFFICIAL DUBS ONLY (user order 2026-11-29): the unofficial players carry
 * Hindi audio for hundreds of titles, but most of it is FAN dub. Only anime
 * with an OFFICIAL Hindi dub in India may show Hindi players / the Multi
 * Audio badge. The official set lives in official-hindi-dubs.json (131
 * franchises from anilumi.in/hindi-dub, mapped to TMDB ids) and gates BOTH
 * withHindiAvailability() and checkVidstream3Availability() — a fan-dub
 * title never shows Hindi, even if the upstream embed would play.
 *
 * - Vidstream-3 (blakiteapi.xyz) has no frame-ancestors restriction, but returns a
 *   "Content not available" / "Video Unavailable" page when a title/episode is missing.
 *   We check availability server-side (failing open on transient network errors) and
 *   cache the check briefly so the watch page hides the button when unavailable and
 *   card lists / detail pages suppress Multi Audio for titles known unavailable.
 */

import fs from "node:fs";

const OFFICIAL_DUBS_PATH = new URL("./official-hindi-dubs.json", import.meta.url);
const OFFICIAL_HINDI_TMDB_IDS = new Set(
  (JSON.parse(fs.readFileSync(OFFICIAL_DUBS_PATH, "utf8")).tmdbIds || [])
    .map((id) => Math.trunc(Number(id)))
    .filter((id) => Number.isFinite(id) && id > 0)
);

/** True only when the TMDB id has an OFFICIAL Hindi dub (see official-hindi-dubs.json). */
export function isOfficialHindiDub(tmdbId) {
  const id = Math.trunc(Number(tmdbId));
  return Number.isFinite(id) && id > 0 && OFFICIAL_HINDI_TMDB_IDS.has(id);
}

const AVAILABILITY_MAP_PATH = new URL("./hindi-availability.json", import.meta.url);
const RAW_AVAILABILITY_MAP = JSON.parse(fs.readFileSync(AVAILABILITY_MAP_PATH, "utf8"));
const HINDI_AVAILABILITY_BY_TMDB = new Map();
for (const [k, v] of Object.entries(RAW_AVAILABILITY_MAP || {})) {
  const id = Math.trunc(Number(k));
  if (!Number.isFinite(id) || id <= 0 || !v || typeof v !== "object") continue;
  HINDI_AVAILABILITY_BY_TMDB.set(id, {
    vidstream3: v.vidstream3 === true,
    nitro: v.nitro === true,
  });
}

const DEFAULT_BLAKITE_ORIGIN = (process.env.BLAKITE_ORIGIN || "https://blakiteapi.xyz").replace(/\/+$/, "");

let blakiteOrigin = DEFAULT_BLAKITE_ORIGIN;

const FETCH_TIMEOUT_MS = 10_000;
const VIDSTREAM3_CACHE_TTL_MS = 3 * 60 * 1000; // availability cache (3 min)
const CACHE_MAX = 500;

const vidstream3Cache = new Map();
const vidstream3Inflight = new Map();

export function _setHindiOriginsForTests({ blakite } = {}) {
  blakiteOrigin = (blakite || DEFAULT_BLAKITE_ORIGIN).replace(/\/+$/, "");
}

export function clearHindiCaches() {
  vidstream3Cache.clear();
  vidstream3Inflight.clear();
}

function boundedSet(map, key, entry) {
  if (map.size >= CACHE_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of map) {
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey != null) map.delete(oldestKey);
  }
  map.set(key, entry);
}

/**
 * Detect whether a blakiteapi.xyz embed page reports unavailable content.
 * Inspects `window.CFG` first (so JS error-handler template strings like
 * `showMsg('<h1>Video Unavailable</h1>')` on working pages do not false-positive),
 * then falls back to non-script HTML text matching "Video Unavailable" or
 * "Content not available".
 */
export function isBlakiteUnavailableHtml(html) {
  if (typeof html !== "string" || !html.trim()) return true;

  const cfgMatch = html.match(/window\.CFG\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (cfgMatch && cfgMatch[1]) {
    try {
      const cfg = JSON.parse(cfgMatch[1]);
      if (cfg && typeof cfg === "object") {
        if (String(cfg.err || "").trim()) return true;
        if (!String(cfg.dataId || "").trim()) return true;
        return false;
      }
    } catch {
      /* Fall through to non-script HTML text check. */
    }
  }

  const withoutScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  return /video\s+unavailable|content\s+not\s+available/i.test(withoutScripts);
}

async function fetchHtml(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      },
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Synchronously return cached Vidstream-3 availability (`true`, `false`, or `null` if unknown).
 * Never performs network I/O; safe for card list endpoints.
 */
export function getKnownVidstream3Availability({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return false;
  }
  const hit = vidstream3Cache.get(`${id}:${s}-${ep}`);
  if (!hit || Date.now() - hit.at >= VIDSTREAM3_CACHE_TTL_MS) return null;
  return Boolean(hit.available);
}

/**
 * Attach `hindiAvailable` (`true` | `false`) and `hindiNitro` (`true` | `false`)
 * to a resolved TMDB info object.
 * OFFICIAL DUBS ONLY: a title with no official Hindi dub returns false/false
 * here, no matter what the sweep map or the live probe says (fan dubs are not
 * shown). For official titles, a live Vidstream-3 probe cache entry always
 * wins for the Vidstream-3 half; Nitro (nxsha.space) is a separate Hindi
 * source, so a title stays Hindi-available via Nitro even when Vidstream-3
 * has no copy (e.g. Frieren). Otherwise the startup sweep map
 * (`hindi-availability.json`, Vidstream-3 OR Nitro) is the source of truth
 * and unswept titles default to `false`.
 */
export function withHindiAvailability(tmdbInfo = {}) {
  const tmdbId = tmdbInfo && tmdbInfo.tmdbId ? Number(tmdbInfo.tmdbId) : null;
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) {
    return { ...tmdbInfo, hindiAvailable: false, hindiNitro: false };
  }
  if (!isOfficialHindiDub(tmdbId)) {
    return { ...tmdbInfo, hindiAvailable: false, hindiNitro: false };
  }
  const season = Number(tmdbInfo.tmdbSeason) > 0 ? Math.floor(Number(tmdbInfo.tmdbSeason)) : 1;
  const offset = Number(tmdbInfo.tmdbEpisodeOffset) > 0 ? Math.floor(Number(tmdbInfo.tmdbEpisodeOffset)) : 0;
  const mapped = HINDI_AVAILABILITY_BY_TMDB.get(Math.trunc(tmdbId));
  const hindiNitro = Boolean(mapped && mapped.nitro);
  const liveKnown = getKnownVidstream3Availability({ tmdbId, season, episode: 1 + offset });
  if (liveKnown !== null) {
    return { ...tmdbInfo, hindiAvailable: liveKnown || hindiNitro, hindiNitro };
  }
  return {
    ...tmdbInfo,
    hindiAvailable: Boolean(mapped && (mapped.vidstream3 || mapped.nitro)),
    hindiNitro,
  };
}

/**
 * Check whether Vidstream-3 (blakiteapi.xyz) carries Hindi content for a TMDB episode.
 * OFFICIAL DUBS ONLY: a title with no official Hindi dub returns
 * `available: false, reason: "not_official_dub"` without touching upstream,
 * so the watch page never offers a fan-dubbed copy. For official titles it
 * fails open (`available: true, checked: false`) on transient network/5xx
 * errors so a working title is not hidden by a temporary upstream blip.
 */
export async function checkVidstream3Availability({ tmdbId, season = 1, episode = 1 } = {}) {
  const id = Math.trunc(Number(tmdbId));
  const s = Math.trunc(Number(season));
  const ep = Math.trunc(Number(episode));
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(s) || s <= 0 || !Number.isFinite(ep) || ep <= 0) {
    return { ok: true, available: false, checked: true, reason: "invalid_params", embedUrl: null };
  }
  if (!isOfficialHindiDub(id)) {
    return { ok: true, available: false, checked: true, reason: "not_official_dub", embedUrl: null };
  }

  const embedUrl = `${blakiteOrigin}/embed/${id}/${s}-${ep}`;
  const key = `${id}:${s}-${ep}`;
  const hit = vidstream3Cache.get(key);
  if (hit && Date.now() - hit.at < VIDSTREAM3_CACHE_TTL_MS) {
    return {
      ok: true,
      available: hit.available,
      checked: true,
      reason: hit.reason || null,
      embedUrl: hit.available ? embedUrl : null,
    };
  }
  if (vidstream3Inflight.has(key)) {
    return vidstream3Inflight.get(key);
  }

  const task = (async () => {
    let res;
    try {
      res = await fetchHtml(embedUrl);
    } catch {
      return { ok: true, available: true, checked: false, reason: "upstream_error", embedUrl };
    }

    if (res.status === 404 || res.status === 410) {
      boundedSet(vidstream3Cache, key, { available: false, reason: "not_found", at: Date.now() });
      return { ok: true, available: false, checked: true, reason: "not_found", embedUrl: null };
    }
    if (!res.ok) {
      return { ok: true, available: true, checked: false, reason: `upstream_http_${res.status}`, embedUrl };
    }

    let html;
    try {
      html = await res.text();
    } catch {
      return { ok: true, available: true, checked: false, reason: "upstream_read_error", embedUrl };
    }

    const available = !isBlakiteUnavailableHtml(html);
    const reason = available ? null : "video_unavailable";
    boundedSet(vidstream3Cache, key, { available, reason, at: Date.now() });
    return {
      ok: true,
      available,
      checked: true,
      reason,
      embedUrl: available ? embedUrl : null,
    };
  })().finally(() => {
    vidstream3Inflight.delete(key);
  });

  vidstream3Inflight.set(key, task);
  return task;
}
