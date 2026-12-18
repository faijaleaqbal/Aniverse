import fs from "node:fs";
import path from "node:path";
import { SITE_ROOT } from "./config.js";
import { cleanText, escapeHtml } from "./utils.js";

export const CANONICAL_ORIGIN = (
  process.env.CANONICAL_ORIGIN || "https://aniflick.duckdns.org"
).replace(/\/+$/, "");

export function stripHtml(value) {
  return cleanText(String(value || "").replace(/<[^>]*>/g, " "));
}

export function truncateDescription(text, max = 155) {
  const clean = stripHtml(text);
  if (!clean) return "";
  if (clean.length <= max) return clean;
  const sliced = clean.slice(0, max - 3);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace > Math.floor((max - 3) * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[.,;:!?\s-]+$/, "")}...`;
}

function formatGenres(title) {
  const raw = Array.isArray(title.anilistGenres) && title.anilistGenres.length
    ? title.anilistGenres
    : (Array.isArray(title.genres) ? title.genres : []);
  return raw
    .map((g) => cleanText(g))
    .filter(Boolean)
    .map((g) => g.replace(/\b\w/g, (c) => c.toUpperCase()));
}

export function buildDetailSeo(title, { canonicalOrigin = CANONICAL_ORIGIN } = {}) {
  const origin = String(canonicalOrigin || CANONICAL_ORIGIN).replace(/\/+$/, "");
  const displayName = cleanText(title.name) || "Anime";
  const pageTitle = `${displayName} | AniFlick`;
  const rawDesc = stripHtml(title.synopsis || title.tagline || "");
  const description = truncateDescription(
    rawDesc || `Explore ${displayName} and its episode information on AniFlick.`,
    155
  );
  const canonicalUrl = `${origin}/anime/${encodeURIComponent(title.slug)}`;

  const isFilm =
    String(title.kind || "").toLowerCase() === "film" ||
    String(title.format || "").toUpperCase() === "MOVIE";
  const schemaType = isFilm ? "Movie" : "TVSeries";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": schemaType,
    name: displayName,
    url: canonicalUrl,
    description,
  };

  const genre = formatGenres(title);
  if (genre.length) {
    jsonLd.genre = genre;
  }

  const epCount = Number(title.episodes);
  if (schemaType === "TVSeries" && Number.isFinite(epCount) && epCount > 0) {
    jsonLd.numberOfEpisodes = epCount;
  }

  if (title.cover) {
    const coverStr = String(title.cover);
    jsonLd.image = /^https?:\/\//i.test(coverStr)
      ? coverStr
      : `${origin}/${coverStr.replace(/^\/+/, "")}`;
  }

  return { pageTitle, description, canonicalUrl, jsonLd };
}

export function renderDetailHtml(title, opts = {}) {
  let html = pageTemplate("detail");
  const seo = buildDetailSeo(title, opts);
  const jsonLdText = JSON.stringify(seo.jsonLd).replace(/</g, "\\u003c");

  html = html.replace(
    /<title>[\s\S]*?<\/title>/i,
    () => `<title>${escapeHtml(seo.pageTitle)}</title>`
  );
  html = html.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta name="description" content="${escapeHtml(seo.description)}">`
  );
  html = html.replace(
    /<\/head>/i,
    () => `  <link rel="canonical" href="${escapeHtml(seo.canonicalUrl)}">\n  <script type="application/ld+json">${jsonLdText}</script>\n</head>`
  );

  const watch = opts.liveId ? `live=${opts.liveId}` : `slug=${encodeURIComponent(title.slug)}`;
  const rawCover = title.cover || `img/covers/${encodeURIComponent(title.slug)}.jpg`;
  const coverSrc = /^https?:\/\//i.test(rawCover) ? rawCover : `/${rawCover.replace(/^\/+/, "")}`;
  const upcoming = title.status === "NOT_YET_RELEASED" || title.status === "CANCELLED";
  const epCount = upcoming ? 0 : Number(title.episodes) || 0;
  const dubCount = Number(title.dubCount) || 0;
  const scoreStr = title.score != null ? (Number(title.score) / 10).toFixed(1) : null;
  const badgesHtml = [
    epCount > 0 ? `<span class="badge badge-sub">SUB ${epCount}</span>` : "",
    !upcoming && dubCount > 0 ? `<span class="badge badge-dub">DUB ${dubCount}</span>` : "",
    !upcoming && title.hindiAvailable ? `<span class="badge badge-multi-audio">${hindiBadgeLabel(title)}</span>` : "",
    `<span class="badge badge-type">${escapeHtml(title.kind || "Series")}</span>`,
    `<span class="badge badge-hd">HD</span>`,
    scoreStr ? `<span class="badge badge-score">★ ${escapeHtml(scoreStr)}</span>` : "",
  ].filter(Boolean).join("");
  const statusMap = { FINISHED: "Finished", RELEASING: "Airing", NOT_YET_RELEASED: "Upcoming", CANCELLED: "Cancelled", HIATUS: "Hiatus" };
  const statusStr = statusMap[title.status] || title.status || "Unknown";
  const studiosStr = title.studios || title.studio || "—";
  const metaHtml = [
    title.nativeTitle ? `<span><strong>Japanese:</strong> ${escapeHtml(title.nativeTitle)}</span>` : "",
    `<span><strong>Year:</strong> ${escapeHtml(String(title.year || (title.status === "NOT_YET_RELEASED" ? "TBA" : "—")))}</span>`,
    `<span><strong>Status:</strong> ${escapeHtml(statusStr)}</span>`,
    `<span><strong>Episodes:</strong> ${escapeHtml(String(epCount || "—"))}</span>`,
    `<span><strong>Studios:</strong> ${escapeHtml(studiosStr)}</span>`,
    `<span><strong>Duration:</strong> ${title.runtimeMin ? `${escapeHtml(String(title.runtimeMin))}m` : "—"}</span>`,
  ].filter(Boolean).join("");
  const genresHtml = (Array.isArray(title.genres) ? title.genres : [])
    .filter(Boolean)
    .map((g) => `<a class="genre-chip-zoro" href="browse?genre=${encodeURIComponent(g)}">${escapeHtml(String(g).replace(/\b\w/g, (c) => c.toUpperCase()))}</a>`)
    .join("");

  return html
    .replace('id="detail-loading"', 'id="detail-loading" hidden')
    .replace('id="detail-content" hidden', 'id="detail-content"')
    .replace('id="detail-cover" alt=""', () => `id="detail-cover" src="${escapeHtml(coverSrc)}" alt="${escapeHtml(title.name)}"`)
    .replace('id="detail-badges"></div>', () => `id="detail-badges">${badgesHtml}</div>`)
    .replace('id="detail-title">', () => `id="detail-title">${escapeHtml(title.name)}`)
    .replace('id="detail-meta"></div>', () => `id="detail-meta">${metaHtml}</div>`)
    .replace('id="detail-genres"></div>', () => `id="detail-genres">${genresHtml}</div>`)
    .replace('id="detail-synopsis">', () => `id="detail-synopsis">${escapeHtml(stripHtml(title.synopsis))}`)
    .replace('id="detail-watch-now" href="watch"', () => upcoming ? 'id="detail-watch-now" hidden' : `id="detail-watch-now" href="/watch?${watch}&amp;ep=1"`);
}

export function pageTemplate(name) {
  return fs.readFileSync(path.join(SITE_ROOT, name + ".html"), "utf8");
}

function hindiBadgeLabel(title) {
  return Number(title.hindiVerifiedEpisode) > 1 ? `Hindi · Ep ${Number(title.hindiVerifiedEpisode)}` : "Hindi";
}

export function catalogueCards(titles) {
  return titles.map((title, index) => {
    const poster = title.cover || `/img/covers/${encodeURIComponent(title.slug)}.jpg`;
    const slug = title.catalogSlug || title.slug;
    const href = slug ? "/anime/" + encodeURIComponent(slug) : "/detail?live=" + encodeURIComponent(title.anilistId);
    const source = title.hindiVerifiedSource || {
      tmdbId: title.tmdbId, season: title.tmdbSeason ?? 1,
      episode: 1 + (title.tmdbEpisodeOffset || 0), movie: title.tmdbMovie,
    };
    const hindi = title.hindiAvailable
      ? ` data-hindi-opening="${Number(source.tmdbId)}" data-hindi-season="${Number(source.season)}" data-hindi-offset="${Number(source.episode) - 1}" data-hindi-movie="${Boolean(source.movie)}"`
      : "";
    /* Same metadata line the client cards render: format / year / score, so a
       server-rendered shelf (the Hindi page, the SSR browse) is not a bare
       poster + name while the hydrated grid shows years and ratings. */
    const format = String(title.format || (String(title.kind || "").toLowerCase() === "film" ? "MOVIE" : "TV")).toUpperCase();
    const formatLabel = { TV: "TV", TV_SHORT: "TV Short", MOVIE: "Movie", OVA: "OVA", ONA: "ONA", SPECIAL: "Special" }[format] || format;
    const year = Number(title.seasonYear ?? title.year);
    const score = title.score != null ? (Number(title.score) / 10).toFixed(1) : null;
    const meta = [
      `<span>${escapeHtml(formatLabel)}</span>`,
      Number.isFinite(year) && year > 1800 ? `<span>${year}</span>` : "",
      score ? `<span class="text-zoro-lime">★ ${score}</span>` : "",
    ].filter(Boolean).join(" • ");
    const episodes = Number(title.episodes);
    const subBadge = Number.isFinite(episodes) && episodes > 0 && title.status !== "NOT_YET_RELEASED"
      ? `<span class="badge-mini-sub">SUB ${episodes}</span>`
      : "";
    return `<article class="zoro-card"${hindi}><a href="${escapeHtml(href)}">
      <span class="zoro-card-poster"><img src="${escapeHtml(poster)}" width="180" height="270" alt="" loading="${index < 6 ? "eager" : "lazy"}" decoding="async"></span>
      <span class="zoro-card-title">${escapeHtml(title.name)}</span>
      <span class="zoro-card-submeta">${meta}</span></a>
      ${subBadge}
      ${hindi ? `<span class="badge-mini-multi-audio">${hindiBadgeLabel(title)}</span>` : ""}</article>`;
  }).join("\n");
}

export function renderSitemap(titles, pages) {
  const paths = [...pages, ...titles.map(t => "/anime/" + encodeURIComponent(t.slug))];
  const entries = paths.map(p => `  <url><loc>${escapeHtml(CANONICAL_ORIGIN + p)}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...entries, '</urlset>'].join("\n");
}
