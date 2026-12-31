import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { BASE_TRAINS, DATE, EMPTY_PT, GRAPH_BUNDLE, GRAPH_LINES, NOW, etXml, smXml } from './fixtures.mjs';
import { nearestFeatures } from '../src/nearest-locations.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const types = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml'};

// Statisk server for public/ med faste svar på /api. `api` kan overstyre svar per sti.
async function startServer(api = {}) {
  const defaults = {
    '/api/sm': () => [200, 'application/xml', smXml()],
    '/api/et': () => [200, 'application/xml', etXml()],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: []})],
    '/api/pt': () => [200, 'application/xml', EMPTY_PT],
    '/api/daily-graph-lines': () => [200, 'application/json', JSON.stringify({location: 'OSL', lines: GRAPH_LINES})],
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(GRAPH_BUNDLE)],
    '/api/togkart-archive': () => [404, 'application/json', '{}'],
  };
  const handlers = {...defaults, ...api};
  const server = http.createServer(async (req, res) => {
    // Siden måler alder etter serverens klokke, og testene kjører på en fast.
    res.sendDate = false;
    let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname.startsWith('/api/')) {
      const handler = handlers[pathname];
      const [status, type, body, headers = {}] = handler ? await handler(req) : [404, 'application/json', '{}'];
      res.writeHead(status, {'content-type': type, ...headers});
      return res.end(body);
    }
    if (pathname === '/') pathname = '/index.html';
    const file = path.join(root, pathname);
    if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'content-type': types[path.extname(file)] || 'text/plain', 'content-security-policy': CSP});
    res.end(await readFile(file));
  });
  await new Promise(resolve => server.listen(0, resolve));
  return {server, url: `http://localhost:${server.address().port}`};
}

// Samme Content-Security-Policy som togoversikt.no sender (public/_headers),
// så en inline-stil eller et inline-skript som siden blokkerer, feiler også her.
const CSP = readFileSync(path.join(root, '_headers'), 'utf8').match(/Content-Security-Policy:\s*(.+)/)[1].trim();

let browser;
test.before(async () => {
  browser = await chromium.launch();
  // Cloudflare Web Analytics is not fetched in the tests: an empty script stands in.
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async options => {
    const context = await newContext(options);
    await context.route(/cloudflareinsights\.com/, route => route.fulfill({status: 200, contentType: 'application/javascript', body: ''}));
    return context;
  };
});
test.after(async () => { await browser?.close(); });

// whileLoading: gjøres mens tavlen lastes, før den vises.
async function openBoard(t, {api, viewport = {width: 390, height: 844}, place = 'Oslo S', whileLoading} = {}) {
  const {server, url} = await startServer(api);
  const context = await browser.newContext({viewport});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text()); });
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  await page.fill('#station-search', place);
  await page.locator('.suggestion').first().click();
  if (whileLoading) await whileLoading(page);
  await page.waitForSelector('#table-panel:not([hidden])');
  t.after(async () => { await context.close(); server.close(); });
  return {page, errors};
}

test('Cloudflare Web Analytics lastes uten brudd på CSP', async t => {
  const {page, errors} = await openBoard(t);
  assert.equal(await page.locator('script[src="https://static.cloudflareinsights.com/beacon.min.js"]').count(), 1);
  assert.match(CSP, /script-src 'self' https:\/\/static\.cloudflareinsights\.com;/);
  assert.match(CSP, /connect-src 'self' https:\/\/cloudflareinsights\.com;/);
  assert.deepEqual(errors, []);
});

test('viser togkort med riktig status på mobil', async t => {
  const {page, errors} = await openBoard(t);
  const rows = page.locator('#rows .train-row');
  await assert.doesNotReject(rows.first().waitFor());
  assert.equal(await rows.count(), BASE_TRAINS.length);
  const card = no => page.locator('#rows .train-row', {hasText: no});
  assert.match(await card('2150').locator('.mc-status').innerText(), /I rute/);
  assert.match(await card('823').locator('.mc-status').innerText(), /\+5 min/);
  assert.match(await card('823').locator('.mc-status').innerText(), /Planlagt 12:20/);
  // Toget som ikke har startet skal ikke vises som forsinket.
  assert.match(await card('1175').locator('.mc-status').innerText(), /Planlagt/);
  assert.match(await card('1175').locator('.mc-status').innerText(), /Prognose \+4 min/);
  assert.equal(await card('1175').getAttribute('class'), 'train-row ontime');
  assert.ok(await page.locator('#data-warning').isHidden());
  assert.deepEqual(errors, []);
});

test('søk på tognummer foreslår toget og åpner togvisningen, mens tavla og stedet står', async t => {
  const bergen = {no: '601', line: 'F4', origin: 'Oslo S', destination: 'Bergen', aimed: '13:25', platform: '5', started: false};
  const api = {'/api/et': req => [200, 'application/xml',
    /TrainNumbers=601\b/.test(req.url) ? etXml([bergen]) : etXml()],
  '/api/daily-graph-find': req => [200, 'application/json', JSON.stringify(/train=11763\b/.test(req.url)
    ? {date: DATE, train_no: '11763', trains: [{train_no: '11763', lines: [12, 9], route: [
      {code: 'LRK', time: '08:26', date: DATE}, {code: 'KJM', time: '08:27', date: DATE}, {code: 'SVN', time: '08:32', date: DATE, arrival: '08:29', arrival_date: DATE}, {code: 'TND', time: '08:35', date: DATE}]}]}
    : {date: DATE, trains: []})]};
  const {page, errors} = await openBoard(t, {api});
  await page.locator('#rows .train-row').first().waitFor();
  assert.equal(await page.getAttribute('#station-search', 'placeholder'), 'Søk etter sted eller tog …');
  assert.match(await page.locator('label[for="station-search"]').innerText(), /stoppested \/ tog$/i);
  const rowsBefore = await page.locator('#rows .train-row').count();

  // Et tog som ikke står på tavla.
  await page.fill('#station-search', '601');
  const suggestion = page.locator('.suggestion.train-suggestion');
  await suggestion.first().waitFor();
  assert.equal(await suggestion.count(), 1);
  assert.match(await suggestion.innerText(), /Oslo S → Bergen/);
  assert.match(await suggestion.innerText(), /Tog 601/);
  assert.match(await suggestion.innerText(), /13:25/);
  await suggestion.click();
  await page.waitForSelector('#detail-content h2');
  assert.match(await page.locator('#detail-content h2').innerText(), /Tog 601/);
  assert.match(await page.locator('#detail-content').innerText(), /Bergen/);
  // Stedet og tavla bak er som før.
  assert.equal(await page.inputValue('#station-search'), 'Oslo S');
  assert.equal(await page.locator('#rows .train-row').count(), rowsBefore);
  await page.evaluate(() => document.getElementById('detail').close());

  // Et tog som står på tavla, åpnes som om man trykket på det der.
  await page.fill('#station-search', '823');
  await page.locator('.suggestion.train-suggestion').first().waitFor();
  assert.match(await page.locator('.suggestion.train-suggestion').innerText(), /Skien → Eidsvoll/);
  await page.locator('.suggestion.train-suggestion').click();
  await page.waitForSelector('#detail-content h2');
  assert.match(await page.locator('#detail-content h2').innerText(), /Tog 823/);
  assert.equal(await page.inputValue('#station-search'), 'Oslo S');
  await page.evaluate(() => document.getElementById('detail').close());

  // Et tog som bare finnes i rutegrafene: hele ruta gjennom grafene.
  await page.fill('#station-search', '11763');
  await page.locator('.suggestion.train-suggestion').first().waitFor();
  assert.match(await page.locator('.suggestion.train-suggestion').innerText(), /Lerkendal → Trondheim S/);
  assert.match(await page.locator('.suggestion.train-suggestion').innerText(), /Tog 11763 · Rutegraf · 08:26–08:35/);
  await page.locator('.suggestion.train-suggestion').click();
  await page.waitForSelector('#detail-content h2');
  assert.match(await page.locator('#detail-content h2').innerText(), /Tog 11763/);
  // Rutegraftog har en egen visning: bare planlagte tider, uten status, sist registrert og spor.
  // Tognummeret 11763 er i serien for tomtog: til eller fra tog 1763.
  assert.equal(await page.locator('#detail-content .kicker').innerText(), 'RUTEGRAFTOG · MULIG TOMTOG');
  assert.match(await page.locator('.graph-train-note').innerText(), /^Toget står bare i rutegrafen hos Bane NOR, og vi har ingen sanntidsdata for det\. Alle tider er planlagte/);
  assert.match(await page.locator('.graph-train-note').innerText(), /Tognummeret er i serien for tog uten passasjerer \(10000–13999\), som regel til eller fra tog 1763 eller et verksted\.$/);
  assert.match((await page.locator('.graph-detail-grid').innerText()).replace(/\s+/g, ' '), /AVGANG Lerkendal 08:26.*ANKOMST Trondheim S 08:35 Kjøretid 9 min/i);
  assert.doesNotMatch(await page.locator('#detail-content').innerText(), /Sist registrert|Hentet fra rutegraf|Planlagt\s+\d/i);
  assert.deepEqual(await page.locator('#route .rt-h').allInnerTexts(), ['', 'STED', 'PLANLAGT']);
  assert.equal(await page.locator('#route .rt-track').count(), 0);
  // Alle punkter er like: ingen passeringer, ingen punkter uten sanntidsdata, ingen forklaring om prikker.
  assert.equal(await page.locator('#route .rt-row.passing, #route .rt-row.no-live, #route .rt-row.done').count(), 0);
  assert.equal(await page.locator('#route-legend').count(), 0);
  // Står toget på en stasjon, viser ruta når det kommer og når det går.
  assert.equal((await page.locator('#route .rt-row.dwell').innerText()).replace(/\s+/g, ' '), 'Marienborg Står 3 min 08:29–08:32');
  assert.match(await page.locator('#detail-content').innerText(), /Lerkendal/);
  // Et rutegraftog har ingen bryter, og alle punktene vises.
  assert.equal(await page.locator('#planned-switch').count(), 0);
  assert.equal(await page.locator('#planned-note').count(), 0);
  assert.equal(await page.locator('#detail-content .rt-row', {hasText: 'Kjerringmyrene'}).isVisible(), true);
  assert.equal(await page.inputValue('#station-search'), 'Oslo S');
  await page.evaluate(() => document.getElementById('detail').close());

  // Et nummer uten tog den dagen gir «Ingen treff».
  await page.fill('#station-search', '99999');
  await page.locator('.suggestion-empty:not(.suggestion-searching)').waitFor();
  assert.equal(await page.locator('.suggestion-empty').innerText(), 'Ingen treff');
  assert.deepEqual(errors, []);
});

test('viser ankomst og avgang for samme tog på én rad på PC', async t => {
  const trains = [{...BASE_TRAINS[0], arrival: '12:08'}, {...BASE_TRAINS[1], arrival: '12:18', arrivalExpected: '12:23'}, BASE_TRAINS[2]];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api, viewport: {width: 1280, height: 800}});
  const heads = await page.locator('#table-panel thead th').allTextContents();
  assert.deepEqual(heads, ['Ankomst', 'Avgang', 'Tog', 'Status', 'Spor', 'Passering']);
  const rows = page.locator('#rows .train-row');
  assert.equal(await rows.count(), 3);
  const times = async no => page.locator('#rows .train-row', {hasText: no}).locator('.time-cell').allInnerTexts();
  assert.deepEqual(await times('2150'), ['12:08', '12:10']);
  // Planlagt tid står under tiden bare når toget er forsinket.
  const [arrival, departure] = await times('823');
  assert.match(arrival, /12:23\s+Planlagt 12:18/);
  assert.match(departure, /12:25\s+Planlagt 12:20/);
  // «Planlagt 12:20» holder seg i sin kolonne, uansett skjerm og skrift. Med Inter,
  // Arial og telefonenes egne skrifter står den på én linje.
  const fits = () => page.evaluate(() => [...document.querySelectorAll('#rows td.time-cell small')]
    .every(small => small.scrollWidth <= small.clientWidth));
  const oneLine = () => page.evaluate(() => [...document.querySelectorAll('#rows td.time-cell small')]
    .every(small => small.getBoundingClientRect().height < 1.6 * parseFloat(getComputedStyle(small).fontSize)));
  for (const viewport of [{width: 1280, height: 800}, {width: 800, height: 700}, {width: 844, height: 390}]) {
    await page.setViewportSize(viewport);
    assert.ok(await fits(), `planlagt tid går ut av kolonnen på ${viewport.width} px`);
    // Bare der Liberation Sans eller Arial finnes: da er bredden forskjellig fra monospace.
    const arialLike = await page.evaluate(() => ['"Liberation Sans"', 'Arial'].some(family => {
      const width = font => { const span = document.createElement('span'); span.style.font = `600 20px ${font}`; span.textContent = 'Planlagt 12:14'; document.body.append(span); const w = span.getBoundingClientRect().width; span.remove(); return w; };
      return width(`${family}, monospace`) !== width('monospace');
    }));
    if (arialLike) {
      await page.evaluate(() => document.querySelectorAll('#rows td.time-cell small').forEach(small => { small.style.fontFamily = '"Liberation Sans", Arial, sans-serif'; }));
      assert.ok(await oneLine(), `planlagt tid brekker med Arial-bredde på ${viewport.width} px`);
      await page.evaluate(() => document.querySelectorAll('#rows td.time-cell small').forEach(small => { small.style.fontFamily = ''; }));
    }
  }
  await page.setViewportSize({width: 1280, height: 800});
  assert.doesNotMatch((await times('2150')).join(' '), /Planlagt/);
  assert.equal((await page.locator('#rows .train-row', {hasText: '823'}).locator('.status-cell').innerText()).trim(), '+5 min');
  // 1175 starter her: ankomstcellen er tom, uten strek; bare skjermlesere hører «Ingen».
  assert.deepEqual(await times('1175'), ['Ingen', '12:40']);
  assert.equal(await page.locator('#rows .train-row', {hasText: '1175'}).locator('.time-cell').first().locator('.sr-only').count(), 1);
  // Bryteren gir én rad per ankomst og avgang, og valget huskes.
  assert.ok(await page.locator('#pair-rows').isChecked());
  const togglePairs = async () => { await page.click('#view-options-toggle'); await page.locator('label', {has: page.locator('#pair-rows')}).click(); await page.keyboard.press('Escape'); };
  await togglePairs();
  assert.equal(await rows.count(), 5);
  assert.equal((await page.locator('#table-panel thead th').first().textContent()), 'Tid');
  assert.deepEqual(await page.locator('#rows .train-row', {hasText: '2150'}).locator('.event-cell').allInnerTexts(), ['Ankomst', 'Avgang']);
  await page.reload();
  await page.fill('#station-search', 'Oslo S');
  await page.locator('.suggestion').first().click();
  await page.waitForSelector('#rows .train-row');
  assert.equal(await page.locator('#pair-rows').isChecked(), false);
  assert.equal(await rows.count(), 5);
  await togglePairs();
  assert.equal(await rows.count(), 3);
  // Mobilen viser fortsatt ett kort per ankomst og avgang.
  await page.setViewportSize({width: 390, height: 844});
  await page.waitForFunction(() => document.querySelectorAll('#rows .train-row').length === 5);
  await page.setViewportSize({width: 1280, height: 800});
  await page.click('#show-arrivals');
  await page.waitForFunction(() => document.querySelectorAll('#table-panel thead th').length === 5);
  assert.deepEqual(await page.locator('#table-panel thead th').allTextContents(), ['Ankomst', 'Tog', 'Status', 'Spor', 'Passering']);
  assert.deepEqual(errors, []);
});

test('i ruta er et punkt der toget venter et stopp, selv om Bane NOR kaller det passering', async t => {
  // 823 er meldt som passering i Lillestrøm, men står der fra 12:38 til 12:44.
  const at = time => `2026-06-15T${time}:00+02:00`;
  const et = etXml().replace(/(<VehicleRef>823<\/VehicleRef>[\s\S]*?)(<\/EstimatedCalls>)/, `$1`
    + `<EstimatedCall><StopPointRef>LLS</StopPointRef><StopPointName>Lillestrøm</StopPointName><AimedArrivalTime>${at('12:38')}</AimedArrivalTime><ExpectedArrivalTime>${at('12:41')}</ExpectedArrivalTime><ArrivalBoardingActivity>passThru</ArrivalBoardingActivity><AimedDepartureTime>${at('12:44')}</AimedDepartureTime><ExpectedDepartureTime>${at('12:46')}</ExpectedDepartureTime><DepartureBoardingActivity>passThru</DepartureBoardingActivity></EstimatedCall>`
    + `<EstimatedCall><StopPointRef>EVL</StopPointRef><StopPointName>Eidsvoll</StopPointName><ArrivalBoardingActivity>passThru</ArrivalBoardingActivity><AimedArrivalTime>${at('13:10')}</AimedArrivalTime><ExpectedArrivalTime>${at('13:12')}</ExpectedArrivalTime><AimedDepartureTime>${at('13:10')}</AimedDepartureTime><ExpectedDepartureTime>${at('13:12')}</ExpectedDepartureTime><DepartureBoardingActivity>passThru</DepartureBoardingActivity></EstimatedCall>$2`);
  assert.ok(et.includes('LLS') && et.includes('EVL'));
  const {page, errors} = await openBoard(t, {api: {'/api/et': () => [200, 'application/xml', et]}});
  await page.locator('#rows .train-row', {hasText: '823'}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  const row = name => page.locator('#detail-content .rt-row', {hasText: name});
  assert.doesNotMatch(await row('Lillestrøm').getAttribute('class'), /\bpassing\b/);
  assert.match(await row('Lillestrøm').getAttribute('class'), /\bstops\b/);
  // Kjører rett gjennom Eidsvoll (samme tid inn og ut): passering som før.
  assert.match(await row('Eidsvoll').getAttribute('class'), /\bpassing\b/);
  assert.deepEqual(errors, []);
});

test('et tog som passerer står én gang på mobil, og får hake i Passering-kolonnen på PC', async t => {
  // 61 kjører gjennom på samme minutt. 5816 er meldt som passering, men venter fra
  // 12:30 til 12:36 (for eksempel på et kryssende tog): det er et stopp.
  const trains = [BASE_TRAINS[0],
    {no: '61', line: 'F6', origin: 'Oslo S', destination: 'Trondheim S', aimed: '12:15', arrival: '12:15', platform: '1', passing: true, started: true},
    {no: '5816', origin: 'Alnabru', destination: 'Drammen', aimed: '12:36', arrival: '12:30', platform: '4', passing: true, started: true}];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api});
  const card = no => page.locator('#rows .train-row', {hasText: no});
  await card('61').first().waitFor();
  assert.equal(await card('61').count(), 1);
  assert.equal((await card('61').locator('.mc-time small').innerText()).trim(), 'Passerer');
  assert.equal(await card('61').locator('.mc-track em').count(), 0);
  assert.deepEqual((await card('5816').locator('.mc-time small').allInnerTexts()).map(text => text.trim()), ['Ankomst', 'Avgang']);
  assert.equal(await card('5816').locator('.mc-track em').count(), 0);
  // Toget åpnes fra den sammenslåtte raden.
  await card('61').click();
  await page.waitForSelector('#detail-content h2');
  assert.match(await page.locator('#detail-content h2').innerText(), /Tog 61/);
  // Mobil: korte overskrifter, og ingen Stopper-boks; Sist registrert tar hele raden.
  const grid = () => page.locator('#detail-content .detail-grid').innerText();
  assert.doesNotMatch(await grid(), /valgt punkt|uten stopp|Stopper/i);
  const [gridBox, lastBox] = await Promise.all(['#detail-content .detail-grid', '#detail-content .detail-grid > div:last-child'].map(selector => page.locator(selector).boundingBox()));
  assert.ok(lastBox.width > gridBox.width - 2, 'Sist registrert tar ikke hele raden');
  assert.match(await grid(), /Sist registrert\s+Lysaker 11:50/i);
  const at = await page.locator('#detail-content .detail-at').boundingBox();
  assert.ok(at.height < 30, 'tidspunktet brytes over to linjer');
  // At toget passerer, står i Stopp-feltet; status er bare status.
  assert.doesNotMatch(await grid(), /Passerende/i);
  await page.evaluate(() => document.getElementById('detail').close());
  // PC: tidene står som før, og passerende tog har hake.
  await page.setViewportSize({width: 1280, height: 800});
  await page.waitForFunction(() => document.querySelectorAll('#table-panel thead th').length === 6);
  assert.deepEqual(await card('61').locator('.time-cell').allInnerTexts(), ['12:15', '12:15']);
  assert.equal(await card('61').locator('.pass-cell svg').count(), 1);
  assert.equal(await card('5816').locator('.pass-cell svg').count(), 0);
  assert.equal(await card('2150').locator('.pass-cell svg').count(), 0);
  assert.equal(await card('61').locator('.track-cell small').count(), 0);
  // Et godstog uten linje får ikke noe linjemerke.
  await card('5816').first().click();
  await page.waitForSelector('#detail-content .detail-head p');
  assert.equal(await page.locator('#detail-content .detail-line').count(), 0);
  await page.evaluate(() => document.getElementById('detail').close());
  // PC: de lange tekstene står som før.
  await card('61').click();
  await page.waitForSelector('#detail-content .detail-grid');
  assert.match(await grid(), /Status ved valgt punkt/i);
  assert.match(await grid(), /Nei – passerer uten stopp/i);
  await page.evaluate(() => document.getElementById('detail').close());
  // En telefon i landskap har ikke Passering-kolonnen, heller ikke en bred iPhone;
  // «Passerer» står under sporet.
  for (const viewport of [{width: 667, height: 375}, {width: 932, height: 430}]) {
    await page.setViewportSize(viewport);
    await page.waitForFunction(() => document.querySelectorAll('#table-panel thead th').length === 5);
    assert.equal(await card('61').locator('.pass-cell').count(), 0);
    assert.equal((await card('61').locator('.track-cell small').innerText()).trim(), 'Passerer');
  }
  // Bare ankomster på mobil: 5816, som venter her, står som en ankomst.
  await page.setViewportSize({width: 390, height: 844});
  await page.click('#show-arrivals');
  // 5816 står også på tavla før byttet: vent til den er tegnet som ankomst.
  await page.waitForFunction(() => [...document.querySelectorAll('#rows .train-row')].some(row => row.textContent.includes('5816') && !row.querySelector('.mc-time small')),
    null, {timeout: 5000}).catch(() => {});
  // Som andre ankomster, uten «Passerer» under tiden.
  assert.equal(await card('5816').locator('.mc-time small').count(), 0);
  assert.equal((await card('5816').locator('.mc-time').innerText()).trim(), '12:30');
  assert.deepEqual(errors, []);
});

test('et tog som er innstilt på hele ruta viser ikke «Sist registrert»', async t => {
  const trains = [BASE_TRAINS[0], {...BASE_TRAINS[2], cancelled: true}];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api});
  const labels = async no => {
    await page.locator('#rows .train-row', {hasText: no}).first().click();
    await page.waitForSelector('#detail-content .detail-grid');
    const text = await page.locator('#detail-content .detail-grid').innerText();
    await page.evaluate(() => document.getElementById('detail').close());
    return text;
  };
  assert.doesNotMatch(await labels('1175'), /Sist registrert/i);
  // Tidspunktet for siste registrering står bak stedet.
  assert.match(await labels('2150'), /Sist registrert\s+Lysaker 11:50/i);
  assert.deepEqual(errors, []);
});

test('«Vis i ruten» ved Sist registrert ruller ned til stoppet i ruta', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 560}});
  const open = async no => {
    await page.locator('#rows .train-row', {hasText: no}).first().click();
    await page.waitForSelector('#detail-content .detail-grid');
  };
  // Ikke registrert ennå: ingen pille.
  await open('1175');
  assert.equal(await page.locator('#seen-pill').count(), 0);
  // Linja står som et merke foran strekningen.
  assert.equal(await page.locator('#detail-content .detail-head p .detail-line').innerText(), 'R21');
  await page.evaluate(() => document.getElementById('detail').close());
  await open('2150');
  const pill = page.locator('#seen-pill');
  assert.equal((await pill.innerText()).trim(), 'Vis i ruten');
  // Pillen står på samme rad som stedet, og stedet står på én linje.
  const [pillBox, placeBox] = await Promise.all([pill.boundingBox(), page.locator('#detail-content .detail-seen strong').boundingBox()]);
  assert.ok(pillBox.x > placeBox.x + placeBox.width - 1, 'pillen står ikke til høyre for stedet');
  assert.ok(placeBox.height < 30, 'stedet brytes');
  const stop = page.locator('#route-last-seen');
  assert.match(await stop.innerText(), /Lysaker/);
  const inView = () => {
    const box = document.getElementById('route-last-seen').getBoundingClientRect(), view = document.getElementById('detail').getBoundingClientRect();
    return box.top >= view.top && box.bottom <= view.bottom;
  };
  const visible = () => page.evaluate(inView);
  assert.equal(await visible(), false, 'stoppet er synlig før trykket, så testen sier ingenting');
  await pill.click();
  await page.waitForFunction(inView);
  assert.match(await stop.getAttribute('class'), /flash/);
  // Hele boksen kan trykkes på, ikke bare pillen.
  await page.evaluate(() => { document.getElementById('detail').scrollTop = 0; });
  await page.waitForFunction(() => {
    const box = document.getElementById('route-last-seen').getBoundingClientRect(), view = document.getElementById('detail').getBoundingClientRect();
    return box.bottom > view.bottom;
  });
  await page.locator('#detail-content .detail-seen > div').click();
  await page.waitForFunction(inView);
  assert.deepEqual(errors, []);
});

test('punkter uten sanntidsdata er skjult i ruta til bryteren slås på, og valget huskes ikke', async t => {
  const blockpost = '<EstimatedCall><StopPointRef>KJM</StopPointRef><StopPointName>Kjerringmyrene Bp.</StopPointName><AimedDepartureTime>2026-06-15T12:15:00+02:00</AimedDepartureTime></EstimatedCall>';
  const et = etXml().replace('<DeparturePlatformName>2</DeparturePlatformName></EstimatedCall>', `<DeparturePlatformName>2</DeparturePlatformName></EstimatedCall>${blockpost}`);
  assert.ok(et.includes('KJM'));
  const api = {'/api/sm': () => [200, 'application/xml', smXml()], '/api/et': () => [200, 'application/xml', et]};
  const {page, errors} = await openBoard(t, {api});
  const open = async no => {
    await page.locator('#rows .train-row', {hasText: no}).first().click();
    await page.waitForSelector('#detail-content .route-table');
  };
  const stop = page.locator('#detail-content .rt-row', {hasText: 'Kjerringmyrene BP'});
  const toggle = page.locator('#planned-switch');
  const note = page.locator('#planned-note');
  await open('2150');
  assert.equal(await stop.isVisible(), false, 'blokkposten vises før bryteren er slått på');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.equal(await note.isVisible(), false);
  // Bryteren står ved «Rute», til høyre for overskriften.
  const [head, sw] = await Promise.all([page.locator('#detail-content .route-head h3').boundingBox(), toggle.boundingBox()]);
  assert.ok(sw.x > head.x + head.width && sw.y < head.y + head.height + 30);
  await toggle.click();
  assert.equal(await stop.isVisible(), true);
  assert.equal(await stop.locator('.rt-plan').innerText(), 'PLANLAGT');
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  assert.match(await note.innerText(), /ikke sanntidsdata/);
  assert.match(await toggle.innerText(), /Punkter uten sanntidsdata/);
  // Oppdater beholder valget.
  await page.click('#detail-refresh');
  await page.waitForSelector('#planned-switch[aria-checked="true"]');
  assert.equal(await stop.isVisible(), true);
  // Lukket og åpnet igjen: av.
  await page.evaluate(() => document.getElementById('detail').close());
  await open('2150');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.equal(await stop.isVisible(), false);
  await page.evaluate(() => document.getElementById('detail').close());
  // Et tog uten slike punkter får ingen bryter.
  await open('823');
  assert.equal(await toggle.count(), 0);
  assert.equal(await page.locator('#detail-content h3', {hasText: 'Rute'}).count(), 1);
  await page.evaluate(() => document.getElementById('detail').close());
  // Åpnet fra et punkt uten sanntidsdata (her en blokkpost): bryteren står på fra start.
  await page.evaluate(() => { document.getElementById('station-search').dataset.code = 'RÅS'; });
  await open('2150');
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  assert.equal(await stop.isVisible(), true);
  assert.equal(await note.isVisible(), true);
  await toggle.click();
  assert.equal(await stop.isVisible(), false);
  assert.deepEqual(errors, []);
});

test('ruta vises som tabell, med gul linje der toget var forsinket og rød der det er innstilt', async t => {
  // 823: 4 minutter forsinket fra Lysaker, og innstilt fra Lillestrøm til Eidsvoll.
  const base = etXml();
  const start = base.indexOf('<EstimatedVehicleJourney>', base.indexOf('<VehicleRef>823</VehicleRef>') - 600);
  const end = base.indexOf('</EstimatedVehicleJourney>', start);
  const cancelledCall = (code, name, time) => `<EstimatedCall><StopPointRef>${code}</StopPointRef><StopPointName>${name}</StopPointName><Cancellation>true</Cancellation><AimedArrivalTime>2026-06-15T${time}:00+02:00</AimedArrivalTime></EstimatedCall>`;
  const journey = base.slice(start, end)
    .replace('<ActualDepartureTime>2026-06-15T11:50:00+02:00</ActualDepartureTime>', '<ActualDepartureTime>2026-06-15T11:54:00+02:00</ActualDepartureTime>')
    .replace('</EstimatedCalls>', cancelledCall('LLS', 'Lillestrøm', '12:40') + cancelledCall('EVL', 'Eidsvoll', '13:10') + '</EstimatedCalls>');
  assert.ok(journey.includes('11:54') && journey.includes('EVL'));
  const et = base.slice(0, start) + journey + base.slice(end);
  const api = {'/api/sm': () => [200, 'application/xml', smXml()], '/api/et': () => [200, 'application/xml', et]};
  const {page, errors} = await openBoard(t, {api});
  const open = async () => {
    await page.locator('#rows .train-row', {hasText: '823'}).first().click();
    await page.waitForSelector('#detail-content #route');
  };
  await open();
  // Den gamle visningen og bryteren for ny visning er borte.
  assert.equal(await page.locator('#beta-switch').count(), 0);
  assert.equal(await page.locator('#detail-content .route-stop').count(), 0);
  const table = page.locator('#detail-content .route-table');
  assert.equal(await table.count(), 1);
  assert.deepEqual(await table.locator('.rt-h').allInnerTexts(), ['', 'STED', 'ANK.', 'AVG.', 'SPOR']);
  // Lysaker: registrert 4 minutter sent, så linja og prikken er gule.
  const lysaker = table.locator('.rt-row', {hasText: 'Lysaker'});
  assert.match(await lysaker.locator('.rt-line').getAttribute('class'), /\bin-late\b.*\bdot-late\b/);
  assert.match(await lysaker.innerText(), /11:50\s+11:54\s*\+4/);
  assert.match(await page.locator('#detail-content .rt-position').innerText(), /^Kjørte fra Lysaker 4 min forsinket$/);
  // Innstilt fra Lillestrøm: rød linje øverst, «Innstilt» der tidene står, rød strek inn dit.
  assert.equal(await page.locator('#detail-content .rt-cancel-note').innerText(), 'Innstilt fra Lillestrøm til Eidsvoll');
  const lillestrom = table.locator('.rt-row', {hasText: 'Lillestrøm'});
  assert.match(await lillestrom.getAttribute('class'), /\bcancelled\b/);
  assert.match(await lillestrom.innerText(), /Innstilt/);
  assert.match(await table.locator('.rt-row', {hasText: 'Oslo S'}).locator('.rt-line').getAttribute('class'), /\bout-cancelled\b/);
  const colour = await lillestrom.locator('.rt-line').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
  assert.equal(colour, 'rgb(199, 53, 63)');
  // Forklaringen er en lukket knapp med pil, og forklarer prikkene og fargene når den åpnes.
  const legend = page.locator('#route-legend');
  assert.equal(await legend.evaluate(el => el.open), false);
  assert.equal((await legend.locator('summary').innerText()).trim(), 'Forklaring');
  assert.equal(await legend.locator('summary svg').count(), 1);
  assert.equal(await legend.locator('.rt-legend-grid').isVisible(), false);
  await legend.locator('summary').click();
  assert.equal(await legend.locator('.rt-legend-grid').isVisible(), true);
  const text = await legend.locator('.rt-legend-grid').innerText();
  for (const word of ['Stopp', 'Passering', 'Uten sanntidsdata', 'Sist registrert', 'I rute', 'Forsinket', 'Innstilt', 'Overstreket tid er planlagt tid']) {
    assert.match(text, new RegExp(word));
  }
  // Står åpen gjennom Oppdater, men er lukket igjen når et tog åpnes på nytt.
  await page.click('#detail-refresh');
  await page.waitForSelector('#detail-content .route-table');
  assert.equal(await page.locator('#route-legend').evaluate(el => el.open), true);
  await page.evaluate(() => document.getElementById('detail').close());
  await open();
  assert.equal(await page.locator('#route-legend').evaluate(el => el.open), false);
  assert.deepEqual(errors, []);
});

test('ruta: et tog som er tidlig, står med «min før tiden» i den blå ruta', async t => {
  // 2150 kjørte fra Lysaker 11:48, to minutter før planlagt 11:50.
  const et = etXml().replace('<ActualDepartureTime>2026-06-15T11:50:00+02:00</ActualDepartureTime>', '<ActualDepartureTime>2026-06-15T11:48:00+02:00</ActualDepartureTime>');
  assert.ok(et.includes('11:48'));
  const {page, errors} = await openBoard(t, {api: {'/api/et': () => [200, 'application/xml', et]}});
  await page.locator('#rows .train-row', {hasText: '2150'}).first().click();
  await page.waitForSelector('#detail-content .rt-position');
  assert.equal(await page.locator('#detail-content .rt-position').innerText(), 'Kjørte fra Lysaker 2 min før tiden');
  assert.deepEqual(errors, []);
});

test('ruta: avgangen er ikke grønn før toget har kjørt fra stoppet der det står', async t => {
  // 2150 har kommet til Lysaker i rute, men har ikke kjørt derfra ennå.
  const standing = '<RecordedCall><StopPointRef>LYS</StopPointRef><StopPointName>Lysaker</StopPointName>'
    + '<AimedArrivalTime>2026-06-15T11:49:00+02:00</AimedArrivalTime><ActualArrivalTime>2026-06-15T11:49:00+02:00</ActualArrivalTime>'
    + '<AimedDepartureTime>2026-06-15T11:52:00+02:00</AimedDepartureTime><ExpectedDepartureTime>2026-06-15T11:52:00+02:00</ExpectedDepartureTime></RecordedCall>';
  const base = etXml();
  const start = base.indexOf('<EstimatedVehicleJourney>', base.indexOf('<VehicleRef>2150</VehicleRef>') - 600);
  const end = base.indexOf('</EstimatedVehicleJourney>', start);
  const journey = base.slice(start, end).replace(/<RecordedCall>.*?<\/RecordedCall>/, standing);
  assert.ok(journey.includes('ActualArrivalTime') && !journey.includes('ActualDepartureTime'));
  const api = {'/api/sm': () => [200, 'application/xml', smXml()], '/api/et': () => [200, 'application/xml', base.slice(0, start) + journey + base.slice(end)]};
  const {page, errors} = await openBoard(t, {api});
  await page.locator('#rows .train-row', {hasText: '2150'}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  const lysaker = page.locator('#detail-content .rt-row', {hasText: 'Lysaker'});
  assert.match(await page.locator('#detail-content .rt-position').innerText(), /^Kom til Lysaker i rute$/);
  const [arrival, departure] = await lysaker.locator('.rt-t .rt-now > span').all();
  assert.equal(await arrival.getAttribute('class'), 'ok');
  assert.equal(await departure.innerText(), '11:52');
  assert.equal(await departure.getAttribute('class'), 'rt-exp');
  // Et punkt toget bare kjører gjennom, er passert så snart toget er registrert der,
  // selv om bare ankomsten er meldt: tiden får farge med en gang.
  const passed = standing.replace('<AimedDepartureTime>2026-06-15T11:52:00+02:00</AimedDepartureTime><ExpectedDepartureTime>2026-06-15T11:52:00+02:00</ExpectedDepartureTime>',
      '<ArrivalBoardingActivity>passThru</ArrivalBoardingActivity><AimedDepartureTime>2026-06-15T11:49:00+02:00</AimedDepartureTime><ExpectedDepartureTime>2026-06-15T11:49:00+02:00</ExpectedDepartureTime><DepartureBoardingActivity>passThru</DepartureBoardingActivity>');
  assert.ok(passed.includes('passThru'));
  const second = await openBoard(t, {api: {...api, '/api/et': () => [200, 'application/xml', base.slice(0, start) + journey.replace(standing, passed) + base.slice(end)]}});
  await second.page.locator('#rows .train-row', {hasText: '2150'}).first().click();
  await second.page.waitForSelector('#detail-content .route-table');
  assert.match(await second.page.locator('#detail-content .rt-position').innerText(), /^Passerte Lysaker i rute$/);
  const passTimes = second.page.locator('#detail-content .rt-row', {hasText: 'Lysaker'}).locator('.rt-t .rt-now > span');
  assert.deepEqual(await passTimes.allInnerTexts(), ['11:49']);
  assert.equal(await passTimes.first().getAttribute('class'), 'ok');
  assert.deepEqual(errors, []);
  assert.deepEqual(second.errors, []);
});

test('ruta regner forsinkelse som tavla: som klokkeslettene som vises er ulike', async t => {
  // Planlagt ankomst Lysaker 11:49:30. Hver runde: faktisk ankomst, og det tabellen skal vise.
  const cases = [
    ['11:50:10', '11:50', '+1', 'Kom til Lysaker 1 min forsinket'], // 11:49 → 11:50
    ['11:49:55', '11:49', '', 'Kom til Lysaker i rute'],           // samme minutt
    ['11:49:05', '11:49', '', 'Kom til Lysaker i rute'],           // samme minutt
    ['11:48:50', '11:48', '−1', 'Kom til Lysaker 1 min før tiden'], // 11:49 → 11:48
  ];
  for (const [actual, shown, sign, position] of cases) {
    const standing = '<RecordedCall><StopPointRef>LYS</StopPointRef><StopPointName>Lysaker</StopPointName>'
      + `<AimedArrivalTime>2026-06-15T11:49:30+02:00</AimedArrivalTime><ActualArrivalTime>2026-06-15T${actual}+02:00</ActualArrivalTime>`
      + '<AimedDepartureTime>2026-06-15T11:52:00+02:00</AimedDepartureTime><ExpectedDepartureTime>2026-06-15T11:52:00+02:00</ExpectedDepartureTime></RecordedCall>';
    const base = etXml();
    const start = base.indexOf('<EstimatedVehicleJourney>', base.indexOf('<VehicleRef>2150</VehicleRef>') - 600);
    const end = base.indexOf('</EstimatedVehicleJourney>', start);
    const journey = base.slice(start, end).replace(/<RecordedCall>.*?<\/RecordedCall>/, standing);
    const api = {'/api/et': () => [200, 'application/xml', base.slice(0, start) + journey + base.slice(end)]};
    const {page, errors} = await openBoard(t, {api});
    await page.locator('#rows .train-row', {hasText: '2150'}).first().click();
    await page.waitForSelector('#detail-content .route-table');
    const arrival = page.locator('#detail-content .rt-row', {hasText: 'Lysaker'}).locator('.rt-t').first();
    assert.equal((await arrival.locator('.rt-now').innerText()).replace(/\s+/g, ''), shown + sign, actual);
    assert.equal(await page.locator('#detail-content .rt-position').innerText(), position, actual);
    assert.deepEqual(errors, []);
  }
});

test('togvisningen oppdaterer seg selv uten å hoppe, og bare med dagens tog', async t => {
  // 2150 står på Lysaker, og kjører derfra 3 min forsinket mens togvisningen er åpen.
  const call = departure => '<RecordedCall><StopPointRef>LYS</StopPointRef><StopPointName>Lysaker</StopPointName>'
    + '<AimedArrivalTime>2026-06-15T11:49:00+02:00</AimedArrivalTime><ActualArrivalTime>2026-06-15T11:49:00+02:00</ActualArrivalTime>'
    + '<AimedDepartureTime>2026-06-15T11:52:00+02:00</AimedDepartureTime>'
    + (departure ? `<ActualDepartureTime>2026-06-15T${departure}:00+02:00</ActualDepartureTime>` : '<ExpectedDepartureTime>2026-06-15T11:52:00+02:00</ExpectedDepartureTime>')
    + '</RecordedCall>';
  const base = etXml();
  const start = base.indexOf('<EstimatedVehicleJourney>', base.indexOf('<VehicleRef>2150</VehicleRef>') - 600);
  const end = base.indexOf('</EstimatedVehicleJourney>', start);
  const withCall = departure => base.slice(0, start) + base.slice(start, end).replace(/<RecordedCall>.*?<\/RecordedCall>/, call(departure)) + base.slice(end);
  let et = withCall(null), etRequests = 0;
  const api = {'/api/sm': () => [200, 'application/xml', smXml()], '/api/et': () => { etRequests++; return [200, 'application/xml', et]; }};
  const {page, errors} = await openBoard(t, {api, viewport: {width: 390, height: 500}});
  await page.locator('#rows .train-row', {hasText: '2150'}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  // Forklaringen åpnes, og skal stå åpen gjennom oppdateringen.
  await page.locator('#route-legend summary').click();
  const departure = () => page.locator('#detail-content .rt-row', {hasText: 'Lysaker'}).locator('.rt-t').nth(1).innerText();
  assert.equal((await departure()).trim(), '11:52');
  assert.match(await page.locator('#detail-content .rt-position').innerText(), /^Kom til Lysaker i rute$/);
  // Rull ned, og følg med på om «Henter togrute …» noen gang vises.
  const scrollTop = await page.evaluate(() => {
    const dialog = document.getElementById('detail');
    dialog.scrollTop = 120;
    window.sawLoading = false;
    new MutationObserver(() => { if (document.querySelector('#detail-content .detail-loading')) window.sawLoading = true; })
      .observe(document.getElementById('detail-content'), {childList: true, subtree: true});
    return dialog.scrollTop;
  });
  assert.ok(scrollTop > 0);
  et = withCall('11:55');
  const tick = async seconds => {
    await page.clock.setFixedTime(new Date(NOW.getTime() + seconds * 1000));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  // Like etter åpning: ingen ny henting.
  const before = etRequests;
  await tick(2);
  await page.waitForTimeout(300);
  assert.equal(etRequests, before);
  await tick(11);
  // waitForFunction venter ikke mens klokka står stille; spør heller selv.
  for (let i = 0; i < 50 && !/Kjørte fra/.test(await page.locator('#detail-content .rt-position').innerText()); i++) await page.waitForTimeout(100);
  assert.match(await page.locator('#detail-content .rt-position').innerText(), /^Kjørte fra Lysaker 3 min forsinket$/);
  assert.match(await departure(), /11:52\s+11:55\s*\+3/);
  assert.equal(await page.evaluate(() => document.getElementById('detail').scrollTop), scrollTop);
  assert.equal(await page.evaluate(() => window.sawLoading), false);
  assert.equal(await page.locator('#route-legend').evaluate(el => el.open), true);
  // Lukket togvisning oppdateres ikke.
  await page.evaluate(() => document.getElementById('detail').close());
  const closed = etRequests;
  await tick(25);
  await page.waitForTimeout(300);
  assert.equal(etRequests, closed);
  assert.deepEqual(errors, []);
});

test('tavla oppdaterer seg selv uten å laste eller flytte togene man ser på', async t => {
  // 20 tog fra 12:05. De to første forsvinner, og ett blir forsinket, mens man ser på tavla.
  const clock = minutes => `12:${String(minutes).padStart(2, '0')}`;
  const all = Array.from({length: 20}, (_, i) => ({no: String(3000 + i), line: 'L1', origin: 'Spikkestad', destination: 'Lillestrøm',
    aimed: clock(5 + i * 2), platform: String(1 + (i % 4)), started: true}));
  let trains = all;
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api, viewport: {width: 390, height: 600}});
  const rows = page.locator('#rows .train-row');
  await page.waitForFunction(() => document.querySelectorAll('#rows .train-row').length === 20);
  // Rull så tog 3010 står øverst på skjermen.
  const anchor = page.locator('#rows .train-row', {hasText: '3010'});
  await page.evaluate(() => { const row = [...document.querySelectorAll('#rows .train-row')].find(r => r.textContent.includes('3010')); window.scrollBy(0, row.getBoundingClientRect().top - 40); });
  const topBefore = (await anchor.boundingBox()).y;
  await page.evaluate(() => {
    window.sawLoading = false;
    new MutationObserver(() => { if (!document.getElementById('train-loading').hidden) window.sawLoading = true; })
      .observe(document.getElementById('train-loading'), {attributes: true});
  });
  trains = [...all.slice(2, 12), {...all[12], expected: clock(5 + 12 * 2 + 4)}, ...all.slice(13)];
  const tick = async seconds => {
    await page.clock.setFixedTime(new Date(NOW.getTime() + seconds * 1000));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  // Mens fingeren er nede, endres ingenting.
  await page.mouse.move(5, 300);
  await page.mouse.down();
  // SIRI ET mellomlagres 45 s i nettleseren, så gå så langt fram at begge kildene er nye.
  await tick(46);
  await page.waitForTimeout(800);
  assert.equal(await rows.count(), 20);
  await page.mouse.up();
  await page.clock.setFixedTime(new Date(NOW.getTime() + 48 * 1000));
  for (let i = 0; i < 30 && await rows.count() !== 18; i++) await page.waitForTimeout(100);
  assert.equal(await rows.count(), 18);
  assert.equal(await page.locator('#rows .train-row', {hasText: '3000'}).count(), 0);
  assert.match(await page.locator('#rows .train-row', {hasText: '3012'}).locator('.mc-status').innerText(), /\+4 min/);
  // Toget øverst på skjermen står der det sto, selv om to tog over det er borte.
  assert.ok(Math.abs((await anchor.boundingBox()).y - topBefore) < 2, `toget flyttet seg fra ${topBefore} til ${(await anchor.boundingBox()).y}`);
  assert.equal(await page.evaluate(() => window.sawLoading), false);
  assert.ok(await page.locator('#update-notice').count() === 0);
  assert.deepEqual(errors, []);
});

test('ruta bruker våre stedsnavn når Bane NOR skriver et annet', async t => {
  // Som MSK, som Bane NOR kaller «Melhus» ved siden av MEL Melhus.
  const api = {'/api/sm': () => [200, 'application/xml', smXml()],
    '/api/et': () => [200, 'application/xml', etXml().replaceAll('<StopPointName>Lysaker</StopPointName>', '<StopPointName>Lysaker gamle</StopPointName>')]};
  const {page, errors} = await openBoard(t, {api});
  await page.locator('#rows .train-row', {hasText: '2150'}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  assert.match(await page.locator('#route-last-seen').innerText(), /^Lysaker\b/);
  assert.doesNotMatch(await page.locator('#detail-content').innerText(), /Lysaker gamle/);
  assert.deepEqual(errors, []);
});

test('togvisningen og tipsene holder seg innenfor skjermen på en lav telefon', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 560}});
  const inside = async selector => {
    const box = await page.locator(selector).boundingBox();
    return box.y >= 0 && box.y + box.height <= 560;
  };
  await page.locator('#rows .train-row', {hasText: '823'}).first().click();
  await page.waitForSelector('#detail-content .detail-grid');
  assert.ok(await inside('#detail'), 'togvisningen går utenfor skjermen');
  await page.evaluate(() => document.getElementById('detail').close());
  await page.evaluate(() => document.getElementById('tips-dialog').showModal());
  assert.ok(await inside('#tips-dialog'), 'tipsene går utenfor skjermen');
  assert.deepEqual(errors, []);
});

test('vognene fyller bredden i togvisningen, med ett og to sett', async t => {
  // Som tog 1003 ved Oslo S 21. desember: to type 75-sett med tre vogner hver.
  const wagon = (id, number, services = '') => `<tf:Wagon id="${id}" type="BMA75" length="20.8" state="OPEN" commercialNumber="${number}">${services}</tf:Wagon>`;
  const formation = parts => '<Extensions><SiriExtensionsContainer><tf:TrainFormation xmlns:tf="http://www.funkwerk-itk.com/Siri/TrainFormationExport" direction="FROM" stopPoint="218"><tf:Vehicle>'
    + parts.map(cars => `<tf:TrainPart type="MAIN">${cars}</tf:TrainPart>`).join('') + '</tf:Vehicle></tf:TrainFormation></SiriExtensionsContainer></Extensions>';
  const trains = [{...BASE_TRAINS[0], formation: formation([wagon('75142', 1) + wagon('75342', 2, '<tf:Passenger><tf:Service category="wheelchair"/></tf:Passenger>') + wagon('75542', 3)])},
    {...BASE_TRAINS[1], formation: formation([wagon('75142', 1) + wagon('75342', 2) + wagon('75542', 3), wagon('75182', 4) + wagon('75382', 5) + wagon('75582', 6)])}];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  for (const viewport of [{width: 390, height: 844}, {width: 1280, height: 800}]) {
    const {page, errors} = await openBoard(t, {api, viewport});
    for (const [no, sets] of [['2150', 1], ['823', 2]]) {
      await page.locator('#rows .train-row', {hasText: no}).first().click();
      await page.waitForSelector('#formation-toggle');
      // Ord som holdes sammen ligger aldri rett i en flex- eller grid-boks: der
      // ville hver bit få boksens mellomrom («Type 75 ·  1 sett ·  5 vogner»).
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('keep-together')]
        .map(kt => kt.parentElement).filter(el => el.getClientRects().length && /flex|grid/.test(getComputedStyle(el).display))
        .map(el => el.className)), []);
      // Lukket er sammensetningen én tekstlinje, ikke en 42 px høy knapp med luft rundt.
      const closed = await page.evaluate(() => {
        const toggle = document.getElementById('formation-toggle').getBoundingClientRect();
        return {height: toggle.height, gap: document.querySelector('#detail-content .detail-grid').getBoundingClientRect().top - toggle.bottom};
      });
      assert.ok(closed.height <= 30 && closed.gap <= 16, `for mye luft rundt sammensetningen: ${JSON.stringify(closed)}`);
      await page.click('#formation-toggle');
      await page.waitForSelector('#formation-detail:not([hidden]) .formation-car');
      const widths = await page.evaluate(() => ({
        row: document.querySelector('.formation-sets').getBoundingClientRect().width,
        used: [...document.querySelectorAll('.formation-sets > *')].reduce((sum, el) => sum + el.getBoundingClientRect().width, 0),
        car: Math.min(...[...document.querySelectorAll('.formation-car')].map(el => el.getBoundingClientRect().width)),
      }));
      assert.equal(await page.locator('.formation-set').count(), sets);
      // Kjøreretningen står på egen linje over vognene, tegnforklaringen under.
      assert.equal((await page.locator('.formation-direction').innerText()).trim(), 'Kjøreretning ikke oppgitt');
      const [direction, strip] = await Promise.all(['.formation-direction', '.formation-sets'].map(selector => page.locator(selector).boundingBox()));
      assert.ok(direction.y + direction.height <= strip.y + 1, 'kjøreretningen står over vognene');
      if (no === '2150') {
        assert.doesNotMatch(await page.locator('.formation-legend').innerText(), /Kjøreretning/);
        assert.ok((await page.locator('.formation-legend').boundingBox()).y >= strip.y + strip.height - 1, 'tegnforklaringen står under vognene');
      }
      assert.ok(widths.used > widths.row - 2, `${viewport.width}px, tog ${no}: vognene fyller ${widths.used} av ${widths.row} px`);
      assert.ok(widths.car > 30, `${viewport.width}px, tog ${no}: smaleste vogn er ${widths.car} px`);
      await page.evaluate(() => document.getElementById('detail').close());
    }
    assert.deepEqual(errors, []);
  }
});

test('visningsvalg gir farge på hele raden og svart skrift på PC', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 1280, height: 800}});
  const delayed = page.locator('#rows .train-row', {hasText: '823'});
  const status = delayed.locator('.status-cell .mc-st');
  const color = locator => locator.evaluate(el => getComputedStyle(el).color);
  // Radene har en kort fargeovergang og tegnes på nytt ved ny skjermbredde, så
  // hent raden på nytt til bakgrunnen er ferdig byttet.
  const background = async expected => {
    let value = '';
    for (let tries = 0; tries < 80 && value !== expected; tries++) {
      if (tries) await page.waitForTimeout(25);
      value = await delayed.evaluate(el => getComputedStyle(el).backgroundColor);
    }
    return value;
  };
  assert.equal(await color(status), 'rgb(138, 98, 0)');
  // Visningsvalg står på samme linje som Begge/Ankomst/Avgang.
  const [mode, pill] = await Promise.all([page.locator('.board-mode').boundingBox(), page.locator('#view-options-toggle').boundingBox()]);
  assert.ok(Math.abs(mode.y - pill.y) < 2 && pill.x > mode.x + mode.width);
  assert.ok(await page.locator('#view-options-panel').isHidden());
  await page.click('#view-options-toggle');
  assert.ok(await page.locator('#view-options-panel').isVisible());
  await page.locator('label', {has: page.locator('#row-colors')}).click();
  assert.equal(await background('rgb(255, 245, 210)'), 'rgb(255, 245, 210)');
  assert.equal(await color(status), 'rgb(23, 32, 42)');
  await page.mouse.click(5, 5);
  assert.ok(await page.locator('#view-options-panel').isHidden());
  await page.reload();
  await page.fill('#station-search', 'Oslo S');
  await page.locator('.suggestion').first().click();
  await page.waitForSelector('#rows .train-row');
  assert.equal(await background('rgb(255, 245, 210)'), 'rgb(255, 245, 210)');
  // Mobilen har ikke Visningsvalg, og radene er uten farge selv om valget er på.
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.locator('#view-options-toggle').isHidden());
  assert.equal(await background('rgb(255, 255, 255)'), 'rgb(255, 255, 255)');
  assert.equal(await color(delayed.locator('.mc-status .mc-st')), 'rgb(138, 98, 0)');
  assert.deepEqual(errors, []);
});

test('liten telefon i landskap får samme visning som PC', async t => {
  const trains = [{...BASE_TRAINS[0], arrival: '12:08'}, BASE_TRAINS[1], BASE_TRAINS[2]];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api, viewport: {width: 667, height: 375}});
  assert.deepEqual(await page.locator('#table-panel thead th').allTextContents(), ['Ankomst', 'Avgang', 'Tog', 'Status', 'Spor']);
  assert.equal(await page.locator('#rows .train-row').count(), 3);
  assert.ok(await page.locator('#view-options-toggle').isVisible());
  assert.equal((await page.locator('#date-display').innerText()).trim(), 'Man. 15. juni');
  // Lave rader i landskap, så flere tog får plass: ruta og tognummeret på samme linje.
  await page.setViewportSize({width: 844, height: 390});
  const heights = await page.$$eval('#rows .train-row', rows => rows.map(row => row.getBoundingClientRect().height));
  assert.ok(heights.every(height => height <= 44), `radene er for høye i landskap: ${heights.join(', ')}`);
  const train = page.locator('#rows .train-row', {hasText: '2150'}).locator('.train-cell');
  const [route, number, info] = await Promise.all(['.tr-route', '.tr-no', '.tr-info'].map(selector => train.locator(selector).boundingBox()));
  assert.ok(Math.abs(route.y - number.y) < 4 && Math.abs(route.y - info.y) < 4, 'ruta og tognummeret står ikke på samme linje');
  // Tognummeret først, så ruta, og selskap og linje til høyre: på samme sted i hver rad.
  assert.ok(number.x < route.x && route.x + route.width <= info.x + 1);
  const columns = await page.$$eval('#rows .train-row .train-cell', cells => cells.map(cell =>
    ['.tr-no', '.tr-route', '.tr-info'].map(selector => Math.round(cell.querySelector(selector).getBoundingClientRect()[selector === '.tr-info' ? 'right' : 'left']))));
  for (const index of [0, 1, 2]) assert.equal(new Set(columns.map(row => row[index])).size, 1, `kolonne ${index} står ikke likt: ${JSON.stringify(columns)}`);
  // Smale tids- og sporkolonner med korte overskrifter; plassen går til togruta.
  const widths = await page.$$eval('#table-panel thead th', heads => heads.map(head => head.getBoundingClientRect().width));
  assert.ok(widths[0] <= 72 && widths[1] <= 72 && widths.at(-1) <= 52, `kolonnene er for brede: ${widths.join(', ')}`);
  assert.deepEqual(await page.locator('#table-panel thead th').allTextContents(), ['Ankomst', 'Avgang', 'Tog', 'Status', 'Spor']);
  assert.equal(await page.locator('#table-panel thead th').first().evaluate(head => getComputedStyle(head, '::before').content), '"Ank." / ""');
  // Forsinket: ny tid, og den planlagte overstreket under, uten ordet «Planlagt».
  const planned = page.locator('#rows .train-row', {hasText: '823'}).locator('.planned-clock').first();
  assert.match(await planned.evaluate(el => getComputedStyle(el).textDecorationLine), /line-through/);
  assert.equal(await planned.textContent(), '12:20');
  await page.setViewportSize({width: 667, height: 375});
  // Snudd til stående blir det mobilkort igjen.
  await page.setViewportSize({width: 375, height: 667});
  await page.waitForFunction(() => document.querySelectorAll('#rows .train-row').length === 4);
  assert.ok(await page.locator('#view-options-toggle').isHidden());
  assert.equal((await page.locator('#date-display').innerText()).trim(), 'Mandag 15. juni 2026');
  assert.deepEqual(errors, []);
});

test('ankomster før «Fra» skjules på mobil når toget har avgangskort, og prognosen for ankomsten står i parraden', async t => {
  const trains = [
    // Ikke startet: kommer inn 5 min sent, men avgangen 12:25 er i rute.
    {no: '61', line: 'F4', origin: 'Oslo S', destination: 'Bergen', arrival: '12:06', arrivalExpected: '12:11', aimed: '12:25', platform: '15', started: false},
    // Ikke startet: kom inn før «Fra» og venter på avgang 12:15.
    {no: '80063', origin: 'Oslo S', destination: 'Bergen', arrival: '11:50', aimed: '12:15', platform: '16', started: false},
    // Startet, kom inn 11:52 og står og venter på avgang 12:05.
    {no: '2716', line: 'L2', origin: 'Ski', destination: 'Stabekk', arrival: '11:52', aimed: '12:05', platform: '8', started: true},
    {...BASE_TRAINS[0], arrival: '12:08'},
  ];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api, viewport: {width: 844, height: 390}});
  const row = no => page.locator('#rows .train-row', {hasText: no});
  await row('61').waitFor();
  // Landskap: ankomst og avgang på én rad. Avgangen er i rute, men ankomsten har en prognose.
  assert.deepEqual(await row('61').locator('.time-cell').allInnerTexts(), ['12:06', '12:25']);
  const status = (await row('61').locator('.status-cell').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(status, 'Planlagt Prognose ankomst +5 min');
  assert.deepEqual(await row('80063').locator('.time-cell').allInnerTexts(), ['11:50', '12:15']);
  assert.deepEqual(await row('2716').locator('.time-cell').allInnerTexts(), ['11:52', '12:05']);
  // Stående: bare avgangskortet for togene som allerede har kommet inn.
  await page.setViewportSize({width: 390, height: 844});
  await page.waitForFunction(() => document.querySelectorAll('#rows .train-row').length === 6);
  const events = async no => (await row(no).locator('.mc-time small').allInnerTexts()).map(text => text.trim());
  assert.deepEqual(await events('80063'), ['Avgang']);
  assert.deepEqual(await events('2716'), ['Avgang']);
  assert.deepEqual(await events('2150'), ['Ankomst', 'Avgang']);
  assert.deepEqual(await events('61'), ['Ankomst', 'Avgang']);
  assert.match(await row('61').first().locator('.mc-status').innerText(), /Prognose \+5 min/);
  assert.deepEqual(errors, []);
});

test('Verktøykassa folder ut lenkene på startsiden og lukkes igjen', async t => {
  const {server, url} = await startServer();
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();
  t.after(async () => { await context.close(); server.close(); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  // Stripen som holder iOS' uskarpe kant borte i hjemskjerm-appen: fast, full
  // bredde, ugjennomsiktig, og null høy utenfor appen.
  assert.deepEqual(await page.$eval('.status-bar-fill', el => {
    const style = getComputedStyle(el);
    return {position: style.position, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height, opaque: !/rgba\(.*, 0(\.\d+)?\)$/.test(style.backgroundColor)};
  }), {position: 'fixed', width: 390, height: 0, opaque: true});
  await page.click('#menu-toggle');
  assert.equal(await page.locator('#menu-toggle').getAttribute('aria-expanded'), 'true');
  const names = await page.locator('#site-menu-panel [role=menuitem] strong').allInnerTexts();
  assert.deepEqual(names, ['Finn rutegrafer', 'Togkart', 'OpenRailwayMap', 'ORV', 'Strekningsoversikt', 'Trasé', 'Dibas', 'Digital PATS', 'Målevognsbilder', 'FIDO']);
  // Lista ligger i siden: den kan rulles, og «Slik bruker du» står under den.
  assert.equal(await page.evaluate(() => document.body.classList.contains('scroll-locked')), false);
  const [panel, tips] = await page.evaluate(() => ['site-menu-panel', 'tips-open'].map(id => document.getElementById(id).getBoundingClientRect().top));
  assert.ok(panel < tips, 'lista folder seg ut over tips-knappen');
  // Trykk på knappen igjen lukker, og Escape lukker også.
  await page.click('#menu-toggle');
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  await page.click('#menu-toggle');
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  assert.equal(await page.locator('#menu-toggle').getAttribute('aria-expanded'), 'false');
  // Togkart åpnes fra verktøykassa, og Lukk tar deg tilbake.
  await page.click('#menu-toggle');
  await page.route('**/togkart.banenor.no/**', route => route.fulfill({status: 200, contentType: 'text/html', body: ''}));
  await page.click('#open-train-map');
  assert.ok(await page.locator('#train-map-view').isVisible());
  await page.click('#close-train-map');
  assert.ok(await page.locator('#overview-view').isVisible());
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  assert.deepEqual(errors, []);
});

test('Verktøykassa står i toppen når en tavle er åpen, med uskarp bakgrunn', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 600}});
  assert.ok(await page.locator('#toolbox-top').isVisible());
  // Ordet vises når skrifttypen gir plass til det (egen test lenger ned).
  assert.equal((await page.locator('#toolbox-top').textContent()).trim(), 'Verktøykassa');
  await page.evaluate(() => scrollTo(0, 120));
  const before = await page.evaluate(() => scrollY);
  await page.evaluate(() => document.getElementById('toolbox-top').click());
  assert.ok(await page.locator('#site-menu-panel').isVisible());
  assert.ok(await page.locator('#site-menu-backdrop').isVisible());
  assert.equal(await page.locator('#toolbox-top').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.body.classList.contains('scroll-locked')), true, 'siden bak står stille');
  assert.equal(await page.locator('#site-menu-panel [role=menuitem]').count(), 10);
  // Trykk nederst på siden, utenfor lista.
  await page.mouse.click(195, 590);
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  assert.ok(await page.locator('#site-menu-backdrop').isHidden());
  assert.equal(await page.evaluate(() => scrollY), before);
  // Finn rutegrafer åpnes rett fra tavla.
  await page.evaluate(() => document.getElementById('toolbox-top').click());
  await page.click('#graphs-open');
  await page.waitForSelector('#graphs-dialog[open]');
  assert.ok(await page.locator('#site-menu-panel').isHidden());
  await page.click('#graphs-close');
  // Smal telefon: bare symbolet, med navnet for skjermlesere.
  await page.setViewportSize({width: 320, height: 600});
  const box = await page.locator('#toolbox-top').boundingBox();
  assert.ok(box.x + box.width <= 320, 'knappen får plass i toppen');
  assert.equal(await page.locator('#toolbox-top').getAttribute('aria-label'), 'Verktøykassa');
  // Tilbake til startsiden: knappen i toppen forsvinner, og lista ligger under knappen der.
  await page.click('.brand-link');
  await page.waitForSelector('#welcome:not([hidden])');
  assert.ok(await page.locator('#header-toolbox').isHidden());
  await page.click('#menu-toggle');
  assert.ok(await page.evaluate(() => Boolean(document.getElementById('site-menu-panel').closest('.toolbox'))));
  assert.deepEqual(errors, []);
});

test('på mobil i stående visning lukkes togvisningen fra pillen nederst i midten', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 600}});
  await page.locator('#rows .train-row', {hasText: '823'}).click();
  await page.waitForSelector('#detail[open] .detail-head');
  assert.ok(await page.locator('#close-detail').isHidden(), 'Lukk øverst skal være borte på mobil i stående visning');
  const pill = page.locator('#close-detail-pill');
  await page.waitForFunction(() => document.getElementById('close-detail-pill').classList.contains('shown'));
  const box = await pill.boundingBox(), dialog = await page.locator('#detail').boundingBox();
  assert.ok(Math.abs((box.x + box.width / 2) - (dialog.x + dialog.width / 2)) < 2, 'pillen skal stå midt i togvisningen');
  assert.ok(dialog.y + dialog.height - (box.y + box.height) < 40, 'pillen skal stå nederst');
  assert.equal(await pill.innerText(), 'Lukk');
  await pill.click();
  assert.equal(await page.locator('#detail').getAttribute('open'), null);
  // Lukke-hendelsen kommer etter klikket, så pillen skjules et øyeblikk senere.
  await page.waitForFunction(() => !document.getElementById('close-detail-pill').classList.contains('shown'), null, {timeout: 2000});
  assert.deepEqual(errors, []);
});

test('på større skjerm står Lukk på høyde med Oppdater, og pillen kommer når man har rullet ned', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 1000, height: 420}});
  await page.locator('#rows .train-row', {hasText: '823'}).click();
  await page.waitForSelector('#detail[open] .detail-head');
  const close = await page.locator('#close-detail').boundingBox();
  const refresh = await page.locator('#detail-refresh').boundingBox();
  assert.equal(await page.locator('#close-detail').innerText(), 'Lukk');
  assert.ok(Math.abs(close.y - refresh.y) < 1, `Lukk (${close.y}) og Oppdater (${refresh.y}) skal stå på samme høyde`);
  assert.ok(Math.abs(close.height - refresh.height) < 1);
  assert.ok(close.x > refresh.x + refresh.width, 'Lukk skal stå til høyre for Oppdater uten å overlappe');
  const pill = page.locator('#close-detail-pill');
  assert.equal(await pill.evaluate(el => el.classList.contains('shown')), false);
  await page.locator('#detail').evaluate(el => el.scrollTo(0, el.scrollHeight));
  await page.waitForFunction(() => document.getElementById('close-detail-pill').classList.contains('shown'));
  await pill.click();
  assert.equal(await page.locator('#detail').getAttribute('open'), null);
  await page.waitForFunction(() => !document.getElementById('close-detail-pill').classList.contains('shown'), null, {timeout: 2000});
  assert.deepEqual(errors, []);
});

test('startsiden forklarer siden i tekst uten kort, med tips-knapp under og OBS etter den', async t => {
  const {server, url} = await startServer();
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();
  t.after(async () => { await context.close(); server.close(); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  assert.equal(await page.locator('#welcome .kicker').count(), 0, '«Kom i gang» skal være borte');
  const order = await page.evaluate(() => {
    const note = document.querySelector('.welcome-copy'), tips = document.getElementById('tips-open'), obs = document.querySelector('.welcome-warning');
    return [note.compareDocumentPosition(tips) & Node.DOCUMENT_POSITION_FOLLOWING, tips.compareDocumentPosition(obs) & Node.DOCUMENT_POSITION_FOLLOWING];
  });
  assert.ok(order[0] && order[1], 'rekkefølgen skal være teksten, tips-knappen, OBS');
  assert.equal(await page.locator('.welcome-feature').count(), 0, 'de fire kortene skal være borte');
  const intro = await page.locator('.welcome-copy').innerText();
  for (const part of [/Sanntid, ruteplan og togkart fra Bane NOR/, /tolker vi rutegrafene/, /sted eller tognummer/, /Min posisjon/, /Trykk på et tog/]) assert.match(intro, part);
  await page.click('#tips-open');
  await page.waitForSelector('#tips-dialog[open]');
  assert.match(await page.locator('#tips-dialog').innerText(), /Legg til på Hjem-skjerm/);
  assert.ok(await page.locator('#tips-dialog img[src="/tips/mobil-liggende.png"]').count());
  await page.click('#tips-close');
  assert.equal(await page.locator('#tips-dialog').getAttribute('open'), null);
  assert.deepEqual(errors, []);
});

test('Finn rutegrafer: alle rutegrafene, søk på stasjon, åpne og last ned fra Bane NOR', async t => {
  const asked = [];
  const {server, url} = await startServer({
    '/api/daily-graph-lines': req => {
      const location = new URL(req.url, 'http://x').searchParams.get('location');
      asked.push(location);
      return [200, 'application/json', JSON.stringify({location, lines: location === 'LLS' ? [1, 7, 21] : []})];
    },
  });
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();
  t.after(async () => { await context.close(); server.close(); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  // «Verktøykassa» står over «Slik bruker du Togoversikt», like stor som den.
  const [toolbox, tips] = await page.evaluate(() => ['menu-toggle', 'tips-open'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect();
    return {bottom: r.bottom, top: r.top, height: Math.round(r.height), width: Math.round(r.width)};
  }));
  assert.ok(toolbox.bottom <= tips.top, 'Verktøykassa skal stå over tips-knappen');
  assert.equal(toolbox.height, tips.height);
  assert.equal(toolbox.width, tips.width);
  assert.equal(await page.locator('#menu-toggle strong').innerText(), 'Verktøykassa');
  assert.equal(await page.locator('#menu-toggle small').innerText(), 'Rutegrafer, togkart, regelverk og jobbverktøy');
  // På startsiden står verktøykassa bare her, ikke i toppen. Ingen lenke til Bane NORs rutegrafside.
  assert.ok(await page.locator('#toolbox-top').isHidden());
  assert.equal(await page.locator('a[href*="daglige-rutegrafer"]').count(), 0);

  assert.ok(await page.locator('#graphs-open').isHidden(), 'Finn rutegrafer ligger i verktøykassa');
  await page.click('#menu-toggle');
  assert.equal(await page.locator('#site-menu-panel [role=menuitem] strong').first().innerText(), 'Finn rutegrafer');
  await page.click('#graphs-open');
  assert.ok(await page.locator('#site-menu-panel').isHidden(), 'verktøykassa lukkes når rutegrafene åpnes');
  await page.waitForSelector('#graphs-dialog[open]');
  assert.match(await page.locator('.graphs-source').innerText(), /direkte fra Bane NOR/);
  assert.equal(await page.locator('.graphs-item').count(), 25);
  assert.equal(await page.locator('#graphs-summary').innerText(), 'Alle 25 rutegrafer');
  assert.equal(await page.locator('#graphs-date-label').innerText(), 'I dag, mandag 15. juni');
  const first = page.locator('.graphs-item').first();
  assert.equal(await first.locator('.graphs-no').innerText(), '1');
  assert.equal(await first.locator('.graphs-name').innerText(), 'Lillestrøm – Charlottenberg');
  assert.equal(await first.locator('.graphs-open-link').getAttribute('href'), `/api/daily-graph-pdf?date=${DATE}&line=1`);
  assert.equal(await first.locator('.graphs-open-link').getAttribute('target'), '_blank');
  assert.equal(await first.locator('.graphs-download-link').getAttribute('href'), `/api/daily-graph-pdf?date=${DATE}&line=1&download=1`);
  assert.equal(await first.locator('.graphs-download-link').getAttribute('download'), `rutegraf-1-${DATE}.pdf`);
  // Hele strekningen står på én linje på alle telefoner, og ingenting går ut av vinduet.
  for (const width of [320, 360, 390, 430, 1280]) {
    await page.setViewportSize({width, height: 740});
    await page.waitForTimeout(50);
    const names = await page.$$eval('.graphs-name', els => els.map(el => ({
      name: el.textContent, fits: el.scrollWidth <= el.clientWidth + 0.5, lines: el.getClientRects().length, size: parseFloat(getComputedStyle(el).fontSize)})));
    for (const name of names) {
      assert.ok(name.fits && name.lines === 1, `«${name.name}» står ikke på én linje (${width} px)`);
      assert.ok(name.size >= 9.5,`«${name.name}» har for liten skrift (${width} px)`);
    }
    assert.ok(await page.$$eval('.graphs-item', rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1)), `en rad går ut av vinduet (${width} px)`);
  }
  assert.equal(await page.locator('.graphs-name').nth(21).getAttribute('title'), 'Kongsberg skifteområde IV og Hønefoss skifteområde VII');
  await page.setViewportSize({width: 360, height: 740});

  // Dato: dagen etter og dagen før, og et dato valgt i kalenderen.
  await page.click('#graphs-date-next');
  assert.equal(await page.locator('#graphs-date-label').innerText(), 'I morgen, tirsdag 16. juni');
  assert.equal(await first.locator('.graphs-open-link').getAttribute('href'), '/api/daily-graph-pdf?date=2026-06-16&line=1');
  assert.equal(await first.locator('.graphs-download-link').getAttribute('download'), 'rutegraf-1-2026-06-16.pdf');
  await page.click('#graphs-date-prev');
  await page.click('#graphs-date-prev');
  assert.equal(await page.locator('#graphs-date-label').innerText(), 'I går, søndag 14. juni');
  await page.fill('#graphs-date', '2026-06-01');
  assert.equal(await page.locator('#graphs-date-label').innerText(), 'Mandag 1. juni');
  assert.equal(await first.locator('.graphs-open-link').getAttribute('href'), '/api/daily-graph-pdf?date=2026-06-01&line=1');
  // Bane NOR har rutegrafene en måned bakover og to uker framover.
  assert.equal(await page.getAttribute('#graphs-date', 'min'), '2026-05-15');
  assert.equal(await page.getAttribute('#graphs-date', 'max'), '2026-06-29');
  await page.fill('#graphs-date', '2026-06-29');
  assert.ok(await page.locator('#graphs-date-next').isDisabled(), 'ikke lenger fram enn to uker');
  await page.fill('#graphs-date', '2026-07-30');
  assert.equal(await page.inputValue('#graphs-date'), '2026-06-29', 'en dato utenfor grensene blir ikke valgt');
  await page.fill('#graphs-search', 'Lillest');
  await page.waitForSelector('#graphs-suggestions .suggestion');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.graphs-item').length === 3);
  assert.deepEqual(await page.locator('.graphs-no').allInnerTexts(), ['1', '7', '21']);
  assert.equal(await page.locator('#graphs-summary').innerText(), '3 rutegrafer for strekningene Lillestrøm ligger på');
  assert.match(await page.locator('.graphs-open-link').first().getAttribute('href'), /date=2026-06-29&line=1$/, 'datoen gjelder også etter søket');
  assert.deepEqual(asked, ['LLS']);
  await page.click('#graphs-search-clear');
  assert.equal(await page.locator('.graphs-item').count(), 25, '× viser alle igjen');
  await page.fill('#graphs-search', 'Rei');
  await page.waitForSelector('#graphs-suggestions .suggestion');
  await page.locator('#graphs-suggestions .suggestion').first().dispatchEvent('mousedown');
  await page.waitForFunction(() => /Fant ingen rutegrafer/.test(document.getElementById('graphs-summary').textContent));
  assert.equal(await page.locator('.graphs-item').count(), 0);
  await page.click('#graphs-close');
  assert.equal(await page.locator('#graphs-dialog').getAttribute('open'), null);
  // Åpnes på nytt med alle rutegrafene og datoen på tavla.
  await page.click('#menu-toggle');
  await page.click('#graphs-open');
  assert.equal(await page.locator('.graphs-item').count(), 25);
  assert.equal(await page.locator('#graphs-date-label').innerText(), 'I dag, mandag 15. juni');
  assert.equal(await page.inputValue('#graphs-search'), '');
  assert.deepEqual(errors, []);
});

test('Last ned: PDF-fil på PC, delingsmenyen med PDF-en på iPhone, og tips om å dra tilbake', async t => {
  const pdf = '%PDF-1.4 rutegraf';
  const {server, url} = await startServer({
    '/api/daily-graph-pdf': req => {
      const download = new URL(req.url, 'http://x').searchParams.get('download') === '1';
      return [200, 'application/pdf', pdf, {'content-disposition': `${download ? 'attachment' : 'inline'}; filename="rutegraf-1-${DATE}.pdf"`}];
    },
  });
  t.after(() => server.close());
  const errors = [];
  // PC: lenken laster ned filen, og tipset om å dra tilbake vises ikke.
  const desktop = await browser.newContext({viewport: {width: 1280, height: 860}, acceptDownloads: true});
  const page = await desktop.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  await page.click('#menu-toggle');
  await page.click('#graphs-open');
  assert.equal(await page.locator('.graphs-source-dot').count(), 0, 'ingen grønn prikk');
  assert.ok(!(await page.locator('.graphs-back-tip').isVisible()), 'tipset om å dra tilbake er bare for telefon');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('.graphs-download-link').first().click()]);
  assert.equal(download.suggestedFilename(), `rutegraf-1-${DATE}.pdf`);
  await desktop.close();
  // iPhone: delingsmenyen åpnes med PDF-en som fil, så den kan arkiveres i Filer.
  const phone = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'});
  await phone.addInitScript(() => {
    window.__shared = [];
    navigator.canShare = data => Boolean(data?.files?.length);
    navigator.share = async data => { const file = data.files[0]; window.__shared.push({name: file.name, type: file.type, text: await file.text()}); };
  });
  const mobile = await phone.newPage();
  mobile.on('pageerror', error => errors.push(error.message));
  await mobile.clock.setFixedTime(NOW);
  await mobile.goto(url);
  await mobile.click('#menu-toggle');
  await mobile.click('#graphs-open');
  assert.equal(await mobile.locator('.graphs-back-tip').innerText(), 'Har du åpnet en rutegraf i appen og mangler tilbakeknappen? Dra fra venstre kant mot høyre for å komme tilbake.');
  assert.ok(await mobile.evaluate(() => document.querySelector('.graphs-source').nextElementSibling.classList.contains('graphs-back-tip')), 'tipset står rett under den grønne boksen');
  await mobile.locator('.graphs-download-link').first().click();
  await mobile.waitForFunction(() => window.__shared.length === 1);
  assert.deepEqual(await mobile.evaluate(() => window.__shared[0]), {name: `rutegraf-1-${DATE}.pdf`, type: 'application/pdf', text: pdf});
  assert.equal(mobile.url(), url + '/', 'siden blir stående');
  assert.equal(await mobile.locator('.graphs-download-link').first().innerText(), 'Last ned');
  await phone.close();
  assert.deepEqual(errors, []);
});

test('Støtt siden og Foreslå endringer ligger like store under tips-knappen', async t => {
  const {server, url} = await startServer();
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();
  t.after(async () => { await context.close(); server.close(); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const boxes = await page.evaluate(() => ['tips-open', 'support-open', 'feedback-link'].map(id => {
    const r = document.getElementById(id).getBoundingClientRect();
    return {top: r.top, bottom: r.bottom, width: r.width, height: r.height};
  }));
  const [tips, support, feedback] = boxes;
  assert.ok(support.top >= tips.bottom && feedback.top >= tips.bottom, 'knappene skal ligge under tips-knappen');
  assert.equal(Math.round(support.top), Math.round(feedback.top), 'knappene skal ligge ved siden av hverandre');
  assert.equal(Math.round(support.width), Math.round(feedback.width));
  assert.equal(Math.round(support.height), Math.round(feedback.height));
  const weights = await page.evaluate(() => ['#support-open', '#feedback-link'].map(sel => [...document.querySelectorAll(sel + ' strong, ' + sel + ' small')].map(el => getComputedStyle(el).fontWeight).join('/')));
  assert.equal(weights[0], weights[1], 'teksten i knappene skal ha samme tykkelse');
  assert.equal(await page.getAttribute('#feedback-link', 'href'), 'mailto:johnasthorn@gmail.com?subject=FORSLAG%20TOGOVERSIKT');
  const lines = await page.evaluate(() => [...document.querySelectorAll('.welcome-actions strong, .welcome-actions small')].map(e => e.getClientRects().length));
  assert.deepEqual(lines, [1, 1, 1, 1], 'tittel og undertekst på én linje hver');
  const obsAfter = await page.evaluate(() => document.querySelector('.welcome-actions').compareDocumentPosition(document.querySelector('.welcome-warning')) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(obsAfter, 'OBS skal stå under knappene');
  await page.click('#support-open');
  await page.waitForSelector('#support-dialog[open]');
  const supportText = await page.locator('#support-dialog').innerText();
  assert.match(supportText, /Gratis og uten reklame/);
  assert.match(supportText, /helt frivillig/);
  assert.equal((supportText.match(/frivillig/gi) || []).length, 1, '«frivillig» bare én gang');
  assert.match(supportText, /Apple Pay/);
  assert.match(supportText, /1, 5 eller 10 euro\. Du kan også skrive inn et valgfritt beløp/);
  assert.match(await page.locator('#feedback-link').innerText(), /Send meg en e.post/);
  assert.equal(await page.getAttribute('#support-kofi', 'href'), 'https://ko-fi.com/johnasthorn');
  assert.equal(await page.getAttribute('#support-kofi', 'target'), '_blank');
  assert.equal(page.url(), url + '/', 'Støtt siden skal åpne et vindu, ikke gå til Ko-fi');
  await page.click('#support-close');
  assert.equal(await page.locator('#support-dialog').getAttribute('open'), null);
  assert.deepEqual(errors, []);
});

test('«Vis alt» i filteret slår på alle togtyper og spor, og «Ferdig» er blå', async t => {
  const {page, errors} = await openBoard(t);
  await page.click('#filter-open');
  await page.waitForSelector('#filter-dialog[open]');
  await page.locator('[data-filter-track]').first().uncheck();
  await page.locator('[data-filter-category]').first().uncheck();
  assert.match(await page.locator('#filter-summary').innerText(), /2 filtere aktiv/);
  assert.equal((await page.locator('#filter-reset').innerText()).trim(), 'Vis alt');
  await page.click('#filter-reset');
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('[data-filter-track],[data-filter-category]')].every(input => input.checked)));
  assert.equal(await page.locator('#filter-summary').innerText(), 'Alle tog og spor');
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('filter-done')).backgroundColor), 'rgb(40, 102, 169)');
  await page.click('#filter-done');
  assert.equal(await page.locator('#filter-dialog').getAttribute('open'), null);
  assert.deepEqual(errors, []);
});

test('«Fjern alle valg» gjør det lett å vise bare én togtype i ett spor', async t => {
  const {page, errors} = await openBoard(t);
  await page.click('#filter-open');
  await page.waitForSelector('#filter-dialog[open]');
  await page.click('#filter-categories-toggle');
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('[data-filter-category]')].every(input => !input.checked)));
  assert.equal(await page.locator('#filter-categories-toggle').innerText(), 'Velg alle');
  await page.click('#filter-tracks-toggle');
  await page.locator('[data-filter-category="Persontog"]').check();
  const track = await page.locator('[data-filter-track]').first().getAttribute('data-filter-track');
  await page.locator(`[data-filter-track="${track}"]`).check();
  assert.equal(await page.locator('#filter-categories-toggle').innerText(), 'Fjern alle valg');
  await page.click('#filter-done');
  const shown = await page.locator('#rows .train-row').count();
  assert.ok(shown > 0 && shown < BASE_TRAINS.length, 'bare tog i det ene sporet skal vises');
  await page.click('#filter-open');
  await page.click('#filter-categories-toggle');
  await page.click('#filter-categories-toggle');
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('[data-filter-category]')].every(input => input.checked)), '«Velg alle» slår alle på igjen');
  assert.deepEqual(errors, []);
});

test('kalenderen stopper ved arkivets grense', async t => {
  const dates = Array.from({length: 15}, (_, index) => `2026-06-${String(index + 1).padStart(2, '0')}`);
  const {page, errors} = await openBoard(t, {api: {'/api/archive-days': () => [200, 'application/json', JSON.stringify({dates})]}});
  await page.click('#date-display');
  await page.waitForSelector('#value-picker[open]');
  await page.click('#cal-prev');
  assert.equal(await page.locator('.calendar-day[data-date="2026-05-15"]').isDisabled(), true, 'eldre enn 31 dager er grået ut');
  assert.equal(await page.locator('.calendar-day[data-date="2026-05-16"]').isDisabled(), false);
  assert.equal(await page.locator('#cal-prev').isDisabled(), true, 'ingen grunn til å bla lenger tilbake');
  await page.click('.calendar-day[data-date="2026-05-20"]');
  await page.waitForSelector('#data-warning:not([hidden])');
  assert.match(await page.locator('#data-warning').innerText(), /Ingen faktiske tider er lagret for denne datoen/);
  assert.deepEqual(errors, []);
});

test('filter og velgere har Lukk-knapp', async t => {
  const {page, errors} = await openBoard(t);
  await page.click('#filter-open');
  assert.equal(await page.locator('#filter-close').innerText(), 'Lukk');
  await page.click('#filter-close');
  assert.equal(await page.locator('#filter-dialog').getAttribute('open'), null);
  assert.equal((await page.locator('#picker-close').textContent()).trim(), 'Lukk');
  assert.deepEqual(errors, []);
});

test('åpner togdetaljer og lukker dem igjen', async t => {
  const {page, errors} = await openBoard(t);
  await page.locator('#rows .train-row', {hasText: '823'}).click();
  await page.waitForSelector('#detail[open] .detail-head');
  assert.match(await page.locator('.detail-head h2').innerText(), /Tog 823/);
  await page.click('#close-detail-pill');
  assert.equal(await page.locator('#detail').getAttribute('open'), null);
  // Et trykket tog skal ikke bli stående med fokusramme etter lukking.
  await page.waitForFunction(() => !document.activeElement?.classList.contains('train-row'), null, {timeout: 2000});
  assert.deepEqual(errors, []);
});

test('togdetaljer åpnet med tastaturet gir fokus tilbake til toget', async t => {
  const {page, errors} = await openBoard(t);
  const row = page.locator('#rows .train-row', {hasText: '823'});
  await row.focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('#detail[open] .detail-head');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#detail').getAttribute('open'), null);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.id), await row.getAttribute('data-id'));
  assert.deepEqual(errors, []);
});

test('siden bak togdetaljene står stille når man sveiper i dialogen', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 420}});
  const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  assert.ok(maxScroll > 150, 'siden må kunne rulles for at testen skal gi mening');
  const row = page.locator('#rows .train-row', {hasText: '823'});
  await row.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => scrollY);
  await row.click();
  await page.waitForSelector('#detail[open] .detail-head');
  assert.equal(await page.evaluate(() => document.body.classList.contains('scroll-locked')), true);
  const box = await page.locator('#detail').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 20);
  await page.mouse.wheel(0, 600);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.body.style.top), `-${before}px`);
  await page.click('#close-detail-pill');
  assert.equal(await page.evaluate(() => document.body.classList.contains('scroll-locked')), false);
  assert.equal(await page.evaluate(() => scrollY), before);
  assert.deepEqual(errors, []);
});

test('valg av ny stasjon lukker tastaturet og starter øverst på siden', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 500}});
  await page.evaluate(() => scrollTo(0, 40));
  await page.fill('#station-search', 'Oslo S');
  await page.locator('.suggestion').first().click();
  await page.waitForSelector('#table-panel:not([hidden])');
  assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'station-search');
  assert.equal(await page.evaluate(() => scrollY), 0);
  assert.deepEqual(errors, []);
});

test('søkefeltet er et søkefelt uten autoutfylling, og Søk lukker bare tastaturet', async t => {
  const {page, errors} = await openBoard(t);
  const input = page.locator('#station-search');
  assert.equal(await input.getAttribute('type'), 'search');
  assert.equal(await input.getAttribute('autocomplete'), 'off');
  await input.fill('Oslo');
  await page.waitForSelector('.suggestion');
  await input.press('Enter');
  assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'station-search');
  assert.equal(await input.inputValue(), 'Oslo');
  assert.equal(await page.locator('#suggestions').isHidden(), false);
  // Med piltastene velger Enter det markerte forslaget.
  await input.focus();
  await input.press('ArrowDown');
  await input.press('Enter');
  assert.equal(await input.inputValue(), 'Oslo S');
  assert.equal(await page.locator('#suggestions').isHidden(), true);
  assert.deepEqual(errors, []);
});

test('filteret skjuler valgte spor', async t => {
  const {page} = await openBoard(t);
  await page.click('#filter-open');
  await page.locator('input[data-filter-track="4"]').uncheck();
  await page.click('#filter-done');
  assert.equal(await page.locator('#rows .train-row').count(), BASE_TRAINS.length - 1);
  assert.match(await page.locator('#filter-summary').innerText(), /1 filter aktiv/);
});

test('rutegraf-rullegardinen får mørk bakgrunn og lukkes ved klikk utenfor', async t => {
  const {page} = await openBoard(t);
  await page.click('.route-graph-picker summary');
  await page.locator('#graph-picker-backdrop').waitFor({state: 'visible'});
  await page.mouse.click(10, 830);
  await page.locator('#graph-picker-backdrop').waitFor({state: 'hidden'});
  assert.equal(await page.locator('.route-graph-picker[open]').count(), 0);
});

test('viser «Sanntid utilgjengelig» når sanntidskildene ikke svarer', async t => {
  const failing = () => [503, 'text/plain', ''];
  const {page} = await openBoard(t, {api: {'/api/sm': failing, '/api/togkart': failing, '/api/et': failing}});
  assert.match(await page.locator('#data-warning').innerText(), /Sanntid utilgjengelig/);
});

test('sier fra når rutegrafene ikke kan hentes etter at togene med sanntid er vist', async t => {
  let release, down = true;
  const waiting = new Promise(resolve => { release = resolve; });
  const {page, errors} = await openBoard(t, {
    api: {
      '/api/daily-graphs-bundle': async () => { await waiting; return down ? [503, 'application/json', '{}'] : [200, 'application/json', JSON.stringify(GRAPH_BUNDLE)]; },
      '/api/daily-graph-lines': () => down ? [503, 'application/json', '{}'] : [200, 'application/json', JSON.stringify({location: 'OSL', lines: GRAPH_LINES})],
    },
    whileLoading: page => page.locator('#realtime-first-btn').click(),
  });
  assert.ok(await page.locator('#fill-error').isHidden());
  release();
  await page.locator('#fill-error').waitFor({state: 'visible'});
  assert.match(await page.locator('#fill-error').innerText(), /Kunne ikke hente togene fra rutegrafene\. Tavlen viser bare tog med sanntid/);
  assert.ok(await page.locator('#rows .train-row', {hasText: '2150'}).count(), 'togene med sanntid blir stående');
  assert.doesNotMatch(await page.locator('#results').innerText(), /Henter resten/);
  if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/fyllfeil.png`});
  down = false;
  await page.locator('#fill-retry').click();
  await page.locator('#rows .train-row').first().waitFor();
  assert.ok(await page.locator('#fill-error').isHidden());
  assert.deepEqual(errors, []);
});

test('sier fra hvor gammel sanntiden er når nyere data uteblir', async t => {
  const {page, errors} = await openBoard(t);
  const note = page.locator('#stale-note');
  assert.ok(await note.isHidden());
  // Fra serverens klokke, ikke telefonens: her går telefonen riktig, og dataene er gamle.
  const old = new Date(NOW.getTime() - 9 * 60000), clock = new Intl.DateTimeFormat('en-GB', {timeZone: 'Europe/Oslo', hour: '2-digit', minute: '2-digit'}).format(old);
  const stamp = xml => xml.replace(/<ResponseTimestamp>[^<]*</g, `<ResponseTimestamp>${old.toISOString()}<`);
  const late = await openBoard(t, {api: {
    '/api/sm': () => [200, 'application/xml', stamp(smXml())],
    '/api/et': () => [200, 'application/xml', stamp(etXml())],
    '/api/togkart': () => [200, 'application/json', '{"Fares":[]}', {'X-Togoversikt-Fetched': old.toISOString()}],
  }});
  await late.page.locator('#stale-note').waitFor({state: 'visible'});
  assert.match(await late.page.locator('#stale-note').innerText(), new RegExp(`Sanntid fra kl\\.\\s${clock}\\. Nyere data har ikke kommet`));
  if (process.env.SHOT_DIR) await late.page.screenshot({path: `${process.env.SHOT_DIR}/gammel.png`});
  assert.deepEqual([...errors, ...late.errors], []);
});

test('en telefon med feil klokke får ikke beskjed om gammel sanntid', async t => {
  const right = new Date(NOW.getTime() - 20 * 60000);
  const headers = {Date: right.toUTCString(), 'X-Togoversikt-Fetched': right.toISOString()};
  const stamp = xml => xml.replace(/<ResponseTimestamp>[^<]*</g, `<ResponseTimestamp>${right.toISOString()}<`);
  const {page} = await openBoard(t, {api: {
    '/api/sm': () => [200, 'application/xml', stamp(smXml()), headers],
    '/api/et': () => [200, 'application/xml', stamp(etXml()), headers],
    '/api/togkart': () => [200, 'application/json', '{"Fares":[]}', headers],
    '/api/pt': () => [200, 'application/xml', EMPTY_PT, headers],
    '/api/daily-graph-lines': () => [200, 'application/json', JSON.stringify({location: 'OSL', lines: GRAPH_LINES}), headers],
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(GRAPH_BUNDLE), headers],
  }});
  assert.ok(await page.locator('#stale-note').isHidden());
});

test('en feil på siden meldes til serveren uten å si hvem det gjelder', async t => {
  const reports = [];
  const {page} = await openBoard(t, {api: {'/api/client-error': async req => {
    let body = '';
    for await (const chunk of req) body += chunk;
    reports.push(JSON.parse(body));
    return [204, 'text/plain', ''];
  }}});
  const sent = page.waitForResponse(/client-error/);
  await page.evaluate(() => {
    const error = new TypeError('prøvefeil');
    window.dispatchEvent(new ErrorEvent('error', {error, message: error.message, filename: `${location.origin}/app.js`, lineno: 4, colno: 2}));
    window.dispatchEvent(new ErrorEvent('error', {message: 'Script error.'}));
  });
  await sent;
  assert.deepEqual(reports, [{message: 'TypeError: prøvefeil', place: '/app.js:4:2'}]);
});

test('et tog som bare går deler av strekningen, er merket «Delvis innstilt» på tavlen', async t => {
  const at = time => Date.parse(`${DATE}T${time}:00+02:00`) / 1000;
  const fare = (no, last) => ({train_no: no, train_id: `${no}:${DATE}`, origin: 'OSL', destination: 'LHM', company: 'VY', train_type: 'Rt', line_no: 'RE10', stops: [
    {city: 'OSL', cancel: 'N', std: at('12:15'), etd: at('12:15'), activity: 'S', track: 4},
    {city: 'HMR', cancel: last === 'Y' ? 'D' : 'N', sta: at('13:30'), std: at('13:32'), activity: 'S'},
    {city: 'LHM', cancel: last, sta: at('14:20'), activity: 'S'}]});
  for (const viewport of [{width: 390, height: 844}, {width: 844, height: 390}, {width: 1280, height: 800}]) {
    const {page, errors} = await openBoard(t, {viewport, api: {'/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare(9321, 'Y'), fare(9323, 'N')]})]}});
    const tag = no => page.locator('#rows .train-row', {hasText: no}).locator('.st-partly:visible');
    await page.locator('#rows .train-row', {hasText: '9321'}).first().waitFor();
    assert.equal(await tag('9321').count(), 1);
    assert.equal(await tag('9321').innerText(), 'Delvis innstilt');
    assert.equal(await tag('9323').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'siden blir ikke for bred');
    assert.deepEqual(errors, []);
  }
});

test('er bare avgangen eller ankomsten innstilt, sier raden hvilken av dem', async t => {
  const at = time => Date.parse(`${DATE}T${time}:00+02:00`) / 1000;
  const fare = (no, codes) => ({train_no: no, train_id: `${no}:${DATE}`, origin: 'EVL', destination: 'DRM', company: 'VY', train_type: 'Rt', line_no: 'RE10', stops: [
    {city: 'EVL', cancel: codes[0], std: at('11:30'), activity: 'S', ...(codes[0] === 'N' ? {atd: at('11:30')} : {})},
    {city: 'OSL', cancel: codes[1], sta: at('12:20'), eta: at('12:20'), std: at('12:25'), etd: at('12:25'), activity: 'S', track: 4},
    {city: 'DRM', cancel: codes[2], sta: at('13:00'), activity: 'S'}]});
  const fares = [fare(9331, 'NDY'), fare(9333, 'YAN')];
  const api = {'/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: fares})]};
  for (const [viewport, paired] of [[{width: 1280, height: 800}, true], [{width: 844, height: 390}, true], [{width: 390, height: 844}, false]]) {
    const {page, errors} = await openBoard(t, {viewport, api});
    const notes = async no => {
      await page.locator('#rows .train-row', {hasText: no}).first().waitFor();
      return page.locator('#rows .train-row', {hasText: no}).evaluateAll(rows => rows.map(row => {
        const seen = [...row.querySelectorAll('.st-partly')].find(note => note.offsetParent);
        return {cancelled: row.classList.contains('cancelled'), note: seen?.textContent || ''};
      }));
    };
    const cutHere = await notes('9331'), startsHere = await notes('9333');
    if (paired) {
      assert.deepEqual(cutHere, [{cancelled: false, note: 'Avgang innstilt'}]);
      assert.deepEqual(startsHere, [{cancelled: false, note: 'Ankomst innstilt'}]);
    } else {
      assert.deepEqual(cutHere, [{cancelled: false, note: 'Avgang innstilt'}, {cancelled: true, note: ''}]);
      assert.deepEqual(startsHere, [{cancelled: true, note: ''}, {cancelled: false, note: 'Ankomst innstilt'}]);
    }
    assert.deepEqual(errors, []);
  }
});

test('mangler tavla materiell for toget, hentes det fra stasjonene det skal til', async t => {
  const at = time => Date.parse(`${DATE}T${time}:00+02:00`) / 1000;
  const fares = [{train_no: 9341, train_id: `9341:${DATE}`, origin: 'OSL', destination: 'LHM', company: 'SJN', train_type: 'Rt', line_no: 'R75', stops: [
    {city: 'OSL', cancel: 'N', std: at('12:15'), etd: at('12:15'), activity: 'S', track: 4},
    {city: 'HMR', cancel: 'N', sta: at('13:30'), std: at('13:32'), activity: 'S'},
    {city: 'LHM', cancel: 'N', sta: at('14:20'), activity: 'S'}]}];
  const formation = '<Extensions><tf:TrainFormation xmlns:tf="x" direction="FROM"><tf:Vehicle><tf:TrainPart type="MAIN">'
    + '<tf:Wagon id="9302" type="BM93" state="OPEN" commercialNumber="1"/><tf:Wagon id="9352" type="BCM93" state="OPEN" commercialNumber="2"/>'
    + '</tf:TrainPart></tf:Vehicle></tf:TrainFormation></Extensions>';
  const asked = [];
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 844}, api: {
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: fares})],
    '/api/sm': req => {
      const place = new URL(req.url, 'http://x').searchParams.get('MonitoringRef');
      asked.push(place);
      return [200, 'application/xml', place === 'LHM' ? smXml([{no: '9341', origin: 'Oslo S', destination: 'Lillehammer', aimed: '14:20', expected: '14:20', formation}]) : smXml()];
    }}});
  await page.locator('#rows .train-row', {hasText: '9341'}).first().click();
  await page.waitForSelector('#formation-toggle');
  assert.match(await page.locator('#formation-toggle').innerText(), /Type 93 · 1 sett · 2 vogner/);
  await page.click('#formation-toggle');
  assert.equal(await page.locator('.formation-set-label').innerText(), '93-02');
  assert.ok(asked.includes('HMR') && asked.includes('LHM'));
  // Et tog uten materiell noe sted får ingen tom knapp.
  await page.keyboard.press('Escape');
  await page.locator('#rows .train-row', {hasText: '823'}).first().click();
  await page.waitForSelector('#detail[open] .detail-head');
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#formation-toggle').count(), 0);
  assert.deepEqual(errors, []);
});

test('toppen får plass på mobil også med en bredere skrifttype', async t => {
  const {page, errors} = await openBoard(t, {viewport: {width: 390, height: 844}});
  const word = page.locator('#toolbox-top > span:last-child');
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const titleSize = value => page.evaluate(v => { document.querySelector('.topbar h1').style.fontSize = v; }, value);
  await titleSize('34px');
  await page.setViewportSize({width: 391, height: 844});
  await word.waitFor({state: 'hidden'});
  assert.ok(await fits());
  assert.equal(await page.locator('#toolbox-top').getAttribute('aria-label'), 'Verktøykassa');
  await titleSize('18px');
  await page.setViewportSize({width: 392, height: 844});
  await word.waitFor({state: 'visible'});
  assert.ok(await fits());
  assert.deepEqual(errors, []);
});

test('sier fra når sanntiden kommer fra Entur', async t => {
  const failing = () => [503, 'text/plain', ''];
  const {page} = await openBoard(t, {api: {'/api/sm': failing, '/api/togkart': failing,
    '/api/et': () => [200, 'application/xml', etXml().replace('</ResponseTimestamp>', '</ResponseTimestamp><ProducerRef>Entur</ProducerRef>')]}});
  assert.match(await page.locator('#data-warning').innerText(), /Sanntiden kommer fra Entur/);
  assert.ok(await page.locator('#rows .train-row', {hasText: '2150'}).count());
});

test('tar lastingen over tre sekunder, kan togene med sanntid vises mens resten hentes', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const bundle = {...GRAPH_BUNDLE, possible_work_trains: [{journey_id: 'graph:6:41999', train_no: '41999', line_number: 6, origin_code: 'ALB', destination_code: 'DRM',
    route: [{code: 'ALB', time: '12:20', minute: 740}, {code: 'OSL', time: '12:30', minute: 750}, {code: 'DRM', time: '13:05', minute: 785}]}]};
  const {page, errors} = await openBoard(t, {
    api: {'/api/daily-graphs-bundle': async () => { await waiting; return [200, 'application/json', JSON.stringify(bundle)]; }},
    whileLoading: async page => {
      await page.waitForTimeout(1500);
      // Tavlen vises ikke av seg selv, og knappen kommer først etter tre sekunder.
      assert.ok(await page.locator('#table-panel').isHidden());
      assert.ok(await page.locator('#realtime-first-btn').isHidden());
      await page.locator('#realtime-first-btn').waitFor();
      if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/knapp.png`});
      await page.locator('#realtime-first-btn').click();
    },
  });
  const row = no => page.locator('#rows .train-row', {hasText: no});
  await row('2150').first().waitFor();
  assert.equal(await row('41999').count(), 0);
  assert.match(await page.locator('#graph-source-notice').innerText(), /Viser bare tog med sanntid\. Henter resten/);
  assert.ok(await page.locator('#data-warning').isHidden());
  // Tavlen byttes først når siden har vært i ro litt etter siste trykk.
  await page.clock.setFixedTime(new Date(NOW.getTime() + 1000));
  release();
  await row('41999').first().waitFor();
  assert.ok(await row('2150').count());
  assert.match(await page.locator('#graph-source-notice').innerText(), /Rutegraf-tog er hentet/);
  assert.deepEqual(errors, []);
});

test('et tog som ender her uten registrert ankomst, står som «Trolig ankommet»', async t => {
  const at = time => `${DATE}T${time}:00+02:00`;
  // Gikk fra Lysaker 11:33. Prognosen for Oslo S stoppet på 11:45, og klokken er 12:00.
  const journey = `<EstimatedVehicleJourney><LineRef>L1</LineRef><DatedVehicleJourneyRef>1656:${DATE}</DatedVehicleJourneyRef><OperatorRef>VY</OperatorRef>
    <ProductCategoryRef>Lt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><OriginName>Asker</OriginName><DestinationName>Oslo S</DestinationName><VehicleRef>1656</VehicleRef>
    <RecordedCalls><RecordedCall><StopPointRef>LYS</StopPointRef><StopPointName>Lysaker</StopPointName><AimedDepartureTime>${at('11:30')}</AimedDepartureTime><ActualDepartureTime>${at('11:33')}</ActualDepartureTime></RecordedCall></RecordedCalls>
    <EstimatedCalls><EstimatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName><AimedArrivalTime>${at('11:40')}</AimedArrivalTime><ExpectedArrivalTime>${at('11:45')}</ExpectedArrivalTime><ArrivalPlatformName>5</ArrivalPlatformName></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney>`;
  const train = {no: '1656', line: 'L1', origin: 'Asker', destination: 'Oslo S', arrival: '11:40', arrivalExpected: '11:45', platform: '5', arrivalOnly: true};
  for (const viewport of [{width: 390, height: 844}, {width: 1100, height: 800}]) {
    const {page, errors} = await openBoard(t, {viewport, api: {
      '/api/sm': () => [200, 'application/xml', smXml([...BASE_TRAINS, train])],
      '/api/et': () => [200, 'application/xml', etXml().replace('</EstimatedJourneyVersionFrame>', `${journey}</EstimatedJourneyVersionFrame>`)],
    }});
    const row = page.locator('#rows .train-row', {hasText: '1656'}).first();
    await row.waitFor();
    const text = (await row.innerText()).replace(/\s+/g, ' ');
    assert.match(text, /Trolig ankommet/);
    assert.match(text, /11:45/);
    assert.match(text, /Ikke registrert/);
    assert.doesNotMatch(text, /ikke bekreftet/);
    await row.click();
    const detail = page.locator('#detail');
    await detail.getByText('Toget kom trolig til Oslo S ca. 11:45.').waitFor();
    assert.deepEqual(errors, []);
  }
});

test('varsler når noen rutegrafer mangler', async t => {
  const partial = () => [200, 'application/json', JSON.stringify({...GRAPH_BUNDLE, graphs_loaded: 3, missing: [{line: 6, part: 1, parts: 12}]})];
  const failingPart = () => [503, 'application/json', '{}'];
  const {page} = await openBoard(t, {api: {'/api/daily-graphs-bundle': partial, '/api/daily-graphs': failingPart}});
  assert.match(await page.locator('#data-warning').innerText(), /Noen rutegrafer mangler/);
});

test('varsler når nye rutegrafer fra Bane NOR ikke er ferdig tolket', async t => {
  const bundle = {...GRAPH_BUNDLE, stale: [{line: 6, part: 3, parts: 12}], pending: [{line: 6, part: 3, parts: 12}]};
  const {page} = await openBoard(t, {api: {'/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)]}});
  await page.locator('#data-warning:not([hidden])').waitFor();
  const text = await page.locator('#data-warning').innerText();
  assert.match(text, /Bane NOR har nettopp lagt ut nye rutegrafer/);
  assert.match(text, /forrige rutegraf/);
  assert.match(text, /Velg rutegraf fra Bane NOR/);
  assert.doesNotMatch(text, /Noen rutegrafer mangler/);
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
});

test('viser store lister i porsjoner, med Forrige og Neste døgn under også før alt er vist', async t => {
  const many = Array.from({length: 200}, (_, index) => {
    const minute = 5 + index;
    const time = `${String(12 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    return {no: String(5000 + index), origin: 'Asker', destination: 'Lillestrøm', aimed: time, started: true};
  });
  const {page} = await openBoard(t, {api: {'/api/sm': () => [200, 'application/xml', smXml(many)], '/api/et': () => [200, 'application/xml', etXml(many)]}});
  assert.equal(await page.locator('#rows .train-row').count(), 150);
  assert.match(await page.locator('#show-more-btn').innerText(), /50 til/);
  // Oslo S has over a thousand trains a day: the day buttons stand under
  // «Vis flere tog» without showing them all first.
  assert.ok(await page.locator('#next-day').isVisible());
  const [more, days] = await Promise.all(['#show-more', '#next-day'].map(selector => page.locator(selector).boundingBox()));
  assert.ok(days.y > more.y + more.height - 1);
  await page.click('#show-more-btn');
  assert.equal(await page.locator('#rows .train-row').count(), 200);
  assert.ok(await page.locator('#show-more').isHidden());
  assert.ok(await page.locator('#next-day').isVisible());
  assert.match(await page.locator('#prev-day-btn').innerText(), /Forrige døgn\s+Søndag 14\. juni/);
  assert.match(await page.locator('#next-day-btn').innerText(), /Neste døgn\s+Tirsdag 16\. juni/);
  await page.click('#next-day-btn');
  await page.waitForSelector('#table-panel:not([hidden])');
  assert.equal(await page.locator('#date').inputValue(), '2026-06-16');
  assert.equal(await page.locator('#from').inputValue(), '00:00');
  // Og tilbake: forrige døgn fra 16. juni er 15. juni.
  await page.waitForSelector('#prev-day-btn:visible');
  await page.click('#prev-day-btn');
  await page.waitForSelector('#table-panel:not([hidden])');
  assert.equal(await page.locator('#date').inputValue(), '2026-06-15');
  assert.equal(await page.locator('#from').inputValue(), '00:00');
  assert.equal(await page.locator('#to').inputValue(), '23:59');
});


for (const siriTrack of ['4','']) {
  const expectedTrack = siriTrack || '2';
  test(`viser spor ${expectedTrack} i både liste og rute når SIRI har ${siriTrack || 'tomt spor'}`, async t => {
    const train = {...BASE_TRAINS[1],platform:siriTrack};
    const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime()/1000;
    const fare = {train_id:`${train.no}:${DATE}`,train_no:train.no,company:'VY',line_no:'R11',origin:'LYS',destination:'EID',stops:[
      {city:'LYS',std:epoch('11:50'),atd:epoch('11:50')},
      {city:'OSL',std:epoch(train.aimed),etd:epoch(train.expected),track:'2'},
      {city:'EID',sta:epoch('13:00')},
    ]};
    const {page,errors} = await openBoard(t,{api:{
      '/api/sm': () => [200,'application/xml',smXml([train])],
      '/api/et': () => [200,'application/xml',etXml([train])],
      '/api/togkart': () => [200,'application/json',JSON.stringify({Fares:[fare]})],
    }});
    const row = page.locator('#rows .train-row',{hasText:train.no});
    assert.equal((await row.locator('.mc-track b').innerText()).trim(),expectedTrack);
    await row.click();
    const stop = page.locator('#detail .rt-row.selected');
    await stop.waitFor();
    assert.equal((await stop.locator('.rt-track').innerText()).trim(),expectedTrack);
    assert.deepEqual(errors,[]);
  });
}

test('ruta: et punkt Togkart ikke har tider for, er uten sanntidsdata: skjult, og «Planlagt» over grå tid', async t => {
  // Togkart har bare planen for Skøyen (som Seimsgrend for 5511); Nationaltheatret er registrert etter.
  const train = BASE_TRAINS[1];
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `${train.no}:${DATE}`, train_no: train.no, company: 'VY', line_no: 'R11', origin: 'LYS', destination: 'EID', stopindex: 2, stops: [
    {city: 'LYS', std: epoch('11:40'), atd: epoch('11:40')},
    {city: 'SKØ', sta: epoch('11:44'), std: epoch('11:45')},
    {city: 'NTH', sta: epoch('11:48'), std: epoch('11:49'), ata: epoch('11:49'), atd: epoch('11:50')},
    {city: 'OSL', std: epoch(train.aimed), etd: epoch(train.expected), track: '2'},
    {city: 'LLS', sta: epoch('12:30'), std: epoch('12:31')},
    {city: 'EID', sta: epoch('13:00')},
  ]};
  const {page, errors} = await openBoard(t, {api: {
    '/api/sm': () => [200, 'application/xml', smXml([train])],
    '/api/et': () => [200, 'application/xml', etXml([train])],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
  }});
  await page.locator('#rows .train-row', {hasText: train.no}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  const times = name => page.locator('#detail-content .rt-row', {hasText: name}).locator('.rt-t .rt-now > span');
  // Uten sanntidsdata: skjult til bryteren slås på, så «Planlagt» over grå tid.
  const skoyen = page.locator('#detail-content .rt-row', {hasText: 'Skøyen'});
  assert.equal(await skoyen.locator('.rt-name').isVisible(), false);
  await page.click('#planned-switch');
  assert.equal(await skoyen.locator('.rt-name').isVisible(), true);
  assert.deepEqual(await skoyen.locator('.rt-plan').allInnerTexts(), ['PLANLAGT', 'PLANLAGT']);
  assert.deepEqual(await times('Skøyen').allInnerTexts(), ['11:44', '11:45']);
  for (const time of await times('Skøyen').all()) assert.equal(await time.getAttribute('class'), 'rt-unreg');
  // Et stopp toget ikke har kommet til, uten prognose ennå: vanlig stopp.
  assert.equal(await page.locator('#detail-content .rt-row', {hasText: 'Lillestrøm'}).locator('.rt-plan').count(), 0);
  // Endestasjonen, uten tider fra Togkart, står alltid.
  assert.equal(await page.locator('#detail-content .rt-row', {hasText: 'Eidsvoll'}).locator('.rt-plan').count(), 0);
  // Registrert: farget som før.
  assert.equal(await times('Lysaker').first().getAttribute('class'), 'ok');
  assert.equal(await times('Nationaltheatret').first().getAttribute('class'), 'late');
  await page.click('#route-legend summary');
  assert.match(await page.locator('#route-legend').innerText(), /Grå tid der toget har vært: ikke registrert der, bare planlagt tid\./);
  assert.deepEqual(errors, []);
});

test('ruta: bryteren står av når toget åpnes fra et stopp det ikke har kommet til, uten prognose (500 på Lillestrøm)', async t => {
  const train = BASE_TRAINS[1];
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  // Oslo S, der toget åpnes, har bare planen: toget er ikke kommet dit.
  const fare = {train_id: `${train.no}:${DATE}`, train_no: train.no, company: 'VY', line_no: 'R11', origin: 'LYS', destination: 'EID', stopindex: 2, stops: [
    {city: 'LYS', std: epoch('11:40'), atd: epoch('11:40')},
    {city: 'SKØ', sta: epoch('11:44'), std: epoch('11:45')},
    {city: 'NTH', sta: epoch('11:48'), std: epoch('11:49'), ata: epoch('11:49'), atd: epoch('11:50')},
    {city: 'OSL', std: epoch(train.aimed), track: '2'},
    {city: 'LLS', sta: epoch('12:30'), std: epoch('12:31')},
    // En prognose lenger fram (300 mot Hamar hadde prognose bare for Eidsvoll).
    {city: 'EID', sta: epoch('13:00'), eta: epoch('13:02')},
  ]};
  const {page, errors} = await openBoard(t, {api: {
    '/api/sm': () => [200, 'application/xml', smXml([train])],
    '/api/et': () => [200, 'application/xml', etXml([train])],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
  }});
  await page.locator('#rows .train-row', {hasText: train.no}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  assert.equal(await page.getAttribute('#planned-switch', 'aria-checked'), 'false');
  // Skøyen, som toget har passert uten registrering, er skjult; stoppene foran vises.
  assert.equal(await page.locator('#detail-content .rt-row', {hasText: 'Skøyen'}).locator('.rt-name').isVisible(), false);
  assert.equal(await page.locator('#detail-content .rt-row', {hasText: 'Lillestrøm'}).locator('.rt-name').isVisible(), true);
  // Bare korte spor: den slanke sporkolonnen.
  assert.doesNotMatch(await page.getAttribute('#detail-content .route-table', 'class'), /long-tracks/);
  assert.equal(Math.round((await page.locator('#detail-content .rt-h.rt-track').boundingBox()).width), 30);
  assert.deepEqual(errors, []);
});

// Tog som har passert planlagt tid uten å være meldt avgått: tavla viser
// nyeste forventede tid og sier fra når heller ikke den er bekreftet.
const OVERDUE_TRAINS = [
  ...BASE_TRAINS,
  {no: '477', line: 'F7', operator: 'SJN', origin: 'Trondheim S', destination: 'Mo i Rana', aimed: '11:40', expected: '11:52', platform: '3'},
  {no: '478', line: 'F7', operator: 'SJN', origin: 'Trondheim S', destination: 'Mo i Rana', aimed: '11:45', expected: '12:10', platform: '3'},
  {no: '479', line: 'F7', operator: 'SJN', origin: 'Trondheim S', destination: 'Mo i Rana', aimed: '11:50', platform: '3'},
];
const overdueApi = {
  '/api/sm': () => [200, 'application/xml', smXml(OVERDUE_TRAINS)],
  '/api/et': () => [200, 'application/xml', etXml(OVERDUE_TRAINS)],
};

test('et tog Togkart har sluppet, hentes fra arkivet: det har kjørt, og togvisningen sier det', async t => {
  // 477 skulle gått 11:52 og er borte fra Togkart. Arkivet har at det kjørte 11:53.
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `477:${DATE}`, train_no: 477, company: 'SJN', line_no: 'F7', origin: 'TND', destination: 'MO', stopindex: 1, stops: [
    {city: 'TND', std: epoch('09:00'), atd: epoch('09:00')},
    {city: 'OSL', sta: epoch('11:38'), std: epoch('11:40'), ata: epoch('11:51'), atd: epoch('11:53'), track: '3'},
    {city: 'MO', sta: epoch('16:00'), eta: epoch('16:13')},
  ]};
  const asked = [];
  const archive = req => {
    const params = new URL(req.url, 'http://x').searchParams;
    asked.push(params.get('trains'));
    const trains = (params.get('trains') || '').split(',');
    return [200, 'application/json', JSON.stringify({date: DATE, Fares: trains.includes('477') ? [fare] : [], complete: false})];
  };
  const {page, errors} = await openBoard(t, {api: {...overdueApi, '/api/togkart-archive': archive}});
  await page.locator('.train-row', {has: page.locator('b:text-is("478")')}).first().waitFor();
  for (let i = 0; i < 30 && await page.locator('.train-row', {has: page.locator('b:text-is("477")')}).count(); i++) await page.waitForTimeout(100);
  assert.equal(await page.locator('.train-row', {has: page.locator('b:text-is("477")')}).count(), 0, '477 har kjørt og står ikke på tavla');
  assert.ok(asked.some(trains => trains?.split(',').includes('477')), 'arkivet spørres bare om enkelte tog');
  assert.ok(asked.every(trains => trains), 'hele arkivet hentes ikke');
  // Søker man opp toget, sier togvisningen hvor det sist ble registrert.
  await page.fill('#station-search', '477');
  await page.locator('.train-suggestion').first().click();
  await page.waitForSelector('#detail-content .route-table');
  assert.match(await page.locator('#detail-content .rt-position').innerText(), /^Kjørte fra Oslo S 13 min forsinket$/);
  assert.deepEqual(errors, []);
});

for (const viewport of [{width: 390, height: 844}, {width: 1280, height: 800}]) {
  test(`forsinket tog uten avgangsmelding viser ny forventet tid (${viewport.width} px)`, async t => {
    const {page, errors} = await openBoard(t, {api: overdueApi, viewport});
    const row = no => page.locator('.train-row', {has: page.locator(`b:text-is("${no}")`)}).first();
    const visible = async (no, selector) => (await row(no).locator(selector).evaluateAll(nodes =>
      nodes.filter(node => node.offsetParent).map(node => node.innerText.replace(/[\s\u00a0]+/g, ' ').trim()))).join(' | ');
    await row('477').waitFor();
    assert.equal(await visible('477', '.unconfirmed-note, .mc-note'), 'Forventet 11:52 · avgang ikke bekreftet');
    assert.match(await visible('477', '.mc-status, .status-cell'), /\+12 min/);
    assert.equal(await visible('478', '.unconfirmed-note, .mc-note'), 'Ny forventet avgang 12:10');
    assert.match(await visible('478', '.mc-status, .status-cell'), /\+25 min/);
    assert.equal(await visible('479', '.unconfirmed-note, .mc-note'), 'Avgang ikke bekreftet');
    assert.doesNotMatch(await page.locator('#table-panel').innerText(), /Ingen ny info/);
    // Tog som går som planlagt får ingen merknad.
    assert.equal(await visible('1175', '.unconfirmed-note, .mc-note'), '');
    assert.deepEqual(errors, []);
  });
}

test('ruta: innstilt avgang med registrert avgangstid står som innstilt, med registreringen for seg', async t => {
  // Som 1178 på Oslo S 26. desember: kom, avgangen innstilt, men registrert ut og fram til Stabekk.
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `1178:${DATE}`, train_no: 1178, company: 'VY', line_no: 'R21', origin: 'MOS', destination: 'STB', stopindex: 3, stops: [
    {city: 'SKI', std: epoch('10:52'), atd: epoch('10:52'), cancel: 'N', track: '3', activity: 'S'},
    {city: 'OSL', sta: epoch('11:04'), std: epoch('11:07'), ata: epoch('11:33'), atd: epoch('11:35'), cancel: 'D', track: '8', activity: 'S'},
    {city: 'LYS', sta: epoch('11:17'), std: epoch('11:18'), cancel: 'Y', track: '1', activity: 'S'},
    {city: 'STB', sta: epoch('11:19'), ata: epoch('11:42'), cancel: 'Y', track: '1', activity: 'S'},
  ]};
  const {page, errors} = await openBoard(t, {api: {'/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})]}});
  await page.fill('#station-search', '1178');
  await page.locator('.train-suggestion').first().click();
  await page.waitForSelector('#detail-content .route-table');
  if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/route.png`});
  const row = name => page.locator('#route .rt-row', {has: page.locator(`strong:text-is("${name}")`)});
  const flat = text => text.replace(/\s+/g, ' ').trim();
  assert.equal(flat(await row('Oslo S').locator('.rt-t').nth(0).innerText()), '11:04 11:33 +29');
  assert.equal(flat(await row('Oslo S').locator('.rt-t').nth(1).innerText()), '11:07 Innstilt');
  assert.match(await row('Stabekk').innerText(), /Innstilt/);
  assert.equal(await page.locator('.rt-cancel-note').innerText(), 'Innstilt fra Oslo S til Stabekk');
  assert.deepEqual(await page.locator('.rt-movement').allInnerTexts(), [
    'Avgangen 11:07 er innstilt, men toget er registrert ut fra Oslo S 11:35.',
    'Stoppet er innstilt, men toget er registrert inn på Stabekk 11:42.']);
  assert.match(await page.locator('.detail-grid').innerText(), /Innstilt/);
  assert.doesNotMatch(await page.locator('.detail-grid').innerText(), /Passert/);
  assert.equal(await page.locator('.detail-seen .detail-sub').innerText(), 'Registrert selv om stoppet er innstilt');
  assert.deepEqual(errors, []);
});

test('«Min posisjon»: feil står under søkefeltet med råd, uten sprettmelding', async t => {
  const {server, url} = await startServer({'/api/nearest': () => [502, 'application/json', '{}']});
  const context = await browser.newContext({viewport: {width: 1280, height: 800}});
  t.after(async () => { await context.close(); server.close(); });
  const page = await context.newPage();
  const dialogs = [];
  page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss(); });
  await page.goto(url);
  const note = page.locator('#locate-note.failed');
  const press = async () => {
    await page.click('#locate');
    await note.waitFor();
    await page.locator('#locate:not([disabled])').waitFor();
    return note.innerText();
  };
  // Tilgangen er avslått.
  assert.match(await press(), /ikke tilgang til posisjonen din/);
  if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/denied.png`});
  // Andre feil fra nettleseren: ikke funnet, og for lang tid.
  for (const [code, text] of [[2, /Fant ikke posisjonen din/], [3, /for lang tid/]]) {
    await page.evaluate(value => { navigator.geolocation.getCurrentPosition = (ok, fail) => fail({code: value}); }, code);
    assert.match(await press(), text);
  }
  // Posisjonen er funnet, men serveren svarer ikke.
  await page.evaluate(() => { navigator.geolocation.getCurrentPosition = ok => ok({coords: {latitude: 60, longitude: 11}}); });
  assert.match(await press(), /Fikk ikke hentet nærmeste sted/);
  // Meldingen går bort når man søker selv.
  await page.fill('#station-search', 'Oslo S');
  assert.equal(await page.locator('#locate-note').isVisible(), false);
  assert.deepEqual(dialogs, []);
});

test('avstanden fra «Min posisjon» flytter ikke dato og tid ut av linje med søkefeltet', async t => {
  const {page} = await openBoard(t, {viewport: {width: 844, height: 390}});
  const measure = () => page.evaluate(() => {
    const box = id => document.getElementById(id).getBoundingClientRect();
    return {search: box('station-search'), date: box('date-display'), from: box('from-display'), note: box('locate-note')};
  });
  for (const [width, height, sideBySide] of [[844, 390, true], [1000, 460, true], [1280, 800, false], [768, 1024, false], [390, 844, false]]) {
    await page.setViewportSize({width, height});
    await page.evaluate(() => { document.getElementById('locate-note').hidden = true; });
    const before = await measure();
    await page.evaluate(() => { const note = document.getElementById('locate-note'); note.textContent = 'Nærmeste sted: Røros, 700 m unna i luftlinje'; note.hidden = false; });
    const after = await measure();
    const label = `${width}×${height}`;
    assert.ok(after.note.top >= after.search.bottom, `${label}: avstanden står under søkefeltet`);
    const beside = before.date.top < before.search.bottom;
    if (sideBySide) assert.ok(beside, `${label}: side ved side`);
    if (beside) {
      assert.equal(after.date.top - after.search.top, before.date.top - before.search.top, `${label}: dato på linje`);
      assert.ok(Math.abs(after.date.bottom - after.search.bottom) < 4, `${label}: samme underkant`);
      assert.ok(after.note.top >= after.from.bottom, `${label}: under begge`);
    } else assert.ok(after.note.bottom <= after.date.top, `${label}: over dato og tid`);
    if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/note-${width}.png`});
  }
});

test('«Min posisjon» langt fra jernbanen velger nærmeste sted og viser avstanden', async t => {
  const nearest = req => {
    const params = new URL(req.url, 'http://x').searchParams;
    return [200, 'application/json', JSON.stringify({features: nearestFeatures(Number(params.get('lat')), Number(params.get('lon')))})];
  };
  const {server, url} = await startServer({'/api/nearest': nearest});
  // Alta.
  const context = await browser.newContext({viewport: {width: 390, height: 844}, permissions: ['geolocation'], geolocation: {latitude: 69.9689, longitude: 23.2716}});
  t.after(async () => { await context.close(); server.close(); });
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  assert.equal(await page.locator('#locate-note').isVisible(), false);
  await page.click('#locate');
  await page.waitForSelector('#table-panel:not([hidden])');
  if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/alta.png`});
  const name = await page.inputValue('#station-search');
  assert.match(await page.locator('#locate-note').innerText(), new RegExp(`^Nærmeste sted: ${name}, \\d{3} km unna i luftlinje$`));
  // Et sted man søker opp selv, har ingen avstand.
  await page.fill('#station-search', 'Oslo S');
  assert.equal(await page.locator('#locate-note').isVisible(), false);
  await page.locator('.suggestion').first().click();
  assert.equal(await page.locator('#locate-note').isVisible(), false);
  // Fra en åpen tavle, hvor som helst: avstanden står der hver gang, også når man er på stasjonen.
  for (const [latitude, longitude, text] of [
    [59.9111, 10.7528, /^Nærmeste sted: Oslo S, (under 100|\d{3}) m unna i luftlinje$/],
    [60.3913, 5.3221, /^Nærmeste sted: .+, (\d{3} m|\d,\d km) unna i luftlinje$/], // Bergen
    [61.6362, 8.3125, /^Nærmeste sted: .+, \d{2} km unna i luftlinje$/], // Galdhøpiggen
    [78.2232, 15.6267, /^Nærmeste sted: .+, \d{3,4} km unna i luftlinje$/], // Longyearbyen
  ]) {
    await context.setGeolocation({latitude, longitude});
    const before = await page.locator('#locate-note').textContent();
    await page.click('#locate');
    await page.waitForFunction(old => document.getElementById('locate-note').textContent !== old, before);
    await page.locator('#locate:not([disabled])').waitFor();
    const note = page.locator('#locate-note');
    assert.ok(await note.isVisible());
    assert.match(await note.innerText(), text);
    if (process.env.SHOT_DIR) console.log(await note.innerText());
  }
});

test('togvisningen viser samme «Forsinket» som tavla når tiden er passert uten melding', async t => {
  const {page, errors} = await openBoard(t, {api: overdueApi});
  const row = page.locator('.train-row', {has: page.locator('b:text-is("479")')}).first();
  await row.waitFor();
  const board = (await row.locator('.mc-status').innerText()).replace(/\s+/g, ' ').trim();
  assert.match(board, /Forsinket/);
  await row.click();
  await page.waitForSelector('#detail-content .detail-grid');
  assert.match(await page.locator('#detail-content .detail-grid').innerText(), /Status\s+Forsinket/i);
  assert.deepEqual(errors, []);
});

test('krysset i søkefeltet tømmer feltet', async t => {
  const {page, errors} = await openBoard(t);
  const clear = page.locator('#search-clear');
  assert.equal(await clear.isVisible(), true, 'krysset vises ikke når et sted er valgt');
  // Krysset er en sirkel med krysset midt i.
  const [circle, cross] = await Promise.all(['#search-clear circle', '#search-clear path'].map(sel => page.locator(sel).boundingBox()));
  assert.ok(Math.abs((circle.x + circle.width / 2) - (cross.x + cross.width / 2)) < 0.5 && Math.abs((circle.y + circle.height / 2) - (cross.y + cross.height / 2)) < 0.5, 'krysset står ikke midt i sirkelen');
  assert.ok(Math.abs(cross.width - cross.height) < 0.5, 'krysset er ikke symmetrisk');
  // Krysset står inne i feltet, ikke over Min posisjon.
  const [input, button] = await Promise.all(['#station-search', '#search-clear'].map(sel => page.locator(sel).boundingBox()));
  assert.ok(button.x + button.width <= input.x + input.width && button.x > input.x + input.width / 2);
  await clear.click();
  assert.equal(await page.inputValue('#station-search'), '');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'station-search');
  assert.equal(await clear.isVisible(), false);
  await page.keyboard.type('Lys');
  assert.equal(await clear.isVisible(), true);
  assert.deepEqual(errors, []);
});

test('tavla sier fra når Bane NOR ikke svarer på rutetabellen', async t => {
  const {page} = await openBoard(t, {api: {'/api/pt': () => [502, 'application/json', '{"detail":"nede"}']}});
  await page.locator('#data-warning').waitFor({state: 'visible'});
  assert.match(await page.locator('#data-warning').innerText(), /Bane NOR svarer ikke akkurat nå\. Togene vises fra rutegrafen og sanntid/);
  assert.ok(await page.locator('#rows .train-row').count() > 0);
});

test('tavla sier fra når rutetabellen er en eldre kopi', async t => {
  const {page} = await openBoard(t, {api: {'/api/pt': () => [200, 'application/xml', EMPTY_PT, {'X-Togoversikt-Stale': '2026-06-15T08:34:00.000Z'}]}});
  await page.locator('#data-warning').waitFor({state: 'visible'});
  assert.match(await page.locator('#data-warning').innerText(), /Rutetabellen er sist oppdatert kl\.\s10:34/);
});

test('rutegraftog som kjører i Togkart: planlagt tid, og varsel om at det kan være forsinket', async t => {
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  // Toget er bare i rutegrafen på Oslo S. Togkart har det i gang, registrert
  // 4 min forsinket på Lillestrøm, men har ikke Oslo S i ruta.
  const bundle = {...GRAPH_BUNDLE, possible_work_trains: [{
    journey_id: `graph:${DATE}:6:9300:11:40:1`, train_no: '9300', line_number: 6, origin_code: 'LLS', destination_code: 'DRM', work_hint: false,
    route: [{code: 'LLS', time: '11:40', minute: 700}, {code: 'OSL', time: '12:10', minute: 730}, {code: 'DRM', time: '12:50', minute: 770}],
  }]};
  const fare = {train_id: `9300:${DATE}`, train_no: 9300, company: 'CN', origin: 'LLS', destination: 'DRM', stopindex: 0, stops: [
    {city: 'LLS', std: epoch('11:40'), atd: epoch('11:44'), track: 'D01'},
    {city: 'DRM', sta: epoch('12:50')},
  ]};
  const {page, errors} = await openBoard(t, {api: {
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)],
    '/api/togkart': req => [200, 'application/json', JSON.stringify({Fares: /[?&]trains?=/.test(req.url) ? [fare] : []})],
  }});
  const row = page.locator('#rows .train-row', {hasText: '9300'}).first();
  await row.waitFor();
  const text = (await row.innerText()).replace(/\s+/g, ' ');
  // Planlagt tid her, ikke 4 min lagt til: toget var 4 min forsinket på Lillestrøm.
  assert.match(text, /12:10/);
  assert.doesNotMatch(text, /12:14/);
  assert.match(text, /Mulig forsinkelse Lillestrøm \+4 min/);
  assert.doesNotMatch(text, /Rutegraf|Ingen prognose/);
  // Én gul boks over tavla forklarer det.
  assert.match(await page.locator('#graph-live-notice').innerText(), /Bane NOR har ikke sanntidsdata for dette punktet\. Vi viser planlagte tider, og prognoser når Bane NOR har dem\. Er toget forsinket ved forrige punkt med sanntidsdata, står det «Mulig forsinkelse» her\./);
  await row.click();
  await page.waitForSelector('#detail-content .route-table');
  const status = (await page.locator('.detail-grid > div', {hasText: 'Status'}).innerText()).replace(/\s+/g, ' ');
  assert.match(status, /Mulig forsinkelse/);
  assert.match(status, /Toget var 4 min forsinket på Lillestrøm\. Bane NOR har ingen sanntidsdata her, så tiden er den planlagte\./);
  // Punktet toget er åpnet fra, har bare planen: «Planlagt» og grå tid, som de andre uten sanntidsdata.
  const selected = page.locator('#detail-content .rt-row.selected');
  assert.match(await selected.getAttribute('class'), /\bno-live\b/);
  assert.match((await selected.innerText()).replace(/\s+/g, ' '), /Planlagt 12:10/i);
  // Et langt spor (D01) gir en bredere sporkolonne.
  assert.match(await page.getAttribute('#detail-content .route-table', 'class'), /\blong-tracks\b/);
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('Røros–Støren: tavla og togvisningen forklarer at Bane NOR ikke registrerer tog der, og usikre passeringer er ikke passert', async t => {
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  // 411 kjørte fra Røros 11:30. Bane NOR har flyttet Glåmos og Reitan til
  // «passert» uten tider; toget er ikke registrert noe sted etter Røros.
  const et = `<Siri><ServiceDelivery><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>R60</LineRef><DatedVehicleJourneyRef>411:${DATE}</DatedVehicleJourneyRef><OriginName>Røros</OriginName><DestinationRef>TND</DestinationRef><DestinationName>Trondheim S</DestinationName><OperatorRef>SJN</OperatorRef><VehicleRef>411</VehicleRef>` +
    `<RecordedCalls><RecordedCall><StopPointRef>ROS</StopPointRef><AimedDepartureTime>${DATE}T11:30:00+02:00</AimedDepartureTime><ActualDepartureTime>${DATE}T11:30:20+02:00</ActualDepartureTime></RecordedCall>` +
    `<RecordedCall><StopPointRef>GOS</StopPointRef><AimedArrivalTime>${DATE}T11:39:00+02:00</AimedArrivalTime><AimedDepartureTime>${DATE}T11:40:00+02:00</AimedDepartureTime></RecordedCall>` +
    `<RecordedCall><StopPointRef>REI</StopPointRef><AimedArrivalTime>${DATE}T11:54:00+02:00</AimedArrivalTime><AimedDepartureTime>${DATE}T11:55:00+02:00</AimedDepartureTime></RecordedCall></RecordedCalls>` +
    `<EstimatedCalls><EstimatedCall><StopPointRef>ÅLN</StopPointRef><AimedArrivalTime>${DATE}T12:00:00+02:00</AimedArrivalTime><ExpectedArrivalTime>${DATE}T12:00:00+02:00</ExpectedArrivalTime><AimedDepartureTime>${DATE}T12:01:00+02:00</AimedDepartureTime><ExpectedDepartureTime>${DATE}T12:01:00+02:00</ExpectedDepartureTime></EstimatedCall>` +
    `<EstimatedCall><StopPointRef>STØ</StopPointRef><AimedArrivalTime>${DATE}T13:06:00+02:00</AimedArrivalTime><ExpectedArrivalTime>${DATE}T13:06:00+02:00</ExpectedArrivalTime></EstimatedCall></EstimatedCalls>` +
    `</EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
  const fare = {train_id: `411:${DATE}`, train_no: 411, company: 'SJN', line_no: 'R60', origin: 'ROS', destination: 'STØ', stopindex: 0, stops: [
    {city: 'ROS', std: epoch('11:30'), atd: epoch('11:30')},
    {city: 'GOS', sta: epoch('11:39'), std: epoch('11:40')},
    {city: 'REI', sta: epoch('11:54'), std: epoch('11:55')},
    {city: 'ÅLN', sta: epoch('12:00'), std: epoch('12:01')},
    {city: 'STØ', sta: epoch('13:06')},
  ]};
  const {page, errors} = await openBoard(t, {place: 'Reitan', api: {
    '/api/sm': () => [200, 'application/xml', '<Siri><ServiceDelivery><StopMonitoringDelivery></StopMonitoringDelivery></ServiceDelivery></Siri>'],
    '/api/et': () => [200, 'application/xml', et],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
    '/api/daily-graph-lines': () => [200, 'application/json', JSON.stringify({location: 'REI', lines: []})],
  }});
  const notice = page.locator('#graph-live-notice');
  await notice.waitFor();
  assert.equal(await notice.innerText(), 'Bane NOR har som regel ikke sanntidsdata mellom Røros og Støren. Vi viser det Bane NOR har: planlagte tider, prognoser og registreringer når de finnes. Går et tog fra Røros eller Støren etter tiden, står det «Mulig forsinkelse». Sanntidsdata starter igjen på Støren for tog nordover og på Røros for tog sørover. Tog som slutter på Røros, får registrert ankomsttiden når de kommer fram.');
  await page.fill('#from', '11:00');
  await page.locator('#from').dispatchEvent('change');
  const row = page.locator('#rows .train-row', {hasText: '411'}).first();
  await row.waitFor();
  // Reitan er bare «passert» uten tid i ET: toget er ikke merket som passert der,
  // men som trolig passert, siden tida er gått og det dro fra Røros.
  assert.doesNotMatch(await row.innerText(), /Passert/);
  assert.match(await row.innerText(), /Trolig passert/);
  await row.click();
  await page.waitForSelector('#detail-content .route-table');
  // Toget går mot Trondheim: bare Støren, der sanntiden kommer tilbake.
  assert.equal(await page.locator('.stretch-note').innerText(), 'Bane NOR har som regel ikke sanntidsdata mellom Røros og Støren. Vi viser det Bane NOR har: planlagte tider, prognoser og registreringer når de finnes. Toget får sanntidsdata igjen fra Støren.');
  // Glåmos: no registration of its own, left Røros on time: its plan.
  const glamos = page.locator('#detail-content .rt-row', {hasText: 'Glåmos'});
  assert.match((await glamos.innerText()).replace(/\s+/g, ' '), /11:39/);
  // Toget stopper der: et vanlig stopp med «Planlagt» over tidene, ikke grå kursiv.
  for (const name of ['Glåmos', 'Reitan']) {
    const stop = page.locator('#detail-content .rt-row', {hasText: name});
    assert.match(await stop.getAttribute('class'), /\bplanned-stop\b/);
    assert.doesNotMatch(await stop.getAttribute('class'), /\bno-live\b/);
    assert.equal(await stop.locator('.rt-name strong').evaluate(el => getComputedStyle(el).fontStyle), 'normal');
  }
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('arbeidstog uten faste tider: start og slutt med tid, stasjonene imellom uten, og tog som ikke kan tolkes vises ikke', async t => {
  // To arbeidstog tegnet bare som et punkt på Oslo S. 55219 tolkes av
  // serveren til Oslo S 12:30 · Grorud · Lillestrøm 13:30, 50818 kan ikke tolkes.
  const point = (no, time, minute) => ({journey_id: `graph:${DATE}:6:${no}:${time}:1`, train_no: no, line_number: 6,
    origin_code: 'OSL', destination_code: 'OSL', work_hint: true, route: [{code: 'OSL', time, minute}]});
  const bundle = {...GRAPH_BUNDLE, possible_work_trains: [point('55219', '12:30', 750), point('50818', '12:40', 760)]};
  const route = [{code: 'OSL', time: '12:30', date: DATE}, {code: 'GRO', time: null, date: DATE, untimed: true}, {code: 'LLS', time: '13:30', date: DATE}];
  const answer = no => no === '55219' ? {date: DATE, train_no: no, lines: [6], pieces_read: true, route}
    : {date: DATE, train_no: no, lines: [], unreadable: 'one-point', route: null};
  const asked = [];
  const {page, errors} = await openBoard(t, {api: {
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)],
    '/api/daily-graph-trains': req => {
      const wanted = new URL(req.url, 'http://x').searchParams.get('trains').split(',');
      asked.push(...wanted);
      return [200, 'application/json', JSON.stringify({date: DATE, trains: wanted.map(item => ({time: item.split('@')[1], ...answer(item.split('@')[0])}))})];
    },
    '/api/daily-graph-train': req => {
      const no = new URL(req.url, 'http://x').searchParams.get('train');
      asked.push(no);
      return [200, 'application/json', JSON.stringify(answer(no))];
    },
  }});
  const row = page.locator('#rows .train-row', {hasText: '55219'}).first();
  await row.waitFor();
  assert.match((await row.innerText()).replace(/\s+/g, ' '), /Oslo S → Lillestrøm/);
  assert.ok(asked.some(item => item.startsWith('50818')), 'tavla spør serveren om toget som bare er et punkt');
  assert.equal(await page.locator('#rows .train-row', {hasText: '50818'}).count(), 0);
  await row.click();
  await page.waitForSelector('#detail-content #route.graph-route');
  assert.match(await page.locator('.graph-train-note').innerText(), /Det er et mulig arbeidstog uten faste tider hele veien/);
  const rows = await page.locator('#route .rt-row').evaluateAll(rows => rows.map(row => ({
    name: row.children[1].innerText.trim(), time: row.children[2].innerText.trim(), untimed: row.classList.contains('untimed')})));
  assert.deepEqual(rows, [
    {name: 'Oslo S', time: '12:30', untimed: false},
    {name: 'Grorud', time: '', untimed: true},
    {name: 'Lillestrøm', time: '13:30', untimed: false},
  ]);
  const grid = (await page.locator('.graph-detail-grid').innerText()).replace(/\s+/g, ' ');
  assert.match(grid, /AVGANG Oslo S 12:30/i);
  assert.match(grid, /ANKOMST Lillestrøm 13:30 Kjøretid 1 t/i);
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('mulig arbeidstog som passerer uten tid: på tavla med tidsrommet, og «Ved valgt punkt» i togvisningen', async t => {
  // Tre arbeidstog som går forbi Oslo S uten tid der. 55219 og 55223 tolkes
  // av serveren, 55221 ikke. 55223 er allerede i gang (11:30–12:20, klokka er 12:00).
  const between = (no, from, to) => ({journey_id: `graph:${DATE}:6:${no}:${from}:pieces`, train_no: no, line_number: 6,
    origin_code: 'LLS', destination_code: 'DRM', work_hint: true, pieces_read: true,
    route: [{code: 'LLS', time: from, minute: 0}, {code: 'OSL', time: null, minute: null, untimed: true}, {code: 'DRM', time: to, minute: 0}]});
  const passing = [between('55219', '12:30', '13:30'), between('55221', '12:40', '13:40'), between('55223', '11:30', '12:20')];
  const bundle = {...GRAPH_BUNDLE, passing_work_trains: passing};
  const answer = (no, time) => {
    const train = passing.find(item => item.train_no === no && item.route[0].time === time);
    return !train || no === '55221' ? {date: DATE, train_no: no, lines: [], unreadable: 'no-way-between', route: null}
      : {date: DATE, train_no: no, lines: [6], pieces_read: true, route: train.route.map(({minute, ...stop}) => ({...stop, date: DATE}))};
  };
  const {page, errors} = await openBoard(t, {api: {
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)],
    '/api/daily-graph-trains': req => {
      const wanted = new URL(req.url, 'http://x').searchParams.get('trains').split(',');
      return [200, 'application/json', JSON.stringify({date: DATE, trains: wanted.map(item => ({time: item.split('@')[1], ...answer(...item.split('@'))}))})];
    },
    '/api/daily-graph-train': req => {
      const params = new URL(req.url, 'http://x').searchParams;
      return [200, 'application/json', JSON.stringify(answer(params.get('train'), params.get('time')))];
    },
  }});
  const row = page.locator('#rows .train-row', {hasText: '55219'}).first();
  await row.waitFor();
  const text = (await row.innerText()).replace(/\s+/g, ' ');
  assert.deepEqual(await row.locator('.mc-time').evaluate(el => [...el.children].map(child => child.textContent)), ['12:30', '–', 'til 13:30']);
  assert.equal(await row.locator('.mc-time .graph-dash').getAttribute('aria-hidden'), 'true');
  assert.match(text, /Lillestrøm → Drammen/);
  assert.match(text, /Tid ikke fastsatt/);
  assert.equal(await row.locator('.mc-work').innerText(), 'Mulig arbeidstog');
  assert.match((await page.locator('#rows .train-row', {hasText: '55223'}).first().locator('.mc-time').textContent()), /^11:30–til 12:20$/);
  assert.equal(await page.locator('#rows .train-row', {hasText: '55221'}).count(), 0);
  await row.click();
  await page.waitForSelector('#detail-content #route.graph-route');
  assert.match((await page.locator('.graph-here').innerText()).replace(/\s+/g, ' '), /Ved valgt punkt Oslo S Mellom 12:30 og 13:30, tid ikke fastsatt/i);
  assert.equal((await page.locator('#route .rt-row.selected').innerText()).trim(), 'Oslo S');
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('OBS-tittelen: prikken mellom tognummer og strekning vises bare når de står på samme linje', async t => {
  // Arbeidstog 54001 holder Oslo S–Kongsvinger fra 08:00 til 16:00.
  const bundle = {...GRAPH_BUNDLE,
    operational_markers: [
      {train_no: '54001', line_number: 6, station_code: 'OSL', time: '08:00', minute: 480, work_hint: true},
      {train_no: '54001', line_number: 6, station_code: 'KVG', time: '16:00', minute: 960, work_hint: true},
    ],
    operational_sections: [{train_no: '54001', line_number: 6, time: '10:00', minute: 600, section_codes: ['OSL', 'KVG']}]};
  for (const [width, sameLine] of [[320, false], [430, true]]) {
    const {page, errors} = await openBoard(t, {viewport: {width, height: 800},
      api: {'/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)]}});
    const title = page.locator('#operational-notices .operational-notice h2');
    await title.waitFor();
    assert.equal((await title.innerText()).replace(/\s+/g, ' ').trim(), 'Tog 54001 Oslo S–Kongsvinger');
    const parts = await title.evaluate(h2 => {
      const box = h2.getBoundingClientRect();
      return [...h2.querySelectorAll('.dot-part')].map(part => {
        const r = part.getBoundingClientRect(), dot = parseFloat(getComputedStyle(part, '::before').width);
        // The dot is the first part of the part, before its text.
        return {top: Math.round(r.top), dotShown: r.left + dot / 2 >= box.left};
      });
    });
    assert.equal(parts.length, 2);
    assert.equal(parts[0].top === parts[1].top, sameLine, `${width} px: samme linje`);
    assert.equal(parts[0].dotShown, false, 'ingen prikk foran tognummeret');
    assert.equal(parts[1].dotShown, sameLine, `${width} px: prikk bare på samme linje`);
    assert.deepEqual(errors, []);
  }
});

test('innstilt rutegraftog: hver rad i ruta står på én linje, med «Innstilt» i tidskolonnen', async t => {
  const bundle = {...GRAPH_BUNDLE, possible_work_trains: [{
    journey_id: `graph:${DATE}:9:11763:12:05:1`, train_no: '11763', line_number: 9, origin_code: 'LRK', destination_code: 'TND', work_hint: false, cancelled_hint: true,
    route: [{code: 'LRK', time: '12:05', minute: 725, cancelled: true}, {code: 'OSL', time: '12:10', minute: 730, cancelled: true}, {code: 'TND', time: '12:20', minute: 740, cancelled: true}],
  }]};
  const {page, errors} = await openBoard(t, {api: {'/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)]}});
  const row = page.locator('#rows .train-row', {hasText: '11763'}).first();
  await row.waitFor();
  await row.click();
  await page.waitForSelector('#detail-content #route.graph-route');
  assert.match(await page.locator('.rt-cancel-note').innerText(), /Innstilt på hele strekningen ifølge rutegrafen/);
  const rows = await page.locator('#route .rt-row').evaluateAll(rows => rows.map(row => {
    const [line, name, time] = [...row.children].map(cell => cell.getBoundingClientRect());
    return {cells: row.children.length, text: row.children[2]?.textContent, sameLine: Math.abs(line.top - name.top) < 1 && Math.abs(name.top - time.top) < 1, nameWidth: name.width};
  }));
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.cells, 3);
    assert.equal(r.text, 'Innstilt');
    assert.ok(r.sameLine, 'navn, prikk og «Innstilt» står på samme linje');
    assert.ok(r.nameWidth > 150, 'navnet har sin vanlige bredde');
  }
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('ruta: et tog som står etter avgangstida har stoppet', async t => {
  // Toget kom til Nationaltheatret 11:41, skulle gått 11:43, og står der fortsatt klokka 12:00.
  const train = BASE_TRAINS[1];
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `${train.no}:${DATE}`, train_no: train.no, company: 'VY', line_no: 'R11', origin: 'LYS', destination: 'EID', stopindex: 1, stops: [
    {city: 'LYS', std: epoch('11:38'), atd: epoch('11:38')},
    {city: 'NTH', sta: epoch('11:42'), std: epoch('11:43'), ata: epoch('11:41')},
    {city: 'OSL', std: epoch(train.aimed), etd: epoch(train.aimed), track: '2'},
    {city: 'EID', sta: epoch('13:00')},
  ]};
  const {page, errors} = await openBoard(t, {api: {
    '/api/sm': () => [200, 'application/xml', smXml([train])],
    '/api/et': () => [200, 'application/xml', etXml([train])],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
  }});
  await page.locator('#rows .train-row', {hasText: train.no}).first().click();
  await page.waitForSelector('#detail-content .route-table');
  assert.equal(await page.locator('#detail-content .halt-note').innerText(),
    'Toget har stoppet på Nationaltheatret. Det kom 11:41 og skulle gått 11:43, og står der fortsatt. Tidene videre er beregnet ut fra hvor lenge det har stått, og blir senere jo lenger det står.');
  await page.screenshot({path: process.env.SHOT || '/dev/null'}).catch(() => {});
  assert.deepEqual(errors, []);
});

test('ruta: et tog som ikke er registrert etter at det kjørte videre, er forsinket, og vi sier hvor det sist ble sett', async t => {
  // Som 320 28. desember: ut fra Lysaker 11:36, skulle vært på Nationaltheatret 11:41, og ikke sett siden.
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `320:${DATE}`, train_no: 320, company: 'VY', line_no: 'RE10', origin: 'LYS', destination: 'EID', stopindex: 0, stops: [
    {city: 'LYS', std: epoch('11:36'), atd: epoch('11:36')},
    {city: 'NTH', sta: epoch('11:41'), std: epoch('11:42'), eta: epoch('11:41'), etd: epoch('11:42')},
    {city: 'OSL', sta: epoch('11:45'), std: epoch('11:48'), eta: epoch('11:45'), etd: epoch('11:48'), track: '2'},
    {city: 'EID', sta: epoch('13:00'), eta: epoch('13:00')},
  ]};
  const {page, errors} = await openBoard(t, {api: {'/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})]}});
  await page.fill('#station-search', '320');
  await page.locator('.train-suggestion').first().click();
  await page.waitForSelector('#detail-content .route-table');
  assert.equal(await page.locator('#detail-content .halt-note').innerText(),
    'Toget er ikke registrert siden Lysaker 11:36. Det skulle vært på Nationaltheatret 11:41. Tidene videre er ikke oppdatert og kan være feil.');
  assert.match(await page.locator('#detail-content .detail-grid').innerText(), /Status[^\n]*\s+Forsinket/i);
  if (process.env.SHOT_DIR) await page.screenshot({path: `${process.env.SHOT_DIR}/silent.png`});
  assert.deepEqual(errors, []);
});

test('et tog før tiden står med minus og planlagt tid, på mobil og i tabellen', async t => {
  const trains = [BASE_TRAINS[0], {no: '4444', origin: 'Asker', destination: 'Lillestrøm', aimed: '12:30', expected: '12:27', started: true}];
  const api = {'/api/sm': () => [200, 'application/xml', smXml(trains)], '/api/et': () => [200, 'application/xml', etXml(trains)]};
  const {page, errors} = await openBoard(t, {api});
  const card = page.locator('#rows .train-row', {hasText: '4444'}).first();
  await card.waitFor();
  assert.equal((await card.locator('.mc-status').innerText()).replace(/\s+/g, ' ').trim(), '−3 min Planlagt 12:30');
  // Landskap og PC: planlagt tid under tiden, og minus i statusen.
  await page.setViewportSize({width: 1280, height: 800});
  await page.waitForFunction(() => document.querySelectorAll('#table-panel thead th').length === 6);
  assert.match(await card.locator('.time-cell').last().innerText(), /12:27\s+(Planlagt )?12:30/);
  assert.equal((await card.locator('.status-cell').innerText()).replace(/\s+/g, ' ').trim(), '−3 min');
  assert.deepEqual(errors, []);
});

test('Røros–Støren: et tog som gikk fra Støren etter tiden og slutter på Røros, kan være forsinket og får ankomsttid på Røros', async t => {
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  // 416 gikk fra Støren 11:30 for 11:25 og slutter på Røros.
  const fare = {train_id: `416:${DATE}`, train_no: 416, company: 'SJN', line_no: 'R60', origin: 'STØ', destination: 'ROS', stopindex: 0, stops: [
    {city: 'STØ', std: epoch('11:25'), atd: epoch('11:30')},
    {city: 'RGN', sta: epoch('11:35'), std: epoch('11:36')},
    {city: 'REI', sta: epoch('12:24'), std: epoch('12:25')},
    {city: 'ROS', sta: epoch('13:03')},
  ]};
  const {page, errors} = await openBoard(t, {place: 'Reitan', api: {
    '/api/sm': () => [200, 'application/xml', '<Siri><ServiceDelivery><StopMonitoringDelivery></StopMonitoringDelivery></ServiceDelivery></Siri>'],
    '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
    '/api/daily-graph-lines': () => [200, 'application/json', JSON.stringify({location: 'REI', lines: []})],
  }});
  const row = page.locator('#rows .train-row', {hasText: '416'}).first();
  await row.waitFor();
  const text = (await row.innerText()).replace(/\s+/g, ' ');
  assert.match(text, /12:24/);
  assert.match(text, /Mulig forsinkelse Støren \+5 min/);
  await row.click();
  await page.waitForSelector('#detail-content .route-table');
  assert.equal(await page.locator('.stretch-note').innerText(), 'Bane NOR har som regel ikke sanntidsdata mellom Røros og Støren. Vi viser det Bane NOR har: planlagte tider, prognoser og registreringer når de finnes. Vi får ankomsttiden når toget kommer fram til Røros. Toget gikk fra Støren 5 min etter tiden: mulig forsinkelse på strekningen.');
  // Reitan har planlagt tid, ikke 5 min lagt til.
  const reitan = page.locator('#detail-content .rt-row', {hasText: 'Reitan'});
  assert.match((await reitan.innerText()).replace(/\s+/g, ' '), /12:24/);
  assert.doesNotMatch((await reitan.innerText()).replace(/\s+/g, ' '), /12:29/);
  if (process.env.SCREENSHOT) await page.screenshot({path: process.env.SCREENSHOT});
  assert.deepEqual(errors, []);
});

test('SKJERMBILDE varsel Røros–Støren', {skip: !process.env.SHOTS}, async t => {
  const epoch = time => new Date(`${DATE}T${time}:00+02:00`).getTime() / 1000;
  const fare = {train_id: `416:${DATE}`, train_no: 416, company: 'SJN', line_no: 'R60', origin: 'STØ', destination: 'ROS', stopindex: 0, stops: [
    {city: 'STØ', std: epoch('11:25'), atd: epoch('11:30')}, {city: 'RGN', sta: epoch('11:35'), std: epoch('11:36')},
    {city: 'KOT', sta: epoch('11:42'), std: epoch('11:43')}, {city: 'HDN', sta: epoch('12:14'), std: epoch('12:15')},
    {city: 'REI', sta: epoch('12:24'), std: epoch('12:25')}, {city: 'GOS', sta: epoch('12:50'), std: epoch('12:51')}, {city: 'ROS', sta: epoch('13:03')}]};
  for (const [name, viewport] of [['mobil', {width: 390, height: 844}], ['landskap', {width: 932, height: 430}]]) {
    const {page} = await openBoard(t, {place: 'Reitan', viewport, api: {
      '/api/sm': () => [200, 'application/xml', '<Siri><ServiceDelivery><StopMonitoringDelivery></StopMonitoringDelivery></ServiceDelivery></Siri>'],
      '/api/togkart': () => [200, 'application/json', JSON.stringify({Fares: [fare]})],
      '/api/daily-graph-lines': () => [200, 'application/json', JSON.stringify({location: 'REI', lines: []})],
    }});
    const row = page.locator('#rows .train-row', {hasText: '416'}).first();
    await row.waitFor();
    await page.screenshot({path: `${process.env.SHOTS}/varsel-tavle-${name}.png`});
    await row.click();
    await page.waitForSelector('#detail-content .route-table');
    await page.waitForTimeout(500);
    await page.locator('#detail-content').screenshot({path: `${process.env.SHOTS}/varsel-tog-${name}.png`});
  }
});

test('bunnteksten har ansvarsfraskrivelse, kilder, opphavsrett og kontakt, og tipssiden forklarer statusene', async t => {
  const {server, url} = await startServer();
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  const page = await context.newPage();
  t.after(async () => { await context.close(); server.close(); });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const footer = page.locator('.site-footer');
  assert.equal(await footer.isVisible(), true);
  const text = (await footer.innerText()).replace(/\s+/g, ' ');
  assert.match(text, /^Togoversikt er en uavhengig tjeneste og er ikke tilknyttet Bane NOR, Entur eller togselskapene\./);
  assert.doesNotMatch(text, /Ansvarsfraskrivelse/);
  assert.match(text, /Norsk lisens for offentlige data \(NLOD\) tilgjengeliggjort av Entur/);
  assert.match(text, /© 2026 Togoversikt/);
  assert.match(await footer.locator('a', {hasText: 'Kontakt'}).getAttribute('href'), /^mailto:/);
  if (process.env.SHOTS) await footer.screenshot({path: `${process.env.SHOTS}/bunntekst-mobil.png`});
  await page.click('#tips-open');
  const tips = page.locator('#tips-dialog');
  await tips.waitFor();
  assert.deepEqual(await tips.locator('h3').allInnerTexts(),
    ['Slik fungerer siden', 'Hva statusene betyr', 'Rutegraftog og OBS-boksen', 'Nyttig å vite', 'Legg Togoversikt på hjemskjermen', 'Snu telefonen for en ryddigere tavle']);
  // Hurtigvalg: én knapp per del, og et trykk tar deg dit.
  assert.equal(await tips.locator('.tips-quick-label').innerText(), 'HURTIGVALG');
  assert.deepEqual(await tips.locator('.tips-quick button').allInnerTexts(),
    ['Slik fungerer siden', 'Statusene', 'Rutegraftog og OBS', 'Nyttig å vite', 'Legg til som app', 'Snu telefonen']);
  if (process.env.SHOTS) await tips.screenshot({path: `${process.env.SHOTS}/tips-mobil.png`});
  const active = () => tips.locator('.tips-quick button.active').allInnerTexts();
  // Åpnet: «Slik fungerer siden» er valgt.
  assert.deepEqual(await active(), ['Slik fungerer siden']);
  assert.equal(await tips.locator('.tips-quick button[aria-current="true"]').count(), 1);
  await tips.locator('.tips-quick button', {hasText: 'Legg til som app'}).click();
  await page.waitForFunction(() => Math.abs(document.getElementById('tips-app').getBoundingClientRect().top - document.getElementById('tips-dialog').getBoundingClientRect().top) < 60);
  assert.deepEqual(await active(), ['Legg til som app']);
  // Ruller du selv, følger valget med.
  await page.waitForTimeout(1300);
  await page.evaluate(() => { const d = document.getElementById('tips-dialog'); d.scrollTop = document.getElementById('tips-statuses').offsetTop - 20; });
  await page.waitForFunction(() => document.querySelector('.tips-quick button.active')?.textContent === 'Statusene');
  // Lukket og åpnet igjen: tilbake til toppen og «Slik fungerer siden».
  await page.click('#tips-close');
  await page.click('#tips-open');
  assert.deepEqual(await active(), ['Slik fungerer siden']);
  // Eksempler på et mulig arbeidstog og OBS-boksen, og bildene finnes.
  assert.deepEqual(await tips.locator('#tips-graph .tips-sub').allInnerTexts(), ['Mulig arbeidstog, tomtog og skiftetog', 'OBS-boksen']);
  for (const image of await tips.locator('#tips-graph img').all()) {
    await image.scrollIntoViewIfNeeded();
    await page.waitForFunction(img => img.complete && img.naturalWidth > 0, await image.elementHandle());
  }
  const statuses = await tips.locator('.tips-status dt').allInnerTexts();
  for (const status of ['I rute', 'Forsinket +5 min', '−5 min', 'Mulig forsinkelse', 'Innstilt', 'Trolig passert', 'Passerer']) assert.ok(statuses.includes(status), status);
  // Statusene står på én linje.
  const tall = await tips.locator('.tips-status dt').evaluateAll(items => items.filter(item => item.getBoundingClientRect().height > 24).map(item => item.textContent));
  assert.deepEqual(tall, []);
  assert.deepEqual(errors, []);
});

// Lager eksempelbildene på tipssiden: SHOTS=public/tips npm run test:e2e -- --test-name-pattern=EKSEMPELBILDER
test('EKSEMPELBILDER til tipssiden', {skip: !process.env.SHOTS}, async t => {
  const between = (no, from, to) => ({journey_id: `graph:${DATE}:6:${no}:${from}:pieces`, train_no: no, line_number: 6,
    origin_code: 'ASR', destination_code: 'SKI', work_hint: true, pieces_read: true,
    route: [{code: 'ASR', time: from, minute: 0}, {code: 'OSL', time: null, minute: null, untimed: true}, {code: 'SKI', time: to, minute: 0}]});
  const passing = [between('55219', '12:30', '13:30')];
  const bundle = {...GRAPH_BUNDLE, passing_work_trains: passing,
    operational_markers: [
      {train_no: '54001', line_number: 6, station_code: 'OSL', time: '11:00', minute: 660, work_hint: true},
      {train_no: '54001', line_number: 6, station_code: 'KVG', time: '15:00', minute: 900, work_hint: true},
    ],
    operational_sections: [{train_no: '54001', line_number: 6, time: '12:00', minute: 720, section_codes: ['OSL', 'KVG']}]};
  const answer = no => ({date: DATE, train_no: no, lines: [6], pieces_read: true, route: passing[0].route.map(({minute, ...stop}) => ({...stop, date: DATE}))});
  const {server, url} = await startServer({
    '/api/daily-graphs-bundle': () => [200, 'application/json', JSON.stringify(bundle)],
    '/api/daily-graph-trains': req => {
      const wanted = new URL(req.url, 'http://x').searchParams.get('trains').split(',');
      return [200, 'application/json', JSON.stringify({date: DATE, trains: wanted.map(item => ({time: item.split('@')[1], ...answer(item.split('@')[0])}))})];
    },
    '/api/daily-graph-train': req => [200, 'application/json', JSON.stringify(answer(new URL(req.url, 'http://x').searchParams.get('train')))],
  });
  const context = await browser.newContext({viewport: {width: 390, height: 844}, deviceScaleFactor: 2});
  t.after(async () => { await context.close(); server.close(); });
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  await page.fill('#station-search', 'Oslo S');
  await page.locator('.suggestion').first().click();
  await page.waitForSelector('#table-panel:not([hidden])');
  const row = page.locator('#rows .train-row', {hasText: '55219'}).first();
  await row.waitFor();
  // Strekningen på én linje.
  assert.equal(await row.locator('.mc-route').evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
  }), 1);
  await row.screenshot({path: `${process.env.SHOTS}/eksempel-arbeidstog.png`});
  const notice = page.locator('#operational-notices .operational-notice').first();
  await notice.waitFor();
  await notice.screenshot({path: `${process.env.SHOTS}/eksempel-obs.png`});
  // Tavla stående og liggende, med de vanlige togene.
  for (const [file, viewport] of [['mobil-staende.png', {width: 390, height: 844}], ['mobil-liggende.png', {width: 844, height: 390}]]) {
    const board = await browser.newContext({viewport, deviceScaleFactor: 2});
    const boardServer = await startServer();
    t.after(async () => { await board.close(); boardServer.server.close(); });
    const view = await board.newPage();
    await view.clock.setFixedTime(NOW);
    await view.goto(boardServer.url);
    await view.fill('#station-search', 'Oslo S');
    await view.locator('.suggestion').first().click();
    await view.waitForSelector('#table-panel:not([hidden])');
    await view.locator('#rows .train-row').first().waitFor();
    await view.waitForTimeout(500);
    if (viewport.width > viewport.height) {
      // Fra Begge/Ankomst/Avgang og ned.
      const top = await view.getByRole('button', {name: 'Begge', exact: true}).evaluate(el => el.getBoundingClientRect().top + window.scrollY);
      await view.evaluate(y => window.scrollTo(0, y - 18), top);
      await view.screenshot({path: `${process.env.SHOTS}/${file}`});
    } else {
      // Fra toppen og ned til kildeteksten under tavla.
      const bottom = await view.locator('.note').first().evaluate(el => el.getBoundingClientRect().bottom + window.scrollY);
      await view.screenshot({path: `${process.env.SHOTS}/${file}`, fullPage: true, clip: {x: 0, y: 0, width: viewport.width, height: Math.ceil(bottom + 16)}});
    }
  }
});
