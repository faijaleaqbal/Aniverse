const DEFAULT_EMBED = (process.env.BLAKITE_ORIGIN || "https://blakiteapi.xyz").replace(/\/+$/, "");
const CDN = "https://hugh.cdn.rumble.cloud";
const PROBE_MS = 5200;
const VERIFIED_TTL = 15 * 60_000;
const UNAVAILABLE_TTL = 3 * 60_000;
const STARTER_EPISODES = [[240411, 1], [240411, 2], [209867, 1], [13916, 1]];
const QUALITY_CODES = { 240: "oaa", 360: "baa", 480: "caa", 720: "gaa", 1080: "haa" };
const cache = new Map();
const pending = new Map();
let embedOrigin = DEFAULT_EMBED;
let cdn = CDN;

export function _setHindiOriginsForTests({ blakite, media } = {}) {
  embedOrigin = (blakite || DEFAULT_EMBED).replace(/\/+$/, "");
  cdn = media || CDN;
}

export function clearHindiCaches() {
  cache.clear();
  pending.clear();
}

function keyFor({ tmdbId, season = 1, episode = 1, movie = false }) {
  return movie ? String(tmdbId) : `${tmdbId}:${season}-${episode}`;
}

function cached(key) {
  const entry = cache.get(key);
  return entry && entry.expires > Date.now() ? entry.result : null;
}

export function getKnownVidstream3Availability(info) {
  return cached(keyFor(info))?.available ?? null;
}

function embedConfig(html) {
  try { return JSON.parse(html.match(/window\.CFG\s*=\s*(\{[^\r\n]*?\})\s*;/)?.[1]); }
  catch { return null; }
}

export function isBlakiteUnavailableHtml(html) {
  if (typeof html !== "string" || !html.trim()) return true;
  const config = embedConfig(html);
  if (config) return Boolean(config.err || !config.dataId);
  return /video\s+unavailable|content\s+not\s+available/i.test(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " "));
}

export function withHindiAvailability(title = {}) {
  const unavailable = title.status === "NOT_YET_RELEASED" || title.status === "CANCELLED";
  const available = !unavailable && getKnownVidstream3Availability({
    tmdbId: title.tmdbId,
    season: title.tmdbSeason || 1,
    episode: 1 + (title.tmdbEpisodeOffset || 0),
    movie: title.tmdbMovie === true,
  }) === true;
  return { ...title, hindiAvailable: available, hindiNitro: false };
}

async function verifyMedia(config, signal) {
  if (!config || config.err || !/\bhindi\b/i.test(config.animeTitle || config.title || "") ||
      !/^[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)*$/.test(config.dataId || "")) return null;

  const source = `${cdn}/video/${config.dataId}`;
  const candidates = [...String(config.ranges || "").matchAll(/(\d+-\d+)\s*\((\d+)p\)/g)]
    .filter(([, , height]) => QUALITY_CODES[height])
    .sort((a, b) => Math.abs(Number(a[2]) - 480) - Math.abs(Number(b[2]) - 480));

  if (String(config.format).toUpperCase() !== "M3U8") {
    const url = `${source}.${QUALITY_CODES[480]}.mp4`;
    const response = await fetch(url, { method: "HEAD", signal, redirect: "error" });
    return response.ok && /^video\//i.test(response.headers.get("content-type") || "") ? { url, type: "mp4" } : null;
  }

  const checks = candidates.slice(0, 3).map(async ([, range, height]) => {
    const url = `${source}.${QUALITY_CODES[height]}.tar?r_file=chunklist.m3u8&r_type=application%2Fvnd.apple.mpegurl&r_range=${range}`;
    const response = await fetch(url, { signal, redirect: "error" });
    const manifest = await response.text();
    if (!response.ok || !manifest.startsWith("#EXTM3U")) throw new Error("Missing Hindi playlist");
    const part = manifest.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
    if (!part) throw new Error("Empty Hindi playlist");
    const segment = new URL(part, url);
    if (segment.origin !== cdn) throw new Error("Unexpected Hindi media origin");
    const first = await fetch(segment, { method: "HEAD", signal, redirect: "error" });
    if (!first.ok || Number(first.headers.get("content-length")) <= 0) throw new Error("Missing Hindi segment");
    return { url, type: "hls" };
  });
  return Promise.any(checks).catch(() => null);
}

export async function checkVidstream3Availability({ tmdbId, season = 1, episode = 1, movie = false } = {}) {
  const args = { tmdbId: Number(tmdbId), season: Number(season), episode: Number(episode), movie };
  const unavailable = { ok: true, available: false, checked: true, stream: null };
  if (![args.tmdbId, args.season, args.episode].every((n) => Number.isSafeInteger(n) && n > 0)) return unavailable;
  const key = keyFor(args);
  const hit = cached(key);
  if (hit) return hit;
  if (pending.has(key)) return pending.get(key);

  const task = (async () => {
    let result = unavailable;
    const signal = AbortSignal.timeout(PROBE_MS);
    try {
      const response = await fetch(`${embedOrigin}/embed/${key.replace(":", "/")}`, { signal });
      if (response.ok) {
        const stream = await verifyMedia(embedConfig(await response.text()), signal);
        if (stream) result = { ok: true, available: true, checked: true, stream };
      }
    } catch {
      result = { ...unavailable, checked: false };
    }
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(key, { result, expires: Date.now() + (result.available ? VERIFIED_TTL : UNAVAILABLE_TTL) });
    return result;
  })().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export function warmHindiAvailability() {
  return Promise.all(STARTER_EPISODES.map(([tmdbId, season]) => checkVidstream3Availability({ tmdbId, season })));
}
