// Optional browser regression pass. See docs/SITE-UI-AUDIT.md.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = await import(process.env.ANIFLICK_PLAYWRIGHT_MODULE || "playwright");
const { app } = await import("./setup-db.js");
const upstreamChromium = process.env.ANIFLICK_CHROMIUM_MODULE;
const binary = upstreamChromium ? (await import(upstreamChromium)).default : null;
const browser = await chromium.launch(binary
  ? { executablePath: await binary.executablePath(), args: binary.args }
  : {});
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;

const slug = "ronin-of-the-neon-ward"; // The fixture has long, real episode names.
const detail = `/anime/${slug}`;
const watch = `/watch?slug=${slug}&ep=2`;
const paths = [
  "/", "/home", "/browse", "/browse?q=one", "/az-list", "/genres", "/schedule",
  detail, watch, "/about", "/news", "/guides", "/faq", "/contact", "/privacy",
  "/terms", "/dmca", "/login", "/login?mode=register", "/reset-password",
  "/not-a-real-page", "/profile", "/profile#watchlist", "/profile#history", "/settings",
];
const mounts = {
  "/home": ".spotlight-slide.is-active .spotlight-title-link",
  "/browse": "#zoro-main-grid .zoro-card:not(.zoro-card-skeleton)",
  "/browse?q=one": "#zoro-main-grid .zoro-card:not(.zoro-card-skeleton)",
  "/az-list": "#az-grid .zoro-card:not(.zoro-card-skeleton)",
  "/genres": ".genre-shelf-card[data-genre]:not(.genre-shelf-skeleton)",
  [detail]: "#detail-title[data-title-en]",
  [watch]: "#watch-anime-title-h1[data-title-en]",
  "/profile": "#profile-shell",
  "/profile#watchlist": "#profile-watchlist-grid .zoro-card",
  "/profile#history": ".profile-history-item",
  "/settings": "#settings-shell",
};

try {
  const ctx = await browser.newContext({ reducedMotion: "reduce" });
  await ctx.route(/^(?!http:\/\/127\.0\.0\.1:)/, (route) => route.fulfill({ status: 204 }));
  await ctx.addInitScript(() => localStorage.setItem("aniflick-cookie-consent", "rejected"));
  await ctx.addInitScript({ path: process.env.ANIFLICK_AXE_PATH || require.resolve("axe-core/axe.min.js") });
  const req = ctx.request;
  const data = await (await req.get(origin + "/api/titles?limit=10")).json();
  const results = data.titles.map((title) => ({ ...title, id: title.anilistId, catalogSlug: title.slug }));
  const pageInfo = { currentPage: 1, lastPage: 3, hasNextPage: true, total: 30 };
  const mockList = (route) => route.fulfill({ json: { ok: true, results, pageInfo } });
  await ctx.route("**/api/browse?*", mockList);
  await ctx.route("**/api/az?*", mockList);
  await ctx.route("**/api/genres", (route) => route.fulfill({
    json: { ok: true, allGenres: ["Action", "Adventure", "Drama", "Slice of Life", "Science Fiction"] },
  }));
  await ctx.route("**/api/search?*", (route) => route.fulfill({
    json: { ok: true, results: [], local: results.slice(0, 1), pageInfo },
  }));
  await ctx.route("**/api/airing?*", (route) => route.fulfill({
    json: { ok: true, results: [], pageInfo },
  }));
  await ctx.route("**/api/schedule?*", (route) => route.fulfill({
    json: { ok: true, results: [], schedule: [], items: [] },
  }));

  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const findings = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/login");
  for (const width of [320, 1280]) {
    console.log("Account keyboard flow", width);
    await page.setViewportSize({ width, height: 900 });
    if (width === 320) {
      const current = page.getByRole("tab", { name: "Sign In" });
      await current.focus();
      await current.press("ArrowRight");
      assert.equal(await page.getByRole("tab", { name: "Register" }).getAttribute("aria-selected"), "true");
      assert.equal(await page.locator("#signin-panel").evaluate((element) => element.inert), true);
      await page.getByRole("tab", { name: "Register" }).press("Home");
    } else {
      await page.locator("#btn-show-register").click();
      await page.waitForFunction(() => document.activeElement?.id === "register-name");
      await page.locator("#btn-show-signin").click();
      await page.waitForFunction(() => document.activeElement?.id === "signin-email");
    }
    await page.getByRole("button", { name: "Forgot password?" }).click();
    assert.equal(await page.locator("#forgot-email").evaluate((element) => document.activeElement === element), true);
    await page.getByRole("button", { name: /Back to sign in/ }).click();
    assert.equal(await page.locator("#btn-forgot-open").evaluate((element) => document.activeElement === element), true);
  }

  const post = async (path, data) => {
    const response = await req.post(origin + path, { data });
    assert.ok(response.ok(), `${path}: ${response.status()}`);
  };
  await post("/api/auth/register", { name: "Layout_Viewer", email: "layout@example.com", password: "sample-test-password" });
  await post(`/api/watchlist/${slug}`, { status: "watching", isPublic: false });
  await post("/api/progress", { slug, episode: 2, positionSec: 87, durationSec: 1440 });

  for (const path of paths) {
    const response = await page.goto(origin + path, { waitUntil: "domcontentloaded" });
    if (response) assert.equal(response.status(), path === "/not-a-real-page" ? 404 : 200, path);
    else assert.ok(path.includes("#"), `${path} must load or navigate within its document`);
    if (mounts[path]) await page.locator(mounts[path]).first().waitFor({ state: "visible" });
    for (const theme of ["dark", "light"]) {
      if (await page.locator(".zoro-header").count()) {
        await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
        await page.evaluate(async () => {
          // Audit the settled colors, not the intermediate CSS transition.
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition)
            .map((a) => a.finished.catch(() => {})));
        });
      }
      for (const width of [320, 390, 768, 1280, 1873]) {
        await page.setViewportSize({ width, height: 900 });
        const label = `${path} (${theme}, ${width}px)`;
        const check = await page.evaluate(async () => {
          await document.fonts.ready;
          return {
            width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
            visibleHeadings: [...document.querySelectorAll("h1")]
              .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible").length,
          };
        });
        if (check.width > width + 1) findings.push([label, "horizontal overflow", check.width]);
        if (!check.visibleHeadings) findings.push([label, "missing visible main heading"]);
        if (width !== 390) continue;
        const violations = await page.evaluate(async () => (await window.axe.run(document, {
          runOnly: { type: "rule", values: ["button-name", "label", "select-name", "image-alt",
            "color-contrast", "region", "landmark-one-main", "aria-valid-attr-value",
            "aria-hidden-focus", "link-name", "duplicate-id-aria"] },
        })).violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)]));
        if (violations.length) findings.push([label, ...violations]);
      }
    }
    console.log(findings.some(([label]) => label.startsWith(path + " (")) ? "FAIL" : "PASS", path);
  }
  assert.deepEqual(errors, [], "uncaught browser errors");
  assert.deepEqual(findings, [], JSON.stringify(findings));
  console.log(`PASS ${paths.length} routes/states at 5 widths in both themes; account keyboard flows.`);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
