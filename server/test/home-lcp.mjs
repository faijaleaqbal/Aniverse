import { once } from "node:events";
import { app } from "./setup-db.js";

const { chromium } = await import(process.env.ANIFLICK_PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;

try {
  const catalogue = await (await fetch(base + "/api/titles?limit=8")).json();
  for (const t of catalogue.titles) {
    t.banner = t.bannerLocal = "/img/banners/" + t.slug + ".jpg";
    t.cover = t.coverLocal = "/img/covers/" + t.slug + ".jpg";
  }
  for (let run = 1; run <= 3; run++) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, reducedMotion: "reduce",
    });
    await context.addInitScript(() => {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          window.lastLcp = { ms: entry.startTime, element: entry.element?.className, url: entry.url };
        }
      }).observe({ type: "largest-contentful-paint", buffered: true });
    });
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (url.pathname === "/api/browse") {
        return route.fulfill({ json: { ok: true, results: catalogue.titles, pageInfo: {} } });
      }
      return route.fulfill({ json: url.pathname === "/api/titles" ? catalogue : {} });
    });
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.goto(base + "/home");
    await page.waitForTimeout(3000);
    const lcp = await page.evaluate(() => window.lastLcp);
    if (!lcp) throw new Error("No LCP entry observed");
    console.log("Run", run, lcp);
    await context.close();
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
