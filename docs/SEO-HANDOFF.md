# AniFlick search handoff

## Catalogue and URL scope

The local catalogue has 18 canonical title pages. Home links to six, Browse links to all 18, and the sitemap contains 15 public navigation and information pages plus those title records. The landing page at `/` introduces the site and submits searches to Browse. Home provides the spotlight, personal library and discovery rails. Each has its own canonical.

The live AniList discovery index covers a different population. Its search, sort and account URLs do not belong in the sitemap. The Hindi collection includes 13 local records in the checked database. Eligibility requires title-level Hindi availability and a first-season mapping with zero episode offset. The provider map cannot establish availability for every episode or every later season.

Legacy detail URLs retain their live-ID playback, resume and reminder paths. Verified matches advertise their curated canonical in the initial HTML. The identity check used the catalogue MAL ID and the [Fribb AniList/MAL crosswalk](https://github.com/Fribb/anime-lists/blob/master/anime-list-full.json).

| Legacy live ID | Canonical title | Canonical path |
| --- | --- | --- |
| 20 | Naruto | /anime/sea-of-stars |
| 21 | One Piece | /anime/ronin-of-the-neon-ward |
| 113415 | Jujutsu Kaisen | /anime/kagerou-protocol |
| 124194 | Fruits Basket The Final Season | /anime/zero-gravity-club |
| 131681 | Attack on Titan Final Season Part 2 | /anime/salt-and-cinder |

Older seeds associated 10087 and 114446 with the last two titles. Those live URLs continue to resolve through the live detail screen. Other live IDs without a verified curated match follow the same path.

## Local mobile lab

Run `node test/home-lcp.mjs` from `server` with Playwright and Chromium installed. The harness accepts `ANIFLICK_PLAYWRIGHT_MODULE` and `CHROME_PATH` for an existing installation. To reproduce the baseline, use the same harness and dependencies with the page and server sources from commit `64ede52`.

Each run used a fresh headless Chrome context, a 390 × 844 viewport, 2× device scale, 4× CPU slowdown and reduced motion. API fixtures supplied the same local artwork over loopback. External requests were blocked. LCP was observed through three seconds after load.

| Local LCP (ms) | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: |
| Before | 1764 | 1900 | 1148 | 1764 |
| After | 1276 | 848 | 1012 | 1012 |

The spotlight backdrop using `/img/banners/iron-bloom.jpg` was the LCP element in all six runs. The homepage starts its existing spotlight request in the head and gives the first displayed image high fetch priority. Other slide artwork loads on activation. These measurements cover the local rendering path. Production API latency and real-user Core Web Vitals require separate field data.

## Owner checks

1. After the owner releases the changes, open the verified Search Console property for `https://aniflick.duckdns.org/`. Inspect the full URLs for Home, Browse, the Hindi collection, the five title paths above, and a corresponding legacy URL. Record index status, last crawl, declared canonical and Google-selected canonical. Use **Test live URL** and inspect the returned HTML for the heading, synopsis and links. The Google-selected canonical comes from the indexed report. [Google URL Inspection help](https://support.google.com/webmasters/answer/9012289)
2. In **Sitemaps**, submit or recheck `sitemap.xml` after release. If a corrected canonical page needs another crawl, use **Request indexing** in URL Inspection. Record the inspection date and revisit the indexed result after Google recrawls.
3. In **Links → External links**, export top linking sites, top linked pages and top linking text. Save the raw exports with the property and date. Record the reported totals and the number of distinct domains in the export. Repeat for the same property and reports when comparing changes. Google reports a sample, so missing domains do not establish zero backlinks. [Google Links report help](https://support.google.com/webmasters/answer/9049606)
4. Confirm which names represent the brand, including “Aniverse”, “Ani Flick” and “ani!flick”, and who controls the linked Instagram and Discord profiles before asserting identity in structured data. The public Discord invite description advertises **vyapora.me** while the site declares **aniflick.duckdns.org**. Confirm the intended domain and update the community description or site references accordingly. [Public Discord invite](https://discord.com/invite/48yKxyar5g)
