import fs from "node:fs";

const DEFAULT_EMBED = (process.env.BLAKITE_ORIGIN || "https://blakiteapi.xyz").replace(/\/+$/, "");
const CDN = "https://hugh.cdn.rumble.cloud";
const PROBE_MS = 5200;
const RETRY_MS = 60_000;
const RECHECK_MS = 45 * 60_000;
const MAX_EVIDENCE_AGE_MS = 24 * 60 * 60_000;
const REQUIRED_MISSES = 3;
const QUALITY_CODES = { 240: "oaa", 360: "baa", 480: "caa", 720: "gaa", 1080: "haa" };
// Previous shelf opening episodes, plus DAN DA DAN S2. A final false
// marks a legacy alias that pointed at a different title's opening episode.
const CATALOGUE_ROWS = JSON.parse(fs.readFileSync(new URL("./hindi-catalogue.json", import.meta.url), "utf8"));
const ambiguousTitles = new Set(CATALOGUE_ROWS
  .filter(([, , , , , eligible]) => eligible === false).map(([id]) => id));
// AniList episode ranges mapped to the provider's TMDB numbering. A null
// season is a standalone film. Unmapped editions cannot use their parent's stream.
const episodeMappings = JSON.parse(fs.readFileSync(new URL("./hindi-episode-mappings.json", import.meta.url), "utf8"));
const cache = new Map();
const pending = new Map();
let statements;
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

function episodeEvidence(key) {
  if (statements) return statements.read.get(key);
  return cache.get(key);
}

function isVerified(entry, now = Date.now()) {
  return Boolean(entry?.lastSuccess && entry.misses < REQUIRED_MISSES &&
    now - entry.lastSuccess < MAX_EVIDENCE_AGE_MS);
}

export function getKnownVidstream3Availability(info) {
  const entry = episodeEvidence(keyFor(info));
  if (isVerified(entry)) return true;
  return entry?.misses >= REQUIRED_MISSES ? false : null;
}

function embedConfig(html) {
  try {
    return JSON.parse(html.match(/window\.CFG\s*=\s*(\{[^\r\n]*?\})\s*;/)?.[1]);
  } catch {
    return null;
  }
}

export function isBlakiteUnavailableHtml(html) {
  if (typeof html !== "string" || !html.trim()) return true;
  const config = embedConfig(html);
  if (config) return Boolean(config.err || !config.dataId);
  return /video\s+unavailable|content\s+not\s+available/i.test(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " "));
}

function rangeOpening([, , tmdbId, season, episode]) {
  return { tmdbId, season: season ?? 1, episode, movie: season === null };
}

function verifiedRange(ranges) {
  return ranges.find((range) => getKnownVidstream3Availability(rangeOpening(range)) === true);
}

export function verifiedHindiMappingIds() {
  return Object.entries(episodeMappings).filter(([, ranges]) => verifiedRange(ranges)).map(([id]) => Number(id));
}

export function withHindiAvailability(title = {}) {
  const unavailable = title.status === "NOT_YET_RELEASED" || title.status === "CANCELLED";
  const id = Number(title.anilistId);
  const ranges = episodeMappings[id];
  if (ranges) {
    const range = !unavailable && verifiedRange(ranges);
    return { ...title, hindiAvailable: Boolean(range), hindiNitro: false, hindiRanges: ranges,
      hindiVerifiedEpisode: range ? range[0] : null,
      hindiVerifiedSource: range ? rangeOpening(range) : null };
  }

  const opening = {
    tmdbId: title.tmdbId,
    season: title.tmdbSeason || 1,
    episode: 1 + (title.tmdbEpisodeOffset || 0),
    movie: title.tmdbMovie === true,
  };
  const ambiguous = ambiguousTitles.has(id);
  const available = !unavailable && !ambiguous && getKnownVidstream3Availability(opening) === true;
  return { ...title, hindiAvailable: available, hindiNitro: false, ...(ambiguous ? { hindiUnmapped: true } : {}) };
}

async function availableFile(url, type, signal) {
  const response = await fetch(url, { method: "HEAD", signal, redirect: "error" });
  if (!response.ok) {
    if ([404, 410].includes(response.status)) return false;
    throw new Error(`Media HTTP ${response.status}`);
  }
  const size = Number(response.headers.get("content-length"));
  return size > 0 && type.test(response.headers.get("content-type") || "");
}

async function checkPlaylist(url, signal) {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    if ([404, 410].includes(response.status)) return false;
    throw new Error(`Playlist HTTP ${response.status}`);
  }
  const manifest = await response.text();
  if (!manifest.startsWith("#EXTM3U")) return false;
  const part = manifest.split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  if (!part) return false;
  const segment = new URL(part, url);
  if (segment.origin !== cdn) return false;
  return availableFile(segment, /^(?:video\/|application\/(?:octet-stream|mp4))/i, signal);
}

async function verifyMedia(config, requested, signal) {
  if (config?.err) return { checked: true, stream: null };
  if (config && ((config.tmdb != null && String(config.tmdb) !== String(requested.tmdbId)) ||
      (config.uid != null && String(config.uid) !== keyFor(requested).split(":").at(-1)) ||
      (config.isMovie != null && config.isMovie !== Boolean(requested.movie)))) {
    return { checked: true, stream: null };
  }
  if (!config || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(config.dataId || "")) {
    return { checked: false, stream: null };
  }
  if (!/\bhindi\b/i.test(`${config.animeTitle || ""} ${config.title || ""}`)) {
    return { checked: true, stream: null };
  }

  const source = `${cdn}/video/${config.dataId}`;
  const hls = String(config.format).toUpperCase() === "M3U8";
  const ranges = new Map([...String(config.ranges || "").matchAll(/(\d+-\d+)\s*\((\d+)p\)/g)]
    .map(([, range, height]) => [Number(height), range]));
  const qualities = [480, 360, 720, 240, 1080];
  const advertised = Object.keys(QUALITY_CODES).map(Number).slice(0, Number(config.qid) || 5);
  const checks = qualities.filter((quality) => hls ? ranges.has(quality) : advertised.includes(quality)).map((quality) => {
    const stem = `${source}.${QUALITY_CODES[quality]}`;
    const url = hls
      ? `${stem}.tar?r_file=chunklist.m3u8&r_type=application%2Fvnd.apple.mpegurl&r_range=${ranges.get(quality)}`
      : `${stem}.mp4`;
    return { url, type: hls ? "hls" : "mp4" };
  });
  if (!checks.length) return { checked: false, stream: null };
  const attempts = checks.map(async (stream) => {
    const available = hls ? await checkPlaylist(stream.url, signal) : await availableFile(stream.url, /^video\//i, signal);
    if (available) return stream;
    throw null;
  });
  try {
    return { checked: true, stream: await Promise.any(attempts) };
  } catch (failure) {
    return { checked: failure.errors.every((error) => error === null), stream: null };
  }
}

function responseFor(entry) {
  const available = isVerified(entry);
  const verification = available ? "verified" : entry?.misses >= REQUIRED_MISSES ? "unavailable" : "pending";
  return { ok: true, available, verification, checked: Boolean(entry?.checked),
    stream: available ? JSON.parse(entry.stream) : null };
}

function recordCheck(key, previous, checked, stream) {
  const now = Date.now();
  const entry = {
    key, checked: Number(checked), lastCheck: now, checks: (previous?.checks || 0) + 1,
    misses: stream ? 0 : (previous?.misses || 0) + Number(checked),
    lastSuccess: stream ? now : previous?.lastSuccess || 0,
    stream: stream ? JSON.stringify(stream) : previous?.stream || null,
  };
  if (statements) statements.write.run(entry);
  else {
    if (!cache.has(key) && cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
  }
  return entry;
}

function nextCheckAt(entry) {
  if (!entry) return 0;
  const retrying = !entry.checked || (!isVerified(entry) && entry.misses < REQUIRED_MISSES) ||
    (isVerified(entry) && entry.misses > 0);
  return entry.lastCheck + (retrying ? RETRY_MS : RECHECK_MS);
}

export async function checkVidstream3Availability({ tmdbId, season = 1, episode = 1, movie = false } = {}) {
  const args = { tmdbId: Number(tmdbId), season: Number(season), episode: Number(episode), movie };
  if (![args.tmdbId, args.episode].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(args.season) || args.season < 0) {
    return responseFor({ checked: true });
  }
  const key = keyFor(args);
  const previous = episodeEvidence(key);
  if (nextCheckAt(previous) > Date.now()) return responseFor(previous);
  if (pending.has(key)) return pending.get(key);

  const task = (async () => {
    let result = { checked: false, stream: null };
    const signal = AbortSignal.timeout(PROBE_MS);
    try {
      const response = await fetch(`${embedOrigin}/embed/${key.replace(":", "/")}`, { signal });
      if (response.ok) result = await verifyMedia(embedConfig(await response.text()), args, signal);
      else {
        await response.body?.cancel();
        result.checked = [404, 410].includes(response.status);
      }
    } catch {
      // Transport failures leave the last definitive evidence intact.
    }
    return responseFor(recordCheck(key, previous, result.checked, result.stream));
  })().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export function startHindiRechecks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hindi_episode_verification (
      key TEXT PRIMARY KEY, checked INTEGER NOT NULL, lastCheck INTEGER NOT NULL,
      checks INTEGER NOT NULL, misses INTEGER NOT NULL, lastSuccess INTEGER NOT NULL, stream TEXT
    )
  `);
  statements = {
    read: db.prepare("SELECT * FROM hindi_episode_verification WHERE key = ?"),
    write: db.prepare(`
      INSERT INTO hindi_episode_verification (key, checked, lastCheck, checks, misses, lastSuccess, stream)
      VALUES (@key, @checked, @lastCheck, @checks, @misses, @lastSuccess, @stream)
      ON CONFLICT(key) DO UPDATE SET checked = excluded.checked, lastCheck = excluded.lastCheck,
        checks = excluded.checks, misses = excluded.misses, lastSuccess = excluded.lastSuccess, stream = excluded.stream
    `),
  };

  const candidates = new Map();
  for (const [id, tmdbId, season, episode, movie] of CATALOGUE_ROWS) {
    if (ambiguousTitles.has(id)) continue;
    const info = { tmdbId, season, episode, movie };
    candidates.set(keyFor(info), info);
  }
  for (const ranges of Object.values(episodeMappings)) {
    for (const range of ranges) {
      const info = rangeOpening(range);
      candidates.set(keyFor(info), info);
    }
  }
  let running = false;
  async function run() {
    if (running) return;
    const now = Date.now();
    const due = [...candidates].filter(([key]) => nextCheckAt(episodeEvidence(key)) <= now);
    if (!due.length) return;
    running = true;
    try {
      let index = 0;
      await Promise.all(Array.from({ length: 4 }, async () => {
        while (index < due.length) {
          const [, episode] = due[index++];
          await checkVidstream3Availability(episode);
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
      }));
    } finally {
      running = false;
    }
  }
  const tick = () => run().catch((error) => console.error("[hindi] catalogue check failed:", error.message));
  setInterval(tick, 10_000).unref();
  tick();
}
