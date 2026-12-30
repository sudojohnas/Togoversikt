import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveFeeds, estimatedTimetableFor, filterTogkartPayload, indexEstimatedTimetable } from '../src/live-feeds.js';
import { filterEstimatedTimetableByTrains, filterEstimatedTimetableXml } from '../src/pt-filter.js';

const call=(code,kind='EstimatedCall')=>`<${kind}><StopPointRef>${code}</StopPointRef><AimedDepartureTime>2026-12-22T12:00:00+01:00</AimedDepartureTime></${kind}>`;
const journey=(no,codes)=>`<EstimatedVehicleJourney><DatedVehicleJourneyRef>${no}:2026-12-22</DatedVehicleJourneyRef><VehicleRef>${no}</VehicleRef>`
  +`<RecordedCalls>${call(codes[0],'RecordedCall')}</RecordedCalls><EstimatedCalls>${codes.slice(1).map(code=>call(code)).join('')}</EstimatedCalls></EstimatedVehicleJourney>`;
const ET=`<?xml version="1.0" encoding="UTF-8"?><Siri><ServiceDelivery><ResponseTimestamp>2026-12-22T12:00:00+01:00</ResponseTimestamp><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>\n`
  +[journey(601,['OSL','DRM','ÅL','BRG']),journey(5509,['ALB','ÅL','BRG']),journey(2150,['SKØ','OSL','LLS']),journey(41621,['MAG','KVG'])].join('\n')
  +`\n</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
const bytes=new TextEncoder().encode(ET);

test('ET held ready answers exactly as the filters on the whole file', () => {
  const index=indexEstimatedTimetable(bytes);
  assert.equal(index.journeys.length,4);
  for(const code of ['OSL','BRG','ÅL','SKØ','KVG','XYZ']) {
    assert.equal(estimatedTimetableFor(index,{locationCode:code}),filterEstimatedTimetableXml(ET,code),code);
  }
  for(const trains of [['601'],['5509','41621'],['999']]) {
    assert.equal(estimatedTimetableFor(index,{trainNumbers:trains}),filterEstimatedTimetableByTrains(ET,trains),trains.join());
  }
  assert.equal(estimatedTimetableFor(index),ET);
});

test('Togkart held ready answers per place or per train', () => {
  const payload={Fares:[{train_no:1,origin:'OSL',destination:'DRM',stops:[{city:'OSL'},{city:'SKØ'},{city:'DRM'}]},{train_no:2,origin:'BRG',destination:'VSS',stops:[]}]};
  assert.deepEqual(filterTogkartPayload(payload,'SKØ').Fares.map(fare=>fare.train_no),[1]);
  assert.deepEqual(filterTogkartPayload(payload,'BRG').Fares.map(fare=>fare.train_no),[2]);
  assert.deepEqual(filterTogkartPayload(payload,'','2').Fares.map(fare=>fare.train_no),[2]);
  assert.deepEqual(filterTogkartPayload(payload,'','9').Fares,[]);
  assert.deepEqual(filterTogkartPayload(payload,'','2,1,9').Fares.map(fare=>fare.train_no),[1,2]);
});

// maxWait: long enough that a busy machine does not run out of it, unless the
// test is about the wait.
function harness({env={},store=new Map(),fetcher,maxWait=2000}={}) {
  let clock=Date.parse('2026-12-22T12:00:00Z');
  const calls=[], alarms=[], background=[];
  let etBody=ET, togkartFares=[{train_no:601,origin:'OSL',destination:'BRG',stops:[{city:'OSL'}]}], failing=false;
  const feeds=new LiveFeeds({storage:{setAlarm:async at=>alarms.push(at),get:async key=>store.get(key),put:async (key,value)=>{ store.set(key,value); },getAlarm:async()=>alarms.at(-1) ?? null},
    waitUntil:promise=>background.push(promise)},env,{
    now:()=>clock,maxWait,
    fetcher:fetcher || (async url=>{
      calls.push(String(url));
      if(failing) return new Response('nede',{status:503});
      return String(url).includes('getongoing') ? Response.json({Fares:togkartFares}) : new Response(etBody);
    }),
  });
  const get=async path=>feeds.fetch(new Request(`https://live.internal${path}`));
  return {feeds,get,calls,alarms,background,
    tick:ms=>{ clock+=ms; },
    setEt:body=>{ etBody=body; },
    setFares:fares=>{ togkartFares=fares; },
    fail:value=>{ failing=value; }};
}

test('the live feeds fetch once, answer from memory, and refresh in the background', async () => {
  const h=harness();
  const first=await h.get('/et?StopPointRef=OSL');
  assert.equal(first.status,200);
  assert.equal(await first.text(),filterEstimatedTimetableXml(ET,'OSL'));
  assert.equal(first.headers.get('X-Togoversikt-Age'),'0');
  assert.equal(h.calls.length,1);
  // Within 30 seconds: from memory, no new fetch.
  h.tick(20000);
  assert.equal(await (await h.get('/et?TrainNumbers=5509')).text(),filterEstimatedTimetableByTrains(ET,['5509']));
  assert.equal(h.calls.length,1);
  // Older than 30 seconds: answered at once, fetched again in the background.
  h.tick(20000);
  h.setEt(ET.replace('<VehicleRef>601</VehicleRef>','<VehicleRef>601</VehicleRef><Cancellation>true</Cancellation>'));
  const stale=await h.get('/et?StopPointRef=OSL');
  assert.equal(stale.headers.get('X-Togoversikt-Age'),'40');
  assert.doesNotMatch(await stale.text(),/Cancellation/);
  await Promise.all(h.background);
  assert.equal(h.calls.length,2);
  assert.match(await (await h.get('/et?StopPointRef=OSL')).text(),/Cancellation/);
  // Togkart on its own.
  const togkart=await (await h.get('/togkart?location=OSL')).json();
  assert.deepEqual(togkart.Fares.map(fare=>fare.train_no),[601]);
  assert.deepEqual((await (await h.get('/togkart?train=1')).json()).Fares,[]);
  assert.equal(h.calls.filter(url=>url.includes('getongoing')).length,1);
});

test('the live feeds wait for Bane NOR after a quiet spell, and keep the last answer when it fails', async () => {
  const h=harness();
  await h.get('/et?StopPointRef=OSL');
  // Two minutes without use: the answer is too old to show at once.
  h.tick(120000);
  h.setEt(ET.replace('<VehicleRef>2150</VehicleRef>','<VehicleRef>2150</VehicleRef><Cancellation>true</Cancellation>'));
  assert.match(await (await h.get('/et?StopPointRef=OSL')).text(),/Cancellation/);
  assert.equal(h.calls.length,2);
  // Bane NOR down: the last answer for up to 15 minutes, then an error.
  h.fail(true);
  h.tick(120000);
  const kept=await h.get('/et?StopPointRef=OSL');
  assert.equal(kept.status,200);
  assert.equal(kept.headers.get('X-Togoversikt-Age'),'120');
  h.tick(15*60000);
  const failed=await h.get('/et?StopPointRef=OSL');
  assert.equal(failed.status,502);
  assert.match((await failed.json()).detail,/SIRI ET svarte 503/);
  // Nothing fetched yet and Bane NOR down: an error at once.
  const cold=harness();
  cold.fail(true);
  assert.equal((await cold.get('/togkart?location=OSL')).status,502);
});

test('the live feeds keep themselves fresh while in use, and sleep after ten quiet minutes', async () => {
  const h=harness();
  await h.get('/togkart?location=OSL');
  assert.equal(h.alarms.length,1);
  // Several requests before the alarm: still one alarm.
  await h.get('/togkart?location=OSL');
  assert.equal(h.alarms.length,1);
  h.tick(25000);
  await h.feeds.alarm();
  // Both feeds fetched, and the next alarm set.
  assert.equal(h.calls.filter(url=>url.includes('EstimatedTimetable')).length,1);
  assert.equal(h.calls.filter(url=>url.includes('getongoing')).length,2);
  assert.equal(h.alarms.length,2);
  h.tick(11*60000);
  await h.feeds.alarm();
  assert.equal(h.alarms.length,2);
  assert.equal(h.calls.length,3);
});

test('only one fetch at a time, however many ask', async () => {
  const h=harness();
  const answers=await Promise.all(['OSL','BRG','ÅL','KVG'].map(code=>h.get(`/et?StopPointRef=${encodeURIComponent(code)}`)));
  assert.ok(answers.every(answer=>answer.status===200));
  assert.equal(h.calls.length,1);
  assert.equal(await answers[2].text(),filterEstimatedTimetableXml(ET,'ÅL'));
});

test('Togkart is held ready when nobody uses the site, and the whole ET is not fetched', async () => {
  const store=new Map(), h=harness({env:{KEEP_READY:'1'},store});
  await h.get('/togkart?location=OSL');
  h.tick(11*60000);
  const asked=h.calls.length;
  await h.feeds.alarm();
  assert.deepEqual(h.calls.slice(asked).map(url=>url.includes('getongoing')),[true]);
  assert.equal(h.alarms.at(-1)-h.alarms[0],11*60000+25000,'again in 50 seconds');
  // Cloudflare has emptied the memory: the stored copy answers, without Bane NOR.
  const woken=harness({env:{KEEP_READY:'1'},store});
  woken.tick(11*60000+40000);
  const answer=await woken.get('/togkart?location=OSL');
  assert.equal(answer.headers.get('X-Togoversikt-Age'),'40');
  assert.deepEqual((await answer.json()).Fares.map(fare=>fare.train_no),[601]);
  await Promise.all(woken.background);
  assert.ok(woken.calls.every(url=>url.includes('getongoing')));
});

test('the memory emptied while the site is in use: the next round fetches both feeds', async () => {
  const store=new Map(), h=harness({store});
  await h.get('/togkart?location=OSL');
  const woken=harness({store});
  woken.tick(25000);
  await woken.feeds.alarm();
  assert.equal(woken.calls.length,2);
});

test('a board does not wait long for Bane NOR: the last answer, or an error at once', async () => {
  const slow=()=>new Promise(resolve=>setTimeout(()=>resolve(new Response(ET)),200));
  let hang=false;
  const h=harness({maxWait:60,fetcher:async()=>hang ? slow() : new Response(ET)});
  await h.get('/et?StopPointRef=OSL');
  hang=true;
  h.tick(120000);
  const kept=await h.get('/et?StopPointRef=OSL');
  assert.equal(kept.status,200);
  assert.equal(kept.headers.get('X-Togoversikt-Age'),'120');
  // The slow answer came in the background, for the next board.
  await Promise.all(h.background);
  assert.equal((await h.get('/et?StopPointRef=OSL')).headers.get('X-Togoversikt-Age'),'0');
  const cold=harness({maxWait:60,fetcher:slow});
  assert.equal((await cold.get('/et?StopPointRef=OSL')).status,502);
  await Promise.all(cold.background);
});

test('/status tells how old the data is without counting as use, and starts a stopped round', async () => {
  const store=new Map(), h=harness({env:{KEEP_READY:'1'},store});
  await h.get('/togkart?location=OSL');
  const used=h.feeds.lastUsed, calls=h.calls.length;
  h.tick(30000);
  const status=await (await h.get('/status')).json();
  assert.equal(status.keep_ready,true);
  assert.ok(status.togkart_at);
  assert.equal(status.et_at,null);
  assert.equal(h.feeds.lastUsed,used);
  assert.equal(h.calls.length,calls);
  // No alarm set (it has been lost): the question sets one.
  const stopped=harness({env:{KEEP_READY:'1'},store});
  await stopped.get('/status');
  assert.equal(stopped.alarms.length,1);
});
