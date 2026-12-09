# EN/JP live UI check

The screenshot title on production was 233 characters. On Home, switching to JP expanded Spotlight from three title lines to nine at 1873px and to twelve at 320px. At 1873px, its height grew from about 539px to 871px, putting the slide controls below a 1009px viewport. The header itself no longer overlapped on the deployed responsive build.

The patch keeps both languages to three visible lines on Home while preserving the full text and title link. Details and Watch show an expandable heading only when needed. The repeated Watch breadcrumb is one line. The Schedule headline now scales with viewport width.

Public pages checked in desktop and mobile Chromium: Home, Browse, A–Z, Genres, Schedule, Detail, Watch and Sign In. The same live catalog data was retested against a browser-only copy of the patched Spotlight stylesheet; this was not a deployment. Signed-in Watch List and mock embed paths were tested locally against temporary data. No video startup or account changes were performed on production.

Run `npm test` from `server`. The optional Chromium script in `server/test/ui-browser.mjs` adds the long Romaji regression at 320, 390, 1280 and 1873px, and checks that the detail heading expands and collapses without discarding the name.
