import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { BASE_TRAINS, DATE, EMPTY_PT, GRAPH_BUNDLE, GRAPH_LINES, NOW, etXml, smXml } from './fixtures.mjs';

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
    let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname.startsWith('/api/')) {
      const handler = handlers[pathname];
      const [status, type, body] = handler ? handler(req) : [404, 'application/json', '{}'];
      res.writeHead(status, {'content-type': type});
      return res.end(body);
    }
    if (pathname === '/') pathname = '/index.html';
    const file = path.join(root, pathname);
    if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {'content-type': types[path.extname(file)] || 'text/plain'});
    res.end(await readFile(file));
  });
  await new Promise(resolve => server.listen(0, resolve));
  return {server, url: `http://localhost:${server.address().port}`};
}

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function openBoard(t, {api, viewport = {width: 390, height: 844}} = {}) {
  const {server, url} = await startServer(api);
  const context = await browser.newContext({viewport});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  await page.fill('#location', 'Oslo S');
  await page.locator('.suggestion').first().click();
  await page.waitForSelector('#table-panel:not([hidden])');
  t.after(async () => { await context.close(); server.close(); });
  return {page, errors};
}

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

test('åpner togdetaljer og lukker dem igjen', async t => {
  const {page, errors} = await openBoard(t);
  await page.locator('#rows .train-row', {hasText: '823'}).click();
  await page.waitForSelector('#detail[open] .detail-head');
  assert.match(await page.locator('.detail-head h2').innerText(), /Tog 823/);
  await page.click('#close-detail');
  assert.equal(await page.locator('#detail').getAttribute('open'), null);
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

test('viser store lister i porsjoner, og Neste døgn til slutt', async t => {
  const many = Array.from({length: 200}, (_, index) => {
    const minute = 5 + index;
    const time = `${String(12 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    return {no: String(5000 + index), origin: 'Asker', destination: 'Lillestrøm', aimed: time, started: true};
  });
  const {page} = await openBoard(t, {api: {'/api/sm': () => [200, 'application/xml', smXml(many)], '/api/et': () => [200, 'application/xml', etXml(many)]}});
  assert.equal(await page.locator('#rows .train-row').count(), 150);
  assert.match(await page.locator('#show-more-btn').innerText(), /50 til/);
  assert.ok(await page.locator('#next-day').isHidden());
  await page.click('#show-more-btn');
  assert.equal(await page.locator('#rows .train-row').count(), 200);
  assert.ok(await page.locator('#show-more').isHidden());
  assert.ok(await page.locator('#next-day').isVisible());
  await page.click('#next-day-btn');
  await page.waitForSelector('#table-panel:not([hidden])');
  assert.equal(await page.locator('#date').inputValue(), '2026-06-16');
  assert.equal(await page.locator('#from').inputValue(), '00:00');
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
    const stop = page.locator('#detail .route-stop.selected');
    await stop.waitFor();
    assert.match(await stop.innerText(),new RegExp(`spor ${expectedTrack}\\b`));
    assert.deepEqual(errors,[]);
  });
}
