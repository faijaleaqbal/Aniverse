/**
 * AniList GraphQL proxy (server side only — the browser never calls AniList).
 * Free, keyless API: POST https://graphql.anilist.co (~90 req/min per IP).
 * Every response is cached in memory (10 min TTL; 1 h for single titles)
 * so the site stays inside the rate limit. No DB changes, no dependencies.
 *
 * CONTENT RULES (enforced here, on EVERY query):
 *   - `isAdult: false` is added to every AniList query, and adult media are
 *     filtered again on the way out. Hentai is excluded from search, browse,
 *     airing and direct links.
 *   - `format_not: MUSIC` is added to every AniList query, and MUSIC media are
 *     filtered again on the way out. AniList's MUSIC format (music videos /
 *     promotional clips) is not part of the anime catalog, so it is excluded
 *     from search, browse, airing and direct links exactly like adult media.
 *   - `is18plus` is a SEPARATE rule: mature-but-not-hentai titles (the
 *     "Ecchi" genre) stay visible and are tagged 18+. The UI only renders the
 *     badge from that flag — it never decides by itself.
 */

import { malIdOverride } from "./mal-overrides.js";
import { resolveTmdbInfo } from "./tmdb.js";

const ANILIST_URL = (process.env.ANILIST_URL || "https://graphql.anilist.co").replace(/\/+$/, "");
const TIMEOUT_MS = 6000;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
/* Browse lists (trending / popular / top / newest) change slowly — a
   30-min cache keeps most visits warm instead of re-hitting AniList
   every 10 minutes (user order 2026-11-29: fast load). */
const BROWSE_TTL_MS = 30 * 60 * 1000;
export const LIVE_TITLE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 500;

export class AniListBusyError extends Error {
  constructor(message = "AniList is busy") {
    super(message);
    this.name = "AniListBusyError";
  }
}

/* AniList answers "Media(id: <adult id>)" with a GraphQL Not Found error
   (HTTP 404 + errors[].status 404). That is NOT a busy service — the title
   simply is not available (because it is adult). */
export class AniListNotFoundError extends Error {
  constructor(message = "Not found") {
    super(message);
    this.name = "AniListNotFoundError";
  }
}

/* 429 from AniList: the per-minute request budget is empty. This is NOT a
   transient blip — retrying immediately only burns the next window, and the
   old blanket retry did exactly that (a burst of searches kept the shared
   server IP pinned at zero for minutes). It carries when the budget resets
   so the route can tell the UI how long to wait. */
export class AniListRateLimitError extends AniListBusyError {
  constructor(message = "AniList rate limit", retryAfterMs = 0) {
    super(message);
    this.name = "AniListRateLimitError";
    this.retryAfterMs = Math.max(0, Number(retryAfterMs) || 0);
  }
}

/* AniList allows 30 requests/min unauthenticated, and EVERY visitor's search
   is proxied through this one server, so the budget is shared site-wide.
   Once it is empty every request 429s. Remember the reset moment and fail
   fast (no network, no retry) until then — hammering makes it worse. */
let anilistBlockedUntil = 0;
let anilistRateRemaining = 30;
const STALE_ON_ERROR_TTL_MS = 24 * 60 * 60 * 1000;
const HINDI_METADATA_TTL_MS = 6 * 60 * 60 * 1000;

export function getAniListRetryAfterMs() {
  return Math.max(0, anilistBlockedUntil - Date.now());
}

/* (query + variables) -> { at, ttl, value }. Lazy expiry on read + a size cap
   with oldest-first eviction keeps the Map bounded without a timer. */
const cache = new Map();
const queryInFlight = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > hit.ttl) return null;
  return hit.value;
}

/* Expired-but-recent entries are kept on purpose: a search snapshot can be
   served again when AniList is down (stale-while-error), so an outage never
   turns a previously working search into "live results are unavailable".
   The size cap in cacheSet still evicts the oldest entries first. */
function cacheGetStale(key, maxAgeMs) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > maxAgeMs) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttl) {
  if (cache.size >= CACHE_MAX) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of cache) {
      if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
    }
    if (oldestKey != null) cache.delete(oldestKey);
  }
  cache.set(key, { at: Date.now(), ttl, value });
}

export function clearAniListCache() {
  cache.clear();
  queryInFlight.clear();
  /* Counts live in their own store, but they are just cached AniList data:
     a test/ops clear must reset them too or a stale count outlives the rest. */
  yearCountCache.clear();
  yearCountInFlight.clear();
  azSnapshotInFlight.clear();
  genreCache = null;
  anilistBlockedUntil = 0;
  anilistRateRemaining = 30;
}

/* Shared media fields for every query (spec). isAdult: false and
   format_not: MUSIC are added to every AniList query — hentai and MUSIC
   media are excluded everywhere. */
export const MEDIA_FIELDS = `
  id idMal isAdult
  title { romaji english native }
  coverImage { large extraLarge }
  bannerImage
  description(asHtml: false)
  episodes duration format status type
  startDate { year month day }
  endDate { year month day }
  genres averageScore seasonYear popularity favourites
  nextAiringEpisode { episode airingAt }
  trailer { id site thumbnail }
  externalLinks { id url site type }
`;

/* POST the GraphQL query with an 8s timeout. 5xx / timeout / network failure
   surface as AniListBusyError -> the routes answer HTTP 502
   {error:"search_busy"} and the UI degrades to the local catalog.
   Transient failures are retried ONCE after a short delay (user order
   2026-11-29: search showed "Service is busy" on a ~2min AniList blip
   even though the catalog was fine) — a blip that heals in under a second
   never reaches the user. A definitive miss (GraphQL "Not Found") and a 429
   (empty rate-limit budget) are never retried. */
const ANILIST_RETRY_DELAY_MS = 400;

export async function anilistQuery(query, variables, ttlMs = DEFAULT_TTL_MS, options = {}) {
  const key = JSON.stringify({ query, variables });
  const hit = cacheGet(key);
  if (hit) return hit;

  /* The shared budget is already exhausted: serve stale cache if available,
     otherwise fail fast instead of firing a request that can only 429 again. */
  const blockedFor = anilistBlockedUntil - Date.now();
  if (blockedFor > 0) {
    const stale = cacheGetStale(key, STALE_ON_ERROR_TTL_MS);
    if (stale) return stale;
    throw new AniListRateLimitError("AniList rate limit window is empty", blockedFor);
  }

  const running = queryInFlight.get(key);
  if (running) return running;

  /* Search calls pass a shorter deadline + attempt budget so the API can
     answer before the browser gives up (see buildSearchSnapshot). */
  const attempts = Number(options.attempts) > 0 ? Math.max(1, Math.floor(Number(options.attempts))) : 2;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS;

  const task = (async () => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await anilistQueryOnce(query, variables, ttlMs, timeoutMs);
      } catch (err) {
        if (err instanceof AniListNotFoundError) throw err;
        if (err instanceof AniListRateLimitError) {
          const stale = cacheGetStale(key, STALE_ON_ERROR_TTL_MS);
          if (stale) return stale;
          throw err;
        }
        if (attempt < attempts - 1) {
          await new Promise((r) => setTimeout(r, ANILIST_RETRY_DELAY_MS));
          continue;
        }
        const stale = cacheGetStale(key, STALE_ON_ERROR_TTL_MS);
        if (stale) return stale;
        throw err;
      }
    }
    /* Unreachable: the loop always returns or throws. */
    throw new AniListBusyError("AniList request failed");
  })().finally(() => {
    queryInFlight.delete(key);
  });

  queryInFlight.set(key, task);
  return task;
}

async function anilistQueryOnce(query, variables, ttlMs, timeoutMs = TIMEOUT_MS) {
  const key = JSON.stringify({ query, variables });
  // The deadline covers both response headers and consumption of the body.
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  /* Optional: a personal AniList token raises the shared budget from 30 to
     90 requests/min. Set ANILIST_TOKEN in the service environment. */
  if (process.env.ANILIST_TOKEN) headers.Authorization = `Bearer ${process.env.ANILIST_TOKEN}`;
  let res;
  try {
    res = await fetch(ANILIST_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      signal,
    });
  } catch {
    throw new AniListBusyError("AniList request failed or timed out");
  }
  const remainingHdr = res.headers.get("x-ratelimit-remaining");
  if (remainingHdr != null) {
    const rem = Number(remainingHdr);
    if (Number.isFinite(rem)) anilistRateRemaining = Math.max(0, rem);
  }
  if (res.status === 429) {
    anilistRateRemaining = 0;
    if (res.body) await res.body.cancel().catch(() => {});
    const resetSec = Number(res.headers.get("x-ratelimit-reset"));
    let retryAfterMs = 60_000;
    if (Number.isFinite(resetSec) && resetSec > 0) {
      /* AniList sends seconds-until-reset; tolerate an absolute epoch too. */
      retryAfterMs = resetSec > 1e9 ? Math.max(1000, resetSec * 1000 - Date.now()) : resetSec * 1000;
    }
    retryAfterMs = Math.min(retryAfterMs, 5 * 60 * 1000);
    anilistBlockedUntil = Math.max(anilistBlockedUntil, Date.now() + retryAfterMs);
    throw new AniListRateLimitError("AniList rate limit exhausted", retryAfterMs);
  }
  if (res.status >= 500) {
    if (res.body) await res.body.cancel().catch(() => {});
    throw new AniListBusyError(`AniList responded ${res.status}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    if (signal.aborted) throw new AniListBusyError("AniList response body timed out");
    if (!res.ok) throw new AniListBusyError(`AniList responded ${res.status}`);
    throw new AniListBusyError("AniList returned invalid JSON");
  }
  if (body && Array.isArray(body.errors) && body.errors.length) {
    /* A GraphQL "Not Found" means the title does not exist for this query
       (the isAdult filter hides adult titles that way). Everything else —
       rate limits, upstream errors — is "busy". */
    const allNotFound = body.errors.every(
      (e) => e && (e.status === 404 || /not found/i.test(String(e.message || "")))
    );
    if (allNotFound) {
      /* Cache the miss so a direct link to an adult title does NOT hit
         AniList again on every request (rate limit). */
      cacheSet(key, { Media: null }, ttlMs);
      throw new AniListNotFoundError("AniList: not found");
    }
    throw new AniListBusyError("AniList query error");
  }
  if (!res.ok) throw new AniListBusyError(`AniList responded ${res.status}`);
  const data = body ? body.data : null;
  cacheSet(key, data, ttlMs);
  return data;
}

/* AniList descriptions carry HTML (<br>, <i>, <b>) even with asHtml:false.
   The site renders synopses as text — strip tags and collapse whitespace. */
function cleanDescription(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* AniList's own `isAdult` flag already removes the titles it knows as
   adult. A handful of hentai titles are NOT flagged by AniList (their title
   carries the word), so they get a second, server-side screen: the title
   itself names the content. This runs on the server for every title the
   API returns — search, browse, airing and direct links alike.

   "xxx" is matched as a whole word, so xxxHOLiC (a legitimate series) is
   NOT caught. "sex" is deliberately absent — "Sex Education" is a real anime. */
const ADULT_TITLE_PATTERN = /\b(hentai|porn|nsfw|18\+)\b/i;

/* True when a title must never reach the site. */
export function isAdultMedia(media) {
  if (!media) return false;
  if (media.isAdult) return true;
  const title = media.title || {};
  const blob = [title.english, title.romaji, title.native].filter(Boolean).join(" ");
  if (ADULT_TITLE_PATTERN.test(blob)) return true;
  /* The description catches the hentai titles whose own title is clean but
     whose credits/plot name the content (e.g. "music by HENTAI SHINSHI CLUB"). */
  return ADULT_TITLE_PATTERN.test(String(media.description || ""));
}

/* True when a title is AniList's MUSIC format (music videos / promotional
   clips). The site is an anime catalog, so MUSIC media are excluded exactly
   like adult media: `format_not: MUSIC` on every query AND this screen on the
   way out. The format is matched exactly (AniList's enum is uppercase), so a
   genre named "Music" is not caught — only the media format. */
export function isMusicMedia(media) {
  if (!media) return false;
  return media.format === "MUSIC";
}

/* AniList's image CDN (s4.anilist.co) refuses cross-site <img> requests, so
   hotlinked live posters never render and every card falls back to the
   placeholder. Live covers are therefore served through the site's OWN
   origin (/api/cover) — the same artwork, but a same-origin URL the browser
   can always load. Non-AniList URLs pass through untouched. */
const ANILIST_COVER_HOSTS = new Set(["s4.anilist.co"]);
function localCoverUrl(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && ANILIST_COVER_HOSTS.has(u.hostname)) {
      return `/api/cover?url=${encodeURIComponent(u.href)}`;
    }
  } catch {
    /* Not an absolute URL — leave it alone. */
  }
  return url;
}

const TRAILER_OVERRIDES = new Map([
  [154587, { site: "youtube", id: "Iwr1aLEDpe4" }],
]);

function normalizeTrailer(trailer, anilistId) {
  const idOverride = Number(anilistId);
  trailer = TRAILER_OVERRIDES.get(idOverride) || trailer ||
    (idOverride === 1735 ? { site: "youtube", id: "22R0j8UKRzY" } : null);
  if (!trailer || typeof trailer !== "object") return null;
  const id = typeof trailer.id === "string" ? trailer.id.trim() : "";
  const site = typeof trailer.site === "string" ? trailer.site.trim().toLowerCase() : "";
  if (!id || !site) return null;
  if (site === "youtube") {
    if (!/^[A-Za-z0-9_-]{6,32}$/.test(id)) return null;
    const thumbnail = typeof trailer.thumbnail === "string" && /^https:\/\//i.test(trailer.thumbnail)
      ? trailer.thumbnail
      : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    return {
      id,
      site: "youtube",
      thumbnail,
      embedUrl: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0`,
      watchUrl: `https://www.youtube.com/watch?v=${id}`,
    };
  }
  if (site === "dailymotion") {
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(id)) return null;
    const thumbnail = typeof trailer.thumbnail === "string" && /^https:\/\//i.test(trailer.thumbnail)
      ? trailer.thumbnail
      : null;
    return {
      id,
      site: "dailymotion",
      thumbnail,
      embedUrl: `https://www.dailymotion.com/embed/video/${id}?autoplay=1`,
      watchUrl: `https://www.dailymotion.com/video/${id}`,
    };
  }
  return null;
}

/* Map AniList media to the site's title shape. is18plus is a SERVER rule:
   true when the genres include "Ecchi" (mature-but-not-hentai stays visible
   with an 18+ tag). isAdult titles never reach this mapper — every query
   filters them out. The UI only renders the badge from this flag. */
export function mediaView(media) {
  if (!media) return null;
  const genres = Array.isArray(media.genres) ? media.genres : [];
  const title = media.title || {};
  const name = title.english || title.romaji || title.native || "Unknown title";
  /* A MAL id is only ever overridden when AniList has NONE. Every AniList
     query carries idMal, so a real id always wins and this map can only fill
     the genuine gaps (see mal-overrides.js). */
  const malId = media.idMal != null ? Number(media.idMal) : malIdOverride(media.id);
  /* Spotlight heroes are full-bleed, so they need AniList's wide banner, not
     the portrait card cover (a 230px cover upscaled to 1900px is a blurry
     mess). Fall back to the largest cover only when no banner exists. */
  const cover = localCoverUrl((media.coverImage && media.coverImage.large) || null);
  const banner = localCoverUrl(media.bannerImage) ||
    localCoverUrl((media.coverImage && media.coverImage.extraLarge) || null) ||
    cover;
  return {
    live: true,
    anilistId: media.id,
    malId: malId != null ? Number(malId) : null,
    name,
    englishTitle: title.english || null,
    romajiTitle: title.romaji || null,
    nativeTitle: title.native || null,
    cover,
    banner,
    synopsis: cleanDescription(media.description),
    episodes: media.episodes != null ? Number(media.episodes) : null,
    runtimeMin: media.duration != null ? Number(media.duration) : null,
    format: media.format || null,
    kind: media.format === "MOVIE" ? "Film" : "Series",
    status: media.status || null,
    year: (media.startDate && media.startDate.year) || media.seasonYear || null,
    seasonYear: media.seasonYear || null,
    startDate: media.startDate || null,
    endDate: media.endDate || null,
    genres,
    score: media.averageScore != null ? Number(media.averageScore) : null,
    popularity: media.popularity != null ? Number(media.popularity) : null,
    favourites: media.favourites != null ? Number(media.favourites) : null,
    nextAiringEpisode: media.nextAiringEpisode || null,
    trailer: normalizeTrailer(media.trailer, media.id),
    is18plus: genres.includes("Ecchi"),
    ...resolveTmdbInfo({
      anilistId: media.id,
      malId: malId != null ? Number(malId) : null,
      format: media.format,
      externalLinks: media.externalLinks,
    }),
  };
}

/* Detail-only fields. These are HEAVY (characters/relations/tags) and are
   fetched by /api/live only — the list endpoints (search/browse/airing) keep
   MEDIA_FIELDS so a grid page never pays for them. */
export const LIVE_DETAIL_FIELDS = `
  ${MEDIA_FIELDS}
  season
  studios { nodes { name isAnimationStudio } }
  characters(perPage: 12, sort: [ROLE, RELEVANCE]) {
    edges {
      role
      node { name { full } image { large } }
      voiceActors(language: JAPANESE) { name { full } image { large } }
      voiceActorRoles(language: JAPANESE, sort: [RELEVANCE, ID]) {
        roleNotes
        voiceActor { name { full } image { large } }
      }
    }
  }
  relations {
    edges {
      relationType
      node { id idMal isAdult type title { romaji english } coverImage { large } format status }
    }
  }
  # "More Like This": AniList's own recommendation edges. Screened like
  # everything else (a recommendation can point at an adult title).
  recommendations(perPage: 12) {
    nodes {
      rating
      mediaRecommendation { id idMal isAdult title { romaji english } coverImage { large } averageScore format }
    }
  }
  tags { name rank isMediaSpoiler }
  streamingEpisodes { title thumbnail }
`;

const MINOR_VA_ROLE_RE = /\b(child|young|kid|teen|boy|girl|infant|baby|flashback)\b/i;

function selectMainVoiceActor(edge) {
  if (!edge || typeof edge !== "object") return null;
  if (Array.isArray(edge.voiceActorRoles) && edge.voiceActorRoles.length) {
    const main = edge.voiceActorRoles.find(
      (r) => r && r.voiceActor && r.voiceActor.name && !MINOR_VA_ROLE_RE.test(String(r.roleNotes || ""))
    );
    if (main && main.voiceActor) return main.voiceActor;
    const first = edge.voiceActorRoles.find((r) => r && r.voiceActor);
    if (first && first.voiceActor) return first.voiceActor;
  }
  return Array.isArray(edge.voiceActors) ? edge.voiceActors[0] || null : null;
}

function parseStreamingEpisodes(streamingEpisodes) {
  if (!Array.isArray(streamingEpisodes) || !streamingEpisodes.length) {
    return { episodeTitles: {}, episodesList: [] };
  }
  const episodeTitles = {};
  const episodesList = [];
  for (let i = 0; i < streamingEpisodes.length; i++) {
    const raw = streamingEpisodes[i];
    const rawTitle = raw && typeof raw.title === "string" ? raw.title.trim() : "";
    if (!rawTitle) continue;
    let epNum = i + 1;
    let cleanTitle = rawTitle;
    const m = rawTitle.match(/^(?:Episode|Ep\.?)\s*(\d+)\s*[-–:]\s*(.+)$/i)
      || rawTitle.match(/^(\d+)\s*[-–:]\s*(.+)$/);
    if (m) {
      epNum = Number(m[1]);
      cleanTitle = m[2].trim();
    }
    if (!Number.isFinite(epNum) || epNum <= 0 || !cleanTitle) continue;
    if (!episodeTitles[epNum]) {
      episodeTitles[epNum] = cleanTitle;
      episodesList.push({
        ep_num: epNum,
        title: cleanTitle,
        thumbnail: raw.thumbnail && /^https:\/\//i.test(raw.thumbnail) ? raw.thumbnail : null,
      });
    }
  }
  episodesList.sort((a, b) => a.ep_num - b.ep_num);
  return { episodeTitles, episodesList };
}

/* Map a detail response onto the site shape: everything mediaView exposes,
   plus the live-detail metadata. Studios are animation studios only;
   characters are the top 6 by AniList's ROLE/RELEVANCE sort; relations are
   ANIME only and adult/MUSIC-screened (a relation can point at an excluded
   title even when the parent query is isAdult: false, format_not: MUSIC). */
export function liveDetailView(media) {
  const base = mediaView(media);
  if (!base) return null;

  /* AniList can return the same studio twice in nodes (Demon Slayer showed
     "ufotable, ufotable") — dedupe, keeping first-seen order. */
  const studios = (media.studios && Array.isArray(media.studios.nodes))
    ? [...new Set(media.studios.nodes
        .filter((n) => n && n.isAnimationStudio && n.name)
        .map((n) => n.name))]
    : [];

  const characterEdges = (media.characters && Array.isArray(media.characters.edges))
    ? media.characters.edges
    : [];
  const characters = characterEdges.slice(0, 6)
    .map((edge) => {
      const node = (edge && edge.node) || {};
      const va = selectMainVoiceActor(edge);
      return {
        name: (node.name && node.name.full) || null,
        image: localCoverUrl(node.image && node.image.large),
        role: (edge && edge.role) || null,
        voiceActor: va
          ? {
              name: (va.name && va.name.full) || null,
              image: localCoverUrl(va.image && va.image.large),
            }
          : null,
      };
    })
    .filter((c) => c.name);

  const relationEdges = (media.relations && Array.isArray(media.relations.edges))
    ? media.relations.edges
    : [];
  const relations = relationEdges
    .map((edge) => {
      const node = edge && edge.node;
      if (!node) return null;
      if (node.type && node.type !== "ANIME") return null;
      if (isAdultMedia(node) || isMusicMedia(node)) return null;
      const title = node.title || {};
      return {
        relationType: edge.relationType || null,
        anilistId: node.id != null ? Number(node.id) : null,
        malId: node.idMal != null ? Number(node.idMal) : null,
        name: title.english || title.romaji || "Unknown title",
        cover: localCoverUrl(node.coverImage && node.coverImage.large),
        format: node.format || null,
        status: node.status || null,
      };
    })
    .filter(Boolean);

  const rawTags = Array.isArray(media.tags)
    ? media.tags
        .map((t) => ({
          name: t.name || null,
          rank: t.rank != null ? Number(t.rank) : null,
          isMediaSpoiler: !!t.isMediaSpoiler,
        }))
        .filter((t) => t.name && !t.isMediaSpoiler)
        .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
    : [];
  const highRankTags = rawTags.filter((t) => t.rank == null || t.rank >= 75);
  const tags = (highRankTags.length ? highRankTags : rawTags.filter((t) => t.rank == null || t.rank >= 60)).slice(0, 15);
  const { episodeTitles, episodesList } = parseStreamingEpisodes(media.streamingEpisodes);

  /* Recommendations ("More Like This"). A node whose mediaRecommendation is
     null (deleted/unavailable media) or that points at the title itself is
     dropped, and every survivor goes through the SAME adult/MUSIC screen as
     every other title on the site — a recommendation edge is not a trusted
     source.
     `rating` is AniList's own score for the edge; it is kept because it is
     real data, but nothing is invented when it is absent. */
  const recommendationNodes = (media.recommendations && Array.isArray(media.recommendations.nodes))
    ? media.recommendations.nodes
    : [];
  const recommendations = recommendationNodes
    .map((node) => {
      const rec = node && node.mediaRecommendation;
      if (!rec) return null;
      if (rec.id != null && media.id != null && Number(rec.id) === Number(media.id)) return null;
      if (isAdultMedia(rec) || isMusicMedia(rec)) return null;
      const title = rec.title || {};
      return {
        anilistId: rec.id != null ? Number(rec.id) : null,
        malId: rec.idMal != null ? Number(rec.idMal) : null,
        name: title.english || title.romaji || "Unknown title",
        cover: localCoverUrl(rec.coverImage && rec.coverImage.large),
        score: rec.averageScore != null ? Number(rec.averageScore) : null,
        format: rec.format || null,
        rating: node.rating != null ? Number(node.rating) : null,
        ...resolveTmdbInfo({
          anilistId: rec.id != null ? Number(rec.id) : null,
          malId: rec.idMal != null ? Number(rec.idMal) : null,
          format: rec.format,
        }),
      };
    })
    .filter(Boolean);

  return {
    ...base,
    startDate: media.startDate || null,
    endDate: media.endDate || null,
    season: media.season || null,
    studios,
    characters,
    relations,
    recommendations,
    tags,
    episodeTitles,
    episodesList,
    banner: localCoverUrl(media.bannerImage) || base.banner,
  };
}

const PAGE_INFO_FIELDS = `pageInfo { total currentPage lastPage hasNextPage }`;

function pageResult(pageData) {
  const media = (pageData && Array.isArray(pageData.media)) ? pageData.media : [];
  return {
    results: media.filter((m) => m && !isAdultMedia(m) && !isMusicMedia(m)).map(mediaView),
    pageInfo: (pageData && pageData.pageInfo) || { total: 0, currentPage: 1, lastPage: 1, hasNextPage: false },
  };
}

/* GET /api/search — SEARCH_MATCH, anime only, adult excluded.
   AniList's SEARCH_MATCH pagination is NOT stable: every page re-runs the
   fuzzy match and returns a different total (a "Naruto" search reported
   5,000 matches on page 1 and 26 on page 3), and consecutive pages can hand
   back the SAME titles — which made the site's page 2 largely repeat page 1.
   So the search is served from a SNAPSHOT: one fixed set of results is
   fetched, de-duplicated by AniList id, screened for adult content, and
   cached. Every page of a given query is then a slice of that one immutable
   set — the total never moves, no page repeats another page's titles, and
   there is never a page past the end.

   ONE page (50 candidates) is enough for 4 result pages and keeps the shared
   unauthenticated AniList budget (30 req/min for the whole server) from being
   burned by type-ahead: the old 3-page fetch multiplied every keystroke by
   three and exhausted the budget after ~10 searches a minute, which is what
   made search silently fall back to an empty local-only list. */
export const SEARCH_PAGE_SIZE = 12;
const SEARCH_SNAPSHOT_PAGES = 1;
const SEARCH_SNAPSHOT_PER_PAGE = 50;
const SEARCH_SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000;
/* Outage grace: an expired snapshot may still be served when AniList fails
   within this window, so a transient blip never hides previously working
   results behind the "live results are unavailable" notice. */
const SEARCH_SNAPSHOT_STALE_TTL_MS = 24 * 60 * 60 * 1000;
/* Keep a cold search inside the browser's 10s API timeout: two 4s attempts
   plus the retry delay (~8.4s), instead of the default 2 x 8s that the
   browser aborts mid-flight and reports as a failed search. */
const SEARCH_SNAPSHOT_ANILIST = { timeoutMs: 3500, attempts: 2 };

/* In-flight snapshot builds, keyed by the normalized query. The search page
   fires concurrent /api/search calls (dropdown + grid); without dedup every
   cold-cache caller built its OWN snapshot from AniList's non-deterministic
   SEARCH_MATCH, so concurrent callers got DIFFERENT result sets (audit-6 B4:
   totals [0, 5, 5, 5, 5] for one query). Callers that arrive while a build
   is running await the SAME promise; the entry is removed when it settles
   (success or failure). */
const snapshotInFlight = new Map();

/* Build one snapshot from a single 50-row AniList page. A failure throws
   AniListBusyError (the route degrades to the local catalog) instead of
   returning an empty set that would then be cached as a real "no results". */
async function buildSearchSnapshot(q) {
  const query = `query ($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(search: $search, type: ANIME, sort: SEARCH_MATCH, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} }
    }
  }`;
  const pages = await Promise.all(
    Array.from({ length: SEARCH_SNAPSHOT_PAGES }, (_, i) =>
      anilistQuery(query, { search: q, page: i + 1, perPage: SEARCH_SNAPSHOT_PER_PAGE }, undefined, SEARCH_SNAPSHOT_ANILIST)
        .then((data) => ({
          ok: true,
          media: data && data.Page && Array.isArray(data.Page.media) ? data.Page.media : [],
        }))
        .catch(() => ({ ok: false, media: [] }))
    )
  );
  if (pages.every((p) => !p.ok)) {
    throw new AniListBusyError("AniList search failed");
  }

  const seen = new Set();
  const items = [];
  for (const media of pages.flatMap((p) => p.media)) {
    if (!media || media.id == null || seen.has(media.id)) continue;
    if (isAdultMedia(media) || isMusicMedia(media)) continue;
    seen.add(media.id);
    items.push(mediaView(media));
  }
  const ranked = rankSearchItems(items, q);
  return filterRelevantSearchItems(ranked, q);
}

/* ---------------------------------------------------------------------------
   PREFIX SEARCH SUPPLEMENT

   AniList's `search` argument is WHOLE-WORD, not prefix: "naruto" finds the
   show, "narut" finds NOTHING, and "nar" finds only titles whose word IS
   "nar" (Narudoma). A viewer typing a live prefix — the normal way anyone
   searches — got "no results" for a title one keystroke away, so the search
   box looked broken for every partial query.

   AniList cannot be asked for prefix matches, so the site matches them itself
   against ONE shared pool: the most popular titles, fetched once (10 pages x
   50) and reused for every prefix query for six hours. `nar` then resolves
   Naruto (popularity #12) and Naruto: Shippuden (#26) without any extra
   upstream request per keystroke.

   The pool is a best-effort candidate set, never a filter: a pool failure
   leaves the normal search result untouched, and a pool hit only ADDS titles
   (ranked, de-duplicated) — it never removes one.
   ------------------------------------------------------------------------ */
const PREFIX_POOL_PAGES = 6;
const PREFIX_POOL_PER_PAGE = 50;
const PREFIX_POOL_TTL_MS = 6 * 60 * 60 * 1000;
const PREFIX_POOL_STALE_TTL_MS = 24 * 60 * 60 * 1000;
/* A failed/empty pool is retried soon: the shared AniList budget is empty for
   at most a minute at a time, so caching the failure for five would keep
   prefix search dark long after AniList recovered. */
const PREFIX_POOL_RETRY_MS = 60 * 1000;
/* Wait this long for a cold pool before answering without it. AniList can be
   slow; the browser gives up on the whole search at 10s. */
const PREFIX_POOL_WAIT_MS = 4000;
/* Below this many live results a query looks like a partial word. */
const PREFIX_THIN_RESULTS = 12;
const PREFIX_MAX_QUERY = 24;

const prefixPoolInFlight = new Map();

/* The words a prefix query is matched against: lowercased, punctuation
   stripped, at least 2 characters, at most four of them. */
export function prefixQueryTokens(query) {
  const norm = normalizeSearchText(query);
  if (!norm) return [];
  return norm.split(" ").filter((w) => w.length >= 2).slice(0, 4);
}

/* Every query word must begin a word of at least one title candidate
   ("nar shipp" matches "Naruto: Shippuden"). Matching a word START — not a
   substring — is what makes "nar" a prefix search instead of noise. */
export function itemMatchesPrefix(item, tokens) {
  if (!item || !Array.isArray(tokens) || !tokens.length) return false;
  const words = itemTitleCandidates(item)
    .map((c) => normalizeSearchText(c))
    .filter(Boolean)
    .map((c) => c.split(" "));
  if (!words.length) return false;
  return tokens.every((tok) =>
    words.some((list) => list.some((word) => word.startsWith(tok)))
  );
}

/* Stable identity for a pooled/merged item: mediaView() exposes `anilistId`,
   NOT `id`, so keying on `id` alone silently dropped every candidate. */
export function searchItemKey(item) {
  if (!item || typeof item !== "object") return null;
  const raw = item.id ?? item.anilistId ?? item.malId;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* Pure: take the pool and return the items whose title starts a query word,
   de-duplicated by id and capped. Exposed for tests. */
export function filterPrefixPool(pool, query, limit = 30) {
  const tokens = prefixQueryTokens(query);
  if (!tokens.length || !Array.isArray(pool)) return [];
  const seen = new Set();
  const out = [];
  for (const item of pool) {
    const key = searchItemKey(item);
    if (key == null || seen.has(key)) continue;
    if (!itemMatchesPrefix(item, tokens)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function buildPrefixPool() {
  const query = `query ($page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(type: ANIME, sort: POPULARITY_DESC, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} }
    }
  }`;
  const pages = await Promise.all(
    Array.from({ length: PREFIX_POOL_PAGES }, (_, i) =>
      anilistQuery(query, { page: i + 1, perPage: PREFIX_POOL_PER_PAGE })
        .then((data) => (data && data.Page && Array.isArray(data.Page.media) ? data.Page.media : []))
        .catch(() => [])
    )
  );
  const seen = new Set();
  const items = [];
  for (const media of pages.flat()) {
    if (!media || media.id == null || seen.has(media.id)) continue;
    if (isAdultMedia(media) || isMusicMedia(media)) continue;
    seen.add(media.id);
    items.push(mediaView(media));
  }
  return items;
}

/* The shared pool, cached. A failed build is remembered for a few minutes so
   one outage does not turn every keystroke into ten more requests. */
async function prefixPool() {
  const key = "prefix-pool:popular";
  const hit = cacheGet(key);
  if (hit) return hit;
  const running = prefixPoolInFlight.get(key);
  if (running) return running;
  const build = buildPrefixPool()
    .then((items) => {
      if (items.length) cacheSet(key, items, PREFIX_POOL_TTL_MS);
      else cacheSet(key, [], PREFIX_POOL_RETRY_MS);
      return items;
    })
    .catch((err) => {
      const stale = cacheGetStale(key, PREFIX_POOL_STALE_TTL_MS);
      cacheSet(key, stale || [], PREFIX_POOL_RETRY_MS);
      if (!stale) throw err;
      return stale;
    })
    .finally(() => prefixPoolInFlight.delete(key));
  prefixPoolInFlight.set(key, build);
  return build;
}

/* Titles the pool knows by prefix but AniList's word search missed. Never
   throws: a busy/failed pool just contributes nothing. */
export async function searchPrefixSupplement(query, { limit = 30, waitMs = PREFIX_POOL_WAIT_MS } = {}) {
  const q = String(query || "").trim();
  if (q.length < 2 || q.length > PREFIX_MAX_QUERY) return [];
  if (!prefixQueryTokens(q).length) return [];
  let pool;
  try {
    pool = await Promise.race([
      prefixPool(),
      new Promise((resolve) => setTimeout(() => resolve(null), waitMs)),
    ]);
  } catch {
    return [];
  }
  if (!Array.isArray(pool) || !pool.length) return [];
  return filterPrefixPool(pool, q, limit);
}

/* Token fallback for empty searches: AniList's SEARCH_MATCH is phrase-ish —
   "Trap in a dating" matches NOTHING even though "Trapped in a Dating Sim"
   exists ("Trap" is not a word in the title). When the full-query snapshot
   is empty and the query has 2+ significant words, search each word on its
   own (1 page each), merge + de-duplicate, and rank with rankSearchItems.
   Bounded: at most 4 tokens x 1 page, only on empty snapshots, cached like
   any other snapshot under the original query key. */
const SEARCH_STOPWORDS = new Set([
  "a", "an", "the", "in", "on", "of", "to", "and", "or", "for", "with",
  "is", "at", "by", "from", "no", "wa", "ga", "wo", "ni", "season",
]);

function normalizeSearchText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokenizeSearchText(text) {
  const norm = normalizeSearchText(text);
  return norm ? norm.split(/\s+/).filter(Boolean) : [];
}

function significantQueryTokens(query) {
  const all = tokenizeSearchText(query);
  const sig = [];
  for (const w of all) {
    if (!SEARCH_STOPWORDS.has(w) && !sig.includes(w)) sig.push(w);
  }
  return sig.length ? sig : [...new Set(all)];
}

function itemTitleCandidates(item) {
  if (!item || typeof item !== "object") return [];
  const rawTitle = item.title && typeof item.title === "object" ? item.title : {};
  const fields = [
    item.name,
    item.englishTitle,
    item.romajiTitle,
    item.nativeTitle,
    item.realTitle,
    item.english,
    item.romaji,
    item.native,
    rawTitle.english,
    rawTitle.romaji,
    rawTitle.native,
  ];
  const out = [];
  const seen = new Set();
  for (const f of fields) {
    if (typeof f === "string") {
      const s = f.trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  return out;
}

function extractItemYear(item) {
  if (!item || typeof item !== "object") return 0;
  const raw = item.year ?? item.seasonYear ?? (item.startDate && item.startDate.year);
  const y = Number(raw);
  return Number.isFinite(y) && y > 1800 && y < 2200 ? Math.floor(y) : 0;
}

function scoreCandidateMatch(candidate, qRawLower, qNorm, qSigTokens, qAllTokens) {
  const candLower = candidate.toLowerCase().trim();
  const candNorm = normalizeSearchText(candidate);

  if (candLower === qRawLower) return 10000;
  if (qNorm && candNorm === qNorm) return 9500;

  let best = 0;
  if (candLower.startsWith(qRawLower)) {
    const nextCh = candLower[qRawLower.length];
    const boundary = !nextCh || /[\s:;\-–—/(\[]/.test(nextCh);
    best = Math.max(best, boundary ? 7400 : 7000);
  } else if (qNorm && candNorm.startsWith(qNorm)) {
    const nextCh = candNorm[qNorm.length];
    const boundary = !nextCh || nextCh === " ";
    best = Math.max(best, boundary ? 7200 : 6900);
  }
  if (best >= 6900) return best;

  if (qNorm && (` ${candNorm} `).includes(` ${qNorm} `)) {
    best = Math.max(best, 4800);
  } else if (candLower.includes(qRawLower)) {
    best = Math.max(best, 4400);
  } else if (qNorm && candNorm.includes(qNorm)) {
    best = Math.max(best, 4300);
  }

  const candTokens = tokenizeSearchText(candidate);
  const tokensToScore = qSigTokens.length ? qSigTokens : qAllTokens;
  if (tokensToScore.length && candTokens.length) {
    let exactHits = 0;
    let strongHits = 0;
    let weightSum = 0;
    for (const qt of tokensToScore) {
      let tokBest = 0;
      for (const ct of candTokens) {
        if (ct === qt) {
          tokBest = 1;
          break;
        }
        if (ct.startsWith(qt) || (qt.length >= 3 && ct.length >= 3 && qt.startsWith(ct))) {
          if (tokBest < 0.85) tokBest = 0.85;
        } else if (qt.length >= 3 && ct.includes(qt)) {
          if (tokBest < 0.5) tokBest = 0.5;
        }
      }
      if (tokBest === 1) exactHits++;
      if (tokBest >= 0.85) strongHits++;
      weightSum += tokBest;
    }
    if (strongHits === tokensToScore.length) {
      best = Math.max(best, exactHits === tokensToScore.length ? 4200 : 4000);
    } else if (weightSum > 0) {
      const partial = 1000 + Math.round((weightSum / tokensToScore.length) * 2000);
      best = Math.max(best, partial);
    }
  }

  return best;
}

function searchSecondaryBoost(item, refYear) {
  const itemYear = extractItemYear(item);
  const status = String((item && item.status) || "").toUpperCase();
  let recencyBoost = 0;
  if (itemYear) {
    const diff = refYear - itemYear;
    if (itemYear > refYear) {
      recencyBoost = Math.max(10, 45 - (itemYear - refYear - 1) * 15);
    } else if (diff === 0 && status === "NOT_YET_RELEASED") {
      recencyBoost = 50;
    } else if (diff >= 0) {
      recencyBoost = Math.round(120 * Math.max(0, 1 - diff / 6));
    }
  }
  const pop = Number(item && item.popularity);
  const popBoost = Number.isFinite(pop) && pop > 0
    ? Math.min(25, Math.round(Math.log10(pop + 1) * 4))
    : 0;
  const statusBoost = status === "RELEASING" ? 25 : 0;
  return recencyBoost + popBoost + statusBoost;
}

function itemBestMatchScore(item, qRawLower, qNorm, qSigTokens, qAllTokens) {
  const candidates = itemTitleCandidates(item);
  let matchScore = 0;
  for (const cand of candidates) {
    const s = scoreCandidateMatch(cand, qRawLower, qNorm, qSigTokens, qAllTokens);
    if (s > matchScore) matchScore = s;
  }
  return matchScore;
}

/* Drop completely unrelated AniList fuzzy matches (e.g. "Bleach: Fade to Black"
   or commercials returned for "Your Name" due to description/romaji-subtitle
   hits) whenever strong title matches exist. */
function filterRelevantSearchItems(items, query) {
  if (!Array.isArray(items) || items.length <= 1) return items || [];
  const qRawLower = String(query || "").trim().toLowerCase();
  if (!qRawLower) return items;
  const qNorm = normalizeSearchText(qRawLower);
  const qAllTokens = tokenizeSearchText(qRawLower);
  const qSigTokens = significantQueryTokens(qRawLower);

  const scored = items.map((item) => ({
    item,
    matchScore: itemBestMatchScore(item, qRawLower, qNorm, qSigTokens, qAllTokens),
  }));
  const hasStrongMatch = scored.some((entry) => entry.matchScore >= 4000);
  if (!hasStrongMatch) return items;
  return scored.filter((entry) => entry.matchScore > 0).map((entry) => entry.item);
}

/* Pure search ranking: exact > prefix > phrase/all-token > partial/fuzzy token,
   with capped recency, log popularity, and RELEASING boosts on relevant matches. */
export function rankSearchItems(items, query, nowYear) {
  if (!Array.isArray(items)) return [];
  const qRawLower = String(query || "").trim().toLowerCase();
  if (!qRawLower || items.length <= 1) return items.slice();

  const refYear = Number.isFinite(Number(nowYear))
    ? Math.floor(Number(nowYear))
    : new Date().getFullYear();
  const qNorm = normalizeSearchText(qRawLower);
  const qAllTokens = tokenizeSearchText(qRawLower);
  const qSigTokens = significantQueryTokens(qRawLower);

  return items
    .map((item, idx) => {
      const candidates = itemTitleCandidates(item);
      let matchScore = 0;
      for (const cand of candidates) {
        const s = scoreCandidateMatch(cand, qRawLower, qNorm, qSigTokens, qAllTokens);
        if (s > matchScore) matchScore = s;
      }
      const boost = matchScore > 0 ? searchSecondaryBoost(item, refYear) : 0;
      const year = extractItemYear(item);
      const popRaw = Number(item && item.popularity);
      const popularity = Number.isFinite(popRaw) && popRaw > 0 ? popRaw : 0;
      return {
        item,
        idx,
        score: matchScore + boost,
        year,
        popularity,
      };
    })
    .sort((a, b) =>
      b.score - a.score ||
      b.year - a.year ||
      b.popularity - a.popularity ||
      a.idx - b.idx
    )
    .map((entry) => entry.item);
}

/* Derive up to 6 related genre strings from real result data only. */
export function relatedSearchTerms(items, query) {
  if (!Array.isArray(items) || !items.length) return [];
  const qLower = String(query || "").trim().toLowerCase();
  const qNorm = normalizeSearchText(qLower);
  const counts = new Map();
  for (const item of items.slice(0, 24)) {
    if (!item || typeof item !== "object") continue;
    const rawGenres = (Array.isArray(item.anilistGenres) && item.anilistGenres.length)
      ? item.anilistGenres
      : (Array.isArray(item.genres) ? item.genres : []);
    const seenForItem = new Set();
    for (const raw of rawGenres) {
      if (typeof raw !== "string") continue;
      const canon = canonicalGenre(raw);
      if (!canon || ADULT_GENRES.has(canon)) continue;
      const key = canon.toLowerCase();
      if (key === qLower || (qNorm && normalizeSearchText(canon) === qNorm)) continue;
      if (seenForItem.has(key)) continue;
      seenForItem.add(key);
      const hit = counts.get(key);
      if (hit) hit.count += 1;
      else counts.set(key, { label: canon, count: 1 });
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 6)
    .map((entry) => entry.label);
}

function searchTokens(q) {
  const words = String(q || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const tokens = [];
  for (const w of words) {
    if (w.length < 3 || SEARCH_STOPWORDS.has(w)) continue;
    if (!tokens.includes(w)) tokens.push(w);
    if (tokens.length >= 4) break;
  }
  return tokens;
}

function titleTokens(item) {
  const names = [item && item.name, item && item.englishTitle, item && item.romajiTitle]
    .filter(Boolean).join(" ").toLowerCase();
  return names.split(/[^a-z0-9]+/).filter(Boolean);
}

function tokenOverlapScore(item, tokens) {
  const title = titleTokens(item);
  let score = 0;
  for (const tok of tokens) {
    if (title.some((t) => t.startsWith(tok) || tok.startsWith(t))) score++;
  }
  return score;
}

async function buildTokenFallbackSnapshot(tokens, q = "") {
  const query = `query ($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(search: $search, type: ANIME, sort: SEARCH_MATCH, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} }
    }
  }`;
  const pages = await Promise.all(
    tokens.map((tok) =>
      anilistQuery(query, { search: tok, page: 1, perPage: SEARCH_SNAPSHOT_PER_PAGE })
        .then((data) => ({
          ok: true,
          media: data && data.Page && Array.isArray(data.Page.media) ? data.Page.media : [],
        }))
        .catch(() => ({ ok: false, media: [] }))
    )
  );
  if (pages.every((p) => !p.ok)) {
    throw new AniListBusyError("AniList token-fallback search failed on every token");
  }
  const seen = new Set();
  const items = [];
  for (const media of pages.flatMap((p) => p.media)) {
    if (!media || media.id == null || seen.has(media.id)) continue;
    if (isAdultMedia(media) || isMusicMedia(media)) continue;
    seen.add(media.id);
    items.push(mediaView(media));
  }
  /* Drop titles matching NONE of the query's words — AniList's fuzzy match
     can return unrelated titles for a token (page 2 of 'trap in a dating'
     showed titles with neither word). A result must match at least one word. */
  const matched = items.filter((item) => tokenOverlapScore(item, tokens) > 0);
  return rankSearchItems(matched, q || tokens.join(" ")).slice(0, SEARCH_SNAPSHOT_PER_PAGE);
}

/* One snapshot of a search: the raw media list, de-duplicated by id and
   adult-screened. Cached by the query, so all pages share one result set.
   A genuinely empty result (at least one page succeeded, zero matches) is
   cached like any other; an all-pages-failure never is. */
async function searchSnapshot(q) {
  const key = `search-snapshot:${String(q).trim().toLowerCase()}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  /* Stale-while-error: keep the last good snapshot for a day. If AniList is
     down/rate-limited when the 6h snapshot expires, answer with the stale
     one instead of degrading to the (tiny) local library. */
  const stale = cacheGetStale(key, SEARCH_SNAPSHOT_STALE_TTL_MS);

  const running = snapshotInFlight.get(key);
  if (running) return running;

  const build = buildSearchSnapshot(q)
    .then(async (items) => {
      if (items.length === 0) {
        const tokens = searchTokens(q);
        if (tokens.length >= 2) {
          items = await buildTokenFallbackSnapshot(tokens, q);
        }
      }
      cacheSet(key, items, SEARCH_SNAPSHOT_TTL_MS);
      return items;
    })
    .catch((err) => {
      /* Never present an old empty snapshot as a real "no results" during an
         outage; only a snapshot with titles is better than degrading. */
      if (stale && stale.length) return stale;
      throw err;
    })
    .finally(() => {
      snapshotInFlight.delete(key);
    });
  snapshotInFlight.set(key, build);
  return build;
}

/* Test seam (same style as _setMailTransportForTests): age the cached search
   snapshots so the suite can exercise stale-while-error without waiting six
   hours. `beyondStale` also pushes them past the 24h grace window. */
export function _expireSearchSnapshotsForTests({ beyondStale = false } = {}) {
  const age = (beyondStale ? SEARCH_SNAPSHOT_STALE_TTL_MS : SEARCH_SNAPSHOT_TTL_MS) + 60_000;
  for (const [key, entry] of cache) {
    if (!key.startsWith("search-snapshot:")) continue;
    entry.at = Date.now() - age;
  }
}

/* The whole search result set for a query (stable, snapshot-backed). The
   caller slices it into pages.

   The PREFIX supplement is applied HERE, not inside the cached snapshot
   builder: a supplement that misses (pool still warming, budget momentarily
   empty) must never be baked into the six-hour snapshot cache — that is what
   made the first "nar" of a session return one title and every later "nar"
   inherit it. Filtering the already-cached pool is a few hundred string
   comparisons, so doing it per request is free. */
export async function searchAniList(q) {
  const items = await searchSnapshot(q);
  if (!Array.isArray(items) || items.length >= PREFIX_THIN_RESULTS) {
    return { items, total: items.length };
  }
  let extra = [];
  try {
    extra = await searchPrefixSupplement(q, { limit: SEARCH_SNAPSHOT_PER_PAGE });
  } catch {
    extra = [];
  }
  if (!extra.length) return { items, total: items.length };
  const seen = new Set(items.map(searchItemKey));
  const merged = items.concat(extra.filter((item) => {
    const key = searchItemKey(item);
    return key != null && !seen.has(key);
  }));
  const ranked = rankSearchItems(merged, q).slice(0, SEARCH_SNAPSHOT_PER_PAGE);
  return { items: ranked, total: ranked.length };
}

/* GET /api/az — A-Z list. AniList has NO prefix search, so a letter is served
   from a SNAPSHOT exactly like a search: one fixed candidate pool is fetched
   (10 AniList pages x 50, SEARCH_MATCH on the letter itself), then filtered
   server-side to titles whose romaji OR english title STARTS with the letter
   (0-9 = starts with a digit), de-duplicated by id and adult-screened. Every
   page of a letter is a slice of that one immutable set.

   EXCEPT a single-letter "A" search returns NOTHING on AniList's side, so for
   an empty A-Z letter snapshot the pool falls back to TITLE_ROMAJI paging
   (no search term) with an early stop past the letter.

   The pool is a best-effort candidate set, not the whole catalog: if the
   10-page fetch cap is reached the snapshot is partial, so the total is a
   FLOOR. `capped` is returned and the UI must label it with a "+" — a partial
   snapshot is never presented as a complete list. */
export const AZ_PAGE_SIZE = SEARCH_PAGE_SIZE;
const AZ_SNAPSHOT_PAGES = 10;
const AZ_SNAPSHOT_PER_PAGE = 50;
const AZ_SNAPSHOT_TTL_MS = 30 * 60 * 1000;

const azSnapshotInFlight = new Map();

/* True when the title's romaji OR english name starts with the letter. */
function azPrefixMatch(media, letter) {
  const title = (media && media.title) || {};
  const names = [title.romaji, title.english].filter(Boolean).map((s) => String(s).trim());
  if (letter === "0-9") return names.some((s) => /^[0-9]/.test(s));
  const ch = String(letter).toLowerCase();
  return names.some((s) => s.toLowerCase().startsWith(ch));
}

async function buildAzSnapshot(letter) {
  /* The letter itself is the only search term AniList can take — there is no
     prefix match. "0-9" searches "0" (digit-led titles are rare and the
     capped flag keeps the result honest either way). */
  const search = letter === "0-9" ? "0" : letter;
  const query = `query ($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { total lastPage }
      media(search: $search, type: ANIME, sort: SEARCH_MATCH, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} }
    }
  }`;
  /* Pages in parallel; a failing page contributes fewer candidates. Only an
     all-pages failure is "busy" (the route answers 502, nothing is cached). */
  const pages = await Promise.all(
    Array.from({ length: AZ_SNAPSHOT_PAGES }, (_, i) =>
      anilistQuery(query, { search, page: i + 1, perPage: AZ_SNAPSHOT_PER_PAGE })
        .then((data) => ({
          ok: true,
          media: data && data.Page && Array.isArray(data.Page.media) ? data.Page.media : [],
          lastPage: data && data.Page && data.Page.pageInfo ? Number(data.Page.pageInfo.lastPage) : null,
        }))
        .catch(() => ({ ok: false, media: [], lastPage: null }))
    )
  );
  if (pages.every((p) => !p.ok)) {
    throw new AniListBusyError("AniList A-Z search failed on every page");
  }

  const last = pages[pages.length - 1];
  const lastPageFull = !!(last && last.ok && last.media.length >= AZ_SNAPSHOT_PER_PAGE);
  const reportedMore = pages.some((p) => p.ok && Number.isFinite(p.lastPage) && p.lastPage > AZ_SNAPSHOT_PAGES);
  const capped = lastPageFull || reportedMore;

  const seen = new Set();
  const items = [];
  for (const media of pages.flatMap((p) => p.media)) {
    if (!media || media.id == null || seen.has(media.id)) continue;
    if (!azPrefixMatch(media, letter)) continue;
    if (isAdultMedia(media) || isMusicMedia(media)) continue;
    seen.add(media.id);
    items.push(mediaView(media));
  }

  /* FALLBACK — TITLE_ROMAJI paging, A-Z letters only. AniList returns NOTHING
     for a single-letter "A" search (every other letter works), so the search
     snapshot is empty and the most common starting letter of the whole catalog
     rendered an empty list. A-Z only: "0-9" is a search-only bucket (its
     search term is "0"), and a NON-EMPTY search snapshot never falls back
     (B/C/S/... keep the search path exactly as-is). */
  if (!items.length && isAzFallbackLetter(letter)) {
    const fallback = await buildAzTitleRomajiSnapshot(letter);
    if (fallback.items.length) return fallback;
    /* The fallback itself is a real, empty catalog slice for this letter —
       that honest empty set is cached like any other (same key, same TTL). */
    return { items: fallback.items, capped: fallback.capped };
  }

  return { items, capped };
}

/* Only the 26 single letters fall back; "0-9" and "all" never do. */
function isAzFallbackLetter(letter) {
  return /^[A-Z]$/.test(String(letter || ""));
}

/* The fallback pool: page the WHOLE catalog sorted by TITLE_ROMAJI (no search
   term), SEQUENTIALLY — the early stop needs the order, so the pages cannot be
   fetched in parallel. Collect titles whose romaji OR english name starts with
   the letter, and STOP at the first title whose ROMAJI name starts with a
   letter strictly after the target: TITLE_ROMAJI sorts by romaji, so every
   later page is past the letter too.

   The scan stops on PAST-THE-LETTER or the 10-page cap (same cap as the search
   path, capped=true then). A SHORT page is NOT a stop: the boundary page that
   carries the first past-letter title is itself short (it ends the letter's
   run), and stopping on shortness would never fetch it — which is exactly the
   page that proves the scan is done. */
async function buildAzTitleRomajiSnapshot(letter) {
  const query = `query ($page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      media(type: ANIME, sort: TITLE_ROMAJI, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} }
    }
  }`;
  const target = String(letter).toLowerCase();
  const seen = new Set();
  const items = [];
  let capped = false;

  for (let page = 1; page <= AZ_SNAPSHOT_PAGES; page++) {
    const data = await anilistQuery(query, { page, perPage: AZ_SNAPSHOT_PER_PAGE });
    const media = data && data.Page && Array.isArray(data.Page.media) ? data.Page.media : [];
    /* A title whose ROMAJI name starts with a LETTER strictly after the target
       ends the scan — TITLE_ROMAJI sorts by romaji, so every later page is past
       the letter too. A symbol/digit-led romaji (which sorts before "a") is NOT
       a stop: it has not reached the letter yet. */
    let stop = false;
    for (const m of media) {
      if (!m) continue;
      const romaji = String(((m.title || {}).romaji) || "").trim();
      const first = romaji.charAt(0).toLowerCase();
      if (/^[a-z]$/.test(first) && first > target) {
        stop = true;
        break;
      }
    }
    for (const m of media) {
      if (!m || m.id == null || seen.has(m.id)) continue;
      if (!azPrefixMatch(m, letter)) continue;
      if (isAdultMedia(m) || isMusicMedia(m)) continue;
      seen.add(m.id);
      items.push(mediaView(m));
    }
    if (stop) break;
    /* Filling the 10th page means the cap was reached -> the total is a floor.
       (A short page is not a stop: see the note above.) */
    if (page === AZ_SNAPSHOT_PAGES) capped = true;
  }

  return { items, capped };
}

async function azSnapshot(letter) {
  const key = `az-snapshot:${letter}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const running = azSnapshotInFlight.get(key);
  if (running) return running;

  const build = buildAzSnapshot(letter)
    .then((value) => {
      cacheSet(key, value, AZ_SNAPSHOT_TTL_MS);
      return value;
    })
    .finally(() => {
      azSnapshotInFlight.delete(key);
    });
  azSnapshotInFlight.set(key, build);
  return build;
}

/* One snapshot of a letter: the filtered, de-duplicated, adult-screened list
   plus the capped flag. Cached by letter so all pages share one result set. */
export async function azAniList(letter) {
  const snap = await azSnapshot(letter);
  return { items: snap.items, total: snap.items.length, capped: !!snap.capped };
}

/* Normalize an A-Z letter param: "all" | "0-9" | a single A-Z letter. */
export function normalizeAzLetter(value) {
  const raw = String(value || "all").trim().toLowerCase();
  if (raw === "all") return "all";
  if (raw === "0-9" || raw === "09" || raw === "digit" || raw === "digits") return "0-9";
  if (/^[a-z]$/.test(raw)) return raw.toUpperCase();
  return null;
}

/* AniList CAPS the `pageInfo.total` it reports for a multi-page query at
   5,000 and `lastPage` at 416 — for ANY filter, even a single year with ~40
   titles (live probes: year=1975 / 1998 / 2025 all reported total 5,000;
   only a genuinely single-page result set gets a real total). A year view
   therefore cannot show its exact total from pageInfo alone.

   Fix: count the year's titles ourselves. Page through AniList with the SAME
   filters (year + genre + format + status, isAdult: false, perPage 50, no
   sort — a count is sort-independent) until a page comes back short (<50) or
   empty, counting post-screen titles deduped by AniList id. The grid results
   are untouched; only pageInfo is replaced.

   This runs ONLY for year views (a year param present) and ONLY when AniList's
   reported total is capped (>= 5,000). Unfiltered Browse and genre/format/
   status-only views keep the current capped behavior. */
export const YEAR_COUNT_CAP_TOTAL = 5000;
const YEAR_COUNT_PAGE_SIZE = 50;
const YEAR_COUNT_MAX_PAGES = 40;
const YEAR_COUNT_PAST_TTL_MS = 24 * 60 * 60 * 1000;
const YEAR_COUNT_LIVE_TTL_MS = 60 * 60 * 1000;

/* Counts, keyed by the normalised filter set. Past years never change -> 24 h;
   the current year and next year keep gaining titles -> 1 h. */
const yearCountCache = new Map();

function yearCountGet(key) {
  const hit = yearCountCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > hit.ttl) {
    yearCountCache.delete(key);
    return null;
  }
  return hit.value;
}

function yearCountSet(key, value, ttl) {
  yearCountCache.set(key, { at: Date.now(), ttl, value });
}

/* In-flight counts, keyed like the cache. The browse page fires concurrent
   /api/browse calls; without dedup two cold-cache callers would each page
   through AniList for the same year. Callers arriving while a count runs
   await the SAME promise; the entry is removed when it settles. */
const yearCountInFlight = new Map();

/* Cache key for a filter set: year + genre + format + status + the Phase 2
   filters (tags / season / score / date range), canonicalised and
   order-insensitive so "action,comedy" and "comedy,action" share one count.
   The extra args keep the signature backwards compatible: the original four
   still work and still isolate a bare year from a year+genre view. */
export function yearCountKey(year, genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const norm = (list) => (Array.isArray(list) ? list.slice().sort().join(",") : "");
  return JSON.stringify([
    Number(year),
    norm(genres),
    norm(formats),
    norm(statuses),
    norm(tags),
    season || "",
    minScore == null ? "" : minScore,
    maxScore == null ? "" : maxScore,
    startAfter == null ? "" : startAfter,
    startBefore == null ? "" : startBefore,
  ]);
}

function yearCountTtl(year) {
  const nowYear = new Date().getFullYear();
  return (Number(year) >= nowYear ? YEAR_COUNT_LIVE_TTL_MS : YEAR_COUNT_PAST_TTL_MS);
}

async function buildYearCount(year, genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const args = ["type: ANIME", "isAdult: false", "format_not: MUSIC"];
  const vars = { page: 1, perPage: YEAR_COUNT_PAGE_SIZE };
  if (genres.length) { args.push("genre_in: $genre"); vars.genre = genres; }
  if (formats.length) { args.push("format_in: $format"); vars.format = formats; }
  if (statuses.length) { args.push("status_in: $status"); vars.status = statuses; }
  if (tags.length) { args.push("tag_in: $tag"); vars.tag = tags; }
  if (season) { args.push("season: $season"); vars.season = season; }
  if (year) { args.push("seasonYear: $year"); vars.year = year; }
  if (minScore != null) { args.push("averageScore_greater: $minScore"); vars.minScore = minScore; }
  if (maxScore != null) { args.push("averageScore_lesser: $maxScore"); vars.maxScore = maxScore; }
  if (startAfter != null) { args.push("startDate_greater: $startAfter"); vars.startAfter = startAfter; }
  if (startBefore != null) { args.push("startDate_lesser: $startBefore"); vars.startBefore = startBefore; }
  const varDecls = ["$page: Int", "$perPage: Int"];
  if (vars.genre) varDecls.push("$genre: [String]");
  if (vars.format) varDecls.push("$format: [MediaFormat]");
  if (vars.status) varDecls.push("$status: [MediaStatus]");
  if (vars.tag) varDecls.push("$tag: [String]");
  if (vars.season) varDecls.push("$season: MediaSeason");
  if (vars.year) varDecls.push("$year: Int");
  if (vars.minScore != null) varDecls.push("$minScore: Int");
  if (vars.maxScore != null) varDecls.push("$maxScore: Int");
  if (vars.startAfter != null) varDecls.push("$startAfter: FuzzyDateInt");
  if (vars.startBefore != null) varDecls.push("$startBefore: FuzzyDateInt");
  const query = `query (${varDecls.join(", ")}) {
    Page(page: $page, perPage: $perPage) {
      media(${args.join(", ")}) { ${MEDIA_FIELDS} }
    }
  }`;

  const seen = new Set();
  let pages = 0;
  for (;;) {
    if (pages >= YEAR_COUNT_MAX_PAGES) return null;
    const data = await anilistQuery(query, { ...vars, page: pages + 1 });
    const media = (data && data.Page && Array.isArray(data.Page.media)) ? data.Page.media : [];
    for (const item of media) {
      if (!item || item.id == null || seen.has(item.id)) continue;
      if (isAdultMedia(item) || isMusicMedia(item)) continue;
      seen.add(item.id);
    }
    pages++;
    if (media.length < YEAR_COUNT_PAGE_SIZE) break;
  }
  return seen.size;
}

/* The real count for a year view, or null when it could not be measured
   (paging cap hit, or an AniList failure mid-count). Never caches a failure
   or a capped/partial count. */
async function yearCount(year, genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const key = yearCountKey(year, genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  const hit = yearCountGet(key);
  if (hit != null) return hit;

  const running = yearCountInFlight.get(key);
  if (running) return running;

  const build = buildYearCount(year, genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore)
    .then((count) => {
      if (count != null) yearCountSet(key, count, yearCountTtl(year));
      return count;
    })
    .finally(() => {
      yearCountInFlight.delete(key);
    });
  yearCountInFlight.set(key, build);
  return build;
}

function filteredQueryParts(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore) {
  const args = ["type: ANIME", "isAdult: false", "format_not: MUSIC"];
  const vars = { page: 1, perPage: YEAR_COUNT_PAGE_SIZE };
  if (genres.length) { args.push("genre_in: $genre"); vars.genre = genres; }
  if (statuses.length) { args.push("status_in: $status"); vars.status = statuses; }
  if (tags.length) { args.push("tag_in: $tag"); vars.tag = tags; }
  if (season) { args.push("season: $season"); vars.season = season; }
  if (minScore != null) { args.push("averageScore_greater: $minScore"); vars.minScore = minScore; }
  if (maxScore != null) { args.push("averageScore_lesser: $maxScore"); vars.maxScore = maxScore; }
  if (startAfter != null) { args.push("startDate_greater: $startAfter"); vars.startAfter = startAfter; }
  if (startBefore != null) { args.push("startDate_lesser: $startBefore"); vars.startBefore = startBefore; }
  const varDecls = ["$page: Int", "$perPage: Int"];
  if (vars.genre) varDecls.push("$genre: [String]");
  if (vars.status) varDecls.push("$status: [MediaStatus]");
  if (vars.tag) varDecls.push("$tag: [String]");
  if (vars.season) varDecls.push("$season: MediaSeason");
  if (vars.minScore != null) varDecls.push("$minScore: Int");
  if (vars.maxScore != null) varDecls.push("$maxScore: Int");
  if (vars.startAfter != null) varDecls.push("$startAfter: FuzzyDateInt");
  if (vars.startBefore != null) varDecls.push("$startBefore: FuzzyDateInt");
  return { args, vars, varDecls };
}

/* Count a filtered browse by partitioning it into AniList's disjoint formats.
   A single Page query is capped at 5,000 entries / page 416 at perPage 50,
   so each format is binary-searched independently (page 100 is the per-query
   depth limit) and the totals are summed. Returns the partitions so the tail
   paginator can fetch only the entries past the 5,000-entry cap. */
const FORMAT_SEARCH_HIGH = {
  TV: 100,
  ONA: 50,
  MOVIE: 40,
  OVA: 35,
  SPECIAL: 25,
  TV_SHORT: 20,
};

async function buildFilteredPartitions(genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const { args, vars, varDecls } = filteredQueryParts(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  // AniList reports a placeholder total on pages before the final page.
  // Count a disjoint set of formats, locating each final page by its rows.
  const countFormats = formats.length ? [...new Set(formats)] :
    ["TV", "TV_SHORT", "MOVIE", "SPECIAL", "OVA", "ONA"];
  const partitions = countFormats.map((format) => ({
    format,
    low: 1,
    high: FORMAT_SEARCH_HIGH[format] || 100,
    maxHigh: FORMAT_SEARCH_HIGH[format] || 100,
    total: 0,
  }));
  while (partitions.some(({ low, high }) => low <= high)) {
    const pending = partitions.filter(({ low, high }) => low <= high);
    if (anilistRateRemaining < pending.length + 3) return null;
    const declarations = varDecls.filter((decl) => !decl.startsWith("$page:"));
    const parameters = { ...vars };
    delete parameters.page;
    const fields = pending.map((part, index) => {
      const page = Math.floor((part.low + part.high) / 2);
      declarations.push("$page" + index + ": Int", "$format" + index + ": MediaFormat");
      parameters["page" + index] = page;
      parameters["format" + index] = part.format;
      return "p" + index + ": Page(page: $page" + index + ", perPage: $perPage) {" +
        " pageInfo { hasNextPage } media(" + args.join(", ") + ", format: $format" + index + ") { id } }";
    });
    const query = "query (" + declarations.join(", ") + ") { " + fields.join(" ") + " }";
    const data = await anilistQuery(query, parameters, YEAR_COUNT_LIVE_TTL_MS, { timeoutMs: 8000, attempts: 1 });
    for (let index = 0; index < pending.length; index++) {
      const part = pending[index];
      const page = parameters["page" + index];
      const result = data?.["p" + index];
      if (!Array.isArray(result?.media)) return null;
      const size = result.media.length;
      if (size) {
        part.total = (page - 1) * YEAR_COUNT_PAGE_SIZE + size;
        if (result.pageInfo?.hasNextPage === false || size < YEAR_COUNT_PAGE_SIZE) {
          part.low = part.high + 1;
        } else if (page === 100) {
          return null;
        } else if (page === part.maxHigh && part.maxHigh < 100) {
          part.maxHigh = 100;
          part.high = 100;
          part.low = page + 1;
        } else {
          part.low = page + 1;
        }
      } else {
        part.high = page - 1;
      }
    }
  }
  return partitions;
}

const FILTERED_COUNT_TTL_MS = 6 * 60 * 60 * 1000;

async function buildFilteredCount(genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const { args, vars, varDecls } = filteredQueryParts(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  if (formats.length) {
    args.push("format_in: $format");
    vars.format = formats;
    varDecls.push("$format: [MediaFormat]");
  }
  const query = `query (${varDecls.join(", ")}) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage total }
      media(${args.join(", ")}, sort: ID) { id }
    }
  }`;
  let low = 1;
  let high = 100;
  let count = 0;
  while (low <= high) {
    if (anilistRateRemaining < 4) return null;
    const page = Math.floor((low + high) / 2);
    const data = await anilistQuery(query, { ...vars, page }, FILTERED_COUNT_TTL_MS, { timeoutMs: 1800, attempts: 1 });
    const size = data?.Page?.media?.length;
    if (size == null) return null;
    if (size === 0) {
      high = page - 1;
    } else {
      count = (page - 1) * YEAR_COUNT_PAGE_SIZE + size;
      if (size < YEAR_COUNT_PAGE_SIZE || data.Page.pageInfo?.hasNextPage === false) return count;
      low = page + 1;
    }
  }
  if (count < YEAR_COUNT_CAP_TOTAL) return count;
  const partitions = await buildFilteredPartitions(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  return partitions?.reduce((sum, part) => sum + part.total, 0) ?? null;
}

async function filteredCount(genres, formats, statuses, tags = [], season = null, minScore = null, maxScore = null, startAfter = null, startBefore = null) {
  const key = yearCountKey(0, genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  const hit = yearCountGet(key);
  if (hit != null && hit > 0) return hit;

  /* Counting all 6 formats takes multiple AniList queries; if the shared IP
     budget is nearly empty, skip the count and keep AniList's capped total
     so search, detail, and browse grids don't hit 429. */
  if (anilistBlockedUntil > Date.now() || anilistRateRemaining < 10) return null;

  const running = yearCountInFlight.get(key);
  if (running) return running;

  const build = buildFilteredCount(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore)
    .then((count) => {
      if (count != null && count > 0) yearCountSet(key, count, FILTERED_COUNT_TTL_MS);
      return count;
    })
    .finally(() => {
      yearCountInFlight.delete(key);
    });
  yearCountInFlight.set(key, build);
  return build;
}

/* Replace AniList's capped pageInfo with one built from the real filtered count.
   Returns the ORIGINAL pageInfo unchanged when there are no filters, the
   reported total is not capped, or the count could not be measured — so a
   failure degrades to the current behavior instead of failing the request. */
export async function withRealYearTotal(pageInfo, opts = {}) {
  const {
    year, genres, formats, statuses, tags, season,
    minScore, maxScore, startAfter, startBefore,
  } = normalizeBrowseArgs(opts);
  const hasFilter = Boolean(
    year || genres.length || formats.length || statuses.length || tags.length ||
    season || minScore != null || maxScore != null || startAfter != null || startBefore != null
  );
  if (!hasFilter) return pageInfo;
  const reportedTotal = Number(pageInfo && pageInfo.total);
  if (!(reportedTotal >= YEAR_COUNT_CAP_TOTAL)) return pageInfo;

  /* A failure while counting must never fail the browse request: the grid is
     already in hand, so degrade to AniList's own (capped) pageInfo. */
  let count;
  try {
    count = year
      ? await yearCount(year, genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore)
      : await filteredCount(genres, formats, statuses, tags, season, minScore, maxScore, startAfter, startBefore);
  } catch {
    return pageInfo;
  }
  if (count == null || count <= 0) return pageInfo;

  const { perPage } = normalizeBrowseArgs(opts);
  const lastPage = Math.max(1, Math.ceil(count / perPage));
  const currentPage = Number.isFinite(Number(pageInfo && pageInfo.currentPage))
    ? Math.floor(Number(pageInfo.currentPage))
    : 1;
  return {
    total: count,
    exact: true,
    currentPage,
    lastPage,
    ...(count > YEAR_COUNT_CAP_TOTAL ? { accessibleLastPage: Math.floor(YEAR_COUNT_CAP_TOTAL / perPage) } : {}),
    hasNextPage: currentPage < Math.min(lastPage, Math.floor(YEAR_COUNT_CAP_TOTAL / perPage)),
  };
}

/* GET /api/browse — one flexible list endpoint. Sort/filter mapping is
   server-side; isAdult: false and format_not: MUSIC always. */
export const BROWSE_SORTS = {
  trending: "TRENDING_DESC",
  popular: "POPULARITY_DESC",
  top: "SCORE_DESC",
  newest: "START_DATE_DESC",
  /* Phase 2: full-filter browse sorts. */
  az: "TITLE_ROMAJI",
  name: "TITLE_ROMAJI",
  episodes: "EPISODES_DESC",
  updated: "UPDATED_ON_DESC",
  favourites: "FAVOURITES_DESC",
  completed: "END_DATE_DESC",
};

/* AniList genre names are case-sensitive (genre_in: ["Action"]). The site
   sends lowercased / human labels — normalise them to AniList's spelling. */
const GENRE_CANONICAL = {
  action: "Action",
  adventure: "Adventure",
  comedy: "Comedy",
  drama: "Drama",
  ecchi: "Ecchi",
  fantasy: "Fantasy",
  horror: "Horror",
  "mahou shoujo": "Mahou Shoujo",
  mecha: "Mecha",
  music: "Music",
  mystery: "Mystery",
  romance: "Romance",
  "sci-fi": "Sci-Fi",
  "science fiction": "Sci-Fi",
  "slice of life": "Slice of Life",
  "slice-of-life": "Slice of Life",
  /* The local catalog calls it "life" — AniList calls it "Slice of Life". */
  life: "Slice of Life",
  sports: "Sports",
  supernatural: "Supernatural",
  thriller: "Thriller",
};

export function canonicalGenre(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const hit = GENRE_CANONICAL[lower];
  if (hit) return hit;
  /* Known AniList tags (such as "isekai") are NOT genres — return null so
     canonicalGenre callers don't send them to genre_in. */
  if (TAG_CANONICAL[lower]) return null;
  /* Unknown genre: pass it through title-cased so a valid AniList genre the
     map does not know still works. */
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/* ---- The FULL AniList genre list (GenreCollection) ----
   The browse filters used to hardcode 17 genres. AniList's own list is the
   real one, so it is fetched once and cached for 24 h (genre taxonomy barely
   moves, and the endpoint is one cheap query). A failure degrades to the
   known 17 — the filters keep working, never a 500 and never an invented
   genre. */
const GENRE_QUERY = `query { GenreCollection }`;
const GENRE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/* Adult genres must never surface as a browse shelf, exactly like adult
   titles never do. */
const ADULT_GENRES = new Set(["Hentai"]);
const FALLBACK_GENRES = [...new Set(Object.values(GENRE_CANONICAL))];
let genreCache = null;

export async function getAniListGenres() {
  if (genreCache) return genreCache;
  try {
    const data = await anilistQuery(GENRE_QUERY, {}, GENRE_CACHE_TTL_MS);
    const raw = data && Array.isArray(data.GenreCollection) ? data.GenreCollection : [];
    const list = raw
      .filter((g) => typeof g === "string" && g.trim())
      .map((g) => g.trim())
      .filter((g) => !ADULT_GENRES.has(g));
    if (list.length) {
      genreCache = list;
      return list;
    }
  } catch {
    /* AniList down / rate-limited: fall through to the known list. */
  }
  return FALLBACK_GENRES;
}

/* Browse VIEW presets that are really FORMAT filters. `subbed` (every title)
   and `dubbed` (catalog titles with a verified dub) are handled by the route,
   not here. */
const VIEW_FORMATS = {
  movie: "MOVIE",
  ona: "ONA",
  special: "SPECIAL",
  tv: "TV",
};

export function browseViewFormat(view) {
  return VIEW_FORMATS[String(view || "").toLowerCase()] || null;
}

/* AniList TAGS are case-sensitive too (tag_in: ["Isekai"]). The browse filter
   panel sends the site's curated tag list; this map canonicalises the popular
   ones so a lowercased "isekai" still matches. Unknown tags pass through
   trimmed — the panel only offers known AniList tags, so this is a safety
   net, not a guess. */
const TAG_CANONICAL = {
  isekai: "Isekai",
  cgdct: "CGDCT",
  "mahou shoujo": "Mahou Shoujo",
  military: "Military",
  school: "School",
  "time travel": "Time Travel",
  "super power": "Super Power",
  "strategy game": "Strategy Game",
  "team sports": "Team Sports",
  travel: "Travel",
  "urban fantasy": "Urban Fantasy",
  workplace: "Workplace",
  villainess: "Villainess",
  magic: "Magic",
  "martial arts": "Martial Arts",
  demons: "Demons",
  dragon: "Dragon",
  cyberpunk: "Cyberpunk",
  "post-apocalyptic": "Post-Apocalyptic",
  detective: "Detective",
};

export function canonicalTag(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  return TAG_CANONICAL[raw.toLowerCase()] || raw;
}

/* YYYY / YYYY-MM / YYYY-MM-DD -> AniList FuzzyDateInt (YYYYMMDD). Returns null
   for anything unparseable, so a bad date filter is ignored rather than sent
   to AniList as 0. */
export function fuzzyDateInt(value) {
  const raw = String(value || "").trim();
  const full = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const month = raw.match(/^(\d{4})-(\d{2})$/);
  const year = raw.match(/^(\d{4})$/);
  if (full) {
    const [, y, m, d] = full;
    if (+m < 1 || +m > 12 || +d < 1 || +d > 31) return null;
    return Number(`${y}${m}${d}`);
  }
  if (month) {
    const [, y, m] = month;
    if (+m < 1 || +m > 12) return null;
    return Number(`${y}${m}01`);
  }
  if (year) {
    const y = Number(year[1]);
    if (y < 1900 || y > 2200) return null;
    return Number(`${year[1]}0101`);
  }
  return null;
}

const FORMAT_CANONICAL = {
  tv: "TV",
  movie: "MOVIE",
  film: "MOVIE",
  ova: "OVA",
  ona: "ONA",
  special: "SPECIAL",
};

export function canonicalFormat(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  /* MUSIC is excluded site-wide (see isMusicMedia): a format=MUSIC request
     must never be able to ask AniList for Music titles, so it canonicalises
     to null and the format filter is simply dropped. */
  if (raw.toLowerCase() === "music") return null;
  return FORMAT_CANONICAL[raw.toLowerCase()] || raw.toUpperCase();
}

const STATUS_CANONICAL = {
  airing: "RELEASING",
  releasing: "RELEASING",
  finished: "FINISHED",
  completed: "FINISHED",
  upcoming: "NOT_YET_RELEASED",
  "not yet released": "NOT_YET_RELEASED",
  hiatus: "HIATUS",
  cancelled: "CANCELLED",
};

export function canonicalStatus(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  return STATUS_CANONICAL[raw.toLowerCase()] || raw.toUpperCase();
}

/* Normalise the browse query string into AniList arguments. */
export function normalizeBrowseArgs(query = {}) {
  const sortKey = String(query.sort || "trending").toLowerCase();
  const sort = BROWSE_SORTS[sortKey] || BROWSE_SORTS.trending;

  const asList = (value) => {
    if (value == null) return [];
    const raw = Array.isArray(value) ? value : [value];
    return raw
      .flatMap((v) => String(v).split(","))
      .map((v) => v.trim())
      .filter(Boolean);
  };

  const genres = [];
  const tags = asList(query.tags).map(canonicalTag).filter(Boolean);
  for (const rawGenre of asList(query.genre)) {
    const lower = rawGenre.toLowerCase();
    if (GENRE_CANONICAL[lower]) {
      genres.push(GENRE_CANONICAL[lower]);
    } else if (TAG_CANONICAL[lower]) {
      const mappedTag = TAG_CANONICAL[lower];
      if (!tags.includes(mappedTag)) tags.push(mappedTag);
    } else {
      const g = canonicalGenre(rawGenre);
      if (g) genres.push(g);
    }
  }
  const formats = asList(query.format).map(canonicalFormat).filter(Boolean);
  const statuses = asList(query.status).map(canonicalStatus).filter(Boolean);

  const seasonRaw = String(query.season || "").trim().toUpperCase();
  const season = ["WINTER", "SPRING", "SUMMER", "FALL"].includes(seasonRaw) ? seasonRaw : null;

  const yearRaw = Number(query.year);
  const year = Number.isFinite(yearRaw) && yearRaw > 1800 && yearRaw < 2200 ? Math.floor(yearRaw) : null;

  /* Score is AniList's 0-100 averageScore. A range is only sent when it is
     real and ordered; an inverted range is swapped rather than silently
     dropped, so ?minScore=90&maxScore=70 still means "70 to 90". */
  const score = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(100, Math.max(0, Math.floor(n)));
  };
  let minScore = score(query.minScore);
  let maxScore = score(query.maxScore);
  if (minScore != null && maxScore != null && minScore > maxScore) {
    [minScore, maxScore] = [maxScore, minScore];
  }
  /* 0 is "no floor" and 100 is "no ceiling" — sending them is harmless but
     noise; drop the ones that cannot constrain anything. */
  if (minScore === 0) minScore = null;
  if (maxScore === 100) maxScore = null;

  const startAfter = fuzzyDateInt(query.startAfter);
  const startBefore = fuzzyDateInt(query.startBefore);

  const pageRaw = Number(query.page);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;

  /* Page size. Browse grids are 12; the Home "Top 10" rail asks for exactly
     10. Capped at 50 (AniList's own perPage ceiling). */
  const perPageRaw = Number(query.perPage);
  const perPage = Number.isFinite(perPageRaw) && perPageRaw > 0
    ? Math.max(1, Math.min(50, Math.floor(perPageRaw)))
    : 12;

  return {
    sort, genres, formats, statuses, tags, season, year,
    minScore, maxScore, startAfter, startBefore, page, perPage,
  };
}

async function buildBrowseQuery(browseArgs) {
  const {
    sort, genres, formats, statuses, tags, season, year,
    minScore, maxScore, startAfter, startBefore, page, perPage,
  } = browseArgs;
  const args = ["type: ANIME", "sort: " + sort, "isAdult: false", "format_not: MUSIC"];
  const vars = { page, perPage };
  if (genres.length) { args.push("genre_in: $genre"); vars.genre = genres; }
  if (formats.length) { args.push("format_in: $format"); vars.format = formats; }
  if (statuses.length) { args.push("status_in: $status"); vars.status = statuses; }
  if (tags.length) { args.push("tag_in: $tag"); vars.tag = tags; }
  if (season) { args.push("season: $season"); vars.season = season; }
  if (year) { args.push("seasonYear: $year"); vars.year = year; }
  if (minScore != null) { args.push("averageScore_greater: $minScore"); vars.minScore = minScore; }
  if (maxScore != null) { args.push("averageScore_lesser: $maxScore"); vars.maxScore = maxScore; }
  if (startAfter != null) { args.push("startDate_greater: $startAfter"); vars.startAfter = startAfter; }
  if (startBefore != null) { args.push("startDate_lesser: $startBefore"); vars.startBefore = startBefore; }
  const varDecls = ["$page: Int", "$perPage: Int"];
  if (vars.genre) varDecls.push("$genre: [String]");
  if (vars.format) varDecls.push("$format: [MediaFormat]");
  if (vars.status) varDecls.push("$status: [MediaStatus]");
  if (vars.tag) varDecls.push("$tag: [String]");
  if (vars.season) varDecls.push("$season: MediaSeason");
  if (vars.year) varDecls.push("$year: Int");
  if (vars.minScore != null) varDecls.push("$minScore: Int");
  if (vars.maxScore != null) varDecls.push("$maxScore: Int");
  if (vars.startAfter != null) varDecls.push("$startAfter: FuzzyDateInt");
  if (vars.startBefore != null) varDecls.push("$startBefore: FuzzyDateInt");
  const query = `query (${varDecls.join(", ")}) {
    Page(page: $page, perPage: $perPage) {
      ${PAGE_INFO_FIELDS}
      media(${args.join(", ")}) { ${MEDIA_FIELDS} }
    }
  }`;
  const data = await anilistQuery(query, vars, BROWSE_TTL_MS);
  return pageResult(data && data.Page);
}

export async function browseAniList(opts = {}) {
  return buildBrowseQuery(normalizeBrowseArgs(opts));
}

// Counted from AniList on Dec 16 UTC (Dec 17 IST), using the same
// non-adult anime filters. Sets over 5,000 were counted by disjoint format.
const POPULAR_FILTER_COUNT_DATE = "2026-12-16";
const POPULAR_FILTER_COUNTS = {
  Action: 5474,
  Comedy: 7128,
  Romance: 2594,
  "Romance:MOVIE": 317,
};

function referenceBrowseCount(args) {
  const { genres, formats, statuses, tags, season, year, minScore, maxScore, startAfter, startBefore } = args;
  if (genres.length !== 1 || formats.length > 1 || statuses.length || tags.length ||
      season || year || minScore != null || maxScore != null || startAfter != null || startBefore != null) return null;
  return POPULAR_FILTER_COUNTS[[...genres, ...formats].join(":")] ?? null;
}

/* Only advertise offsets that AniList can serve directly. Its placeholder
   total is not a lower bound on the number of matches. */
export async function browseAniListSmart(opts = {}) {
  const args = normalizeBrowseArgs(opts);
  const accessibleLastPage = Math.floor(YEAR_COUNT_CAP_TOTAL / args.perPage);
  if (args.page > accessibleLastPage) return { limited: true, pageInfo: { accessibleLastPage } };

  const live = await buildBrowseQuery(args);
  const reference = referenceBrowseCount(args);
  const referenceFresh = Date.now() - Date.parse(POPULAR_FILTER_COUNT_DATE) < 36 * 60 * 60_000;
  const shouldCount = args.genres.length || args.formats.length || args.year;
  const counted = shouldCount && !(reference != null && referenceFresh)
    ? await withRealYearTotal(live.pageInfo, args) : live.pageInfo;
  const sourceTotal = counted.total;
  const measured = counted.exact || (sourceTotal < YEAR_COUNT_CAP_TOTAL && (live.results.length || args.page === 1))
    ? sourceTotal : null;
  const total = measured ?? reference;
  const exactLast = total == null ? null : Math.max(1, Math.ceil(total / args.perPage));
  return {
    results: live.results,
    pageInfo: {
      total,
      exact: total != null,
      ...(measured == null && reference != null ? { countedAt: POPULAR_FILTER_COUNT_DATE } : {}),
      currentPage: args.page,
      lastPage: exactLast != null && exactLast <= accessibleLastPage ? exactLast : null,
      ...(exactLast == null || exactLast > accessibleLastPage ? { accessibleLastPage } : {}),
      hasNextPage: args.page < accessibleLastPage && (exactLast != null
        ? args.page < exactLast
        : live.pageInfo.hasNextPage && live.results.length > 0),
    },
  };
}

export async function getAniListTitlesByIds(ids) {
  const query = `query ($ids: [Int]) {
    Page(page: 1, perPage: 50) {
      media(id_in: $ids, type: ANIME, isAdult: false, format_not: MUSIC) { ${MEDIA_FIELDS} season tags { name isMediaSpoiler } }
    }
  }`;
  const requests = [];
  for (let start = 0; start < ids.length; start += 50) {
    requests.push(anilistQuery(query, { ids: ids.slice(start, start + 50) }, HINDI_METADATA_TTL_MS));
  }
  const pages = await Promise.all(requests);
  return pages.flatMap((data) => (data?.Page?.media || [])
    .filter((media) => media && !isAdultMedia(media) && !isMusicMedia(media))
    .map((media) => ({
      ...mediaView(media),
      season: media.season,
      tags: (media.tags || []).filter((tag) => !tag.isMediaSpoiler).map((tag) => tag.name),
    })));
}

/* Live title alias mappings (e.g. user-facing alternate IDs) */
const LIVE_ID_ALIASES = {
  167728: 159042, // Reincarnated as a Sword S2 anime ID
};

/* GET /api/live/:anilistId — one title, 1-hour cache. The isAdult: false and
   format_not: MUSIC filters mean an adult or MUSIC title resolves to null ->
   the route answers 404 {error:"not_available"}, so excluded titles cannot be
   opened by direct link. */
export async function getLiveTitle(anilistId) {
  let id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return null;
  id = LIVE_ID_ALIASES[id] || id;
  /* ONE request carries both the shared fields and the detail-only fields
     (studios / characters / relations / tags / banner). List endpoints never
     request these. */
  const query = `query ($id: Int) {
    Media(id: $id, type: ANIME, isAdult: false, format_not: MUSIC) { ${LIVE_DETAIL_FIELDS} }
  }`;
  let data;
  try {
    data = await anilistQuery(query, { id: Math.trunc(id) }, LIVE_TITLE_TTL_MS);
  } catch (err) {
    /* An adult (or unknown) title is simply not available — not an error. */
    if (err instanceof AniListNotFoundError) return null;
    throw err;
  }
  const media = data && data.Media;
  /* Not an anime (a manga id, for example) -> not available. */
  if (!media || (media.type && media.type !== "ANIME") || isAdultMedia(media) || isMusicMedia(media)) return null;
  return liveDetailView(media);
}

/* Fetch just the validated trailer for a curated/catalog AniList ID, cached 1h. */
export async function getLiveTrailer(anilistId) {
  let id = Number(anilistId);
  if (!Number.isFinite(id) || id <= 0) return null;
  id = LIVE_ID_ALIASES[id] || id;
  if (TRAILER_OVERRIDES.has(id)) return normalizeTrailer(null, id);
  const fullQuery = `query ($id: Int) {
    Media(id: $id, type: ANIME, isAdult: false, format_not: MUSIC) { ${LIVE_DETAIL_FIELDS} }
  }`;
  const fullHit = cacheGet(JSON.stringify({ query: fullQuery, variables: { id: Math.trunc(id) } }));
  if (fullHit && fullHit.Media) {
    return normalizeTrailer(fullHit.Media.trailer, id);
  }
  const query = `query ($id: Int) {
    Media(id: $id, type: ANIME, isAdult: false, format_not: MUSIC) { id trailer { id site thumbnail } }
  }`;
  try {
    const data = await anilistQuery(query, { id: Math.trunc(id) }, LIVE_TITLE_TTL_MS, { timeoutMs: 2000, attempts: 1 });
    return normalizeTrailer(data?.Media?.trailer, id);
  } catch {
    return normalizeTrailer(null, id);
  }
}

/* GET /api/airing — episodes airing today and over the next 7 days in
   chronological order. 50 per page, 10-minute cache. Adult and MUSIC media
   are skipped server-side, and each row's media.episodes reflects the listed
   episode so SUB counts match the scheduled episode. */
export async function getAiringSchedule(page = 1, nowSec = Math.floor(Date.now() / 1000), recent = false) {
  const pageNum = Number(page);
  const safePage = Number.isFinite(pageNum) && pageNum > 0 ? Math.floor(pageNum) : 1;
  const startOfTodaySec = Math.floor(nowSec / 86400) * 86400;
  const query = `query ($page: Int, $perPage: Int, $airingAt_greater: Int, $airingAt_lesser: Int) {
    Page(page: $page, perPage: $perPage) {
      ${PAGE_INFO_FIELDS}
      airingSchedules(airingAt_greater: $airingAt_greater, airingAt_lesser: $airingAt_lesser, sort: ${recent ? "TIME_DESC" : "TIME"}) {
        airingAt episode
        media { ${MEDIA_FIELDS} }
      }
    }
  }`;
  const vars = {
    page: safePage,
    perPage: 50,
    airingAt_greater: recent ? startOfTodaySec - 7 * 86400 : startOfTodaySec,
    airingAt_lesser: recent ? Math.floor(nowSec / 300) * 300 + 1 : startOfTodaySec + 7 * 86400,
  };
  const data = await anilistQuery(query, vars, recent ? 300_000 : DEFAULT_TTL_MS);
  const pageData = data && data.Page;
  const rows = (pageData && Array.isArray(pageData.airingSchedules)) ? pageData.airingSchedules : [];
  return {
    results: rows
      .filter((r) => r && r.media && (!recent || (r.airingAt <= nowSec && r.media.status !== "NOT_YET_RELEASED" && r.media.status !== "CANCELLED")) && (!r.media.type || r.media.type === "ANIME") && !isAdultMedia(r.media) && !isMusicMedia(r.media))
      .map((r) => {
        const view = mediaView(r.media);
        const epNum = r.episode != null ? Number(r.episode) : null;
        if (view && Number.isFinite(epNum) && epNum > 0) {
          view.episodes = epNum;
          view.subEpisodes = epNum;
        }
        return { airingAt: r.airingAt, episode: r.episode, media: view };
      }),
    pageInfo: (pageData && pageData.pageInfo) || { total: 0, currentPage: 1, lastPage: 1, hasNextPage: false },
  };
}

/* Background cache warmer for high-traffic landing/browse/schedule endpoints
   so cold visits respond in <1s. Runs safely with Promise.allSettled. */
export async function warmAniListCaches() {
  const tasks = [
    () => browseAniList({ sort: "trending", page: 1 }),
    () => browseAniList({ sort: "popular", page: 1 }),
    () => browseAniList({ sort: "top", page: 1 }),
    () => getAiringSchedule(1),
    () => getAniListGenres(),
  ];
  for (const run of tasks) {
    if (anilistBlockedUntil > Date.now()) break;
    await run().catch(() => {});
  }
}
