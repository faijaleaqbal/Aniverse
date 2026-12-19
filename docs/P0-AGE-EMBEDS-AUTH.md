# AniFlick security and product fixes

Branch `fix/p0-age-embeds-auth`. The changes target the Express 5 application, SQLite database and static web client. The repository documents a Caddy reverse proxy terminating HTTPS. Production has not been redeployed as part of this PR.

## 1. Age confirmation

- Root cause — AniList's existing `is18plus` classification (Ecchi) was displayed as a badge without enforcement on `/watch` or player APIs. Catalog rows did not consistently propagate the flag. Titles marked adult by AniList are already excluded from the catalogue.
- Changes — Derive the same classification for catalog rows using the persisted genre metadata. Resolve titles server-side before serving a watch page, issuing a stream, probing providers or authorizing a playback request. A visitor receives a 403 confirmation page containing no player resources. A successful explicit confirmation creates an expiring SQLite record and a random, host-only, HttpOnly, SameSite=Lax cookie with Secure in production. Only its hash is stored; forged client values are rejected. Confirmation expires after 30 days and is revoked on logout. Encoded static watch paths and arbitrary player-ID overrides are rejected or routed back through the gate. Hindi IDs, episodes and seasons must match the selected title's mapping.
- Homepage decision — Hide 18+ titles from the server-rendered homepage, its catalog/browse/airing feeds, search suggestions and Continue Watching before confirmation. Home responses that depend on confirmation cannot be shared from cache. Other catalogue discovery continues to follow the existing AniList filtering rules.
- Tests — `test/p0-security.js` covers fresh, forged and confirmed cookies, slug/live/static routes, provider API rejection, ID override rejection and home hiding. `test/p0-browser.mjs` verifies a fresh Chromium session has zero browser/provider probe requests at the age gate and on the confirmed facade.
- Manual — Identify a title with the site's 18+ badge. Open its `/watch?live=ID&ep=1` URL in a new browser context and confirm a 403 age prompt with no player-domain traffic in DevTools. Try a catalogue slug if applicable. Confirm age, verify the facade appears, then press Play. Open `/home` before and after confirmation. Check the cookie attributes without copying its value.

## 2. Click-to-load players

- Root cause — Static watch HTML contained an iframe and player-domain DNS/preconnect hints. JavaScript called the stream loader and optional provider resolution on initial page load.
- Changes — Remove the connection hints and initial iframe. Show the poster, Play button, provider label, cookie/ad and fallback disclosure, and Privacy link. Episode metadata and selection remain available. Provider checks and player creation wait for Play and successful server authorization. Each iframe is constructed with sandbox, `referrerpolicy=no-referrer` and `allow=fullscreen; autoplay`. Zoko, TVplus and the retained legacy Nxsha option use same-origin sandbox access for provider storage/API/CORS compatibility. The parent CSP excludes AniFlick itself as a frame source. No sandbox permits popups, top navigation, downloads or modals. Frame messages must originate from the active iframe. Hindi currently uses a native video element fed by the title-bound Vidstream-3 endpoint after Play.
- Tests — The existing live-title, fallback, episode and sandbox tests now exercise explicit Play. The Chromium test intercepts provider traffic, checks zero requests before Play, verifies Zoko and TVplus iframe attributes and requests, and loads a generated test MP4 through Hindi's native video path.
- Manual — Use a fresh normal watch URL and the DevTools Network panel. Before Play, assert no requests to ZokoAnime, TVplus, FlixCloud, Blakite, Nxsha or Rumble media. Press Play and verify actual picture/audio, fullscreen, pause/resume, Sub/Dub/Hard-sub as available, switching to TVplus, and a Hindi-mapped title. Check a fresh page per provider and test automatic fallback. Real third-party video playback, their current sandbox compatibility and their internal ads/cookies require production verification. The automated provider tests use fixtures.

## 3. Turnstile reliability

- Root cause — The reported `600010` belongs to Cloudflare's `600*` generic client challenge failure family, which can be triggered by bot-detection signals. It differs from the documented hostname authorization error (`110200`). Repository code previously skipped verification when the secret was absent. It validated `success` but did not enforce the returned hostname, report structured failure codes or alert on elevated failure rate. The UI displayed a raw transient error and could leave that error visible after a successful retry. The precise reason for the individual cloud-browser challenge remains unverified.
- Changes — Fail closed on missing production configuration, invalid tokens, malformed responses, timeouts, upstream failures and hostname mismatch. Require the exact production hostname `aniflick.duckdns.org` in successful Siteverify results. Log only fixed error labels, counts and a structured `turnstile_siteverify_alert` when at least ten verification attempts occur in a five-minute window and at least half fail. The widget explicitly retries and clears the transient message on success. Authentication and comment throttles cap verification attempts. Test-only overrides are explicitly initialized by the fixture runner. Raw tokens, passwords, secrets and response bodies are excluded from verification logging.
- Tests — `test/p0-security.js` covers missing configuration, wrong hostname, timeout, rejected tokens, valid results and the alert threshold. Existing integration tests exercise sign-in, registration, recovery and guest comment Siteverify handling using mocks.
- Manual — In the Cloudflare dashboard, identify the production widget, check its hostname allowlist includes exactly the intended `aniflick.duckdns.org` host, verify the live sitekey/secret belong to the same widget, and confirm the intended widget mode (Managed/Non-interactive/Invisible). The client uses explicit rendering; the dashboard mode and allowlist are inaccessible from the repository. Test sign-in with a fresh browser/profile on a normal IP, repeat from a fresh cloud browser/IP, then test expired, reused and missing tokens in staging. Check the structured failure event and verify the existing monitoring collector routes `turnstile_siteverify_alert` to the operator. Alert generation is implemented and tested; production delivery and dashboard settings are unverified.

References: [Cloudflare client error codes](https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/) and [Siteverify validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).

## 4. Privacy defaults and reads

- Root cause — User settings and watchlist entry defaults were public. Add-to-List treated missing visibility as public. The existing read APIs were account-scoped, and there are no implemented public profile or friends-read endpoints.
- Changes — New local and OAuth accounts receive private profile, list, activity and friends settings in the database. Existing stored settings and entries retain their values. Omitted entry visibility inherits the account's watchlist setting; explicit entry settings are preserved. Signed-in live-only local lists inherit the account setting and use account-specific storage. Profile, history, settings, list and continue reads derive the owner from the authenticated session. User-supplied owner parameters cannot select a different account.
- Tests — Two accounts and a guest exercise the new defaults, visibility inheritance and isolation of profile, list, history and Continue Watching. Tests also prove that attempted public/friends reads have no implemented route.
- Existing-user proposal for approval — Show a one-time privacy review on the next sign-in or settings visit with the user's current choices prefilled. Offer a “Make all private” action and granular choices, applying changes only on explicit save. Store a review timestamp after that save. This migration/prompt is proposed only; the PR does not silently modify existing privacy values. The added profile setting defaults to public for pre-existing settings rows to retain their prior implied choice.
- Manual — Register two new test accounts, check all four privacy switches are off, and add a title. Sign in as the second account and verify the first account's list/history/settings cannot be retrieved by supplying IDs; repeat signed out. Check an older account's choices remain intact.

## 5. Headers, cookies, CSRF and sessions

### Observed production headers before this PR

Read-only `curl -sI` against both `https://aniflick.duckdns.org/home` and `/watch?slug=attack-on-titan&ep=1` on 19 Dec 2026. Relevant common headers were:

```http
HTTP/1.1 200 OK
Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self'; font-src 'self'; img-src 'self' data: https://s4.anilist.co; frame-src 'self' https://zokoanime.video https://embed.animetvplus.site https://challenges.cloudflare.com https://blakiteapi.xyz https://nxsha.space; frame-ancestors 'self'; connect-src 'self' https://zokoanime.video https://hugh.cdn.rumble.cloud; media-src 'self' blob: https://hugh.cdn.rumble.cloud; object-src 'none'; base-uri 'self'; form-action 'self'
Permissions-Policy: camera=(), microphone=(), geolocation=()
Referrer-Policy: no-referrer
Strict-Transport-Security: max-age=31536000
X-Content-Type-Options: nosniff
X-Frame-Options: SAMEORIGIN
```

Home returned `Cache-Control: no-cache`; watch returned `Cache-Control: no-cache, no-store, must-revalidate`. The same global CSP allowed player origins on both routes. Prior application configuration issued `av_session` with `Path=/`, `HttpOnly`, `SameSite=Lax`, host-only scope and a 30-day absolute lifetime. Secure defaulted on in production but could be explicitly disabled through configuration. The live authenticated cookie was not collected or printed.

### Local branch verification

The isolated fixture server used trusted-proxy and secure-cookie configuration. The `curl -sI` requests supplied the proxy's HTTPS protocol header. Relevant output from `/home`:

```http
HTTP/1.1 200 OK
Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self'; font-src 'self'; img-src 'self' data: https://s4.anilist.co; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
Strict-Transport-Security: max-age=31536000
Cache-Control: private, no-store
```

The isolated `/watch?slug=attack-on-titan&ep=1` response returned the same security headers except for its scoped CSP and no-store watch cache policy:

```http
HTTP/1.1 200 OK
Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self'; font-src 'self'; img-src 'self' data: https://s4.anilist.co; frame-src https://challenges.cloudflare.com https://zokoanime.video https://embed.animetvplus.site https://blakiteapi.xyz https://nxsha.space; frame-ancestors 'none'; connect-src 'self' https://zokoanime.video https://hugh.cdn.rumble.cloud; media-src 'self' blob: https://hugh.cdn.rumble.cloud; object-src 'none'; base-uri 'self'; form-action 'self'
Cache-Control: no-cache, no-store, must-revalidate
```

- Root cause — The app used one player-enabled policy everywhere and delegated several headers to the proxy. It lacked a uniform explicit CSRF defense on API mutations; OAuth state was single-use but did not bind to the originating browser. Login issued a random new session ID while leaving an incoming valid session active. Logout already deleted the current server session. Sign-in rate limiting already used IP/account buckets and `Retry-After`.
- Changes — Set the security headers at the application layer and scope player origins to the authorized watch document. Force Secure session cookies in production. Require the `X-AniFlick-Request` header for every API mutation and reject cross-site fetch metadata. Cross-origin browser scripts cannot send this header without a CORS preflight and the API has no CORS allowlist. Bind OAuth callback state to an independent short-lived, host-only HttpOnly browser cookie. Rotate sessions atomically on login and invalidate server sessions on logout. Auth and comment throttles run before expensive verification. Malformed request bodies never appear in error logs. Default production OAuth/recovery URLs target `aniflick.duckdns.org`. Updated Android source supplies the explicit API mutation header; previously installed Android builds need the updated client for mutations.
- Tests — The focused security suite asserts the cookie attributes in memory, CSRF denial for missing headers including uppercase API paths, cross-site logout denial, old-session replay failure after login rotation and logout, and IP throttling with Retry-After. The OAuth integration test rejects a valid state from the wrong browser and accepts it once from the initiating browser. Existing account-failure throttling remains in place to avoid an attacker locking a known account out of a correct-password login.
- Manual — After deploying the branch, repeat `curl -sI` on home, a normal watch page and a restricted watch URL. Inspect the listed headers without printing `Set-Cookie` values. Ensure Caddy's configuration does not append conflicting frame/CSP/permissions headers. Verify `NODE_ENV=production`, the exact `BASE_URL`, and trusted-proxy configuration consistent with the actual single-hop topology and loopback-bound application. In DevTools check HttpOnly/Secure/SameSite=Lax/Path=/ and absence of Domain on the session cookie, test ordinary local and OAuth login, CSRF rejection, logout replay and throttling. The final production proxy configuration, external OAuth flows and deployed headers require verification. Confirm proxy/access logging redacts credential-bearing query parameters and sensitive headers.

Reference: [OWASP CSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).

## 6. Guest comment backend

- Root cause — Guest posting had a per-IP rate limit and optional verification, but verification could fail open when unconfigured. There was no author deletion capability, report queue or content-based spam filter.
- Changes — Enforce the posting throttle before verification and require a valid guest Turnstile result. Reject multi-link and repeated-character spam. Issue an HMAC-signed guest deletion capability tied to the inserted comment ID; only the creating response contains the capability and the browser retains it for the guest author. Add an IP-limited report endpoint with a deduplicated SQLite queue and an operator moderation CLI. Keep server escaping and client `textContent` comment rendering.
- Tests — Burst posts receive 429, markup is encoded, incorrect deletion capabilities fail, valid author deletion succeeds, reporting queues the comment, and spam content is rejected. Existing integration tests cover guest Turnstile and signed-in posting.
- Manual — From a fresh guest session, post a test comment and immediately post a second. Confirm rate limiting and the encoded marker. Report a test comment from another context and review it from the application host using `node scripts/moderate-comments.mjs list` with the same application database configuration. Use `dismiss ID` or `delete ID` as appropriate. Delete only the test comment using the author button. Actual operator queue processing and real Turnstile solving require staging verification.

## 7. Local data after logout

- Root cause — Signed-in tracking and guest local progress used a shared storage key. The logout paths cleared the server session but left device-local progress. The guest Clear action required an extra confirmation click.
- Changes — Scope progress, live-only list/favorites and reminders to the current account when signed in. A successful logout clears current account and legacy guest progress/list/reminder keys, suppresses final player progress writes, broadcasts an auth-change event to other tabs, and navigates home. A restored back/forward-cache page reloads. The guest Continue Watching Clear action removes progress and updates the rail with one click. Existing unscoped guest data is retained until Clear or logout; its historical provenance cannot be reconstructed.
- Tests — Chromium creates an account, logs in, receives a simulated player progress event, logs out through the menu and confirms home has no prior Continue Watching. A guest then plays through a fixture and clears local Continue Watching in one click.
- Manual — On a shared browser, log in to account A, watch several seconds and verify Continue Watching. Log out, open home and a second browser tab, and verify no account A progress remains visible. Log in to account B. With guest playback, click Clear once and reload home. Confirm the local list stays empty.

## 8. Password policy

- Root cause — Registration, password change and recovery accepted eight characters with no breach screening.
- Changes — Require at least 12 characters for new passwords, with a maximum of 200 and passphrase guidance. Screen new passwords using the Have I Been Pwned Pwned Passwords range API: only the first five SHA-1 hex characters are sent over HTTPS, padded response suffixes are matched locally, and service failure returns a retryable error rather than accepting an unchecked new password. Existing users can sign in as before. A successful password login identifies a below-minimum or breached legacy credential, records an upgrade flag, and prompts the user; reset/change clears the flag. Existing sign-in remains available during a breach-service outage.
- Tests — The focused suite verifies minimum length, hashed-prefix lookup, breach rejection, service outage behavior, legacy login and successful upgrade. Integration tests cover registration, reset, change password and invalidated sessions.
- Manual — Register with a short password, a known compromised test password and an unrelated unique test passphrase. Repeat in password change/recovery. Sign in to a staging-only legacy weak account and verify the upgrade prompt. Simulate breach-service failure and verify existing login works while creating/changing a password retries. Production egress to the range API remains unverified.

Reference: [Have I Been Pwned Pwned Passwords API](https://haveibeenpwned.com/API/v3).

## Running the checks

```powershell
cd server
npm ci
npm test
npx playwright install chromium
npm run test:p0-browser
```

The web CI workflow runs the API/smoke suite and Chromium regression test. Tests use temporary SQLite databases and stub sensitive external services. Local browser tests verify actual browser traffic and fixture playback behavior; the third-party provider and production dashboard checks remain manual.
