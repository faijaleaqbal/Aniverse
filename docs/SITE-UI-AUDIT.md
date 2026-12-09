# AniFlick site-wide UI audit

This pass builds on the responsive header and EN/JP title fixes instead of replacing the site design.

| Finding | Fix |
| --- | --- |
| Long episode names expanded Details to an 829px content width on a 320px screen and cut off the play affordance. | Use zero-minimum grid tracks and let only the title text shrink; keep duration and play controls visible. |
| The Local/Tokyo clock overflowed at 320px, and the day selector hid some days off screen. | Wrap clock labels and values together; show all seven day buttons in a mobile grid. |
| Small metadata, filters, settings labels, and footer text were too faint. Some lime links were hard to read in light mode. | Improve secondary text contrast in both themes and use darker accents on light surfaces. |
| Account modes relied on visual hiding, and changing mode or opening password recovery could leave keyboard focus behind. | Make inactive forms inert, support arrow keys in the mobile mode tabs, and move focus to the active form or back to its trigger. |
| The 404 title was not a heading, and the password-reset card had no main landmark. | Give both screens the proper page structure. |

## Verification

Run `npm test` from `server/`. For the optional Chromium checks, install the test tools without modifying the repository lockfile:

```sh
npm install --no-save --package-lock=false playwright axe-core
npx playwright install chromium
node test/ui-browser.mjs
node test/ui-matrix.mjs
```

The matrix visits 25 routes/states at 320, 390, 768, 1280 and 1873 pixels under both palette settings, then checks selected axe rules at 390px. Login, Reset Password and 404 retain their standalone theme. Account pages use a temporary signed-in fixture; external video, OAuth, CAPTCHA and live catalog services are not required. This checks representative UI states, not every possible title or browser.
