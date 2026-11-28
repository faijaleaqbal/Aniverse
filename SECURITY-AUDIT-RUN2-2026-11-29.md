# AniFlick Security Audit — Run 2 (player scope) — 2026-11-29

**Scope:** custom-player changes only — commits `29b0124` + `4d5c8f8` on top of `eeb73a8`
(`server/src/player.js`, `GET /api/player/streams` + CSP deltas in `server/src/index.js`,
`server/src/config.js` rate-limit constants, `resolveProbeUrl` export in `server/src/dub-check.js`,
`ani-verse/js/aniflick-player.js`, `ani-verse/css/aniflick-player.css`,
`ani-verse/js/zoro-aizen.js` adapter, `ani-verse/watch.html`).
**Method:** Cloudflare `security-audit-skill`, 6-phase workflow, `quick` profile (scoped re-run).
Run files: `~/security-audit-skill/aniflick/run-2/` (coverage ledger: 11 units).
**Result:** 1 confirmed finding (LOW), fixed and deployed. 10 candidates rejected with evidence.
Test suite: 32/32 smoke + 153/153 E2E = 185 green (1 new audit regression test).

## LOW

### P1 — resolveProbeUrl allows IPv6 literals: SSRF guard bypass (FIXED)
- **Where:** `server/src/dub-check.js` — `isPublicHost()` only matched dotted IPv4.
- **Proof (local node probe, before fix):** `resolveProbeUrl("https://[::1]:4000/x")` → ALLOW;
  `https://[fe80::1]/x` → ALLOW; `https://[::ffff:127.0.0.1]/x` → ALLOW (normalised to
  `[::ffff:7f00:1]`). A provider-steered URL (Zoko payload `src`, playlist line, Nitro
  source, subtitle URI) could reach the loopback / link-local / ULA stack.
  Precondition is provider-trust only — same class as run-1 C5-SSRF (rated LOW).
- **Fix:** reject any hostname containing `:` (no legitimate stream host is an IPv6
  literal); additionally reject CGNAT `100.64.0.0/10`, IANA `192.0.0.0/24`, benchmarking
  `198.18.0.0/15`.
- **Regression test:** `AUDIT run-2 P1` in `server/test/smoke.js` — 14 bad URLs
  (IPv6 loopback/link-local/ULA/mapped, CGNAT, benchmark, 127.0.0.1, 169.254.169.254,
  hex/octal IPv4 forms, plain http) all rejected; legit HLS/Nitro hosts still pass.

## REJECTED (with evidence)

- **R1 — hex/octal/decimal IPv4 forms bypass the guard:** WHATWG URL parsing normalises
  `0x7f000001`, `0177.0.0.1`, `2130706433`, `127.1`, `127.0.0.1.` to `127.0.0.1` before the
  check; all verified BLOCK.
- **R2 — cache poisoning (90s, max 200):** keys are validated-int ids/episode/track only;
  values are re-validated through `resolveProbeUrl` before caching. No attacker-controlled
  key or value reaches the cache.
- **R3 — XSS via labels / subtitle URLs / skip data:** server labels hardcoded; client
  builds all menus with `textContent`; skip data normalised to numbers; `innerHTML` in
  the player is only empty-string clears; adapter toasts are `escapeHtml`d.
- **R4 — rate-limit bypass on `/api/player/streams`:** 30/min/IP checked first, keyed on
  `clientIp(req)` under trust-proxy:1 (run-1 C1 fix); 404s count too.
- **R5 — embed fallback URLs attacker-controllable:** `nxshaEmbedUrl` / TVplus fallback
  built only from validated ints (`Math.trunc` + positive checks; TMDB id digit-validated
  via `resolveTmdbInfo`); iframes sandboxed without `allow-same-origin`, sandbox set
  before `src`.
- **R6 — CSP gaps:** new hosts are exactly the observed HLS hosts + `dl.opensubtitles.org`
  (SRT fetch) + `nxsha.space` (sandboxed frame); no wildcards, `script-src` unchanged.
- **R7 — auth/session impact:** diff touches no auth/session/cookie code; endpoint is
  public, sets no cookies; all run-1 AUDIT tests still green.
- **R8 — stream-URL leakage in logs/errors:** no logging of stream URLs; resolvers swallow
  errors; 500s generic; `/api/*` responses are `no-store`. URLs in the JSON body are by
  design (browser needs them, same as `/api/stream`).
- **R9 — HLS.js 1.5.13 CVE:** no CVE against the library itself found (CVE-2026-136992 is
  a WordPress plugin issue mentioning hls.js incidentally).
- **R10 — `watch-boot.js` cover-art `style.backgroundImage`:** pre-existing file, out of
  scope; single-property CSSOM assignment, server-sourced art, not exploitable as written.

## NEEDS LIVE BROWSER CHECK (not security findings)

- **NV1:** SRT→VTT `blob:` track loads and the HLS.js `blob:` worker run under a CSP with
  no `blob:` in `media-src`/`script-src`. hls.js falls back to main-thread and subtitle
  failures are caught, so worst case is Hindi subtitles not rendering — confirm in a real
  browser after deploy.
- **NV2:** DNS-rebinding residual from run-1 C5-SSRF is unchanged (accepted, carried forward).

## ZAP aws5 ALERTS (all noise, no fix — false positives with evidence)

- **Low — Timestamp Disclosure - Unix, `js/vendor/hls.min.js?v=1`:** evidence `1886614376`
  is the MP4 box-type magic `0x70747466` (`getUint32(4)` comparison in hls.js MP4 parsing),
  not a Unix timestamp. Editing the vendored library to silence it would be wrong.
- **Informational — Suspicious Comments, `js/aniflick-player.js?v=2` / `js/login.js?v=6` /
  `js/zoro-aizen.js?v=44`:** ordinary dev comments (`loadToken` is an internal
  load-generation counter, not a secret; the login.js comment names audit C4). No
  credentials, paths or secrets disclosed. Same alert class was accepted as noise in
  aws3 (31 informational). Note aws4's "0 alerts" was a coverage artifact: its spider
  never fetched the player JS files at all (42 URLs, no `aniflick-player.js`/`hls.min.js`
  in the URL list); aws5 found 47 URLs.

## DEPLOY + LIVE VERIFICATION

- **Commit:** `e1bc0a3` (audit fix) on top of `4d5c8f8`, pushed to `faijaleaqbal/Aniverse` master.
- **EC2:** `git pull` → `sudo systemctl restart aniverse` → service **active**.
- **ZAP:** baseline re-scan from EC2 (`run_baseline5.py`, same method as aws4) — **47 URLs, 4 total alerts: 0 High, 0 Medium, 1 Low, 3 Informational.** The 4 are scanner noise, not findings (see below). Reports: `~/workspace/tools/zap/zap-baseline-report-aws5.{json,html,log}` (also on EC2 at `~/zap/`).
