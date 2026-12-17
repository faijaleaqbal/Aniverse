import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = await import(process.env.ANIFLICK_PLAYWRIGHT_MODULE || 'playwright');
const { app } = await import('./setup-db.js');
const server=app.listen(0,'127.0.0.1'); await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const binaryModule = process.env.ANIFLICK_CHROMIUM_MODULE;
const bundledChromium = binaryModule ? (await import(binaryModule)).default : null;
const browser = await chromium.launch(bundledChromium ? {
  executablePath: await bundledChromium.executablePath(), args: bundledChromium.args,
} : {});
try {
 const crawler = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
 const reader = await crawler.newPage();
 const catalogue = (await (await crawler.request.get(base + '/api/titles?limit=100')).json()).titles;
 for (const entry of ['/home', '/browse']) {
   await reader.goto(base + entry);
   const cards = reader.locator('#zoro-main-grid article a');
   assert.equal(await cards.count(), entry === '/browse' ? catalogue.length : 6);
   for (const href of (await cards.evaluateAll(nodes => nodes.map(n => n.getAttribute('href')))).slice(0, 5)) {
     const title = catalogue.find(t => href === '/anime/' + t.slug);
     const link = reader.getByRole('link', { name: title.name, exact: true }).first();
     const [response] = await Promise.all([reader.waitForNavigation(), link.click()]);
     assert.equal(response.status(), 200);
     assert.equal(await reader.getByRole('heading', {level: 1}).innerText(), title.name);
     assert.equal(await reader.locator('#detail-synopsis').innerText(), title.synopsis);
     assert.equal(await reader.locator('link[rel=canonical]').getAttribute('href'), 'https://aniflick.duckdns.org' + href);
     await reader.goBack();
   }
 }
 for (const [live, slug] of [[20, 'sea-of-stars'], [21, 'ronin-of-the-neon-ward'], [113415, 'kagerou-protocol'],
   [124194, 'zero-gravity-club'], [131681, 'salt-and-cinder']]) {
   assert.equal((await reader.goto(base + '/detail?live=' + live)).status(), 200);
   assert.equal(await reader.locator('h1').innerText(), catalogue.find(t => t.slug === slug).name);
   assert.ok((await reader.locator('link[rel=canonical]').getAttribute('href')).endsWith('/anime/' + slug));
   assert.ok((await reader.locator('#detail-watch-now').getAttribute('href')).includes('live=' + live));
 }
 for (const id of [10087, 114446]) {
   await reader.goto(base + '/detail?live=' + id);
   assert.equal(await reader.locator('link[rel=canonical]').count(), 0);
 }
 const sitemap = await (await crawler.request.get(base + '/sitemap.xml')).text();
 for (const [,url] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
   assert.equal((await crawler.request.get(base + new URL(url).pathname, {maxRedirects:0})).status(), 200, url);
 }
 await reader.goto(base + '/hindi-dubbed-anime');
 assert.equal(await reader.locator('h1').innerText(), 'Hindi Dubbed Anime');
 const hindi = catalogue.filter(t => t.hindiAvailable && t.tmdbSeason === 1 && t.tmdbEpisodeOffset === 0);
 assert.ok(hindi.length);
 assert.deepEqual((await reader.locator('article a').allTextContents()).map(s => s.trim()).sort(), hindi.map(t => t.name).sort());
 await crawler.close();
 console.log('PASS JavaScript-disabled catalogue navigation, five legacy identities, sitemap HTTP status and Hindi collection');
 const mobile = await browser.newContext({viewport:{width:390,height:844}});
 const bannerPage = await mobile.newPage();
 await bannerPage.goto(base + '/about');
 const privacy = bannerPage.locator('.aniflick-cc-link');
 await privacy.focus();
 await bannerPage.keyboard.press('Tab');
 await bannerPage.keyboard.press('Shift+Tab');
 const box = await privacy.boundingBox();
 assert.ok(box.height >= 44 && box.width >= 44);
 assert.ok(await privacy.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'));
 assert.ok((await bannerPage.locator('.aniflick-cc-actions').boundingBox()).y >= box.y + box.height + 8);
 await mobile.close();
 const ctx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
 await ctx.route(/^(?!http:\/\/127\.0\.0\.1:)/,async r=>{
   if (r.request().resourceType()==='document') await r.fulfill({body:'Mock external embed'});
   else await r.fulfill({status:204,body:''});
 });
 await ctx.addInitScript(()=>localStorage.setItem('aniflick-cookie-consent','rejected'));
 await ctx.addInitScript({path:process.env.ANIFLICK_AXE_PATH || require.resolve('axe-core/axe.min.js')});
 const page=await ctx.newPage(), errors=[], counts={}; page.on('pageerror',e=>errors.push(e.message));
 page.on('request',r=>{const path=new URL(r.url()).pathname;counts[path]=(counts[path]??0)+1});
 const req=ctx.request;
 const post=async(path,data)=>{
   const r=await req.post(base+path,{data});assert.ok(r.ok(),path+' '+r.status()+' '+await r.text());return r.json();
 };
 const visible=(sel)=>page.locator(sel).first().waitFor({state:'visible',timeout:9000});
 const noOverflow=async(label)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),label+' overflow');
 await post('/api/auth/register',{name:'Audit Reader',email:'qa@example.com',password:'test-password'});
 const first='ronin-of-the-neon-ward',second='kagerou-protocol';
 await post('/api/watchlist/'+first,{status:'watching',isPublic:false});
 await post('/api/watchlist/'+second,{status:'plan_to_watch'});
 await post('/api/progress',{slug:first,episode:2,positionSec:87,durationSec:1440});
 let blockHistory=true;
 await page.route('**/api/history',r=>blockHistory?r.fulfill({status:503,json:{}}):r.continue());
 await page.goto(base+'/profile#watchlist');
 await visible('#profile-watchlist-grid .zoro-card');
 assert.equal(counts['/api/watchlist'],1); assert.equal(counts['/api/history'],undefined); assert.equal(counts['/api/progress/continue'],undefined);
 await noOverflow('mobile library');
 const search=page.getByRole('searchbox',{name:'Find a saved title'});
 const firstName=await page.locator(`[data-slug="${first}"] .zoro-card-title`).innerText();
 await search.fill(firstName);
 assert.equal(await page.locator('#profile-watchlist-grid .zoro-card').count(),1);
 await search.fill('nothing-should-match-123');
 await visible('#profile-watchlist-empty'); assert.match(await page.locator('#profile-watchlist-empty').innerText(),/No titles match/);
 await search.fill('');
 await page.getByLabel('Sort by').selectOption('title');
 const names=await page.locator('#profile-watchlist-grid .zoro-card-title').allTextContents();
 assert.deepEqual(names,[...names].sort(new Intl.Collator(undefined,{numeric:true,sensitivity:'base'}).compare));
 await page.getByRole('button',{name:'Watching',exact:true}).click();
 assert.equal(await page.locator('#profile-watchlist-grid .zoro-card').count(),1);
 assert.equal(counts['/api/watchlist'],1);
 const firstSelect=page.locator(`select[data-library-slug="${first}"]`);
 await page.route('**/api/watchlist/'+first,r=>r.fulfill({status:503,json:{}}),{times:1});
 await firstSelect.selectOption('completed');
 await page.getByRole('status').filter({hasText:'Could not save the status'}).waitFor();
 assert.equal(await firstSelect.inputValue(),'watching');
 await firstSelect.selectOption('completed');
 await page.getByRole('status').filter({hasText:'Status saved as Completed'}).waitFor();
 assert.equal(await page.locator('#profile-watchlist-grid .zoro-card').count(),0);
 await page.getByRole('button',{name:'Completed',exact:true}).click();
 await visible(`[data-slug="${first}"] .wl-card-privacy`);
 const saved=await (await req.get(base+'/api/watchlist?status=completed')).json();
 assert.equal(saved.items[0].isPublic,false);
 assert.equal(counts['/api/watchlist'],1);
 const tab=page.getByRole('tab',{name:/Watch List/});
 await tab.focus(); await tab.press('ArrowRight');
 await page.getByRole('button',{name:'Try again'}).waitFor({timeout:7000});
 assert.equal(await page.getByRole('tab',{name:/History/}).getAttribute('aria-selected'),'true');
 blockHistory=false;
 await page.getByRole('button',{name:'Try again'}).click();
 await visible('.profile-history-item');
 await page.getByRole('tab',{name:/Continue Watching/}).click();
 await visible('#profile-continue-grid .zoro-card a');
 assert.match(await page.locator('#profile-continue-grid .zoro-card a').first().getAttribute('href'),/ep=2/);
 assert.equal(counts['/api/progress/continue'],1);
 await tab.click();
 assert.equal(counts['/api/watchlist'],1);
 for (const theme of ['dark', 'light']) {
   await page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), theme);
   const violations = await page.evaluate(async () => (await axe.run('#watchlist', {
     runOnly: { type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa'] },
   })).violations.map(({ id, nodes }) => [id, nodes.map((node) => node.target)]));
   assert.deepEqual(violations, [], 'Watch List accessibility (' + theme + ')');
 }
 console.log('PASS Watch List axe WCAG A/AA checks in dark and light modes');
 console.log('PASS mobile signed-in watchlist, zero-refetch filters, search, sort, status save/failure and privacy, panel lazy load/retry, keyboard navigation, continue link');
 await page.setViewportSize({width:1280,height:900});
 await noOverflow('desktop library');
 const titleData=await (await req.get(base+'/api/titles?limit=3')).json();
 const longRomaji = 'Tsuihou Sareta Cheat Fuyo Majutsushi wa Kimama na Second Life wo Ouka Suru. '.repeat(4).trim();
 titleData.titles[0].romajiTitle = longRomaji;
 const result={ok:true,results:titleData.titles,pageInfo:{currentPage:1,lastPage:1,hasNextPage:false,total:3}};
 await page.route('**/api/browse?*',r=>r.fulfill({json:result}));
 await page.goto(base+'/home');
 await visible('#spotlight-rotation');
 const categories = page.getByRole('group', {name: 'Top 10 category'}).getByRole('button');
 await categories.first().focus();
 await page.keyboard.press('Tab');
 await page.keyboard.press('Space');
 assert.equal(await categories.nth(1).getAttribute('aria-pressed'), 'true');
 assert.ok(await categories.nth(1).evaluate(el => el === document.activeElement));
 await page.locator('#spotlight-rotation').focus();
 assert.equal(await page.locator('.aizen-intro-overlay').count(),0);
 assert.equal(await page.locator('#spotlight-rotation').innerText(),'Play slides');
 assert.equal(await page.locator('.spotlight-slide[inert]').count(),2);
 // EN / JP must not change the position of the primary hero actions by
 // hundreds of pixels when metadata supplies an unusually long title.
 await page.locator('#title-lang-toggle [data-lang="jp"]').click();
 for (const width of [1873, 1280, 390, 320]) {
   await page.setViewportSize({ width, height: width < 601 ? 844 : 1009 });
   const hero = await page.locator('.spotlight-slide.is-active .spotlight-title-link').evaluate((link) => {
     const slide = link.closest('.spotlight-slide');
     return {
       fullTitle: link.textContent.trim(),
       lines: Math.round(link.getBoundingClientRect().height / parseFloat(getComputedStyle(link).lineHeight)),
       watchBottom: slide.querySelector('.btn-watch-now').getBoundingClientRect().bottom,
       controlsBottom: document.querySelector('.spotlight-nav').getBoundingClientRect().bottom,
     };
   });
   assert.equal(hero.fullTitle, longRomaji, 'compact heading preserves the full name');
   assert.ok(hero.lines <= 3 && hero.watchBottom < (width < 601 ? 844 : 1009) &&
     hero.controlsBottom < (width < 601 ? 844 : 1009), JSON.stringify({ width, ...hero }));
 }
 await page.setViewportSize({ width: 1280, height: 900 });
 await page.locator('#title-lang-toggle [data-lang="en"]').click();
 await page.getByRole('button',{name:'Next Slide'}).click();
 assert.equal(await page.locator('.spotlight-slide.is-active').getAttribute('data-index'),'1');
 await visible('#continue-watching-section .btn-continue-resume');
 assert.match(await page.locator('#continue-watching-section .btn-continue-resume').first().getAttribute('href'), /ep=2&t=87/);
 assert.equal(await page.locator('#viewer-home-resume').count(), 0);
 assert.equal(await page.locator('#main-content > section').first().getAttribute('aria-label'), 'Spotlight Carousel');
 // Reproduce the live screenshot and exercise the desktop/tablet/mobile breakpoints.
 for (const width of [1920, 1873, 1440, 1280, 1150, 1100, 1024, 901, 900, 821, 820, 600, 390, 320]) {
   await page.setViewportSize({ width, height: 900 });
   const layout = await page.evaluate(() => {
     const visible = (element) => element.getClientRects().length > 0;
     const box = (element) => element.getBoundingClientRect();
     const logo = box(document.querySelector('.header-left .zoro-brand'));
     const nav = [...document.querySelectorAll('.header-nav a')].filter(visible);
     const actions = box(document.querySelector('.header-actions'));
     const heroButtons = box(document.querySelector('.spotlight-slide.is-active .spotlight-actions'));
     const sliderControls = box(document.querySelector('.spotlight-nav'));
     return {
       headerFits: actions.right <= innerWidth && logo.right < actions.left,
       navFits: nav.length === 0 || (nav.length === 4 && box(nav[0]).left > logo.right &&
         box(nav.at(-1)).right < actions.left),
       hasDesktopNav: nav.length > 0,
       heroFits: heroButtons.bottom <= sliderControls.top,
     };
   });
   assert.deepEqual(layout, { headerFits: true, navFits: true, hasDesktopNav: width >= 1150, heroFits: true }, 'header width ' + width);
   await noOverflow('home ' + width);
 }
 for (const width of [1873, 899, 320]) {
   await page.setViewportSize({ width, height: 900 });
   const menu = page.getByRole('button', { name: 'Toggle Menu' });
   await menu.click();
   const drawer = page.getByRole('dialog', { name: 'Navigation menu' });
   await drawer.getByRole('link', { name: 'Movies', exact: true }).click({ trial: true });
   await page.keyboard.press('Escape');
   await drawer.waitFor({ state: 'hidden' });
   assert.equal(await menu.evaluate((button) => document.activeElement === button), true);
   const searchToggle = page.locator('#btn-mobile-search');
   if (width > 900) {
     await visible('.header-actions #home-header-search');
     assert.equal(await searchToggle.isVisible(), false);
   } else {
     assert.equal(await searchToggle.evaluate(button => Array.from(button.parentElement.children).filter(el => el.getClientRects().length).at(-1)?.id), 'header-user-slot');
     await searchToggle.click();
     await page.waitForFunction(() => document.activeElement?.id === 'zoro-search-input');
     await page.locator('#zoro-search-input').press('Escape');
     assert.equal(await searchToggle.getAttribute('aria-expanded'), 'false');
     assert.equal(await searchToggle.evaluate(button => document.activeElement === button), true);
   }
 }
 await page.setViewportSize({ width: 390, height: 844 });
 // An earlier, slower request must not reopen search after closing it.
 let releaseSearch;
 const heldSearch = new Promise((resolve) => { releaseSearch = resolve; });
 await page.route('**/api/search?*', async (route) => {
   await heldSearch;
   await route.fulfill({ json: { ok: true, local: titleData.titles } });
 });
 await page.locator('#btn-mobile-search').click();
 const pendingSearch = page.waitForRequest((request) => request.url().includes('/api/search?'));
 await page.locator('#zoro-search-input').fill('One Piece');
 await pendingSearch;
 await page.locator('#zoro-search-input').press('Escape');
 const searchResponse = page.waitForResponse((response) => response.url().includes('/api/search?'));
 releaseSearch();
 await (await searchResponse).finished();
 await page.locator('#btn-mobile-search').click();
 assert.equal(await page.locator('#zoro-search-dropdown').evaluate((el) => el.classList.contains('is-open')), false);
 await page.locator('#zoro-search-input').press('Escape');
 await page.unroute('**/api/search?*');
 await page.locator('#btn-mobile-search').click();
 await page.locator('#zoro-search-input').fill(firstName);
 await page.locator('#home-header-search button[type="submit"]').click();
 await page.waitForURL(url => url.pathname === '/browse' && url.searchParams.get('q') === firstName);
 await page.goto(base+'/');
 await page.locator('form[action="/browse"] input').fill(firstName);
 await page.locator('form[action="/browse"] input').press('Enter');
 await page.waitForURL('**/browse?*');
 await noOverflow('desktop browse');
 await page.goto(base+'/anime/'+first);
 await visible('#viewer-detail-cta');
 const detailHeading = page.locator('#detail-title');
 // Use the same absurdly long data shape in Detail without writing to the
 // real catalog, then exercise expand, collapse, and a shorter title.
 await page.setViewportSize({width:390,height:844});
 await detailHeading.evaluate((element, value) => { element.textContent = value; }, longRomaji);
 const fullTitle = page.getByRole('button',{name:'Show full title'});
 await fullTitle.waitFor();
 const compactHeight = await detailHeading.evaluate((element) => element.getBoundingClientRect().height);
 await fullTitle.click();
 assert.ok(await detailHeading.evaluate((element) => element.getBoundingClientRect().height) > compactHeight);
 const showLess = page.getByRole('button',{name:'Show less'});
 assert.equal(await showLess.getAttribute('aria-expanded'),'true');
 await showLess.click();
 assert.equal(await detailHeading.evaluate((element) => element.getBoundingClientRect().height),compactHeight);
 await detailHeading.evaluate((element) => { element.textContent = 'Short title'; });
 await fullTitle.waitFor({state:'hidden'});
 await page.goto(base+'/watch?slug='+first+'&ep=2');
 const player=page.locator('#zoko-embed-frame');
 await page.waitForFunction(()=>document.querySelector('#zoko-embed-frame')?.src.includes('/stream/'));
 assert.equal(new URL(await player.getAttribute('src')).searchParams.get('t'),'87');
 await page.setViewportSize({width:390,height:844});
 await visible('#viewer-episode-list button');
 await noOverflow('mobile watch');
 await visible('#viewer-player-options summary');
 await page.locator('#viewer-player-options summary').click();
 assert.ok(await page.locator('#viewer-player-options').getAttribute('open')!==null);
 await page.locator('#btn-next-ep').click();
 await page.waitForFunction(() => new URL(location.href).searchParams.get('ep') === '3');
 await page.waitForFunction(() => document.querySelector('#zoko-embed-frame')?.src.includes('/3/'));
 for (const route of ['/genres', '/schedule', '/az-list', '/settings']) {
   const response = await page.goto(base + route);
   assert.equal(response.status(), 200, route);
   await visible(route === '/settings' ? '#settings-shell' : 'main');
   if (route === '/az-list') await visible('#az-grid .zoro-card:not(.zoro-card-skeleton)');
   await noOverflow(route);
 }
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('PASS desktop Home, spotlight motion/keyboard, landing search, Browse, Detail and mobile Watch/Resume mock embed; no uncaught browser errors');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
