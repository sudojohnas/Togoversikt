import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { archiveSiri, archiveTogkart } from '../src/index.js';
import { archiveStore } from '../src/archive-store.js';
import { fakeD1 } from './helpers/fake-d1.js';

const at=iso=>Date.parse(iso)/1000;
function kvStore(initial=new Map()) {
  const values=new Map(initial);
  return {values,
    async get(key,type){ const value=values.get(key); return value==null?null:type==='json'?JSON.parse(value):value; },
    async put(key,value){ values.set(key,value); },
    async list({prefix=''}={}){ return {keys:[...values.keys()].filter(key=>key.startsWith(prefix)).map(name=>({name})),list_complete:true}; }};
}

// Togkart through an evening and past midnight: 137 Oslo S–Halden arrives
// after midnight, 601 Oslo S–Bergen runs on, 5509 is dropped by Togkart.
function togkartRound(round) {
  const fares=[{train_no:137,train_id:'137:2026-10-08',origin:'OSL',destination:'HLD',stopindex:round>=2?1:0,stops:[
    {city:'OSL',std:at('2026-10-08T23:14:00+02:00'),atd:at('2026-10-08T23:15:00+02:00')},
    {city:'HLD',sta:at('2026-10-09T00:46:00+02:00'),...(round>=2?{ata:at('2026-10-09T00:48:01+02:00')}:{})}]},
  {train_no:601,train_id:'601:2026-10-08',origin:'OSL',destination:'BRG',stopindex:0,stops:[
    {city:'OSL',std:at('2026-10-08T23:25:00+02:00'),atd:at('2026-10-08T23:26:10+02:00')},
    {city:'DRM',sta:at('2026-10-09T00:05:00+02:00'),...(round>=1?{ata:at('2026-10-09T00:06:00+02:00')}:{eta:at('2026-10-09T00:06:00+02:00')})},
    {city:'BRG',sta:at('2026-10-09T06:40:00+02:00')}]}];
  if(round<1) fares.push({train_no:5509,train_id:'5509:2026-10-08',origin:'ALB',destination:'BRG',stops:[
    {city:'ALB',std:at('2026-10-08T22:00:00+02:00'),atd:at('2026-10-08T22:01:00+02:00')},{city:'BRG',sta:at('2026-10-08T23:50:00+02:00')}]});
  return {Fares:fares};
}
const siriCall=(kind,code,fields)=>`<${kind}><StopPointRef>${code}</StopPointRef>${Object.entries(fields).map(([k,v])=>`<${k}>${v}</${k}>`).join('')}</${kind}>`;
function siriRound(round) {
  const journey=(no,head,calls)=>`<EstimatedVehicleJourney><LineRef>L1</LineRef><DatedVehicleJourneyRef>${no}:2026-10-08</DatedVehicleJourneyRef><VehicleRef>${no}</VehicleRef>${head}${calls}</EstimatedVehicleJourney>`;
  const j601=journey(601,'<OperatorRef>VY</OperatorRef>',`<RecordedCalls>${siriCall('RecordedCall','OSL',{AimedDepartureTime:'2026-10-08T23:25:00+02:00',ActualDepartureTime:'2026-10-08T23:26:12+02:00'})}${
    round>=1?siriCall('RecordedCall','DRM',{AimedArrivalTime:'2026-10-09T00:05:00+02:00',ActualArrivalTime:'2026-10-09T00:06:02+02:00'}):''}</RecordedCalls><EstimatedCalls>${
    round<1?siriCall('EstimatedCall','DRM',{AimedArrivalTime:'2026-10-09T00:05:00+02:00',ExpectedArrivalTime:'2026-10-09T00:06:00+02:00'}):''}${
    siriCall('EstimatedCall','BRG',{AimedArrivalTime:'2026-10-09T06:40:00+02:00',ExpectedArrivalTime:'2026-10-09T06:41:00+02:00'})}</EstimatedCalls>`);
  const j2150=journey(2150,'',`<EstimatedCalls>${siriCall('EstimatedCall','SKØ',{AimedDepartureTime:'2026-10-09T00:10:00+02:00'})}${siriCall('EstimatedCall','LLS',{AimedArrivalTime:'2026-10-09T00:40:00+02:00'})}</EstimatedCalls>`);
  return `<Siri><ServiceDelivery><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>${j601}${round>=1?j2150:''}</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
}
async function withFeeds(round, run) {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url).includes('getongoing') ? Response.json(togkartRound(round)) :
    String(url).includes('EstimatedTimetable') ? new Response(siriRound(round)) : new Response('<Siri></Siri>');
  try { return await run(); } finally { globalThis.fetch=originalFetch; }
}
const read=async(env,query)=>{
  const response=await worker.fetch(new Request(`https://togoversikt.no/api/togkart-archive?${query}`),env,{waitUntil(){}});
  const body=await response.json();
  if(body.Fares) body.Fares.sort((a,b)=>String(a.train_id).localeCompare(String(b.train_id)));
  return {status:response.status,body};
};

test('the archive in D1 gives the same answers as the archive in KV, round by round', async () => {
  // KV holds the first round from before the switch to D1.
  const before=kvStore();
  await withFeeds(0,()=>Promise.all([archiveTogkart(new Date('2026-10-08T23:58:00+02:00'),before),archiveSiri(new Date('2026-10-08T23:58:00+02:00'),before)]));
  const kvOnly=kvStore(before.values), withD1=kvStore(before.values), db=fakeD1();
  const times=['2026-10-09T00:10:00+02:00','2026-10-09T00:20:00+02:00','2026-10-09T00:50:00+02:00','2026-10-09T00:53:00+02:00'];
  const written=[];
  for(const [i,time] of times.entries()) {
    const round=Math.min(i+1,2);
    await withFeeds(round,async()=>{
      await archiveTogkart(new Date(time),kvOnly);
      await archiveSiri(new Date(time),kvOnly);
      written.push((await archiveTogkart(new Date(time),withD1,db)).dates);
      await archiveSiri(new Date(time),withD1,db);
    });
    for(const query of ['date=2026-10-08','date=2026-10-09','date=2026-10-08&location=HLD','date=2026-10-08&location=DRM',
      'date=2026-10-09&location=SK%C3%98','date=2026-10-08&location=BRG','date=2026-10-08&trains=601,5509','date=2026-10-07']) {
      const kv=await read({ROUTE_GRAPHS:kvOnly},query), d1=await read({ROUTE_GRAPHS:withD1,ARCHIVE:db},query);
      delete kv.body.fare_count; delete d1.body.fare_count;
      assert.deepEqual(d1,kv,`${time} ${query}`);
    }
  }
  // D1 never wrote to KV.
  assert.deepEqual([...withD1.values.keys()].sort(),[...before.values.keys()].sort());
  // The first round wrote every journey, including 5509 from KV that
  // Togkart had dropped; later rounds only what changed.
  const day=rounds=>rounds.find(item=>item.date==='2026-10-08');
  assert.equal(day(written[0]).written,3);
  assert.equal(day(written[1]).written,1);
  assert.equal(day(written[2]).complete,false);
  assert.equal(day(written[3]).written,0);
  const archive=(await read({ARCHIVE:db},'date=2026-10-08')).body;
  assert.deepEqual(archive.Fares.filter(fare=>fare.train_id.startsWith('5509')).length,1);
  const halden=(await read({ARCHIVE:db},'date=2026-10-08&location=HLD')).body;
  assert.deepEqual(halden.Fares.map(fare=>fare.train_no),[137]);
  assert.equal(halden.Fares[0].stops.at(-1).ata,at('2026-10-09T00:48:01+02:00'));
  assert.ok(halden.fare_count>=3);
});

test('a finished day in D1 is not written again, and its dates are listed', async () => {
  const db=fakeD1(), store=archiveStore({db,kvKey:{togkart:d=>`t:${d}`,siri:d=>`s:${d}`}});
  await store.save('togkart','2026-10-08',{date:'2026-10-08',Fares:[{train_no:1,train_id:'1',stops:[{city:'OSL',std:at('2026-10-08T10:00:00+02:00')}]}],archived_at:'x',complete:true},null);
  await withFeeds(2,async()=>{
    const result=await archiveTogkart(new Date('2026-10-09T00:10:00+02:00'),null,db);
    assert.deepEqual(result.dates.find(item=>item.date==='2026-10-08'),{date:'2026-10-08',complete:true,fares:1});
  });
  const days=await worker.fetch(new Request('https://togoversikt.no/api/archive-days'),{ARCHIVE:db},{});
  assert.deepEqual((await days.json()).dates,['2026-10-08','2026-10-09']);
  // Old dates are deleted.
  assert.equal(await store.deleteBefore('2026-10-09'),1);
  assert.deepEqual(await store.dates(),['2026-10-09']);
});

test('the archive is read from KV when D1 fails or does not have the date', async () => {
  const kv=kvStore(new Map([['togkart-archive:v1:2026-10-01',JSON.stringify({date:'2026-10-01',Fares:[{train_no:9,train_id:'9',stops:[{city:'OSL',std:at('2026-10-01T10:00:00+02:00')}]}],complete:true})]]));
  const db=fakeD1();
  const fromKv=await read({ROUTE_GRAPHS:kv,ARCHIVE:db},'date=2026-10-01&location=OSL');
  assert.equal(fromKv.status,200);
  assert.deepEqual(fromKv.body.Fares.map(fare=>fare.train_no),[9]);
  assert.equal(fromKv.body.fare_count,1);
  const broken={prepare(){ throw new Error('D1 nede'); },batch(){ return Promise.reject(new Error('D1 nede')); }};
  const fallback=await read({ROUTE_GRAPHS:kv,ARCHIVE:broken},'date=2026-10-01');
  assert.deepEqual(fallback.body.Fares.map(fare=>fare.train_no),[9]);
  assert.equal((await read({ROUTE_GRAPHS:kv,ARCHIVE:db},'date=2026-10-01&location=1')).status,400);
});
