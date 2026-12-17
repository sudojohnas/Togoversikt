import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { archiveSiri } from '../src/index.js';
import { combineArchives, mergeFare, mergeSiriSnapshot, siriEtFares } from '../src/siri-archive.js';

const OSLO=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
const dateOf=value=>OSLO.format(new Date(value*1000));
const at=iso=>Date.parse(iso)/1000;

function call(kind, code, fields) {
  return `<${kind}><StopPointRef>${code}</StopPointRef><StopPointName>${code}</StopPointName>${
    Object.entries(fields).map(([name,value])=>`<${name}>${value}</${name}>`).join('')}</${kind}>`;
}

function etXml(journeys) {
  return `<?xml version="1.0"?><Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><EstimatedTimetableDelivery>
<EstimatedJourneyVersionFrame>${journeys.join('')}</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
}

function journey({trainNo='421',date='2026-10-08',cancelled=false,recorded=[],estimated=[]}) {
  return `<EstimatedVehicleJourney><LineRef>R70</LineRef><DirectionRef>STK</DirectionRef>
<DatedVehicleJourneyRef>${trainNo}:${date}</DatedVehicleJourneyRef><OriginRef>STØ</OriginRef><OriginName>Støren</OriginName>
<DestinationRef>STK</DestinationRef><DestinationName>Steinkjer</DestinationName><OperatorRef>SJN</OperatorRef>
<ProductCategoryRef>Lt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>${trainNo}</VehicleRef>
${cancelled?'<Cancellation>true</Cancellation>':''}
${recorded.length?`<RecordedCalls>${recorded.join('')}</RecordedCalls>`:''}<EstimatedCalls>${estimated.join('')}</EstimatedCalls>
<IsCompleteStopSequence>true</IsCompleteStopSequence></EstimatedVehicleJourney>`;
}

const departed=journey({
  recorded:[call('RecordedCall','STØ',{AimedDepartureTime:'2026-10-08T05:00:00+02:00',ActualDepartureTime:'2026-10-08T05:01:30+02:00',DeparturePlatformName:'2'})],
  estimated:[
    call('EstimatedCall','LDM',{AimedArrivalTime:'2026-10-08T05:13:00+02:00',ExpectedArrivalTime:'2026-10-08T05:15:00+02:00',
      AimedDepartureTime:'2026-10-08T05:14:00+02:00',ExpectedDepartureTime:'2026-10-08T05:16:00+02:00',ArrivalPlatformName:'1',DeparturePlatformName:'1'}),
    call('EstimatedCall','STK',{AimedArrivalTime:'2026-10-08T06:30:00+02:00',ExpectedArrivalTime:'2026-10-08T06:31:00+02:00',ArrivalPlatformName:'1'}),
  ],
});

test('reads journeys, actual times and cancellations from SIRI ET', () => {
  const cancelled=journey({trainNo:'1760',cancelled:true,estimated:[
    call('EstimatedCall','LDM',{AimedDepartureTime:'2026-10-08T06:59:00+02:00',DeparturePlatformName:'1'}),
    call('EstimatedCall','LER',{AimedArrivalTime:'2026-10-08T07:30:00+02:00'}),
  ]});
  const partly=journey({trainNo:'423',estimated:[
    call('EstimatedCall','LDM',{AimedDepartureTime:'2026-10-08T06:19:00+02:00',DepartureStatus:'cancelled'}),
    call('EstimatedCall','STK',{AimedArrivalTime:'2026-10-08T07:30:00+02:00'}),
  ]});
  const [first,second,third]=siriEtFares(etXml([departed,cancelled,partly]));
  assert.deepEqual(first,{train_no:'421',train_id:'siri:421:2026-10-08',origin:'STØ',destination:'STK',line_no:'R70',company:'SJN',
    train_type:'Lt',train_kind:'PT',service_feature:'passengerTrain',source:'Bane NOR SIRI ET',stopindex:0,stops:[
      {city:'STØ',track:'2',std:at('2026-10-08T05:00:00+02:00'),atd:at('2026-10-08T05:01:30+02:00')},
      {city:'LDM',track:'1',sta:at('2026-10-08T05:13:00+02:00'),std:at('2026-10-08T05:14:00+02:00'),
        eta:at('2026-10-08T05:15:00+02:00'),etd:at('2026-10-08T05:16:00+02:00')},
      {city:'STK',track:'1',sta:at('2026-10-08T06:30:00+02:00'),eta:at('2026-10-08T06:31:00+02:00')},
    ]});
  assert.ok(second.stops.every(stop=>stop.cancel==='Y'));
  assert.equal(second.stopindex,undefined);
  assert.deepEqual(third.stops.map(stop=>stop.cancel),['Y',undefined]);
});

test('keeps actual times and stops that a later SIRI snapshot no longer lists', () => {
  const [before]=siriEtFares(etXml([departed]));
  // Senere: feeden har kuttet den første, passerte stasjonen.
  const later=journey({recorded:[call('RecordedCall','LDM',{AimedArrivalTime:'2026-10-08T05:13:00+02:00',ActualArrivalTime:'2026-10-08T05:15:10+02:00',
    AimedDepartureTime:'2026-10-08T05:14:00+02:00',ActualDepartureTime:'2026-10-08T05:16:20+02:00'})],
  estimated:[call('EstimatedCall','STK',{AimedArrivalTime:'2026-10-08T06:30:00+02:00',ExpectedArrivalTime:'2026-10-08T06:33:00+02:00'})]});
  const [after]=siriEtFares(etXml([later]));
  const merged=mergeFare(before,after);
  assert.deepEqual(merged.stops.map(stop=>stop.city),['STØ','LDM','STK']);
  assert.equal(merged.stops[0].atd,at('2026-10-08T05:01:30+02:00'));
  assert.equal(merged.stops[1].atd,at('2026-10-08T05:16:20+02:00'));
  assert.equal(merged.stops[2].eta,at('2026-10-08T06:33:00+02:00'));
  assert.equal(merged.stopindex,1);
  // En faktisk tid forsvinner ikke om et senere øyeblikksbilde mangler den.
  const [withoutActual]=siriEtFares(etXml([journey({estimated:[call('EstimatedCall','LDM',{AimedArrivalTime:'2026-10-08T05:13:00+02:00',
    AimedDepartureTime:'2026-10-08T05:14:00+02:00'})]})]));
  assert.equal(mergeFare(merged,withoutActual).stops.find(stop=>stop.city==='LDM').atd,at('2026-10-08T05:16:20+02:00'));
  // Samme øyeblikksbilde to ganger endrer ingenting.
  assert.deepEqual(mergeFare(merged,after),merged);
});

test('files a journey under every date it touches and reports only changed archives', () => {
  const night=journey({trainNo:'137',estimated:[
    call('EstimatedCall','OSL',{AimedDepartureTime:'2026-10-08T23:14:00+02:00'}),
    call('EstimatedCall','HLD',{AimedArrivalTime:'2026-10-09T00:46:00+02:00'}),
  ]});
  const fares=siriEtFares(etXml([departed,night]));
  const dates=['2026-10-08','2026-10-09'];
  const changed=mergeSiriSnapshot(new Map(),fares,dates,dateOf,'2026-10-09T00:10:00.000Z');
  assert.deepEqual(changed.get('2026-10-08').Fares.map(fare=>fare.train_no),['421','137']);
  assert.deepEqual(changed.get('2026-10-09').Fares.map(fare=>fare.train_no),['137']);
  assert.equal(mergeSiriSnapshot(changed,fares,dates,dateOf,'2026-10-09T00:13:00.000Z').size,0);
  // En dato uten tog får ikke noe tomt arkiv.
  assert.equal(mergeSiriSnapshot(new Map(),[],dates,dateOf,'x').size,0);
});

test('combines the Togkart and SIRI archives with one journey per train', () => {
  const togkart={Fares:[
    {train_no:421,train_id:'421:2026-10-08',stops:[{city:'STØ',std:at('2026-10-08T05:00:00+02:00')}]},
    {train_no:5782,train_id:'5782:2026-10-08',stops:[{city:'BO',std:at('2026-10-08T01:00:00+02:00'),atd:at('2026-10-08T01:02:00+02:00')}]},
  ]};
  const [siri]=siriEtFares(etXml([departed]));
  const fares=combineArchives(togkart,{Fares:[siri]},dateOf);
  assert.equal(fares.length,2);
  assert.equal(fares.find(fare=>String(fare.train_no)==='421').source,'Bane NOR SIRI ET');
  assert.equal(fares.find(fare=>String(fare.train_no)==='5782').train_id,'5782:2026-10-08');
  // Like mange faktiske tider: Togkart beholdes.
  assert.equal(combineArchives({Fares:[{...togkart.Fares[0],stops:[{...togkart.Fares[0].stops[0],atd:1}]}]},{Fares:[siri]},dateOf)[0].train_id,'421:2026-10-08');
});

test('the scheduled job archives SIRI ET every third minute and the archive endpoint serves it', async () => {
  const originalFetch=globalThis.fetch;
  const values=new Map(), writeOptions=[];
  const store={
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value,options){ values.set(key,value); if(key.startsWith('siri-archive:')) writeOptions.push(options); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  const fetched=[];
  globalThis.fetch=async (url,options={})=>{
    fetched.push(String(url));
    if(String(url).includes('EstimatedTimetable')) return new Response(etXml([departed]));
    if(String(url).includes('getongoing')) return new Response('nede',{status:503});
    return new Response(null,{status:200,headers:{ETag:'"same"'}});
  };
  try {
    const run=async iso=>{ const waits=[]; await worker.scheduled({scheduledTime:Date.parse(iso)},{ROUTE_GRAPHS:store},{waitUntil(p){waits.push(p);}}); await Promise.all(waits); };
    // Minutt 0 og 1 er rutegrafrunder: ingen SIRI-nedlasting.
    await run('2026-10-08T06:00:00+02:00');
    await run('2026-10-08T06:01:00+02:00');
    assert.ok(!fetched.some(url=>url.includes('EstimatedTimetable')));
    await run('2026-10-08T06:11:00+02:00');
    assert.equal(fetched.filter(url=>url.includes('EstimatedTimetable')).length,1);
    const stored=JSON.parse(values.get('siri-archive:v1:2026-10-08'));
    assert.equal(stored.Fares[0].train_no,'421');
    assert.equal(values.has('siri-archive:v1:2026-10-07'),false);
    assert.equal(writeOptions.length,1);
    assert.ok(writeOptions.every(options=>Number.isInteger(options?.expiration)));
    // Togkart nede (minutt 8): SIRI-arkivet lagres likevel.
    values.delete('siri-archive:v1:2026-10-08');
    await run('2026-10-08T06:08:00+02:00');
    assert.ok(values.has('siri-archive:v1:2026-10-08'));
    assert.deepEqual(JSON.parse(values.get('cron-status:last-error')).problems,['Togkart-arkiv: Togkart svarte 503']);

    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart-archive?date=2026-10-08'),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200);
    const archive=await response.json();
    assert.equal(archive.Fares.length,1);
    assert.equal(archive.Fares[0].source,'Bane NOR SIRI ET');
    // Datoen er mer enn ett døgn tilbake og endres ikke lenger.
    assert.equal(archive.complete,true);
    assert.match(response.headers.get('Cache-Control'),/max-age=86400/);
    const none=await worker.fetch(new Request('https://togoversikt.no/api/togkart-archive?date=2026-10-01'),{ROUTE_GRAPHS:store},{});
    assert.equal(none.status,404);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the SIRI archive fails clearly when the feed is unavailable', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async ()=>new Response('feil',{status:500});
  try {
    await assert.rejects(archiveSiri(new Date('2026-10-08T06:11:00+02:00'),{async get(){ return null; },async put(){}}),/SIRI ET svarte 500/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the browser reads an archived SIRI journey with its own source and category', async () => {
  const { parseTogkart } = await import('../frontend/data.js');
  const { readFileSync } = await import('node:fs');
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
  try {
    const [fare]=siriEtFares(etXml([departed]));
    const {journeys:[parsed]}=await parseTogkart({Fares:[fare]});
    assert.equal(parsed.source,'Bane NOR SIRI ET');
    assert.equal(parsed.category,'Persontog');
    assert.equal(parsed.route[0].actual_departure_iso,'2026-10-08T05:01:30+02:00');
    assert.equal(parsed.route[1].platform,'1');
    const {journeys:[freight]}=await parseTogkart({Fares:[{...fare,service_feature:'freightTrain',train_type:''}]});
    assert.equal(freight.category,'Godstog');
  } finally {
    globalThis.fetch=originalFetch;
  }
});
