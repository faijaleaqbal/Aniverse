import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";

process.env.COOKIE_SECURE = "true";
process.env.ANIVERSE_TRUST_PROXY = "1";
const { app, db } = await import("./setup-db.js");
const { hashPassword, titleView } = await import("../src/utils.js");
const { verifyTurnstile } = await import("../src/turnstile.js");
const { setPasswordRangeFetchForTests } = await import("../src/password-policy.js");
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const slug = "frieren-beyond-journeys-end";
let ip = 10;
const nextIp = () => `198.51.100.${ip++}`;

function request(path, { method = "GET", body, cookie, csrf = true, address = nextIp(), headers = {} } = {}) {
  return fetch(base + path, {
    method,
    headers: {
      "X-Forwarded-For": address,
      ...(csrf ? { "X-AniFlick-Request": "1" } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function cookieFrom(response, name) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(name + "="));
  assert.ok(Boolean(cookie), "expected cookie issued");
  assert.ok(/(?:^|;\s*)HttpOnly(?:;|$)/i.test(cookie));
  assert.ok(/(?:^|;\s*)Secure(?:;|$)/i.test(cookie));
  assert.ok(/SameSite=Lax/i.test(cookie));
  assert.ok(!/;\s*Domain=/i.test(cookie));
  return cookie.split(";")[0];
}

const password = "test-only unrelated words";
async function register(email) {
  const response = await request("/api/auth/register", { method: "POST", body: { email, name: "Test account", password } });
  assert.equal(response.status, 201);
  return { cookie: cookieFrom(response, "av_session"), user: (await response.json()).user };
}

try {
  db.prepare("UPDATE titles SET name = 'AAA Mature Test', genres = 'Ecchi' WHERE slug = ?").run(slug);
  const title = titleView(db.prepare("SELECT * FROM titles WHERE slug = ?").get(slug));
  const watch = `/watch?slug=${slug}&ep=1`;
  for (const path of [watch, `/watch?live=${title.anilistId}&ep=1`, `/w%61tch.html?slug=${slug}&ep=1`]) {
    const response = await request(path);
    assert.equal(response.status, 403);
    const html = await response.text();
    assert.ok(html.includes("Age confirmation required"));
    assert.ok(!/<iframe\b|rel="(?:preconnect|dns-prefetch)"/.test(html));
    assert.ok(!response.headers.get("content-security-policy").includes("zokoanime.video"));
  }
  for (const path of [`/api/stream/${slug}/1`, `/api/titles/${slug}/episodes/1`, `/api/player/authorize?slug=${slug}&ep=1`,
    `/api/dub-availability/${slug}/1`, `/api/animegg/${title.anilistId}/1`, `/api/animegg/by-slug/${slug}/1`,
    `/api/hindi/vidstream3?tmdbId=123&anilistId=${title.anilistId}&titleEpisode=1`]) {
    assert.equal((await request(path)).status, 403, `age gate protects ${path.split("?")[0]}`);
  }
  assert.equal((await request(watch, { cookie: "av_age_confirmation=true" })).status, 403);
  const hidden = await request("/api/titles?home=1&limit=100");
  assert.ok(!(await hidden.json()).titles.some(item => item.slug === slug));
  assert.ok(!(await (await request("/home")).text()).includes("AAA Mature Test"));
  const confirmation = await request("/api/age/confirm", { method: "POST", body: { confirmed: true } });
  assert.equal(confirmation.status, 200);
  const age = cookieFrom(confirmation, "av_age_confirmation");
  const allowed = await request(watch, { cookie: age, headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(allowed.status, 200);
  assert.ok(allowed.headers.get("strict-transport-security").includes("31536000"));
  assert.equal(allowed.headers.get("referrer-policy"), "no-referrer");
  assert.equal(allowed.headers.get("x-content-type-options"), "nosniff");
  assert.ok(allowed.headers.get("permissions-policy").includes("camera=()"));
  assert.ok(allowed.headers.get("content-security-policy").includes("frame-ancestors 'none'"));
  assert.ok(allowed.headers.get("content-security-policy").includes("zokoanime.video"));
  assert.ok(!/<iframe\b/.test(await allowed.text()));
  assert.equal((await request(`/api/player/authorize?slug=${slug}&ep=1`, { cookie: age })).status, 200);
  assert.equal((await request(`/api/stream/${slug}/1`, { cookie: age })).status, 200);
  assert.equal((await request(`/api/stream/${slug}/1?mal_id=99999`, { cookie: age })).status, 400);
  assert.ok((await (await request("/api/titles?home=1&limit=100", { cookie: age })).json()).titles.some(item => item.slug === slug));
  console.log("PASS 1–2: server age gate, embed authorization, homepage hiding, empty initial player and scoped CSP");

  const previousEnv = process.env.NODE_ENV;
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  process.env.NODE_ENV = "production";
  delete process.env.TURNSTILE_SECRET_KEY;
  await assert.rejects(verifyTurnstile({ token: "unit-fixture" }), { status: 403 });
  process.env.TURNSTILE_SECRET_KEY = "test-only-fixture";
  const fake = data => async () => new Response(JSON.stringify(data));
  await assert.rejects(verifyTurnstile({ token: "unit-fixture", fetchImpl: fake({ success: true, hostname: "other.example" }) }), { status: 403 });
  await assert.rejects(verifyTurnstile({ token: "unit-fixture", fetchImpl: async () => { throw Error("offline"); } }), { status: 403 });
  await assert.rejects(verifyTurnstile({ token: "unit-fixture", fetchImpl: fake({ success: false, "error-codes": ["timeout-or-duplicate"] }) }), { status: 403 });
  assert.ok((await verifyTurnstile({ token: "unit-fixture", fetchImpl: fake({ success: true, hostname: "aniflick.duckdns.org" }) })).ok);
  const capturedAlerts = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  try {
    console.error = event => capturedAlerts.push(event);
    console.warn = () => {};
    for (let i = 0; i < 6; i++) {
      await assert.rejects(verifyTurnstile({ token: "unit-fixture", fetchImpl: fake({ success: false, "error-codes": ["internal-error"] }) }), { status: 403 });
    }
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
  assert.ok(capturedAlerts.some(event => JSON.parse(event).event === "turnstile_siteverify_alert"));
  process.env.NODE_ENV = previousEnv;
  if (previousSecret !== undefined) process.env.TURNSTILE_SECRET_KEY = previousSecret;
  else delete process.env.TURNSTILE_SECRET_KEY;
  console.log("PASS 3: Turnstile unavailable, rejected, hostname-mismatched and successful validation");

  const a = await register("p0-a@example.test");
  const b = await register("p0-b@example.test");
  const settings = (await (await request("/api/settings", { cookie: a.cookie })).json()).settings;
  for (const key of ["public_profile", "public_watchlist", "public_activities", "public_friends"]) assert.equal(settings[key], 0);
  const listSlug = "attack-on-titan";
  const added = await request(`/api/watchlist/${listSlug}`, { method: "POST", cookie: a.cookie, body: { status: "watching" } });
  assert.equal(added.status, 200);
  assert.equal((await added.json()).entry.isPublic, false);
  const progress = await request("/api/progress", { method: "POST", cookie: a.cookie, body: { slug: listSlug, episode: 1, positionSec: 200, durationSec: 1400 } });
  assert.equal(progress.status, 200);
  assert.equal((await (await request("/api/watchlist", { cookie: a.cookie })).json()).items.length, 1);
  assert.equal((await (await request(`/api/watchlist?userId=${a.user.id}`, { cookie: b.cookie })).json()).items.length, 0);
  assert.equal((await request(`/api/watchlist?userId=${a.user.id}`)).status, 401);
  assert.equal((await (await request(`/api/history?userId=${a.user.id}`, { cookie: b.cookie })).json()).history.length, 0);
  assert.equal((await request(`/api/history?userId=${a.user.id}`)).status, 401);
  assert.equal((await (await request("/api/progress/continue", { cookie: b.cookie })).json()).items.length, 0);
  assert.equal((await (await request("/api/progress/continue")).json()).items.length, 0);
  assert.equal((await (await request(`/api/auth/me?userId=${a.user.id}`, { cookie: b.cookie })).json()).user.id, b.user.id);
  assert.equal((await (await request(`/api/auth/me?userId=${a.user.id}`)).json()).user, null);
  assert.equal((await request(`/api/friends?userId=${a.user.id}`, { cookie: b.cookie })).status, 404);
  assert.equal((await request(`/api/profile/${a.user.id}`)).status, 404);
  console.log("PASS 4: private settings/list inheritance and two-account/guest isolation");

  assert.equal((await request("/api/settings", { method: "POST", csrf: false, cookie: a.cookie, body: { public_watchlist: 1 } })).status, 403);
  assert.equal((await request("/API/settings", { method: "POST", csrf: false, cookie: a.cookie, body: { public_watchlist: 1 } })).status, 403);
  assert.equal((await request("/api/auth/logout", { method: "POST", cookie: a.cookie, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const login = await request("/api/auth/login", { method: "POST", cookie: a.cookie, body: { email: "p0-a@example.test", password } });
  assert.equal(login.status, 200);
  const rotated = cookieFrom(login, "av_session");
  assert.ok(rotated !== a.cookie, "session must rotate");
  assert.equal((await (await request("/api/auth/me", { cookie: a.cookie })).json()).user, null);
  assert.equal((await request("/api/auth/logout", { method: "POST", cookie: rotated })).status, 200);
  assert.equal((await (await request("/api/auth/me", { cookie: rotated })).json()).user, null);
  const address = nextIp();
  for (let i = 0; i < 5; i++) assert.equal((await request("/api/auth/login", { method: "POST", address, body: { email: "p0-b@example.test", password: "incorrect" } })).status, 401);
  const throttled = await request("/api/auth/login", { method: "POST", address, body: { email: "p0-b@example.test", password: "incorrect" } });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
  console.log("PASS 5: security headers/cookie flags, CSRF, session rotation, logout and login backoff");

  const commentPath = `/api/comments/${listSlug}/1`;
  const commentIp = nextIp();
  const posted = await request(commentPath, { method: "POST", address: commentIp, body: { name: "Guest", content: "<b>marker</b>" } });
  assert.equal(posted.status, 201);
  const { comment, deleteToken } = await posted.json();
  assert.equal(comment.content, "&lt;b&gt;marker&lt;/b&gt;");
  assert.equal((await request(commentPath, { method: "POST", address: commentIp, body: { name: "Guest", content: "Burst" } })).status, 429);
  const listed = (await (await request(commentPath)).json()).comments.find(c => c.id === comment.id);
  assert.equal(listed.content, comment.content);
  assert.ok(!Object.hasOwn(listed, "deleteToken"));
  assert.equal((await request(`/api/comments/${comment.id}`, { method: "DELETE", body: { deleteToken: "wrong" } })).status, 404);
  assert.equal((await request(`/api/comment-reports/${comment.id}`, { method: "POST" })).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) FROM comment_reports WHERE comment_id = ?").pluck().get(comment.id), 1);
  assert.equal((await request(`/api/comments/${comment.id}`, { method: "DELETE", body: { deleteToken } })).status, 200);
  assert.equal((await request(commentPath, { method: "POST", body: { name: "Guest", content: "https://a.test https://b.test https://c.test" } })).status, 400);
  console.log("PASS 6: throttled/encoded guest comments, signed deletion, reports and spam filtering");

  assert.equal((await request("/api/auth/register", { method: "POST", body: { email: "short@example.test", name: "Short", password: "short" } })).status, 400);
  const compromised = "test compromised phrase";
  const digest = createHash("sha1").update(compromised).digest("hex").toUpperCase();
  setPasswordRangeFetchForTests(async (url, init) => {
    assert.ok(url.endsWith("/range/" + digest.slice(0, 5)));
    assert.equal(init.headers["Add-Padding"], "true");
    return new Response(digest.slice(5) + ":42");
  });
  assert.equal((await request("/api/auth/register", { method: "POST", body: { email: "breached@example.test", name: "Breach", password: compromised } })).status, 400);
  setPasswordRangeFetchForTests(async () => new Response("", { status: 503 }));
  assert.equal((await request("/api/auth/register", { method: "POST", body: { email: "offline@example.test", name: "Offline", password } })).status, 503);
  setPasswordRangeFetchForTests(async () => new Response("00000000000000000000000000000000000:0"));
  const weak = "weak-old";
  db.prepare("INSERT INTO users (email, password_hash, name, created_at, updated_at) VALUES (?, ?, 'Legacy', datetime('now'), datetime('now'))").run("legacy@example.test", await hashPassword(weak));
  const legacy = await request("/api/auth/login", { method: "POST", body: { email: "legacy@example.test", password: weak } });
  assert.equal(legacy.status, 200);
  const legacyCookie = cookieFrom(legacy, "av_session");
  assert.equal((await legacy.json()).passwordUpgradeRequired, true);
  assert.equal((await request("/api/auth/change-password", { method: "POST", cookie: legacyCookie, body: { currentPassword: weak, newPassword: password } })).status, 200);
  assert.equal((await (await request("/api/auth/me", { cookie: legacyCookie })).json()).passwordUpgradeRequired, false);
  assert.equal((await (await request("/api/auth/password-policy")).json()).minLength, 12);
  console.log("PASS 8: minimum length, breached password rejection, fail-closed creation and legacy upgrade");
} finally {
  await new Promise(resolve => server.close(resolve));
}
