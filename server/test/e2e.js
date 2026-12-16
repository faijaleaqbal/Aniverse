import assert from "node:assert/strict";
import { readFileSync as readFile, writeFileSync, unlinkSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
// Source assertions compare the same text on Windows and Unix checkouts.
function readFileSync(path, encoding) {
  const contents = readFile(path, encoding);
  return encoding === "utf8" ? contents.replaceAll("\r\n", "\n") : contents;
}

/* Self-contained test database: a temporary seeded + enriched DB (see
   setup-db.js). `npm test` needs no manual seed/metadata steps and never
   touches the live database. */
/* The Phase 3b rate-limit tests need per-IP isolation, and the server only
   honours X-Forwarded-For when ANIVERSE_TRUST_PROXY is set (config.js). Set
   it BEFORE the first src import so the app boots with trust proxy on. */
process.env.ANIVERSE_TRUST_PROXY = "1";
process.env.ANIVERSE_API_RATE_MAX = "30";
process.env.ANIVERSE_GLOBAL_RATE_MAX = "50";
const { app, db } = await import("./setup-db.js");
const { anilistQuery, clearAniListCache } = await import("../src/anilist.js");
/* Dynamic import AFTER setup-db (like anilist.js above): oauth.js pulls in
   db.js, which reads DB_PATH at import time — a static import here would
   open the live database instead of the temp test one. */
const { linkOrCreateAccount, fetchProfile } = await import("../src/oauth.js");
const { providerConfig } = await import("../src/oauth-providers.js");
/* Password-reset mailer seam: the suite injects a capture transport so no
   real SMTP is ever used in tests (same dynamic-import-after-setup-db rule
   as oauth.js above). */
const { _setMailTransportForTests } = await import("../src/mailer.js");
const { hashResetToken } = await import("../src/password-reset.js");
const { _setHindiOriginsForTests, clearHindiCaches } = await import("../src/hindi.js");

/* The shipped frontend logic lives in a plain browser script (no module
   exports), so these tests extract its marked pure-function blocks and
   evaluate them directly — the exact code the page runs, without a DOM. */
const ZORO_JS_PATH = fileURLToPath(new URL("../../ani-verse/js/zoro-aizen.js", import.meta.url));

function evalZoroBlock(marker, exportNames) {
  const source = readFileSync(ZORO_JS_PATH, "utf8");
  const startTag = `/* __${marker}_START__ */`;
  const endTag = `/* __${marker}_END__ */`;
  const start = source.indexOf(startTag);
  const end = source.indexOf(endTag);
  assert.ok(start >= 0 && end > start, `zoro-aizen.js must contain the marked block ${marker}`);
  const block = source.slice(start, end);
  return new Function(`${block}\nreturn { ${exportNames.join(", ")} };`)();
}


/* ==========================================================================
   ANILIST MOCK
   The live-catalog endpoints talk to AniList through the server (never from
   the browser). These tests mock that ONE call so the suite stays offline
   and deterministic: every request to graphql.anilist.co is intercepted and
   answered from a fixture, everything else passes through untouched.
   ========================================================================== */

const realFetch = globalThis.fetch;
let anilistResponder = null;
const anilistRequests = [];

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : (input && input.url) || "";
  if (url.includes("graphql.anilist.co")) {
    const body = JSON.parse(init.body);
    anilistRequests.push(body);
    if (!anilistResponder) {
      throw new Error("AniList mock: no responder installed");
    }
    return anilistResponder(body, init);
  }
  return realFetch(input, init);
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fakeMedia(overrides = {}) {
  return {
    id: 900001,
    idMal: 900001,
    type: "ANIME",
    isAdult: false,
    title: { romaji: "Mock Anime", english: "Mock Anime", native: "モック" },
    coverImage: { large: "https://cdn.test/mock-cover.jpg" },
    description: "A <br>mock description with <i>markup</i>",
    episodes: 12,
    duration: 24,
    format: "TV",
    status: "RELEASING",
    startDate: { year: 2024, month: 4, day: 1 },
    genres: ["Action", "Adventure"],
    averageScore: 81,
    seasonYear: 2024,
    popularity: 5000,
    nextAiringEpisode: null,
    ...overrides,
  };
}

const MOCK_PAGE_INFO = { total: 42, currentPage: 1, lastPage: 4, hasNextPage: true };

/* How the Page query answers. Default: always hand back `mediaList` with a
   fixed pageInfo (the old deterministic shape). `paged` emulates a real year:
   slice `allMedia` by page/perPage AND report AniList's 5,000 / 416 cap once
   the set is multi-page — the exact behavior that hides a small year's total.
   `alwaysFull` answers every page with `perPage` rows (no short page), so a
   count runs into the 40-page cap.
   `routes` (A-Z tests) answers by query SHAPE instead of with one media list:
   each entry is { test(body)->bool, answer(body) }, tried in order. This lets
   one mock serve BOTH the SEARCH_MATCH snapshot (empty for "A") and the
   TITLE_ROMAJI fallback pages, and lets a test COUNT the calls of each kind. */
function mockAniList({ mediaList = [], allMedia = null, alwaysFull = false, mediaById = {}, airing = [], fail = false, routes = null } = {}) {
  clearAniListCache();
  anilistRequests.length = 0;
  anilistResponder = async (body) => {
    const query = String(body.query || "");
    if (fail) {
      return jsonResponse({ errors: [{ message: "Upstream boom", status: 500 }] }, 500);
    }
    if (routes) {
      for (const route of routes) {
        if (route.test(body, query)) return route.answer(body, query);
      }
      /* Unrouted query: a plain empty page keeps the snapshot honest. */
      return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1, hasNextPage: false }, media: [] } } });
    }
    if (query.includes("airingSchedules")) {
      return jsonResponse({
        data: { Page: { pageInfo: MOCK_PAGE_INFO, airingSchedules: airing } },
      });
    }
    if (/Media\(/.test(query)) {
      const id = body.variables && body.variables.id;
      const media = mediaById[id];
      if (!media) {
        return jsonResponse({ errors: [{ message: "Not Found.", status: 404 }] }, 404);
      }
      return jsonResponse({ data: { Media: media } });
    }

    const variables = (body && body.variables) || {};
    if (query.includes("p0: Page(page: $page0")) {
      const data = {};
      for (let i = 0; variables["page" + i] != null; i++) {
        const matching = (allMedia || mediaList).filter((item) => item.format === variables["format" + i]);
        const offset = (variables["page" + i] - 1) * variables.perPage;
        data["p" + i] = {
          pageInfo: { hasNextPage: offset + variables.perPage < matching.length },
          media: matching.slice(offset, offset + variables.perPage),
        };
      }
      return jsonResponse({ data });
    }
    const perPage = Number(variables.perPage) || 12;
    const page = Number(variables.page) || 1;
    let media;
    let pageInfo;
    if (allMedia) {
      const total = allMedia.length;
      media = allMedia.slice((page - 1) * perPage, page * perPage);
      /* AniList caps the reported total/lastPage for any multi-page set. */
      const countPages = Math.ceil(total / perPage);
      pageInfo = {
        total: countPages > 1 ? 5000 : total,
        currentPage: page,
        lastPage: countPages > 1 ? 416 : Math.max(1, countPages),
        hasNextPage: page < countPages,
      };
    } else if (alwaysFull) {
      const base = 900000 + (page - 1) * perPage;
      media = Array.from({ length: perPage }, (_, i) =>
        fakeMedia({ id: base + i, idMal: base + i })
      );
      pageInfo = { total: 5000, currentPage: page, lastPage: 416, hasNextPage: true };
    } else {
      media = mediaList;
      pageInfo = MOCK_PAGE_INFO;
    }
    return jsonResponse({ data: { Page: { pageInfo, media } } });
  };
}

/* ==========================================================================
   ANIMEGG STUB (Anivexa-API stand-in)
   There is NO Anivexa instance on a dev VM, so these tests run a local stub
   on an ephemeral port and point ANIVEXA_BASE_URL at it. config.js reads the
   env at import time, so the app module is imported AFTER the env is set.
   The stub answers ONLY the two routes the module uses.
   ========================================================================== */

let animeggStub = null;
let animeggStubPort = 0;
let animeggStubCalls = [];
let animeggStubHandler = null;

function startAnimeggStub(handler) {
  animeggStubCalls = [];
  animeggStubHandler = handler;
  animeggStub = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${animeggStubPort}`);
    animeggStubCalls.push(url.pathname);
    const body = animeggStubHandler(url.pathname, url.searchParams);
    if (body === null) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "stub: unrouted" }));
      return;
    }
    res.writeHead(body.status || 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body.payload));
  });
  return new Promise((resolve, reject) => {
    animeggStub.once("error", reject);
    animeggStub.listen(0, "127.0.0.1", () => {
      animeggStubPort = animeggStub.address().port;
      resolve();
    });
  });
}

function animeggStubBase() {
  return `http://127.0.0.1:${animeggStubPort}`;
}

function stopAnimeggStub() {
  return new Promise((resolve) => {
    if (!animeggStub) return resolve();
    animeggStub.close(() => resolve());
    animeggStub = null;
  });
}

/* Module-level helper: an app instance created while ANIVEXA_BASE_URL points
   at the stub, listening on its own ephemeral port.

   config.js reads the env once at import time, and every app in this process
   shares that one config module — so a query-string-fresh import of the app is
   NOT enough (its animegg module resolves to the same cached config). The
   animegg module therefore exposes a test seam, `_setAnivexaBaseUrlForTests`,
   which points the SHARED module at the stub for the duration of the callback.
   Production never calls it. */
let routeServer = null;
let routeBase = "";

async function withAnimeggRoute(handler, fn) {
  /* The stub must be listening (its port known) before the base URL is set. */
  await startAnimeggStub(handler);
  const { _setAnivexaBaseUrlForTests } = await import("../src/animegg.js");
  _setAnivexaBaseUrlForTests(animeggStubBase());
  try {
    const fresh = await import("../src/animegg.js");
    const routeApp = (await import(`./setup-db.js?route=${Date.now()}`)).app;
    await new Promise((resolve, reject) => {
      routeServer = routeApp.listen(0, "127.0.0.1", () => {
        routeBase = `http://127.0.0.1:${routeServer.address().port}`;
        resolve();
      });
      routeServer.once("error", reject);
    });
    return await fn({ baseUrl: routeBase, fresh });
  } finally {
    if (routeServer) await new Promise((resolve) => routeServer.close(resolve));
    routeServer = null;
    /* Restore the default so later tests in this process are not pointed at a
       closed stub. */
    _setAnivexaBaseUrlForTests(null);
    await stopAnimeggStub();
  }
}

/* A catalog title whose AniList id is 10563 (animegg-covered in the live
   probe: Space Pirate Captain Harlock: Riddle of the Arcadia Episode). */
function insertAnimeggTitle(slug, name, anilistId) {
  db.prepare(`
    INSERT OR REPLACE INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
    VALUES (?, ?, 'Movie', 1979, 1, 100, NULL, ?, datetime('now'))
  `).run(slug, name, anilistId);
}

function resetAniListMock() {
  clearAniListCache();
  anilistResponder = null;
  anilistRequests.length = 0;
}

/* JSON POST with an optional spoofed client IP. The suite boots the app with
   trust proxy on (see the top of this file), so X-Forwarded-For becomes
   req.ip and each test can present its own address. */
function postJson(path, body, ip) {
  const headers = { "Content-Type": "application/json" };
  if (ip) headers["X-Forwarded-For"] = ip;
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

console.log("=== Running AniFlick API & Zoko E2E Integration Tests ===");

let passed = 0;
let server = null;
let baseUrl = "";

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}:`, err.message);
    throw err;
  }
}

async function runTests() {
  // Start server on an ephemeral port (port 0)
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });

  try {
    // 1. /api/player/config returns embed config
    await test("GET /api/player/config returns valid Zoko embed configuration", async () => {
      const res = await fetch(`${baseUrl}/api/player/config`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.ok(data.embed);
      assert.equal(data.embed.origin, "https://zokoanime.video");
      /* Zoko's anilist route is dead upstream, so the site only ever offers
         the mal route. */
      assert.deepEqual(data.embed.sources, ["mal"]);
      assert.deepEqual(data.embed.tracks, ["sub", "hsub", "dub"]);
    });

    // 2. /api/stream/ronin-of-the-neon-ward/1 returns One Piece (MAL 21) Zoko URLs for sub + hsub + dub
    await test("GET /api/stream/ronin-of-the-neon-ward/1 returns spec-compliant Zoko URLs (MAL 21)", async () => {
      const res = await fetch(`${baseUrl}/api/stream/ronin-of-the-neon-ward/1`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.malId, 21);
      assert.ok(data.streams);
      assert.equal(
        data.streams.zokoSub,
        "https://zokoanime.video/stream/mal/21/1/sub?color=cae962&autoplay=1&autoskip=1&autonext=1"
      );
      assert.equal(
        data.streams.zokoHsub,
        "https://zokoanime.video/stream/mal/21/1/hsub?color=cae962&autoplay=1&autoskip=1&autonext=1"
      );
      assert.equal(
        data.streams.zokoDub,
        "https://zokoanime.video/stream/mal/21/1/dub?color=cae962&autoplay=1&autoskip=1&autonext=1"
      );
    });

    // 3. /api/stream for a title with NO mapped id returns HTTP 400
    await test("GET /api/stream for a title with NO mapped id returns HTTP 400", async () => {
      // Insert a temporary test title with no MAL or AniList id
      db.prepare(`
        INSERT OR REPLACE INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
        VALUES ('no-id-test-anime', 'No ID Anime', 'Series', 2026, 12, 24, NULL, NULL, datetime('now'))
      `).run();

      const res = await fetch(`${baseUrl}/api/stream/no-id-test-anime/1`);
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, "No MAL/AniList id mapped for this title.");

      // Clean up temporary title
      db.prepare("DELETE FROM titles WHERE slug = 'no-id-test-anime'").run();
    });

    // 4. /api/stream for an unknown slug returns HTTP 404
    await test("GET /api/stream for unknown slug returns HTTP 404", async () => {
      const res = await fetch(`${baseUrl}/api/stream/non-existent-anime-xyz/1`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
    });

    // 4a. /api/stream validates the episode range (23 Nov audit fix #11):
    // One Piece has 1180 episodes — ep 9999 must 404, not 200 with a dead URL.
    await test("GET /api/stream/ronin-of-the-neon-ward/9999 returns HTTP 404", async () => {
      const res = await fetch(`${baseUrl}/api/stream/ronin-of-the-neon-ward/9999`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
    });

    await test("GET /api/stream/ronin-of-the-neon-ward/0 returns HTTP 404", async () => {
      const res = await fetch(`${baseUrl}/api/stream/ronin-of-the-neon-ward/0`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
    });

    await test("GET /api/stream/ronin-of-the-neon-ward/1180 (last ep) still returns HTTP 200", async () => {
      const res = await fetch(`${baseUrl}/api/stream/ronin-of-the-neon-ward/1180`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.episode, 1180);
    });

    // 4b. /api/dub-availability validates the range too (no bogus dub_checks
    // row for a nonexistent episode; the 404 fires before any probe).
    await test("GET /api/dub-availability/ronin-of-the-neon-ward/9999 returns HTTP 404", async () => {
      const res = await fetch(`${baseUrl}/api/dub-availability/ronin-of-the-neon-ward/9999`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
    });

    // 4c. Branded 404 (23 Nov audit fix #10): unknown pages get the branded
    // HTML page, unknown API paths get JSON — never Express's raw text.
    await test("GET /definitely-not-a-page returns branded 404 HTML", async () => {
      const res = await fetch(`${baseUrl}/definitely-not-a-page`);
      assert.equal(res.status, 404);
      assert.ok((res.headers.get("content-type") || "").includes("text/html"));
      const body = await res.text();
      assert.ok(body.includes("drifted off the map"), "branded 404 page not served");
    });

    await test("GET /api/definitely-not-an-endpoint returns 404 JSON", async () => {
      const res = await fetch(`${baseUrl}/api/definitely-not-an-endpoint`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
      assert.equal(data.error.code, "NOT_FOUND");
    });

    // 4c2. Named page routes (23 Nov): every clean URL serves its own page.
    // Distinctive string per page is its <title> (/ = landing, /home = home.html).
    const NAMED_PAGE_CHECKS = [
      ["/", "AniFlick - Watch Anime Online Free"],
      ["/home", "Watch Anime Online Free - AniFlick | Hindi Dubbed, Sub &amp; Dub"],
      ["/browse", "Browse Anime by Genre, Format and Year | AniFlick"],
      ["/watch?slug=frieren-beyond-journeys-end&ep=1", "Watch Anime - AniFlick"],
      ["/my-list", "My List | AniFlick"],
      ["/schedule", "Anime Airing Schedule and Episode Times | AniFlick"],
      ["/genres", "Explore Anime Genres | AniFlick"],
      ["/az-list", "A–Z Anime Title Index | AniFlick"],
      ["/profile", "My Profile | AniFlick"],
      ["/settings", "Settings | AniFlick"],
      ["/faq", "Frequently Asked Questions | AniFlick"],
      ["/privacy", "Privacy Policy | AniFlick"],
      ["/terms", "Terms of Service | AniFlick"],
      ["/dmca", "DMCA & Copyright | AniFlick"],
      ["/about", "About AniFlick | AniFlick"],
      ["/contact", "Contact | AniFlick"],
      ["/news", "News &amp; Announcements | AniFlick"],
      ["/guides", "Guides | AniFlick"],
    ];
    for (const [route, title] of NAMED_PAGE_CHECKS) {
      await test(`GET ${route} serves its page (200, correct <title>)`, async () => {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} must 200`);
        const body = await res.text();
        assert.ok(body.includes(`<title>${title}</title>`), `${route} served the wrong page`);
      });
    }

    await test("Watch and detail reject invalid IDs and episode numbers before sending a player", async () => {
      for (const route of [
        "/watch?slug=frieren-beyond-journeys-end&ep=999",
        "/watch?live=185660&ep=-5",
        "/watch?live=abc&ep=1",
        "/detail?live=abc",
      ]) {
        const res = await fetch(baseUrl + route);
        assert.equal(res.status, 404, route);
        assert.ok(!(await res.text()).includes('id="zoko-embed-frame"'), route);
      }
    });

    await test("GET /home footer links to all info pages + Discord + Request", async () => {
      const res = await fetch(`${baseUrl}/home`);
      assert.equal(res.status, 200);
      const body = await res.text();
      for (const href of ["/news", "/guides", "/faq", "/about", "/privacy", "/terms", "/dmca", "/contact", "https://discord.com/invite/48yKxyar5g"]) {
        assert.ok(body.includes(`href="${href}"`), `/home footer missing link ${href}`);
      }
      assert.ok(body.includes("data-request-anime"), "/home footer missing Request link");
    });

    await test("GET / serves minimal landing gateway and /profile has watchlist + password form", async () => {
      const landingRes = await fetch(`${baseUrl}/`);
      assert.equal(landingRes.status, 200);
      const landingHtml = await landingRes.text();
      assert.ok(landingHtml.includes('action="/browse"'), "landing form submits to /browse");
      assert.ok(landingHtml.includes('name="q"'), "landing search input named q");
      assert.ok(landingHtml.includes('href="/home"'), "landing links to /home");
      assert.ok(landingHtml.includes("Find your next anime"), "landing explains the primary task");
      assert.ok(landingHtml.includes("Browse anime"), "landing uses a descriptive browse CTA");
      assert.ok(!/14,000\+|850\+/.test(landingHtml), "landing and metadata do not advertise unsupported counts");
      assert.ok(landingHtml.indexOf("Browse anime") < landingHtml.indexOf("Share AniFlick"), "browsing comes before sharing");

      const profileRes = await fetch(`${baseUrl}/profile`);
      assert.equal(profileRes.status, 200);
      const profileHtml = await profileRes.text();
      assert.ok(profileHtml.includes('role="tablist"'), "/profile has horizontal tab bar");
      for (const tabId of [
        "profile-tab-profile",
        "profile-tab-continue",
        "profile-tab-watchlist",
        "profile-tab-history",
      ]) {
        assert.ok(profileHtml.includes(`id="${tabId}"`), `/profile has tab ${tabId}`);
      }
      for (const mountId of [
        "profile-continue-grid",
        "profile-watchlist-grid",
        "profile-history-list",
      ]) {
        assert.ok(profileHtml.includes(`id="${mountId}"`), `/profile has mount point ${mountId}`);
      }
      assert.ok(profileHtml.includes('id="watchlist"'), "/profile has #watchlist section");
      assert.ok(profileHtml.includes('id="profile-password-form"'), "/profile has change password form");
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(profileHtml), "/profile has no emoji characters");

      const zoroSrc = readFileSync(ZORO_JS_PATH, "utf8");
      assert.ok(zoroSrc.includes('href="/profile"'), "dropdown links to /profile");
      assert.ok(zoroSrc.includes('href="/profile#watchlist"'), "dropdown My List links to /profile#watchlist");
      assert.ok(!zoroSrc.includes('showToast(`Logged in as'), "dropdown toast-only profile handler removed");
      const dropdownStart = zoroSrc.indexOf("function updateHeaderUser()");
      const dropdownEnd = zoroSrc.indexOf("function initSearch()");
      assert.ok(dropdownStart >= 0 && dropdownEnd > dropdownStart, "updateHeaderUser block located");
      const dropdownSrc = zoroSrc.slice(dropdownStart, dropdownEnd);
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(dropdownSrc), "dropdown markup has no emoji characters");
    });

    // Clean URLs (2026-11-29): old .html URLs 301-redirect to the
    // extensionless path, so the address bar never shows .html.
    await test("GET /faq.html 301-redirects to /faq", async () => {
      const res = await fetch(`${baseUrl}/faq.html`, { redirect: "manual" });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), "/faq");
      const res2 = await fetch(`${baseUrl}/faq`);
      assert.equal(res2.status, 200);
      const body = await res2.text();
      assert.ok(body.includes("<title>Frequently Asked Questions | AniFlick</title>"));
    });

    await test("GET /browse.html and /index.html redirect to clean URLs (query preserved)", async () => {
      const res = await fetch(`${baseUrl}/browse.html?view=subbed`, { redirect: "manual" });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), "/browse?view=subbed");
      const res2 = await fetch(`${baseUrl}/index.html`, { redirect: "manual" });
      assert.equal(res2.status, 301);
      assert.equal(res2.headers.get("location"), "/");
      const res3 = await fetch(`${baseUrl}/watch.html?live=123&ep=1`, { redirect: "manual" });
      assert.equal(res3.status, 301);
      assert.equal(res3.headers.get("location"), "/watch?live=123&ep=1");
    });

    await test("GET /register 301-redirects to /login?mode=register", async () => {
      const res = await fetch(`${baseUrl}/register`, { redirect: "manual" });
      assert.equal(res.status, 301);
      assert.equal(res.headers.get("location"), "/login?mode=register");
      const resWithNext = await fetch(`${baseUrl}/register?next=%2Fhome`, { redirect: "manual" });
      assert.equal(resWithNext.status, 301);
      assert.equal(resWithNext.headers.get("location"), "/login?next=%2Fhome&mode=register");
      const resHtml = await fetch(`${baseUrl}/register.html`, { redirect: "manual" });
      assert.equal(resHtml.status, 301);
      assert.equal(resHtml.headers.get("location"), "/register");
    });

    // 4c3. No placeholder @vyapro.me anywhere; /faq carries no email, while
    // /dmca, /contact, and /privacy may publish @aniflick.duckdns.org alongside Discord.
    await test("GET /dmca, /privacy, /contact, /faq carry no unexpected email address", async () => {
      for (const route of ["/faq"]) {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} must 200`);
        const body = await res.text();
        assert.ok(!body.includes("mailto:"), `${route} still has a mailto: link`);
        assert.ok(!body.includes("@vyapro.me"), `${route} still has the placeholder email`);
        assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(body), `${route} still contains an email-shaped address`);
      }
      for (const route of ["/dmca", "/contact", "/privacy"]) {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} must 200`);
        const body = await res.text();
        assert.ok(!body.includes("@vyapro.me"), `${route} still has the placeholder email`);
        const emails = body.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
        for (const email of emails) {
          assert.ok(email.endsWith("@aniflick.duckdns.org"), `${route} has unexpected email: ${email}`);
        }
      }
    });

    await test("GET /dmca, /privacy, /contact point to Discord (live invite link)", async () => {
      for (const route of ["/dmca", "/privacy", "/contact"]) {
        const res = await fetch(`${baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} must 200`);
        const body = await res.text();
        assert.ok(body.includes("Discord"), `${route} must mention Discord`);
        assert.ok(body.includes("https://discord.com/invite/48yKxyar5g"), `${route} must link the live Discord invite`);
        assert.ok(!body.includes("invite link coming soon"), `${route} must not show the invite placeholder anymore`);
      }
    });

    // 4d. Versioned assets are immutable, unversioned ones revalidate
    // (23 Nov audit fix #5 — exactly ONE Cache-Control header each).
    await test("GET /js/zoro-aizen.js?v=22 serves a single immutable Cache-Control", async () => {
      const res = await fetch(`${baseUrl}/js/zoro-aizen.js?v=22`);
      assert.equal(res.status, 200);
      const cc = res.headers.get("cache-control");
      assert.ok(cc && cc.includes("immutable"), `expected immutable, got: ${cc}`);
      assert.ok(!cc.includes("no-cache"), `immutable asset must not also be no-cache: ${cc}`);
    });

    await test("GET /js/zoro-aizen.js (unversioned) still revalidates", async () => {
      const res = await fetch(`${baseUrl}/js/zoro-aizen.js`);
      assert.equal(res.status, 200);
      assert.ok((res.headers.get("cache-control") || "").includes("no-cache"));
    });

    // 5. /api/stream supports ?mal_id= query override
    await test("GET /api/stream supports ?mal_id= query override", async () => {
      const res = await fetch(`${baseUrl}/api/stream/ronin-of-the-neon-ward/1?mal_id=9999`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.malId, 9999);
      assert.ok(data.streams.zokoSub.includes("/stream/mal/9999/1/sub?"));
    });

    // 6. titleView returns null when row has no mal_id (Task 8 fix)
    await test("GET /api/titles/:slug returns malId: null when title has no id", async () => {
      db.prepare(`
        INSERT OR REPLACE INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
        VALUES ('null-id-test', 'Null ID Anime', 'Series', 2026, 12, 24, NULL, NULL, datetime('now'))
      `).run();

      const res = await fetch(`${baseUrl}/api/titles/null-id-test`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.title.malId, null);
      assert.equal(data.title.anilistId, null);

      db.prepare("DELETE FROM titles WHERE slug = 'null-id-test'").run();
    });

    // 7. Search matches REAL titles only — the fictional placeholder names
    //    (old_title) must not match ("Ronin" used to return One Piece).
    await test("GET /api/titles?q=ronin does not match old fictional titles", async () => {
      const res = await fetch(`${baseUrl}/api/titles?q=ronin&limit=10`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.titles.length, 0, `Expected no results for "ronin", got: ${data.titles.map((t) => t.name).join(", ")}`);
    });

    // 8. Search still finds real titles (english + romaji).
    await test("GET /api/titles?q=solo finds Solo Leveling by real title", async () => {
      const res = await fetch(`${baseUrl}/api/titles?q=solo&limit=10`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.titles.some((t) => t.slug === "second-wind"), "Solo Leveling (second-wind) must match 'solo'");
    });

    // 9. Dub availability for a title with no MAL id is false without any
    //    network probe (the watch page uses this to gate the Dub pill).
    await test("GET /api/dub-availability for a no-id title returns available:false", async () => {
      db.prepare(`
        INSERT OR REPLACE INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
        VALUES ('dub-no-id-test', 'Dub No ID Anime', 'Series', 2026, 12, 24, NULL, NULL, datetime('now'))
      `).run();
      const res = await fetch(`${baseUrl}/api/dub-availability/dub-no-id-test/1`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.available, false);
      assert.equal(data.reason, "no-mal-id");
      db.prepare("DELETE FROM titles WHERE slug = 'dub-no-id-test'").run();
    });

    // 10. Episode titles are per-title real data, not one shared pool: Solo
    //     Leveling must not show Jujutsu Kaisen names, and titles are distinct.
    await test("Solo Leveling episode titles are real and distinct (no JJK pool)", async () => {
      const res = await fetch(`${baseUrl}/api/titles/second-wind`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const eps = data.episodes;
      assert.ok(eps.length >= 12, "Solo Leveling has 12 seeded episodes");
      assert.ok(!/sukuna/i.test(eps[0].title), `ep1 must not be a JJK title, got: ${eps[0].title}`);
      assert.ok(!/^Episode \d+$/.test(eps[0].title), `ep1 should be a real title, got: ${eps[0].title}`);
      const titles = eps.map((e) => e.title);
      assert.equal(new Set(titles).size, titles.length, "episode titles must be distinct");

      // The watch page seeds its per-episode dub cache from this same payload
      // (probe-backed dub_checks rows) — both lists must always be arrays,
      // even when no probe has run yet (fresh test DB).
      assert.ok(Array.isArray(data.dubEpisodes), "dubEpisodes must be an array");
      assert.ok(Array.isArray(data.noDubEpisodes), "noDubEpisodes must be an array");
    });

    /* ======================================================================
       LIVE CATALOG (AniList) — mocked, offline, deterministic
       ====================================================================== */

    // 11. /api/search returns the CATALOG entry first and never shows a
    //     duplicate LIVE row for it — but the twin still surfaces in the
    //     results grid (audit-11: a search for a catalog title must show that
    //     season, not only its sequels/movies).
    await test("GET /api/search keeps the catalog entry and still surfaces the twin in the grid", async () => {
      mockAniList({
        mediaList: [
          // Naruto (mal 20) IS in the curated catalog -> catalog entry only.
          fakeMedia({
            id: 20, idMal: 20,
            title: { romaji: "NARUTO", english: "Naruto", native: "ナルト" },
            episodes: 220, status: "FINISHED", genres: ["Action", "Adventure"],
          }),
          fakeMedia({
            id: 700, idMal: 700,
            title: { romaji: "Naruto Shippuden", english: "Naruto Shippuden", native: null },
          }),
        ],
      });

      const res = await fetch(`${baseUrl}/api/search?q=Naruto`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.local.length, 1, "the catalog Naruto must be the local match");
      assert.equal(data.local[0].slug, "sea-of-stars");
      const twin = data.results.find((t) => t.malId === 20);
      assert.ok(twin, "the catalog twin must still appear in the results grid, in its proper place");
      assert.equal(twin.catalogSlug, "sea-of-stars", "the grid twin carries its catalog slug");
      assert.equal(twin.anilistId, 20);
      assert.ok(
        data.results.some((t) => t.malId === 700),
        "other live Naruto results must still be listed"
      );

      const grouped = await (await fetch(`${baseUrl}/api/search?q=Naruto&grouped=1`)).json();
      assert.deepEqual(grouped.local.map((t) => t.slug), ["sea-of-stars"]);
      assert.deepEqual(grouped.results.map((t) => t.anilistId), [700]);
      assert.equal(grouped.pageInfo.total, 2, "the web total includes each title once");
      resetAniListMock();
    });

    // 12. /api/search marks mature-but-not-hentai titles with is18plus.
    await test("GET /api/search marks Ecchi titles with is18plus", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 11617, idMal: 11617,
            title: { romaji: "High School DxD", english: "High School DxD", native: null },
            genres: ["Action", "Comedy", "Ecchi", "Fantasy", "Romance"],
          }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/search?q=High School DxD`);
      const data = await res.json();
      assert.equal(data.results.length, 1);
      assert.equal(data.results[0].is18plus, true, "Ecchi genre must set is18plus");
      resetAniListMock();
    });

    // 13. Adult titles never reach the client: neither the AniList flag nor
    //     a hentai title in the name.
    await test("GET /api/search hides adult titles (flag and hentai title)", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({ id: 1, idMal: 1, isAdult: true, title: { romaji: "Adult", english: "Adult", native: null } }),
          fakeMedia({ id: 2, idMal: 2, title: { romaji: "Hentai Prince", english: "Hentai Prince", native: null } }),
          fakeMedia({ id: 3, idMal: 3, title: { romaji: "Clean Show", english: "Clean Show", native: null } }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/search?q=hentai`);
      const data = await res.json();
      const names = data.results.map((t) => t.name);
      assert.equal(names.includes("Adult"), false, "isAdult titles must be hidden");
      assert.equal(names.includes("Hentai Prince"), false, "hentai titles must be hidden");
      assert.ok(names.includes("Clean Show"), "clean titles must still be listed");
      resetAniListMock();
    });

    // 14. /api/browse maps the sort + filter args onto AniList's own args.
    await test("GET /api/browse maps sort and filters to AniList args", async () => {
      mockAniList({ mediaList: [fakeMedia()] });
      const res = await fetch(`${baseUrl}/api/browse?sort=top&genre=action&format=movie&status=airing&year=2024&page=2`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.results.length, 1);
      assert.equal(data.page, 2);

      const query = anilistRequests[0].query;
      assert.ok(query.includes("sort: SCORE_DESC"), "sort=top must map to SCORE_DESC");
      assert.ok(query.includes("genre_in: $genre"), "genre must map to genre_in");
      assert.ok(query.includes("format_in: $format"), "format must map to format_in");
      assert.ok(query.includes("status_in: $status"), "status must map to status_in");
      assert.ok(query.includes("seasonYear: $year"), "year must map to seasonYear");
      assert.ok(query.includes("isAdult: false"), "every query must exclude adult titles");

      const vars = anilistRequests[0].variables;
      assert.deepEqual(vars.genre, ["Action"], "genre names must be canonicalised");
      assert.deepEqual(vars.format, ["MOVIE"], "format names must be canonicalised");
      assert.deepEqual(vars.status, ["RELEASING"], "status names must be canonicalised");
      assert.equal(vars.year, 2024);
      assert.equal(vars.page, 2);
      assert.equal(vars.perPage, 12);
      resetAniListMock();
    });

    // 15. A live title that IS a catalog title links to the catalog page.
    await test("GET /api/browse flags catalog titles with their catalog slug", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 21, idMal: 21,
            title: { romaji: "ONE PIECE", english: "ONE PIECE", native: null },
            episodes: 1180,
          }),
          fakeMedia({ id: 555, idMal: 555 }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/browse?sort=popular`);
      const data = await res.json();
      const onePiece = data.results.find((t) => t.malId === 21);
      const other = data.results.find((t) => t.malId === 555);
      assert.equal(onePiece.catalogSlug, "ronin-of-the-neon-ward");
      assert.equal(other.catalogSlug, undefined, "a non-catalog title has no catalog slug");
      resetAniListMock();
    });

    // 16. /api/airing returns recently aired episodes and skips adult media.
    await test("GET /api/airing returns aired episodes and skips adult media", async () => {
      mockAniList({
        airing: [
          { airingAt: 1700000000, episode: 5, media: fakeMedia({ id: 10, idMal: 10 }) },
          { airingAt: 1700000100, episode: 1, media: fakeMedia({ id: 11, idMal: 11, isAdult: true }) },
        ],
      });
      const res = await fetch(`${baseUrl}/api/airing`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.results.length, 1, "adult media must be skipped");
      assert.equal(data.results[0].episode, 5);
      assert.equal(data.results[0].media.name, "Mock Anime");
      assert.equal(data.results[0].media.is18plus, false);
      resetAniListMock();
    });

    // 17. A direct link to an adult title is 404, not the title.
    await test("GET /api/live/:id returns 404 not_available for an adult title", async () => {
      mockAniList({ mediaById: {} });
      const res = await fetch(`${baseUrl}/api/live/12345`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, "not_available");
      resetAniListMock();
    });

    // 18. A live title carries the server-computed 18+ flag.
    await test("GET /api/live/:id returns the title with its is18plus flag", async () => {
      mockAniList({
        mediaById: {
          11617: fakeMedia({
            id: 11617, idMal: 11617,
            title: { romaji: "High School DxD", english: "High School DxD", native: null },
            genres: ["Action", "Ecchi"],
          }),
        },
      });
      const res = await fetch(`${baseUrl}/api/live/11617`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.title.name, "High School DxD");
      assert.equal(data.title.is18plus, true);
      assert.equal(data.title.malId, 11617);
      resetAniListMock();
    });

    // 18b. A direct link to a MUSIC title is 404, exactly like an adult title.
    //      (On Your Mark — AniList 1047 / MAL 1047 — is AniList's MUSIC format.)
    await test("GET /api/live/:id returns 404 not_available for a MUSIC title (On Your Mark, 1047)", async () => {
      mockAniList({
        mediaById: {
          1047: fakeMedia({
            id: 1047, idMal: 1047, format: "MUSIC",
            title: { romaji: "On Your Mark: CHAGE & ASKA", english: "On Your Mark", native: null },
          }),
        },
      });
      const res = await fetch(`${baseUrl}/api/live/1047`);
      assert.equal(res.status, 404);
      const data = await res.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, "not_available");
      /* The query itself must ask AniList to exclude MUSIC. */
      assert.ok(
        anilistRequests.some((r) => /format_not:\s*MUSIC/.test(String(r.query || ""))),
        "the live query must carry format_not: MUSIC"
      );
      resetAniListMock();
    });

    // 18c. Search and browse never return a MUSIC title, and both queries
    //      carry format_not: MUSIC (the post-filter is the second layer).
    await test("GET /api/search and /api/browse exclude MUSIC titles", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 200001, idMal: 200001, format: "MUSIC",
            title: { romaji: "Music Video A", english: "Music Video A", native: null },
          }),
          fakeMedia({
            id: 200002, idMal: 200002, format: "TV",
            title: { romaji: "Clean Show", english: "Clean Show", native: null },
          }),
        ],
      });

      const search = await fetch(`${baseUrl}/api/search?q=Music`);
      assert.equal(search.status, 200);
      const searchData = await search.json();
      assert.equal(
        searchData.results.some((t) => t.format === "MUSIC"),
        false,
        "search must not return MUSIC titles"
      );
      assert.ok(searchData.results.some((t) => t.name === "Clean Show"), "clean titles still surface");
      assert.ok(
        anilistRequests.some((r) => /format_not:\s*MUSIC/.test(String(r.query || ""))),
        "the search query must carry format_not: MUSIC"
      );

      anilistRequests.length = 0;
      const browse = await fetch(`${baseUrl}/api/browse?sort=trending`);
      assert.equal(browse.status, 200);
      const browseData = await browse.json();
      assert.equal(
        browseData.results.some((t) => t.format === "MUSIC"),
        false,
        "browse must not return MUSIC titles"
      );
      assert.ok(browseData.results.some((t) => t.name === "Clean Show"), "clean titles still surface");
      assert.ok(
        anilistRequests.some((r) => /format_not:\s*MUSIC/.test(String(r.query || ""))),
        "the browse query must carry format_not: MUSIC"
      );
      resetAniListMock();
    });

    // 19. AniList down -> HTTP 502 search_busy (never a stack trace, never a
    //     500 that would break the page).
    await test("GET /api/browse returns 502 search_busy when AniList fails", async () => {
      mockAniList({ fail: true });
      const res = await fetch(`${baseUrl}/api/browse?sort=trending`);
      assert.equal(res.status, 502);
      const data = await res.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, "search_busy");
      resetAniListMock();
    });

    // 20. The local catalog still answers while AniList is down.
    await test("GET /api/titles still works while AniList is down", async () => {
      mockAniList({ fail: true });
      const res = await fetch(`${baseUrl}/api/titles?q=solo&limit=10`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.titles.some((t) => t.slug === "second-wind"));
      resetAniListMock();
    });

    // 21. Audit-6 B4: concurrent cold-cache searches for ONE query must all
    //     share a single snapshot build (in-flight dedup). The mock answers
    //     every request with a DIFFERENT id set (SEARCH_MATCH is
    //     non-deterministic) after a delay, so without dedup each caller
    //     would build its own snapshot and get different results.
    await test("concurrent searchSnapshot calls share one snapshot (in-flight dedup)", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let n = 0;
      anilistResponder = async () => {
        n++;
        const seq = n;
        await new Promise((r) => setTimeout(r, 60));
        return jsonResponse({
          data: {
            Page: {
              pageInfo: MOCK_PAGE_INFO,
              media: [
                fakeMedia({ id: seq * 100 + 1, idMal: seq * 100 + 1, title: { romaji: `Race ${seq} A`, english: `Race ${seq} A`, native: null } }),
                fakeMedia({ id: seq * 100 + 2, idMal: seq * 100 + 2, title: { romaji: `Race ${seq} B`, english: `Race ${seq} B`, native: null } }),
              ],
            },
          },
        });
      };
      const { searchAniList } = await import("../src/anilist.js");
      const results = await Promise.all(
        Array.from({ length: 5 }, () => searchAniList("race-unique-query"))
      );
      const idSets = results.map((r) => r.items.map((t) => t.anilistId).join(","));
      assert.equal(new Set(idSets).size, 1, "every concurrent caller must get the SAME result set");
      for (const r of results) assert.equal(r.total, r.items.length, "total is the snapshot count");
      assert.equal(anilistRequests.length, 1, "one build = one page fetch, not 5 builds");
      resetAniListMock();
    });

    // 22. Audit-6 B4 (REVISED 2026-11-29, user order: search must not die on
    //     a transient AniList blip): when ALL snapshot pages fail, /api/search
    //     NO LONGER answers 502 — it degrades to the local catalog
    //     (liveAvailable: false) and caches NOTHING, so an empty set is never
    //     cached as a real "no results" for 30 minutes.
    await test("GET /api/search degrades to local results (liveAvailable false) when all snapshot pages fail", async () => {
      mockAniList({ fail: true });
      const res = await fetch(`${baseUrl}/api/search?q=all-pages-fail`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.liveAvailable, false);
      assert.deepEqual(data.results, []);
      assert.equal(data.pageInfo.total, 0);
      /* AniList recovers: the SAME query must now return real results —
         proof the failed build did not cache an empty snapshot. */
      mockAniList({ mediaList: [fakeMedia({ id: 987654, idMal: 987654 })] });
      const res2 = await fetch(`${baseUrl}/api/search?q=all-pages-fail`);
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.liveAvailable, true);
      assert.equal(data2.pageInfo.total, 1);
      assert.equal(data2.results[0].anilistId, 987654);
      resetAniListMock();
    });

    // 22b. Degraded search returns LOCAL matches while AniList is down —
    //     the user sees Solo Leveling, not a dead "Service is busy" page.
    await test("GET /api/search returns local matches with liveAvailable false while AniList is down", async () => {
      mockAniList({ fail: true });
      const res = await fetch(`${baseUrl}/api/search?q=solo`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.liveAvailable, false);
      assert.ok(data.results.some((t) => t.slug === "second-wind"), "Solo Leveling (second-wind) must surface from the local catalog");
      assert.ok(data.local.some((t) => t.slug === "second-wind"), "local shelf must carry it too");
      resetAniListMock();
    });

    // 22b2. A previously cached search survives an upstream outage: instead of
    //      turning into "live results are unavailable", the stale snapshot
    //      keeps answering (for up to 24h). A cold query still degrades.
    await test("GET /api/search serves a stale snapshot while AniList is down", async () => {
      const { _expireSearchSnapshotsForTests } = await import("../src/anilist.js");
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 918001,
            idMal: 918001,
            title: { romaji: "Stale Snapshot Show", english: "Stale Snapshot Show", native: null },
          }),
        ],
      });
      const warm = await fetch(`${baseUrl}/api/search?q=stale-snapshot-probe&grouped=1`);
      assert.equal(warm.status, 200);
      const warmData = await warm.json();
      assert.equal(warmData.liveAvailable, true);
      assert.equal(warmData.pageInfo.total, 1);

      _expireSearchSnapshotsForTests();
      anilistResponder = async () =>
        jsonResponse({ errors: [{ message: "Upstream boom", status: 500 }] }, 500);
      anilistRequests.length = 0;

      const staleRes = await fetch(`${baseUrl}/api/search?q=stale-snapshot-probe&grouped=1`);
      assert.equal(staleRes.status, 200);
      const staleData = await staleRes.json();
      assert.equal(staleData.liveAvailable, true, "stale snapshot keeps live search available");
      assert.ok(
        staleData.results.some((t) => t.anilistId === 918001),
        "stale snapshot results are served"
      );
      assert.equal(staleData.pageInfo.total, 1);

      const coldRes = await fetch(`${baseUrl}/api/search?q=cold-never-cached-probe&grouped=1`);
      assert.equal(coldRes.status, 200);
      const coldData = await coldRes.json();
      assert.equal(coldData.liveAvailable, false, "a query with no snapshot still degrades honestly");
      resetAniListMock();
    });

    // 22c. A one-time AniList failure is healed by the single retry inside
    //     anilistQuery: the first snapshot fetch 500s, its retry succeeds,
    //     and the search answers 200 with real results.
    await test("anilistQuery retries once: search succeeds after a one-time AniList failure", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let n = 0;
      anilistResponder = async () => {
        n++;
        if (n <= 1) {
          return jsonResponse({ errors: [{ message: "Upstream boom", status: 500 }] }, 500);
        }
        return jsonResponse({
          data: {
            Page: {
              pageInfo: MOCK_PAGE_INFO,
              media: [fakeMedia({ id: 987654, idMal: 987654 })],
            },
          },
        });
      };
      const res = await fetch(`${baseUrl}/api/search?q=retry-heals-query`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.liveAvailable, true);
      assert.ok(data.results.some((t) => t.anilistId === 987654));
      assert.equal(anilistRequests.length, 2, "1 failed page + 1 retried page, no more");
      resetAniListMock();
    });

    // 22d. A 429 is NOT retried: retrying into an empty per-minute budget just
    //     burns the next window. It also opens a fast-fail window so the rest
    //     of the burst never reaches AniList, and the response tells the UI
    //     how long to wait.
    await test("a 429 is not retried and opens a fast-fail window with retryAfterMs", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      anilistResponder = async () =>
        new Response(JSON.stringify({ errors: [{ message: "Too Many Requests.", status: 429 }] }), {
          status: 429,
          headers: { "Content-Type": "application/json", "x-ratelimit-reset": "30" },
        });

      const res = await fetch(`${baseUrl}/api/search?q=rate-limited-query`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.liveAvailable, false);
      assert.ok(data.retryAfterMs > 0, "the degraded response carries the reset wait");
      assert.equal(anilistRequests.length, 1, "the 429 must not be retried");

      /* While the budget is empty, a second search fails fast WITHOUT a new
         AniList request. */
      const res2 = await fetch(`${baseUrl}/api/search?q=another-query`);
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.liveAvailable, false);
      assert.equal(anilistRequests.length, 1, "no network call while rate-limited");

      /* A cache clear resets the simulated window so the suite is independent. */
      clearAniListCache();
      resetAniListMock();
    });

    // 23. A GENUINELY empty result (pages succeeded, zero matches) is still
    //     cached — the dedup/busy fix must not break real "no results".
    await test("a genuinely empty search result is still cached", async () => {
      mockAniList({ mediaList: [] });
      const res = await fetch(`${baseUrl}/api/search?q=definitely-no-match-xyz`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.pageInfo.total, 0);
      const afterFirst = anilistRequests.length;
      /* 1 snapshot page + 3 token-fallback fetches (the query has 3
         significant tokens: definitely, match, xyz — all return empty). */
      assert.equal(afterFirst, 4, "one snapshot page (1) + token fallback (3)");
      const res2 = await fetch(`${baseUrl}/api/search?q=definitely-no-match-xyz`);
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.pageInfo.total, 0);
      assert.equal(anilistRequests.length, afterFirst, "the empty-but-real snapshot is served from cache");
      resetAniListMock();
    });

    // 23b. Token fallback: "trap in a dating" matches NOTHING on AniList's
    //      phrase-ish SEARCH_MATCH, but the token fallback (trap + dating)
    //      must surface "Trapped in a Dating Sim" ranked first (2/2 tokens).
    await test("search token fallback finds 'Trapped in a Dating Sim' for 'trap in a dating'", async () => {
      const mobseka = fakeMedia({
        id: 142074, idMal: 50461,
        title: { romaji: "Trapped in a Dating Sim: The World of Otome Games Is Tough for Mobs", english: "Trapped in a Dating Sim: The World of Otome Games Is Tough for Mobs", native: "乙女ゲー世界はモブに厳しい世界です" },
      });
      const trapTitle = fakeMedia({
        id: 111, idMal: 111,
        title: { romaji: "Netsuzou Trap -NTR-", english: "Netsuzou Trap -NTR-", native: null },
      });
      /* AniList's fuzzy match also returns unrelated titles for a token —
         those must be dropped (they match none of the query's words). */
      const unrelated = fakeMedia({
        id: 999, idMal: 999,
        title: { romaji: "Cosmic Fantasy", english: "Cosmic Fantasy", native: null },
      });
      mockAniList({ routes: [
        { test: (body) => String(body.variables?.search || "").toLowerCase() === "dating",
          answer: () => jsonResponse({ data: { Page: { pageInfo: MOCK_PAGE_INFO, media: [mobseka, unrelated] } } }) },
        { test: (body) => String(body.variables?.search || "").toLowerCase() === "trap",
          answer: () => jsonResponse({ data: { Page: { pageInfo: MOCK_PAGE_INFO, media: [trapTitle] } } }) },
      ] });
      const res = await fetch(`${baseUrl}/api/search?q=trap%20in%20a%20dating`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.results.some((t) => t.anilistId === 142074), "token fallback must surface Trapped in a Dating Sim");
      assert.equal(data.results[0].anilistId, 142074, "the 2/2 token match ranks first");
      assert.ok(!data.results.some((t) => t.anilistId === 999), "titles matching no query word must be dropped");
      resetAniListMock();
    });

    // 23c. A failed SEARCH must never show library titles as "results"
    //      (the 'Trap in a dating' screenshot: Solo Leveling + Frieren
    //      under a 'Library mode' banner when AniList was busy). The
    //      browse load() routes search failures to renderSearchError()
    //      (honest error + Retry), never to the library fallback.
    await test("failed search shows an error + retry, never library titles", async () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      /* The call site: renderSearchError() must sit inside a !res.ok branch
         that first checks isSearch(), and before renderLibraryFallback(). */
      const callIdx = js.indexOf("renderSearchError();");
      assert.ok(callIdx > 0, "load() must call renderSearchError() on a failed search");
      const window_ = js.slice(Math.max(0, callIdx - 600), callIdx + 1000);
      assert.ok(/if \(!res\.ok\)/.test(window_), "renderSearchError() must sit inside a !res.ok branch");
      assert.ok(/if \(isSearch\(\)\)/.test(window_), "the branch must distinguish searches");
      assert.ok(
        window_.includes("renderLibraryFallback()") && window_.indexOf("renderSearchError();") < window_.indexOf("renderLibraryFallback()"),
        "renderSearchError() must come before the library fallback in the !res.ok branch"
      );
      const errFn = js.match(/function renderSearchError\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(errFn, "zoro-aizen.js must define renderSearchError()");
      assert.ok(/search-retry-btn/.test(errFn[0]), "the error state must have a retry button");
      assert.ok(/load\(\)/.test(errFn[0]), "the retry button must re-run load()");
      assert.ok(!/renderLibraryFallback/.test(errFn[0]), "renderSearchError must not call the library fallback");
      assert.ok(!/\/api\/titles/.test(errFn[0]), "renderSearchError must not fetch library titles");
    });

    /* ======================================================================
       BROWSE BY YEAR (full library navigation)
       AniList caps a single query's total at 5,000 titles, so the whole
       catalog is reachable only one year at a time. These tests run against
       the SHIPPED frontend logic: server/test/e2e.js extracts the marked
       pure-function blocks out of ani-verse/js/zoro-aizen.js and evaluates
       them directly (no DOM needed, no per-year API calls).
       ====================================================================== */

    // 24. ?year=1998 reaches AniList as seasonYear: 1998 and the route hands
    //     back the server's own pageInfo (the exact total a year view shows).
    await test("GET /api/browse?year=1998 filters AniList by seasonYear 1998", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 199801,
            idMal: 199801,
            seasonYear: 1998,
            startDate: { year: 1998, month: 10, day: 1 },
          }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/browse?year=1998`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);

      const request = anilistRequests[0];
      assert.ok(request.query.includes("seasonYear: $year"), "year must map to seasonYear");
      assert.equal(request.variables.year, 1998);
      assert.ok(request.query.includes("isAdult: false"), "every query must exclude adult titles");
      assert.deepEqual(data.pageInfo, MOCK_PAGE_INFO, "the route returns AniList's pageInfo verbatim");
      resetAniListMock();
    });

    // 25. The Year-dropdown range covers 1960 (anime's TV era, AniList's
    //     earliest titles) through current year + 1, contiguously. (The
    //     Browse-by-Year decade section was removed 2026-11-29; the range
    //     still drives the Year filter dropdown.)
    await test("browse year range covers 1960 through current year + 1", () => {
      const { BROWSE_YEAR_MIN, browseYearRange } = evalZoroBlock("BROWSE_YEAR_LOGIC", [
        "BROWSE_YEAR_MIN",
        "browseYearRange",
      ]);
      assert.equal(BROWSE_YEAR_MIN, 1960);
      const now = new Date();
      const years = browseYearRange(now);
      assert.equal(years[0], now.getFullYear() + 1, "range must start at next year");
      assert.equal(years[years.length - 1], 1960, "range must end at 1960");
      assert.ok(years.length > 60, `range should span the whole catalog, got ${years.length} years`);
      for (let i = 1; i < years.length; i++) {
        assert.equal(years[i], years[i - 1] - 1, "years must be contiguous and descending");
      }
      assert.equal(new Set(years).size, years.length, "no duplicate years");
    });

    // 26. A year view is always under the 5,000 cap, so its heading shows the
    //     EXACT total and its paginator a real last page — no "5,000+" and no
    //     "+" floor mark. Unfiltered Browse keeps the capped treatment.
    await test("year views show exact totals and a real last page", () => {
      const { browseCountLabel, browsePaginationBounds } = evalZoroBlock("BROWSE_LABEL_LOGIC", [
        "browseCountLabel",
        "browsePaginationBounds",
      ]);
      const samples = [
        { year: 2025, total: 312, lastPage: 26 },
        { year: 2010, total: 587, lastPage: 49 },
        { year: 1998, total: 143, lastPage: 12 },
        { year: 1975, total: 41, lastPage: 4 },
      ];
      for (const sample of samples) {
        const pageInfo = { total: sample.total, currentPage: 1, lastPage: sample.lastPage, hasNextPage: true };
        const label = browseCountLabel(pageInfo, 12, false);
        assert.equal(label, `${sample.total} titles`, `year ${sample.year} must show its exact total`);
        assert.ok(!label.includes("+"), `year ${sample.year} must not show a capped/floor label`);
        const bounds = browsePaginationBounds(true, pageInfo, 1);
        assert.equal(bounds.bounded, false, `year ${sample.year} knows its own end`);
        assert.equal(bounds.last, sample.lastPage, `year ${sample.year} last page must be exact`);
      }

      /* Unfiltered Browse: unchanged — capped total, real (floor) last page. */
      const unfilteredCapped = { total: 5000, currentPage: 1, lastPage: 416, hasNextPage: true };
      assert.equal(browseCountLabel(unfilteredCapped, 12, false), "5,000+ titles");
      assert.equal(browsePaginationBounds(false, unfilteredCapped, 1).bounded, false);
      assert.equal(browsePaginationBounds(false, unfilteredCapped, 1).last, 416);

      /* The one regime that keeps the "+" floor: capped AND filtered. */
      const bounded = browsePaginationBounds(true, unfilteredCapped, 1);
      assert.equal(bounded.bounded, true);
      assert.equal(bounded.last, 2, "a capped filtered view windows around the current page");
    });

    /* ======================================================================
       SERVER-SIDE YEAR COUNTING (the fix for capped totals)
       AniList caps pageInfo.total at 5,000 / lastPage 416 for ANY multi-page
       browse query, so a small year showed "5,000+ titles" / "Page 1 of 416+".
       The server now counts the year's titles itself and returns the real
       pageInfo. These tests mock AniList to reproduce the cap.
       ====================================================================== */

    // 27. A year with a known count: 3 full pages of 50 + 7 = 157 titles ->
    //     exact total, real last page, real hasNextPage. The count pages use
    //     perPage 50, no sort, isAdult: false; the grid keeps its own page.
    await test("GET /api/browse?year=1998 counts the year server-side (157 titles)", async () => {
      const all = Array.from({ length: 157 }, (_, i) =>
        fakeMedia({
          id: 400000 + i,
          idMal: 400000 + i,
          seasonYear: 1998,
          startDate: { year: 1998, month: 1, day: 1 },
        })
      );
      mockAniList({ allMedia: all });
      const res = await fetch(`${baseUrl}/api/browse?year=1998`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.deepEqual(
        data.pageInfo,
        { total: 157, exact: true, currentPage: 1, lastPage: 14, hasNextPage: true },
        "year view must show the real count and a real last page"
      );

      /* Count queries: perPage 50, no sort, adult screen still on, same year. */
      const countQueries = anilistRequests.filter((r) => r.variables.perPage === 50);
      assert.equal(countQueries.length, 4, "157 titles = 4 count pages (50 x 3 + 7)");
      for (const q of countQueries) {
        assert.ok(q.query.includes("seasonYear: $year"), "count keeps the year filter");
        assert.ok(q.query.includes("isAdult: false"), "count keeps the adult filter");
        assert.ok(!/sort:/.test(q.query), "count does not need a sort");
        assert.equal(q.variables.year, 1998);
      }
      resetAniListMock();
    });

    // 28. Non-year views keep AniList's capped pageInfo verbatim when the
    //     filtered set is under the cap — counting must not run (or change
    //     anything) for small non-year views. Capped filtered views are
    //     covered by test 29 below.
    await test("non-year browse keeps the capped pageInfo (no counting)", async () => {
      mockAniList({ mediaList: [fakeMedia()] });
      const res = await fetch(`${baseUrl}/api/browse?sort=trending&genre=action`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.pageInfo, MOCK_PAGE_INFO, "unfiltered/genre browse is unchanged");
      assert.ok(
        anilistRequests.every((r) => r.variables.perPage === 12),
        "no count query may run for a non-year view"
      );
      resetAniListMock();
    });

    // 29. A filtered set larger than AniList's 5,000-entry offset cap: the
    //     server counts it per disjoint format (5474) and serves pages 417+
    //     from the same format partitions instead of 502-ing.
    await test("filtered browse past the offset cap serves the real tail", async () => {
      const formats = ["TV", "TV_SHORT", "MOVIE", "SPECIAL", "OVA", "ONA"];
      const all = Array.from({ length: 5474 }, (_, i) =>
        fakeMedia({
          id: 600000 + i,
          idMal: 600000 + i,
          format: formats[i % formats.length],
          title: { romaji: `Show ${String(i).padStart(4, "0")}`, english: `Show ${i}`, native: null },
          popularity: 100000 - i,
        })
      );
      mockAniList({ allMedia: all });

      const first = await (await fetch(`${baseUrl}/api/browse?genre=action&page=1`)).json();
      assert.equal(first.pageInfo.total, 5474, "filtered count must be the summed format count");
      assert.equal(first.pageInfo.exact, true);
      assert.equal(first.pageInfo.lastPage, 457);
      assert.equal(first.pageInfo.accessibleLastPage, undefined);
      assert.equal(first.pageInfo.hasNextPage, true);
      assert.equal(first.results.length, 12);

      const tail = await (await fetch(`${baseUrl}/api/browse?genre=action&page=417`)).json();
      assert.equal(tail.pageInfo.currentPage, 417);
      assert.equal(tail.results.length, 12, "page 417 must serve 12 real titles, not 502");
      assert.equal(new Set(tail.results.map((r) => r.anilistId)).size, 12);
      assert.ok(tail.results.every((r) => r.name && r.cover !== undefined));

      const last = await (await fetch(`${baseUrl}/api/browse?genre=action&page=457`)).json();
      assert.equal(last.pageInfo.currentPage, 457);
      assert.equal(last.results.length, 2, "the final page is a short page");
      resetAniListMock();
    });

    // 28b. Counts are keyed by the whole filter set — a year with a genre is a
    //      DIFFERENT cache entry from the bare year, so counts never cross
    //      between filter combinations. The key is also order-insensitive.
    await test("year-count cache keys on year + genre + format + status", async () => {
      const { yearCountKey } = await import("../src/anilist.js");
      assert.notEqual(
        yearCountKey(1998, ["Action"], [], []),
        yearCountKey(1998, [], [], []),
        "a genre filter must change the count key"
      );
      assert.notEqual(
        yearCountKey(1998, [], [], []),
        yearCountKey(1999, [], [], []),
        "a different year must change the count key"
      );
      assert.equal(
        yearCountKey(1998, ["Action", "Comedy"], [], []),
        yearCountKey(1998, ["Comedy", "Action"], [], []),
        "genre order must not change the count key"
      );

      /* Two different years must not share a cached count: each counts its
         own set (2 vs 50), proving the key isolates them end to end. */
      mockAniList({ allMedia: Array.from({ length: 2 }, (_, i) => fakeMedia({ id: 550000 + i, idMal: 550000 + i })) });
      const resA = await (await fetch(`${baseUrl}/api/browse?year=1960`)).json();
      assert.equal(resA.pageInfo.total, 2);
      resetAniListMock();
      mockAniList({ allMedia: Array.from({ length: 50 }, (_, i) => fakeMedia({ id: 560000 + i, idMal: 560000 + i })) });
      const resB = await (await fetch(`${baseUrl}/api/browse?year=1961`)).json();
      assert.equal(resB.pageInfo.total, 50);
      resetAniListMock();
    });

    // 29. A year whose reported total is under the cap needs no counting: the
    //     real pageInfo passes through untouched.
    await test("a single-page year keeps its real pageInfo without counting", async () => {
      mockAniList({
        allMedia: Array.from({ length: 2 }, (_, i) => fakeMedia({ id: 500000 + i, idMal: 500000 + i })),
      });
      const res = await fetch(`${baseUrl}/api/browse?year=1960`);
      const data = await res.json();
      assert.deepEqual(
        data.pageInfo,
        { total: 2, currentPage: 1, lastPage: 1, hasNextPage: false },
        "a single-page year already had a real total"
      );
      assert.ok(
        anilistRequests.every((r) => r.variables.perPage === 12),
        "no count query when AniList's total is not capped"
      );
      resetAniListMock();
    });

    // 30. Paging cap: a count that never sees a short page stops after 40
    //     pages and falls back to the capped pageInfo (5,000 / 416).
    await test("a count hitting the paging cap falls back to the capped pageInfo", async () => {
      mockAniList({ alwaysFull: true });
      const res = await fetch(`${baseUrl}/api/browse?year=2025`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(
        data.pageInfo,
        { total: 5000, currentPage: 1, lastPage: 416, hasNextPage: true },
        "cap hit -> capped pageInfo, never a partial count"
      );
      const countPages = anilistRequests.filter((r) => r.variables.perPage === 50);
      assert.equal(countPages.length, 40, "count must stop after 40 pages");
      resetAniListMock();
    });

    // 31. Cache: a second identical year request makes NO new AniList calls.
    await test("the year count is cached (second identical request makes no AniList calls)", async () => {
      const all = Array.from({ length: 80 }, (_, i) => fakeMedia({ id: 600000 + i, idMal: 600000 + i }));
      mockAniList({ allMedia: all });
      const first = await fetch(`${baseUrl}/api/browse?year=1999`);
      assert.equal(first.status, 200);
      const afterFirst = anilistRequests.length;
      assert.ok(afterFirst > 0);
      const second = await fetch(`${baseUrl}/api/browse?year=1999`);
      assert.equal(second.status, 200);
      const data2 = await second.json();
      assert.equal(data2.pageInfo.total, 80);
      assert.equal(anilistRequests.length, afterFirst, "cache hit must not re-fetch");
      resetAniListMock();
    });

    // 32. In-flight dedup: concurrent cold-cache year requests share ONE
    //     count (assert the number of AniList fetches).
    await test("concurrent year-count requests share one count (in-flight dedup)", async () => {
      const all = Array.from({ length: 120 }, (_, i) => fakeMedia({ id: 700000 + i, idMal: 700000 + i }));
      mockAniList({ allMedia: all });
      /* Delay count pages so the 5 builds genuinely overlap — without dedup
         each of the 5 callers would run its OWN count (5 builds x N pages). */
      const originalResponder = anilistResponder;
      anilistResponder = async (body) => {
        if (Number((body && body.variables || {}).perPage) === 50) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return originalResponder(body);
      };
      const results = await Promise.all(
        Array.from({ length: 5 }, () => fetch(`${baseUrl}/api/browse?year=1997`).then((r) => r.json()))
      );
      for (const data of results) {
        assert.equal(data.pageInfo.total, 120, "every caller gets the same real count");
        assert.equal(data.pageInfo.lastPage, 10);
      }
      /* The 5 requests share ONE identical grid query, so anilistQuery's own
         cache serves it once; only the count paging (perPage 50) is shared by
         the year-count dedup — 3 pages for 120 titles, once. */
      const countFetches = anilistRequests.filter((r) => r.variables.perPage === 50);
      assert.equal(countFetches.length, 3, "one shared count = 3 count fetches, not 5 builds x 3");
      assert.equal(anilistRequests.length, 4, "1 shared grid fetch + 3 shared count fetches");
      resetAniListMock();
    });

    // 33. An AniList failure mid-count must NOT fail the browse request and
    //     must NOT cache a failed/partial count: the grid still renders and
    //     pageInfo falls back to the capped values.
    await test("a count failure falls back to the capped pageInfo and caches nothing", async () => {
      const all = Array.from({ length: 120 }, (_, i) => fakeMedia({ id: 800000 + i, idMal: 800000 + i }));
      mockAniList({ allMedia: all });
      const originalResponder = anilistResponder;
      /* Fail ONLY the count paging (perPage 50) after its first page; the
         grid query (perPage 12) keeps answering so results still render. */
      anilistResponder = async (body) => {
        const variables = (body && body.variables) || {};
        if (variables.perPage === 50 && variables.page >= 2) {
          return jsonResponse({ errors: [{ message: "Upstream boom", status: 500 }] }, 500);
        }
        return originalResponder(body);
      };
      const res = await fetch(`${baseUrl}/api/browse?year=1996`);
      assert.equal(res.status, 200, "a mid-count failure must not 502 the browse request");
      const data = await res.json();
      assert.ok(data.results.length > 0, "grid results still render");
      assert.equal(data.pageInfo.total, 5000, "falls back to the capped total");
      assert.equal(data.pageInfo.lastPage, 416);
      resetAniListMock();

      /* AniList recovers: the same year must now count normally — proof the
         failed count was not cached as a value. */
      mockAniList({ allMedia: all });
      const res2 = await fetch(`${baseUrl}/api/browse?year=1996`);
      assert.equal(res2.status, 200);
      const data2 = await res2.json();
      assert.equal(data2.pageInfo.total, 120, "a recovered count is computed, not served from a bad cache");
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 2 — A-Z LIST (/api/az)
       AniList has no prefix search, so a letter is served from a
       SEARCH_MATCH snapshot filtered server-side by title prefix. The mock
       answers the A-Z snapshot pages with a pool whose titles straddle the
       letter boundary, so the prefix filter is observable.
       ====================================================================== */

    // 34. /api/az letter filtering: only titles whose romaji OR english name
    //     STARTS with the letter are returned, de-duplicated, adult-screened.
    await test("GET /api/az filters a letter by title prefix", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      anilistResponder = async (body) => {
        const vars = body.variables || {};
        /* Pages 1..10, 50 per page. Each page carries the SAME candidate pool
           (the mock's "search" is the letter itself), so a title repeated
           across pages exercises the de-dupe too. */
        const pool = [
          fakeMedia({ id: 900010, idMal: 900010, title: { romaji: "A Certain Magical Index", english: "A Certain Magical Index", native: null } }),
          fakeMedia({ id: 900011, idMal: 900011, title: { romaji: "Attack on Titan", english: "Attack on Titan", native: null } }),
          /* English title starts with A but romaji does not -> still a match. */
          fakeMedia({ id: 900012, idMal: 900012, title: { romaji: "Shingeki no Kyojin", english: "Attack on Titan", native: null } }),
          /* Romaji starts with A but english does not -> still a match. */
          fakeMedia({ id: 900013, idMal: 900013, title: { romaji: "Akame ga Kill", english: null, native: null } }),
          /* Starts with a different letter -> must be dropped. */
          fakeMedia({ id: 900014, idMal: 900014, title: { romaji: "Naruto", english: "Naruto", native: null } }),
          /* An "A" word, not a prefix -> must be dropped. */
          fakeMedia({ id: 900015, idMal: 900015, title: { romaji: "My Hero Academia", english: "My Hero Academia", native: null } }),
          /* Adult title starting with A -> must be dropped. */
          fakeMedia({ id: 900016, idMal: 900016, isAdult: true, title: { romaji: "Adult A", english: "Adult A", native: null } }),
        ];
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { total: pool.length, lastPage: 1 },
              media: pool,
            },
          },
        });
      };

      const res = await fetch(`${baseUrl}/api/az?letter=A`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const ids = data.results.map((t) => t.anilistId).sort();
      assert.deepEqual(ids, [900010, 900011, 900012, 900013], "only prefix matches, de-duplicated and adult-screened");
      assert.equal(data.letter, "A");
      assert.equal(data.pageInfo.total, 4, "total is the filtered snapshot count");
      resetAniListMock();
    });

    // 35. /api/az pagination slices the ONE immutable snapshot: page 2 is the
    //     second 12-title slice, and a page past the end clamps to the last.
    await test("GET /api/az paginates the letter snapshot", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      /* 25 titles, all "B…" -> 3 pages of 12. */
      const pool = Array.from({ length: 25 }, (_, i) =>
        fakeMedia({
          id: 910000 + i,
          idMal: 910000 + i,
          title: { romaji: `B Title ${i}`, english: `B Title ${i}`, native: null },
        })
      );
      anilistResponder = async () =>
        jsonResponse({ data: { Page: { pageInfo: { total: pool.length, lastPage: 1 }, media: pool } } });

      const page1 = await (await fetch(`${baseUrl}/api/az?letter=B&page=1`)).json();
      assert.equal(page1.results.length, 12);
      assert.equal(page1.pageInfo.total, 25);
      assert.equal(page1.pageInfo.lastPage, 3);
      assert.equal(page1.pageInfo.hasNextPage, true);
      assert.equal(page1.results[0].anilistId, 910000);
      assert.equal(page1.results[11].anilistId, 910011);

      const page2 = await (await fetch(`${baseUrl}/api/az?letter=B&page=2`)).json();
      assert.equal(page2.page, 2);
      assert.equal(page2.results[0].anilistId, 910012, "page 2 continues the same snapshot");
      assert.equal(page2.results.length, 12);

      const page3 = await (await fetch(`${baseUrl}/api/az?letter=B&page=3`)).json();
      assert.equal(page3.results.length, 1, "the last page holds the remainder");
      assert.equal(page3.pageInfo.hasNextPage, false);

      /* A page past the end clamps to the last page rather than answering
         an empty page or an error. */
      const page99 = await (await fetch(`${baseUrl}/api/az?letter=B&page=99`)).json();
      assert.equal(page99.page, 3);
      assert.equal(page99.results.length, 1);
      resetAniListMock();
    });

    // 36. The capped flag: a snapshot that fills the 10th fetch page is
    //     partial, so pageInfo.capped is true and the total is a floor.
    await test("GET /api/az flags a capped snapshot and keeps the total a floor", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      /* Every one of the 10 pages comes back FULL (50 rows) -> the fetch cap
         was reached, the pool is partial. */
      anilistResponder = async () =>
        jsonResponse({
          data: {
            Page: {
              pageInfo: { total: 5000, lastPage: 10 },
              media: Array.from({ length: 50 }, (_, i) =>
                fakeMedia({
                  id: 920000 + i,
                  idMal: 920000 + i,
                  title: { romaji: `C Title ${i}`, english: `C Title ${i}`, native: null },
                })
              ),
            },
          },
        });
      const data = await (await fetch(`${baseUrl}/api/az?letter=C`)).json();
      assert.equal(data.pageInfo.capped, true, "a full 10th page means the cap was hit");
      /* The same 50 ids repeat on every one of the 10 pages, so the filtered,
         de-duplicated snapshot holds 50 titles. That is the FLOOR the UI
         labels with a "+" — the true count is larger but unreachable. */
      assert.equal(data.pageInfo.total, 50, "the total is the de-duplicated snapshot count — a floor, not a real count");
      assert.ok(data.results.length <= 12);

      /* A SHORT last page (the snapshot's real end) is not capped. */
      clearAniListCache();
      anilistRequests.length = 0;
      anilistResponder = async (body) => {
        const page = Number((body.variables || {}).page) || 1;
        const media = page === 1
          ? Array.from({ length: 50 }, (_, i) => fakeMedia({ id: 930000 + i, idMal: 930000 + i, title: { romaji: `D ${i}`, english: `D ${i}`, native: null } }))
          : [fakeMedia({ id: 930099, idMal: 930099, title: { romaji: "D last", english: "D last", native: null } })];
        return jsonResponse({ data: { Page: { pageInfo: { total: 5000, lastPage: 10 }, media } } });
      };
      const data2 = await (await fetch(`${baseUrl}/api/az?letter=D`)).json();
      assert.equal(data2.pageInfo.capped, false, "a short final page means the snapshot reached its end");
      resetAniListMock();
    });

    // 37. letter=all is the plain TITLE_ROMAJI browse, and a bad letter is a
    //     400 — never a silent "all".
    await test("GET /api/az letter=all browses A-Z and rejects a bad letter", async () => {
      mockAniList({ mediaList: [fakeMedia({ id: 940001, idMal: 940001, title: { romaji: "All", english: "All", native: null } })] });
      const all = await (await fetch(`${baseUrl}/api/az?letter=all`)).json();
      assert.equal(all.letter, "all");
      assert.ok(anilistRequests[0].query.includes("sort: TITLE_ROMAJI"), "letter=all is the A-Z browse");
      resetAniListMock();

      mockAniList({ mediaList: [fakeMedia()] });
      const bad = await fetch(`${baseUrl}/api/az?letter=AB`);
      assert.equal(bad.status, 400);
      assert.equal((await bad.json()).error, "bad_letter");
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 2 — A-Z FALLBACK (letter "A" search returns nothing on AniList)
       The search snapshot for a single-letter "A" is EMPTY, so the pool falls
       back to TITLE_ROMAJI paging with an early stop past the letter. The
       mock serves the empty SEARCH_MATCH pages AND the TITLE_ROMAJI pages,
       and counts the calls of each kind.
       ====================================================================== */

    // 42. Empty "A" search snapshot -> TITLE_ROMAJI fallback: only A-titles,
    //     paging STOPS after the first B-title page, and the calls are counted.
    await test("GET /api/az letter A falls back to TITLE_ROMAJI paging and stops at B", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let titleRomajiCalls = 0;
      const titleRomajiPages = {
        1: [
          /* Symbol-led romaji sorts before "a" — a candidate, not a match. */
          fakeMedia({ id: 960001, idMal: 960001, title: { romaji: "!Crest of the Stars", english: "!Crest", native: null } }),
          fakeMedia({ id: 960002, idMal: 960002, title: { romaji: "Attack on Titan", english: "Attack on Titan", native: null } }),
          fakeMedia({ id: 960003, idMal: 960003, title: { romaji: "Akame ga Kill!", english: "Akame ga Kill!", native: null } }),
          fakeMedia({ id: 960004, idMal: 960004, title: { romaji: "Another", english: "Another", native: null } }),
        ],
        /* The first B-title ends the scan: nothing after it is fetched. */
        2: [fakeMedia({ id: 960010, idMal: 960010, title: { romaji: "Bleach", english: "Bleach", native: null } })],
      };
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          titleRomajiCalls++;
          const page = Number(body.variables && body.variables.page) || 1;
          const media = titleRomajiPages[page] || [];
          return jsonResponse({ data: { Page: { pageInfo: { total: media.length, lastPage: 1 }, media } } });
        }
        /* SEARCH_MATCH on "A" -> AniList's real behaviour: nothing. */
        return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
      };

      const res = await fetch(`${baseUrl}/api/az?letter=A`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const ids = data.results.map((t) => t.anilistId).sort();
      assert.deepEqual(ids, [960002, 960003, 960004], "only the A-titles are in the fallback snapshot");
      assert.equal(data.pageInfo.total, 3, "total is the filtered fallback count");
      assert.equal(data.pageInfo.capped, false, "the scan stopped before the cap");
      /* 10 empty SEARCH_MATCH pages + 2 TITLE_ROMAJI pages (the B page stops it). */
      assert.equal(anilistRequests.length, 12, "search pages then fallback pages");
      assert.equal(titleRomajiCalls, 2, "paging stopped after the B-title page");
      resetAniListMock();
    });

    // 43. The fallback screens adult titles out too, and 0-9 never falls back.
    await test("GET /api/az fallback screens adult titles and 0-9 never falls back", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let titleRomajiCalls = 0;
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          titleRomajiCalls++;
          const media = [
            fakeMedia({ id: 961001, idMal: 961001, isAdult: true, title: { romaji: "Adult A", english: "Adult A", native: null } }),
            fakeMedia({ id: 961002, idMal: 961002, title: { romaji: "Hentai A", english: "Hentai A", native: null } }),
            fakeMedia({ id: 961003, idMal: 961003, title: { romaji: "Ao Haru Ride", english: "Ao Haru Ride", native: null } }),
          ];
          return jsonResponse({ data: { Page: { pageInfo: { total: media.length, lastPage: 1 }, media } } });
        }
        return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
      };

      const res = await fetch(`${baseUrl}/api/az?letter=A`);
      const data = await res.json();
      assert.deepEqual(data.results.map((t) => t.anilistId), [961003], "adult titles are screened out of the fallback");
      resetAniListMock();

      /* 0-9 has no fallback: an empty search stays empty and no TITLE_ROMAJI
         call is made. */
      clearAniListCache();
      anilistRequests.length = 0;
      titleRomajiCalls = 0;
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          titleRomajiCalls++;
          return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
        }
        return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
      };
      const digits = await (await fetch(`${baseUrl}/api/az?letter=0-9`)).json();
      assert.equal(digits.pageInfo.total, 0);
      assert.equal(titleRomajiCalls, 0, "0-9 never falls back");
      resetAniListMock();
    });

    // 44. The 10-page fallback cap sets capped=true (a floor, same as search).
    await test("GET /api/az fallback flags the 10-page cap", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let titleRomajiCalls = 0;
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          titleRomajiCalls++;
          const page = Number((body.variables || {}).page) || 1;
          /* Every page is FULL (50 rows) and stays inside the letter, so the
             scan runs to the 10-page cap. */
          const media = Array.from({ length: 50 }, (_, i) => {
            const id = 962000 + (page - 1) * 50 + i;
            return fakeMedia({ id, idMal: id, title: { romaji: `A ${page}-${i}`, english: `A ${page}-${i}`, native: null } });
          });
          return jsonResponse({ data: { Page: { pageInfo: { total: 5000, lastPage: 416 }, media } } });
        }
        return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
      };

      const data = await (await fetch(`${baseUrl}/api/az?letter=A`)).json();
      assert.equal(titleRomajiCalls, 10, "the fallback pages to the 10-page cap");
      assert.equal(data.pageInfo.capped, true, "a full 10th page means the cap was hit");
      assert.equal(data.pageInfo.total, 500, "the total is the de-duplicated snapshot floor");
      resetAniListMock();
    });

    // 45. A NON-EMPTY search snapshot never falls back: B keeps its search
    //     results and no TITLE_ROMAJI call is made.
    await test("GET /api/az letter B does not fall back when the search snapshot is non-empty", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      let titleRomajiCalls = 0;
      const pool = Array.from({ length: 22 }, (_, i) =>
        fakeMedia({ id: 963000 + i, idMal: 963000 + i, title: { romaji: `B Title ${i}`, english: `B Title ${i}`, native: null } })
      );
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          titleRomajiCalls++;
          return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
        }
        return jsonResponse({ data: { Page: { pageInfo: { total: pool.length, lastPage: 1 }, media: pool } } });
      };

      const data = await (await fetch(`${baseUrl}/api/az?letter=B`)).json();
      assert.equal(data.pageInfo.total, 22, "B keeps its search snapshot");
      assert.equal(titleRomajiCalls, 0, "no TITLE_ROMAJI paging for a non-empty snapshot");
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 2 — FULL BROWSE FILTERS + NEW SORT KEYS
       ====================================================================== */

    // 38. Score / season / tag / date filters reach AniList as the right
    //     variables, and the four new sort keys map to AniList sorts.
    await test("GET /api/browse maps the Phase 2 filters and sort keys to AniList", async () => {
      const { normalizeBrowseArgs, BROWSE_SORTS } = await import("../src/anilist.js");

      /* Sort keys. */
      assert.equal(BROWSE_SORTS.az, "TITLE_ROMAJI");
      assert.equal(BROWSE_SORTS.name, "TITLE_ROMAJI");
      assert.equal(BROWSE_SORTS.episodes, "EPISODES_DESC");
      assert.equal(BROWSE_SORTS.updated, "UPDATED_ON_DESC");
      assert.equal(BROWSE_SORTS.favourites, "FAVOURITES_DESC");

      /* Normalisation. */
      const args = normalizeBrowseArgs({
        sort: "az",
        tags: "isekai, cgdct ,CGDCT",
        season: "winter",
        minScore: "80",
        maxScore: "95",
        startAfter: "2024-01",
        startBefore: "2024-12-31",
      });
      /* Trimmed and canonicalised (isekai -> Isekai, cgdct -> CGDCT). */
      assert.deepEqual(args.tags, ["Isekai", "CGDCT", "CGDCT"], "tags are trimmed and canonicalised");
      assert.equal(args.season, "WINTER");
      assert.equal(args.minScore, 80);
      assert.equal(args.maxScore, 95);
      assert.equal(args.startAfter, 20240101, "YYYY-MM becomes a FuzzyDateInt");
      assert.equal(args.startBefore, 20241231, "YYYY-MM-DD becomes a FuzzyDateInt");

      /* An inverted score range is swapped, and a bare YYYY bound works. */
      const inverted = normalizeBrowseArgs({ minScore: "90", maxScore: "70" });
      assert.equal(inverted.minScore, 70);
      assert.equal(inverted.maxScore, 90);
      assert.equal(normalizeBrowseArgs({ startAfter: "2020" }).startAfter, 20200101);

      /* The wire query carries every filter. */
      mockAniList({ mediaList: [fakeMedia()] });
      await fetch(`${baseUrl}/api/browse?sort=episodes&tags=Isekai&season=WINTER&minScore=80&maxScore=95&startAfter=2024-01-01&startBefore=2024-12-31`);
      const request = anilistRequests[0];
      assert.ok(request.query.includes("sort: EPISODES_DESC"), "sort=episodes must map to EPISODES_DESC");
      assert.ok(request.query.includes("tag_in: $tag"), "tags must map to tag_in");
      assert.ok(request.query.includes("season: $season"), "season must map to season");
      assert.ok(request.query.includes("averageScore_greater: $minScore"), "minScore must map to averageScore_greater");
      assert.ok(request.query.includes("averageScore_lesser: $maxScore"), "maxScore must map to averageScore_lesser");
      assert.ok(request.query.includes("startDate_greater: $startAfter"), "startAfter must map to startDate_greater");
      assert.ok(request.query.includes("startDate_lesser: $startBefore"), "startBefore must map to startDate_lesser");
      assert.ok(request.query.includes("isAdult: false"), "every query must exclude adult titles");
      assert.deepEqual(request.variables.tag, ["Isekai"]);
      assert.equal(request.variables.season, "WINTER");
      assert.equal(request.variables.minScore, 80);
      assert.equal(request.variables.maxScore, 95);
      assert.equal(request.variables.startAfter, 20240101);
      assert.equal(request.variables.startBefore, 20241231);
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 2 — LIVE DETAIL METADATA
       ====================================================================== */

    // 39. getLiveTitle carries studios, characters, relations and tags from
    //     ONE detail request, and adult relations are screened out.
    await test("GET /api/live/:id returns studios, characters, relations and tags", async () => {
      const detail = fakeMedia({
        id: 159042,
        idMal: 540000,
        title: { romaji: "Reincarnated as a Sword", english: "Reincarnated as a Sword", native: null },
        studios: {
          nodes: [
            { name: "Studio A", isAnimationStudio: true },
            { name: "Studio B", isAnimationStudio: true },
            /* A production (non-animation) studio must be dropped. */
            { name: "Production IG", isAnimationStudio: false },
          ],
        },
        season: "FALL",
        startDate: { year: 2022, month: 10, day: 5 },
        endDate: { year: 2022, month: 12, day: 21 },
        bannerImage: "https://s4.anilist.co/banner.jpg",
        characters: {
          edges: [
            {
              role: "MAIN",
              node: { name: { full: "Fran" }, image: { large: "https://s4.anilist.co/char1.jpg" } },
              voiceActors: [{ name: { full: "Ai Kayano" }, image: { large: "https://s4.anilist.co/va1.jpg" } }],
            },
            {
              role: "SUPPORTING",
              node: { name: { full: "Teacher" }, image: { large: "https://s4.anilist.co/char2.jpg" } },
              voiceActors: [],
            },
          ],
        },
        relations: {
          edges: [
            { relationType: "SEQUEL", node: { id: 540001, idMal: 540001, type: "ANIME", title: { romaji: "Sequel", english: "Sequel" }, coverImage: { large: "https://s4.anilist.co/rel1.jpg" }, format: "TV", status: "NOT_YET_RELEASED" } },
            { relationType: "SIDE_STORY", node: { id: 540002, idMal: 540002, type: "ANIME", title: { romaji: "Side", english: "Side" }, coverImage: { large: "https://s4.anilist.co/rel2.jpg" }, format: "OVA", status: "FINISHED" } },
            /* A manga relation must be dropped. */
            { relationType: "ADAPTATION", node: { id: 540003, idMal: 540003, type: "MANGA", title: { romaji: "Manga", english: "Manga" }, coverImage: { large: "https://s4.anilist.co/rel3.jpg" } } },
            /* An adult relation must be dropped. */
            { relationType: "CHARACTER", node: { id: 540004, idMal: 540004, isAdult: true, type: "ANIME", title: { romaji: "Adult Rel", english: "Adult Rel" }, coverImage: { large: "https://s4.anilist.co/rel4.jpg" } } },
          ],
        },
        tags: [
          { name: "Isekai", rank: 90, isMediaSpoiler: false },
          { name: "Reincarnation", rank: 80, isMediaSpoiler: false },
        ],
      });
      mockAniList({ mediaById: { 159042: detail } });

      const res = await fetch(`${baseUrl}/api/live/159042`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const t = data.title;
      assert.deepEqual(t.studios, ["Studio A", "Studio B"], "animation studios only");
      assert.equal(t.characters.length, 2, "only named characters are kept");
      assert.equal(t.characters[0].name, "Fran");
      assert.equal(t.characters[0].voiceActor.name, "Ai Kayano");
      assert.equal(t.characters[1].voiceActor, null, "no Japanese VA -> null");
      assert.equal(t.season, "FALL");
      assert.deepEqual(t.startDate, { year: 2022, month: 10, day: 5 });
      assert.deepEqual(t.endDate, { year: 2022, month: 12, day: 21 });
      assert.equal(t.banner, "/api/cover?url=https%3A%2F%2Fs4.anilist.co%2Fbanner.jpg", "AniList banner is served same-origin");
      assert.equal(t.tags.length, 2);
      assert.equal(t.tags[0].name, "Isekai");

      const relationIds = t.relations.map((r) => r.anilistId);
      assert.deepEqual(relationIds, [540001, 540002], "only ANIME, non-adult relations");
      assert.equal(t.relations[0].relationType, "SEQUEL");
      assert.equal(t.relations[0].name, "Sequel");
      /* ONE request carries both the shared and the detail-only fields. */
      assert.equal(anilistRequests.length, 1, "studios/characters/relations/tags ride ONE Media query");
      assert.ok(anilistRequests[0].query.includes("characters("));
      assert.ok(anilistRequests[0].query.includes("voiceActors(language: JAPANESE)"));
      assert.ok(anilistRequests[0].query.includes("relations {"));
      assert.ok(anilistRequests[0].query.includes("bannerImage"));
      resetAniListMock();
    });

    // 40. The frontend live-detail helpers format exactly what the page shows.
    await test("live detail helpers format aired ranges, seasons and relations", () => {
      const {
        liveAiredRange,
        liveSeasonLabel,
        liveMoreSeasons,
        liveRelatedAnime,
        liveCharacters,
      } = evalZoroBlock("LIVE_DETAIL_LOGIC", [
        "liveAiredRange",
        "liveSeasonLabel",
        "liveMoreSeasons",
        "liveRelatedAnime",
        "liveCharacters",
      ]);

      assert.equal(liveAiredRange({ year: 2024, month: 1, day: 7 }, { year: 2024, month: 3, day: 31 }), "Jan 7 – Mar 31, 2024");
      assert.equal(liveAiredRange({ year: 2022, month: 10, day: 5 }, null), "Oct 5, 2022 –", "an airing title is open-ended");
      assert.equal(liveAiredRange({ year: 2022, month: 10, day: 5 }, { year: 2022, month: 12, day: 5 }), "Oct 5 – Dec 5, 2022");
      assert.equal(liveAiredRange({ year: 2020, month: 1, day: 1 }, { year: 2021, month: 1, day: 1 }), "Jan 1, 2020 – Jan 1, 2021");
      assert.equal(liveAiredRange(null, null), "");
      assert.equal(liveAiredRange({ year: 2024, month: 13, day: 1 }, null), "", "an invalid date is not rendered");

      assert.equal(liveSeasonLabel("WINTER"), "Winter");
      assert.equal(liveSeasonLabel("fall"), "Fall");
      assert.equal(liveSeasonLabel(null), null);

      const relations = [
        { relationType: "SEQUEL", anilistId: 1 },
        { relationType: "PREQUEL", anilistId: 2 },
        { relationType: "SIDE_STORY", anilistId: 3 },
        { relationType: "ADAPTATION", anilistId: 4 },
        { relationType: "SPIN_OFF", anilistId: 5 },
        { relationType: "SUMMARY", anilistId: 6 },
        { relationType: "CHARACTER", anilistId: 7 },
        { relationType: "OTHER", anilistId: 8 },
        { relationType: "PARENT", anilistId: 9 },
      ];
      assert.deepEqual(liveMoreSeasons(relations).map((r) => r.anilistId), [1, 2], "More Seasons = SEQUEL/PREQUEL only");
      assert.deepEqual(
        liveRelatedAnime(relations).map((r) => r.anilistId),
        [3, 4, 5, 6, 7, 8],
        "Related Anime excludes SEQUEL/PREQUEL and PARENT"
      );
      assert.equal(liveCharacters([1, 2, 3, 4, 5, 6, 7, 8]).length, 6, "the cast grid caps at 6");
    });

    /* ======================================================================
       PHASE 2 — TOP UPCOMING VIEW
       ====================================================================== */

    // 41. The Top Upcoming view (frontend) resolves to status NOT_YET_RELEASED
    //     + sort popular — the Top Airing pattern. The server's /api/browse
    //     view-agnostic filters are covered above; this asserts the view's
    //     own preset logic and the rail URL it drives.
    await test("Top Upcoming view resolves to NOT_YET_RELEASED + popular", async () => {
      /* The rail (index.html) requests exactly this; the browse view's own
         state is asserted from the shipped source, and the nav links are
         asserted across EVERY html page (not just the one JS file). */
      const src = readFileSync(
        fileURLToPath(new URL("../../ani-verse/js/zoro-aizen.js", import.meta.url)),
        "utf8"
      );
      assert.ok(
        src.includes('id: "live-top-upcoming-grid", path: "/api/browse?sort=popular&status=NOT_YET_RELEASED&page=1"'),
        "the home rail must request the Top Upcoming set"
      );
      assert.ok(
        src.includes('viewIsTopAiring ? "RELEASING" : viewIsTopUpcoming ? "NOT_YET_RELEASED" : ""'),
        "the view's status preset must be NOT_YET_RELEASED"
      );
      assert.ok(
        src.includes('sort: explicitSortParam || "trending"'),
        "browse default sort must be trending"
      );
      assert.ok(
        src.includes('href="browse?view=top-upcoming&sort=popular"'),
        "the mobile drawer must link Top Upcoming"
      );

      /* Every page's header nav links Top Upcoming, and the home page carries
         the rail element itself. */
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const pages = ["home.html", "browse.html", "detail.html", "genres.html", "schedule.html", "watch.html", "az-list.html"];
      for (const page of pages) {
        const html = readFileSync(`${pagesDir}/${page}`, "utf8");
        assert.ok(
          html.includes('href="browse?view=top-upcoming">Top Upcoming</a>'),
          `${page} must link Top Upcoming in the header nav`
        );
        assert.ok(
          html.includes('href="az-list">A-Z List</a>'),
          `${page} must link the A-Z List in the header nav`
        );
      }
      const homeHtml = readFileSync(`${pagesDir}/home.html`, "utf8");
      assert.ok(homeHtml.includes('id="live-top-upcoming-grid"'), "home.html must carry the Top Upcoming rail");

      /* The rail's own request reaches the server as the status filter. */
      mockAniList({ mediaList: [fakeMedia({ id: 950001, idMal: 950001, status: "NOT_YET_RELEASED" })] });
      const res = await fetch(`${baseUrl}/api/browse?sort=popular&status=NOT_YET_RELEASED&page=1`);
      assert.equal(res.status, 200);
      const request = anilistRequests[0];
      assert.ok(request.query.includes("status_in: $status"), "the rail's request sends a status filter");
      assert.ok(request.query.includes("sort: POPULARITY_DESC"), "the rail's request sorts by popularity");
      assert.deepEqual(request.variables.status, ["NOT_YET_RELEASED"]);
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 3a — BROWSE PRESETS (subbed / dubbed / type views)
       ====================================================================== */

    // 46. A type view (?view=movie|ona|special|tv) is a FORMAT preset: it must
    //     reach AniList as format_in with the right enum, and subbed must stay
    //     the whole catalog (no format filter).
    await test("GET /api/browse type views map to the right format args", async () => {
      for (const [view, format] of [["movie", "MOVIE"], ["ona", "ONA"], ["special", "SPECIAL"], ["tv", "TV"]]) {
        mockAniList({ mediaList: [fakeMedia()] });
        const res = await fetch(`${baseUrl}/api/browse?view=${view}`);
        assert.equal(res.status, 200);
        const q = anilistRequests[0];
        assert.ok(q.query.includes("format_in: $format"), `${view} must send a format filter`);
        assert.deepEqual(q.variables.format, [format], `${view} must map to ${format}`);
        assert.ok(q.query.includes("isAdult: false"), "every query must exclude adult titles");
        resetAniListMock();
      }

      /* all and legacy subbed = full catalog (trending default, explicit sort=popular still works). */
      for (const v of ["all", "subbed"]) {
        mockAniList({ mediaList: [fakeMedia()] });
        const allRes = await fetch(`${baseUrl}/api/browse?view=${v}`);
        assert.equal(allRes.status, 200);
        const allJson = await allRes.json();
        assert.equal(allJson.view, "all", `view=${v} returns view:"all"`);
        assert.ok(
          !anilistRequests[0].query.includes("format_in:"),
          `view=${v} sets no format filter`
        );
        assert.ok(
          !anilistRequests[0].query.includes("status_in:"),
          `view=${v} sets no status preset`
        );
        assert.ok(
          anilistRequests[0].query.includes("sort: TRENDING_DESC"),
          `view=${v} defaults to trending sort`
        );
        resetAniListMock();
      }
      mockAniList({ mediaList: [fakeMedia()] });
      const popAllRes = await fetch(`${baseUrl}/api/browse?view=all&sort=popular`);
      assert.equal(popAllRes.status, 200);
      assert.ok(
        anilistRequests[0].query.includes("sort: POPULARITY_DESC"),
        "explicit sort=popular still sorts by popularity"
      );
      resetAniListMock();
    });

    // 47. The DUBBED shelf is catalog-only: live titles have NO dub data, so
    //     they must never be listed, and the route must not even ask AniList.
    await test("GET /api/browse?view=dubbed lists only catalog titles with a verified dub and paginates perPage", async () => {
      const ins = db.prepare(
        "INSERT INTO dub_checks (title_slug, ep_num, available, reason, checked_at) VALUES (?, ?, 1, 'probe', datetime('now'))"
      );
      ins.run("second-wind", 1);
      ins.run("second-wind", 2);
      ins.run("ronin-of-the-neon-ward", 1);
      try {
        /* AniList is mocked with a live title that happens to be a catalog
           twin: it must NOT leak into the dubbed shelf as a live row. */
        mockAniList({
          mediaList: [
            fakeMedia({
              id: 151807, idMal: 52299,
              title: { romaji: "Solo Leveling", english: "Solo Leveling", native: null },
            }),
          ],
        });
        const res = await fetch(`${baseUrl}/api/browse?view=dubbed`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(data.view, "dubbed");
        assert.deepEqual(
          data.results.map((t) => t.slug).sort(),
          ["ronin-of-the-neon-ward", "second-wind"],
          "only catalog titles with a verified dub are listed"
        );
        assert.ok(
          data.results.every((t) => t.slug && t.dubCount > 0),
          "every dubbed row is a catalog title carrying its probe-backed dub count"
        );
        assert.equal(
          data.results.some((t) => t.live === true),
          false,
          "no live AniList title may appear in the dubbed shelf"
        );
        assert.equal(data.pageInfo.total, 2, "the real total is the verified-dub catalog count");
        assert.equal(data.pageInfo.perPage, 12, "default dubbed perPage is 12");
        assert.equal(anilistRequests.length, 0, "the dubbed shelf never asks AniList (no live dub data exists)");

        const page1Res = await fetch(`${baseUrl}/api/browse?view=dubbed&perPage=1&page=1`);
        assert.equal(page1Res.status, 200);
        const page1 = await page1Res.json();
        assert.equal(page1.results.length, 1, "perPage=1 returns 1 result on page 1");
        assert.deepEqual(page1.pageInfo, {
          total: 2,
          currentPage: 1,
          lastPage: 2,
          hasNextPage: true,
          perPage: 1,
        });

        const page2Res = await fetch(`${baseUrl}/api/browse?view=dubbed&perPage=1&page=2`);
        assert.equal(page2Res.status, 200);
        const page2 = await page2Res.json();
        assert.equal(page2.results.length, 1, "perPage=1 returns 1 result on page 2");
        assert.deepEqual(page2.pageInfo, {
          total: 2,
          currentPage: 2,
          lastPage: 2,
          hasNextPage: false,
          perPage: 1,
        });
        assert.deepEqual(
          [page1.results[0].slug, page2.results[0].slug].sort(),
          ["ronin-of-the-neon-ward", "second-wind"],
          "dubbed pagination steps across distinct verified catalog rows"
        );

        const clampRes = await fetch(`${baseUrl}/api/browse?view=dubbed&perPage=100`);
        assert.equal(clampRes.status, 200);
        const clamped = await clampRes.json();
        assert.equal(clamped.pageInfo.perPage, 50, "dubbed perPage clamps upper bound to 50");
        resetAniListMock();
      } finally {
        db.prepare("DELETE FROM dub_checks WHERE title_slug IN ('second-wind', 'ronin-of-the-neon-ward')").run();
      }
    });

    /* ======================================================================
       PHASE 3a — FULL GENRE LIST (GenreCollection, 24 h cache)
       ====================================================================== */

    // 48. /api/genres answers with AniList's own genre list, cached, without
    //     misleading seed catalog counts.
    await test("GET /api/genres returns the full AniList genre list (cached 24h) without seed counts", async () => {
      const genres = [
        "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror",
        "Mahou Shoujo", "Mecha", "Music", "Mystery", "Psychological", "Romance",
        "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
      ];
      mockAniList({
        routes: [
          {
            test: (body) => String(body.query || "").includes("GenreCollection"),
            answer: () => jsonResponse({ data: { GenreCollection: genres } }),
          },
        ],
      });
      const res = await fetch(`${baseUrl}/api/genres`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(Array.isArray(data.allGenres), "allGenres is an array");
      assert.ok(data.allGenres.includes("Psychological"), "the list goes beyond the old hardcoded 17");
      assert.ok(data.allGenres.includes("Action"), "the existing 17 still work");
      assert.equal(data.counts, undefined, "seed catalog counts are omitted");
      assert.equal(data.totalTitles, undefined, "seed catalog totalTitles is omitted");
      const afterFirst = anilistRequests.length;
      assert.equal(afterFirst, 1, "one GenreCollection query");
      const res2 = await fetch(`${baseUrl}/api/genres`);
      const data2 = await res2.json();
      assert.deepEqual(data2.allGenres, data.allGenres);
      assert.equal(anilistRequests.length, afterFirst, "the genre list is cached (no second fetch)");
      resetAniListMock();

      const zoroSrc = readFileSync(ZORO_JS_PATH, "utf8");
      const genresStart = zoroSrc.indexOf("async function initGenresPage()");
      const genresEnd = zoroSrc.indexOf("let activeEpisode = 1;");
      assert.ok(genresStart >= 0 && genresEnd > genresStart, "initGenresPage block located");
      const genresBlock = zoroSrc.slice(genresStart, genresEnd);
      assert.ok(!genresBlock.includes("genre-card-count"), "genres UI must not render misleading title counts");
      assert.ok(genresBlock.includes("genre-shelf-card") && genresBlock.includes("browse?genre="), "genres UI still renders genre cards and links");
    });

    /* ======================================================================
       PHASE 3a — TOP 10 TABS (perPage 10, honest sorts)
       ====================================================================== */

    // 49. The Home Top 10 tabs read /api/browse with perPage=10 and the exact
    //     sort each tab names (Trending / Most Popular / Top Rated).
    await test("GET /api/browse?perPage=10 returns 10 items with the tab's sort", async () => {
      const all = Array.from({ length: 14 }, (_, i) =>
        fakeMedia({ id: 970000 + i, idMal: 970000 + i, title: { romaji: `Top ${i}`, english: `Top ${i}`, native: null } })
      );
      for (const [sort, expected] of [["trending", "TRENDING_DESC"], ["popular", "POPULARITY_DESC"], ["top", "SCORE_DESC"]]) {
        mockAniList({ allMedia: all });
        const res = await fetch(`${baseUrl}/api/browse?sort=${sort}&perPage=10`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.results.length, 10, `${sort} returns exactly 10 items`);
        assert.equal(anilistRequests[0].variables.perPage, 10, `${sort} asks AniList for 10 per page`);
        assert.ok(anilistRequests[0].query.includes(`sort: ${expected}`), `${sort} maps to ${expected}`);
        resetAniListMock();
      }
      /* The default page size is unchanged (12) for every other grid. */
      mockAniList({ mediaList: [fakeMedia()] });
      await fetch(`${baseUrl}/api/browse?sort=trending`);
      assert.equal(anilistRequests[0].variables.perPage, 12, "the default page size stays 12");
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 3a — RECOMMENDATIONS (adult-screened, detail payload)
       ====================================================================== */

    // 50. Recommendations ride the ONE detail query and go through the same
    //     adult screen as every other title.
    await test("GET /api/live/:id returns adult-screened recommendations", async () => {
      const detail = fakeMedia({
        id: 159043,
        idMal: 540100,
        title: { romaji: "Rec Test", english: "Rec Test", native: null },
        recommendations: {
          nodes: [
            { rating: 90, mediaRecommendation: { id: 540101, idMal: 540101, isAdult: false, title: { romaji: "Good Rec", english: "Good Rec" }, coverImage: { large: "https://s4.anilist.co/rec1.jpg" }, averageScore: 80, format: "TV" } },
            { rating: 70, mediaRecommendation: { id: 540102, idMal: 540102, isAdult: true, title: { romaji: "Adult Rec", english: "Adult Rec" }, coverImage: { large: "https://s4.anilist.co/rec2.jpg" }, averageScore: 60, format: "OVA" } },
            { rating: 60, mediaRecommendation: { id: 540103, idMal: 540103, title: { romaji: "Hentai Rec", english: "Hentai Rec" }, coverImage: { large: "https://s4.anilist.co/rec3.jpg" }, averageScore: 50, format: "OVA" } },
            { rating: 50, mediaRecommendation: null },
            { rating: 40, mediaRecommendation: { id: 159043, idMal: 540100, isAdult: false, title: { romaji: "Self Rec", english: "Self Rec" }, coverImage: { large: null }, averageScore: 70, format: "TV" } },
          ],
        },
      });
      mockAniList({ mediaById: { 159043: detail } });
      const res = await fetch(`${baseUrl}/api/live/159043`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const recs = data.title.recommendations;
      assert.equal(recs.length, 1, "only the clean, non-self recommendation survives");
      assert.equal(recs[0].anilistId, 540101);
      assert.equal(recs[0].name, "Good Rec");
      assert.equal(recs[0].cover, "/api/cover?url=https%3A%2F%2Fs4.anilist.co%2Frec1.jpg", "AniList covers are same-origin");
      assert.equal(recs[0].rating, 90, "the real edge rating is carried");
      assert.equal(anilistRequests.length, 1, "recommendations ride the ONE detail query");
      assert.ok(anilistRequests[0].query.includes("recommendations(perPage: 12)"), "the detail query asks for recommendations");
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 3a — SMOKE-CHECK FIXES (2026-11-21)
       ====================================================================== */

    // 51. (6a) Distinct titles must get distinct poster URLs. The live grid
    //     already proxies each cover; the bug was the catalog fallback that
    //     gave every slugless-art card the SAME placeholder.
    await test("Phase 3a fix: distinct titles get distinct poster URLs", async () => {
      const all = Array.from({ length: 10 }, (_, i) =>
        fakeMedia({
          id: 980000 + i,
          idMal: 980000 + i,
          title: { romaji: `Poster ${i}`, english: `Poster ${i}`, native: null },
          coverImage: { large: `https://s4.anilist.co/poster-${i}.jpg` },
        })
      );
      mockAniList({ allMedia: all });
      const res = await fetch(`${baseUrl}/api/browse?sort=trending&perPage=10`);
      assert.equal(res.status, 200);
      const data = await res.json();
      const covers = data.results.map((t) => t.cover);
      assert.equal(covers.length, 10);
      assert.equal(new Set(covers).size, covers.length, "no two titles may share a poster URL");
      assert.ok(covers.every((c) => c.startsWith("/api/cover?url=")), "live posters are same-origin proxied");
      resetAniListMock();

      /* The frontend fallback: a catalog row with NO art resolves to its OWN
         shipped cover, never to the one shared placeholder. */
      const { coverOf, bannerOf } = evalZoroBlock("POSTER_LOGIC", ["coverOf", "bannerOf"]);
      const a = coverOf({ slug: "ronin-of-the-neon-ward" });
      const b = coverOf({ slug: "second-wind" });
      assert.equal(a, "/img/covers/ronin-of-the-neon-ward.jpg", "the catalog title's own cover");
      assert.equal(b, "/img/covers/second-wind.jpg");
      assert.notEqual(a, b, "distinct titles get distinct posters");
      assert.equal(
        coverOf({ slug: "x", cover: "https://cdn.test/known.jpg" }),
        "https://cdn.test/known.jpg",
        "a cover the API DID supply always wins"
      );
      assert.equal(bannerOf({ slug: "ronin-of-the-neon-ward" }), "/img/banners/ronin-of-the-neon-ward.jpg");
      assert.equal(coverOf(null), "/img/banner.jpg", "a title with no slug still degrades to the placeholder");
    });

    // 52. (6b) A catalog twin surfaces for its OWN title query: searching
    //     "Solo Leveling" must show Season 1, not only S2 + the movies.
    await test("Phase 3a fix: the Solo Leveling catalog twin surfaces in the grid", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({ id: 151807, idMal: 52299, title: { romaji: "Solo Leveling", english: "Solo Leveling", native: null } }),
          fakeMedia({ id: 176496, idMal: 58567, title: { romaji: "Solo Leveling Season 2", english: "Solo Leveling Season 2", native: null } }),
          fakeMedia({ id: 184694, idMal: 59841, title: { romaji: "Solo Leveling -ReAwakening-", english: "Solo Leveling -ReAwakening-", native: null } }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/search?q=Solo Leveling`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.local.some((t) => t.slug === "second-wind"), "the curated card still leads");
      const s1 = data.results.find((t) => t.malId === 52299);
      assert.ok(s1, "Season 1 must appear in the results grid for its own title query");
      assert.equal(s1.catalogSlug, "second-wind");
      assert.ok(data.results.some((t) => t.malId === 58567), "Season 2 is still listed");
      assert.equal(data.pageInfo.total, 3, "the grid total counts the twin");
      resetAniListMock();
    });

    // 53. (6c) The A-Z fallback keeps its romaji-OR-english prefix invariant.
    //     "My Father's Room" is a CORRECT A entry because its romaji is
    //     "Abeojiuibang"; a title whose NEITHER title starts with A is not.
    await test("GET /api/az fallback keeps the romaji-or-english prefix invariant", async () => {
      clearAniListCache();
      anilistRequests.length = 0;
      anilistResponder = async (body) => {
        const query = String(body.query || "");
        if (/sort: TITLE_ROMAJI/.test(query)) {
          const page = Number((body.variables || {}).page) || 1;
          const media = page === 1
            ? [
                /* English does not start with A, romaji does -> a legit A. */
                fakeMedia({ id: 990001, idMal: 990001, title: { romaji: "Abeojiuibang", english: "My Father's Room", native: "아버지의 방" } }),
                /* Neither title starts with A -> must be dropped. */
                fakeMedia({ id: 990002, idMal: 990002, title: { romaji: "My Father's Room 2", english: "My Father's Room 2", native: null } }),
                /* An "A" word, not a prefix -> must be dropped. */
                fakeMedia({ id: 990003, idMal: 990003, title: { romaji: "My Hero Academia", english: "My Hero Academia", native: null } }),
              ]
            : [fakeMedia({ id: 990010, idMal: 990010, title: { romaji: "Bleach", english: "Bleach", native: null } })];
          return jsonResponse({ data: { Page: { pageInfo: { total: media.length, lastPage: 1 }, media } } });
        }
        return jsonResponse({ data: { Page: { pageInfo: { total: 0, lastPage: 1 }, media: [] } } });
      };

      const res = await fetch(`${baseUrl}/api/az?letter=A`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.results.map((t) => t.anilistId), [990001], "only the romaji-A title is an A entry");
      for (const t of data.results) {
        const names = [t.romajiTitle, t.englishTitle].filter(Boolean).map((s) => String(s).toLowerCase());
        assert.ok(
          names.some((s) => s.startsWith("a")),
          `every fallback item's romaji OR english must start with the letter (got ${names.join(" / ")})`
        );
      }
      resetAniListMock();
    });

    /* ======================================================================
       PHASE 3b — GUEST COMMENTS, XSS HARDENING, RATE LIMITS, AUTO-NEXT
       ====================================================================== */

    // 54. Guest comments post without an account; XSS payloads in the name and
    //     body are served HTML-escaped, and the client decode yields inert text.
    await test("Phase 3b: guest comment posts and XSS payloads render escaped", async () => {
      const ip = "203.0.113.10";
      const payloadName = "<script>alert(1)</script>";
      const payloadText = "<img src=x onerror=alert(1)>";

      const post = await postJson("/api/comments/kagerou-protocol/7", { name: payloadName, content: payloadText }, ip);
      assert.equal(post.status, 201);
      const posted = await post.json();
      assert.equal(posted.ok, true);
      assert.equal(posted.comment.is_guest, true);
      assert.ok(!/<script>/i.test(JSON.stringify(posted)), "the POST response carries no raw <script> tag");
      assert.ok(posted.comment.content.includes("&lt;img"), "the POST response body is HTML-escaped");

      const res = await fetch(`${baseUrl}/api/comments/kagerou-protocol/7`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      const data = JSON.parse(raw);
      const mine = data.comments.find((c) => c.id === posted.comment.id);
      assert.ok(mine, "the guest comment is served");
      assert.equal(mine.is_guest, true);
      assert.ok(mine.user_name.includes("&lt;script&gt;"), "the guest name is escaped");
      assert.ok(mine.content.includes("&lt;img"), "the guest content is escaped");
      assert.ok(!/<script>/i.test(raw), "served comments contain no <script> tag");
      assert.ok(!/<img\b/i.test(raw), "served comments contain no raw <img> tag");

      /* The browser decodes the five entities and inserts with textContent,
         so the payload comes back as the literal text the poster typed. */
      const { decodeHtml, buildCommentNode } = evalZoroBlock("COMMENT_TEXT_LOGIC", ["decodeHtml", "buildCommentNode"]);
      assert.equal(decodeHtml(mine.user_name), payloadName);
      assert.equal(decodeHtml(mine.content), payloadText);
      assert.equal(decodeHtml("Tom &amp; Jerry &lt;3"), "Tom & Jerry <3");

      /* Render the served comment against a minimal fake DOM: the result must
         be text nodes only — no SCRIPT or IMG element anywhere. This is the
         client's real render path (textContent, never innerHTML). */
      class FakeNode {
        constructor(tag) {
          this.tagName = String(tag).toUpperCase();
          this.children = [];
          this.attributes = {};
          this.style = {};
          this._text = "";
        }
        set textContent(v) { this._text = String(v); }
        get textContent() { return this._text; }
        set className(v) { this.attributes.class = v; }
        get className() { return this.attributes.class; }
        appendChild(c) { this.children.push(c); return c; }
      }
      const realDocument = globalThis.document;
      globalThis.document = { createElement: (tag) => new FakeNode(tag) };
      let rendered;
      try {
        rendered = buildCommentNode(mine);
      } finally {
        globalThis.document = realDocument;
      }
      const all = [];
      const walk = (n) => { all.push(n); n.children.forEach(walk); };
      walk(rendered);
      assert.ok(
        !all.some((n) => n.tagName === "SCRIPT" || n.tagName === "IMG"),
        "the rendered comment contains no SCRIPT or IMG element"
      );
      const textEl = rendered.children[1].children[1];
      assert.equal(textEl.tagName, "DIV");
      assert.equal(textEl.textContent, payloadText, "the body is inert text");
      assert.equal(rendered.children[1].children[0].children[0].textContent, payloadName, "the name is inert text");
    });

    // 55. Guest validation: name required (<=40), body <= 1000.
    await test("Phase 3b: guest comment validation (name required, length caps)", async () => {
      const noName = await postJson("/api/comments/kagerou-protocol/7", { content: "no name here" }, "203.0.113.30");
      assert.equal(noName.status, 400);
      const longName = await postJson("/api/comments/kagerou-protocol/7", { name: "x".repeat(41), content: "hi" }, "203.0.113.31");
      assert.equal(longName.status, 400);
      const longText = await postJson("/api/comments/kagerou-protocol/7", { name: "Ok", content: "x".repeat(1001) }, "203.0.113.32");
      assert.equal(longText.status, 400);
      const ok = await postJson("/api/comments/kagerou-protocol/7", { name: "Ok", content: "A valid guest comment" }, "203.0.113.33");
      assert.equal(ok.status, 201);
    });

    // 56. Guest comment rate limit: 1 per IP per 30s; another IP is unaffected.
    await test("Library: last resumable episode per title, completed history retained, and status edits preserve privacy", async () => {
      const reg = await postJson("/api/auth/register", {
        email: "library-regression@example.com", password: "test-password123", name: "Library Reader",
      }, "198.51.100.185");
      assert.equal(reg.status, 201);
      const Cookie = reg.headers.get("set-cookie").split(";")[0];
      const slug = "ronin-of-the-neon-ward";
      const post = (path, body) => fetch(baseUrl + path, {
        method: "POST", headers: { Cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const get = async (path) => (await fetch(baseUrl + path, { headers: { Cookie } })).json();
      const progress = (episode, positionSec) =>
        post("/api/progress", { slug, episode, positionSec, durationSec: 1440 });
      assert.equal((await progress(1, 90)).status, 200);
      assert.equal((await progress(2, 100)).status, 200);
      assert.deepEqual((await get("/api/progress/continue")).items.map((i) => i.episodeNum), [2]);
      assert.equal((await get("/api/auth/me")).stats.continueCount, 1);
      assert.equal((await progress(2, 1320)).status, 200);
      assert.deepEqual((await get("/api/progress/continue")).items, []);
      assert.equal((await get("/api/auth/me")).stats.continueCount, 0);
      assert.ok((await get("/api/history")).history.some((h) => h.episode_num === 2 && h.completed));
      const path = `/api/watchlist/${slug}`;
      assert.equal((await post(path, { status: "watching", isPublic: false })).status, 200);
      const changed = await (await post(path, { status: "completed" })).json();
      assert.equal(changed.entry.isPublic, false);
      const saved = (await get("/api/watchlist?status=completed")).items;
      assert.equal(saved[0].slug, slug);
      assert.equal(saved[0].isPublic, false);
      assert.equal(typeof saved[0].dubCount, "number");
    });

    // 54b. Continue Watching is one card per title identity, not per slug:
    //      the same show reachable through a second catalog row must not
    //      produce a duplicate Frieren Ep 1-style card alongside the real one.
    await test("Continue Watching collapses duplicate title identities", async () => {
      const stamp = Date.now();
      const reg = await postJson("/api/auth/register", {
        email: `continue-dedupe-${stamp}@example.com`,
        password: "test-password123",
        name: "Dedupe Reader",
      }, "198.51.100.211");
      assert.equal(reg.status, 201);
      const Cookie = reg.headers.get("set-cookie").split(";")[0];
      const post = (path, body) => fetch(baseUrl + path, {
        method: "POST", headers: { Cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const get = async (path) => (await fetch(baseUrl + path, { headers: { Cookie } })).json();

      /* A second catalog row for the same AniList/MAL identity (the way a
         duplicate import or alias shows up). */
      const aliasSlug = `ronin-dupe-ward-${stamp}`;
      db.prepare(`
        INSERT INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
        VALUES (?, ?, 'Series', 2025, 12, 24, 21, 21, ?)
      `).run(aliasSlug, "Ronin Duplicate Ward", new Date().toISOString());

      const progress = (slug, episode, positionSec) =>
        post("/api/progress", { slug, episode, positionSec, durationSec: 1440 });

      assert.equal((await progress("ronin-of-the-neon-ward", 2, 600)).status, 200);
      assert.equal((await progress(aliasSlug, 1, 300)).status, 200);
      /* The canonical title's newest episode must be the single card. */
      assert.equal((await progress("ronin-of-the-neon-ward", 3, 900)).status, 200);

      const data = await get("/api/progress/continue");
      assert.equal(data.items.length, 1, "duplicate identity must not produce a second card");
      assert.equal(data.items[0].episodeNum, 3);
      assert.equal(data.items[0].slug, "ronin-of-the-neon-ward");
      assert.equal((await get("/api/auth/me")).stats.continueCount, 1);

      db.prepare("DELETE FROM watch_progress WHERE title_slug = ?").run(aliasSlug);
      db.prepare("DELETE FROM titles WHERE slug = ?").run(aliasSlug);
    });

    await test("Phase 3b: guest comment rate limit (1 / 30s / IP)", async () => {
      const ip = "203.0.113.40";
      const first = await postJson("/api/comments/kagerou-protocol/7", { name: "Rate", content: "first" }, ip);
      assert.equal(first.status, 201);
      const second = await postJson("/api/comments/kagerou-protocol/7", { name: "Rate", content: "second" }, ip);
      assert.equal(second.status, 429);
      const body = await second.json();
      assert.equal(body.error.code, "RATE_LIMITED");
      assert.ok(/too quickly/i.test(body.error.message));
      assert.ok(second.headers.get("retry-after") != null, "the 429 carries Retry-After");
      const other = await postJson("/api/comments/kagerou-protocol/7", { name: "Rate", content: "other ip" }, "203.0.113.41");
      assert.equal(other.status, 201, "a different IP is unaffected");
    });

    // 57. Signed-in comments keep working exactly as before (no guest name).
    await test("Phase 3b: signed-in comments still post without a guest name", async () => {
      const reg = await postJson("/api/auth/register", {
        email: `signed-${Date.now()}@example.com`,
        password: "password123",
        name: "Signed In",
      }, "198.51.100.40");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];
      assert.ok(cookie, "register sets a session cookie");
      const post = await fetch(`${baseUrl}/api/comments/kagerou-protocol/7`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ content: "Signed in and still commenting" }),
      });
      assert.equal(post.status, 201);
      const data = await post.json();
      assert.equal(data.comment.is_guest, false);
      assert.equal(data.comment.user_name, "Signed In");
    });

    // 58. Login rate limit: 5 / 15 min per IP, 6th -> 429, another IP unaffected.
    await test("Phase 3b: login rate limit (6th attempt 429 + IP isolation)", async () => {
      const email = "demo@aniflick.org";
      const ip = "198.51.100.10";
      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/login", { email, password: "wrong-password" }, ip);
        assert.equal(r.status, 401, `attempt ${i + 1} must be a normal rejection`);
      }
      const sixth = await postJson("/api/auth/login", { email, password: "wrong-password" }, ip);
      assert.equal(sixth.status, 429, "the 6th rapid attempt is throttled");
      const body = await sixth.json();
      assert.equal(body.error.code, "RATE_LIMITED");
      assert.ok(/too many sign-in attempts/i.test(body.error.message));
      assert.ok(sixth.headers.get("retry-after") != null, "the 429 carries Retry-After");

      const otherIp = await postJson(
        "/api/auth/login",
        { email: `ghost-${Date.now()}@example.com`, password: "wrong" },
        "198.51.100.11"
      );
      assert.equal(otherIp.status, 401, "a different IP is unaffected");

      /* The per-ACCOUNT bucket follows the account to a new address: the same
         account is locked from a different IP too (whichever limit hits
         first). */
      const sameAccountOtherIp = await postJson(
        "/api/auth/login",
        { email, password: "wrong-password" },
        "198.51.100.12"
      );
      assert.equal(sameAccountOtherIp.status, 429, "the per-account limit follows the account across IPs");
    });

    // 59. A successful login resets the PER-ACCOUNT counter (a fresh account
    //     starts at 0; 4 wrong, one success, then 5 more wrong are allowed and
    //     only the 6th trips).
    await test("Phase 3b: a successful login resets the per-account counter", async () => {
      const email = `reset-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Reset User" }, "198.51.100.50");
      assert.equal(reg.status, 201);

      for (let i = 0; i < 4; i++) {
        const r = await postJson("/api/auth/login", { email, password: "wrong" }, "198.51.100.50");
        assert.equal(r.status, 401, `attempt ${i + 1} must be a normal rejection`);
      }
      const ok = await postJson("/api/auth/login", { email, password: "password123" }, "198.51.100.51");
      assert.equal(ok.status, 200, "a correct password succeeds");

      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/login", { email, password: "wrong" }, "198.51.100.52");
        assert.equal(r.status, 401, `after the reset, attempt ${i + 1} must be allowed`);
      }
      const afterReset = await postJson("/api/auth/login", { email, password: "wrong" }, "198.51.100.53");
      assert.equal(afterReset.status, 429, "the 6th attempt after a reset trips the per-account limit");
    });

    // 60. Register rate limit: 5 / hour per IP, 6th -> 429, another IP fine.
    await test("Phase 3b: register rate limit (6th attempt 429)", async () => {
      const ip = "198.51.100.20";
      const stamp = Date.now();
      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/register", {
          email: `rl-${stamp}-${i}@example.com`,
          password: "password123",
          name: "Rate Limit",
        }, ip);
        assert.equal(r.status, 201, `register ${i + 1} must succeed`);
      }
      const sixth = await postJson("/api/auth/register", {
        email: `rl-${stamp}-6@example.com`,
        password: "password123",
        name: "Rate Limit",
      }, ip);
      assert.equal(sixth.status, 429, "the 6th rapid register is throttled");
      assert.equal((await sixth.json()).error.code, "RATE_LIMITED");

      const other = await postJson("/api/auth/register", {
        email: `rl-${stamp}-other@example.com`,
        password: "password123",
        name: "Rate Limit",
      }, "198.51.100.21");
      assert.equal(other.status, 201, "a different IP is unaffected");
    });

    // 61. Auto-next decision: Zoko `ended` / MegaPlay `complete` advance, the
    //     last episode shows the completed state, the backup never auto-nexts,
    //     and an unknown episode count never invents a next episode.
    await test("Phase 3b: auto-next cases (next / completed / backup / unknown)", async () => {
      const { autoNextAction } = evalZoroBlock("AUTONEXT_LOGIC", ["autoNextAction"]);

      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 3, totalEps: 12, autonext: true }),
        { action: "next", nextEp: 4 },
        "Zoko ended on ep 3 of 12 loads ep 4"
      );
      assert.deepEqual(
        autoNextAction({ server: "megaplay", currentEp: 3, totalEps: 12, autonext: true }),
        { action: "next", nextEp: 4 },
        "MegaPlay complete on ep 3 of 12 loads ep 4"
      );
      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 12, totalEps: 12, autonext: true }),
        { action: "completed" },
        "the last episode reports completed (no next)"
      );
      assert.deepEqual(
        autoNextAction({ server: "megaplay", currentEp: 12, totalEps: 12, autonext: true }),
        { action: "completed" },
        "the last episode reports completed on MegaPlay too"
      );
      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 3, totalEps: 12, autonext: false }),
        { action: "none" },
        "auto-next off never advances"
      );
      assert.deepEqual(
        autoNextAction({ server: "backup", currentEp: 3, totalEps: 12, autonext: true }),
        { action: "none" },
        "the backup player has no ended event, so it never auto-nexts"
      );
      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 1, totalEps: 0, autonext: true }),
        { action: "none" },
        "an unknown episode count must not invent a next episode"
      );
      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 12, totalEps: 12, autonext: true, continuation: { live: 142838, name: "SPY x FAMILY Cour 2" } }),
        { action: "continue", live: 142838, name: "SPY x FAMILY Cour 2" },
        "the last episode of a split-cour title continues into the follow-on"
      );
      assert.deepEqual(
        autoNextAction({ server: "zoko", currentEp: 12, totalEps: 12, autonext: false, continuation: { live: 142838, name: "SPY x FAMILY Cour 2" } }),
        { action: "none" },
        "auto-next off never continues either"
      );

      /* Both real end-of-episode handlers must go through the shared decision
         (the backup branch has no such path). */
      const src = readFileSync(ZORO_JS_PATH, "utf8");
      const decisionCalls = src.match(/autoNextAction\(/g) || [];
      assert.equal(decisionCalls.length, 3, "one definition + the Zoko and MegaPlay handlers");
      assert.ok(src.includes('server: "zoko"'), "the Zoko ended handler uses the shared decision");
      assert.ok(src.includes('server: "megaplay"'), "the MegaPlay complete handler uses the shared decision");
    });

    // 62. MAL-id overrides: a live title whose AniList idMal is null is served
    //     its server-side override (so the site can build a real player URL),
    //     while a real AniList idMal always wins.
    await test("MAL overrides fill a null idMal and never override a real one", async () => {
      const { MAL_ID_OVERRIDES, malIdOverride } = await import("../src/mal-overrides.js");
      const { mediaView } = await import("../src/anilist.js");
      assert.equal(malIdOverride(149939), 210);
      assert.equal(malIdOverride(206425), 56885);
      assert.equal(malIdOverride(2627), 2627);
      assert.equal(malIdOverride(204221), 35593);
      assert.equal(malIdOverride(999999), null, "an unknown id has no override");

      /* A null idMal gets the override. */
      const ranma = mediaView(fakeMedia({
        id: 149939, idMal: null,
        title: { romaji: "Ranma 1/2: Nettou-hen", english: "Ranma ½ (1989)", native: null },
        format: "TV", episodes: 143,
      }));
      assert.equal(ranma.anilistId, 149939);
      assert.equal(ranma.malId, 210, "Ranma's null idMal is filled from the override map");

      /* A REAL idMal is never replaced, even for an id in the override map. */
      const real = mediaView(fakeMedia({ id: 149939, idMal: 210 }));
      assert.equal(real.malId, 210);
      const other = mediaView(fakeMedia({ id: 149939, idMal: 777777 }));
      assert.equal(other.malId, 777777, "a real AniList idMal always wins over the override");
    });

    // 63. /api/live serves the override to the site: Ranma ½ (anilistId 149939)
    //     comes back with malId 210, so every surface can build a real stream.
    await test("GET /api/live/:id serves the MAL override for a null-idMal title", async () => {
      mockAniList({
        mediaById: {
          149939: fakeMedia({
            id: 149939, idMal: null,
            title: { romaji: "Ranma 1/2: Nettou-hen", english: "Ranma ½ (1989)", native: "らんま1/2 熱闘編" },
            format: "TV", episodes: 143, status: "FINISHED", startDate: { year: 1989, month: 10, day: 20 },
          }),
        },
      });
      const res = await fetch(`${baseUrl}/api/live/149939`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.title.anilistId, 149939);
      assert.equal(data.title.malId, 210, "the live title carries the override MAL id");
      resetAniListMock();
    });

    // 64. The dead Zoko AniList fallback is gone: the shipped frontend builder
    //     never emits a /stream/anilist/ URL, and a no-MAL live title is routed
    //     to the WORKING TVplus AniList route.
    await test("no-MAL live title: no Zoko anilist URL, TVplus anilist primary", async () => {
      const src = readFileSync(ZORO_JS_PATH, "utf8");
      /* The only anilist URLs the frontend builds are TVplus ones. */
      assert.ok(
        !/zokoanime\.video\/stream\/anilist\//.test(src),
        "the frontend must never build a Zoko /stream/anilist/ URL (route is dead upstream)"
      );
      assert.ok(
        src.includes("${BACKUP_ORIGIN}/home/embed/${route}/${id}/${epNum}"),
        "the TVplus embed route is still built (the anilist route works there)"
      );
      /* A no-MAL live title starts on the backup (TVplus) player. */
      assert.ok(
        src.includes("This title has no MAL id, so it streams on the TVplus player"),
        "the no-MAL live title is handed to the working TVplus route"
      );

      /* The server-side builder also refuses the dead route. */
      const { buildEmbedUrl } = await import("../src/zoko.js");
      assert.throws(
        () => buildEmbedUrl({ origin: "https://zokoanime.video", source: "anilist", id: 149939, episode: 1 }),
        /Unsupported ZokoAnime source|anilist/i
      );
    });

    // 65. Seed durability: a re-seed must never wipe enriched metadata back to
    //     the catalog codenames, and catalog entries carry the REAL name + the
    //     fictional oldTitle.
    await test("re-seed preserves enriched names and writes old_title on insert", async () => {
      const { CATALOG } = await import("../src/catalog.js");
      /* Catalog source of truth: real name, fictional oldTitle, unchanged ids. */
      const bySlug = Object.fromEntries(CATALOG.map((c) => [c.slug, c]));
      assert.equal(bySlug["sea-of-stars"].name, "Naruto");
      assert.equal(bySlug["sea-of-stars"].oldTitle, "Sea of Stars");
      assert.equal(bySlug["paper-cranes-at-dawn"].name, "A Silent Voice");
      assert.equal(bySlug["paper-cranes-at-dawn"].oldTitle, "Paper Cranes at Dawn");
      assert.equal(bySlug["the-quiet-ward"].name, "ERASED");
      assert.equal(bySlug["the-quiet-ward"].oldTitle, "The Quiet Ward");
      assert.equal(bySlug["encore-one-more"].name, "Kaguya-sama: Love Is War – Ultra Romantic");
      /* Pins never change. */
      assert.equal(bySlug["paper-cranes-at-dawn"].malId, 28851);
      assert.equal(bySlug["the-quiet-ward"].malId, 31043);
      assert.equal(bySlug["sea-of-stars"].malId, 20);
      assert.equal(bySlug["sea-of-stars"].episodes, 220);

      /* A FRESH insert writes the real name + the fictional oldTitle. */
      const before = db.prepare("SELECT name, old_title FROM titles WHERE slug = ?").get("sea-of-stars");
      assert.equal(before.name, "Naruto");
      assert.equal(before.old_title, "Sea of Stars");

      /* Re-seed: the enrichment (real_title/score/studios) must survive. */
      const { seed } = await import("../src/seed.js");
      await seed();
      const after = db.prepare(
        "SELECT name, old_title, real_title, romaji_title, score, studios FROM titles WHERE slug = ?"
      ).get("sea-of-stars");
      assert.equal(after.name, "Naruto", "the real name survives a re-seed");
      assert.equal(after.old_title, "Sea of Stars", "the fictional name stays in old_title");
      assert.equal(after.real_title, "Naruto");
      assert.equal(after.romaji_title, "NARUTO");
      assert.equal(after.score, 80, "enriched score survives a re-seed");
      assert.equal(after.studios, "Studio Test", "enriched studios survive a re-seed");
      assert.equal(after.name, bySlug["sea-of-stars"].name);
    });

    // 66. An UNENRICHED row (the live DB state before fetch-metadata runs) is
    //     brought up to the catalog's real name on re-seed, and its old_title
    //     is recorded — so the coordinator's AWS enrichment run starts from the
    //     real title, not the codename.
    await test("re-seed enriches an unenriched row to the real catalog name", async () => {
      db.prepare(
        "UPDATE titles SET name = ?, old_title = NULL, real_title = NULL, romaji_title = NULL, native_title = NULL, score = NULL, studios = NULL WHERE slug = ?"
      ).run("Sea of Stars", "sea-of-stars");
      const { seed } = await import("../src/seed.js");
      await seed();
      const row = db.prepare("SELECT name, old_title FROM titles WHERE slug = ?").get("sea-of-stars");
      assert.equal(row.name, "Naruto", "an unenriched row is upgraded to the real catalog name");
      assert.equal(row.old_title, "Sea of Stars", "the fictional name is preserved in old_title");
    });

    /* ======================================================================
       ANIMEGG FALLBACK (Anivexa proxy) — stubbed, offline, deterministic.
       There is no Anivexa instance on this VM; a local stub on port 4199
       answers the two routes the server module calls.
       ====================================================================== */

    // 67. Unreachable Anivexa -> the route still answers, available:false,
    //     never a 500 (the other players are unaffected).
    await test("GET /api/animegg/:anilistId/:ep degrades to available:false when Anivexa is down", async () => {
      /* Point a FRESH app instance at a port with nothing listening. */
      process.env.ANIVEXA_BASE_URL = "http://127.0.0.1:4198";
      const downApp = (await import(`./setup-db.js?down=${Date.now()}`)).app;
      let downServer = null;
      let downBase = "";
      try {
        await new Promise((resolve) => {
          downServer = downApp.listen(0, "127.0.0.1", () => {
            downBase = `http://127.0.0.1:${downServer.address().port}`;
            resolve();
          });
        });
        const res = await fetch(`${downBase}/api/animegg/10563/1`);
        assert.equal(res.status, 200, "an Anivexa outage must not surface as a 500");
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(data.anilistId, 10563);
        assert.equal(data.ep, 1);
        assert.equal(data.available, false);
        assert.equal(data.embedUrl, null);
        assert.equal(data.url, null);

        /* The slug route degrades the same way. */
        const slug = await fetch(`${downBase}/api/animegg/by-slug/sea-of-stars/1`);
        assert.equal(slug.status, 200);
        assert.equal((await slug.json()).available, false);
      } finally {
        if (downServer) await new Promise((resolve) => downServer.close(resolve));
        delete process.env.ANIVEXA_BASE_URL;
      }
    });

    // 68. A listed episode resolves a live stream URL (embed preferred).
    await test("animegg availability + live /watch resolution (stub)", async () => {
      const stub = (pathname) => {
        if (pathname === "/episodes/animegg/10563") {
          return { payload: { animegg: { episodes: { sub: [{ number: 1 }], dub: [] } } } };
        }
        if (pathname === "/watch/animegg/10563/sub/animegg-1") {
          return {
            payload: {
              streams: [
                { type: "mp4", url: "https://www.animegg.org/play/119601/video.mp4?for=101795376258733", server: "Animegg" },
                { type: "embed", embed: "https://www.animegg.org/embed/119601", server: "Animegg-embed" },
              ],
            },
          };
        }
        return null;
      };

      /* The route runs against the app instance whose animegg module is
         pointed at the stub (via the module's test seam). */
      await withAnimeggRoute(stub, async ({ baseUrl: stubBase, fresh }) => {
        const res = await fetch(`${stubBase}/api/animegg/10563/1`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(data.available, true);
        assert.equal(data.anilistId, 10563);
        assert.equal(data.ep, 1);
        assert.equal(data.embedUrl, "https://www.animegg.org/embed/119601", "the embed URL is preferred");
        assert.equal(data.url, "https://www.animegg.org/embed/119601");

        /* The module's own helpers agree (same base URL, same stub). */
        const direct = await fresh.resolveAnimegg(10563, 1);
        assert.equal(direct.available, true);
        assert.equal(direct.embedUrl, "https://www.animegg.org/embed/119601");

        /* The /watch call is LIVE per request: the route call and the direct
           call each performed their own /watch (rotating tokens). */
        assert.equal(animeggStubCalls.filter((p) => p.startsWith("/watch/")).length, 2);
      });
    });

    // 69. An episode the provider does not list is honestly unavailable (no
    //     /watch call is wasted), and the availability cache serves the second
    //     ask without a second upstream call. Also: with no embed in the
    //     /watch payload, the direct mp4 is used (embedUrl stays null).
    await test("animegg: unlisted episode -> available:false, no /watch call", async () => {
      const stub = (pathname) => {
        if (pathname === "/episodes/animegg/10563") {
          return { payload: { animegg: { episodes: { sub: [{ number: 1 }], dub: [] } } } };
        }
        if (pathname === "/watch/animegg/10563/sub/animegg-1") {
          return {
            payload: {
              streams: [
                { type: "mp4", url: "https://www.animegg.org/play/119601/video.mp4?for=101795376258733", server: "Animegg" },
              ],
            },
          };
        }
        return null; // a /watch call for ep 2 would be a test failure
      };

      await withAnimeggRoute(stub, async ({ baseUrl: stubBase }) => {
        const res = await fetch(`${stubBase}/api/animegg/10563/2`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.available, false);
        assert.equal(data.embedUrl, null);
        assert.ok(
          !animeggStubCalls.some((p) => p.startsWith("/watch/")),
          "an unlisted episode must not trigger a /watch call"
        );

        /* Availability is cached: a repeat ask costs no upstream call. */
        const before = animeggStubCalls.length;
        const again = await fetch(`${stubBase}/api/animegg/10563/2`);
        assert.equal((await again.json()).available, false);
        assert.equal(animeggStubCalls.length, before, "a cached availability answer makes no upstream call");

        /* mp4-only /watch payload: ok, embedUrl null, url is the mp4. */
        const mp4 = await fetch(`${stubBase}/api/animegg/10563/1`);
        const mp4Data = await mp4.json();
        assert.equal(mp4Data.available, true);
        assert.equal(mp4Data.embedUrl, null, "no embed -> embedUrl stays null");
        assert.ok(mp4Data.url.includes("animegg.org/play/119601/video.mp4"));
      });
    });

    // 70. Slug-keyed route: the catalog title's anilist_id resolves the same
    //     answer, and a title with no AniList id is honestly unavailable.
    await test("GET /api/animegg/by-slug/:slug/:ep resolves the catalog anilist_id", async () => {
      insertAnimeggTitle("animegg-test-title", "Harlock Arcadia", 10563);
      try {
        const stub = (pathname) => {
          if (pathname === "/episodes/animegg/10563") {
            return { payload: { animegg: { episodes: { sub: [{ number: 1 }], dub: [] } } } };
          }
          if (pathname === "/watch/animegg/10563/sub/animegg-1") {
            return { payload: { streams: [{ type: "embed", embedUrl: "https://www.animegg.org/embed/119601" }] } };
          }
          return null;
        };
        await withAnimeggRoute(stub, async ({ baseUrl: stubBase }) => {
          const res = await fetch(`${stubBase}/api/animegg/by-slug/animegg-test-title/1`);
          assert.equal(res.status, 200);
          const data = await res.json();
          assert.equal(data.ok, true);
          assert.equal(data.slug, "animegg-test-title");
          assert.equal(data.anilistId, 10563);
          assert.equal(data.available, true);
          assert.equal(data.embedUrl, "https://www.animegg.org/embed/119601");
        });

        /* No AniList id -> no-anilist-id, no upstream call. */
        db.prepare(`
          INSERT OR REPLACE INTO titles (slug, name, kind, year, episodes, runtime_min, mal_id, anilist_id, created_at)
          VALUES ('animegg-no-id', 'No AniList Id', 'Movie', 1979, 1, 100, NULL, NULL, datetime('now'))
        `).run();
        await withAnimeggRoute(() => null, async ({ baseUrl: stubBase }) => {
          const res = await fetch(`${stubBase}/api/animegg/by-slug/animegg-no-id/1`);
          assert.equal(res.status, 200);
          const data = await res.json();
          assert.equal(data.available, false);
          assert.equal(data.reason, "no-anilist-id");
          assert.deepEqual(animeggStubCalls, [], "no upstream call without an AniList id");
        });

        /* Unknown slug -> 404, same as the other title routes. */
        const missing = await fetch(`${baseUrl}/api/animegg/by-slug/no-such-title-xyz/1`);
        assert.equal(missing.status, 404);
      } finally {
        db.prepare("DELETE FROM titles WHERE slug IN ('animegg-test-title', 'animegg-no-id')").run();
      }
    });

    // 71. Malformed input: a non-numeric id/ep is a 400, never a crash.
    await test("animegg routes reject a non-numeric id/episode with 400", async () => {
      const res = await fetch(`${baseUrl}/api/animegg/abc/1`);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).ok, false);
      const res2 = await fetch(`${baseUrl}/api/animegg/10563/xyz`);
      assert.equal(res2.status, 400);
      const res3 = await fetch(`${baseUrl}/api/animegg/0/1`);
      assert.equal(res3.status, 400, "a zero id is invalid");
      /* The slug route's episode is validated through the same resolver. */
      const res4 = await fetch(`${baseUrl}/api/animegg/by-slug/sea-of-stars/xyz`);
      assert.equal(res4.status, 200, "the slug route degrades, it never 400s on a bad ep");
      assert.equal((await res4.json()).available, false);
    });

    // 72. animegg is DEAD (embed hangs on "Please wait", confirmed on a real
    //     phone 2026-11-23): the pill is REMOVED from watch.html so no viewer
    //     can reach a player that never plays — but the server routes and the
    //     client-side ?player=animegg hook stay live for testing. The pill
    //     must not come back without a working player.
    await test("animegg pill is removed from watch.html (dead player), routes stay live", async () => {
      const src = readFileSync(ZORO_JS_PATH, "utf8");
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");

      /* No pill: the dead player must not be offered in the server row. */
      assert.ok(
        !html.includes('data-server="animegg"'),
        "watch.html must NOT carry the animegg server pill (dead player)"
      );
      /* The ?player hook and session handling stay (routes live for tests). */
      assert.ok(src.includes('server !== ANIMEGG_SERVER_ID'), "switchServer accepts animegg");
      assert.ok(src.includes("isValidServerName") && src.includes("ANIMEGG_SERVER_ID") && src.includes("readTitleServer(progressKey)"), "the per-title session choice persists");
      assert.ok(src.includes('playerHook === ANIMEGG_SERVER_ID'), "the ?player=animegg hook exists");
      /* Sub-only: the track pills are disabled on animegg and the label is SUB. */
      assert.ok(src.includes("animegg is sub only"), "the Dub/Hard-sub pills carry an honest sub-only tooltip");
      assert.ok(src.includes('activeServer === ANIMEGG_SERVER_ID') && src.includes('label.textContent = "SUB"'), "the track label is SUB on animegg");
      /* Manual only: nothing auto-switches TO animegg, and the failure offer
         never switches away either. */
      const autoSwitchTo = (src.match(/activeServer\s*=\s*ANIMEGG_SERVER_ID/g) || []).length;
      assert.equal(autoSwitchTo, 0, "the site must never auto-switch to animegg");
      assert.ok(
        !/showFallbackOffer\(\)[\s\S]{0,80}switchServer\(ANIMEGG_SERVER_ID\)/.test(src),
        "no failure path switches to animegg"
      );
      /* The URL is never built client-side: it comes from the server route.
         Checked on executable lines only — a comment may name the host. */
      const codeLines = src
        .split("\n")
        .filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("/*") && !l.trim().startsWith("//"))
        .join("\n");
      assert.ok(
        !codeLines.includes("animegg.org/embed/") && !codeLines.includes("animegg.org/play/"),
        "the client must never build an animegg URL (tokens rotate per /watch call)"
      );
      assert.ok(src.includes("/api/animegg/"), "the client calls the server proxy route");
    });

    // 73. The watch page controls are ONE grouped card (Server / Audio /
    //     Episode / Playback), every control keeps its id, and Spy x Family
    //     continues into Cour 2 (the Next Ep fix for split-cour titles).
    await test("watch controls are one grouped card; Spy x Family continues into Cour 2", async () => {
      const src = readFileSync(ZORO_JS_PATH, "utf8");
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");
      const playerCss = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoko-player.css", import.meta.url)), "utf8");

      assert.ok(html.includes('class="watch-controls"'), "watch.html has the grouped controls card");
      for (const id of ["zoko-server-switcher", "zoko-track-switcher", "zoko-setting-toggles", "btn-prev-ep", "btn-next-ep"]) {
        assert.ok(html.includes(`id="${id}"`), `watch.html keeps #${id}`);
      }
      /* Theater mode + watch-page Add to List were removed by user request
         (2026-11-28): they must NOT be present on the watch page. */
      assert.ok(!html.includes('id="btn-theater-mode"'), "watch.html has no #btn-theater-mode (removed)");
      assert.ok(!html.includes('id="watch-add-list-btn"'), "watch.html has no #watch-add-list-btn (removed)");
      /* Split-cour continuation pin (client-side; no DB change). */
      assert.ok(src.includes("TITLE_CONTINUATIONS"), "zoro-aizen.js defines TITLE_CONTINUATIONS");
      assert.ok(src.includes('"corner-store-hours": { live: 142838'), "Spy x Family continues into Cour 2 (AniList 142838)");
      assert.ok(src.includes("watch?live=${encodeURIComponent(cont.live)}&ep=1") || src.includes("watch?live=${encodeURIComponent(decision.live)}&ep=1"), "continuation navigates to the follow-on watch page");
      /* Header must fit one line at 390px: no wrapping pill labels, and the
         compact header starts at 480px (not 420px). */
      assert.ok(css.includes("white-space: nowrap;"), "the primary pill button never wraps its label");
      assert.ok(playerCss.includes(".watch-controls"), "the controls card is styled");
      assert.ok(playerCss.includes("min-height: 44px"), "controls meet the 44px tap-target minimum");
    });

    // 74. The shared #zoko-embed-frame iframe ships UNSANDBOXED (the default
    //     player is Zoko, which refuses sandboxed iframes); the per-player
    //     sandbox map in zoro-aizen.js gives Zoko null and the exact
    //     popup-blocking literal to TVplus (backup), MegaPlay and animegg.
    //     (Former tests 73 + 74, merged into the per-player behaviour.)
    await test("the player iframe sandbox is per-player (Zoko unsandboxed)", async () => {
      const { PLAYER_IFRAME_SANDBOX, PLAYER_IFRAME_SANDBOX_BY_SERVER } = evalZoroBlock(
        "PLAYER_IFRAME_SANDBOX",
        ["PLAYER_IFRAME_SANDBOX", "PLAYER_IFRAME_SANDBOX_BY_SERVER"]
      );
      const expected = "allow-scripts allow-forms allow-presentation";

      /* watch.html ships the iframe with NO sandbox attribute: the default
         player (Zoko) is unsandboxed. */
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");
      const frame = html.match(/<iframe\b[^>]*id="zoko-embed-frame"[^>]*>/s);
      assert.ok(frame, "watch.html must contain the #zoko-embed-frame iframe");
      const tag = frame[0];
      const sandbox = tag.match(/\bsandbox="([^"]*)"/);
      assert.ok(!sandbox, "watch.html's #zoko-embed-frame must NOT carry a sandbox attribute (Zoko is the default and refuses one)");
      /* Fullscreen must keep working. */
      assert.ok(tag.includes("allowfullscreen"), "the iframe keeps allowfullscreen");
      assert.ok(tag.includes('allow="fullscreen; autoplay"'), "the iframe keeps allow=fullscreen; autoplay");

      /* The map: Zoko null, every other server the exact sandbox literal —
         except backup (TVplus) and nxsha, which carry the user-approved
         allow-same-origin exception so their own-origin assets/API work. */
      assert.equal(PLAYER_IFRAME_SANDBOX, expected, "the JS const is the exact sandbox literal");
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.zoko, null, "zoko (default) maps to null — no sandbox attribute");
      assert.equal(
        PLAYER_IFRAME_SANDBOX_BY_SERVER.backup,
        "allow-scripts allow-same-origin allow-forms allow-presentation",
        "backup (TVplus) gets the allow-same-origin exception for FlixCloud modules"
      );
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.megaplay, expected, "megaplay maps to the sandbox literal");
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.animegg, expected, "animegg maps to the sandbox literal");

      /* The sandbox literal itself: the player's own JS must run, and the
         popup-ad vectors stay blocked. allow-same-origin is DELIBERATELY
         absent (audit B1): with allow-scripts it would let a compromised
         player regain our origin and strip its own sandbox. */
      assert.ok(PLAYER_IFRAME_SANDBOX.includes("allow-scripts"), "sandbox keeps allow-scripts (the player's own JS must run)");
      assert.ok(!PLAYER_IFRAME_SANDBOX.includes("allow-same-origin"), "sandbox must NOT contain allow-same-origin (audit B1)");
      for (const denied of ["allow-popups", "allow-top-navigation", "allow-modals", "allow-downloads"]) {
        assert.ok(!PLAYER_IFRAME_SANDBOX.includes(denied), `sandbox must NOT contain ${denied}`);
      }

      /* Source-level: switchServer and rebuildIframe must apply the sandbox
         per player (not a single unconditional setAttribute). */
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const switchSrc = js.match(/function switchServer\(server[^)]*\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(switchSrc, "zoro-aizen.js must define switchServer(server)");
      assert.ok(/applyIframeSandbox\(server\)/.test(switchSrc[0]), "switchServer must call applyIframeSandbox(server)");
      assert.ok(
        switchSrc[0].indexOf("applyIframeSandbox(server)") < switchSrc[0].indexOf("loadEpisode("),
        "switchServer must apply the sandbox BEFORE loadEpisode (the sandbox takes effect on navigation)"
      );
      const rebuildSrc = js.match(/function rebuildIframe\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(rebuildSrc, "zoro-aizen.js must define rebuildIframe()");
      assert.ok(/PLAYER_IFRAME_SANDBOX_BY_SERVER/.test(rebuildSrc[0]), "rebuildIframe must look up the sandbox per activeServer");
      assert.ok(/activeServer/.test(rebuildSrc[0]), "rebuildIframe must read the current activeServer");
    });

    // 74b. Fresh guests with cleared storage default to English titles.
    await test("fresh guest with cleared storage defaults to English titles", () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const boot = readFileSync(new URL("../../ani-verse/js/boot.js", import.meta.url), "utf8");

      /* getTitleLang: no stored value and no data attribute -> en; explicit
         jp storage or a server-rendered jp attribute -> jp. */
      const fn = js.match(/function getTitleLang\(\) \{[\s\S]*?\n  \}/);
      assert.ok(fn, "zoro-aizen.js must define getTitleLang");
      const makeLang = ({ stored, attr, signedIn }) => new Function(
        "currentUser", "document", "localStorage",
        `const LS_TITLE_LANG_KEY = "aniflick-title-lang";
        ${fn[0]}
         return getTitleLang();`
      )(
        signedIn ? { id: 1 } : null,
        { documentElement: { getAttribute: () => attr } },
        { getItem: (key) => (key === "aniflick-title-lang" ? stored : null) }
      );
      assert.equal(makeLang({ stored: null, attr: null }), "en", "cleared storage must default to EN");
      assert.equal(makeLang({ stored: "", attr: null }), "en", "empty storage must default to EN");
      assert.equal(makeLang({ stored: "jp", attr: null }), "jp");
      assert.equal(makeLang({ stored: null, attr: "jp" }), "jp", "a server-rendered jp attribute must be honored when storage is empty");
      assert.equal(makeLang({ stored: "en", attr: "jp" }), "en", "a stored guest preference wins over a stale attribute");

      /* boot.js (the first-paint script) must stamp EN when storage is empty
         or unreadable — never JA by default. */
      assert.ok(/localStorage\.getItem\("aniflick-title-lang"\)/.test(boot), "boot.js reads the stored lang");
      assert.ok(/lang === "jp" \? "jp" : "en"/.test(boot), "boot.js falls back to EN");
      assert.ok(
        /catch \(e\) \{[^}]*setAttribute\("data-title-lang", "en"\)/s.test(boot),
        "boot.js must default to EN when storage throws"
      );
    });

    // 74c. The Hindi player is a global preference: choosing Vidstream-3 or
    //      Nxsha persists, carries to later titles, and falls over to the
    //      other name (or shows a fallback notice) when it can't be honored.
    await test("Hindi preference is global and carries across Vidstream-3/Nxsha", () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      assert.ok(js.includes("const LS_HINDI_PREF_KEY = \"av_hindi_pref\""), "a persistent Hindi preference key exists");
      assert.ok(js.includes("function applyHindiPreferenceOnStart"), "the preference is applied when a watch page starts");
      assert.ok(js.includes("Hindi preference carried over"), "carry-over notice exists");
      assert.ok(js.includes("Hindi isn't available for this title"), "fallback notice exists when Hindi can't be honored");
      assert.ok(
        js.includes("Vidstream-3 (Hindi) is not available for this episode — switched to Nxsha (Hindi)."),
        "Vidstream-3 -> Nxsha fallback notice exists"
      );

      const switchSrc = js.match(/function switchServer\(server[^)]*\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(switchSrc, "zoro-aizen.js must define switchServer(server)");
      assert.ok(switchSrc[0].includes("writeHindiPreference(true)"), "choosing a Hindi server persists the preference");
      assert.ok(switchSrc[0].includes("writeHindiPreference(false)"), "an explicit non-Hindi choice clears the preference");
      /* Automatic fallbacks must not clear the user's Hindi preference. */
      assert.ok(switchSrc[0].includes("explicit &&"), "only explicit non-Hindi choices clear the preference");
    });

    // 75. Zoko no-playback deadline (live-browser defect #1, 23 Nov): the 30s
    //     ready-without-play timer is armed ONLY in the `ready` handler, but a
    //     404ing player (Doraemon) serves a static page with no scripts — `ready`
    //     never fires, so the spinner stuck forever. A deadline timer is now
    //     armed at LOAD START (in armZokoFailureDetection, called from
    //     loadEpisode right after the src assignment) and fires on NO playback
    //     evidence within 45s — ready or not. `ready` must never retire it;
    //     only playback evidence, an error, or a teardown does.
    await test("Zoko no-playback deadline is armed at load start, never retired by ready", async () => {
      const src = readFileSync(ZORO_JS_PATH, "utf8");

      /* The deadline constant + timer + evidence flag exist. */
      assert.ok(src.includes("ZOKO_NO_PLAYBACK_DEADLINE_MS"), "the load-start deadline constant exists");
      assert.ok(src.includes("let zokoNoPlaybackTimer"), "the deadline timer variable exists");
      assert.ok(src.includes("let playbackEvidenceForLoad"), "the playback-evidence flag exists");

      /* Armed inside armZokoFailureDetection — the load-start arming point. */
      const armSrc = src.match(/function armZokoFailureDetection\(streamUrl, token\)\s*\{[\s\S]*?\n    \}\n/);
      assert.ok(armSrc, "zoro-aizen.js must define armZokoFailureDetection(streamUrl, token)");
      assert.ok(armSrc[0].includes("zokoNoPlaybackTimer = setTimeout"), "armZokoFailureDetection must arm the no-playback deadline");
      assert.ok(armSrc[0].includes("ZOKO_NO_PLAYBACK_DEADLINE_MS"), "the deadline uses its own timeout constant");
      /* The deadline guard must NOT check playerReady — that was the hole.
         Scope the check to the deadline callback itself (the reachability
         probe below it legitimately checks playerReady — a ready player
         moots a network probe). */
      const deadlineStart = armSrc[0].indexOf("zokoNoPlaybackTimer = setTimeout");
      const deadlineEnd = armSrc[0].indexOf("}, ZOKO_NO_PLAYBACK_DEADLINE_MS);", deadlineStart);
      assert.ok(deadlineStart >= 0 && deadlineEnd > deadlineStart, "the deadline timer must be armed with its own timeout");
      const deadlineBlock = armSrc[0].slice(deadlineStart, deadlineEnd);
      assert.ok(deadlineBlock.includes("playbackEvidenceForLoad"), "the deadline fires only without playback evidence");
      assert.ok(!deadlineBlock.includes("playerReady"), "the deadline guard must NOT check playerReady (ready must never retire it)");

      /* loadEpisode arms detection on every load path (initial load, server
         switch, episode switch all flow through loadEpisode). */
      assert.ok(src.includes("armZokoFailureDetection(streamUrl, token)"), "loadEpisode arms Zoko failure detection");
      /* Playback evidence is reset per load and set on play / first time. */
      assert.ok(src.includes("playbackEvidenceForLoad = false"), "loadEpisode resets the playback-evidence flag per load");
      assert.equal((src.match(/playbackEvidenceForLoad = true/g) || []).length, 2, "play AND first time event set playback evidence");

      /* The ready handler arms the 30s timer ONCE per load (a retrying embed
         firing ready repeatedly must not keep resetting the window), and
         ready itself must not touch the deadline. */
      const readyBlock = src.match(/if \(data\.type === "ready"\) \{[\s\S]*?\/\/ Event: play/);
      assert.ok(readyBlock, "the Zoko ready handler must exist");
      assert.ok(readyBlock[0].includes("if (!zokoNoPlayTimer)"), "the ready handler arms the 30s timer only if not already armed");
      const readyHead = readyBlock[0].slice(0, readyBlock[0].indexOf("if (!zokoNoPlayTimer)"));
      assert.ok(!readyHead.includes("zokoNoPlaybackTimer"), "ready itself must not touch the load-start deadline");

      /* Teardown clears the deadline like every other player timer. */
      const clearSrc = src.match(/function clearPlayerTimersAndProbes\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(clearSrc && clearSrc[0].includes("zokoNoPlaybackTimer"), "clearPlayerTimersAndProbes must clear the deadline timer");
    });

    // 76. Remind Me on detail pages (live-browser defect #2, 23 Nov): the flow
    //     worked from the Schedule page, but detail pages had no button at all.
    //     Airing + upcoming titles (catalog AND live) now get the same
    //     persisted reminder, keyed by slug or live-<anilistId>; finished
    //     titles keep the button hidden.
    await test("detail pages offer Remind Me for airing/upcoming titles (same store as schedule)", async () => {
      const src = readFileSync(ZORO_JS_PATH, "utf8");
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/detail.html", import.meta.url)), "utf8");
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");

      /* The button exists in the detail actions, hidden by default. */
      assert.ok(html.includes('id="detail-remind"'), "detail.html has the Remind Me button");
      assert.ok(html.includes('class="btn-remind-slot" id="detail-remind"'), "the detail Remind Me button reuses the schedule button style");
      /* The class's display:flex would beat [hidden] without this rule. */
      assert.ok(css.includes(".btn-remind-slot[hidden]"), "the remind button's [hidden] state is enforced in CSS");

      /* One shared store: the helpers are defined once (top-level), not once
         per page — schedule and detail pages share av_reminders. */
      for (const decl of ["function readReminders(", "function writeReminders(", "function isReminded(", "function toggleReminder("]) {
        assert.equal(src.split(decl).length - 1, 1, `${decl} must be defined exactly once (shared store)`);
      }
      /* Live titles key by live-<id>; their Watch link is a live URL. */
      assert.ok(src.includes("function reminderWatchHref"), "reminderWatchHref builds the right Watch link per key type");
      assert.ok(src.includes('key.startsWith("live-")'), "live reminder keys are detected");
      assert.ok(src.includes("watch?live=${encodeURIComponent(id)}&ep=1"), "a live reminder's Watch link is a live URL");
      assert.ok(src.includes("reminderWatchHref(r.slug)"), "Your Reminders uses reminderWatchHref for the Watch link");

      /* Both detail init functions wire the button, gated on airing/upcoming. */
      assert.ok(src.includes("function titleNeedsReminder"), "the airing/upcoming gate exists");
      assert.ok(src.includes('status === "RELEASING" || status === "NOT_YET_RELEASED"'), "only airing/upcoming titles get a reminder");
      assert.ok(src.includes('wireDetailRemindButton(document.getElementById("detail-remind"), `live-${liveId}`, t.name)'), "live detail pages wire Remind Me keyed live-<id>");
      assert.ok(src.includes('wireDetailRemindButton(document.getElementById("detail-remind"), slug, t.name)'), "catalog detail pages wire Remind Me keyed by slug");
      /* State sync: the button paints ✓ Alert Set when a reminder exists. */
      assert.ok(src.includes('btn.innerHTML = set ? "✓ Alert Set"'), "the detail button shows ✓ Alert Set when a reminder exists");
    });

    // 77. Player loading notice readable in both themes (live-browser defect
    //     #3, 23 Nov): light mode redefines --text-sub to dark grey while the
    //     spinner scrim stays dark — "Loading stream…" was dark-on-dark. The
    //     spinner text is now a fixed light colour and the label is a solid
    //     dark pill, so it reads in both themes whatever poster blurs through.
    await test("player loading notice is readable in both themes (fixed light text + solid pill)", async () => {
      const playerCss = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoko-player.css", import.meta.url)), "utf8");

      /* The spinner's own colour must NOT follow the theme variable.
         (Strip comments first — the rule's own comment names --text-sub
         while explaining why the rule does NOT use it.) */
      const spinnerBlock = playerCss.match(/\.zoko-player-spinner \{[^}]*\}/);
      assert.ok(spinnerBlock, "zoko-player.css must define .zoko-player-spinner");
      const spinnerDecls = spinnerBlock[0].replace(/\/\*[\s\S]*?\*\//g, "");
      assert.ok(!spinnerDecls.includes("var(--text-sub)"), "the spinner text must not use the theme's --text-sub (dark in light mode)");
      assert.ok(spinnerDecls.includes("color: #e5e7eb"), "the spinner text is a fixed light colour in both themes");
      /* The label is a solid dark pill with light text. */
      const pillBlock = playerCss.match(/\.zoko-player-spinner span \{[^}]*\}/);
      assert.ok(pillBlock, "the spinner label must have its own solid-pill rule");
      assert.ok(pillBlock[0].includes("background: rgba(17, 20, 28, 0.94)"), "the label pill is solid dark");
      assert.ok(pillBlock[0].includes("color: #e5e7eb"), "the label pill text is light");
      /* The scrim stays dark in both themes (no light override lightens it). */
      assert.ok(!playerCss.includes('[data-theme="light"] .zoko-player-spinner'), "no light override must lighten the spinner scrim");
    });

    /* ======================================================================
       OAUTH SOCIAL LOGINS (78–84, Nov 2026)
       No provider credentials exist in the test environment — same as a
       fresh deploy — so the disabled behaviour is tested first, then
       Google is temporarily enabled via env vars (oauth.js reads them at
       use time) for the live-flow tests, then the vars are removed again.
       ====================================================================== */

    // 78. Providers endpoint lists nothing when no credentials are set.
    await test("OAuth: GET /api/auth/providers returns an empty list with no credentials", async () => {
      const res = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.deepEqual(data.providers, []);
    });

    // 79. Every disabled provider's start route serves a clear error page
    //     (503), not a redirect and not a crash.
    await test("OAuth: disabled providers serve a clear 503 error page on /auth/<provider>", async () => {
      for (const [id, name] of [["google", "Google"], ["discord", "Discord"], ["mal", "MyAnimeList"], ["anilist", "AniList"]]) {
        const res = await fetch(`${baseUrl}/auth/${id}`, { redirect: "manual" });
        assert.equal(res.status, 503, `${id} must be 503 while unconfigured`);
        const body = await res.text();
        assert.ok(body.includes(name), `${id} error page names the provider`);
        assert.ok(body.includes("isn't set up yet"), `${id} error page says it is not set up`);
        assert.ok(body.includes("Back to AniFlick"), `${id} error page links home`);
      }
    });

    // 80. An unknown provider id falls through to the branded 404.
    await test("OAuth: unknown provider id returns the branded 404", async () => {
      const res = await fetch(`${baseUrl}/auth/myspace`);
      assert.equal(res.status, 404);
      const body = await res.text();
      assert.ok(body.includes("drifted off the map"), "unknown provider gets the branded 404 page");
    });

    // 81. With Google credentials present (test env vars, removed after):
    //     providers lists it, the start route redirects to Google with
    //     PKCE, and the callback rejects incomplete/forged/denied attempts.
    await test("OAuth: enabled Google redirects with PKCE; callback rejects bad attempts", async () => {
      process.env.GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
      process.env.GOOGLE_CLIENT_SECRET = "test-google-secret";
      try {
        const prov = await fetch(`${baseUrl}/api/auth/providers`);
        const provData = await prov.json();
        assert.deepEqual(provData.providers, [{ id: "google", name: "Google" }]);

        const start = await fetch(`${baseUrl}/auth/google`, { redirect: "manual" });
        assert.equal(start.status, 302, "enabled provider redirects to the authorize URL");
        const location = start.headers.get("location");
        assert.ok(location.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"), `redirect goes to Google, got: ${location}`);
        const q = new URL(location).searchParams;
        assert.equal(q.get("client_id"), "test-google-client-id.apps.googleusercontent.com");
        assert.equal(q.get("redirect_uri"), "https://aniversetesting.duckdns.org/auth/google/callback");
        assert.equal(q.get("response_type"), "code");
        assert.ok(q.get("state"), "a state token is issued");
        assert.ok(q.get("code_challenge"), "Google uses PKCE");
        assert.equal(q.get("code_challenge_method"), "S256");

        /* Callback with no code/state at all. */
        const empty = await fetch(`${baseUrl}/auth/google/callback`);
        assert.equal(empty.status, 400);
        assert.ok((await empty.text()).includes("incomplete"));

        /* Callback with a forged state (never issued). */
        const forged = await fetch(`${baseUrl}/auth/google/callback?code=whatever&state=forged-state`);
        assert.equal(forged.status, 400);
        assert.ok((await forged.text()).includes("expired"));

        /* Provider-reported denial. */
        const denied = await fetch(`${baseUrl}/auth/google/callback?error=access_denied&state=x`);
        assert.equal(denied.status, 400);
        assert.ok((await denied.text()).includes("cancelled"));
      } finally {
        delete process.env.GOOGLE_CLIENT_ID;
        delete process.env.GOOGLE_CLIENT_SECRET;
      }
      const provAfter = await fetch(`${baseUrl}/api/auth/providers`);
      assert.deepEqual((await provAfter.json()).providers, [], "removing credentials disables the provider again");
    });

    // 82. Migration: users.password_hash is nullable and the linked
    //     identities table exists with its uniqueness rule.
    await test("OAuth: migration leaves password_hash nullable + linked_identities unique", async () => {
      const cols = db.prepare("PRAGMA table_info(users)").all();
      const hashCol = cols.find((c) => c.name === "password_hash");
      assert.ok(hashCol, "users has password_hash");
      assert.equal(Number(hashCol.notnull), 0, "password_hash must be nullable for social-only accounts");

      /* A social-only row inserts fine with a NULL hash. */
      const now = new Date().toISOString();
      const ins = db.prepare(`
        INSERT INTO users (email, password_hash, name, avatar_tone, created_at, updated_at)
        VALUES (?, NULL, ?, 1, ?, ?)
      `).run(`oauth-mig-${Date.now()}@example.com`, "Mig Test", now, now);
      const row = db.prepare("SELECT * FROM users WHERE id = ?").get(ins.lastInsertRowid);
      assert.equal(row.password_hash, null);

      /* The identities table exists and enforces one row per identity. */
      db.prepare(`
        INSERT INTO linked_identities (user_id, provider, provider_user_id, created_at)
        VALUES (?, 'google', 'mig-1', ?)
      `).run(row.id, now);
      assert.throws(
        () =>
          db.prepare(`
            INSERT INTO linked_identities (user_id, provider, provider_user_id, created_at)
            VALUES (?, 'google', 'mig-1', ?)
          `).run(row.id, now),
        /UNIQUE constraint failed/,
        "the same provider identity cannot link twice"
      );
      db.prepare("DELETE FROM users WHERE id = ?").run(row.id);
    });

    // 83. Account linking: create → return → link-by-email (password
    //     CLEARED — audit C2: a local account can be pre-registered with a
    //     victim's email without verification, so linking a verified social
    //     identity by email must not preserve a pre-set password) → no-email
    //     placeholder.
    await test("OAuth: linkOrCreateAccount creates, reuses, links by email, and placeholders", async () => {
      const stamp = Date.now();
      /* New social user (Google, fresh email) → created, NULL hash. */
      const u1 = linkOrCreateAccount({
        provider: "google",
        providerUserId: `g-${stamp}`,
        email: `oauth-new-${stamp}@example.com`,
        name: "OAuth New",
      });
      assert.ok(u1.id);
      assert.equal(u1.email, `oauth-new-${stamp}@example.com`);
      assert.equal(u1.password_hash, null, "social-only account has no password hash");
      const ident1 = db.prepare("SELECT * FROM linked_identities WHERE provider = 'google' AND provider_user_id = ?").get(`g-${stamp}`);
      assert.ok(ident1 && ident1.user_id === u1.id, "the identity row links the new user");

      /* Same identity again → the SAME user, no duplicate. */
      const u1b = linkOrCreateAccount({
        provider: "google",
        providerUserId: `g-${stamp}`,
        email: `oauth-new-${stamp}@example.com`,
        name: "OAuth New",
      });
      assert.equal(u1b.id, u1.id);
      assert.equal(
        db.prepare("SELECT COUNT(*) c FROM users WHERE email = ?").get(`oauth-new-${stamp}@example.com`).c,
        1
      );

      /* Email match → links to the LOCAL account and CLEARS its password
         hash (audit C2): the local password was set by whoever registered
         the address first, unverified — it must not survive the merge, or
         the pre-registrant keeps access. The owner recovers password login
         via forgot-password. */
      const localEmail = `oauth-local-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email: localEmail, password: "password123", name: "Local User" }, "198.51.100.90");
      assert.equal(reg.status, 201);
      const before = db.prepare("SELECT * FROM users WHERE email = ?").get(localEmail);
      assert.ok(before.password_hash, "local user has a hash before linking");
      const linked = linkOrCreateAccount({
        provider: "discord",
        providerUserId: `d-${stamp}`,
        email: localEmail,
        name: "Discord Name",
      });
      assert.equal(linked.id, before.id, "same email = same account");
      const after = db.prepare("SELECT * FROM users WHERE email = ?").get(localEmail);
      assert.equal(after.password_hash, null, "linking clears a pre-set local password (audit C2)");
      assert.equal(after.name, "Local User", "linking does not rename the local account");
      const staleLogin = await postJson("/api/auth/login", { email: localEmail, password: "password123" }, "198.51.100.93");
      assert.equal(staleLogin.status, 401, "the pre-registration password no longer works after linking");

      /* No-email provider (MAL) → placeholder .invalid address. */
      const u3 = linkOrCreateAccount({ provider: "mal", providerUserId: `m-${stamp}`, email: null, name: "MAL Fan" });
      assert.equal(u3.email, `no-email-mal-m-${stamp}@aniflick.invalid`);
      assert.equal(u3.password_hash, null);

      /* Cleanup (identities cascade with the users). */
      db.prepare("DELETE FROM users WHERE id IN (?, ?, ?)").run(u1.id, before.id, u3.id);
    });

    // 84. A social-only account can never log in with a password, while
    //     local login still works (the session-extraction refactor).
    await test("OAuth: social-only accounts cannot password-login; local login still works", async () => {
      const stamp = Date.now();
      const social = linkOrCreateAccount({
        provider: "anilist",
        providerUserId: `a-${stamp}`,
        email: null,
        name: "AniList Fan",
      });
      const bad = await postJson(
        "/api/auth/login",
        { email: social.email, password: "anything" },
        "198.51.100.91"
      );
      assert.equal(bad.status, 401, "a NULL password hash can never validate");

      const email = `oauth-login-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Login Check" }, "198.51.100.92");
      assert.equal(reg.status, 201);
      const ok = await postJson("/api/auth/login", { email, password: "password123" }, "198.51.100.93");
      assert.equal(ok.status, 200, "local login still works after the session refactor");
      assert.ok(ok.headers.get("set-cookie"), "login still sets the session cookie");
      const me = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: ok.headers.get("set-cookie").split(";")[0] },
      });
      assert.equal((await me.json()).user.email, email, "the session cookie authenticates /api/auth/me");

      db.prepare("DELETE FROM users WHERE id IN (?, ?)").run(
        social.id,
        db.prepare("SELECT id FROM users WHERE email = ?").get(email).id
      );
    });

    // 85. H-2: Discord OAuth must not trust an unverified email — Discord
    //     lets an account OAuth before its email is verified, and
    //     linkOrCreateAccount matches by email, so trusting it is an
    //     account takeover. Verified emails stay trusted, exactly like
    //     Google's email_verified rule.
    await test("OAuth: Discord profile trusts email only when verified === true", async () => {
      const cfg = providerConfig("discord");
      const currentFetch = globalThis.fetch;
      let payload = null;
      globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        if (url === "https://discord.com/api/users/@me") {
          return jsonResponse(payload);
        }
        return currentFetch(input, init);
      };
      try {
        /* Unverified email → dropped, even though Discord sent it. */
        payload = { id: "111", email: "victim@example.com", verified: false, username: "attacker" };
        const unverified = await fetchProfile(cfg, "token-unverified");
        assert.equal(unverified.providerUserId, "111");
        assert.equal(unverified.email, null, "an unverified Discord email must not be trusted");

        /* Verified email → trusted. */
        payload = { id: "222", email: "real@example.com", verified: true, global_name: "Real Name" };
        const verified = await fetchProfile(cfg, "token-verified");
        assert.equal(verified.email, "real@example.com");
        assert.equal(verified.name, "Real Name");

        /* Missing `verified` field entirely → not trusted (strict === true). */
        payload = { id: "333", email: "noflag@example.com", username: "noflag" };
        const noFlag = await fetchProfile(cfg, "token-noflag");
        assert.equal(noFlag.email, null, "a missing verified flag must not be trusted");
      } finally {
        globalThis.fetch = currentFetch;
      }
    });

    /* ======================================================================
       PASSWORD RESET (magic-link email) — privacy-first flow.
       The mailer runs on a capture transport (no real SMTP in tests): every
       "sent" mail lands in capturedMail for assertion.
       ====================================================================== */

    const capturedMail = [];
    const captureTransport = {
      async sendMail(mail) {
        capturedMail.push({ to: mail.to, subject: mail.subject, text: mail.text });
        return { messageId: `test-${capturedMail.length}` };
      },
    };
    const FORGOT_GENERIC = "If an account exists for that email, a reset link has been sent.";
    const TOKEN_GENERIC = "This password link is invalid or has expired.";

    function tokenFromMail(mail) {
      const m = String(mail.text).match(/\/reset-password\?token=([A-Za-z0-9_-]+)/);
      return m ? decodeURIComponent(m[1]) : null;
    }

    _setMailTransportForTests(captureTransport);

    // 86. Forgot-password answers IDENTICALLY for a registered and an
    //     unregistered email — same status, same body. An attacker learns
    //     nothing from the response.
    await test("Password reset: forgot-password answers identically for registered and unregistered emails", async () => {
      const stamp = Date.now();
      const email = `reset-ident-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Ident User" }, "198.51.100.100");
      assert.equal(reg.status, 201);

      capturedMail.length = 0;
      const known = await postJson("/api/auth/forgot-password", { email }, "198.51.100.101");
      assert.equal(known.status, 200);
      const knownBody = await known.json();
      assert.deepEqual(knownBody, { ok: true, message: FORGOT_GENERIC });

      const unknown = await postJson(
        "/api/auth/forgot-password",
        { email: `nobody-${stamp}@example.com` },
        "198.51.100.102"
      );
      assert.equal(unknown.status, 200);
      const unknownBody = await unknown.json();
      assert.deepEqual(unknownBody, knownBody, "the unknown-email response must be byte-identical");

      /* Only the registered account got mail (exactly one message). */
      assert.equal(capturedMail.length, 1, "exactly one mail for the registered account");
      assert.equal(capturedMail[0].to, email);
      assert.ok(tokenFromMail(capturedMail[0]), "the mail carries a reset link");

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 87. The token is stored HASHED (never raw), the mail carries the
    //     link, and an unknown email creates no token and no mail.
    await test("Password reset: token stored hashed, mail carries the link, unknown email creates nothing", async () => {
      const stamp = Date.now();
      const email = `reset-hash-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Hash User" }, "198.51.100.110");
      assert.equal(reg.status, 201);
      const userId = db.prepare("SELECT id FROM users WHERE email = ?").get(email).id;

      const tokensBefore = db.prepare("SELECT COUNT(*) c FROM password_reset_tokens").get().c;
      capturedMail.length = 0;
      const res = await postJson("/api/auth/forgot-password", { email }, "198.51.100.111");
      assert.equal(res.status, 200);
      assert.equal(capturedMail.length, 1);

      const rawToken = tokenFromMail(capturedMail[0]);
      assert.ok(rawToken, "mail must contain a reset token");
      const row = db.prepare("SELECT * FROM password_reset_tokens WHERE user_id = ?").get(userId);
      assert.ok(row, "a token row is created for the user");
      assert.equal(row.purpose, "reset");
      assert.equal(row.used_at, null, "the token starts unused");
      assert.equal(row.token_hash, hashResetToken(rawToken), "the stored value is the SHA-256 hash of the token");
      assert.notEqual(row.token_hash, rawToken, "the raw token is never stored");
      const ttlMs = Date.parse(row.expires_at) - Date.now();
      assert.ok(ttlMs > 50 * 60 * 1000 && ttlMs <= 60 * 60 * 1000, `reset token must live ~1h, got ${ttlMs}ms`);

      /* An unknown email creates no token row and no mail. */
      capturedMail.length = 0;
      const ghost = await postJson(
        "/api/auth/forgot-password",
        { email: `ghost-${stamp}@example.com` },
        "198.51.100.112"
      );
      assert.equal(ghost.status, 200);
      assert.equal(capturedMail.length, 0, "no mail for an unknown email");
      assert.equal(
        db.prepare("SELECT COUNT(*) c FROM password_reset_tokens").get().c,
        tokensBefore + 1,
        "no token row is created for an unknown email"
      );

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 88. Happy path: the link sets a new password; the old one stops
    //     working and the new one works.
    await test("Password reset: happy path sets the password (old stops, new works)", async () => {
      const stamp = Date.now();
      const email = `reset-happy-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "old-password-1", name: "Happy User" }, "198.51.100.120");
      assert.equal(reg.status, 201);

      capturedMail.length = 0;
      const fp = await postJson("/api/auth/forgot-password", { email }, "198.51.100.121");
      assert.equal(fp.status, 200);
      const rawToken = tokenFromMail(capturedMail[0]);
      assert.ok(rawToken);

      const reset = await postJson(
        "/api/auth/reset-password",
        { token: rawToken, newPassword: "new-password-2" },
        "198.51.100.122"
      );
      assert.equal(reset.status, 200);
      assert.deepEqual(await reset.json(), { ok: true, message: "Your password has been set. You can now sign in." });

      const row = db.prepare("SELECT used_at FROM password_reset_tokens WHERE token_hash = ?").get(hashResetToken(rawToken));
      assert.ok(row && row.used_at, "the token is marked used after the reset");

      const oldLogin = await postJson("/api/auth/login", { email, password: "old-password-1" }, "198.51.100.123");
      assert.equal(oldLogin.status, 401, "the old password must stop working");
      const newLogin = await postJson("/api/auth/login", { email, password: "new-password-2" }, "198.51.100.124");
      assert.equal(newLogin.status, 200, "the new password must work");

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 89. Single-use: the same token a second time is rejected with the
    //     generic error.
    await test("Password reset: token is single-use (second use rejected)", async () => {
      const stamp = Date.now();
      const email = `reset-once-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Once User" }, "198.51.100.130");
      assert.equal(reg.status, 201);

      capturedMail.length = 0;
      await postJson("/api/auth/forgot-password", { email }, "198.51.100.131");
      const rawToken = tokenFromMail(capturedMail[0]);
      const first = await postJson("/api/auth/reset-password", { token: rawToken, newPassword: "first-new-pass" }, "198.51.100.132");
      assert.equal(first.status, 200);

      const second = await postJson("/api/auth/reset-password", { token: rawToken, newPassword: "second-new-pass" }, "198.51.100.133");
      assert.equal(second.status, 400, "a used token must be rejected");
      assert.equal((await second.json()).error.message, TOKEN_GENERIC);

      /* The second password was NOT set. */
      const login = await postJson("/api/auth/login", { email, password: "first-new-pass" }, "198.51.100.134");
      assert.equal(login.status, 200, "only the first reset took effect");

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 90. Expired and unknown tokens are rejected with the SAME generic
    //     error (identical bodies) — no state is leaked.
    await test("Password reset: expired and unknown tokens share one generic error", async () => {
      const stamp = Date.now();
      const email = `reset-exp-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Exp User" }, "198.51.100.140");
      assert.equal(reg.status, 201);
      const userId = db.prepare("SELECT id FROM users WHERE email = ?").get(email).id;

      /* An expired token, inserted directly (raw value known to the test). */
      const expiredRaw = "expired-token-value-for-test";
      const past = new Date(Date.now() - 60 * 1000).toISOString();
      db.prepare(`
        INSERT INTO password_reset_tokens (user_id, token_hash, purpose, expires_at, used_at, created_at)
        VALUES (?, ?, 'reset', ?, NULL, ?)
      `).run(userId, hashResetToken(expiredRaw), past, new Date().toISOString());

      const expired = await postJson("/api/auth/reset-password", { token: expiredRaw, newPassword: "some-new-pass" }, "198.51.100.141");
      assert.equal(expired.status, 400);
      const expiredBody = await expired.json();

      const unknown = await postJson("/api/auth/reset-password", { token: "never-existed-token", newPassword: "some-new-pass" }, "198.51.100.142");
      assert.equal(unknown.status, 400);
      const unknownBody = await unknown.json();

      assert.deepEqual(unknownBody, expiredBody, "expired and unknown tokens must be indistinguishable");
      assert.equal(expiredBody.error.message, TOKEN_GENERIC);

      /* A too-short password is a validation error (same rules as
         registration), not a token-state leak. */
      const short = await postJson("/api/auth/reset-password", { token: "whatever", newPassword: "short" }, "198.51.100.143");
      assert.equal(short.status, 400);
      assert.ok(/between 8 and 200/.test((await short.json()).error.message));

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 91. Forgot-password is rate-limited per IP and per email (5/hour
    //     each, 6th -> 429 with Retry-After).
    await test("Password reset: forgot-password rate limit trips per IP and per email", async () => {
      const stamp = Date.now();
      const ip = "198.51.100.150";
      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/forgot-password", { email: `rl-ip-${stamp}-${i}@example.com` }, ip);
        assert.equal(r.status, 200, `request ${i + 1} from the IP must be allowed`);
      }
      const sixth = await postJson("/api/auth/forgot-password", { email: `rl-ip-${stamp}-6@example.com` }, ip);
      assert.equal(sixth.status, 429, "the 6th rapid request from one IP is throttled");
      assert.equal((await sixth.json()).error.code, "RATE_LIMITED");
      assert.ok(sixth.headers.get("retry-after") != null, "the 429 carries Retry-After");

      /* Per-email: the same address from 5 fresh IPs is allowed, the 6th
         (from yet another IP) trips the per-email bucket. */
      const victim = `rl-email-${stamp}@example.com`;
      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/forgot-password", { email: victim }, `198.51.100.${160 + i}`);
        assert.equal(r.status, 200, `request ${i + 1} for the email must be allowed`);
      }
      const sixthEmail = await postJson("/api/auth/forgot-password", { email: victim }, "198.51.100.165");
      assert.equal(sixthEmail.status, 429, "the 6th request for one email is throttled even from a new IP");
    });

    // 92. A reset invalidates ALL of the user's sessions and ALL of their
    //     other tokens (forced re-login everywhere).
    await test("Password reset: sessions invalidated and other tokens die after a reset", async () => {
      const stamp = Date.now();
      const email = `reset-sess-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "Sess User" }, "198.51.100.170");
      assert.equal(reg.status, 201);
      const userId = db.prepare("SELECT id FROM users WHERE email = ?").get(email).id;

      const login = await postJson("/api/auth/login", { email, password: "password123" }, "198.51.100.171");
      assert.equal(login.status, 200);
      const cookie = login.headers.get("set-cookie").split(";")[0];
      const meBefore = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
      assert.equal((await meBefore.json()).user.email, email, "the session works before the reset");

      /* Two tokens for the same user (two forgot-password requests). Audit
         D5: a new request invalidates the previous link, so only the latest
         token is live — the first mail still goes out, but its link is dead. */
      capturedMail.length = 0;
      await postJson("/api/auth/forgot-password", { email }, "198.51.100.172");
      await postJson("/api/auth/forgot-password", { email }, "198.51.100.173");
      assert.equal(capturedMail.length, 2);
      const tokenA = tokenFromMail(capturedMail[0]);
      const tokenB = tokenFromMail(capturedMail[1]);
      assert.notEqual(tokenA, tokenB, "each request mints a distinct token");
      assert.equal(
        db.prepare("SELECT COUNT(*) c FROM password_reset_tokens WHERE user_id = ? AND token_hash = ?").get(userId, hashResetToken(tokenA)).c,
        0,
        "the first token is already invalidated by the second request (audit D5)"
      );

      const staleReset = await postJson("/api/auth/reset-password", { token: tokenA, newPassword: "stale-pass" }, "198.51.100.174");
      assert.equal(staleReset.status, 400, "the invalidated first token is rejected");
      const reset = await postJson("/api/auth/reset-password", { token: tokenB, newPassword: "after-reset-pass" }, "198.51.100.174");
      assert.equal(reset.status, 200);

      /* The old session is dead. */
      const meAfter = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
      assert.equal((await meAfter.json()).user, null, "the pre-reset session must be invalidated");

      /* The used token is marked used (single-use); other tokens are deleted. */
      const usedRow = db.prepare("SELECT used_at FROM password_reset_tokens WHERE user_id = ? AND token_hash = ?").get(userId, hashResetToken(tokenB));
      assert.ok(usedRow && usedRow.used_at != null, "the used token must be marked used by the reset");
      const reuseB = await postJson("/api/auth/reset-password", { token: tokenB, newPassword: "another-pass" }, "198.51.100.175");
      assert.equal(reuseB.status, 400, "the used token must be rejected on reuse");

      const loginNew = await postJson("/api/auth/login", { email, password: "after-reset-pass" }, "198.51.100.176");
      assert.equal(loginNew.status, 200, "login with the new password works");

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 93. GET /reset-password serves the reset page (200, form present) and
    //     the page shows no email address (Discord-only support rule).
    await test("Password reset: GET /reset-password serves the reset page with no email on it", async () => {
      const res = await fetch(`${baseUrl}/reset-password?token=abc123`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes("Set a new password"), "the page has its heading");
      assert.ok(html.includes('id="reset-form"'), "the page has the reset form");
      assert.ok(!html.includes("@"), "the reset page must show no email address");
    });

    // 94. A NEW social account gets a set-password email (24h setup token);
    //     a returning login does not. The setup token sets a password the
    //     user can then log in with.
    await test("OAuth setup email: new social account gets a set-password email; returning login does not", async () => {
      const stamp = Date.now();
      capturedMail.length = 0;
      const user = linkOrCreateAccount({
        provider: "google",
        providerUserId: `setup-${stamp}`,
        email: `oauth-setup-${stamp}@example.com`,
        name: "Setup User",
      });
      assert.equal(user.password_hash, null, "the social account starts without a password");
      assert.equal(capturedMail.length, 1, "exactly one setup email for the new account");
      assert.ok(/set a password/i.test(capturedMail[0].subject), `setup subject, got: ${capturedMail[0].subject}`);
      assert.equal(capturedMail[0].to, `oauth-setup-${stamp}@example.com`);
      const setupToken = tokenFromMail(capturedMail[0]);
      assert.ok(setupToken, "the setup mail carries a link");
      const row = db.prepare("SELECT * FROM password_reset_tokens WHERE user_id = ?").get(user.id);
      assert.ok(row && row.purpose === "setup", "the setup token is stored with purpose 'setup'");
      const ttlMs = Date.parse(row.expires_at) - Date.now();
      assert.ok(ttlMs > 23 * 60 * 60 * 1000 && ttlMs <= 24 * 60 * 60 * 1000, `setup token must live ~24h, got ${ttlMs}ms`);

      /* A returning login with the same identity sends nothing more. */
      linkOrCreateAccount({
        provider: "google",
        providerUserId: `setup-${stamp}`,
        email: `oauth-setup-${stamp}@example.com`,
        name: "Setup User",
      });
      assert.equal(capturedMail.length, 1, "no second setup email on a returning login");

      /* The setup token sets a password the user can log in with. */
      const reset = await postJson("/api/auth/reset-password", { token: setupToken, newPassword: "social-set-pass" }, "198.51.100.180");
      assert.equal(reset.status, 200);
      const login = await postJson("/api/auth/login", { email: `oauth-setup-${stamp}@example.com`, password: "social-set-pass" }, "198.51.100.181");
      assert.equal(login.status, 200, "the social account can now log in with its new password");

      db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    });

    // 95. No setup email for a no-email provider account (MAL/AniList
    //     placeholder .invalid addresses have nowhere to send to).
    await test("OAuth setup email: no email for placeholder (no-email provider) accounts", async () => {
      const stamp = Date.now();
      capturedMail.length = 0;
      const user = linkOrCreateAccount({
        provider: "mal",
        providerUserId: `nosetup-${stamp}`,
        email: null,
        name: "MAL Fan",
      });
      assert.ok(user.email.endsWith("@aniflick.invalid"));
      assert.equal(capturedMail.length, 0, "no setup email without a real address");
      assert.equal(
        db.prepare("SELECT COUNT(*) c FROM password_reset_tokens WHERE user_id = ?").get(user.id).c,
        0,
        "no setup token is created without a real address"
      );
      db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    });

    // 96. Without SMTP configured, forgot-password still answers the
    //     generic 200 — it just sends nothing and stores no token.
    await test("Password reset: without SMTP configured, forgot-password degrades gracefully", async () => {
      _setMailTransportForTests(null);
      assert.ok(!process.env.SMTP_HOST, "the test environment must have no SMTP_HOST set");
      const stamp = Date.now();
      const email = `reset-nosmtp-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "NoSmtp User" }, "198.51.100.190");
      assert.equal(reg.status, 201);
      const userId = db.prepare("SELECT id FROM users WHERE email = ?").get(email).id;

      const res = await postJson("/api/auth/forgot-password", { email }, "198.51.100.191");
      assert.equal(res.status, 200, "the endpoint must not fail without SMTP");
      assert.deepEqual(await res.json(), { ok: true, message: FORGOT_GENERIC });
      assert.equal(
        db.prepare("SELECT COUNT(*) c FROM password_reset_tokens WHERE user_id = ?").get(userId).c,
        0,
        "no token is stored when no mail can be sent"
      );

      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // 97. Login page route, strict CSP with Turnstile script/frame origins,
    //     and header Sign In link across pages.
    await test("GET /login serves the login page with strict CSP and nav links", async () => {
      const res = await fetch(`${baseUrl}/login`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes("<title>Sign In - AniFlick</title>"), "login page has expected title");
      assert.ok(!/<style[\s>]/i.test(html), "login page must have zero inline style tags");
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "login page must have zero inline script tags");
      assert.ok(!/\sstyle="/i.test(html), "login page must have zero inline style attributes");

      const csp = res.headers.get("content-security-policy") || "";
      assert.ok(csp.includes("script-src 'self' https://challenges.cloudflare.com"), "script-src allows Turnstile");
      assert.ok(csp.includes("frame-src 'self' https://zokoanime.video https://embed.animetvplus.site https://challenges.cloudflare.com"), "frame-src allows Turnstile");
      assert.ok(csp.includes("style-src 'self'"), "style-src remains strict 'self'");
      assert.ok(!csp.includes("'unsafe-inline'"), "CSP never reintroduces unsafe-inline");
      assert.equal(res.headers.get("cache-control"), "no-cache, no-store, must-revalidate");

      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const pages = ["home.html", "browse.html", "detail.html", "genres.html", "schedule.html", "watch.html", "az-list.html"];
      for (const page of pages) {
        const pageHtml = readFileSync(`${pagesDir}/${page}`, "utf8");
        assert.ok(pageHtml.includes('href="/login">Sign In</a>'), `${page} links /login in header nav`);
      }

      // Non-JSON POST to auth endpoints must return 400, never 500
      const formPost = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": "198.51.100.212" },
        body: "email=a@b.com&password=password123",
      });
      assert.equal(formPost.status, 400);
    });

    // 98. GET /api/auth/turnstile-key reflects TURNSTILE_SITE_KEY dynamically.
    await test("Turnstile: GET /api/auth/turnstile-key reports enabled state from env", async () => {
      const prev = process.env.TURNSTILE_SITE_KEY;
      try {
        delete process.env.TURNSTILE_SITE_KEY;
        const disabledRes = await fetch(`${baseUrl}/api/auth/turnstile-key`);
        assert.equal(disabledRes.status, 200);
        assert.deepEqual(await disabledRes.json(), { enabled: false });

        process.env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
        const enabledRes = await fetch(`${baseUrl}/api/auth/turnstile-key`);
        assert.equal(enabledRes.status, 200);
        assert.deepEqual(await enabledRes.json(), {
          enabled: true,
          siteKey: "1x00000000000000000000AA",
        });
      } finally {
        if (prev === undefined) delete process.env.TURNSTILE_SITE_KEY;
        else process.env.TURNSTILE_SITE_KEY = prev;
      }
    });

    // 99. Turnstile server verification enforces token when TURNSTILE_SECRET_KEY is set.
    await test("Turnstile: login and register enforce siteverify when TURNSTILE_SECRET_KEY is set", async () => {
      const prevSecret = process.env.TURNSTILE_SECRET_KEY;
      const currentFetch = globalThis.fetch;
      const verifyCalls = [];
      let verifySuccess = false;

      globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
          verifyCalls.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: verifySuccess }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return currentFetch(input, init);
      };

      const stamp = Date.now();
      const email = `turnstile-${stamp}@example.com`;
      try {
        process.env.TURNSTILE_SECRET_KEY = "test-secret-do-not-use";

        // Missing token -> 403 before DB work
        const missingReg = await postJson(
          "/api/auth/register",
          { email, password: "password123", name: "Bot Check" },
          "198.51.100.210"
        );
        assert.equal(missingReg.status, 403);
        const missingBody = await missingReg.json();
        assert.equal(missingBody.error.message, "Bot verification failed. Please try again.");
        assert.equal(verifyCalls.length, 0, "missing token rejects before calling siteverify");

        // Invalid token -> siteverify returns false -> 403
        verifySuccess = false;
        const badReg = await postJson(
          "/api/auth/register",
          { email, password: "password123", name: "Bot Check", "cf-turnstile-response": "bad-tok" },
          "198.51.100.210"
        );
        assert.equal(badReg.status, 403);
        assert.equal(verifyCalls.length, 1);
        assert.equal(verifyCalls[0].secret, "test-secret-do-not-use");
        assert.equal(verifyCalls[0].response, "bad-tok");

        // Valid token -> siteverify returns true -> register succeeds (201)
        verifySuccess = true;
        const goodReg = await postJson(
          "/api/auth/register",
          { email, password: "password123", name: "Human User", "cf-turnstile-response": "good-tok" },
          "198.51.100.210"
        );
        assert.equal(goodReg.status, 201);

        // Login with bad token -> 403
        verifySuccess = false;
        const badLogin = await postJson(
          "/api/auth/login",
          { email, password: "password123", "cf-turnstile-response": "bad-login-tok" },
          "198.51.100.211"
        );
        assert.equal(badLogin.status, 403);

        // Login with valid token -> 200
        verifySuccess = true;
        const goodLogin = await postJson(
          "/api/auth/login",
          { email, password: "password123", "cf-turnstile-response": "good-login-tok" },
          "198.51.100.211"
        );
        assert.equal(goodLogin.status, 200);
      } finally {
        globalThis.fetch = currentFetch;
        if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
        else process.env.TURNSTILE_SECRET_KEY = prevSecret;
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    // 99b. Turnstile on the other public forms: guest comments and
    //      forgot-password enforce siteverify when TURNSTILE_SECRET_KEY is
    //      set; signed-in comments skip it (already authenticated).
    await test("Turnstile: guest comments + forgot-password enforce siteverify; signed-in comments skip it", async () => {
      const prevSecret = process.env.TURNSTILE_SECRET_KEY;
      const currentFetch = globalThis.fetch;
      const verifyCalls = [];
      let verifySuccess = false;

      globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
          verifyCalls.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: verifySuccess }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return currentFetch(input, init);
      };

      const stamp = Date.now();
      const email = `turnstile-forms-${stamp}@example.com`;
      const signedEmail = `turnstile-signed-${stamp}@example.com`;
      try {
        process.env.TURNSTILE_SECRET_KEY = "test-secret-do-not-use";

        // Guest comment, missing token -> 403, siteverify not called
        const missingComment = await postJson(
          "/api/comments/kagerou-protocol/7",
          { name: "Guest", content: "no token here" },
          "198.51.100.220"
        );
        assert.equal(missingComment.status, 403);
        const missingBody = await missingComment.json();
        assert.equal(missingBody.error.message, "Bot verification failed. Please try again.");
        assert.equal(verifyCalls.length, 0, "missing token rejects before calling siteverify");

        // Guest comment, bad token -> siteverify false -> 403
        verifySuccess = false;
        const badComment = await postJson(
          "/api/comments/kagerou-protocol/7",
          { name: "Guest", content: "bad token", "cf-turnstile-response": "bad-cmt-tok" },
          "198.51.100.221"
        );
        assert.equal(badComment.status, 403);
        assert.equal(verifyCalls.length, 1);
        assert.equal(verifyCalls[0].response, "bad-cmt-tok");

        // Guest comment, good token -> 201
        verifySuccess = true;
        const goodComment = await postJson(
          "/api/comments/kagerou-protocol/7",
          { name: "Guest", content: "human guest comment", "cf-turnstile-response": "good-cmt-tok" },
          "198.51.100.222"
        );
        assert.equal(goodComment.status, 201);

        // Forgot-password, missing token -> 403
        const missingForgot = await postJson(
          "/api/auth/forgot-password",
          { email },
          "198.51.100.223"
        );
        assert.equal(missingForgot.status, 403);

        // Forgot-password, bad token -> 403
        verifySuccess = false;
        const badForgot = await postJson(
          "/api/auth/forgot-password",
          { email, "cf-turnstile-response": "bad-fp-tok" },
          "198.51.100.224"
        );
        assert.equal(badForgot.status, 403);

        // Forgot-password, good token -> 200 with the generic message
        verifySuccess = true;
        const goodForgot = await postJson(
          "/api/auth/forgot-password",
          { email, "cf-turnstile-response": "good-fp-tok" },
          "198.51.100.225"
        );
        assert.equal(goodForgot.status, 200);
        const goodForgotBody = await goodForgot.json();
        assert.equal(goodForgotBody.message, "If an account exists for that email, a reset link has been sent.");

        // Signed-in comment skips Turnstile entirely (no token sent).
        const reg = await postJson(
          "/api/auth/register",
          { email: signedEmail, password: "password123", name: "Signed In", "cf-turnstile-response": "good-reg-tok" },
          "198.51.100.226"
        );
        assert.equal(reg.status, 201);
        const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];
        assert.ok(cookie, "register sets a session cookie");
        const signedPost = await fetch(`${baseUrl}/api/comments/kagerou-protocol/7`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie, "X-Forwarded-For": "198.51.100.227" },
          body: JSON.stringify({ content: "Signed in, no Turnstile needed" }),
        });
        assert.equal(signedPost.status, 201);
        const signedData = await signedPost.json();
        assert.equal(signedData.comment.is_guest, false);
      } finally {
        globalThis.fetch = currentFetch;
        if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
        else process.env.TURNSTILE_SECRET_KEY = prevSecret;
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
        db.prepare("DELETE FROM users WHERE email = ?").run(signedEmail);
      }
    });

    // 99. SEO: pretty URLs /anime/<slug>, per-anime meta + canonical + JSON-LD,
    //     sitemap.xml pretty URLs, and fast/skippable homepage intro.
    await test("SEO: /anime/<slug> and /detail?slug= serve per-anime meta, canonical, and JSON-LD", async () => {
      const seriesRes = await fetch(`${baseUrl}/anime/kagerou-protocol`);
      assert.equal(seriesRes.status, 200);
      const seriesHtml = await seriesRes.text();
      assert.ok(seriesHtml.includes('<base href="/">'), "/anime/:slug includes <base href=\"/\">");
      assert.ok(
        seriesHtml.includes("<title>Jujutsu Kaisen | AniFlick</title>"),
        "pretty URL serves per-anime <title>"
      );
      const descMatch = seriesHtml.match(/<meta name="description" content="([^"]*)">/);
      assert.ok(descMatch && descMatch[1].length > 20 && descMatch[1].length <= 155, "meta description present and <= 155 chars");
      assert.ok(
        seriesHtml.includes('<link rel="canonical" href="https://aniflick.duckdns.org/anime/kagerou-protocol">'),
        "canonical points to pretty URL"
      );
      const ldMatch = seriesHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      assert.ok(ldMatch, "JSON-LD block present");
      const ld = JSON.parse(ldMatch[1]);
      assert.equal(ld["@type"], "TVSeries");
      assert.equal(ld.name, "Jujutsu Kaisen");
      assert.equal(ld.numberOfEpisodes, 24);
      assert.ok(Array.isArray(ld.genre) && ld.genre.length > 0);

      // Single-episode film uses @type Movie
      const filmRes = await fetch(`${baseUrl}/anime/paper-cranes-at-dawn`);
      assert.equal(filmRes.status, 200);
      const filmHtml = await filmRes.text();
      const filmLd = JSON.parse(filmHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
      assert.equal(filmLd["@type"], "Movie");
      assert.equal(filmLd.name, "A Silent Voice");

      // Retired alias resolves to canonical slug
      const aliasRes = await fetch(`${baseUrl}/anime/paper-cranes`);
      assert.equal(aliasRes.status, 200);
      const aliasHtml = await aliasRes.text();
      assert.ok(aliasHtml.includes('<link rel="canonical" href="https://aniflick.duckdns.org/anime/paper-cranes-at-dawn">'));

      // Legacy detail.html?slug=... keeps working and includes canonical + meta + JSON-LD
      const legacyRes = await fetch(`${baseUrl}/detail.html?slug=kagerou-protocol`);
      assert.equal(legacyRes.status, 200);
      const legacyHtml = await legacyRes.text();
      assert.ok(legacyHtml.includes("<title>Jujutsu Kaisen | AniFlick</title>"));
      assert.ok(legacyHtml.includes('<link rel="canonical" href="https://aniflick.duckdns.org/anime/kagerou-protocol">'));

      // Unknown /anime/<slug> returns branded 404
      const missingRes = await fetch(`${baseUrl}/anime/not-a-real-anime-slug`);
      assert.equal(missingRes.status, 404);

      // Old codename slug redirects 301 to meaningful canonical slug, and SSR detail includes poster & metadata
      const oldFrierenRes = await fetch(`${baseUrl}/anime/cobalt-season`, { redirect: "manual" });
      assert.equal(oldFrierenRes.status, 301);
      assert.equal(oldFrierenRes.headers.get("location"), "/anime/frieren-beyond-journeys-end");
      const frierenRes = await fetch(`${baseUrl}/anime/frieren-beyond-journeys-end`);
      assert.equal(frierenRes.status, 200);
      const frierenHtml = await frierenRes.text();
      assert.ok(frierenHtml.includes('id="detail-cover" src="/img/covers/frieren-beyond-journeys-end.jpg"'), "SSR detail includes poster src");
      assert.ok(frierenHtml.includes('SUB 28'), "SSR detail includes SUB 28 badge");
      assert.ok(frierenHtml.includes('<strong>Studios:</strong>'), "SSR detail includes studio metadata");
      const frierenApi = await (await fetch(`${baseUrl}/api/titles/cobalt-season`)).json();
      assert.equal(frierenApi.ok, true);
      assert.equal(frierenApi.title.slug, "frieren-beyond-journeys-end");
      assert.equal(frierenApi.episodes.length, 28);
    });

    await test("SEO: /sitemap.xml lists pretty /anime/<slug> URLs and static pages", async () => {
      const res = await fetch(`${baseUrl}/sitemap.xml`);
      assert.equal(res.status, 200);
      const xml = await res.text();
      assert.ok(xml.includes("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"));
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/</loc>"));
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/home</loc>"));
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/news</loc>"));
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/guides</loc>"));
      assert.ok(!xml.includes("<loc>https://aniflick.duckdns.org/profile</loc>"), "/profile stays excluded from sitemap");
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/anime/kagerou-protocol</loc>"));
      assert.ok(xml.includes("<loc>https://aniflick.duckdns.org/anime/paper-cranes-at-dawn</loc>"));
      assert.ok(!xml.includes("detail.html?slug="), "sitemap must not use detail.html?slug=");
      const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]));
      const paths = urls.map(u => u.pathname);
      assert.equal(new Set(paths).size, paths.length);
      assert.ok(urls.every(u => !u.search));
      assert.deepEqual(paths.filter(p => p.startsWith("/anime/")).sort(),
        db.prepare("SELECT slug FROM titles ORDER BY slug").all().map(t => "/anime/" + t.slug));
      assert.ok(paths.includes("/az-list") && paths.includes("/hindi-dubbed-anime"));
    });

    await test("SEO: static pages include canonical and Open Graph tags", async () => {
      const expectedPaths = [
        "/browse",
        "/genres",
        "/schedule",
        "/news",
        "/guides",
        "/privacy",
        "/terms",
        "/login",
        "/az-list",
        "/faq",
        "/about",
        "/contact",
        "/dmca",
      ];
      for (const pagePath of expectedPaths) {
        const res = await fetch(`${baseUrl}${pagePath}`);
        assert.equal(res.status, 200, `${pagePath} returns 200`);
        const html = await res.text();
        const canonicalUrl = `https://aniflick.duckdns.org${pagePath}`;
        assert.ok(html.includes(`<link rel="canonical" href="${canonicalUrl}">`), `${pagePath} has canonical link`);
        assert.ok(html.includes(`<meta property="og:url" content="${canonicalUrl}">`), `${pagePath} has og:url`);
        assert.ok(html.includes('<meta property="og:type" content="website">'), `${pagePath} has og:type=website`);
        assert.ok(/<meta property="og:title" content="[^"]+">/.test(html), `${pagePath} has og:title`);
        assert.ok(/<meta property="og:description" content="[^"]+">/.test(html), `${pagePath} has og:description`);
      }
    });

    await test("Speed: cinematic intro is opt-in, skippable, and capped", async () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");
      assert.ok(!/\binitAizenIntro\(\)/.test(js), "intro is not invoked automatically");
      assert.ok(js.includes('matchMedia?.("(prefers-reduced-motion: reduce)")'), "intro honors reduced motion");
      assert.ok(js.includes('overlay.addEventListener("pointerdown", finish'), "intro skips immediately on tap/pointerdown");
      assert.ok(js.includes("maxCapTimer = setTimeout(finish, 900)"), "intro duration is hard-capped at 0.9s");
      assert.ok(css.includes(".aizen-intro-overlay.is-exiting {\n  pointer-events: none;"), "exiting overlay stops blocking clicks immediately");
    });

    await test("Player fullscreen: iframe carries fullscreen attrs and Zoko bridge is not linked", async () => {
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const frame = html.match(/<iframe\b[^>]*id="zoko-embed-frame"[^>]*>/s);
      assert.ok(frame, "watch.html must contain #zoko-embed-frame");
      const tag = frame[0];
      assert.ok(tag.includes('allow="fullscreen; autoplay"'), "iframe must allow fullscreen and autoplay");
      assert.ok(tag.includes("allowfullscreen"), "iframe must carry allowfullscreen");
      assert.ok(tag.includes("webkitallowfullscreen"), "iframe must carry webkitallowfullscreen for WebKit");
      assert.ok(tag.includes("mozallowfullscreen"), "iframe must carry mozallowfullscreen");

      const rebuildSrc = js.match(/function rebuildIframe\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(rebuildSrc, "zoro-aizen.js must define rebuildIframe()");
      assert.ok(rebuildSrc[0].includes('setAttribute("allowfullscreen", "")'), "rebuilt iframe keeps allowfullscreen");
      assert.ok(rebuildSrc[0].includes('setAttribute("webkitallowfullscreen", "")'), "rebuilt iframe keeps webkitallowfullscreen");
      assert.ok(rebuildSrc[0].includes('setAttribute("mozallowfullscreen", "")'), "rebuilt iframe keeps mozallowfullscreen");

      /* Never announce parent fullscreen bridge to Zoko: linking st.linked=true
         intercepts native requestFullscreen inside the iframe and fails on
         cross-origin postMessage user-activation checks (desktop & mobile). */
      assert.ok(
        !/sendPlayerCommand\(\{\s*type:\s*"fullscreen"/.test(js),
        "must not link Zoko's cross-origin fullscreen bridge via sendPlayerCommand"
      );

      /* containFocus must not steal focus out of an active fullscreen element. */
      const containSrc = js.match(/const containFocus = \(\) => \{[\s\S]*?\n    \};/);
      assert.ok(containSrc, "containFocus must exist");
      assert.ok(
        containSrc[0].includes("document.fullscreenElement || document.webkitFullscreenElement"),
        "containFocus must yield when fullscreen is active"
      );

      /* WebKit/standard fullscreen support in toggleFullscreen (F key / fallback). */
      const toggleSrc = js.match(/function toggleFullscreen\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(toggleSrc && toggleSrc[0].includes("webkitRequestFullscreen"), "toggleFullscreen supports webkitRequestFullscreen");

      /* Both audited titles resolve cleanly on the API for the watch page. */
      for (const slug of ["paper-cranes-at-dawn", "the-quiet-ward"]) {
        const res = await fetch(`${baseUrl}/api/titles/${slug}`);
        assert.equal(res.status, 200, `${slug} title endpoint returns 200`);
      }
    });

    await test("TVplus first-switch: switchServer rebuilds iframe cleanly, caches episode data, and settles on load", async () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const switchSrc = js.match(/function switchServer\(server[^)]*\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(switchSrc, "zoro-aizen.js must define switchServer(server)");
      assert.ok(switchSrc[0].includes("rebuildIframe()"), "switchServer must rebuild the iframe so sandbox changes take effect on a clean frame");
      assert.ok(
        switchSrc[0].indexOf("rebuildIframe()") < switchSrc[0].indexOf("loadEpisode("),
        "switchServer must rebuild the iframe BEFORE loadEpisode"
      );

      const rebuildSrc = js.match(/function rebuildIframe\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(rebuildSrc && !rebuildSrc[0].includes('fresh.src = "about:blank"'), "rebuildIframe must not queue an about:blank navigation before loadEpisode");

      assert.ok(js.includes("episodeDataCache"), "episodeDataCache avoids redundant episode API waits on server switch");

      const bindSrc = js.match(/function bindIframeListeners\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(bindSrc, "bindIframeListeners must exist");
      assert.ok(
        bindSrc[0].includes('activeServer === "backup"') && bindSrc[0].includes("markPlayerSettled()"),
        "bindIframeListeners must settle backup on non-blank iframe load so settleWatchdog does not abort TVplus while uqload loads"
      );
    });

    await test("Hindi player (Vidstream-3): server option, embed URL, sandbox, CSP, and Multi Audio badge", async () => {
      const html = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");
      const js = readFileSync(ZORO_JS_PATH, "utf8");

      // 1. Server pills in watch.html: Zoko primary, TVplus backup, then hidden Vidstream-3 (Hindi); no Vidstream (Hindi) or Vidmoly
      const zokoIdx = html.indexOf('data-server="zoko"');
      const backupIdx = html.indexOf('data-server="backup"');
      const vidstream3Idx = html.indexOf('data-server="vidstream3"');
      const nxshaIdx = html.indexOf('data-server="nxsha"');
      assert.ok(zokoIdx >= 0 && backupIdx > zokoIdx, "Zoko and TVplus stay first in order");
      assert.ok(vidstream3Idx > backupIdx, "Vidstream-3 (Hindi) follows TVplus");
      assert.ok(nxshaIdx > vidstream3Idx, "Nxsha (Hindi) follows Vidstream-3 (Hindi)");
      assert.ok(html.includes("Nxsha (Hindi)"), "watch.html has Nxsha (Hindi) label");
      assert.ok(!html.includes('data-server="vidstream"'), "watch.html must not have Vidstream (Hindi) button");
      assert.ok(!html.includes("Vidstream (Hindi)"), "watch.html must not have Vidstream (Hindi) label");
      assert.ok(html.includes("Vidstream-3 (Hindi)"), "watch.html has Vidstream-3 (Hindi) label");
      assert.ok(!/vidmoly/i.test(html) && !/vidmoly/i.test(js), "Vidmoly must NOT be added anywhere");
      assert.ok(!/ravok\.buzz/i.test(js), "ravok.buzz must not appear in client JS");
      assert.ok(!/getVidstreamApiPath|probeVidstream\b/.test(js), "dead Vidstream client helpers must be removed");

      // 2. Sandbox attributes on Vidstream-3 iframe block popups and top navigation
      const { PLAYER_IFRAME_SANDBOX, PLAYER_IFRAME_SANDBOX_BY_SERVER } = evalZoroBlock(
        "PLAYER_IFRAME_SANDBOX",
        ["PLAYER_IFRAME_SANDBOX", "PLAYER_IFRAME_SANDBOX_BY_SERVER"]
      );
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.zoko, null, "Zoko remains unsandboxed");
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream, undefined, "removed vidstream has no sandbox entry");
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream3, PLAYER_IFRAME_SANDBOX, "vidstream3 is sandboxed");
      assert.ok(PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream3.includes("allow-scripts"));
      /* allow-same-origin is DELIBERATELY absent (audit B1): with
         allow-scripts it would let a compromised player regain our origin. */
      assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream3.includes("allow-same-origin"));
      assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream3.includes("allow-popups"));
      assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER.vidstream3.includes("allow-top-navigation"));
      /* Nxsha (Hindi) is the ONE user-approved exception (2026-11-29):
         allow-same-origin so its Next.js app can call its own API (the
         API sends no CORS headers — from an opaque origin the player
         never loads). Still no popups / top-navigation. */
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.nxsha, "allow-scripts allow-same-origin allow-forms allow-presentation", "nxsha is sandboxed with the user-approved allow-same-origin exception");
      assert.ok(PLAYER_IFRAME_SANDBOX_BY_SERVER.nxsha.includes("allow-same-origin"));
      assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER.nxsha.includes("allow-popups"));
      assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER.nxsha.includes("allow-top-navigation"));

      // 2b. Nxsha "open in new tab" link (option A): hidden anchor next
      // to the server pills, wired in applyServerUI to the current
      // episode's embed URL while Nxsha is the active server.
      assert.ok(html.includes('id="nxsha-newtab-link"'), "watch.html has the #nxsha-newtab-link anchor");
      const newTabTag = html.match(/<a\b[^>]*id="nxsha-newtab-link"[^>]*>/s);
      assert.ok(newTabTag, "watch.html must contain the nxsha new-tab anchor");
      assert.ok(newTabTag[0].includes('target="_blank"'), "new-tab link opens in a new tab");
      assert.ok(newTabTag[0].includes('rel="noopener"'), "new-tab link uses rel=noopener");
      assert.ok(/\bhidden\b/.test(newTabTag[0]), "new-tab link is hidden by default");
      const applyServerUISrc = js.match(/function applyServerUI\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(applyServerUISrc, "zoro-aizen.js must define applyServerUI()");
      assert.ok(/nxsha-newtab-link/.test(applyServerUISrc[0]), "applyServerUI must wire the nxsha new-tab link");
      assert.ok(/getNxshaEmbedUrl\(titleData, currentEp\)/.test(applyServerUISrc[0]), "new-tab link href must be the current episode's nxsha embed URL");

      // 3. Vidstream-3 API paths, URL builder, and Multi Audio badge visibility logic
      const hindi = evalZoroBlock("HINDI_PLAYER_LOGIC", [
        "isHindiServer",
        "hasHindiPlayers",
        "isHindiBadgeAllowed",
        "isHindiConfirmedAvailable",
        "multiAudioBadge",
        "multiAudioInlineBadge",
        "multiAudioDetailBadge",
        "getVidstream3ApiPath",
        "getVidstream3EmbedUrl",
        "getNxshaEmbedUrl",
      ]);
      assert.equal(hindi.getVidstream3EmbedUrl({ tmdbId: 372058, tmdbMovie: true }, 1),
        "https://blakiteapi.xyz/embed/372058");
      assert.equal(hindi.getVidstream3ApiPath({ tmdbId: 372058, tmdbMovie: true }, 1),
        "/api/hindi/vidstream3?movie=1&tmdbId=372058");
      assert.equal(hindi.isHindiServer("vidstream3"), true);
      assert.equal(hindi.isHindiServer("nxsha"), true, "nxsha is a Hindi server");
      assert.equal(hindi.isHindiServer("zoko"), false);
      assert.equal(hindi.isHindiServer("vidstream"), false);
      assert.equal(hindi.hasHindiPlayers({ tmdbId: 31910 }), true);
      assert.equal(hindi.hasHindiPlayers({ tmdbId: null }), false);
      assert.equal(hindi.hasHindiPlayers(null), false);
      /* The badge shows ONLY when Hindi is confirmed (server hindiAvailable:
         true or a live probe cache hit) — a bare tmdbId no longer suffices. */
      assert.ok(hindi.multiAudioBadge({ tmdbId: 31910, hindiAvailable: true }).includes(">Hindi<"));
      assert.equal(hindi.multiAudioBadge({ tmdbId: 31910 }), "", "unconfirmed availability hides the card badge");
      assert.equal(hindi.multiAudioBadge({ tmdbId: null }), "");
      assert.equal(hindi.multiAudioBadge({ tmdbId: 209867, hindiAvailable: false }), "", "known-unavailable suppresses card Multi Audio badge");
      assert.ok(hindi.multiAudioInlineBadge({ tmdbId: 31910, hindiAvailable: true }).includes(">Hindi<"));
      assert.equal(hindi.multiAudioInlineBadge({ tmdbId: 31910 }), "", "unconfirmed availability hides the inline badge");
      assert.equal(hindi.multiAudioInlineBadge({ tmdbId: null }), "");
      assert.equal(hindi.multiAudioInlineBadge({ tmdbId: 209867, hindiAvailable: false }), "");
      assert.ok(hindi.multiAudioDetailBadge({ tmdbId: 31910, hindiAvailable: true }).includes(">Hindi<"));
      assert.equal(hindi.multiAudioDetailBadge({ tmdbId: 31910 }), "", "unconfirmed availability hides the detail badge");
      assert.equal(hindi.multiAudioDetailBadge({ tmdbId: null }), "");
      assert.equal(hindi.multiAudioDetailBadge({ tmdbId: 209867, hindiAvailable: false }), "");
      assert.equal(hindi.isHindiConfirmedAvailable({ tmdbId: 46260, hindiAvailable: null }), false);
      assert.equal(hindi.isHindiConfirmedAvailable({ tmdbId: 46260, hindiAvailable: true }), true);
      assert.equal(hindi.getVidstream3ApiPath({ tmdbId: 85937 }, 1), "/api/hindi/vidstream3?tmdbId=85937&season=1&episode=1");
      assert.equal(
        hindi.getVidstream3ApiPath({ tmdbId: 120089, tmdbSeason: 1, tmdbEpisodeOffset: 12 }, 1),
        "/api/hindi/vidstream3?tmdbId=120089&season=1&episode=13"
      );
      assert.equal(hindi.getVidstream3EmbedUrl({ tmdbId: 85937 }, 1), "https://blakiteapi.xyz/embed/85937/1-1");
      assert.equal(hindi.getVidstream3ApiPath({ tmdbId: null }, 1), null);
      assert.equal(hindi.getVidstream3EmbedUrl({ tmdbId: null }, 1), null);
      /* Nxsha embed forces Hindi via ?lang=hi and mirrors the Vidstream-3
         season/episode-offset math. */
      assert.equal(hindi.getNxshaEmbedUrl({ tmdbId: 209867 }, 1), "https://nxsha.space/embed/tv/209867/1/1?lang=hi");
      assert.equal(
        hindi.getNxshaEmbedUrl({ tmdbId: 120089, tmdbSeason: 1, tmdbEpisodeOffset: 12 }, 1),
        "https://nxsha.space/embed/tv/120089/1/13?lang=hi"
      );
      assert.equal(hindi.getNxshaEmbedUrl({ tmdbId: null }, 1), null);
      assert.ok(!js.includes("https://animedekho.tv"), "client JS must never reference animedekho.tv");

      // 4. CSP frame-src keeps blakiteapi.xyz and existing origins, and excludes ravok.buzz & animedekho.tv
      const watchRes = await fetch(`${baseUrl}/watch`);
      assert.equal(watchRes.status, 200);
      const csp = watchRes.headers.get("content-security-policy") || "";
      for (const origin of [
        "https://zokoanime.video",
        "https://embed.animetvplus.site",
        "https://challenges.cloudflare.com",
        "https://blakiteapi.xyz",
        "https://nxsha.space",
      ]) {
        assert.ok(csp.includes(origin), `CSP frame-src keeps ${origin}`);
      }
      assert.ok(!csp.includes("ravok.buzz"), "CSP frame-src must not include ravok.buzz");
      assert.ok(!csp.includes("animedekho.tv"), "CSP frame-src must not include animedekho.tv");

      // 5. Catalog titles: Naruto (sea-of-stars) resolves TMDB TV id; A Silent Voice (Film) does not
      const narutoRes = await fetch(`${baseUrl}/api/titles/sea-of-stars`);
      assert.equal(narutoRes.status, 200);
      const narutoJson = await narutoRes.json();
      assert.equal(narutoJson.title.tmdbId, 46260);

      const filmRes = await fetch(`${baseUrl}/api/titles/paper-cranes-at-dawn`);
      assert.equal(filmRes.status, 200);
      const filmJson = await filmRes.json();
      assert.equal(filmJson.title.tmdbId, null);

      // 6. Live AniList queries include externalLinks and extract TMDB TV links, falling back to null when absent
      mockAniList({
        mediaById: {
          987111: fakeMedia({
            id: 987111,
            idMal: 987111,
            externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/280042" }],
          }),
          987222: fakeMedia({
            id: 987222,
            idMal: 987222,
            externalLinks: [],
          }),
        },
      });
      const liveWithTmdb = await fetch(`${baseUrl}/api/live/987111`);
      assert.equal(liveWithTmdb.status, 200);
      assert.equal((await liveWithTmdb.json()).title.tmdbId, 280042);
      assert.ok(
        anilistRequests.some((r) => String(r.query || "").includes("externalLinks")),
        "AniList Media query requests externalLinks"
      );

      const liveWithoutTmdb = await fetch(`${baseUrl}/api/live/987222`);
      assert.equal(liveWithoutTmdb.status, 200);
      assert.equal((await liveWithoutTmdb.json()).title.tmdbId, null);
    });

    await test("Served zoro-aizen.js contains the Nxsha embed builder and the TVplus spinner hide", async () => {
      const res = await fetch(`${baseUrl}/js/zoro-aizen.js?v=44`);
      assert.equal(res.status, 200);
      const served = await res.text();
      assert.ok(served.includes("getNxshaEmbedUrl"), "served JS has the Nxsha embed URL builder");
      assert.ok(served.includes("/embed/tv/"), "served JS builds nxsha.space embed URLs");
      assert.ok(served.includes("NXSHA_ORIGIN"), "served JS defines the nxsha origin");
      /* TVplus embeds FlixCloud, which needs its origin (allow-same-origin)
         to load its module scripts; the backup load branch still hides the
         spinner/cover itself so a slow ready message never leaves the
         "Loading stream…" overlay over the video. */
      assert.ok(
        served.includes("Hide the spinner on iframe load; TVplus also posts a ready"),
        "served JS hides the spinner on TVplus iframe load"
      );
    });

    await test("Search dropdown ranking: exact > prefix > substring, across romaji/english titles", () => {
      const { searchMatchTier, rankSearchResults } = evalZoroBlock("SEARCH_RANKING_LOGIC", [
        "searchMatchTier",
        "rankSearchResults",
      ]);
      assert.equal(searchMatchTier({ name: "Naruto" }, "naruto"), 3, "exact match is tier 3");
      assert.equal(searchMatchTier({ name: "Naruto: Shippuden" }, "naruto"), 2, "prefix match is tier 2");
      assert.equal(searchMatchTier({ name: "Boruto: Naruto Next Generations" }, "naruto"), 1, "substring is tier 1");
      assert.equal(searchMatchTier({ name: "One Piece" }, "naruto"), 0, "no match is tier 0");
      assert.equal(searchMatchTier({ romajiTitle: "Naruto" }, "naruto"), 3, "romaji title counts");
      const ranked = rankSearchResults(
        [{ name: "Boruto: Naruto Next Generations" }, { name: "Naruto: Shippuden" }, { name: "Naruto" }],
        "naruto"
      ).map((t) => t.name);
      assert.deepEqual(ranked, ["Naruto", "Naruto: Shippuden", "Boruto: Naruto Next Generations"]);
    });

    await test("Browse genre filter: genre=isekai reaches AniList as tag_in, never genre_in", async () => {
      const { normalizeBrowseArgs } = await import("../src/anilist.js");
      const args = normalizeBrowseArgs({ genre: "isekai" });
      assert.deepEqual(args.genres, [], "isekai must not be sent as a genre");
      assert.deepEqual(args.tags, ["Isekai"], "isekai must be sent as a tag");
      mockAniList({ mediaList: [fakeMedia()] });
      await fetch(`${baseUrl}/api/browse?genre=isekai`);
      const request = anilistRequests[0];
      assert.ok(request.query.includes("tag_in: $tag"), "isekai browse must query tag_in");
      assert.deepEqual(request.variables.tag, ["Isekai"]);
      resetAniListMock();
    });

    await test("Hindi endpoint: GET /api/hindi/vidstream is removed and returns 404", async () => {
      const removedRes = await fetch(`${baseUrl}/api/hindi/vidstream?tmdbId=280042&season=1&episode=1`);
      assert.equal(removedRes.status, 404);
    });

    await test("Hindi endpoint: GET /api/hindi/vidstream3 checks availability, caches briefly, updates hindiAvailable, and fails open on network errors", async () => {
      let calls = 0;
      let mode = "normal";
      const stub = http.createServer((req, res) => {
        calls++;
        if (mode === "error") {
          res.writeHead(500);
          res.end("err");
          return;
        }
        if (req.url === "/embed/209867/1-1") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<script>window.CFG={"err":"Content not available","dataId":""};</script><script>showMsg('<h1>Video Unavailable</h1>');</script>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<script>window.CFG={"err":"","dataId":"fww1/46/s8/2/W/W/-/a/WW-aA"};</script><script>showMsg('<h1>Video Unavailable</h1>');</script>`);
      });
      await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
      const { port } = stub.address();
      _setHindiOriginsForTests({ blakite: `http://127.0.0.1:${port}` });
      clearHindiCaches();
      try {
        const bad = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=0&season=1&episode=1`);
        assert.equal(bad.status, 400);

        const unavailRes = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=209867&season=1&episode=1`);
        assert.equal(unavailRes.status, 200);
        const unavailJson = await unavailRes.json();
        assert.equal(unavailJson.available, false);
        assert.equal(unavailJson.embedUrl, null);

        // Cached second request does not hit upstream again
        const callsBefore = calls;
        const cachedRes = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=209867&season=1&episode=1`);
        assert.equal((await cachedRes.json()).available, false);
        assert.equal(calls, callsBefore, "availability check should be cached briefly");

        // Working title (207332 Sakamoto Days — official Hindi dub, Vidstream-3-only)
        // returns available: true even though JS contains 'Video Unavailable'
        const availRes = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=207332&season=1&episode=1`);
        assert.equal(availRes.status, 200);
        const availJson = await availRes.json();
        assert.equal(availJson.available, true);
        assert.ok(availJson.embedUrl.endsWith("/embed/207332/1-1"));

        // All player Hindi is shown again (user order 2026-11-29, reversing
        // the official-only gate): Wild Last Boss (280042) IS carried by
        // Vidstream-3, so the probe must report available. (It is also
        // officially Hindi dubbed on Crunchyroll — ANN, Sept 2025 — the
        // anilumi list behind the removed gate had missed it.)
        const bossProbeRes = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=280042&season=1&episode=1`);
        assert.equal(bossProbeRes.status, 200);
        const bossProbeJson = await bossProbeRes.json();
        assert.equal(bossProbeJson.available, true);
        assert.ok(bossProbeJson.embedUrl.endsWith("/embed/280042/1-1"));

        // Live API responses reflect known Vidstream-3 availability from cache, but
        // Nitro is a separate Hindi source: Frieren's Vidstream-3 copy is missing
        // yet it stays Hindi-available via Nitro (hindiNitro: true).
        mockAniList({
          mediaById: {
            987333: fakeMedia({
              id: 987333,
              idMal: 987333,
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/209867" }],
            }),
            987444: fakeMedia({
              id: 987444,
              idMal: 987444,
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/207332" }],
            }),
            987555: fakeMedia({
              id: 987555,
              idMal: 987555,
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/280042" }],
            }),
          },
        });
        const frierenLive = await (await fetch(`${baseUrl}/api/live/987333`)).json();
        assert.equal(frierenLive.title.hindiAvailable, true, "Frieren stays Hindi-available via Nitro even when Vidstream-3 has no copy");
        assert.equal(frierenLive.title.hindiNitro, true, "Frieren is Nitro-carried");
        const bossLive = await (await fetch(`${baseUrl}/api/live/987444`)).json();
        assert.equal(bossLive.title.hindiAvailable, true, "Sakamoto Days cached available must surface as hindiAvailable: true");
        assert.equal(bossLive.title.hindiNitro, false, "Sakamoto Days has no Nitro copy");
        const wildBossLive = await (await fetch(`${baseUrl}/api/live/987555`)).json();
        assert.equal(wildBossLive.title.hindiAvailable, true, "Wild Last Boss is Vidstream-3-carried — Hindi shows");
        assert.equal(wildBossLive.title.hindiNitro, false, "Wild Last Boss has no Nitro copy");

        // /api/search results also surface hindiAvailable for pure live results
        mockAniList({
          mediaList: [
            fakeMedia({
              id: 987333,
              idMal: 987333,
              title: { english: "Frieren Test", romaji: "Frieren Test" },
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/209867" }],
            }),
            fakeMedia({
              id: 987444,
              idMal: 987444,
              title: { english: "Sakamoto Days Test", romaji: "Sakamoto Days Test" },
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/207332" }],
            }),
          ],
        });
        const searchRes = await (await fetch(`${baseUrl}/api/search?q=test`)).json();
        assert.equal(searchRes.results[0].hindiAvailable, true, "Frieren search result stays Hindi-available via Nitro");
        assert.equal(searchRes.results[0].hindiNitro, true);
        assert.equal(searchRes.results[1].hindiAvailable, true);
        assert.equal(searchRes.results[1].hindiNitro, false, "Sakamoto Days search result has no Nitro copy");

        // Transient upstream failure fails open (available: true, checked: false)
        // — tested on an OFFICIAL title (Your Name., 372058) so the official gate passes.
        mode = "error";
        const failOpenRes = await fetch(`${baseUrl}/api/hindi/vidstream3?tmdbId=372058&season=1&episode=1`);
        assert.equal(failOpenRes.status, 200);
        const failOpenJson = await failOpenRes.json();
        assert.equal(failOpenJson.available, true);
        assert.equal(failOpenJson.checked, false);
      } finally {
        _setHindiOriginsForTests();
        clearHindiCaches();
        stub.close();
      }
    });

    await test("No auto-scroll on server switch: switchServer skips scrollIntoView and bindIframeListeners does not scroll", async () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");
      const switchSrc = js.match(/function switchServer\(server[^)]*\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(switchSrc, "switchServer must exist");
      assert.ok(switchSrc[0].includes("skipScroll: true"), "switchServer must pass { skipScroll: true } to loadEpisode");
      assert.ok(!/scrollIntoView|scrollTo\(/.test(switchSrc[0]), "switchServer must never call scrollIntoView or scrollTo");

      const loadSrc = js.match(/async function loadEpisode\([\s\S]*?\n    \}/);
      assert.ok(loadSrc, "loadEpisode must exist");
      assert.ok(/!opts\.skipScroll\s*&&\s*epChanged/.test(loadSrc[0]), "loadEpisode must guard scrollIntoView with !opts.skipScroll && epChanged");

      const bindSrc = js.match(/function bindIframeListeners\(\)\s*\{[\s\S]*?\n    \}/);
      assert.ok(bindSrc && !/scrollIntoView|scrollTo\(/.test(bindSrc[0]), "bindIframeListeners must never scroll");
    });

    await test("Multi Audio badge renders on homepage Top 10 and all card renderers using server tmdbId", async () => {
      const js = readFileSync(ZORO_JS_PATH, "utf8");

      // Top 10 carousel renders multiAudioBadge(t)
      const top10Src = js.match(/async function initTopTenTabs\(\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(top10Src && top10Src[0].includes("multiAudioBadge(t)"), "Top 10 carousel must render multiAudioBadge(t)");
      assert.ok(top10Src[0].includes("trending-card-meta"), "Top 10 carousel must use trending-card-meta spacing");

      // Column items, search dropdown, schedule cards, and spotlight all render Multi Audio badge
      assert.ok(js.includes("multiAudioInlineBadge(t)"), "column/search renderers must include multiAudioInlineBadge(t)");
      assert.ok(js.includes("multiAudioInlineBadge(real)"), "schedule cards must include multiAudioInlineBadge(real)");
      assert.ok(js.includes("multiAudioDetailBadge(t)"), "spotlight slides must include multiAudioDetailBadge(t)");

      // Server browse/search/airing responses carry tmdbId
      mockAniList({
        mediaList: [
          fakeMedia({
            id: 1735,
            idMal: 1735,
            title: { english: "Naruto: Shippuden", romaji: "Naruto: Shippuuden" },
            format: "TV",
          }),
          fakeMedia({
            id: 20954,
            idMal: 28851,
            title: { english: "A Silent Voice", romaji: "Koe no Katachi" },
            format: "MOVIE",
          }),
        ],
      });
      const browseRes = await fetch(`${baseUrl}/api/browse?sort=trending&perPage=10&page=1`);
      assert.equal(browseRes.status, 200);
      const browseJson = await browseRes.json();
      assert.equal(browseJson.results[0].tmdbId, 31910);
      assert.equal(browseJson.results[1].tmdbId, null);
    });

    await test("Mobile homepage carousel CSS prevents cramped overlap at <=480px and <=390px", async () => {
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");
      assert.ok(css.includes("@media (max-width: 480px)"), "CSS must include <=480px mobile breakpoint");
      assert.ok(css.includes("@media (max-width: 390px)"), "CSS must include <=390px mobile breakpoint");
      assert.ok(css.includes(".trending-card-meta"), "CSS must style .trending-card-meta");
      assert.ok(css.includes(".badge-mini-multi-audio-inline"), "CSS must style .badge-mini-multi-audio-inline");
      assert.ok(
        /@media\s*\(max-width:\s*480px\)[\s\S]*?\.trending-nav\s*\{[^}]*position:\s*static;/m.test(css),
        "mobile <=480px carousel nav must un-float (position: static) so arrows do not overlap cards"
      );
    });

    await test("Watch page live title (?live=177709&ep=1): first load succeeds, 12 episodes render, Vidstream-3 probes on load, Zoko URL & TVplus auto-fallback work", async () => {
      const watchBootPath = fileURLToPath(new URL("../../ani-verse/js/watch-boot.js", import.meta.url));
      const watchBootSrc = readFileSync(watchBootPath, "utf8");
      const zoroJsSrc = readFileSync(ZORO_JS_PATH, "utf8");

      // Sanity check: no stray undeclared wlBtn reference remains in zoro-aizen.js
      assert.ok(!/\bwlBtn\b/.test(zoroJsSrc), "zoro-aizen.js must not reference removed wlBtn variable");

      // Set up Vidstream-3 stub returning available=true for tmdbId 207332 (Sakamoto Days — official Hindi dub)
      const hindiStub = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        if (req.url === "/embed/207332/1-1") {
          res.end(`<script>window.CFG={"err":"","dataId":"sakamoto-ep-1"};</script>`);
          return;
        }
        res.end(`<script>window.CFG={"err":"Content not available","dataId":""};</script>`);
      });
      await new Promise((resolve) => hindiStub.listen(0, "127.0.0.1", resolve));
      const hindiPort = hindiStub.address().port;
      _setHindiOriginsForTests({ blakite: `http://127.0.0.1:${hindiPort}` });
      clearHindiCaches();

      function createStorage() {
        const store = new Map();
        return {
          getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
          setItem: (k, v) => store.set(String(k), String(v)),
          removeItem: (k) => store.delete(String(k)),
        };
      }

      function createClassList(el) {
        const set = new Set();
        return {
          add: (...names) => names.forEach((n) => set.add(n)),
          remove: (...names) => names.forEach((n) => set.delete(n)),
          toggle: (n, force) => {
            if (force === undefined) {
              if (set.has(n)) { set.delete(n); return false; }
              set.add(n); return true;
            }
            if (force) set.add(n); else set.delete(n);
            return !!force;
          },
          contains: (n) => set.has(n),
          _set: set,
        };
      }

      function runWatchHarness({
        zokoHealthy = true, liveFailuresBeforeOk = 0, curated = false, preferredTrack = "sub",
      } = {}) {
        const timers = [];
        const intervals = [];
        const byId = new Map();
        const docListeners = new Map();
        const winListeners = new Map();

        function makeEl(tag, id = "", attrs = {}) {
          const el = {
            tagName: String(tag || "DIV").toUpperCase(),
            id,
            textContent: "",
            _innerHTML: "",
            hidden: false,
            disabled: false,
            checked: attrs.checked ?? false,
            value: "",
            style: {},
            dataset: Object.assign({}, attrs.dataset || {}),
            attributes: new Map(),
            children: [],
            parentNode: null,
            className: attrs.className || "",
            _listeners: new Map(),
            addEventListener(type, fn) {
              if (!this._listeners.has(type)) this._listeners.set(type, []);
              this._listeners.get(type).push(fn);
            },
            setAttribute(k, v) {
              this.attributes.set(String(k), String(v));
              if (k === "id") { this.id = String(v); byId.set(this.id, this); }
              if (k === "class") this.className = String(v);
            },
            getAttribute(k) {
              if (k === "src") return this.src ?? null;
              return this.attributes.has(String(k)) ? this.attributes.get(String(k)) : null;
            },
            removeAttribute(k) { this.attributes.delete(String(k)); },
            appendChild(child) {
              child.parentNode = this;
              this.children.push(child);
              return child;
            },
            remove() {
              if (this.parentNode && Array.isArray(this.parentNode.children)) {
                const idx = this.parentNode.children.indexOf(this);
                if (idx >= 0) this.parentNode.children.splice(idx, 1);
              }
              if (this.id && byId.get(this.id) === this) byId.delete(this.id);
            },
            replaceChild(next, prev) {
              next.parentNode = this;
              const idx = this.children.indexOf(prev);
              if (idx >= 0) this.children[idx] = next;
              if (prev.id && byId.get(prev.id) === prev) byId.set(prev.id, next);
              return prev;
            },
            closest() { return null; },
            focus() {},
            scrollIntoView() {},
            querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
            querySelectorAll(sel) {
              const out = [];
              const visit = (node) => {
                for (const c of node.children || []) {
                  if (sel.startsWith(".") && c.className && c.className.split(/\s+/).includes(sel.slice(1))) {
                    out.push(c);
                  } else if (sel === "input[data-setting]" && c.tagName === "INPUT" && c.dataset.setting) {
                    out.push(c);
                  } else if (sel.startsWith("#") && c.id === sel.slice(1)) {
                    out.push(c);
                  }
                  visit(c);
                }
              };
              visit(this);
              if (sel.startsWith("#") && out.length === 0) {
                const target = byId.get(sel.slice(1));
                if (target) out.push(target);
              }
              return out;
            },
          };
          el.classList = createClassList(el);
          if (attrs.className) attrs.className.split(/\s+/).filter(Boolean).forEach((c) => el.classList.add(c));
          Object.defineProperty(el, "innerHTML", {
            get() { return this._innerHTML; },
            set(val) {
              this._innerHTML = String(val || "");
              this.children = [];
              const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
              let m;
              while ((m = btnRe.exec(this._innerHTML)) !== null) {
                const attrStr = m[1] || "";
                const cls = (attrStr.match(/class="([^"]*)"/) || [])[1] || "";
                const btnId = (attrStr.match(/id="([^"]*)"/) || [])[1] || "";
                const epMatch = attrStr.match(/data-ep="([^"]*)"/);
                const btn = makeEl("button", btnId, {
                  className: cls,
                  dataset: epMatch ? { ep: epMatch[1] } : {},
                });
                btn.textContent = m[2].replace(/<[^>]+>/g, " ").trim();
                this.appendChild(btn);
              }
            },
          });
          if (id) byId.set(id, el);
          return el;
        }

        const body = makeEl("body");
        const stage = makeEl("div", "zoro-video-stage");
        const playerWrap = makeEl("div", "player-wrap");
        const iframe = makeEl("iframe", "zoko-embed-frame");
        iframe.src = "about:blank";
        playerWrap.appendChild(iframe);
        const coverOverlay = makeEl("div", "video-cover-overlay");
        const bigPlay = makeEl("button", "", { className: "player-big-play" });
        const coverBadge = makeEl("div", "player-cover-badge");
        coverOverlay.appendChild(bigPlay);
        coverOverlay.appendChild(coverBadge);
        const spinner = makeEl("div", "zoko-player-spinner"); spinner.hidden = true;
        const overlay = makeEl("div", "zoko-player-overlay"); overlay.hidden = true;
        makeEl("h3", "zoko-overlay-title");
        makeEl("p", "zoko-overlay-text");
        makeEl("button", "zoko-overlay-action");
        makeEl("div", "zoko-resume-note").hidden = true;

        const dataError = makeEl("div", "watch-data-error"); dataError.hidden = true;
        makeEl("span", "watch-data-error-text");
        makeEl("button", "watch-data-error-retry");
        makeEl("span", "watch-anime-title");
        makeEl("h1", "watch-anime-title-h1");
        makeEl("p", "watch-ep-subtitle");
        makeEl("p", "watch-anime-desc");
        makeEl("div", "watch-anime-badges").hidden = true;
        makeEl("div", "zoro-episodes-grid");
        const rangeTabs = makeEl("div", "", { className: "ep-range-tabs" });
        makeEl("input", "ep-search-input");
        makeEl("button", "btn-prev-ep");
        makeEl("button", "btn-next-ep");
        makeEl("span", "track-label");
        makeEl("div", "zoko-fallback-note").hidden = true;
        makeEl("div", "zoko-toasts");
        makeEl("div", "watch-discussion");
        makeEl("div", "detail-recommendations");
        makeEl("section", "watch-recommendations-section").hidden = true;
        makeEl("a", "watch-detail-link");
        for (const id of [
          "watch-detail-status", "watch-detail-studios", "watch-detail-aired",
          "watch-detail-season", "watch-detail-season-row", "watch-detail-year",
          "watch-detail-score", "watch-detail-episodes", "watch-detail-duration",
          "watch-detail-next", "watch-detail-next-row",
        ]) makeEl("span", id);

        const serverSwitcher = makeEl("div", "zoko-server-switcher");
        const zokoPill = makeEl("button", "", { className: "server-pill active", dataset: { server: "zoko" } });
        const backupPill = makeEl("button", "", { className: "server-pill", dataset: { server: "backup" } });
        const vidstream3Pill = makeEl("button", "", { className: "server-pill", dataset: { server: "vidstream3" } });
        vidstream3Pill.hidden = true;
        serverSwitcher.appendChild(zokoPill);
        serverSwitcher.appendChild(backupPill);
        serverSwitcher.appendChild(vidstream3Pill);

        const trackSwitcher = makeEl("div", "zoko-track-switcher");
        trackSwitcher.appendChild(makeEl("button", "", { className: "server-pill active", dataset: { track: "sub" } }));
        trackSwitcher.appendChild(makeEl("button", "", { className: "server-pill", dataset: { track: "hsub" } }));
        trackSwitcher.appendChild(makeEl("button", "", { className: "server-pill", dataset: { track: "dub" } }));

        const settingToggles = makeEl("div", "zoko-setting-toggles");
        for (const key of ["autoplay", "autoskip", "autonext"]) {
          settingToggles.appendChild(makeEl("input", "", { checked: true, dataset: { setting: key } }));
        }

        const document = {
          body,
          documentElement: makeEl("html"),
          visibilityState: "visible",
          activeElement: null,
          fullscreenElement: null,
          fullscreenEnabled: true,
          getElementById: (id) => byId.get(id) || null,
          querySelector: (sel) => {
            if (sel === ".ep-range-tabs") return rangeTabs;
            if (sel === ".player-big-play") return bigPlay;
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) || null;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel === "#zoro-episodes-grid .ep-btn") return byId.get("zoro-episodes-grid").querySelectorAll(".ep-btn");
            return [];
          },
          createElement: (tag) => makeEl(tag),
          dispatchEvent: () => true,
          addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
          },
        };

        let liveCalls = 0;
        let vidstream3ProbeCalls = 0;
        const zokoProbeUrls = [];
        const requestedPaths = [];
        let resolveDub;
        const pendingDub = new Promise((resolve) => { resolveDub = resolve; });
        const search = curated ? "?slug=watch-startup-test&ep=1" : "?live=177709&ep=1";

        const windowObj = {
          location: { search, href: `https://aniflick.duckdns.org/watch${search}`, origin: "https://aniflick.duckdns.org" },
          history: { replaceState: () => {} },
          outerWidth: 1280, innerWidth: 1280, outerHeight: 800, innerHeight: 800,
          scrollY: 0,
          matchMedia: () => ({ matches: false }),
          dispatchEvent: () => true,
          addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
          },
        };
        windowObj.document = document;
        windowObj.localStorage = createStorage();
        windowObj.sessionStorage = createStorage();
        windowObj.localStorage.setItem("aizen_intro_seen", "1");
        windowObj.localStorage.setItem("av_zoko_track", preferredTrack);

        const sandboxFetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.startsWith("https://zokoanime.video/")) {
            zokoProbeUrls.push(url);
            if (!zokoHealthy) {
              throw new TypeError("Failed to fetch (ERR_INVALID_RESPONSE)");
            }
            return new Response("", { status: 200 });
          }
          if (url.startsWith("/")) {
            requestedPaths.push(url);
            if (curated && url === "/api/titles/watch-startup-test") {
              return jsonResponse({
                title: { slug: "watch-startup-test", malId: 58939, title: "Startup Test", episodes: 1 },
                episodes: [{ ep_num: 1, title: "Pilot" }],
              });
            }
            if (curated && url === "/api/titles/watch-startup-test/episodes/1") {
              return jsonResponse({ episode: { epNum: 1, title: "Pilot", durationSec: 1440, savedPositionSec: 85 } });
            }
            if (curated && url === "/api/dub-availability/watch-startup-test/1") return pendingDub;
            if (url.startsWith("/api/live/")) {
              liveCalls++;
              if (liveCalls <= liveFailuresBeforeOk) {
                return jsonResponse({ ok: false, error: "search_busy" }, 502);
              }
            }
            if (url.startsWith("/api/hindi/vidstream3")) {
              vidstream3ProbeCalls++;
            }
            return realFetch(`${baseUrl}${url}`, init);
          }
          return realFetch(input, init);
        };

        const context = {
          window: windowObj,
          self: windowObj,
          document,
          location: windowObj.location,
          navigator: { maxTouchPoints: 0 },
          localStorage: windowObj.localStorage,
          sessionStorage: windowObj.sessionStorage,
          URLSearchParams,
          URL,
          AbortController,
          CustomEvent: typeof CustomEvent !== "undefined" ? CustomEvent : function CustomEvent(t, d) { return { type: t, detail: d && d.detail }; },
          Event: typeof Event !== "undefined" ? Event : function Event(t) { return { type: t }; },
          fetch: sandboxFetch,
          console,
          Math, Number, String, Boolean, Array, Object, Map, Set, Date, JSON, Promise, RegExp, Error,
          encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN, isFinite,
          setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; },
          clearTimeout: (t) => clearTimeout(t),
          setInterval: (fn, ms) => { const iv = setInterval(fn, ms); intervals.push(iv); return iv; },
          clearInterval: (iv) => clearInterval(iv),
        };
        windowObj.window = windowObj;

        vm.runInNewContext(watchBootSrc, context, { filename: "watch-boot.js" });
        vm.runInNewContext(zoroJsSrc, context, { filename: "zoro-aizen.js" });

        return {
          byId,
          zokoPill,
          backupPill,
          vidstream3Pill,
          rangeTabs,
          zokoProbeUrls,
          requestedPaths,
          finishDub: (available) => resolveDub(jsonResponse({ available })),
          getLiveCalls: () => liveCalls,
          getVidstream3ProbeCalls: () => vidstream3ProbeCalls,
          triggerDomContentLoaded: async () => {
            for (const fn of docListeners.get("DOMContentLoaded") || []) {
              fn();
            }
            // Allow async initWatchPage + probeVidstream3 + fallback switches to settle
            for (let i = 0; i < 15; i++) {
              await new Promise((r) => setTimeout(r, 35));
            }
          },
          cleanup: () => {
            timers.forEach((t) => clearTimeout(t));
            intervals.forEach((iv) => clearInterval(iv));
          },
        };
      }

      try {
        mockAniList({
          mediaById: {
            177709: fakeMedia({
              id: 177709,
              idMal: 58939,
              title: { english: "Sakamoto Days", romaji: "SAKAMOTO DAYS" },
              episodes: 12,
              duration: 23,
              format: "ONA",
              status: "FINISHED",
              nextAiringEpisode: null,
              externalLinks: [{ id: 1, site: "TMDB", type: "TV", url: "https://www.themoviedb.org/tv/207332" }],
            }),
          },
        });

        // A slow optional resolver must not block Sub, and a saved Dub
        // preference gets a bounded startup wait without switching mid-play.
        for (const preferredTrack of ["sub", "dub"]) {
          const run = runWatchHarness({ curated: true, preferredTrack });
          try {
            const title = "/api/titles/watch-startup-test";
            assert.deepEqual(run.requestedPaths, [title, title + "/episodes/1"], "prefetch both required requests before DOMContentLoaded");
            await run.triggerDomContentLoaded();
            const frame = run.byId.get("zoko-embed-frame");
            if (preferredTrack === "sub") {
              assert.match(frame.src, /\/sub\?/);
            } else {
              assert.equal(frame.src, "about:blank", "a saved Dub preference gets a brief chance to resolve");
              await new Promise((resolve) => setTimeout(resolve, 1150));
              assert.match(frame.src, /\/sub\?/, "slow Dub probe cannot indefinitely block startup");
              run.finishDub(true);
              await new Promise((resolve) => setTimeout(resolve, 30));
              assert.match(frame.src, /\/sub\?/, "a late probe must not switch the playing track");
            }
            assert.equal(run.requestedPaths.filter((path) => path === title + "/episodes/1").length, 1);
            assert.equal(run.requestedPaths.filter((path) => path.startsWith("/api/dub-availability/")).length, 1);
          } finally {
            run.finishDub(false);
            run.cleanup();
          }
        }

        // Case A: First load with transient 502 -> retries automatically, no first-load error,
        // 12 episodes render, Vidstream-3 button visible on load, Zoko URL uses MAL 58939.
        const healthyRun = runWatchHarness({ zokoHealthy: true, liveFailuresBeforeOk: 1 });
        try {
          await healthyRun.triggerDomContentLoaded();
          assert.equal(healthyRun.byId.get("watch-data-error").hidden, true, "first load must not show watch-data-error");
          assert.equal(healthyRun.byId.get("watch-anime-title-h1").textContent, "Sakamoto Days");
          assert.ok(healthyRun.getLiveCalls() >= 2, "transient 502 on /api/live/:id is retried automatically");

          const epGrid = healthyRun.byId.get("zoro-episodes-grid");
          const epBtns = epGrid.querySelectorAll(".ep-btn");
          assert.equal(epBtns.length, 12, "live title episode list must render all 12 episodes");
          assert.ok(healthyRun.rangeTabs.innerHTML.includes("001 - 012"), "range tab reflects 12 episodes");
          assert.ok(epBtns[0].className.includes("active"), "episode 1 button is active");
          assert.equal(epBtns[0].textContent, "1", "episode 1 button shows compact number only");
          assert.equal(epBtns[11].textContent, "12", "episode 12 button shows compact number only");
          assert.ok(epGrid.innerHTML.includes('aria-label="Episode 1"'), "episode button keeps aria-label");
          assert.ok(!epGrid.innerHTML.includes("ep-btn-title"), "episode button omits visible title row text");
          assert.ok(!epGrid.innerHTML.includes("Loading episodes"), "episode grid must not stay stuck on Loading episodes");

          // Search show/hide uses "" (grid-compatible) instead of "flex"
          const epSearch = healthyRun.byId.get("ep-search-input");
          const onInput = (epSearch._listeners.get("input") || [])[0];
          assert.ok(onInput, "ep-search-input binds input listener");
          epSearch.value = "5";
          onInput();
          assert.equal(epBtns[4].classList.contains("is-ep-jump-match"), true, "numeric search highlights episode 5");
          assert.equal(epBtns[0].style.display, "", "numeric search resets display to empty string (not flex)");
          epSearch.value = "999";
          onInput();
          assert.equal(epBtns[0].style.display, "none", "out-of-range search hides buttons");
          epSearch.value = "";
          onInput();
          assert.equal(epBtns[0].style.display, "", "clearing search restores display with empty string (not flex)");

          assert.ok(healthyRun.getVidstream3ProbeCalls() >= 1, "Vidstream-3 availability is probed automatically on title load");
          assert.equal(healthyRun.vidstream3Pill.hidden, false, "Vidstream-3 (Hindi) button is visible on load without clicking Play");
          assert.ok(healthyRun.byId.get("watch-anime-badges").innerHTML.includes(">Hindi<"), "Multi Audio badge renders on load");

          const frame = healthyRun.byId.get("zoko-embed-frame");
          assert.ok(
            frame.src.startsWith("https://zokoanime.video/stream/mal/58939/1/sub?"),
            `Zoko URL for live title must use MAL id 58939, got: ${frame.src}`
          );
        } finally {
          healthyRun.cleanup();
        }

        // Case B: Zoko outage (fetch rejects like ERR_INVALID_RESPONSE) -> automatically falls back to TVplus
        const outageRun = runWatchHarness({ zokoHealthy: false, liveFailuresBeforeOk: 0 });
        try {
          await outageRun.triggerDomContentLoaded();
          assert.equal(outageRun.byId.get("watch-data-error").hidden, true);
          const frame = outageRun.byId.get("zoko-embed-frame");
          assert.ok(
            frame.src.startsWith("https://embed.animetvplus.site/home/embed/mal/58939/1?"),
            `when Zoko fails, player must auto-switch to TVplus, got: ${frame.src}`
          );
          assert.equal(outageRun.backupPill.classList.contains("active"), true, "TVplus pill becomes active on fallback");
          assert.equal(outageRun.byId.get("zoko-fallback-note").hidden, false, "fallback notice is shown with Back to Zoko option");
          assert.equal(outageRun.vidstream3Pill.hidden, false, "Vidstream-3 stays visible after TVplus fallback");
        } finally {
          outageRun.cleanup();
        }
      } finally {
        _setHindiOriginsForTests();
        clearHindiCaches();
        hindiStub.close();
      }
    });

    /* ======================================================================
       SECURITY AUDIT 2026-11-29 — regression tests for the confirmed
       findings (see SECURITY-AUDIT-2026-11-29.md). Each test names the
       finding it pins so a future refactor cannot silently re-open it.
       ====================================================================== */

    // C1: X-Forwarded-For spoofing must not defeat IP rate limits. The app
    // trusts exactly one proxy hop, so the LAST XFF entry (the one Caddy
    // appends) is req.ip — a client-supplied leftmost entry is ignored.
    await test("AUDIT C1: spoofed X-Forwarded-For cannot bypass the register rate limit", async () => {
      const stamp = Date.now();
      const exhaustedIp = "203.0.113.77";
      for (let i = 0; i < 5; i++) {
        const r = await postJson("/api/auth/register", { email: `audit-c1-${stamp}-${i}@example.com`, password: "password123", name: "C1" }, exhaustedIp);
        assert.equal(r.status, 201, `registration ${i + 1} from the exhausted IP succeeds`);
      }
      const sixth = await postJson("/api/auth/register", { email: `audit-c1-${stamp}-5@example.com`, password: "password123", name: "C1" }, exhaustedIp);
      assert.equal(sixth.status, 429, "6th registration from the same IP is rate-limited");
      /* Spoof: a fresh-looking leftmost entry in front of the exhausted IP
         must NOT reset the bucket — the last entry is the real client. */
      const spoofed = await postJson("/api/auth/register", { email: `audit-c1-${stamp}-spoof@example.com`, password: "password123", name: "C1" }, `198.51.100.201, ${exhaustedIp}`);
      assert.equal(spoofed.status, 429, "spoofed leftmost XFF entry does not bypass the limit");
      /* Control: the spoofed address on its own is a fresh IP. */
      const control = await postJson("/api/auth/register", { email: `audit-c1-${stamp}-control@example.com`, password: "password123", name: "C1" }, "198.51.100.201");
      assert.equal(control.status, 201, "the spoofed address alone is a fresh IP");
      db.prepare("DELETE FROM users WHERE email LIKE ?").run(`audit-c1-${stamp}-%@example.com`);
    });

    // C4: registering an existing email must not leak account existence.
    await test("AUDIT C4: registering an existing email returns a generic 200, no user, no session", async () => {
      const stamp = Date.now();
      const email = `audit-c4-${stamp}@example.com`;
      const first = await postJson("/api/auth/register", { email, password: "password123", name: "C4" }, "203.0.113.78");
      assert.equal(first.status, 201);
      const again = await postJson("/api/auth/register", { email, password: "password123", name: "C4" }, "203.0.113.79");
      assert.equal(again.status, 200, "existing email answers 200, not 409");
      const body = await again.json();
      assert.equal(body.user, undefined, "no user object is returned");
      assert.ok(!again.headers.get("set-cookie"), "no session cookie is set");
      assert.ok(body.message && /sign in/i.test(body.message), "a sign-in hint is shown instead of an oracle code");
      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // C5: a correct password must succeed even while the per-account failure
    // bucket is tripped — otherwise anyone can lock any account out.
    await test("AUDIT C5: correct password works while the per-account failure bucket is tripped", async () => {
      const stamp = Date.now();
      const email = `audit-c5-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "C5" }, "203.0.113.80");
      assert.equal(reg.status, 201);
      /* 5 failures from 5 different IPs: the account bucket trips, no IP
         bucket does (each IP only tried once). */
      for (let i = 0; i < 5; i++) {
        const bad = await postJson("/api/auth/login", { email, password: "wrong-password" }, `203.0.113.${90 + i}`);
        assert.equal(bad.status, 401, `wrong password ${i + 1} is 401`);
      }
      const sixthWrong = await postJson("/api/auth/login", { email, password: "wrong-password" }, "203.0.113.99");
      assert.equal(sixthWrong.status, 429, "6th wrong password is still rate-limited");
      const good = await postJson("/api/auth/login", { email, password: "password123" }, "203.0.113.100");
      assert.equal(good.status, 200, "the correct password succeeds despite the tripped account bucket");
      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // C9: placeholder .invalid addresses must not be registrable locally,
    // and a squatted placeholder must not crash a social login.
    await test("AUDIT C9: placeholder emails cannot be registered; squatted placeholder links instead of crashing", async () => {
      const stamp = Date.now();
      const placeholder = `no-email-mal-m-${stamp}@aniflick.invalid`;
      const squat = await postJson("/api/auth/register", { email: placeholder, password: "password123", name: "Squat" }, "203.0.113.81");
      assert.equal(squat.status, 400, "local registration of a placeholder address is rejected");
      /* Pre-existing squat row (e.g. created before the fix): a MAL login
         for that provider id must link the row, not throw 502. */
      db.prepare("INSERT INTO users (email, password_hash, name, created_at, updated_at) VALUES (?, 'x', 'Squat', datetime('now'), datetime('now'))").run(placeholder);
      const squatRow = db.prepare("SELECT * FROM users WHERE email = ?").get(placeholder);
      const linked = linkOrCreateAccount({ provider: "mal", providerUserId: `m-${stamp}`, email: null, name: "MAL Fan" });
      assert.equal(linked.id, squatRow.id, "the squatted row is linked, not duplicated");
      assert.equal(linked.password_hash, null, "the squat's password is cleared on link (C2)");
      const ident = db.prepare("SELECT * FROM linked_identities WHERE provider = 'mal' AND provider_user_id = ?").get(`m-${stamp}`);
      assert.ok(ident && ident.user_id === squatRow.id, "the identity row links the squatted user");
      db.prepare("DELETE FROM users WHERE id = ?").run(squatRow.id);
    });

    // Hunter C path traversal: /:page must stay inside the web root.
    await test("AUDIT path traversal: GET /..%2f<file> outside the web root returns 404", async () => {
      const siteRoot = path.dirname(path.dirname(ZORO_JS_PATH));
      const probePath = path.join(path.dirname(siteRoot), "audit-traversal-probe.html");
      writeFileSync(probePath, "<html><body>SECRET OUTSIDE WEB ROOT</body></html>");
      try {
        const res = await fetch(`${baseUrl}/..%2faudit-traversal-probe`);
        assert.equal(res.status, 404, "a file outside the web root is not served");
        assert.ok(!(await res.text()).includes("SECRET OUTSIDE WEB ROOT"), "the outside file's content never leaks");
        const legit = await fetch(`${baseUrl}/browse`);
        assert.equal(legit.status, 200, "a real page inside the web root still serves");
      } finally {
        unlinkSync(probePath);
      }
    });

    // D2: history must not grow on every 5 s progress sync — one row per
    // completion-state change, capped per user.
    await test("AUDIT D2: repeated progress syncs do not grow history; a completion change adds one row", async () => {
      const stamp = Date.now();
      const email = `audit-d2-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "D2" }, "203.0.113.82");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];
      const userId = (await reg.json()).user.id;
      const postProgress = (positionSec) =>
        fetch(`${baseUrl}/api/progress`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ slug: "ronin-of-the-neon-ward", episode: 1, positionSec, durationSec: 1440 }),
        });
      for (let i = 0; i < 3; i++) {
        const r = await postProgress(100 + i);
        assert.equal(r.status, 200, `progress sync ${i + 1} succeeds`);
      }
      let rows = db.prepare("SELECT COUNT(*) c FROM history WHERE user_id = ?").get(userId).c;
      assert.equal(rows, 1, "3 same-state syncs within 10 minutes leave exactly 1 history row");
      /* A completion-state change (0% -> 95% watched) is a new row. */
      const done = await postProgress(1400);
      assert.equal(done.status, 200);
      rows = db.prepare("SELECT COUNT(*) c FROM history WHERE user_id = ?").get(userId).c;
      assert.equal(rows, 2, "a completion change adds exactly one more row");
      /* Bogus slug / episode are rejected cleanly instead of 500 / phantom rows. */
      const bogus = await fetch(`${baseUrl}/api/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ slug: "no-such-title-xyz", episode: 1, positionSec: 10, durationSec: 100 }),
      });
      assert.equal(bogus.status, 404, "an unknown slug is a clean 404");
      const badEp = await fetch(`${baseUrl}/api/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ slug: "ronin-of-the-neon-ward", episode: 99999, positionSec: 10, durationSec: 100 }),
      });
      assert.equal(badEp.status, 400, "an out-of-range episode is a clean 400");
      db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
      db.prepare("DELETE FROM watch_progress WHERE user_id = ?").run(userId);
      db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    });

    // C3 + C8: change-password (current password required, other sessions
    // die) and logout-all.
    await test("AUDIT C3/C8: change-password requires the current password and logs out other sessions; logout-all works", async () => {
      const stamp = Date.now();
      const email = `audit-c8-${stamp}@example.com`;
      const reg = await postJson("/api/auth/register", { email, password: "password123", name: "C8" }, "203.0.113.83");
      assert.equal(reg.status, 201);
      const cookieA = (reg.headers.get("set-cookie") || "").split(";")[0];
      const loginB = await postJson("/api/auth/login", { email, password: "password123" }, "203.0.113.84");
      assert.equal(loginB.status, 200);
      const cookieB = (loginB.headers.get("set-cookie") || "").split(";")[0];
      /* Wrong current password → 401, nothing changes. */
      const wrong = await postJson("/api/auth/change-password", { currentPassword: "nope", newPassword: "newpassword123" });
      assert.equal(wrong.status, 401, "change-password without a session is 401");
      const authedWrong = await fetch(`${baseUrl}/api/auth/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieA },
        body: JSON.stringify({ currentPassword: "nope", newPassword: "newpassword123" }),
      });
      assert.equal(authedWrong.status, 401, "a wrong current password is 401");
      /* Correct current password → 200, old password dies, other session dies. */
      const ok = await fetch(`${baseUrl}/api/auth/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieA },
        body: JSON.stringify({ currentPassword: "password123", newPassword: "newpassword123" }),
      });
      assert.equal(ok.status, 200, "change-password with the right current password succeeds");
      const oldLogin = await postJson("/api/auth/login", { email, password: "password123" }, "203.0.113.85");
      assert.equal(oldLogin.status, 401, "the old password no longer works");
      const newLogin = await postJson("/api/auth/login", { email, password: "newpassword123" }, "203.0.113.86");
      assert.equal(newLogin.status, 200, "the new password works");
      const meB = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookieB } });
      assert.equal((await meB.json()).user, null, "the other session was killed by change-password");
      /* logout-all kills every session except the caller's. */
      const cookieC = (newLogin.headers.get("set-cookie") || "").split(";")[0];
      const logoutAll = await fetch(`${baseUrl}/api/auth/logout-all`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieC },
      });
      assert.equal(logoutAll.status, 200);
      const meA = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookieA } });
      assert.equal((await meA.json()).user, null, "logout-all killed the remaining other session");
      const meC = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookieC } });
      assert.equal((await meC.json()).user.email, email, "the caller's own session survives logout-all");
      db.prepare("DELETE FROM users WHERE email = ?").run(email);
    });

    // B1: sandboxed players must not carry allow-same-origin.
    await test("AUDIT B1: sandboxed player iframes do not use allow-same-origin", async () => {
      const { PLAYER_IFRAME_SANDBOX, PLAYER_IFRAME_SANDBOX_BY_SERVER } = evalZoroBlock(
        "PLAYER_IFRAME_SANDBOX",
        ["PLAYER_IFRAME_SANDBOX", "PLAYER_IFRAME_SANDBOX_BY_SERVER"]
      );
      assert.ok(!PLAYER_IFRAME_SANDBOX.includes("allow-same-origin"), "the sandbox literal has no allow-same-origin");
      assert.ok(PLAYER_IFRAME_SANDBOX.includes("allow-scripts"), "the sandbox literal keeps allow-scripts");
      for (const server of ["megaplay", "animegg", "vidstream3"]) {
        assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER[server].includes("allow-same-origin"), `${server} sandbox has no allow-same-origin`);
      }
      assert.equal(PLAYER_IFRAME_SANDBOX_BY_SERVER.zoko, null, "Zoko stays unsandboxed by design");
      for (const approved of ["backup", "nxsha"]) {
        assert.ok(PLAYER_IFRAME_SANDBOX_BY_SERVER[approved].includes("allow-same-origin"), `${approved} keeps its approved allow-same-origin exception`);
        assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER[approved].includes("allow-popups"), `${approved} still blocks popups`);
        assert.ok(!PLAYER_IFRAME_SANDBOX_BY_SERVER[approved].includes("allow-top-navigation"), `${approved} still blocks top navigation`);
      }
    });

    // B2/B3: cover URLs and kind/genre values are escaped in templates.
    await test("AUDIT B2/B3: cover URLs and kind/genre values are HTML-escaped in card templates", async () => {
      const zoroJsSrc = readFileSync(ZORO_JS_PATH, "utf8");
      assert.ok(!/src="\$\{coverOf\(t\)\}"/.test(zoroJsSrc), "no unescaped coverOf(t) in a src attribute");
      assert.ok(!/\$\{t\.kind\}/.test(zoroJsSrc), "no unescaped t.kind interpolation");
      assert.ok(/escapeHtml\(coverOf\(t\)\)/.test(zoroJsSrc), "coverOf is escaped");
    });

    // Batch B (Item 3): Community vote widget endpoints + live slug support
    await test("Batch B Item 3: GET/POST /api/votes/:slug (happy path, re-vote, auth, validation, live slug)", async () => {
      const emptyRes = await fetch(`${baseUrl}/api/votes/kagerou-protocol`);
      assert.equal(emptyRes.status, 200);
      const emptyData = await emptyRes.json();
      assert.deepEqual(emptyData, {
        ok: true,
        counts: { boring: 0, great: 0, amazing: 0 },
        total: 0,
        score: null,
        userVote: null,
      });

      const unauthPost = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ vote: "great" }),
      });
      assert.equal(unauthPost.status, 401, "POST /api/votes/:slug requires auth");

      const registerVoter = async (suffix, ip) => {
        const email = `voter-${suffix}-${Date.now()}@example.com`;
        const reg = await postJson("/api/auth/register", {
          email,
          password: "password123",
          name: `Voter ${suffix}`,
        }, ip);
        assert.equal(reg.status, 201);
        const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];
        return { email, cookie };
      };

      const v1 = await registerVoter("a", "198.51.100.120");
      const v2 = await registerVoter("b", "198.51.100.121");
      const v3 = await registerVoter("c", "198.51.100.122");

      try {
        const badVote = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v1.cookie },
          body: JSON.stringify({ vote: "meh" }),
        });
        assert.equal(badVote.status, 400, "invalid vote option is rejected with 400");

        const missingVote = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v1.cookie },
          body: JSON.stringify({}),
        });
        assert.equal(missingVote.status, 400, "missing vote option is rejected with 400");

        // User 1 votes great -> score 5
        const firstVote = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v1.cookie },
          body: JSON.stringify({ vote: "great" }),
        });
        assert.equal(firstVote.status, 200);
        const d1 = await firstVote.json();
        assert.deepEqual(d1, {
          ok: true,
          counts: { boring: 0, great: 1, amazing: 0 },
          total: 1,
          score: 5,
          userVote: "great",
        });

        // User 1 re-votes amazing -> replaces previous vote (total stays 1, score becomes 10)
        const revote = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v1.cookie },
          body: JSON.stringify({ vote: "amazing" }),
        });
        assert.equal(revote.status, 200);
        const d1b = await revote.json();
        assert.deepEqual(d1b, {
          ok: true,
          counts: { boring: 0, great: 0, amazing: 1 },
          total: 1,
          score: 10,
          userVote: "amazing",
        });

        // User 2 votes amazing, User 3 votes great -> (10+10+5)/3 = 8.333... -> 8.3
        await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v2.cookie },
          body: JSON.stringify({ vote: "amazing" }),
        });
        const thirdVote = await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v3.cookie },
          body: JSON.stringify({ vote: "great" }),
        });
        const d3 = await thirdVote.json();
        assert.deepEqual(d3, {
          ok: true,
          counts: { boring: 0, great: 1, amazing: 2 },
          total: 3,
          score: 8.3,
          userVote: "great",
        });

        // Public GET returns userVote: null when logged out, userVote when logged in
        const pubGet = await (await fetch(`${baseUrl}/api/votes/kagerou-protocol`)).json();
        assert.equal(pubGet.score, 8.3);
        assert.equal(pubGet.userVote, null);
        const authGet = await (await fetch(`${baseUrl}/api/votes/kagerou-protocol`, {
          headers: { Cookie: v1.cookie },
        })).json();
        assert.equal(authGet.userVote, "amazing");

        // Live-only title slug works without creating a fake titles row
        const liveVote = await fetch(`${baseUrl}/api/votes/live-177709`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: v1.cookie },
          body: JSON.stringify({ vote: "boring" }),
        });
        assert.equal(liveVote.status, 200);
        const liveData = await liveVote.json();
        assert.deepEqual(liveData, {
          ok: true,
          counts: { boring: 1, great: 0, amazing: 0 },
          total: 1,
          score: 0,
          userVote: "boring",
        });
        const fakeTitleRow = db.prepare("SELECT slug FROM titles WHERE slug = ?").get("live-177709");
        assert.equal(fakeTitleRow, undefined, "live vote must not insert a fake titles row");
      } finally {
        db.prepare("DELETE FROM users WHERE email IN (?, ?, ?)").run(v1.email, v2.email, v3.email);
      }
    });

    await test("AniList deadline remains active while reading a slow response", async () => {
      const timeout = AbortSignal.timeout;
      const responder = anilistResponder;
      let attempts = 0;
      try {
        AbortSignal.timeout = () => timeout(25);
        anilistResponder = async (_body, { signal }) => {
          attempts++;
          if (attempts === 2) return jsonResponse({ data: { ready: true } });
          return {
            status: 200,
            ok: true,
            json: () => new Promise((resolve, reject) => {
              const backup = setTimeout(() => resolve({ data: { ready: false } }), 200);
              signal.addEventListener("abort", () => {
                clearTimeout(backup);
                reject(signal.reason);
              }, { once: true });
            }),
          };
        };
        const data = await anilistQuery("query { ReadyDeadlineFixture }", {});
        assert.equal(data.ready, true);
        assert.equal(attempts, 2, "body timeout should trigger the normal retry");
      } finally {
        AbortSignal.timeout = timeout;
        anilistResponder = responder;
        clearAniListCache();
      }
    });

    // Batch B (Item 7): Watch-list statuses + public toggle + filtering
    await test("Batch B Item 7: watchlist statuses, isPublic toggle, ?status= filter, validation, auth", async () => {
      const unauthGet = await fetch(`${baseUrl}/api/watchlist`);
      assert.equal(unauthGet.status, 401, "GET /api/watchlist requires auth");
      const unauthPost = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "watching" }),
      });
      assert.equal(unauthPost.status, 401, "POST /api/watchlist/:slug requires auth");

      const email = `wl-status-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", {
        email,
        password: "password123",
        name: "List Tester",
      }, "198.51.100.125");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

      try {
        // Validation failures
        const badPostStatus = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ status: "rewatching" }),
        });
        assert.equal(badPostStatus.status, 400, "invalid status in POST is rejected with 400");

        const badIsPublic = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ status: "watching", isPublic: "yes" }),
        });
        assert.equal(badIsPublic.status, 400, "non-boolean isPublic is rejected with 400");

        const badQueryStatus = await fetch(`${baseUrl}/api/watchlist?status=nope`, {
          headers: { Cookie: cookie },
        });
        assert.equal(badQueryStatus.status, 400, "invalid ?status= filter is rejected with 400");

        // Backward-compatible empty body -> default status='watching', isPublic=true
        const defaultAdd = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "POST",
          headers: { Cookie: cookie },
        });
        assert.equal(defaultAdd.status, 200);
        const defaultData = await defaultAdd.json();
        assert.equal(defaultData.ok, true);
        assert.equal(defaultData.inWatchlist, true);
        assert.deepEqual(defaultData.entry, {
          slug: "kagerou-protocol",
          status: "watching",
          isPublic: true,
        });

        // Upsert to completed + private
        const updateRes = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ status: "completed", isPublic: false }),
        });
        assert.equal(updateRes.status, 200);
        assert.deepEqual((await updateRes.json()).entry, {
          slug: "kagerou-protocol",
          status: "completed",
          isPublic: false,
        });

        // Older clients omit the optional values; this must not reset privacy.
        const unchanged = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: "{}",
        });
        assert.equal(unchanged.status, 200);
        assert.deepEqual((await unchanged.json()).entry, {
          slug: "kagerou-protocol",
          status: "completed",
          isPublic: false,
        });

        // Add second title with plan_to_watch
        const addSecond = await fetch(`${baseUrl}/api/watchlist/ronin-of-the-neon-ward`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ status: "plan_to_watch", isPublic: true }),
        });
        assert.equal(addSecond.status, 200);

        // Unfiltered GET returns both with status and isPublic
        const allRes = await (await fetch(`${baseUrl}/api/watchlist`, { headers: { Cookie: cookie } })).json();
        assert.equal(allRes.items.length, 2);
        const jjk = allRes.items.find((i) => i.slug === "kagerou-protocol");
        const op = allRes.items.find((i) => i.slug === "ronin-of-the-neon-ward");
        assert.equal(jjk.status, "completed");
        assert.equal(jjk.isPublic, false);
        assert.equal(op.status, "plan_to_watch");
        assert.equal(op.isPublic, true);

        // Filtered GET ?status=completed
        const compRes = await (await fetch(`${baseUrl}/api/watchlist?status=completed`, {
          headers: { Cookie: cookie },
        })).json();
        assert.equal(compRes.items.length, 1);
        assert.equal(compRes.items[0].slug, "kagerou-protocol");

        // Filtered GET ?status=dropped -> empty
        const dropRes = await (await fetch(`${baseUrl}/api/watchlist?status=dropped`, {
          headers: { Cookie: cookie },
        })).json();
        assert.equal(dropRes.items.length, 0);

        // Detail endpoint exposes watchlistStatus & watchlistPublic
        const detailState = await (await fetch(`${baseUrl}/api/titles/kagerou-protocol`, {
          headers: { Cookie: cookie },
        })).json();
        assert.equal(detailState.userState.inWatchlist, true);
        assert.equal(detailState.userState.watchlistStatus, "completed");
        assert.equal(detailState.userState.watchlistPublic, false);

        // DELETE remains intact
        const delRes = await fetch(`${baseUrl}/api/watchlist/kagerou-protocol`, {
          method: "DELETE",
          headers: { Cookie: cookie },
        });
        assert.equal(delRes.status, 200);
        assert.equal((await delRes.json()).inWatchlist, false);
      } finally {
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    // Batch B UI & asset version checks
    await test("Batch B UI: watch vote widget, detail watchlist popup, profile filters, no emojis, version bumps", async () => {
      const watchHtml = readFileSync(fileURLToPath(new URL("../../ani-verse/watch.html", import.meta.url)), "utf8");
      const detailHtml = readFileSync(fileURLToPath(new URL("../../ani-verse/detail.html", import.meta.url)), "utf8");
      const profileHtml = readFileSync(fileURLToPath(new URL("../../ani-verse/profile.html", import.meta.url)), "utf8");
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");
      const js = readFileSync(fileURLToPath(new URL("../../ani-verse/js/zoro-aizen.js", import.meta.url)), "utf8");

      assert.ok(watchHtml.includes('id="watch-vote-widget"'), "watch.html includes vote widget");
      assert.ok(watchHtml.includes("No votes yet"), "watch.html zero state says No votes yet");
      assert.ok(watchHtml.includes('href="/login"'), "watch.html vote prompt links to /login");
      for (const opt of ["Boring", "Great", "Amazing"]) {
        assert.ok(watchHtml.includes(opt), `watch.html vote widget includes ${opt}`);
      }

      assert.ok(detailHtml.includes('id="detail-watchlist-popup"'), "detail.html includes watchlist popup");
      assert.ok(detailHtml.includes('id="detail-wl-public" checked'), "detail.html public toggle is ON by default");
      for (const st of ["watching", "on_hold", "plan_to_watch", "dropped", "completed"]) {
        assert.ok(detailHtml.includes(`data-status="${st}"`), `detail.html includes status ${st}`);
        assert.ok(profileHtml.includes(`data-status="${st}"`), `profile.html includes filter ${st}`);
      }
      assert.ok(detailHtml.includes('id="detail-wl-remove"'), "detail.html includes remove button");
      assert.ok(profileHtml.includes('id="profile-watchlist-filters"'), "profile.html includes watchlist filters");

      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(detailHtml), "detail.html has no emojis");
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(profileHtml), "profile.html has no emojis");

      assert.ok(/zoro-aizen\.css\?v=(?:39|4[0-9]|[5-9]\d|\d{3,})\b/.test(watchHtml), "watch.html bumped CSS version");
      assert.ok(/zoro-aizen\.js\?v=(?:5[3-9]|[6-9]\d|\d{3,})\b/.test(watchHtml), "watch.html bumped JS version");
      assert.ok(css.includes(".watch-vote-card") && css.includes(".detail-watchlist-popup") && css.includes(".wl-filter-pill"), "zoro-aizen.css styles Batch B widgets");
      assert.ok(js.includes("refreshDetailUserRating") && js.includes('id="detail-user-rating-value"') && js.includes("No ratings yet"), "detail page shows the user rating from /api/votes (or No ratings yet)");
    });

    // Batch C (Item 6): User settings API (GET/POST /api/settings)
    await test("Batch C Item 6: GET/POST /api/settings (auth, defaults, partial upsert, validation)", async () => {
      const unauthGet = await fetch(`${baseUrl}/api/settings`);
      assert.equal(unauthGet.status, 401, "GET /api/settings requires auth");

      const unauthPost = await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_next: 0 }),
      });
      assert.equal(unauthPost.status, 401, "POST /api/settings requires auth");

      const email = `settings-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", {
        email,
        password: "password123",
        name: "SettingsUser",
      }, "198.51.100.130");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

      try {
        // Initial GET returns defaults without requiring an existing row
        const defRes = await fetch(`${baseUrl}/api/settings`, { headers: { Cookie: cookie } });
        assert.equal(defRes.status, 200);
        const defData = await defRes.json();
        assert.equal(defData.ok, true);
        assert.deepEqual(defData.settings, {
          auto_next: 1,
          auto_play: 1,
          auto_skip_intro: 1,
          enable_dub: 1,
          play_original_audio: 0,
          title_lang: "en",
          public_watchlist: 1,
          public_activities: 1,
          public_friends: 1,
          updated_at: null,
        });

        // Validation failures
        const badToggle = await fetch(`${baseUrl}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ auto_next: 2 }),
        });
        assert.equal(badToggle.status, 400, "toggle outside 0/1 is rejected");

        const badToggleType = await fetch(`${baseUrl}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ auto_play: "yes" }),
        });
        assert.equal(badToggleType.status, 400, "string toggle is rejected");

        const badLang = await fetch(`${baseUrl}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ title_lang: "fr" }),
        });
        assert.equal(badLang.status, 400, "unsupported title_lang is rejected");

        // Partial update 1
        const p1 = await fetch(`${baseUrl}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ auto_next: 0, title_lang: "jp" }),
        });
        assert.equal(p1.status, 200);
        const p1Data = await p1.json();
        assert.equal(p1Data.ok, true);
        assert.equal(p1Data.settings.auto_next, 0);
        assert.equal(p1Data.settings.title_lang, "jp");
        assert.equal(p1Data.settings.auto_play, 1);
        assert.ok(p1Data.settings.updated_at, "updated_at is populated");

        // Partial update 2 preserves earlier fields
        const p2 = await fetch(`${baseUrl}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ play_original_audio: 1, public_friends: 0 }),
        });
        assert.equal(p2.status, 200);
        const p2Data = await p2.json();
        assert.equal(p2Data.settings.auto_next, 0, "earlier partial update preserved");
        assert.equal(p2Data.settings.title_lang, "jp", "earlier title_lang preserved");
        assert.equal(p2Data.settings.play_original_audio, 1);
        assert.equal(p2Data.settings.public_friends, 0);

        // Subsequent GET matches saved row
        const afterGet = await (await fetch(`${baseUrl}/api/settings`, { headers: { Cookie: cookie } })).json();
        assert.deepEqual(afterGet.settings, p2Data.settings);
      } finally {
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    // Batch C (Item 8): Avatar tone picker endpoint
    await test("Batch C Item 8: POST /api/auth/avatar (auth, validation, update & /api/auth/me sync)", async () => {
      const unauth = await fetch(`${baseUrl}/api/auth/avatar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ avatarTone: 3 }),
      });
      assert.equal(unauth.status, 401, "POST /api/auth/avatar requires auth");

      const email = `avatar-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", {
        email,
        password: "password123",
        name: "AvatarTester",
      }, "198.51.100.131");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

      try {
        for (const badTone of [0, 13, -1, 2.5, "3", null]) {
          const badRes = await fetch(`${baseUrl}/api/auth/avatar`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie },
            body: JSON.stringify({ avatarTone: badTone }),
          });
          assert.equal(badRes.status, 400, `avatarTone=${JSON.stringify(badTone)} must return 400`);
        }

        const okRes = await fetch(`${baseUrl}/api/auth/avatar`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ avatarTone: 5 }),
        });
        assert.equal(okRes.status, 200);
        const okData = await okRes.json();
        assert.equal(okData.ok, true);
        assert.equal(okData.user.avatarTone, 5);

        const maxRes = await fetch(`${baseUrl}/api/auth/avatar`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ avatarTone: 12 }),
        });
        assert.equal(maxRes.status, 200, "avatarTone=12 must succeed");
        const maxData = await maxRes.json();
        assert.equal(maxData.user.avatarTone, 12);

        const meData = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json();
        assert.equal(meData.user.avatarTone, 12, "/api/auth/me reflects updated avatarTone 12");
      } finally {
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    // Batch C (Item 9): Username change endpoint
    await test("Batch C Item 9: POST /api/auth/username (auth, validation, case-insensitive conflict, rate limit)", async () => {
      const unauth = await fetch(`${baseUrl}/api/auth/username`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "NewName1" }),
      });
      assert.equal(unauth.status, 401, "POST /api/auth/username requires auth");

      const stamp = Date.now();
      const email1 = `uname1-${stamp}@example.com`;
      const email2 = `uname2-${stamp}@example.com`;
      const reg1 = await postJson("/api/auth/register", {
        email: email1,
        password: "password123",
        name: `Alpha_${stamp % 1000}`,
      }, "198.51.100.132");
      const reg2 = await postJson("/api/auth/register", {
        email: email2,
        password: "password123",
        name: `Beta_${stamp % 1000}`,
      }, "198.51.100.133");
      assert.equal(reg1.status, 201);
      assert.equal(reg2.status, 201);
      const cookie1 = (reg1.headers.get("set-cookie") || "").split(";")[0];
      const cookie2 = (reg2.headers.get("set-cookie") || "").split(";")[0];

      try {
        // Validation failures
        for (const badName of ["", "ab", "a".repeat(21), "1startsWithDigit", "_underscore", "has space", "bad-dash"]) {
          const badRes = await fetch(`${baseUrl}/api/auth/username`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie1 },
            body: JSON.stringify({ name: badName }),
          });
          assert.equal(badRes.status, 400, `username ${JSON.stringify(badName)} must return 400`);
        }

        // Case-insensitive conflict against user 2's name
        const targetTaken = `beta_${stamp % 1000}`;
        const conflictRes = await fetch(`${baseUrl}/api/auth/username`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie1 },
          body: JSON.stringify({ name: targetTaken }),
        });
        assert.equal(conflictRes.status, 409, "taken username (case-insensitive) returns 409");
        const conflictBody = await conflictRes.json();
        assert.ok(conflictBody.error && conflictBody.error.message, "409 includes clear error message");

        // Happy path rename
        const newName = `Zoro_Ace_${stamp % 10000}`;
        const okRes = await fetch(`${baseUrl}/api/auth/username`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie1 },
          body: JSON.stringify({ name: newName }),
        });
        assert.equal(okRes.status, 200);
        const okData = await okRes.json();
        assert.equal(okData.ok, true);
        assert.equal(okData.user.name, newName);

        // Same user changing casing of their own name succeeds
        const recaseRes = await fetch(`${baseUrl}/api/auth/username`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie1 },
          body: JSON.stringify({ name: newName.toLowerCase() }),
        });
        assert.equal(recaseRes.status, 200, "changing casing of own username is allowed");
        assert.equal((await recaseRes.json()).user.name, newName.toLowerCase());

        const meData = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie1 } })).json();
        assert.equal(meData.user.name, newName.toLowerCase());

        // Rate limit trips after repeated attempts on user 2
        let saw429 = false;
        for (let i = 0; i < 12; i++) {
          const r = await fetch(`${baseUrl}/api/auth/username`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie2 },
            body: JSON.stringify({ name: `BetaRun_${i}_${stamp % 1000}` }),
          });
          if (r.status === 429) {
            saw429 = true;
            break;
          }
        }
        assert.ok(saw429, "POST /api/auth/username enforces rate limit");
      } finally {
        db.prepare("DELETE FROM users WHERE email IN (?, ?)").run(email1, email2);
      }
    });

    // Batch C UI, settings page, navigation, avatar picker, username edit, version bumps
    await test("Batch C UI: settings page, profile nav/avatar/username, no emojis, version bumps", async () => {
      const settingsRes = await fetch(`${baseUrl}/settings`);
      assert.equal(settingsRes.status, 200);
      const settingsHtml = await settingsRes.text();
      const settingsRedirect = await fetch(`${baseUrl}/settings.html`, { redirect: "manual" });
      assert.equal(settingsRedirect.status, 301, "/settings.html 301-redirects to /settings");

      const profileHtml = readFileSync(fileURLToPath(new URL("../../ani-verse/profile.html", import.meta.url)), "utf8");
      const css = readFileSync(fileURLToPath(new URL("../../ani-verse/css/zoro-aizen.css", import.meta.url)), "utf8");
      const js = readFileSync(fileURLToPath(new URL("../../ani-verse/js/zoro-aizen.js", import.meta.url)), "utf8");

      // Settings page sections, controls, helper text, and zero emojis
      for (const expected of [
        "Playback",
        "Auto Next",
        "Auto Play",
        "Auto Skip Intro",
        "Enable DUB",
        "Play Original Audio",
        "When watching a dubbed anime, you will watch the original Japanese audio with English subtitles",
        "Anime Titles",
        "Language for anime name",
        "English",
        "Japanese",
        "Privacy",
        "Public Watch List",
        "Public Activities",
        "Public Friends",
        'id="settings-save-btn"',
      ]) {
        assert.ok(settingsHtml.includes(expected), `settings.html includes ${expected}`);
      }
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(settingsHtml), "settings.html has no emojis");
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(profileHtml), "profile.html has no emojis");

      // Navigation & profile UI
      assert.ok(profileHtml.includes('id="profile-tab-settings"') && profileHtml.includes('href="/settings"'), "profile.html tab bar links to /settings");
      assert.ok(!profileHtml.includes("Friends"), "profile.html does not add a Friends tab");
      assert.ok(profileHtml.includes('id="profile-avatar-edit-btn"') && profileHtml.includes('id="avatar-picker-modal"'), "profile.html includes avatar edit button and picker modal");
      assert.ok(profileHtml.includes('id="profile-field-name"') && !profileHtml.includes('id="profile-field-name" type="text" readonly'), "profile username/name field is editable");
      assert.ok(profileHtml.includes('id="profile-field-email" type="email" readonly'), "profile email stays read-only");
      assert.ok(profileHtml.includes("3–20 letters, numbers or _ · must start with a letter · no spaces"), "profile.html shows username rule text");

      // Shared JS/CSS integration & version bumps
      assert.ok(js.includes('id="menu-item-settings"') && js.includes('href="/settings"'), "user dropdown includes Settings link");
      assert.ok(js.includes("initSettingsPage") && js.includes("/api/settings") && js.includes("/api/auth/avatar") && js.includes("/api/auth/username"), "zoro-aizen.js wires Batch C endpoints");
      assert.ok(js.includes("LS_TITLE_LANG_KEY") && js.includes("/login?next=/settings"), "zoro-aizen.js syncs aniflick-title-lang and auth-gates /settings");
      for (let t = 1; t <= 12; t++) {
        assert.ok(css.includes(`.avatar-tone-${t}`), `zoro-aizen.css defines .avatar-tone-${t}`);
      }
      assert.ok(css.includes(".settings-section-card") && css.includes(".avatar-picker-grid"), "zoro-aizen.css styles settings and avatar picker");
      assert.ok(/zoro-aizen\.css\?v=\d+/.test(profileHtml) && /zoro-aizen\.js\?v=\d+/.test(profileHtml), "profile.html bumped asset versions");
      assert.ok(/zoro-aizen\.css\?v=\d+/.test(settingsHtml) && /zoro-aizen\.js\?v=\d+/.test(settingsHtml), "settings.html uses bumped asset versions");
    });

    // Batch D (Item 4): Homepage rails + AniList sort/field support
    await test("Batch D Item 4: /api/browse supports favourites & completed sorts and maps favourites/dates", async () => {
      const { BROWSE_SORTS } = await import("../src/anilist.js");
      assert.equal(BROWSE_SORTS.favourites, "FAVOURITES_DESC");
      assert.equal(BROWSE_SORTS.completed, "END_DATE_DESC");

      mockAniList({
        mediaList: [
          fakeMedia({
            id: 980001,
            idMal: 980001,
            favourites: 12345,
            startDate: { year: 2022, month: 4, day: 9 },
            endDate: { year: 2022, month: 6, day: 25 },
            status: "FINISHED",
          }),
        ],
      });

      const favRes = await fetch(`${baseUrl}/api/browse?sort=favourites&page=1`);
      assert.equal(favRes.status, 200);
      const favData = await favRes.json();
      assert.equal(favData.results[0].favourites, 12345);
      assert.deepEqual(favData.results[0].startDate, { year: 2022, month: 4, day: 9 });
      assert.deepEqual(favData.results[0].endDate, { year: 2022, month: 6, day: 25 });
      assert.ok(anilistRequests[0].query.includes("sort: FAVOURITES_DESC"), "favourites sort hits FAVOURITES_DESC");
      assert.ok(anilistRequests[0].query.includes("favourites"), "browse query fetches favourites");
      assert.ok(anilistRequests[0].query.includes("endDate"), "browse query fetches endDate");

      const compRes = await fetch(`${baseUrl}/api/browse?sort=completed&status=FINISHED&page=1`);
      assert.equal(compRes.status, 200);
      assert.ok(anilistRequests[1].query.includes("sort: END_DATE_DESC"), "completed sort hits END_DATE_DESC");
      assert.deepEqual(anilistRequests[1].variables.status, ["FINISHED"]);
      resetAniListMock();
    });

    await test("Batch D Item 4 & 10 UI: homepage rails, detail meta enrichment, no emojis, JS version bump", async () => {
      const { liveAiredDisplay } = evalZoroBlock("LIVE_DETAIL_LOGIC", ["liveAiredDisplay"]);
      assert.equal(
        liveAiredDisplay({ startDate: { year: 2002, month: 10, day: 3 }, endDate: { year: 2007, month: 2, day: 8 } }),
        "Oct 3, 2002 – Feb 8, 2007"
      );
      assert.equal(
        liveAiredDisplay({ startDate: { year: 2026, month: 4, day: null }, status: "NOT_YET_RELEASED" }),
        "Apr 2026"
      );
      assert.equal(
        liveAiredDisplay({ startDate: { year: 2026, month: null, day: null }, status: "NOT_YET_RELEASED" }),
        "2026"
      );
      assert.equal(
        liveAiredDisplay({ startDate: null, endDate: null, status: "NOT_YET_RELEASED" }),
        "TBA"
      );

      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const homeHtml = readFileSync(`${pagesDir}/home.html`, "utf8");
      const detailHtml = readFileSync(`${pagesDir}/detail.html`, "utf8");
      const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");

      for (const id of [
        "live-latest-episodes-grid",
        "live-most-favorite-grid",
        "live-latest-completed-grid",
      ]) {
        assert.ok(homeHtml.includes(`id="${id}"`), `home.html includes #${id}`);
      }
      assert.ok(homeHtml.includes("Most <span class=\"accent\">Favorite</span>"), "home.html has Most Favorite heading");
      assert.ok(homeHtml.includes("Latest <span class=\"accent\">Completed</span>"), "home.html has Latest Completed heading");
      assert.ok(!homeHtml.includes("Today"), "Top 10 keeps honest sort tabs without fake Today/Week/Month tabs");

      // New homepage sections have no emojis
      const newHomeSnippet = homeHtml.slice(homeHtml.indexOf('id="live-most-favorite-section"'));
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(newHomeSnippet), "new home.html rail sections contain no emojis");

      assert.ok(js.includes("/api/browse?sort=favourites&page=1"), "initLiveRails wires Most Favorite rail");
      assert.ok(js.includes("/api/browse?sort=completed&status=FINISHED&page=1"), "initLiveRails wires Latest Completed rail");
      assert.ok(js.includes("<strong>Japanese:</strong>") && js.includes("liveAiredDisplay(t)"), "detail meta displays nativeTitle and aired range");
      assert.ok(!js.includes("<strong>Producers:</strong>"), "detail meta does not fabricate Producers");
      assert.ok(!js.includes("<strong>MAL Score:</strong>"), "detail meta does not fabricate MAL score");

      // Every HTML page referencing zoro-aizen.js is bumped
      for (const file of [
        "home.html", "detail.html", "browse.html", "watch.html", "schedule.html",
        "genres.html", "az-list.html", "profile.html", "settings.html",
        "about.html", "contact.html", "dmca.html", "faq.html", "privacy.html", "terms.html",
      ]) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.ok(/zoro-aizen\.js\?v=(?:5[5-9]|[6-9]\d|\d{3,})\b/.test(html), `${file} bumped zoro-aizen.js`);
        assert.ok(!html.includes("zoro-aizen.js?v=54"), `${file} has no stale zoro-aizen.js?v=54`);
      }
      assert.ok(detailHtml.includes('id="detail-meta"'), "detail.html has #detail-meta");
    });

    // Batch E: News page, Guides page, and Request Anime modal + backend
    await test("Batch E Item 5a & 5b: /news and /guides pages, redirects, content, footer links, no emojis", async () => {
      const newsRes = await fetch(`${baseUrl}/news`);
      assert.equal(newsRes.status, 200);
      const newsHtml = await newsRes.text();
      const newsRedir = await fetch(`${baseUrl}/news.html`, { redirect: "manual" });
      assert.equal(newsRedir.status, 301);
      assert.equal(newsRedir.headers.get("location"), "/news");

      const guidesRes = await fetch(`${baseUrl}/guides`);
      assert.equal(guidesRes.status, 200);
      const guidesHtml = await guidesRes.text();
      const guidesRedir = await fetch(`${baseUrl}/guides.html`, { redirect: "manual" });
      assert.equal(guidesRedir.status, 301);
      assert.equal(guidesRedir.headers.get("location"), "/guides");

      for (const expected of [
        "30 Nov 2026",
        "29 Nov 2026",
        "24 Nov 2026",
        "Vidstream-3",
        "Nxsha",
        "v2.3",
        "Aniverse",
        "AniFlick",
      ]) {
        assert.ok(newsHtml.includes(expected), `news.html includes ${expected}`);
      }
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(newsHtml), "news.html has no emojis");

      for (const expected of [
        "How to watch",
        "Hindi dubbed anime",
        "Creating an account and signing in",
        "My List and Continue Watching",
        "Troubleshooting",
        "Zoko",
        "TVplus",
        "Vidstream-3 (Hindi)",
        "Nxsha (Hindi)",
      ]) {
        assert.ok(guidesHtml.includes(expected), `guides.html includes ${expected}`);
      }
      assert.ok(!(/(?!©|®|™)\p{Extended_Pictographic}/u).test(guidesHtml), "guides.html has no emojis");

      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      for (const file of [
        "home.html", "detail.html", "browse.html", "watch.html", "schedule.html",
        "genres.html", "az-list.html", "profile.html", "settings.html",
        "about.html", "contact.html", "dmca.html", "faq.html", "privacy.html",
        "terms.html", "news.html", "guides.html",
      ]) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.ok(html.includes('href="/news"'), `${file} footer links to /news`);
        assert.ok(html.includes('href="/guides"'), `${file} footer links to /guides`);
        assert.ok(html.includes("data-request-anime"), `${file} footer has Request link`);
      }
    });

    await test("Batch E Item 5c: POST /api/requests (auth, validation, DB insert, rate limit)", async () => {
      const unauth = await fetch(`${baseUrl}/api/requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Test Anime" }),
      });
      assert.equal(unauth.status, 401, "POST /api/requests requires auth");

      const stamp = Date.now();
      const email1 = `req1-${stamp}@example.com`;
      const email2 = `req2-${stamp}@example.com`;
      const reg1 = await postJson("/api/auth/register", {
        email: email1,
        password: "password123",
        name: "ReqUserOne",
      }, "198.51.100.141");
      const reg2 = await postJson("/api/auth/register", {
        email: email2,
        password: "password123",
        name: "ReqUserTwo",
      }, "198.51.100.142");
      assert.equal(reg1.status, 201);
      assert.equal(reg2.status, 201);
      const cookie1 = (reg1.headers.get("set-cookie") || "").split(";")[0];
      const cookie2 = (reg2.headers.get("set-cookie") || "").split(";")[0];

      try {
        // Validation failures
        const badPayloads = [
          { name: "" },
          { name: "   " },
          { name: "a".repeat(201) },
          { name: "Valid Title", referenceUrl: "not-a-url" },
          { name: "Valid Title", referenceUrl: "javascript:alert(1)" },
          { name: "Valid Title", referenceUrl: "ftp://example.com/anime" },
          { name: "Valid Title", details: "d".repeat(2001) },
        ];
        for (const payload of badPayloads) {
          const badRes = await fetch(`${baseUrl}/api/requests`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: cookie1 },
            body: JSON.stringify(payload),
          });
          assert.equal(badRes.status, 400, `invalid payload ${JSON.stringify(payload).slice(0, 60)} must return 400`);
        }

        // Happy path with all fields
        const okRes = await fetch(`${baseUrl}/api/requests`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie1 },
          body: JSON.stringify({
            name: "Frieren: Beyond Journey's End",
            referenceUrl: "https://anilist.co/anime/154587",
            details: "Looking forward to season 2.",
          }),
        });
        assert.equal(okRes.status, 201);
        const okData = await okRes.json();
        assert.equal(okData.ok, true);
        assert.ok(Number.isInteger(okData.id) && okData.id > 0, "returns inserted request id");

        const row1 = db.prepare("SELECT * FROM anime_requests WHERE id = ?").get(okData.id);
        assert.ok(row1, "request row persisted in anime_requests");
        assert.equal(row1.name, "Frieren: Beyond Journey's End");
        assert.equal(row1.reference_url, "https://anilist.co/anime/154587");
        assert.equal(row1.details, "Looking forward to season 2.");
        assert.equal(row1.status, "open");

        // Rate limit on immediate repeat from same user
        const rlRes = await fetch(`${baseUrl}/api/requests`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie1 },
          body: JSON.stringify({ name: "Another Anime" }),
        });
        assert.equal(rlRes.status, 429, "rapid second request from same user is rate limited");
        assert.ok(rlRes.headers.get("retry-after"), "429 sets Retry-After header");

        // Happy path from second user with optional fields omitted
        const okRes2 = await fetch(`${baseUrl}/api/requests`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie2 },
          body: JSON.stringify({ name: "Monster" }),
        });
        assert.equal(okRes2.status, 201);
        const okData2 = await okRes2.json();
        assert.equal(okData2.ok, true);
        const row2 = db.prepare("SELECT * FROM anime_requests WHERE id = ?").get(okData2.id);
        assert.equal(row2.reference_url, null);
        assert.equal(row2.details, null);
        assert.equal(row2.status, "open");
      } finally {
        db.prepare("DELETE FROM users WHERE email IN (?, ?)").run(email1, email2);
      }
    });

    await test("Batch E UI: Request Anime modal, theme tokens, no emojis, and version bumps", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");
      const css = readFileSync(`${pagesDir}/css/zoro-aizen.css`, "utf8");

      assert.ok(js.includes("initRequestAnimeModal"), "zoro-aizen.js defines initRequestAnimeModal");
      assert.ok(js.includes('api("/api/requests"'), "zoro-aizen.js posts to /api/requests");
      assert.ok(js.includes("ANIME NAME") && js.includes("REFERENCE URL") && js.includes("DETAILS"), "Request Anime modal includes required field labels");
      assert.ok(js.includes("Link to MAL / AniList if possible") && js.includes("More details if possible"), "Request Anime modal includes helper placeholders");
      assert.ok(css.includes(".news-card") && css.includes(".request-modal-card"), "zoro-aizen.css defines news and request modal styles");
      assert.ok(css.includes("#171A23") && css.includes("#CADF51"), "zoro-aizen.css uses AniFlick card and lime tokens");

      const homeHtml = readFileSync(`${pagesDir}/home.html`, "utf8");
      const cssRef = homeHtml.match(/zoro-aizen\.css\?v=\d+/)?.[0];
      const jsRef = homeHtml.match(/zoro-aizen\.js\?v=\d+/)?.[0];
      assert.ok(cssRef && jsRef, "Home references versioned shared assets");
      for (const file of [
        "home.html", "detail.html", "browse.html", "watch.html", "schedule.html",
        "genres.html", "az-list.html", "profile.html", "settings.html",
        "about.html", "contact.html", "dmca.html", "faq.html", "privacy.html",
        "terms.html", "news.html", "guides.html",
      ]) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.deepEqual(new Set(html.match(/zoro-aizen\.js\?v=\d+/g)), new Set([jsRef]), `${file} shares the current JS cache key`);
        assert.deepEqual(new Set(html.match(/zoro-aizen\.css\?v=\d+/g)), new Set([cssRef]), `${file} shares the current CSS cache key`);
      }
      for (const cssOnlyFile of ["404.html", "reset-password.html"]) {
        const html = readFileSync(`${pagesDir}/${cssOnlyFile}`, "utf8");
        assert.deepEqual(new Set(html.match(/zoro-aizen\.css\?v=\d+/g)), new Set([cssRef]), `${cssOnlyFile} shares the current CSS cache key`);
      }
    });

    await test("Cookie consent: standalone script exists and is included on site pages only", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const script = readFileSync(`${pagesDir}/js/cookie-consent.js`, "utf8");
      assert.ok(script.includes("aniflick-cookie-consent"), "cookie-consent.js uses aniflick-cookie-consent key");
      assert.ok(script.includes("/privacy"), "cookie-consent.js links to /privacy");
      assert.ok(!script.includes('createElement("style")'), "cookie consent works under style-src 'self'");

      for (const file of ["home.html", "index.html", "watch.html", "login.html", "404.html"]) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.ok(html.includes('<script src="/js/cookie-consent.js?v=3"></script>'), `${file} includes cookie-consent.js?v=3`);
      }
      for (const excluded of ["google6cd0b735e15bd00c.html", "turnstile-widget.html"]) {
        const html = readFileSync(`${pagesDir}/${excluded}`, "utf8");
        assert.ok(!html.includes("cookie-consent.js"), `${excluded} must not include cookie-consent.js`);
      }
    });

    await test("Hindi shelf and landing page include live titles with provider availability", async () => {
      const known = [
        fakeMedia({ id: 1735, idMal: 1735, title: { english: "Naruto: Shippuden" } }),
        fakeMedia({ id: 21519, idMal: 32281, format: "MOVIE", title: { english: "Your Name." } }),
      ];
      mockAniList({ routes: [{
        test: (_body, query) => query.includes("id_in: $ids"),
        answer: ({ variables }) => jsonResponse({
          data: { Page: { media: known.filter((title) => variables.ids.includes(title.id)) } },
        }),
      }] });
      try {
        const res = await fetch(baseUrl + "/api/browse?view=hindi-dubbed&perPage=1");
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.view, "hindi-dubbed");
        assert.equal(data.results.length, 1);
        assert.equal(data.results[0].hindiAvailable, true);
        assert.equal(data.pageInfo.lastPage, data.pageInfo.total);
        assert.equal(data.pageInfo.hasNextPage, true);

        const landing = await fetch(baseUrl + "/hindi-dubbed-anime");
        const html = await landing.text();
        assert.equal(landing.status, 200);
        assert.ok(html.includes("Hindi Dubbed Anime (" + data.pageInfo.total + ")"));
        assert.ok(html.includes("Naruto: Shippuden"));
        assert.ok(html.includes("Your Name."));
      } finally {
        resetAniListMock();
      }
    });

    await test("Watch page layout order, compact square episode grid, and preserved details hooks", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const watchHtml = readFileSync(`${pagesDir}/watch.html`, "utf8");
      const css = readFileSync(`${pagesDir}/css/zoro-aizen.css`, "utf8");
      const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");

      const orderedMarkers = [
        'id="viewer-episode-nav"',
        'class="watch-controls"',
        'class="watch-about-card"',
        'class="episodes-card-zoro"',
        'id="watch-vote-widget"',
        "Anime Details",
        'id="watch-discussion"',
        'id="watch-recommendations-section"',
      ];
      let prevIdx = -1;
      for (const marker of orderedMarkers) {
        const idx = watchHtml.indexOf(marker);
        assert.ok(idx > prevIdx, `watch.html places ${marker} in the expected DOM order`);
        prevIdx = idx;
      }

      const mainStart = watchHtml.indexOf('<main class="container-main" id="zoro-video-stage">');
      const mainEnd = watchHtml.indexOf("</main>");
      const sidebarIdx = watchHtml.indexOf('class="watch-sidebar"');
      const discussionIdx = watchHtml.indexOf('id="watch-discussion"');
      const recsIdx = watchHtml.indexOf('id="watch-recommendations-section"');
      assert.ok(mainStart >= 0 && mainEnd > recsIdx, "bottom sections stay inside main container");
      assert.ok(discussionIdx > sidebarIdx && recsIdx > discussionIdx, "Discussion and More Like This follow .watch-layout");

      for (const detailId of [
        "watch-detail-status", "watch-detail-studios", "watch-detail-aired",
        "watch-detail-season", "watch-detail-year", "watch-detail-score",
        "watch-detail-episodes", "watch-detail-duration", "watch-detail-next",
        "watch-detail-link", "track-label", "ep-search-input", "zoro-episodes-grid",
      ]) {
        assert.ok(watchHtml.includes(`id="${detailId}"`), `watch.html preserves #${detailId}`);
      }

      assert.ok(css.includes("grid-template-columns: repeat(auto-fill, minmax(46px, 1fr))"), "zoro-aizen.css uses wrapping square grid for episodes");
      assert.ok(css.includes("aspect-ratio: 1 / 1"), "zoro-aizen.css sizes episode buttons as square boxes");
      assert.ok(css.includes(".ep-no-search-match"), "zoro-aizen.css spans no-search-match across grid columns");
      assert.ok(!js.includes("ep-btn-title"), "zoro-aizen.js no longer renders .ep-btn-title text rows");
    });

    await test("All Anime honest labeling across nav links, drawer, browse-boot.js, and zoro-aizen.js", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const relativePages = ["home.html", "detail.html", "browse.html", "watch.html", "schedule.html", "genres.html", "az-list.html"];
      const rootPages = ["profile.html", "settings.html", "about.html", "contact.html", "dmca.html", "faq.html", "privacy.html", "terms.html", "news.html", "guides.html"];

      for (const file of relativePages) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.ok(html.includes('<a class="nav-link" href="browse?view=all">All Anime</a>'), `${file} links All Anime`);
        assert.ok(!html.includes("browse?view=subbed"), `${file} has no stale view=subbed link`);
      }
      for (const file of rootPages) {
        const html = readFileSync(`${pagesDir}/${file}`, "utf8");
        assert.ok(html.includes('<a class="nav-link" href="/browse?view=all">All Anime</a>'), `${file} links /browse?view=all All Anime`);
        assert.ok(!html.includes("browse?view=subbed"), `${file} has no stale view=subbed link`);
      }

      const browseHtml = readFileSync(`${pagesDir}/browse.html`, "utf8");
      assert.ok(browseHtml.includes("js/browse-boot.js?v=6"), "browse.html bumped browse-boot.js to v=6");

      const bootJs = readFileSync(`${pagesDir}/js/browse-boot.js`, "utf8");
      assert.ok(bootJs.includes('view === "all" || view === "subbed"'), "browse-boot.js maps view=all and legacy view=subbed to mode all");
      assert.ok(bootJs.includes('h.innerHTML = "All Anime"'), "browse-boot.js sets All Anime heading");
      assert.ok(bootJs.includes("no subtitle-availability filter is applied"), "browse-boot.js states honestly no subtitle filter is applied");
      assert.ok(bootJs.includes('"browse?view=all"'), "browse-boot.js highlights All Anime nav link");

      const zoroJs = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");
      assert.ok(zoroJs.includes('<a class="mobile-drawer-link" href="browse?view=all">All Anime</a>'), "mobile drawer links All Anime");
      assert.ok(!zoroJs.includes("viewIsSubbed"), "zoro-aizen.js renamed viewIsSubbed");
      assert.ok(zoroJs.includes('const viewIsAll = view === "all" || view === "subbed"'), "zoro-aizen.js handles view=all and legacy view=subbed");
      assert.ok(zoroJs.includes("All Anime <span class=\"accent\">"), "zoro-aizen.js renders All Anime heading");
      assert.ok(zoroJs.includes("no subtitle-availability filter is applied"), "zoro-aizen.js states no subtitle filter is applied");
    });

    await test("Homepage spotlight fallback uses neutral loading state without JUJUTSU KAISEN or kagerou-protocol", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const homeHtml = readFileSync(`${pagesDir}/home.html`, "utf8");
      const zoroJs = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");

      assert.ok(!homeHtml.includes("JUJUTSU KAISEN"), "home.html has no hardcoded JUJUTSU KAISEN fallback");
      assert.ok(!homeHtml.includes("kagerou-protocol"), "home.html has no hardcoded kagerou-protocol link");
      assert.ok(homeHtml.includes("spotlight-backdrop-default"), "home.html uses neutral spotlight-backdrop-default class");
      assert.ok(!homeHtml.includes("index-spotlight.js"), "home.html does not load index-spotlight.js");
      assert.ok(homeHtml.includes("Loading spotlight…"), "home.html includes neutral loading title");
      assert.ok(homeHtml.includes("Loading trending anime…"), "home.html includes neutral loading description");
      assert.ok(homeHtml.includes('<span class="spotlight-rank">Spotlight</span>'), "home.html includes neutral Spotlight rank");
      assert.ok(zoroJs.includes("Trending spotlight is temporarily unavailable"), "zoro-aizen.js failure fallback stays neutral");
    });

    await test("Search relevance ranking, /api/search related genres, and modern browse filter UI", async () => {
      const { rankSearchItems, relatedSearchTerms } = await import("../src/anilist.js");
      const ranked = rankSearchItems(
        [
          { name: "Solo Leveling: Unrelated", year: 2026, popularity: 500000 },
          { name: "Solo Leveling: Arise", year: 2025, popularity: 90000 },
          { name: "Solo Leveling: Legacy", year: 2020, popularity: 400000 },
          { name: "Solo Leveling", year: 2024, popularity: 300000 },
          { name: "Another Show", year: 2026, popularity: 999999 },
        ],
        "solo leveling",
        2026
      ).map((t) => t.name);
      assert.deepEqual(ranked, [
        "Solo Leveling",
        "Solo Leveling: Unrelated",
        "Solo Leveling: Arise",
        "Solo Leveling: Legacy",
        "Another Show",
      ]);

      const terms = relatedSearchTerms(
        [
          { genres: ["Action", "Fantasy"] },
          { genres: ["Action", "Adventure"] },
          { genres: ["Fantasy", "Drama"] },
        ],
        "action"
      );
      assert.deepEqual(terms, ["Fantasy", "Adventure", "Drama"]);

      // Empty query includes related: []
      const emptyRes = await fetch(`${baseUrl}/api/search?q=`);
      assert.equal(emptyRes.status, 200);
      const emptyJson = await emptyRes.json();
      assert.deepEqual(emptyJson.related, []);

      // Normal mode includes related array derived from results
      mockAniList({
        mediaList: [
          fakeMedia({ id: 777001, title: { romaji: "Test Quest", english: "Test Quest", native: null }, genres: ["Fantasy", "Adventure"] }),
          fakeMedia({ id: 777002, title: { romaji: "Test Blade", english: "Test Blade", native: null }, genres: ["Fantasy", "Action"] }),
        ],
      });
      const normalRes = await fetch(`${baseUrl}/api/search?q=test-related-query`);
      assert.equal(normalRes.status, 200);
      const normalJson = await normalRes.json();
      assert.ok(Array.isArray(normalJson.related), "/api/search normal response includes related array");
      assert.equal(normalJson.related[0], "Fantasy", "most common genre leads related");
      resetAniListMock();

      // Degraded local-only mode includes related array derived from local genres
      clearAniListCache();
      mockAniList({ fail: true });
      const degradedRes = await fetch(`${baseUrl}/api/search?q=solo`);
      assert.equal(degradedRes.status, 200);
      const degradedJson = await degradedRes.json();
      assert.equal(degradedJson.liveAvailable, false);
      assert.ok(Array.isArray(degradedJson.related), "/api/search degraded response includes related array");
      assert.ok(degradedJson.related.length > 0, "degraded response derives related genres from local titles");
      resetAniListMock();

      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const browseHtml = readFileSync(`${pagesDir}/browse.html`, "utf8");
      const css = readFileSync(`${pagesDir}/css/zoro-aizen.css`, "utf8");
      const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");

      for (const id of ["active-filters-bar", "browse-result-count", "active-filter-chips", "filters-clear-all", "related-search-bar"]) {
        assert.ok(browseHtml.includes(`id="${id}"`), `browse.html includes #${id}`);
      }
      for (const cls of [".active-filters-bar", ".active-filter-chip", ".browse-result-count", ".filters-clear-all", ".search-related-chip", ".related-search-bar", ".related-search-chip"]) {
        assert.ok(css.includes(cls), `zoro-aizen.css defines ${cls}`);
      }
      assert.ok(js.includes("relatedSearchTerms"), "zoro-aizen.js includes relatedSearchTerms helper");
      assert.ok(js.includes("aria-pressed"), "zoro-aizen.js sets aria-pressed on filter chips");
    });

    await test("Profile, Settings, Header Dropdown & Mobile Drawer: API shapes, CSS guards, and DOM handler behavior", async () => {
      const email = `profile-fix-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", {
        email,
        password: "password123",
        name: "ProfileFixUser",
      }, "198.51.100.145");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

      try {
        // Backdate user.created_at > 30 days while keeping session.created_at fresh
        // to ensure session middleware does not collide u.created_at with s.created_at
        const oldDate = "2024-01-01T00:00:00.000Z";
        db.prepare("UPDATE users SET created_at = ? WHERE email = ?").run(oldDate, email);
        const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
        assert.equal(meRes.status, 200);
        const meData = await meRes.json();
        assert.equal(meData.user.createdAt, oldDate, "/api/auth/me preserves user.createdAt separately from session.created_at");

        // Seed progress & watchlist to verify profile API response shapes
        const wlRes = await fetch(`${baseUrl}/api/watchlist/ronin-of-the-neon-ward`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ status: "watching", isPublic: true }),
        });
        assert.equal(wlRes.status, 200);

        const progRes = await fetch(`${baseUrl}/api/progress`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ slug: "ronin-of-the-neon-ward", episode: 2, positionSec: 240, durationSec: 1440 }),
        });
        assert.equal(progRes.status, 200);

        const contData = await (await fetch(`${baseUrl}/api/progress/continue`, { headers: { Cookie: cookie } })).json();
        assert.equal(contData.ok, true);
        assert.equal(contData.items.length, 1);
        const contItem = contData.items[0];
        assert.equal(contItem.slug, "ronin-of-the-neon-ward");
        assert.ok(typeof contItem.episodes === "number" && contItem.episodes > 0, "/api/progress/continue includes episodes for subBadge");
        assert.equal(typeof contItem.dubCount, "number", "/api/progress/continue includes dubCount for dubBadge");
        assert.ok("romajiTitle" in contItem && "nativeTitle" in contItem, "/api/progress/continue includes EN/JP title fields");

        const histData = await (await fetch(`${baseUrl}/api/history`, { headers: { Cookie: cookie } })).json();
        assert.equal(histData.ok, true);
        assert.equal(histData.history.length, 1);
        assert.ok("romaji_title" in histData.history[0] && "native_title" in histData.history[0], "/api/history includes EN/JP title fields");

        const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
        const css = readFileSync(`${pagesDir}/css/zoro-aizen.css`, "utf8");
        const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");
        const profileHtml = readFileSync(`${pagesDir}/profile.html`, "utf8");
        const settingsHtml = readFileSync(`${pagesDir}/settings.html`, "utf8");

        // CSS guards against display overrides defeating [hidden], dropdown layering, and mobile avatar squishing
        for (const selector of [
          "#profile-shell[hidden]",
          "#settings-shell[hidden]",
          ".profile-panel[hidden]",
          ".profile-password-block[hidden]",
          ".mobile-drawer-account[hidden]",
          ".user-dropdown-menu",
        ]) {
          assert.ok(css.includes(selector), `zoro-aizen.css includes ${selector}`);
        }
        assert.ok(css.includes("z-index: 10001"), "user-dropdown-menu sits above mobile search wrapper");

        // JS handlers & safety guards
        for (const token of [
          "updateMobileDrawerUser",
          "mobile-drawer-account",
          "visibleUserEmail",
          "rootAssetSrc",
          "loadLibraryPanel",
          "initProfilePage",
          "initSettingsPage",
          "updateHeaderUser",
        ]) {
          assert.ok(js.includes(token), `zoro-aizen.js includes ${token}`);
        }

        // Simulate initProfilePage in Node VM to verify no throws, shell unhides, tabs switch, modal & cp toggle work
        function runPageSim(html, pathname, hash) {
          const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
          const byId = new Map();
          function makeEl(tag, id) {
            const cls = new Set();
            const attrs = {};
            const elListeners = {};
            const el = {
              tagName: (tag || "DIV").toUpperCase(),
              id: id || "",
              hidden: false,
              disabled: false,
              value: "",
              checked: false,
              textContent: "",
              innerHTML: "",
              className: "",
              style: {},
              dataset: {},
              children: [],
              parentElement: null,
              classList: {
                add: (...c) => c.forEach((x) => cls.add(x)),
                remove: (...c) => c.forEach((x) => cls.delete(x)),
                toggle: (x, force) => {
                  if (force === undefined) {
                    if (cls.has(x)) cls.delete(x);
                    else cls.add(x);
                  } else if (force) cls.add(x);
                  else cls.delete(x);
                },
                contains: (x) => cls.has(x),
              },
              setAttribute: (k, v) => { attrs[k] = String(v); },
              getAttribute: (k) => attrs[k] ?? null,
              removeAttribute: (k) => { delete attrs[k]; },
              hasAttribute: (k) => k in attrs,
              addEventListener: (ev, fn) => { (elListeners[ev] = elListeners[ev] || []).push(fn); },
              removeEventListener: () => {},
              dispatchEvent: (ev) => { (elListeners[ev.type] || []).forEach((f) => f(ev)); },
              querySelector: (sel) => {
                if (sel.startsWith("#")) {
                  const sid = sel.slice(1);
                  if (!byId.has(sid)) byId.set(sid, makeEl("div", sid));
                  return byId.get(sid);
                }
                return makeEl("div", "");
              },
              querySelectorAll: (sel) => {
                if (sel === ".profile-tab-btn[data-tab]") {
                  return ["profile", "continue", "watchlist", "history"].map((t) => {
                    const b = byId.get(`profile-tab-${t}`);
                    b.dataset.tab = t;
                    return b;
                  });
                }
                return [];
              },
              appendChild: (c) => { el.children.push(c); c.parentElement = el; return c; },
              append: (...cs) => { cs.forEach((c) => el.appendChild(c)); },
              replaceChildren: (...cs) => { el.children = cs; },
              remove: () => {},
              closest: () => null,
              contains: () => false,
              focus: () => {},
              reset: () => {},
            };
            return el;
          }
          for (const id of ids) byId.set(id, makeEl("div", id));
          for (const hiddenId of [
            "profile-shell",
            "settings-shell",
            "profile-password-block",
            "avatar-picker-modal",
            "profile-panel-continue",
            "watchlist",
            "profile-panel-history",
          ]) {
            if (byId.has(hiddenId)) byId.get(hiddenId).hidden = true;
          }
          const docListeners = {};
          const winListeners = {};
          const vmTimeouts = new Set();
          const vmIntervals = new Set();
          const sandbox = {
            console,
            setTimeout: (fn, ms, ...a) => {
              const id = setTimeout(fn, ms, ...a);
              vmTimeouts.add(id);
              return id;
            },
            clearTimeout: (id) => {
              vmTimeouts.delete(id);
              clearTimeout(id);
            },
            setInterval: (fn, ms, ...a) => {
              const id = setInterval(fn, ms, ...a);
              vmIntervals.add(id);
              return id;
            },
            clearInterval: (id) => {
              vmIntervals.delete(id);
              clearInterval(id);
            },
            URL,
            URLSearchParams,
            CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
            navigator: { maxTouchPoints: 0 },
            localStorage: { getItem: () => null, setItem: () => {} },
            sessionStorage: { getItem: () => null, setItem: () => {} },
            fetch: async (url) => {
              if (url === "/api/auth/me") return { ok: true, status: 200, json: async () => meData };
              if (url === "/api/progress/continue") return { ok: true, status: 200, json: async () => contData };
              if (url.startsWith("/api/watchlist")) return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
              if (url === "/api/history") return { ok: true, status: 200, json: async () => histData };
              if (url === "/api/settings") {
                return {
                  ok: true,
                  status: 200,
                  json: async () => ({
                    ok: true,
                    settings: {
                      auto_next: 1,
                      auto_play: 1,
                      auto_skip_intro: 1,
                      enable_dub: 1,
                      play_original_audio: 0,
                      title_lang: "en",
                      public_watchlist: 1,
                      public_activities: 1,
                      public_friends: 1,
                    },
                  }),
                };
              }
              return { ok: true, status: 200, json: async () => ({ ok: true }) };
            },
            AbortController: class { constructor() { this.signal = {}; } abort() {} },
            document: {
              readyState: "complete",
              body: makeEl("body", ""),
              documentElement: makeEl("html", ""),
              head: makeEl("head", ""),
              activeElement: null,
              getElementById: (id) => byId.get(id) || null,
              querySelector: (sel) => (sel === ".zoro-header" ? makeEl("header", "") : null),
              querySelectorAll: () => [],
              createElement: (tag) => makeEl(tag, ""),
              addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
              removeEventListener: () => {},
            },
          };
          sandbox.window = sandbox;
          sandbox.location = { pathname, search: "", hash, href: `${baseUrl}${pathname}${hash}`, replace: () => {}, assign: () => {} };
          sandbox.history = { replaceState: (_a, _b, h) => { sandbox.location.hash = h; } };
          sandbox.matchMedia = () => ({ matches: false });
          sandbox.outerWidth = 1280;
          sandbox.innerWidth = 1280;
          sandbox.outerHeight = 800;
          sandbox.innerHeight = 800;
          sandbox.scrollY = 0;
          sandbox.addEventListener = (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); };
          sandbox.removeEventListener = () => {};
          sandbox.dispatchEvent = (ev) => { (winListeners[ev.type] || []).forEach((f) => f(ev)); };
          vm.runInNewContext(js, sandbox);
          for (const fn of (docListeners.DOMContentLoaded || [])) fn();
          const cleanup = () => {
            for (const id of vmTimeouts) clearTimeout(id);
            for (const id of vmIntervals) clearInterval(id);
          };
          return { byId, sandbox, cleanup };
        }

        const profSim = runPageSim(profileHtml, "/profile", "#watchlist");
        try {
          await new Promise((r) => setTimeout(r, 80));

          assert.equal(profSim.byId.get("profile-shell").hidden, false, "initProfilePage unhides #profile-shell");
          assert.equal(profSim.byId.get("profile-loading").hidden, true, "initProfilePage hides #profile-loading");
          assert.equal(profSim.byId.get("watchlist").hidden, false, "hash #watchlist opens watchlist panel");
          assert.equal(profSim.byId.get("profile-panel-profile").hidden, true, "hash #watchlist hides profile panel");
          assert.equal(profSim.byId.get("profile-continue-grid").innerHTML, "", "hidden Continue panel is not preloaded");
          assert.equal(profSim.byId.get("profile-history-list").innerHTML, "", "hidden History panel is not preloaded");

          profSim.byId.get("profile-tab-continue").dispatchEvent({ type: "click" });
          assert.equal(profSim.byId.get("profile-panel-continue").hidden, false, "clicking Continue tab opens continue panel");
          assert.equal(profSim.byId.get("watchlist").hidden, true, "clicking Continue tab hides watchlist panel");
          await new Promise((resolve) => setImmediate(resolve));
          assert.ok(profSim.byId.get("profile-continue-grid").innerHTML.includes("One Piece"), "Continue renders on demand");

          profSim.byId.get("profile-tab-history").dispatchEvent({ type: "click" });
          assert.equal(profSim.byId.get("profile-panel-history").hidden, false, "clicking History tab opens history panel");
          await new Promise((resolve) => setImmediate(resolve));
          assert.ok(profSim.byId.get("profile-history-list").innerHTML.includes("One Piece"), "History renders on demand");

          profSim.byId.get("profile-cp-toggle").dispatchEvent({ type: "click" });
          assert.equal(profSim.byId.get("profile-password-block").hidden, false, "clicking Change password opens password block");

          profSim.byId.get("profile-avatar-edit-btn").dispatchEvent({ type: "click" });
          assert.equal(profSim.byId.get("avatar-picker-modal").hidden, false, "clicking avatar edit opens avatar modal");

          // Header dropdown open/close
          profSim.byId.get("btn-user-profile").dispatchEvent({ type: "click", stopPropagation: () => {} });
          assert.equal(profSim.byId.get("user-dropdown-menu").classList.contains("is-open"), true, "clicking user badge opens dropdown");
        } finally {
          profSim.cleanup();
        }

        const setSim = runPageSim(settingsHtml, "/settings", "");
        try {
          await new Promise((r) => setTimeout(r, 80));
          assert.equal(setSim.byId.get("settings-shell").hidden, false, "initSettingsPage unhides #settings-shell");
          assert.equal(setSim.byId.get("settings-loading").hidden, true, "initSettingsPage hides #settings-loading");
          assert.equal(setSim.byId.get("setting-public_watchlist").checked, true, "public_watchlist toggle reflects API state");
        } finally {
          setSim.cleanup();
        }
      } finally {
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    await test("Anime avatars: 12 inline SVG presets, picker HTML, comment/header/profile rendering, and CSS clipping", async () => {
      const pagesDir = fileURLToPath(new URL("../../ani-verse", import.meta.url));
      const profileHtml = readFileSync(`${pagesDir}/profile.html`, "utf8");
      const watchHtml = readFileSync(`${pagesDir}/watch.html`, "utf8");
      const css = readFileSync(`${pagesDir}/css/zoro-aizen.css`, "utf8");
      const js = readFileSync(`${pagesDir}/js/zoro-aizen.js`, "utf8");

      // 1. profile.html has 12 picker options, anime avatar subtitle, and no plain "U" initial
      for (let t = 1; t <= 12; t++) {
        assert.ok(profileHtml.includes(`data-tone="${t}"`), `profile.html includes avatar option data-tone="${t}"`);
      }
      assert.ok(!profileHtml.includes('data-tone="13"'), "profile.html has exactly 12 avatar options");
      assert.ok(/choose an anime avatar/i.test(profileHtml), "profile.html subtitle mentions anime avatar");
      assert.ok(!/color tone/i.test(profileHtml), "profile.html no longer says color tone");
      assert.ok(profileHtml.includes('id="profile-avatar" aria-hidden="true"></span>'), "profile.html #profile-avatar does not render plain U");
      assert.ok(!/<span class="avatar-picker-swatch[^"]*">U<\/span>/.test(profileHtml), "profile.html swatches do not render plain U");
      assert.ok(watchHtml.includes('id="comment-form-avatar"') && !watchHtml.includes('<div class="user-comment-avatar">U</div>'), "watch.html comment composer avatar does not render plain U");

      // 2. JS helper animeAvatarSvg & integration sites
      assert.ok(js.includes("function animeAvatarSvg("), "zoro-aizen.js defines animeAvatarSvg(tone)");
      assert.ok(js.includes("animeAvatarSvg(currentUser.avatarTone)"), "updateHeaderUser uses animeAvatarSvg");
      assert.ok(js.includes("avatarEl.innerHTML = animeAvatarSvg(tone)"), "renderProfileUser injects animeAvatarSvg into profile avatar");
      assert.ok(js.includes("swatch.innerHTML = animeAvatarSvg(optTone)"), "renderProfileUser injects animeAvatarSvg into swatches");
      assert.ok(js.includes("avatar.innerHTML = animeAvatarSvg(tone)"), "buildCommentNode injects animeAvatarSvg");
      assert.ok(js.includes("formAvatar.innerHTML = animeAvatarSvg(tone)"), "applyCommentAuthState updates comment composer anime avatar");

      // 3. Evaluate animeAvatarSvg & buildCommentNode directly
      const { animeAvatarSvg, normalizeAvatarTone, buildCommentNode } = evalZoroBlock(
        "COMMENT_TEXT_LOGIC",
        ["animeAvatarSvg", "normalizeAvatarTone", "buildCommentNode"]
      );
      const svgs = [];
      for (let t = 1; t <= 12; t++) {
        assert.equal(normalizeAvatarTone(t), t);
        const svg = animeAvatarSvg(t);
        assert.ok(svg.startsWith("<svg ") && svg.includes("</svg>"), `tone ${t} produces inline SVG`);
        assert.ok(!svg.includes("<script") && !svg.includes("<img"), `tone ${t} SVG is clean`);
        svgs.push(svg);
      }
      assert.equal(new Set(svgs).size, 12, "all 12 anime avatar SVGs are distinct");
      assert.equal(animeAvatarSvg(null), svgs[0], "null tone falls back to default anime avatar 1");
      assert.equal(animeAvatarSvg(0), svgs[0], "tone 0 falls back to default anime avatar 1");
      assert.equal(animeAvatarSvg(13), svgs[0], "tone 13 falls back to default anime avatar 1");
      assert.equal(animeAvatarSvg("<script>"), svgs[0], "string tone falls back safely to default anime avatar 1");

      class AvNode {
        constructor(tag) {
          this.tagName = String(tag).toUpperCase();
          this.children = [];
          this.attributes = {};
          this.style = {};
          this._text = "";
          this.innerHTML = "";
        }
        set textContent(v) { this._text = String(v); }
        get textContent() { return this._text; }
        set className(v) { this.attributes.class = v; }
        get className() { return this.attributes.class; }
        setAttribute(k, v) { this.attributes[k] = String(v); }
        appendChild(c) { this.children.push(c); return c; }
      }
      const prevDoc = globalThis.document;
      globalThis.document = { createElement: (tag) => new AvNode(tag) };
      try {
        const guestNode = buildCommentNode({ user_name: "Guest", content: "hi", avatar_tone: null, is_guest: true, created_at: Date.now() });
        assert.equal(guestNode.children[0].className, "user-comment-avatar avatar-tone-1");
        assert.equal(guestNode.children[0].innerHTML, svgs[0], "guest comment gets default anime avatar 1");
        const memberNode = buildCommentNode({ user_name: "Member", content: "hey", avatar_tone: 12, is_guest: false, created_at: Date.now() });
        assert.equal(memberNode.children[0].className, "user-comment-avatar avatar-tone-12");
        assert.equal(memberNode.children[0].innerHTML, svgs[11], "member comment gets anime avatar 12");
      } finally {
        globalThis.document = prevDoc;
      }

      // 4. CSS clipping & 12-option grid styles
      assert.ok(css.includes(".user-avatar-circle svg") && css.includes(".avatar-picker-swatch svg"), "CSS sizes inline avatar SVGs");
      assert.ok(css.includes("grid-template-columns: repeat(4, minmax(0, 1fr))"), "CSS uses 4-column desktop picker grid for 12 options");
      assert.ok(css.includes("overflow: hidden;"), "CSS clips avatar circles");
    });

    await test("Bot protection: scanner paths, bad/empty UA, allowlist, rate limits, and 100kb body cap", async () => {
      // 1. Scanner paths -> 403 { ok: false, error: "forbidden" }
      for (const badPath of ["/index.php", "/wp-login.php", "/.env", "/.env.local", "/.git/config", "/vendor/phpunit", "/%2eenv"]) {
        const res = await fetch(`${baseUrl}${badPath}`);
        assert.equal(res.status, 403, `${badPath} returns 403`);
        assert.deepEqual(await res.json(), { ok: false, error: "forbidden" }, `${badPath} returns forbidden JSON`);
      }

      // /.well-known/ is exempt from dotfile block (404 when absent, not 403)
      const wellKnownRes = await fetch(`${baseUrl}/.well-known/security.txt`);
      assert.equal(wellKnownRes.status, 404, "/.well-known/security.txt is not blocked with 403");

      // Substring "vendor" inside a slug must not block
      const vendorSlugRes = await fetch(`${baseUrl}/anime/my-vendor-title`);
      assert.equal(vendorSlugRes.status, 404, "slug containing vendor substring is not blocked");

      // Google verification HTML and /home remain accessible
      const googleVerifyRes = await fetch(`${baseUrl}/google6cd0b735e15bd00c.html`);
      assert.equal(googleVerifyRes.status, 200, "google verification html returns 200");
      const homeRes = await fetch(`${baseUrl}/home`);
      assert.equal(homeRes.status, 200, "/home returns 200");

      // 2. Bad UA vs Allowlisted UA vs SEO crawler vs Empty UA
      const sqlmapRes = await fetch(`${baseUrl}/home`, { headers: { "User-Agent": "sqlmap/1.7" } });
      assert.equal(sqlmapRes.status, 403, "sqlmap UA blocked on /home");
      assert.deepEqual(await sqlmapRes.json(), { ok: false, error: "forbidden" });

      const googlebotHome = await fetch(`${baseUrl}/home`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" } });
      assert.equal(googlebotHome.status, 200, "Googlebot UA allowed on /home");

      const googlebotScanner = await fetch(`${baseUrl}/.env`, { headers: { "User-Agent": "Googlebot/2.1" } });
      assert.equal(googlebotScanner.status, 403, "Googlebot UA still blocked on scanner path /.env");

      const semrushRes = await fetch(`${baseUrl}/home`, { headers: { "User-Agent": "SemrushBot/7~bl" } });
      assert.equal(semrushRes.status, 200, "SEO crawler SemrushBot is not blocked");

      const rawGetNoUa = (reqPath, headers = {}) =>
        new Promise((resolve, reject) => {
          const req = http.request(`${baseUrl}${reqPath}`, { method: "GET", headers }, (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { body += chunk; });
            res.on("end", () => resolve({ status: res.statusCode, body }));
          });
          req.on("error", reject);
          req.end();
        });

      const emptyUaHome = await rawGetNoUa("/home");
      assert.equal(emptyUaHome.status, 403, "missing UA on /home returns 403");
      assert.deepEqual(JSON.parse(emptyUaHome.body), { ok: false, error: "forbidden" });

      const blankUaHome = await rawGetNoUa("/home", { "User-Agent": "   " });
      assert.equal(blankUaHome.status, 403, "whitespace UA on /home returns 403");

      const emptyUaHealth = await rawGetNoUa("/api/health");
      assert.equal(emptyUaHealth.status, 200, "missing UA on GET /api/health is exempt and returns 200");
      assert.equal(JSON.parse(emptyUaHealth.body).ok, true);

      // 3. Per-IP API rate limit (ANIVERSE_API_RATE_MAX=30)
      const limitedIp = "203.0.113.201";
      for (let i = 0; i < 30; i++) {
        const r = await fetch(`${baseUrl}/api/player/config`, {
          headers: { "X-Forwarded-For": limitedIp },
        });
        assert.equal(r.status, 200, `API call ${i + 1}/30 succeeds for ${limitedIp}`);
      }
      const overLimit = await fetch(`${baseUrl}/api/player/config`, {
        headers: { "X-Forwarded-For": limitedIp },
      });
      assert.equal(overLimit.status, 429, "31st API call returns 429");
      assert.deepEqual(await overLimit.json(), { ok: false, error: "too_many_requests" });
      const retryAfter = Number(overLimit.headers.get("retry-after"));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `Retry-After header >= 1 (got ${retryAfter})`);

      // Exemptions: GET /api/health, allowlisted Googlebot, and another IP all still 200
      const healthStillOk = await fetch(`${baseUrl}/api/health`, {
        headers: { "X-Forwarded-For": limitedIp },
      });
      assert.equal(healthStillOk.status, 200, "GET /api/health exempt from API rate limit");

      const botStillOk = await fetch(`${baseUrl}/api/player/config`, {
        headers: { "X-Forwarded-For": limitedIp, "User-Agent": "Googlebot/2.1" },
      });
      assert.equal(botStillOk.status, 200, "allowlisted bot exempt from API rate limit");

      const otherIpOk = await fetch(`${baseUrl}/api/player/config`, {
        headers: { "X-Forwarded-For": "203.0.113.202" },
      });
      assert.equal(otherIpOk.status, 200, "different IP still returns 200");

      // Global rate limit (ANIVERSE_GLOBAL_RATE_MAX=50) on pages/static
      const globalLimitedIp = "203.0.113.203";
      for (let i = 0; i < 50; i++) {
        const r = await fetch(`${baseUrl}/robots.txt`, {
          headers: { "X-Forwarded-For": globalLimitedIp },
        });
        assert.equal(r.status, 200, `global call ${i + 1}/50 succeeds for ${globalLimitedIp}`);
      }
      const globalOverLimit = await fetch(`${baseUrl}/robots.txt`, {
        headers: { "X-Forwarded-For": globalLimitedIp },
      });
      assert.equal(globalOverLimit.status, 429, "51st global call returns 429");
      assert.deepEqual(await globalOverLimit.json(), { ok: false, error: "too_many_requests" });
      const globalRetryAfter = Number(globalOverLimit.headers.get("retry-after"));
      assert.ok(Number.isFinite(globalRetryAfter) && globalRetryAfter >= 1, `global Retry-After >= 1 (got ${globalRetryAfter})`);

      // 4. Oversized JSON body (>100kb) returns 413 JSON, not 500
      const bigBody = JSON.stringify({ email: "a@b.com", password: "x".repeat(120 * 1024) });
      const oversizedRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.205" },
        body: bigBody,
      });
      assert.equal(oversizedRes.status, 413, "oversized JSON body returns 413");
      const oversizedJson = await oversizedRes.json();
      assert.equal(oversizedJson.ok, false);
    });

    await test("Part 2: trailers, main VA selection, tag filtering, and episode titles on /api/live/:id", async () => {
      const detail = fakeMedia({
        id: 1735,
        idMal: 1735,
        title: { romaji: "NARUTO: Shippuuden", english: "Naruto: Shippuden", native: null },
        trailer: { id: "1dy2zPPrKD0", site: "youtube", thumbnail: "https://i.ytimg.com/vi/1dy2zPPrKD0/hqdefault.jpg" },
        characters: {
          edges: [
            {
              role: "MAIN",
              node: { name: { full: "Kakashi Hatake" }, image: { large: "https://s4.anilist.co/kakashi.jpg" } },
              voiceActors: [
                { name: { full: "Mutsumi Tamura" }, image: { large: "https://s4.anilist.co/tamura.jpg" } },
                { name: { full: "Kazuhiko Inoue" }, image: { large: "https://s4.anilist.co/inoue.jpg" } },
              ],
              voiceActorRoles: [
                { roleNotes: "Child", voiceActor: { name: { full: "Mutsumi Tamura" }, image: { large: "https://s4.anilist.co/tamura.jpg" } } },
                { roleNotes: null, voiceActor: { name: { full: "Kazuhiko Inoue" }, image: { large: "https://s4.anilist.co/inoue.jpg" } } },
              ],
            },
          ],
        },
        tags: [
          { name: "Ninja", rank: 96, isMediaSpoiler: false },
          { name: "Cultivation", rank: 70, isMediaSpoiler: false },
          { name: "Kaiju", rank: 54, isMediaSpoiler: true },
          { name: "Gender Bending", rank: 29, isMediaSpoiler: false },
        ],
        streamingEpisodes: [
          { title: "Episode 1 - Homecoming", thumbnail: "https://img1.ak.crunchyroll.com/ep1.jpg" },
          { title: "Episode 2 - The Akatsuki Makes Its Move", thumbnail: "https://img1.ak.crunchyroll.com/ep2.jpg" },
        ],
      });
      mockAniList({ mediaById: { 1735: detail } });

      const res = await fetch(`${baseUrl}/api/live/1735`);
      assert.equal(res.status, 200);
      const { title } = await res.json();
      assert.equal(title.trailer.id, "1dy2zPPrKD0");
      assert.equal(title.trailer.site, "youtube");
      assert.ok(title.trailer.embedUrl.includes("youtube-nocookie.com/embed/1dy2zPPrKD0"));
      assert.equal(title.characters[0].voiceActor.name, "Kazuhiko Inoue", "main/adult VA wins over child VA");
      assert.deepEqual(title.tags.map((t) => t.name), ["Ninja"], "spoiler and <75 rank tags are filtered out");
      assert.equal(title.episodeTitles[1], "Homecoming");
      assert.equal(title.episodeTitles[2], "The Akatsuki Makes Its Move");
      resetAniListMock();
    });

    await test("Part 2: /api/search drops unrelated fuzzy noise when strong matches exist", async () => {
      mockAniList({
        mediaList: [
          fakeMedia({ id: 97962, idMal: 97962, title: { romaji: "Suntory Minami Alps", english: "Suntory Minami Alps", native: null } }),
          fakeMedia({ id: 21519, idMal: 32281, title: { romaji: "Kimi no Na wa.", english: "Your Name.", native: "君の名は。" } }),
          fakeMedia({ id: 4835, idMal: 4835, title: { romaji: "BLEACH: Fade to Black - Kimi no Na wo Yobu", english: "Bleach the Movie: Fade to Black", native: null } }),
        ],
      });
      const res = await fetch(`${baseUrl}/api/search?q=Your%20Name`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data.results.map((r) => r.anilistId), [21519], "unrelated Bleach/Suntory results are filtered out");
      resetAniListMock();
    });

    await test("Part 2: /api/airing and /schedule return today + upcoming 7 days chronologically with matching SUB counts", async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      mockAniList({
        airing: [
          { airingAt: nowSec + 3600, episode: 7, media: fakeMedia({ id: 901, idMal: 901, episodes: 12 }) },
        ],
      });
      const res = await fetch(`${baseUrl}/api/airing`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.results[0].episode, 7);
      assert.equal(data.results[0].media.episodes, 7, "media.episodes matches listed episode for SUB count");
      assert.ok(anilistRequests[0].query.includes("sort: TIME"), "airing schedule is chronological");

      const schedRes = await fetch(`${baseUrl}/schedule`);
      assert.equal(schedRes.status, 200);
      const schedHtml = await schedRes.text();
      const todayIso = new Date().toISOString().slice(0, 10);
      assert.ok(schedHtml.includes(`datetime="${todayIso}"`), "/schedule includes today in chronological dates");
      resetAniListMock();
    });

    await test("Part 2: /api/browse?genre=Action resolves real filtered count instead of 5000 cap", async () => {
      const all = Array.from({ length: 185 }, (_, i) =>
        fakeMedia({ id: 700000 + i, idMal: 700000 + i, genres: ["Action"] })
      );
      mockAniList({ allMedia: all, alwaysFull: true });
      const res = await fetch(`${baseUrl}/api/browse?genre=Action`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.pageInfo.total, 185, "filtered genre count resolves real total");
      assert.equal(data.pageInfo.lastPage, 16, "185 / 12 = 16 pages");
      resetAniListMock();
    });

    await test("Continue Watching dedupes multiple slugs sharing the same AniList/MAL identity", async () => {
      const email = `dedupe-${Date.now()}@example.com`;
      const reg = await postJson("/api/auth/register", {
        email,
        password: "password123",
        name: "Dedupe Tester",
      }, "198.51.100.145");
      assert.equal(reg.status, 201);
      const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];

      const slugA = "dedupe-frieren-a";
      const slugB = "dedupe-frieren-b";
      const now = new Date().toISOString();
      try {
        db.prepare(`
          INSERT INTO titles (slug, name, kind, tone, status, year, episodes, anilist_id, mal_id, created_at)
          VALUES (?, 'Frieren A', 'TV', 'amber', 'Finished', 2023, 28, 154587, 52991, ?),
                 (?, 'Frieren B', 'TV', 'amber', 'Finished', 2023, 28, 154587, 52991, ?)
        `).run(slugA, now, slugB, now);

        const postA = await fetch(`${baseUrl}/api/progress`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ slug: slugA, episode: 1, positionSec: 120, durationSec: 1440 }),
        });
        assert.equal(postA.status, 200);

        const postB = await fetch(`${baseUrl}/api/progress`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: cookie },
          body: JSON.stringify({ slug: slugB, episode: 1, positionSec: 240, durationSec: 1440 }),
        });
        assert.equal(postB.status, 200);

        const contRes = await fetch(`${baseUrl}/api/progress/continue`, { headers: { Cookie: cookie } });
        assert.equal(contRes.status, 200);
        const contData = await contRes.json();
        const matches = contData.items.filter((i) => i.slug === slugA || i.slug === slugB);
        assert.equal(matches.length, 1, "only one Continue Watching card should remain for the same AniList/MAL title");
        assert.equal(matches[0].slug, slugB, "newest progress row wins");

        const meData = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).json();
        assert.equal(meData.stats.continueCount, 1, "continueCount must match deduplicated items");
      } finally {
        db.prepare("DELETE FROM watch_progress WHERE title_slug IN (?, ?)").run(slugA, slugB);
        db.prepare("DELETE FROM history WHERE title_slug IN (?, ?)").run(slugA, slugB);
        db.prepare("DELETE FROM titles WHERE slug IN (?, ?)").run(slugA, slugB);
        db.prepare("DELETE FROM users WHERE email = ?").run(email);
      }
    });

    await test("Regression: /hindi-dubbed-anime never renders raw JSON INTERNAL_ERROR when AniList 429s", async () => {
      mockAniList({ status: 429 });
      const res = await fetch(`${baseUrl}/hindi-dubbed-anime`, { headers: { Accept: "text/html" } });
      assert.equal(res.status, 200);
      assert.ok((res.headers.get("content-type") || "").includes("text/html"), "must return HTML, never JSON");
      const html = await res.text();
      assert.ok(!html.includes("INTERNAL_ERROR"), "must never expose raw INTERNAL_ERROR JSON");
      assert.ok(html.includes("Hindi Dubbed Anime"), "renders Hindi Dubbed Anime HTML page");
      resetAniListMock();
    });

    console.log(`\nAll ${passed} E2E integration tests passed successfully!\n`);
  } finally {
    if (server) {
      server.close();
    }
  }
}

runTests().catch((err) => {
  console.error("E2E tests failed:", err);
  process.exit(1);
});
