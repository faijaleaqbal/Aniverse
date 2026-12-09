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
 const result={ok:true,results:titleData.titles,pageInfo:{currentPage:1,lastPage:1,hasNextPage:false,total:3}};
 await page.route('**/api/browse?*',r=>r.fulfill({json:result}));
 await page.goto(base+'/home');
 await visible('#spotlight-rotation');
 assert.equal(await page.locator('.aizen-intro-overlay').count(),0);
 assert.equal(await page.locator('#spotlight-rotation').innerText(),'Play slides');
 assert.equal(await page.locator('.spotlight-slide[inert]').count(),2);
 await page.getByRole('button',{name:'Next Slide'}).click();
 assert.equal(await page.locator('.spotlight-slide.is-active').getAttribute('data-index'),'1');
 await visible('#viewer-home-resume');
 await page.goto(base+'/');
 await page.locator('form[action="/browse"] input').fill(firstName);
 await page.locator('form[action="/browse"] input').press('Enter');
 await page.waitForURL('**/browse?*');
 await noOverflow('desktop browse');
 await page.goto(base+'/anime/'+first);
 await visible('#viewer-detail-cta');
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
