import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";

const { chromium } = await import(process.env.ANIFLICK_PLAYWRIGHT_MODULE || "playwright");
const { app, db } = await import("./setup-db.js");
const realFetch = globalThis.fetch;
const providerCalls = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname === "graphql.anilist.co") {
    return new Response(JSON.stringify({ data: { Media: null, Page: { media: [], pageInfo: { hasNextPage: false, total: 0 } } } }), { headers: { "Content-Type": "application/json" } });
  }
  if (url.hostname === "blakiteapi.xyz") {
    providerCalls.push(url.hostname);
    return new Response('<script>window.CFG={"title":"Fixture (Hindi Dubbed)","dataId":"fixture","format":"MP4"};</script>');
  }
  if (url.hostname === "hugh.cdn.rumble.cloud") {
    providerCalls.push(url.hostname);
    return new Response(null, { headers: { "Content-Type": "video/mp4", "Content-Length": "2103" } });
  }
  if (url.hostname === "zokoanime.video") {
    providerCalls.push(url.hostname);
    return new Response(null, { status: 404 });
  }
  return realFetch(input, init);
};
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.ANIFLICK_BROWSER_EXECUTABLE || undefined });
const video = readFileSync(new URL("./fixtures/p0-video.mp4", import.meta.url));
const network = [];
const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
await context.route("**/*", async route => {
  const url = new URL(route.request().url());
  if (url.origin === base) return route.continue();
  if (url.hostname === "zokoanime.video" || url.hostname === "embed.animetvplus.site") {
    network.push(url.hostname);
    const script = url.hostname === "zokoanime.video"
      ? `parent.postMessage({channel:'zokoanime',type:'ready'},'*');setTimeout(()=>parent.postMessage({channel:'zokoanime',type:'time',currentTime:120,duration:1400},'*'),200)`
      : `parent.postMessage({source:'animetvplus-embed',type:'ready'},'*')`;
    return route.fulfill({ contentType: "text/html", body: `<html><body>Player fixture<script>${script}</script></body></html>` });
  }
  if (url.hostname === "hugh.cdn.rumble.cloud") {
    network.push(url.hostname);
    return route.fulfill({ contentType: "video/mp4", status: 206, headers: { "Content-Range": `bytes 0-${video.length - 1}/${video.length}`, "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" }, body: video });
  }
  if (/blakiteapi|nxsha|flixcloud|animegg/.test(url.hostname)) network.push(url.hostname);
  return route.abort();
});

const page = await context.newPage();
const watchPath = "/watch?slug=attack-on-titan&ep=1";
const play = page.getByRole("button", { name: "Play Episode" });

async function waitForPlay() {
  await page.waitForFunction(() => {
    const button = document.querySelector(".player-big-play");
    return button && !button.disabled;
  });
  assert.equal(await page.locator("iframe#zoko-embed-frame").count(), 0);
}

try {
  db.prepare("UPDATE titles SET genres = 'Ecchi' WHERE slug = 'frieren-beyond-journeys-end'").run();
  const gated = await page.goto(base + "/watch?slug=frieren-beyond-journeys-end&ep=1");
  assert.equal(gated.status(), 403);
  assert.equal(await page.locator("iframe").count(), 0);
  assert.equal(network.length, 0);
  await page.getByRole("button", { name: "I am 18 or older" }).click();
  await waitForPlay();
  assert.equal(network.length, 0);
  assert.equal(providerCalls.length, 0);
  console.log("PASS age confirmation in a fresh browser, followed by the unloaded facade");

  const auth = await context.request.post(base + "/api/auth/register", {
    headers: { "X-AniFlick-Request": "1" },
    data: { name: "Browser Test", email: "browser-p0@example.test", password: "fixture unrelated words" },
  });
  assert.equal(auth.status(), 201);
  const account = (await auth.json()).user.id;
  const login = await context.request.post(base + "/api/auth/login", {
    headers: { "X-AniFlick-Request": "1" },
    data: { email: "browser-p0@example.test", password: "fixture unrelated words" },
  });
  assert.equal(login.status(), 200);
  await page.goto(base + watchPath);
  await waitForPlay();
  await page.waitForTimeout(600);
  assert.equal(network.length, 0);
  assert.equal(providerCalls.length, 0);
  assert.ok(await page.getByRole("link", { name: "Privacy" }).first().isVisible());
  await play.click();
  const frame = page.locator("iframe#zoko-embed-frame");
  await page.waitForFunction(() => document.querySelector("#zoko-embed-frame")?.src.includes("zokoanime.video"));
  assert.ok((await frame.getAttribute("sandbox")).includes("allow-scripts"));
  assert.ok(!/allow-popups|allow-top-navigation/.test(await frame.getAttribute("sandbox")));
  assert.equal(await frame.getAttribute("referrerpolicy"), "no-referrer");
  await page.waitForFunction(id => !!localStorage.getItem(`av_zoko_progress:account:${id}`), account);
  assert.ok(network.includes("zokoanime.video"));

  await page.locator("#viewer-player-options summary").click();
  await page.locator('.server-pill[data-server="backup"]').click();
  await page.waitForFunction(() => document.querySelector("#zoko-embed-frame")?.src.includes("embed.animetvplus.site"));
  assert.ok(network.includes("embed.animetvplus.site"));
  assert.ok(!/allow-popups|allow-top-navigation/.test(await frame.getAttribute("sandbox")));

  await page.locator('.server-pill[data-server="vidstream3"]').click();
  await page.locator('video[aria-label="Hindi video player"]').waitFor();
  await page.waitForFunction(() => document.querySelector('video[aria-label="Hindi video player"]')?.readyState >= 2);
  assert.ok(network.includes("hugh.cdn.rumble.cloud"));
  console.log("PASS Play-triggered Zoko/TVplus frames, sandbox/referrer flags and Hindi media loading with provider fixtures");

  await page.locator("#btn-user-profile").click();
  await page.locator("#menu-item-logout").click();
  await page.waitForURL(base + "/home");
  await page.waitForFunction(() => !document.querySelector("#btn-user-profile"));
  assert.equal(await page.evaluate(id => localStorage.getItem(`av_zoko_progress:account:${id}`), account), null);
  assert.equal(await page.evaluate(() => localStorage.getItem("av_zoko_progress")), null);
  await page.locator("#continue-watching-section").waitFor({ state: "hidden" });

  await page.goto(base + watchPath);
  await waitForPlay();
  await page.locator("#viewer-player-options summary").click();
  await page.locator('.server-pill[data-server="zoko"]').click();
  await play.click();
  await page.waitForFunction(() => !!localStorage.getItem("av_zoko_progress"));
  await page.goto(base + "/home");
  await page.locator("#continue-clear").waitFor();
  await page.locator("#continue-clear").click();
  await page.waitForFunction(() => !localStorage.getItem("av_zoko_progress"));
  await page.locator("#continue-watching-section").waitFor({ state: "hidden" });
  console.log("PASS 7: account-scoped watch progress, logout and one-click guest Clear");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  globalThis.fetch = realFetch;
}
