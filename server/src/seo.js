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
  return html
    .replace('id="detail-loading"', 'id="detail-loading" hidden')
    .replace('id="detail-content" hidden', 'id="detail-content"')
    .replace('id="detail-title">', () => `id="detail-title">${escapeHtml(title.name)}`)
    .replace('id="detail-synopsis">', () => `id="detail-synopsis">${escapeHtml(stripHtml(title.synopsis))}`)
    .replace('id="detail-watch-now" href="watch"', () => `id="detail-watch-now" href="/watch?${watch}&amp;ep=1"`);
}

export function pageTemplate(name) {
  return fs.readFileSync(path.join(SITE_ROOT, name + ".html"), "utf8");
}

export function catalogueCards(titles) {
  return titles.map(title => {
    const poster = title.cover || `/img/covers/${encodeURIComponent(title.slug)}.jpg`;
    return `<article class="zoro-card"><a href="/anime/${encodeURIComponent(title.slug)}">
      <span class="zoro-card-poster"><img src="${escapeHtml(poster)}" width="180" height="270" alt="" loading="lazy" decoding="async"></span>
      <span class="zoro-card-title">${escapeHtml(title.name)}</span></a></article>`;
  }).join("\n");
}

export function renderSitemap(titles, pages) {
  const paths = [...pages, ...titles.map(t => "/anime/" + encodeURIComponent(t.slug))];
  const entries = paths.map(p => `  <url><loc>${escapeHtml(CANONICAL_ORIGIN + p)}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...entries, '</urlset>'].join("\n");
}
