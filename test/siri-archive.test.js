import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { archiveSiri } from '../src/index.js';
import { parseTogkart } from '../frontend/data.js';
import { applyEnturActuals, combineArchives, enturActuals, mergeFare, mergeSiriSnapshot, siriEtFares } from '../src/siri-archive.js';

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

test('a stop with only its arrival or its departure cancelled is kept apart from a cancelled stop', async () => {
  const stop=(code,ArrivalStatus,DepartureStatus)=>call('EstimatedCall',code,{AimedArrivalTime:'2026-10-08T06:19:00+02:00',ArrivalStatus,
    AimedDepartureTime:'2026-10-08T06:20:00+02:00',DepartureStatus});
  const [fare]=siriEtFares(etXml([journey({estimated:[stop('KOP','arrived','cancelled'),stop('SNV','cancelled','cancelled'),stop('REN','cancelled','delayed'),stop('HMR','onTime','onTime')]})]));
  assert.deepEqual(fare.stops.map(item=>item.cancel),['D','Y','A',undefined]);
  // The page reads the archive back the same way.
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>Response.json([]);
  let route;
  try { route=(await parseTogkart({Fares:[fare]})).journeys[0].route; } finally { globalThis.fetch=originalFetch; }
  assert.deepEqual(route.map(item=>[item.status_raw==='cancelled',Boolean(item.arrival_cancelled),Boolean(item.departure_cancelled)]),
    [[false,false,true],[true,false,false],[false,true,false],[false,false,false]]);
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

// Entur: samme reise ferdig kjørt, med faktisk ankomst på endestasjonen.
// Entur oppgir planlagte tider i hele minutter.
const enturFinished=journey({recorded:[
  call('RecordedCall','NSR:Quay:1',{AimedDepartureTime:'2026-10-08T05:00:00+02:00',ActualDepartureTime:'2026-10-08T05:01:30+02:00'}),
  call('RecordedCall','NSR:Quay:2',{AimedArrivalTime:'2026-10-08T05:13:00+02:00',ActualArrivalTime:'2026-10-08T05:15:05+02:00',
    AimedDepartureTime:'2026-10-08T05:14:00+02:00',ActualDepartureTime:'2026-10-08T05:16:10+02:00'}),
  call('RecordedCall','NSR:Quay:3',{AimedArrivalTime:'2026-10-08T06:30:00+02:00',ActualArrivalTime:'2026-10-08T06:32:40+02:00'}),
]}).replace('<EstimatedCalls></EstimatedCalls>','').replace('<LineRef>','<VehicleMode>rail</VehicleMode><LineRef>');

test('fills the actual times Bane NOR never sends, such as the arrival at the last stop, from Entur', () => {
  // Erstatningsbussen for tog 421 har samme nummer og samme planlagte avgang,
  // men skal ikke gi toget en avgangstid (som tog 477 fra Trondheim S).
  const bus=journey({recorded:[call('RecordedCall','NSR:Quay:9',{AimedDepartureTime:'2026-10-08T05:00:11+02:00',ActualDepartureTime:'2026-10-08T05:17:54+02:00'})]})
    .replace('<EstimatedCalls></EstimatedCalls>','').replace('<LineRef>','<VehicleMode>bus</VehicleMode><LineRef>');
  assert.equal(enturActuals(etXml([bus])).length,0);
  const actuals=enturActuals(etXml([enturFinished,bus]));
  assert.equal(actuals.length,1);
  assert.equal(actuals[0].train_no,'421');
  assert.equal(actuals[0].calls.length,4);
  const [fare]=siriEtFares(etXml([departed]));
  // Bane NOR har sekunder i planlagt tid; Entur runder av til hele minutter.
  fare.stops[2].sta+=20;
  // Bane NORs egen faktiske tid beholdes selv om Entur avviker.
  fare.stops[0].atd=at('2026-10-08T05:01:00+02:00');
  const archives=new Map([['2026-10-08',{date:'2026-10-08',Fares:[fare]}]]);
  const {changed,filled}=applyEnturActuals(archives,actuals);
  assert.equal(filled,3);
  const stops=changed.get('2026-10-08').Fares[0].stops;
  assert.equal(stops[0].atd,at('2026-10-08T05:01:00+02:00'));
  assert.equal(stops[1].ata,at('2026-10-08T05:15:05+02:00'));
  assert.equal(stops[1].atd,at('2026-10-08T05:16:10+02:00'));
  assert.equal(stops[2].ata,at('2026-10-08T06:32:40+02:00'));
  assert.equal(changed.get('2026-10-08').Fares[0].stopindex,2);
  // Arkivet som ble gitt inn, endres ikke.
  assert.equal(fare.stops[2].ata,undefined);
  // Ingenting nytt: ingen endring.
  assert.equal(applyEnturActuals(changed,actuals).changed.size,0);
  // Et annet tognummer eller en annen planlagt tid gir ingen treff.
  assert.equal(applyEnturActuals(archives,[{...actuals[0],train_no:'999'}]).filled,0);
  assert.equal(applyEnturActuals(archives,[{train_no:'421',calls:[{planned:'sta',field:'ata',at:fare.stops[2].sta+600,value:1}]}]).filled,0);
});

test('the SIRI archive adds Entur arrival times and keeps working when Entur fails', async () => {
  const originalFetch=globalThis.fetch;
  const values=new Map(), fetched=[];
  const store={async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); }};
  try {
    globalThis.fetch=async url=>{
      fetched.push(String(url));
      if(String(url).includes('EstimatedTimetable')) return new Response(etXml([departed]));
      if(String(url).includes('datasetId=VYG')) return new Response(etXml([enturFinished]));
      return new Response(etXml([]));
    };
    const result=await archiveSiri(new Date('2026-10-08T06:41:00+02:00'),store);
    assert.equal(result.entur_filled,3);
    assert.ok(fetched.some(url=>url.includes('api.entur.io') && url.includes('requestorId=togoversikt-arkiv-vyg')));
    const stored=JSON.parse(values.get('siri-archive:v1:2026-10-08'));
    assert.equal(stored.Fares[0].stops[2].ata,at('2026-10-08T06:32:40+02:00'));
    // Entur nede: Bane NOR-arkivet lagres likevel, og feilen logges.
    values.clear();
    globalThis.fetch=async url=>String(url).includes('EstimatedTimetable') ? new Response(etXml([departed])) : new Response('nede',{status:503});
    const down=await archiveSiri(new Date('2026-10-08T06:41:00+02:00'),store);
    assert.equal(down.entur_filled,0);
    assert.equal(down.entur_errors.length,4);
    assert.ok(values.has('siri-archive:v1:2026-10-08'));
  } finally {
    globalThis.fetch=originalFetch;
  }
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
    assert.deepEqual(JSON.parse(values.get('cron-status:last-error')).problems,['Togkart-arkiv: Togkart svarte 503 (feilet første gang 8. oktober kl. 06:08)']);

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

test('the archives of a day fill in the times only one of them has', () => {
  const T=clock=>at(`2026-12-28T${clock}+01:00`);
  // 471 on 28 December 2026: only the SIRI archive had it registered at Bodø.
  const togkart={train_no:471,train_id:'471:2026-12-28',stops:[
    {city:'TND',cancel:'N',std:T('07:49:00'),atd:T('07:49:00')},
    {city:'OTR',cancel:'N',sta:T('17:19:00'),std:T('17:20:00'),ata:T('17:20:00'),atd:T('17:21:00')},
    {city:'BO',cancel:'N',sta:T('17:42:00'),eta:T('17:45:04')}]};
  const siri={train_no:'471',train_id:'siri:471:2026-12-28',stops:[
    {city:'TND',std:T('07:49:00'),atd:T('07:50:00')},{city:'BO',sta:T('17:42:00'),ata:T('17:42:00')}]};
  const combine=(a,b)=>combineArchives({Fares:[a]},{Fares:[b]},dateOf);
  const [fare]=combine(togkart,siri);
  assert.equal(fare.train_id,'471:2026-12-28');
  assert.equal(fare.stops[2].ata,T('17:42:00'));
  assert.equal(fare.stopindex,2);
  assert.equal(fare.stops[0].atd,T('07:49:00'),'a time it has is kept');
  assert.equal(togkart.stops[2].ata,undefined,'the archive itself is not changed');
  const last=change=>({...togkart,stops:[...togkart.stops.slice(0,2),{...togkart.stops[2],...change}]});
  assert.equal(combine(last({cancel:'Y'}),siri)[0].stops[2].ata,undefined,'a cancelled call gets none');
  assert.equal(combine(last({eta:T('17:55:00')}),siri)[0].stops[2].ata,undefined,'the timetable given as the actual time');
  assert.equal(combine(last({eta:undefined}),siri)[0].stops[2].ata,undefined);
});

test('a timetable given as actual times does not win over what was registered', () => {
  const T=clock=>at(`2026-12-26T${clock}+01:00`);
  // 2073 on 26 December 2026, 21 minutes late from Nelaug.
  const togkart={train_no:2073,train_id:'2073:2026-12-26',stops:[{city:'NEL',cancel:'N',std:T('17:00:00'),atd:T('17:21:44')},
    {city:'FLA',cancel:'N',sta:T('17:03:50'),std:T('17:04:00')},{city:'ADL',cancel:'N',sta:T('17:37:00'),ata:T('17:52:36')}]};
  const siri={train_no:'2073',train_id:'siri:2073:2026-12-26',stops:[{city:'NEL',std:T('17:00:00'),atd:T('17:21:44')},
    {city:'FLA',sta:T('17:03:50'),std:T('17:04:00'),ata:T('17:03:50'),atd:T('17:04:00')},{city:'ADL',sta:T('17:37:00'),ata:T('17:52:36')}]};
  const [fare]=combineArchives({Fares:[togkart]},{Fares:[siri]},dateOf);
  assert.equal(fare.train_id,'2073:2026-12-26');
  assert.equal(fare.stops[1].ata,undefined);
  assert.equal(fare.stops[1].atd,undefined);
});
