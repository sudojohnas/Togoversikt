import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trainFormation, partlyCancelled, withSiriForecasts, haltedAt, silentSince, likelyArrival, markLikelyArrivals, markArchived, archiveDayCount, oldestArchiveDate, placeName, formationSummary, parseTrainFormation, applyDownstreamConfirmations, applyGraphCancellations, itemKey, locationOccurrences, queryDataset, buildGraphOperationalNotices, detailFromItem, findTrainsByNumber, forecastDelayMinutes, callDisplayTimes, callWindowState, cancelledTrainNumbersForDate, combineEventItems, dailyGraphName, dailyGraphUrl, detailFromJourney, enrichJourneyRouteNames, filterLiveItems, journeyCallStatus, markDepartedFromOrigin, withNearestDelay, estimateOnStretch, uncertainPointStatus, locationSearchRank, markGraphCancelledDetail, mergeDailyGraphResponses, mergeDetailRouteWithGraph, collapseGraphDwellEchoes, mergeLiveItems, metadataJourneyForTrain, parseTogkart, preferSiriRoutePlatforms, queryTrains, routeGraphsForLocation, searchLocations, shouldApplyGraphCancellationDetail, smFallbackStatus, trainDetail, trainGraphsForJourney } from '../frontend/data.js';

const baseCall = {
  planned_iso: '2026-09-27T08:20:00+02:00',
  aimed_departure_iso: '2026-09-27T08:20:00+02:00',
  expected_iso: '',
  expected_departure_iso: '',
  actual_iso: '',
  actual_departure_iso: '',
  state: 'estimated',
  status_raw: '',
};

test('keeps an unpassed train visible after its planned time', () => {
  assert.deepEqual(
    callWindowState(baseCall, '2026-09-27', '08:21', '23:59', true),
    { include: true, clock: '08:20', overdue: true },
  );
});

test('uses an expected delayed time when one is available', () => {
  const call = {...baseCall, expected_iso:'2026-09-27T08:22:00+02:00', expected_departure_iso:'2026-09-27T08:22:00+02:00'};
  assert.deepEqual(
    callWindowState(call, '2026-09-27', '08:21', '23:59', true),
    { include: true, clock: '08:22', overdue: false },
  );
});

test('keeps an arrival active until its later expected departure', () => {
  const call={
    ...baseCall,
    aimed_arrival_iso:'2026-09-27T11:00:00+02:00',
    expected_arrival_iso:'2026-09-27T11:00:00+02:00',
    aimed_departure_iso:'2026-09-27T11:30:00+02:00',
    expected_departure_iso:'2026-09-27T11:40:00+02:00',
  };
  assert.deepEqual(
    callWindowState(call,'2026-09-27','11:31','23:59',true,'arrival'),
    {include:true,clock:'11:00',overdue:true},
  );
  const item={train_no:'1106',time:'11:00',active_until_time:'11:40',actual_time:null,status:'Forsinket'};
  assert.deepEqual(filterLiveItems([item],'11:31','23:59'),[item]);
  assert.equal(filterLiveItems([item],'11:41','23:59')[0].unconfirmed_remaining_minutes,29);
  assert.deepEqual(filterLiveItems([item],'12:10','23:59'),[]);
});

test('removes the train after an actual passing time is recorded', () => {
  const call = {...baseCall, actual_iso:'2026-09-27T08:22:00+02:00', actual_departure_iso:'2026-09-27T08:22:00+02:00'};
  assert.deepEqual(
    callWindowState(call, '2026-09-27', '08:23', '23:59', true),
    { include: false, clock: '08:22', overdue: false },
  );
});

test('does not retain cancelled or historical trains outside the selected window', () => {
  assert.equal(callWindowState({...baseCall,status_raw:'cancelled'}, '2026-09-27', '08:21', '23:59', true).include, false);
  assert.equal(callWindowState(baseCall, '2026-09-27', '08:21', '23:59', false).include, false);
});

test('marks an early actual arrival at the destination as arrived even when SIRI says delayed', () => {
  const call = {
    ...baseCall,
    planned_iso: '2026-09-27T12:56:00+02:00',
    aimed_departure_iso: '',
    aimed_arrival_iso: '2026-09-27T12:56:00+02:00',
    expected_iso: '2026-09-27T12:55:57+02:00',
    expected_arrival_iso: '2026-09-27T12:55:57+02:00',
    actual_iso: '2026-09-27T12:55:57+02:00',
    actual_arrival_iso: '2026-09-27T12:55:57+02:00',
    status_raw: 'delayed',
  };
  assert.equal(smFallbackStatus(call), 'Ankommet');
  assert.equal(journeyCallStatus({route:[call]}, call), 'Ankommet');
  assert.deepEqual(
    filterLiveItems([{train_no:'1149',time:'12:56',actual_time:'12:55',status:'Ankommet'}],'12:54','23:59'),
    [],
  );
});

test('marks a recorded destination as arrived even without an explicit actual time', () => {
  const destination={
    ...baseCall,state:'recorded',aimed_departure_iso:'',
    planned_iso:'2026-09-27T12:56:00+02:00',aimed_arrival_iso:'2026-09-27T12:56:00+02:00',
  };
  assert.equal(journeyCallStatus({route:[destination]},destination),'Ankommet');
});

test('uses Togkart final-stop position as arrival evidence without inventing an arrival time', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  try {
    const data=await parseTogkart({Fares:[{
      train_no:1,train_id:'1:2026-09-27',destination:'OSL',stopindex:1,
      stops:[
        {city:'STB',std:Date.parse('2026-09-27T12:00:00+02:00')/1000,atd:Date.parse('2026-09-27T12:01:00+02:00')/1000},
        {city:'OSL',sta:Date.parse('2026-09-27T12:20:00+02:00')/1000,eta:Date.parse('2026-09-27T12:22:00+02:00')/1000},
      ],
    }]});
    const journey=data.journeys[0], destination=journey.route.at(-1);
    assert.equal(destination.actual_arrival_iso,'');
    assert.equal(destination.reached,true);
    assert.equal(journeyCallStatus(journey,destination),'Ankommet');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a point marked «passing» where the train waits a minute or more is a stop (5782 at Lassemoen, 22.12)', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  const t=clock=>Date.parse(`2026-12-22T${clock}+01:00`)/1000;
  try {
    const data=await parseTogkart({Fares:[{train_no:5782,train_id:'5782:2026-12-21',origin:'BO',destination:'TND',stopindex:0,stops:[
      {city:'EIT',sta:t('00:21:42'),std:t('00:21:42'),activity:'P'},
      {city:'SGD',sta:t('00:53:00'),std:t('00:57:00'),activity:'P'},
      {city:'LSM',sta:t('02:18:00'),std:t('02:34:00'),activity:'P'},
      {city:'NSK',sta:t('01:50:00'),std:t('01:50:30'),activity:'P'},
      {city:'GRG',sta:t('03:02:00'),std:t('03:10:00'),activity:'S'},
    ]}]});
    assert.deepEqual(data.journeys[0].route.map(call=>[call.code,call.passing]),
      [['EIT',true],['SGD',false],['LSM',false],['NSK',true],['GRG',false]]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a train that has arrived but not left is not «Passert» (3701 at Oslo S, 21.12)', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  const t=clock=>Date.parse(`2026-12-21T${clock}+01:00`)/1000;
  const fare=(stopindex,stops)=>({Fares:[{train_no:3701,train_id:'3701:2026-12-21',origin:'DRM',destination:'GAR',line_no:'FLY1',stopindex,stops}]});
  try {
    // At Oslo S: arrived 04:34, leaves 04:40.
    const atOslo=(await parseTogkart(fare(2,[
      {city:'DRM',std:t('04:02:00'),ata:t('00:36:04'),atd:t('04:02:16')},
      {city:'NTH',sta:t('04:32:10'),std:t('04:33:00'),ata:t('04:31:28'),atd:t('04:33:25')},
      {city:'OSL',sta:t('04:36:00'),std:t('04:40:00'),eta:t('04:34:49'),ata:t('04:34:39')},
      {city:'LLS',sta:t('04:49:00'),std:t('04:50:00')},
      {city:'GAR',sta:t('05:02:00')},
    ]))).journeys[0];
    const oslo=atOslo.route[2];
    assert.equal(journeyCallStatus(atOslo,oslo,'departure'),'I rute');
    assert.equal(journeyCallStatus(atOslo,atOslo.route[1],'departure'),'Passert');
    const detail=detailFromJourney(atOslo,'OSL','');
    assert.equal(detail.status,'I rute');
    assert.equal(detail.current_location,'Oslo S');
    // At Drammen before 04:02: the set came in at 00:36, but the train has not started.
    const atDrammen=(await parseTogkart(fare(0,[
      {city:'DRM',std:t('04:02:00'),ata:t('00:36:04')},
      {city:'OSL',sta:t('04:36:00'),std:t('04:40:00')},
      {city:'GAR',sta:t('05:02:00')},
    ]))).journeys[0];
    assert.equal(journeyCallStatus(atDrammen,atDrammen.route[0],'departure'),'Planlagt');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('2382 at Røros, where it starts: no arrival from the set coming in, and «Passert» (Avgått), not «Ankommet»', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  const t=clock=>Date.parse(`2026-12-24T${clock}+01:00`)/1000;
  try {
    // Togkart: the set came in at 07:36, the train left 08:22.
    const live=await parseTogkart({Fares:[{train_no:2382,train_id:'2382:2026-12-24',origin:'ROS',destination:'HMR',line_no:'R60',company:'SJN',stopindex:1,stops:[
      {city:'ROS',std:t('08:22:00'),ata:t('07:36:22'),atd:t('08:22:25'),etd:t('08:22:25')},
      {city:'OS',sta:t('08:31:00'),std:t('08:32:00')},
      {city:'HMR',sta:t('11:50:00')},
    ]}]});
    const roros=live.journeys[0].route[0];
    assert.equal(roros.actual_arrival_iso,'');
    assert.equal(roros.actual,'08:22');
    assert.deepEqual(queryDataset(live,'ROS','2026-12-24','07:00','09:00',true,'arrival'),[]);
    // Before it leaves, the set coming in still keeps it from counting as started.
    const waiting=await parseTogkart({Fares:[{train_no:2382,train_id:'2382:2026-12-24',origin:'ROS',destination:'HMR',stopindex:0,stops:[
      {city:'ROS',std:t('08:22:00'),ata:t('07:36:22')},{city:'HMR',sta:t('11:50:00')}]}]});
    assert.equal(journeyCallStatus(waiting.journeys[0],waiting.journeys[0].route[0],'departure'),'Planlagt');
    // Røros' own ET has only the Røros call; the train goes on to Hamar.
    const call={...baseCall,code:'ROS',aimed_departure_iso:'2026-12-24T08:22:00+01:00',planned_iso:'2026-12-24T08:22:00+01:00',
      actual_departure_iso:'2026-12-24T08:22:00+01:00',actual_iso:'2026-12-24T08:22:00+01:00',state:'recorded'};
    assert.equal(journeyCallStatus({route:[call],destination_ref:'HMR'},call,'departure'),'Passert');
    assert.equal(journeyCallStatus({route:[call]},call,'departure'),'Passert');
    // At the destination it is still «Ankommet».
    const end={...baseCall,code:'HMR',aimed_departure_iso:'',aimed_arrival_iso:'2026-12-24T11:50:00+01:00',planned_iso:'2026-12-24T11:50:00+01:00',
      actual_arrival_iso:'2026-12-24T11:50:00+01:00',actual_iso:'2026-12-24T11:50:00+01:00',state:'recorded'};
    assert.equal(journeyCallStatus({route:[end],destination_ref:'HMR'},end,'arrival'),'Ankommet');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('406 Trondheim S–Oslo S: the depot Togkart names (Lodalen) is not where the train ends', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  const t=(day,clock)=>Date.parse(`2026-12-${day}T${clock}+01:00`)/1000;
  try {
    const live=await parseTogkart({Fares:[{train_no:406,train_id:'406:2026-12-23',origin:'TND',destination:'LOD',company:'SJN',stops:[
      {city:'TND',std:t(23,'23:17:00'),ata:t(23,'22:21:00'),atd:t(23,'23:17:43')},
      {city:'LLS',sta:t(24,'06:35:00'),std:t(24,'06:38:00')},
      {city:'OSL',sta:t(24,'06:49:00'),ata:t(24,'06:58:00')},
    ]},{train_no:5501,train_id:'5501:2026-12-24',origin:'OSL',destination:'HLD',stops:[
      // A route that is only part of the way (no end without a departure) keeps the named end.
      {city:'OSL',sta:t(24,'10:00:00'),std:t(24,'10:02:00')},{city:'LLS',sta:t(24,'10:12:00'),std:t(24,'10:13:00')},
    ]}]});
    const [night,partial]=live.journeys;
    assert.equal(night.origin,'Trondheim S');
    assert.equal(night.destination,'Oslo S');
    assert.equal(night.route[0].actual_arrival_iso,'');
    // The train view shows when it stood ready, and nothing else uses it.
    const tnd=detailFromJourney(night,'TND','').route[0];
    assert.equal(tnd.set_arrival,'22:21');
    assert.equal(tnd.set_arrival_late,false);
    assert.equal(tnd.actual_arrival,null);
    assert.equal(partial.destination,'Halden');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('an earlier day in the archive says only what was registered: 713 at Jåttåvågen came 01:07, no departure registered', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  const t=(day,clock)=>Date.parse(`2026-12-${day}T${clock}+01:00`)/1000;
  try {
    const archive=await parseTogkart({Fares:[{train_no:713,train_id:'713:2026-12-21',origin:'OSL',destination:'STV',company:'GAG',stops:[
      {city:'GAU',sta:t(21,'21:06:00'),std:t(21,'21:06:00'),ata:t(22,'01:05:00'),atd:t(22,'01:05:30')},
      {city:'JÅT',sta:t(21,'21:08:00'),std:t(21,'21:09:00'),eta:t(22,'01:07:00'),etd:t(22,'01:07:00'),ata:t(22,'01:07:10')},
      {city:'MRO',sta:t(21,'21:11:00'),std:t(21,'21:11:00'),eta:t(22,'01:10:00'),etd:t(22,'01:10:00')},
      {city:'STV',sta:t(21,'21:15:00'),eta:t(22,'01:13:00')},
    ]}]});
    const past=markArchived(archive), journey=past.journeys[0];
    assert.equal(haltedAt(journey,Date.parse('2026-12-24T10:00:00+01:00')),null);
    assert.equal(journeyCallStatus(journey,journey.route[1],'departure'),'Avgang ikke registrert');
    assert.equal(journeyCallStatus(journey,journey.route[1],'arrival'),'Forsinket +239 min');
    assert.equal(journeyCallStatus(journey,journey.route[2],'arrival'),'Ikke registrert');
    const detail=detailFromJourney(journey,'JÅT','');
    assert.equal(detail.status,'Avgang ikke registrert');
    assert.equal(detail.halted,undefined);
    // Only what was registered: no forecast for Mariero, nor a departure from Jåttåvågen.
    assert.equal(detail.route[2].expected_arrival,null);
    assert.equal(detail.route[1].expected_departure,null);
    // Live, the same train has stopped there.
    assert.equal(haltedAt(archive.journeys[0],Date.parse('2026-12-22T01:30:00+01:00'))?.name,'Jåttåvågen');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('treats a Togkart movement after terminal arrival as arrival, not departure', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  try {
    const data=await parseTogkart({Fares:[{
      train_no:137,train_id:'137:2026-10-08',origin:'OSL',destination:'HLD',stopindex:1,
      stops:[
        {city:'OSL',std:Date.parse('2026-10-08T23:14:00+02:00')/1000,atd:Date.parse('2026-10-08T23:22:55+02:00')/1000},
        {city:'HLD',sta:Date.parse('2026-10-09T00:46:00+02:00')/1000,
          ata:Date.parse('2026-10-09T00:48:01+02:00')/1000,atd:Date.parse('2026-10-09T00:57:52+02:00')/1000},
      ],
    }]});
    const journey=data.journeys[0], terminal=journey.route.at(-1);
    assert.equal(terminal.actual_arrival_iso,'2026-10-09T00:48:01+02:00');
    assert.equal(terminal.actual_departure_iso,'');
    assert.equal(callWindowState(terminal,'2026-10-09','00:00','23:59',false,'departure').include,false);
    assert.equal(journeyCallStatus(journey,terminal,'arrival'),'Ankommet');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('ignores a contradictory delayed flag when the expected time is early', () => {
  const call = {
    ...baseCall,
    planned_iso: '2026-09-27T12:56:00+02:00',
    aimed_departure_iso: '2026-09-27T12:56:00+02:00',
    expected_iso: '2026-09-27T12:55:57+02:00',
    expected_departure_iso: '2026-09-27T12:55:57+02:00',
    status_raw: 'delayed',
  };
  assert.equal(smFallbackStatus(call), 'Planlagt');
});

test('counts the delay as the clocks shown differ, as Balise does', () => {
  // 416 at Kotsøy: planned 17:40:50, expected 17:42:40, shown 17:40 and 17:42.
  const call={aimed_arrival_iso:'2026-12-22T17:40:50+01:00',expected_arrival_iso:'2026-12-22T17:42:40+01:00',state:'estimated'};
  assert.equal(smFallbackStatus(call,'arrival'),'Forsinket +2 min');
  // 20 seconds over the minute shown is a minute late.
  assert.equal(smFallbackStatus({aimed_arrival_iso:'2026-12-22T17:40:50+01:00',expected_arrival_iso:'2026-12-22T17:41:10+01:00'},'arrival'),'Forsinket +1 min');
});

test('is on time within the minute planned', () => {
  const secondsLate=seconds => ({
    ...baseCall,
    expected_iso:`2026-09-27T08:20:${String(seconds).padStart(2,'0')}+02:00`,
    expected_departure_iso:`2026-09-27T08:20:${String(seconds).padStart(2,'0')}+02:00`,
    status_raw:'delayed',
  });
  assert.equal(smFallbackStatus(secondsLate(37)),'Planlagt');
  assert.equal(smFallbackStatus({
    ...baseCall,
    expected_iso:'2026-09-27T08:21:00+02:00',
    expected_departure_iso:'2026-09-27T08:21:00+02:00',
    status_raw:'delayed',
  }),'Forsinket +1 min');
});

test('keeps a train at the platform but displays its arrival time', () => {
  const call = {
    ...baseCall,
    aimed_departure_iso: '',
    aimed_arrival_iso: '2026-09-27T13:23:00+02:00',
    expected_arrival_iso: '2026-09-27T13:59:00+02:00',
    actual_arrival_iso: '2026-09-27T13:58:53+02:00',
    expected_departure_iso: '2026-09-27T14:14:00+02:00',
    actual_departure_iso: '',
  };
  assert.deepEqual(
    callWindowState(call, '2026-09-27', '14:08', '23:59', true),
    { include:true, clock:'13:58', overdue:false },
  );
  assert.notEqual(journeyCallStatus({route:[call]},call), 'Passert');
});

test('removes completed and cancelled calls before now but retains overdue active calls', () => {
  const items = [
    {train_no:'118',time:'13:46',status:'Ankommet'},
    {train_no:'1920',time:'13:55',status:'Forsinket'},
    {train_no:'2237',time:'14:01',status:'Innstilt'},
    {train_no:'653',time:'14:14',status:'Forsinket +36 min'},
  ];
  assert.deepEqual(filterLiveItems(items,'14:08','23:59').map(x=>x.train_no),['1920','653']);
});

test('keeps upcoming cancelled calls visible', () => {
  const items = [
    {train_no:'5749',time:'09:30',status:'Innstilt'},
    {train_no:'85702',time:'09:49',status:'Innstilt'},
  ];
  assert.deepEqual(filterLiveItems(items,'08:00','23:59').map(x=>x.train_no),['5749','85702']);
});

test('uses a future start time as a strict lower boundary', () => {
  const items = [
    {train_no:'1',time:'22:40',actual_time:'22:42',status:'Forsinket'},
    {train_no:'2',time:'23:21',actual_time:null,status:'Hentet fra rutegraf, ingen sanntidsdata'},
  ];
  assert.deepEqual(filterLiveItems(items,'23:00','23:59',false).map(item=>item.train_no),['2']);
});

test('combines arrivals and departures while keeping one graph-only event', () => {
  const arrival=[
    {journey_id:'regular',train_no:'1',time:'12:00'},
    {journey_id:'graph',train_no:'2',time:'12:05',graph_only:true},
  ];
  const departure=[
    {journey_id:'regular',train_no:'1',time:'12:03'},
    {journey_id:'graph',train_no:'2',time:'12:05',graph_only:true},
  ];
  assert.deepEqual(combineEventItems(arrival,departure).map(item=>[item.train_no,item.event_type]),[
    ['1','arrival'],['1','departure'],['2','graph'],
  ]);
});

test('removes a graph-only guess when the other event has the same train number', () => {
  const arrival=[
    {journey_id:'graph:2026-10-02:1:8402:1',train_no:'8402',time:'23:21',category:'Bane NOR-bestilt',graph_only:true},
  ];
  const departure=[
    {journey_id:'8402:2026-10-02',train_no:'8402',time:'23:24',category:'Godstog'},
  ];
  assert.deepEqual(combineEventItems(arrival,departure).map(item=>[item.train_no,item.time,item.category,item.event_type]),[
    ['8402','23:24','Godstog','departure'],
  ]);
});

test('uses the daily plan as fallback for trains missing from live feeds', () => {
  const planned=[
    {journey_id:'5749:2026-09-28',train_no:'5749',time:'12:20',status:'Planlagt',origin:'Koppang',destination:'Trondheim S',operator:'CargoNet',category:'Godstog',line:'-',direction_ref:'TND',graph_fallback:true},
    {journey_id:'85702:2026-09-28',train_no:'85702',time:'09:49',status:'Planlagt',origin:'Trondheim S',destination:'Alnabru',operator:'CargoNet',category:'Godstog',line:'-',direction_ref:'ALB',graph_fallback:true},
  ];
  const live=[
    {journey_id:'85702:2026-09-28',train_no:'85702',time:'09:49',status:'Innstilt',origin:'',destination:'',operator:'CargoNet',category:'Godstog',line:'-',direction_ref:'ALB'},
  ];
  assert.deepEqual(mergeLiveItems(planned,[],live),[
    planned[0],
    {...planned[1],status:'Innstilt',graph_fallback:false},
  ]);
});

test('merges different source ids for the same train number and trusts the live category', () => {
  const graph={
    journey_id:'graph:2026-10-02:1:8402:1',train_no:'8402',time:'23:21',category:'Bane NOR-bestilt',
    operator:'',graph_only:true,graph_fallback:true,
  };
  const live={
    journey_id:'8402:2026-10-02',train_no:'8402',time:'23:24',category:'Godstog',operator:'CargoNet',
  };
  assert.deepEqual(mergeLiveItems([graph],[],[live]),[
    {...graph,...live,graph_fallback:false,graph_only:false},
  ]);
});

test('a freight train Togkart has running is not «Planlagt» because Stop Monitoring does not know (5782 at Lassemoen)', () => {
  const sm={journey_id:'5782:2026-12-21',train_no:'5782',time:'02:18',planned_time:'02:18',status:'Planlagt',event_type:'arrival',
    current_location:null,forecast_delay_minutes:null,source:'Bane NOR SIRI SM'};
  const togkart={journey_id:'5782:2026-12-21',train_no:'5782',time:'02:18',planned_time:'02:18',status:'I rute',event_type:'arrival',
    current_location:'Svenningdal',source:'Bane NOR Togkart'};
  const [merged]=mergeLiveItems([],[sm],[togkart]);
  assert.equal(merged.status,'I rute');
  assert.equal(merged.current_location,'Svenningdal');
  assert.equal(merged.source,'Bane NOR SIRI SM');
  // Togkart late: the delay stands too.
  assert.equal(mergeLiveItems([],[sm],[{...togkart,status:'Forsinket +4 min'}])[0].status,'Forsinket +4 min');
  // What Stop Monitoring knows still wins: a delay of its own, or a cancellation.
  assert.equal(mergeLiveItems([],[{...sm,status:'Forsinket +2 min'}],[togkart])[0].status,'Forsinket +2 min');
  assert.equal(mergeLiveItems([],[{...sm,status:'Innstilt'}],[togkart])[0].status,'Innstilt');
  // Not from the timetable: a planned train is still «Planlagt».
  assert.equal(mergeLiveItems([{...togkart,status:'Planlagt',source:'Bane NOR SIRI PT'}],[sm],[])[0].status,'Planlagt');
});

test('a graph train after midnight is the live train that set off the day before (41621 at Disenå, 22.12)', () => {
  const graph={journey_id:'graph:2026-12-22:1:41621:01:20:1',train_no:'41621',time:'02:59',planned_time:'02:59',graph_only:true,graph_fallback:true,
    graph_route:[{code:'SAN',time:'02:48'},{code:'MAS',time:'02:50'},{code:'DIS',time:'02:59'}],graph_url:'https://example.invalid/graf'};
  const live={journey_id:'41621:2026-12-21',train_no:'41621',time:'01:40',planned_time:'02:58',status:'Passert',source:'Bane NOR Togkart'};
  const merged=mergeLiveItems([graph],[],[live]);
  assert.equal(merged.length,1);
  assert.equal(merged[0].journey_id,'41621:2026-12-21');
  assert.equal(merged[0].graph_only,false);
  assert.deepEqual(merged[0].graph_route,graph.graph_route);
  // Not the other way: a graph two days on, or a live train that sets off the next day.
  assert.equal(mergeLiveItems([{...graph,journey_id:'graph:2026-12-23:1:41621:01:20:1'}],[],[live]).length,2);
  assert.equal(mergeLiveItems([{...graph,journey_id:'graph:2026-12-20:1:41621:01:20:1'}],[],[live]).length,2);
});

test('keeps SIRI live data authoritative over Togkart', () => {
  const planned={journey_id:'123:2026-10-07',train_no:'123',time:'12:00',status:'Planlagt',source:'Bane NOR SIRI PT'};
  const siri={...planned,time:'12:07',status:'Forsinket +7 min',source:'Bane NOR SIRI SM'};
  const togkart={...planned,time:'12:05',status:'I rute',source:'Bane NOR Togkart'};
  assert.deepEqual(mergeLiveItems([planned],[siri],[togkart]),[{...siri,graph_fallback:false}]);
});

test('selects same-date SIRI metadata for a graph-only passing train', () => {
  const journeys=[
    {journey_id:'125:2026-10-06',train_no:'125',operator:'Vy'},
    {journey_id:'125:2026-10-07',train_no:'125',operator:'Vy',category:'Persontog',line:'RE20'},
  ];
  assert.equal(metadataJourneyForTrain(journeys,'125','2026-10-07'),journeys[1]);
});

test('expires an old planned train when no live time was ever reported', () => {
  const stale={...baseCall,planned_iso:'2026-09-27T16:02:39+02:00',aimed_departure_iso:'2026-09-27T16:02:39+02:00'};
  assert.deepEqual(
    callWindowState(stale,'2026-09-27','16:48','23:59',true),
    {include:false,clock:'16:02',overdue:false},
  );
  assert.deepEqual(
    filterLiveItems([{train_no:'44759',time:'16:02',planned_time:'16:02',actual_time:null,status:'Planlagt'}],'16:48','23:59'),
    [],
  );
});

test('retains a recently overdue train and a train confirmed at the platform', () => {
  const recent={...baseCall,planned_iso:'2026-09-27T16:30:00+02:00',aimed_departure_iso:'2026-09-27T16:30:00+02:00'};
  assert.equal(callWindowState(recent,'2026-09-27','16:48','23:59',true).include,true);
  const [unconfirmed]=filterLiveItems(
    [{train_no:'2',time:'16:30',planned_time:'16:30',actual_time:null,status:'Planlagt'}],
    '16:48','23:59',
  );
  assert.equal(unconfirmed.status,'Forsinket');
  assert.equal(unconfirmed.unconfirmed_remaining_minutes,12);
  assert.deepEqual(
    filterLiveItems([{train_no:'1',time:'15:00',planned_time:'15:00',actual_time:'15:00',status:'I rute'}],'16:48','23:59').map(x=>x.train_no),
    ['1'],
  );
});

test('keeps terminal completion when a lagging SIRI item is merged after Togkart', () => {
  const planned={journey_id:'1149:2026-09-27',train_no:'1149',time:'12:56',planned_time:'12:56',actual_time:null,status:'Planlagt'};
  const arrived={...planned,time:'12:55',actual_time:'12:55',status:'Ankommet',source:'Bane NOR Togkart'};
  const lagging={...planned,time:'12:56',status:'Forsinket',source:'Bane NOR SIRI SM'};
  const [merged]=mergeLiveItems([planned],[lagging],[arrived]);
  assert.equal(merged.status,'Ankommet');
  assert.equal(merged.actual_time,'12:55');
  assert.deepEqual(filterLiveItems([merged],'12:55','23:59'),[]);
});

test('keeps a passed train inside a manually selected window', () => {
  const selected={...baseCall,code:'NYL',planned_iso:'2026-09-27T17:04:58+02:00',aimed_departure_iso:'2026-09-27T17:04:58+02:00'};
  const later={...baseCall,code:'GRO',actual_iso:'2026-09-27T17:03:39+02:00',actual_departure_iso:'2026-09-27T17:03:39+02:00',state:'recorded'};
  assert.equal(journeyCallStatus({route:[selected,later]},selected),'Passert');
  assert.deepEqual(
    filterLiveItems([{train_no:'41960',time:'17:04',status:'Passert'}],'17:00','23:59'),
    [{train_no:'41960',time:'17:04',status:'Passert',unconfirmed_remaining_minutes:null}],
  );
  assert.deepEqual(filterLiveItems([{train_no:'41960',time:'17:04',status:'Passert'}],'17:05','23:59'),[]);
});

test('removes stale no-information countdowns from completed calls', () => {
  const completed=[
    {train_no:'1',time:'17:04',status:'Ankommet',actual_time:null,unconfirmed_remaining_minutes:18},
    {train_no:'2',time:'17:05',status:'Passert',actual_time:null,unconfirmed_remaining_minutes:17},
  ];
  assert.deepEqual(filterLiveItems(completed,'17:00','23:59').map(item=>[item.status,item.unconfirmed_remaining_minutes]),[
    ['Passert',null],
  ]);
});

test('keeps separate arrival and departure times in train details', () => {
  const call = {
    ...baseCall, code:'OSL', name:'Oslo S', state:'recorded',
    aimed_arrival_iso:'2026-09-27T14:00:00+02:00', expected_arrival_iso:'2026-09-27T14:02:00+02:00', actual_arrival_iso:'2026-09-27T14:01:00+02:00',
    aimed_departure_iso:'2026-09-27T14:05:00+02:00', expected_departure_iso:'2026-09-27T14:07:00+02:00', actual_departure_iso:'2026-09-27T14:06:00+02:00',
  };
  const detail=detailFromJourney({journey_id:'1',train_no:'1',route:[call],origin:'Oslo S',destination:'Bergen',operator:'Vy'},'OSL',null);
  assert.equal(detail.route[0].planned_arrival,'14:00');
  assert.equal(detail.route[0].expected_arrival,'14:02');
  assert.equal(detail.route[0].actual_arrival,'14:01');
  assert.equal(detail.route[0].planned_departure,'14:05');
  assert.equal(detail.route[0].expected_departure,'14:07');
  assert.equal(detail.route[0].actual_departure,'14:06');
});

test('marks every stop when the entire journey is cancelled', () => {
  const route=[
    {...baseCall,code:'AKE',name:'Åkersvika'},
    {...baseCall,code:'OSL',name:'Oslo S'},
    {...baseCall,code:'GRO',name:'Grorud'},
  ];
  const detail=detailFromJourney({journey_id:'5936',train_no:'5936',route,cancelled:true},'OSL',null);
  assert.equal(detail.status,'Innstilt');
  assert.deepEqual(detail.route.map(stop=>stop.status),['Innstilt','Innstilt','Innstilt']);
});

test('marks only affected stops when a journey is partially cancelled', () => {
  const route=[
    {...baseCall,code:'AKE',name:'Åkersvika'},
    {...baseCall,code:'OSL',name:'Oslo S',status_raw:'cancelled'},
    {...baseCall,code:'GRO',name:'Grorud'},
  ];
  const detail=detailFromJourney({journey_id:'5936',train_no:'5936',route,cancelled:false},'OSL',null);
  assert.deepEqual(detail.route.map(stop=>stop.status),['Planlagt','Innstilt','Planlagt']);
});

test('applies a whole-path graph cancellation to every stop in the detail view', () => {
  const detail=markGraphCancelledDetail({status:'Planlagt',route:[
    {code:'AKE',status:'Planlagt'},
    {code:'OSL',status:'Planlagt',selected:true},
    {code:'GRO',status:'Planlagt'},
  ]});
  assert.equal(detail.status,'Innstilt ifølge rutegraf');
  assert.deepEqual(detail.route.map(stop=>stop.status),['Innstilt','Innstilt','Innstilt']);
});

test('uses arrival time on the train card when arrival and departure both exist', () => {
  const call = {
    ...baseCall,
    aimed_arrival_iso:'2026-09-27T14:00:00+02:00', expected_arrival_iso:'2026-09-27T14:02:00+02:00', actual_arrival_iso:'',
    aimed_departure_iso:'2026-09-27T14:05:00+02:00', expected_departure_iso:'2026-09-27T14:07:00+02:00', actual_departure_iso:'',
  };
  assert.deepEqual(callDisplayTimes(call),{planned:'14:00',expected:'14:02',actual:null});
  assert.deepEqual(callWindowState(call,'2026-09-27','13:00','15:00'),{include:true,clock:'14:02',overdue:false});
});

test('selects arrival or departure time for the station board', () => {
  const call = {
    ...baseCall,
    aimed_arrival_iso:'2026-09-27T14:00:00+02:00', expected_arrival_iso:'2026-09-27T14:02:00+02:00', actual_arrival_iso:'',
    aimed_departure_iso:'2026-09-27T14:05:00+02:00', expected_departure_iso:'2026-09-27T14:07:00+02:00', actual_departure_iso:'',
  };
  assert.deepEqual(callDisplayTimes(call,'arrival'),{planned:'14:00',expected:'14:02',actual:null});
  assert.deepEqual(callDisplayTimes(call,'departure'),{planned:'14:05',expected:'14:07',actual:null});
  assert.deepEqual(callWindowState(call,'2026-09-27','14:03','15:00',false,'arrival'),{include:false,clock:'14:02',overdue:false});
  assert.deepEqual(callWindowState(call,'2026-09-27','14:03','15:00',false,'departure'),{include:true,clock:'14:07',overdue:false});
});

test('does not show an origin as an arrival or a destination as a departure', () => {
  const origin={...baseCall};
  const destination={...baseCall,aimed_departure_iso:'',planned_iso:'2026-09-27T18:00:00+02:00',aimed_arrival_iso:'2026-09-27T18:00:00+02:00'};
  assert.equal(callWindowState(origin,'2026-09-27','00:00','23:59',false,'arrival').include,false);
  assert.equal(callWindowState(destination,'2026-09-27','00:00','23:59',false,'departure').include,false);
});

test('bases the card delay on arrival rather than departure', () => {
  const call = {
    ...baseCall,
    aimed_arrival_iso:'2026-09-27T14:00:00+02:00', expected_arrival_iso:'2026-09-27T14:00:37+02:00',
    aimed_departure_iso:'2026-09-27T14:05:00+02:00', expected_departure_iso:'2026-09-27T14:07:00+02:00',
    status_raw:'delayed',
  };
  assert.equal(smFallbackStatus(call),'Planlagt');
});

test('enriches route codes with full SIRI names', () => {
  const journey={route:[{code:'NTH',name:'NTH'},{code:'LSD',name:'LSD'},{code:'OSL',name:'Oslo S'}]};
  const metadata={route:[{code:'NTH',name:'Nationaltheatret'},{code:'LSD',name:'Leirsund'},{code:'OSL',name:'Oslo S'}]};
  assert.deepEqual(enrichJourneyRouteNames(journey,metadata).route.map(x=>x.name),['Nationaltheatret','Leirsund','Oslo S']);
});

test('adds operational graph points to a SIRI detail route as passings', () => {
  const detail={source:'Bane NOR SIRI PT',route:[
    {code:'RÅD',name:'Råde',planned:'00:00',passing:false,state:'planned'},
    {code:'FRE',name:'Fredrikstad',planned:'00:13',passing:false,state:'planned'},
    {code:'SBO',name:'Sarpsborg',planned:'00:26',passing:false,state:'planned'},
    {code:'HLD',name:'Halden',planned:'00:46',passing:false,state:'planned',selected:true},
  ]};
  const graphRoute=[
    {code:'ØRM',name:'Østre linjes møte',time:'00:04'},
    {code:'FRE',name:'Fredrikstad',time:'00:13'},
    {code:'SBO',name:'Sarpsborg',time:'00:26'},
    {code:'BG',name:'Berg',time:'00:41'},
    {code:'HLD',name:'Halden',time:'00:46'},
  ];
  const merged=mergeDetailRouteWithGraph(detail,graphRoute,'HLD');
  assert.deepEqual(merged.route.map(stop=>stop.code),['RÅD','ØRM','FRE','SBO','BG','HLD']);
  assert.equal(merged.route.find(stop=>stop.code==='BG').passing,true);
  assert.equal(merged.route.find(stop=>stop.code==='BG').status,'Planlagt passering');
  assert.equal(merged.route.find(stop=>stop.code==='FRE').passing,false);
  assert.equal(merged.route.find(stop=>stop.code==='HLD').selected,true);
  assert.equal(merged.source,'Bane NOR SIRI PT + rutegraf');
});

test('reads a graph dwell at Oslo S as one stop, not a trip back and forth', () => {
  const route=[['BR','05:35'],['OSL','05:39'],['NTH','05:40'],['OSL','05:41'],['NTH','05:43'],['SKØ','05:46']]
    .map(([code,time])=>({code,time}));
  assert.deepEqual(collapseGraphDwellEchoes(route).map(stop=>`${stop.code} ${stop.time}`),
    ['BR 05:35','OSL 05:39','NTH 05:43','SKØ 05:46']);
  // Southbound: the real Nationaltheatret comes before Oslo S.
  const south=[['SKØ','09:52'],['NTH','09:56'],['OSL','09:59'],['NTH','10:00'],['OSL','10:01'],['LOE','10:03']]
    .map(([code,time])=>({code,time}));
  assert.deepEqual(collapseGraphDwellEchoes(south).map(stop=>stop.code),['SKØ','NTH','OSL','LOE']);
  // A train that really turns back at Lillestrøm keeps both visits.
  const turn=[['STN','15:20'],['SLN','15:21'],['SDA','15:22'],['LLS','15:25'],['SDA','15:28'],['SLN','15:29']]
    .map(([code,time])=>({code,time}));
  assert.equal(collapseGraphDwellEchoes(turn).length,turn.length);
  // Merged graph responses come out cleaned.
  const merged=mergeDailyGraphResponses([{date:'2026-12-18',possible_work_trains:[{train_no:2203,line_number:7,route}]}],1,'2026-12-18');
  assert.deepEqual(merged.possible_work_trains[0].route.map(stop=>stop.code),['BR','OSL','NTH','SKØ']);
});

test('takes only passings from the graph, never a station SIRI already has', () => {
  // Train 2203: the graph for line 7 reads the dwell at Oslo S as an extra
  // visit to Nationaltheatret, so it lists both stations twice.
  const detail={source:'Bane NOR SIRI ET',route:[
    {code:'ALA',name:'Alna',planned:'05:32',state:'recorded'},
    {code:'BR',name:'Bryn',planned:'05:35',state:'recorded'},
    {code:'OSL',name:'Oslo S',planned:'05:41',state:'estimated'},
    {code:'NTH',name:'Nationaltheatret',planned:'05:43',state:'estimated'},
    {code:'SKØ',name:'Skøyen',planned:'05:47',state:'estimated'},
  ]};
  const graphRoute=[
    {code:'ALA',time:'05:32'},{code:'BRB',name:'Brobekk',time:'05:33'},{code:'BR',time:'05:35'},
    {code:'OSL',time:'05:39'},{code:'NTH',time:'05:40'},{code:'OSL',time:'05:41'},{code:'NTH',time:'05:43'},
    {code:'SKØ',time:'05:46'},
  ];
  const merged=mergeDetailRouteWithGraph(detail,graphRoute,'OSL');
  assert.deepEqual(merged.route.map(stop=>stop.code),['ALA','BRB','BR','OSL','NTH','SKØ']);
  assert.equal(merged.route.find(stop=>stop.code==='BRB').passing,true);
  assert.equal(merged.route.filter(stop=>stop.graph_passing).length,1);
});

test('a long stop is one stop, whether the graph has its arrival or its departure', () => {
  // Tog 2386 står på Røros fra 11:27 til 12:21. Rutegraf 11 tegner det som to
  // biter: én som ender på Røros 11:27, og én som starter der 12:21.
  const detail={source:'Bane NOR SIRI ET',route:[
    {code:'GLM',name:'Glåmos',planned:'11:17',planned_arrival:'11:16',planned_departure:'11:17',state:'planned'},
    {code:'ROS',name:'Røros',planned:'12:21',planned_arrival:'11:27',planned_departure:'12:21',state:'planned'},
    {code:'OS',name:'Os',planned:'12:31',planned_arrival:'12:30',planned_departure:'12:31',state:'planned'},
  ]};
  const pieces=[
    [{code:'GLM',time:'11:16'},{code:'RUG',name:'Rugeldalen',time:'11:21'},{code:'ROS',time:'11:27'}],
    [{code:'ROS',time:'12:21'},{code:'OS',time:'12:31'}],
    [{code:'GLM',time:'11:16'},{code:'ROS',time:'11:27'},{code:'ROS',time:'12:21'},{code:'OS',time:'12:31'}],
  ];
  for(const piece of pieces) {
    const merged=mergeDetailRouteWithGraph(structuredClone(detail),piece,'ROS');
    assert.equal(merged.route.filter(stop=>stop.code==='ROS').length,1,piece.map(point=>point.time).join(' '));
    assert.equal(merged.route.filter(stop=>stop.selected).length,0);
    assert.equal(merged.route.find(stop=>stop.code==='ROS').planned_arrival,'11:27');
  }
  assert.deepEqual(mergeDetailRouteWithGraph(structuredClone(detail),pieces[0],'ROS').route.map(stop=>stop.code),['GLM','RUG','ROS','OS']);
});

test('marks graph passings between SIRI-cancelled stops as cancelled', () => {
  const detail={source:'Bane NOR SIRI ET',route:[
    {code:'TBG',name:'Tønsberg',planned:'20:00',status:'Innstilt',state:'estimated'},
    {code:'HSD',name:'Holmestrand',planned:'20:20',status:'Innstilt',state:'estimated'},
    {code:'DRM',name:'Drammen',planned:'20:40',status:'I rute',state:'estimated'},
  ]};
  const graphRoute=[
    {code:'TBG',name:'Tønsberg',time:'20:00'},
    {code:'NYK',name:'Nykirke',time:'20:10'},
    {code:'HSD',name:'Holmestrand',time:'20:20'},
    {code:'KOB',name:'Kobbervik',time:'20:30'},
    {code:'DRM',name:'Drammen',time:'20:40'},
  ];
  const merged=mergeDetailRouteWithGraph(detail,graphRoute,'TBG');
  assert.equal(merged.route.find(stop=>stop.code==='NYK').status,'Innstilt');
  assert.equal(merged.route.find(stop=>stop.code==='KOB').status,'Planlagt passering');
});

test('finds a stop by code, official name, and a close spelling', () => {
  const location={code:'NTH',name:'Nationaltheatret',kind:'Stoppested'};
  assert.equal(locationSearchRank(location,'NTH').rank,1);
  assert.equal(locationSearchRank(location,'Nationaltheatret').rank,0);
  assert.equal(locationSearchRank(location,'Nationaltheateret').rank,3);
  assert.equal(locationSearchRank(location,'Trondheim'),null);
});

test('ships the active stopping points in the searchable location list', () => {
  const locations=JSON.parse(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
  const byCode=new Map(locations.map(location=>[location.code,location]));
  assert.equal(byCode.get('NTH')?.name,'Nationaltheatret');
  for(const code of ['LIE','LSD','NBY','SDA','JÅT']) assert.ok(byCode.has(code),`${code} mangler`);
  // Names as Bane NOR uses them in SIRI.
  assert.equal(byCode.get('HTN')?.name,'Horten');
  assert.equal(byCode.get('SAS')?.name,'Skeiane');
  assert.equal(byCode.get('GAR')?.name,'Oslo lufthavn');
  assert.equal(byCode.get('NK')?.name,'Narvik');
  assert.equal(byCode.size,locations.length,'hver stedskode skal bare finnes én gang');
});

test('finds a location by its alias', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url)==='/locations.json'
    ? new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'))
    : originalFetch(url);
  try {
    assert.equal((await searchLocations('Gardermoen'))[0]?.code,'GAR');
    assert.equal((await searchLocations('Oslo lufthavn'))[0]?.code,'GAR');
    assert.equal((await searchLocations('Skeiane'))[0]?.code,'SAS');
    assert.equal((await searchLocations('Horten'))[0]?.code,'HTN');
    // HLM is only a point on the track; the stop people use is Holmlia HP.
    assert.deepEqual((await searchLocations('holmlia')).slice(0,2).map(l=>l.code),['HMA','HLM']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('enriches a graph-only passing train with complete SIRI PT metadata', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const metadataPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VY</OperatorRef><LineRef>RE20</LineRef><DirectionRef>HLD</DirectionRef><DatedVehicleJourney><DatedVehicleJourneyCode>125:2099-01-03</DatedVehicleJourneyCode><ProductCategoryRef>Rt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls><DatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName><AimedDepartureTime>2099-01-03T11:00:00+01:00</AimedDepartureTime></DatedCall><DatedCall><StopPointRef>HLD</StopPointRef><StopPointName>Halden</StopPointName><AimedArrivalTime>2099-01-03T12:10:00+01:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={date:'2099-01-03',trains:[],graphs_loaded:1,graphs_expected:1,checked_at:'2099-01-03T01:50:00+01:00',possible_work_trains:[{
    journey_id:'graph:2099-01-03:24:125:12:00:1',train_no:'125',line_number:24,origin_code:'BG',destination_code:'HLD',work_hint:false,
    route:[{code:'BG',time:'12:00',minute:720},{code:'HLD',time:'12:10',minute:730}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(path.includes('TrainNumbers=125')?metadataPt:emptyPt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'BG',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'BG',location:'Berg',date:'2099-01-03',today:'2099-01-01',fromTime:'00:00',toTime:'23:59'});
    assert.equal(result.items.length,1);
    assert.deepEqual(result.items[0],{
      journey_id:'graph:2099-01-03:24:125:12:00:1',train_no:'125',line:'RE20',category:'Persontog',operator:'Vy',operator_code:'VY',
      origin:'Oslo S',destination:'Halden',direction_ref:'HLD',time:'12:00',planned_time:'12:00',expected_time:null,actual_time:null,
      platform:'',passing:false,status:'Hentet fra rutegraf, ingen sanntidsdata',current_location:null,current_location_code:null,
      source:'Bane NOR SIRI PT + rutegraf',event_type:'arrival',graph_fallback:true,graph_only:true,
      graph_route:[{code:'BG',name:'Berg',time:'12:00'},{code:'HLD',name:'Halden',time:'12:10'}],
      graph_url:dailyGraphUrl('2099-01-03',24),graph_checked_at:'2099-01-03T01:50:00+01:00',
    });
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('shows a work train drawn at one station only as starting and ending there', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={date:'2099-01-03',trains:[],graphs_loaded:1,graphs_expected:1,checked_at:'2099-01-03T01:50:00+01:00',possible_work_trains:[
    {journey_id:'graph:2099-01-03:7:54297:02:34:2',train_no:'54297',line_number:7,origin_code:'OSL',destination_code:'OSL',work_hint:true,
      route:[{code:'OSL',time:'02:34',minute:154}]},
    {journey_id:'graph:2099-01-03:6:1007:08:01:1',train_no:'1007',line_number:6,origin_code:'OSL',destination_code:'OSL',work_hint:false,
      route:[{code:'OSL',time:'08:01',minute:481}]},
  ]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(emptyPt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'OSL',lines:[6,7]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2099-01-03',today:'2099-01-01',fromTime:'00:00',toTime:'23:59'});
    const work=result.items.find(item=>item.train_no==='54297'), passenger=result.items.find(item=>item.train_no==='1007');
    assert.equal(work.origin,'Oslo S');
    assert.equal(work.destination,'Oslo S');
    assert.equal(passenger.origin,'Ikke oppgitt');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('shows an overnight work train on the selected next day with its full interval', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const early={date:'2099-01-06',graphs_loaded:1,graphs_expected:1,possible_work_trains:[{
    journey_id:'graph:early',train_no:'56020',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,
    route:[{code:'HLD',time:'07:00',minute:420}],
  }]};
  const late={date:'2099-01-06',graphs_loaded:1,graphs_expected:1,possible_work_trains:[{
    journey_id:'graph:late',train_no:'56020',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,
    route:[{code:'HLD',time:'22:51',minute:1371}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path.startsWith('/api/pt')) return new Response(emptyPt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HLD',lines:[24]});
    if(path.startsWith('/api/daily-graphs-bundle')) return Response.json({detail:'Ikke funnet'},{status:404});
    if(path.startsWith('/api/daily-graphs')) return Response.json(path.includes('part=1')?early:late);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HLD',location:'Halden',date:'2099-01-06',today:'2099-01-05',fromTime:'00:00',toTime:'23:59'});
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].train_no,'56020');
    assert.equal(result.items[0].time,'07:00');
    assert.deepEqual(result.items[0].graph_route.map(stop=>[stop.date,stop.time]),[
      ['2099-01-05','22:51'],['2099-01-06','07:00'],
    ]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('builds a complete overnight track notice when its endpoints are split across graph parts', () => {
  const merged=mergeDailyGraphResponses([{
    date:'2026-10-22',graphs_loaded:1,
    possible_work_trains:[{
      journey_id:'graph:early',train_no:'56951',line_number:24,work_hint:true,
      route:[{code:'HLD',time:'07:00',minute:420}],
    }],
    operational_markers:[{train_no:'56951',line_number:24,station_code:'HLD',time:'07:00',minute:420,work_hint:true}],
    operational_sections:[
      {train_no:'56951',line_number:24,time:'01:52',minute:112,section_codes:['HLD','BG']},
      {train_no:'56951',line_number:24,time:'03:54',minute:234,section_codes:['HLD','BG']},
    ],
  },{
    date:'2026-10-22',graphs_loaded:1,
    possible_work_trains:[{
      journey_id:'graph:late',train_no:'56951',line_number:24,work_hint:true,
      route:[{code:'HLD',time:'22:51',minute:1371}],
    }],
    operational_markers:[],operational_sections:[],
  }],2,'2026-10-22');
  const notices=buildGraphOperationalNotices(merged,'2026-10-22','HLD',[
    {code:'HLD',name:'Halden'},{code:'BG',name:'Berg'},
  ]);
  assert.ok(notices.some(notice=>
    notice.trainNo==='56951' &&
    notice.startsAt==='2026-10-21T22:51:00+02:00' &&
    notice.endsAt==='2026-10-22T07:00:00+02:00'
  ));
});

test('labels blue graph trains as Bane NOR ordered and other unknown graph trains as unknown', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={graphs_loaded:1,graphs_expected:1,possible_work_trains:[
    {journey_id:'graph:blue',train_no:'9001',line_number:24,origin_code:'HLD',destination_code:'BG',work_hint:true,route:[{code:'HLD',time:'12:00',minute:720}]},
    {journey_id:'graph:unknown',train_no:'9002',line_number:24,origin_code:'HLD',destination_code:'BG',work_hint:false,route:[{code:'HLD',time:'12:05',minute:725}]},
  ]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(emptyPt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HLD',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HLD',location:'Halden',date:'2099-01-05',today:'2099-01-01',fromTime:'00:00',toTime:'23:59'});
    assert.deepEqual(result.items.map(item=>[item.train_no,item.category,item.operator]),[
      ['9001','Bane NOR-bestilt',''],
      ['9002','Ukjent',''],
    ]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('shows graph-only trains marked yellow as cancelled with their source', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={graphs_loaded:1,graphs_expected:1,possible_work_trains:[{
    journey_id:'graph:yellow',train_no:'102',line_number:24,origin_code:'HLD',destination_code:'OSL',cancelled_hint:true,
    route:[{code:'KAM',time:'05:13',minute:313}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(emptyPt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'KAM',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'KAM',location:'Kambo',date:'2099-01-05',today:'2099-01-01',fromTime:'00:00',toTime:'23:59'});
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].train_no,'102');
    assert.equal(result.items[0].status,'Innstilt ifølge rutegraf');
    assert.equal(result.items[0].graph_cancelled,true);
    assert.equal(result.items[0].graph_url,dailyGraphUrl('2099-01-05',24));
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('marks a planned SIRI train as cancelled when the graph says so', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VY</OperatorRef><LineRef>RE20</LineRef><DatedVehicleJourney><DatedVehicleJourneyCode>102:2099-01-05</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls><DatedCall><StopPointRef>KAM</StopPointRef><StopPointName>Kambo</StopPointName><AimedDepartureTime>2099-01-05T05:13:00+01:00</AimedDepartureTime></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={graphs_loaded:1,graphs_expected:1,possible_work_trains:[{
    journey_id:'graph:light-brown',train_no:'102',line_number:24,origin_code:'HLD',destination_code:'OSL',cancelled_hint:true,
    route:[{code:'KAM',time:'05:13',minute:313}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'KAM',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'KAM',location:'Kambo',date:'2099-01-05',today:'2099-01-01',fromTime:'00:00',toTime:'23:59'});
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].train_no,'102');
    assert.equal(result.items[0].status,'Innstilt ifølge rutegraf');
    assert.equal(result.items[0].graph_cancelled,true);
    assert.deepEqual(result.items[0].graph_route.map(stop=>stop.code),['KAM']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('keeps the plain cancellation label when SIRI also reports the train cancelled', () => {
  const items=[{train_no:'830',time:'19:19',planned_time:'19:19',status:'Innstilt',source:'Bane NOR SIRI ET',siri_cancelled:true}];
  const graph={cancelled_graph_trains:[{train_no:'830',line_number:5,route:[{code:'SKP',time:'19:19'}]}]};
  const [result]=applyGraphCancellations(items,graph,'2026-10-13','SKP');
  assert.equal(result.status,'Innstilt');
  assert.equal(result.siri_cancelled,true);
  assert.equal(result.graph_cancelled,true);
  assert.equal(result.source,'Bane NOR SIRI ET + Bane NOR rutegraf');
  assert.equal(shouldApplyGraphCancellationDetail(result),false);
  assert.equal(shouldApplyGraphCancellationDetail({...result,status:'Innstilt ifølge rutegraf'}),true);
});

test('recognizes a cancelled SIRI journey only on the matching date', () => {
  const journeys=[{journey_id:'102:2026-10-08',train_no:'102',cancelled:true,route:[]}];
  assert.deepEqual([...cancelledTrainNumbersForDate(journeys,['102'],'2026-10-08')],['102']);
  assert.deepEqual([...cancelledTrainNumbersForDate(journeys,['102'],'2026-10-09')],[]);
});

test('does not turn a SIRI departure-only call into a graph arrival', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VY</OperatorRef><LineRef>RE20</LineRef><DatedVehicleJourney><DatedVehicleJourneyCode>104:2099-01-04</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls><DatedCall><StopPointRef>HLD</StopPointRef><StopPointName>Halden</StopPointName><AimedDepartureTime>2099-01-04T05:05:00+01:00</AimedDepartureTime></DatedCall><DatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName><AimedArrivalTime>2099-01-04T06:45:00+01:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const graph={graphs_loaded:1,graphs_expected:1,possible_work_trains:[{
    journey_id:'graph:2099-01-04:24:104:05:06:1',train_no:'104',line_number:24,origin_code:'HLD',destination_code:'OSL',
    route:[{code:'HLD',time:'05:06',minute:306},{code:'OSL',time:'06:45',minute:405}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HLD',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const base={locationCode:'HLD',location:'Halden',date:'2099-01-04',today:'2099-01-01',fromTime:'05:00',toTime:'07:00'};
    const arrivals=await queryTrains({...base,eventType:'arrival'});
    const departures=await queryTrains({...base,eventType:'departure'});
    assert.deepEqual(arrivals.items,[]);
    assert.equal(departures.items.length,1);
    assert.equal(departures.items[0].train_no,'104');
    assert.equal(departures.items[0].time,'05:05');
    assert.equal(departures.items[0].source,'Bane NOR SIRI PT');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('uses the production timetable when historical ET is temporarily unavailable', async () => {
  const originalFetch=globalThis.fetch;
  const pt=`<Siri><ServiceDelivery><ProductionTimetableDelivery><ResponseTimestamp>2026-10-06T12:00:00+02:00</ResponseTimestamp><DatedTimetableVersionFrame><OperatorRef>CN</OperatorRef><LineRef>F1</LineRef><DatedVehicleJourney><DatedVehicleJourneyCode>123</DatedVehicleJourneyCode><DatedCalls><DatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName><AimedArrivalTime>2026-10-06T12:00:00+02:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>`;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path.startsWith('/api/et')) return new Response('utilgjengelig',{status:503});
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'OSL',lines:[1]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:1,graphs_expected:1});
    if(path.startsWith('/api/togkart')) return Response.json({detail:'utilgjengelig'},{status:503});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2026-10-06',today:'2026-10-06',fromTime:'00:00',toTime:'13:00'});
    assert.deepEqual(result.items.map(item=>item.train_no),['123']);
    assert.equal(result.items[0].source,'Bane NOR SIRI PT');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('uses the archived terminal arrival for a previous day', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VY</OperatorRef><LineRef>RE20</LineRef><DatedVehicleJourney><DatedVehicleJourneyCode>137:2099-01-02</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls><DatedCall><StopPointRef>HLD</StopPointRef><StopPointName>Halden</StopPointName><AimedArrivalTime>2099-01-03T00:46:00+01:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const archived={archived_at:'2099-01-03T02:00:00+01:00',complete:true,Fares:[{
    train_no:137,train_id:'137:2099-01-02',origin:'OSL',destination:'HLD',stopindex:1,
    stops:[
      {city:'OSL',std:Date.parse('2099-01-02T23:14:00+01:00')/1000,atd:Date.parse('2099-01-02T23:14:00+01:00')/1000},
      {city:'HLD',sta:Date.parse('2099-01-03T00:46:00+01:00')/1000,ata:Date.parse('2099-01-03T00:48:01+01:00')/1000,
        atd:Date.parse('2099-01-03T00:57:52+01:00')/1000},
    ],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HLD',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:1,graphs_expected:1});
    const fromArchive=archiveAnswer(path,'2099-01-03',archived);
    if(fromArchive) return fromArchive;
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HLD',location:'Halden',date:'2099-01-03',today:'2099-01-04',fromTime:'00:00',toTime:'23:59',eventType:'both'});
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].event_type,'arrival');
    assert.equal(result.items[0].time,'00:48');
    assert.equal(result.items[0].status,'Ankommet');
    assert.equal(result.archive_complete,true);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

// Train 1617 on 17 December 2026 as the archive stored it (cut to three calls).
const epoch=iso=>Date.parse(iso)/1000;
const archived1617={archived_at:'2026-12-18T02:00:00+01:00',complete:true,Fares:[{
  train_no:'1617',train_id:'siri:1617:2026-12-17',origin:'DRM',destination:'DAL',line_no:'R13',company:'VY',stopindex:16,
  stops:[
    {city:'FRO',sta:epoch('2026-12-17T09:33:30+01:00'),std:epoch('2026-12-17T09:34:00+01:00'),ata:epoch('2026-12-17T09:36:10+01:00'),atd:epoch('2026-12-17T09:37:18+01:00'),track:'1'},
    {city:'LBG',sta:epoch('2026-12-17T09:36:30+01:00'),std:epoch('2026-12-17T09:37:00+01:00'),ata:epoch('2026-12-17T09:39:52+01:00'),atd:epoch('2026-12-17T09:41:04+01:00'),track:'1'},
    {city:'KLØ',sta:epoch('2026-12-17T09:41:00+01:00'),std:epoch('2026-12-17T09:44:00+01:00'),ata:epoch('2026-12-17T09:45:24+01:00'),atd:epoch('2026-12-17T09:46:31+01:00'),track:'4'},
  ],
}]};

// Answers /api/togkart-archive as the server does: the date, and only the
// trains asked for or the trains that call at the place asked for.
const archiveRequests=[];
function archiveAnswer(path,archiveDate,archive) {
  const url=new URL(path,'https://togoversikt.no');
  if(url.pathname!=='/api/togkart-archive' || url.searchParams.get('date')!==archiveDate) return null;
  archiveRequests.push(url.search);
  const trains=url.searchParams.get('trains')?.split(','), location=url.searchParams.get('location');
  const fares=archive.Fares.filter(fare=>trains ? trains.includes(String(fare.train_no)) : location ? fare.stops.some(stop=>stop.city===location) : true);
  return Response.json({...archive,Fares:fares,fare_count:archive.Fares.length});
}

async function withArchiveFetch(archiveDate,archive,run,extra=()=>null) {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    const archived=archiveAnswer(path,archiveDate,archive);
    if(archived) return archived;
    const answer=extra(path);
    if(answer) return answer;
    throw new Error(`Uventet kall: ${path}`);
  };
  try { await run(); } finally { globalThis.fetch=originalFetch; }
}

test('shows the archived actual times in the route of a train on an earlier date', async () => {
  await withArchiveFetch('2026-12-17',archived1617,async () => {
    const detail=await trainDetail({journeyId:'siri:1617:2026-12-17',date:'2026-12-17',locationCode:'LBG',locationName:'Lindeberg',
      today:'2026-12-18',item:{journey_id:'siri:1617:2026-12-17',train_no:'1617',time:'09:41',planned_time:'09:37',actual_time:'09:41'}});
    const lbg=detail.route.find(stop=>stop.code==='LBG');
    assert.equal(lbg.planned_departure,'09:37');
    assert.equal(lbg.actual_departure,'09:41');
    assert.equal(lbg.actual_arrival,'09:39');
    assert.equal(detail.route.find(stop=>stop.code==='KLØ').actual_departure,'09:46');
  });
});

test('finds the archived journey by train number when the board item has another id', async () => {
  await withArchiveFetch('2026-12-17',archived1617,async () => {
    const detail=await trainDetail({journeyId:'graph:2026-12-17:13:1617:09:37',date:'2026-12-17',locationCode:'LBG',locationName:'Lindeberg',
      today:'2026-12-18',item:{journey_id:'graph:2026-12-17:13:1617:09:37',train_no:'1617',time:'09:41',planned_time:'09:37'}});
    assert.equal(detail.route.find(stop=>stop.code==='LBG').actual_departure,'09:41');
  });
});

test('uses today\'s archive for a train that has left the live feeds', async () => {
  await withArchiveFetch('2026-12-17',archived1617,async () => {
    const detail=await trainDetail({journeyId:'siri:1617:2026-12-17',date:'2026-12-17',locationCode:'LBG',locationName:'Lindeberg',
      today:'2026-12-17',item:{journey_id:'siri:1617:2026-12-17',train_no:'1617',time:'09:41',planned_time:'09:37'}});
    assert.equal(detail.route.find(stop=>stop.code==='LBG').actual_departure,'09:41');
  },path=>{
    if(path.startsWith('/api/togkart')) return Response.json({detail:'utilgjengelig'},{status:503});
    if(path.startsWith('/api/et')) return new Response('<Siri><ServiceDelivery><EstimatedTimetableDelivery/></ServiceDelivery></Siri>');
    return null;
  });
});

test('shows the passed stations of a train after midnight that set off the day before', async () => {
  const call=(code,name,aimed,actual)=>`<RecordedCall><StopPointRef>${code}</StopPointRef><StopPointName>${name}</StopPointName><AimedDepartureTime>${aimed}</AimedDepartureTime><ActualDepartureTime>${actual}</ActualDepartureTime></RecordedCall>`;
  const et='<Siri><ServiceDelivery><EstimatedTimetableDelivery><ResponseTimestamp>2026-12-18T22:50:00+01:00</ResponseTimestamp><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>F6</LineRef><DirectionRef>TND</DirectionRef><DatedVehicleJourneyRef>51:2026-12-18</DatedVehicleJourneyRef><OriginName>Oslo S</OriginName><DestinationName>Trondheim S</DestinationName><OperatorRef>SJN</OperatorRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>51</VehicleRef><RecordedCalls>'
    +call('DOM','Dombås','2026-12-18T22:10:00+01:00','2026-12-18T22:11:20+01:00')
    +'</RecordedCalls><EstimatedCalls><EstimatedCall><StopPointRef>TND</StopPointRef><StopPointName>Trondheim S</StopPointName><AimedArrivalTime>2026-12-19T00:40:00+01:00</AimedArrivalTime><ExpectedArrivalTime>2026-12-19T00:40:00+01:00</ExpectedArrivalTime><ArrivalPlatformName>3</ArrivalPlatformName></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/et')) return new Response(et);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const detail=await trainDetail({journeyId:'51:2026-12-18',date:'2026-12-19',locationCode:'TND',locationName:'Trondheim S',today:'2026-12-18',
      item:{journey_id:'51:2026-12-18',train_no:'51',operator_code:'SJN',line:'F6',direction_ref:'TND',time:'00:40',planned_time:'00:40'}});
    assert.match(detail.source,/SIRI ET/);
    assert.equal(detail.route.find(stop=>stop.code==='DOM').actual_departure,'22:11');
  } finally { globalThis.fetch=originalFetch; }
});

test('uses the same ET as the board when Bane NOR\'s filtered ET lags behind', async () => {
  const journey=recorded=>'<Siri><ServiceDelivery><EstimatedTimetableDelivery><ResponseTimestamp>2026-12-19T00:01:00+01:00</ResponseTimestamp><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>L2</LineRef><DirectionRef>SKI</DirectionRef><DatedVehicleJourneyRef>2777:2026-12-18</DatedVehicleJourneyRef><OriginName>Stabekk</OriginName><DestinationName>Ski</DestinationName><OperatorRef>VY</OperatorRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>2777</VehicleRef>'
    +(recorded?'<RecordedCalls><RecordedCall><StopPointRef>STB</StopPointRef><StopPointName>Stabekk</StopPointName><AimedDepartureTime>2026-12-18T23:59:00+01:00</AimedDepartureTime><ActualDepartureTime>2026-12-18T23:59:20+01:00</ActualDepartureTime></RecordedCall></RecordedCalls><EstimatedCalls>'
      :'<EstimatedCalls><EstimatedCall><StopPointRef>STB</StopPointRef><StopPointName>Stabekk</StopPointName><AimedDepartureTime>2026-12-18T23:59:00+01:00</AimedDepartureTime></EstimatedCall>')
    +'<EstimatedCall><StopPointRef>SKI</StopPointRef><StopPointName>Ski</StopPointName><AimedArrivalTime>2026-12-19T00:30:00+01:00</AimedArrivalTime></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/togkart')) return Response.json({detail:'utilgjengelig'},{status:503});
    if(path.startsWith('/api/et?TrainNumbers=')) return new Response(journey(true));
    if(path.startsWith('/api/et')) return new Response(journey(false));
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const detail=await trainDetail({journeyId:'2777:2026-12-18',date:'2026-12-18',locationCode:'SKI',locationName:'Ski',today:'2026-12-18',
      item:{journey_id:'2777:2026-12-18',train_no:'2777',operator_code:'VY',line:'L2',direction_ref:'SKI',time:'00:30',current_location:'Stabekk'}});
    assert.equal(detail.current_location,'Stabekk');
    assert.equal(detail.route.find(stop=>stop.code==='STB').actual_departure,'23:59');
  } finally { globalThis.fetch=originalFetch; }
});

test('counts the archived days among the last 31 until the archive is full', () => {
  assert.equal(oldestArchiveDate('2026-12-18'),'2026-11-18');
  const dates=['2026-11-01','2026-12-02','2026-12-03','2026-12-16','2026-12-17','2026-12-18','2026-12-19'];
  assert.equal(archiveDayCount(dates,'2026-12-18'),5);
  const full=Array.from({length:40},(_,index)=>new Date(Date.UTC(2026,10,10+index)).toISOString().slice(0,10));
  assert.equal(archiveDayCount(full,'2026-12-18'),31);
});

test('answers a date older than the archive at once, without fetching anything', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{ throw new Error(`Uventet kall: ${url}`); };
  try {
    const result=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2026-09-18',today:'2026-12-18',fromTime:'00:00',toTime:'23:59',eventType:'both'});
    assert.equal(result.beyond_archive,true);
    assert.deepEqual(result.items,[]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('says when an earlier date has no archive, but not for a date ahead', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response('<Siri/>',{status:200});
    if(path.startsWith('/api/daily-graphs-bundle')) return Response.json({detail:'ingen'},{status:404});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'OSL',lines:[]});
    if(path.startsWith('/api/togkart-archive')) return Response.json({detail:'Ingen arkiverte sanntidsdata for datoen'},{status:404});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const past=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2026-12-15',today:'2026-12-18',fromTime:'00:00',toTime:'23:59',eventType:'both'});
    assert.equal(past.archive_missing,true);
    const ahead=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2026-12-22',today:'2026-12-18',fromTime:'00:00',toTime:'23:59',eventType:'both'});
    assert.equal(ahead.archive_missing,false);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('merges independently processed daily graph lines', () => {
  const merged=mergeDailyGraphResponses([
    {trains:['123'],possible_work_trains:[{train_no:'9001'}],graphs_loaded:1,source_time:'2026-10-06T10:00:00Z',checked_at:'2026-10-06T10:01:00Z'},
    null,
    {trains:['123','456'],possible_work_trains:[{train_no:'9002'}],graphs_loaded:1,source_time:'2026-10-06T10:02:00Z',checked_at:'2026-10-06T10:03:00Z'},
  ],3);
  assert.deepEqual(merged,{
    trains:['123','456'],possible_work_trains:[{train_no:'9001'},{train_no:'9002'}],passing_work_trains:[],
    operational_markers:[],operational_sections:[],
    graphs_loaded:2,graphs_expected:3,source_time:'2026-10-06T10:02:00Z',checked_at:'2026-10-06T10:03:00Z',
  });
});

test('joins split overnight work-train times into one complete route', () => {
  const merged=mergeDailyGraphResponses([
    {date:'2026-10-13',graphs_loaded:1,possible_work_trains:[{
      journey_id:'graph:early',train_no:'56020',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,
      route:[{code:'HLD',time:'07:00',minute:420}],
    }]},
    {date:'2026-10-13',graphs_loaded:1,possible_work_trains:[{
      journey_id:'graph:late',train_no:'56020',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,
      route:[{code:'HLD',time:'22:51',minute:1371}],
    }]},
  ],2,'2026-10-13');
  assert.equal(merged.possible_work_trains.length,1);
  assert.equal(merged.possible_work_trains[0].crosses_midnight,true);
  assert.deepEqual(merged.possible_work_trains[0].route,[
    {code:'HLD',time:'22:51',minute:1371,date:'2026-10-12'},
    {code:'HLD',time:'07:00',minute:420,date:'2026-10-13'},
  ]);
});

test('does not join overnight endpoints after the work-train number changes', () => {
  const merged=mergeDailyGraphResponses([
    {date:'2026-10-12',graphs_loaded:1,possible_work_trains:[{
      journey_id:'graph:early',train_no:'54702',line_number:24,work_hint:true,
      route:[{code:'HLD',time:'07:00',minute:420}],
    }]},
    {date:'2026-10-12',graphs_loaded:1,possible_work_trains:[{
      journey_id:'graph:late',train_no:'56020',line_number:24,work_hint:true,
      route:[{code:'HLD',time:'22:51',minute:1371}],
    }]},
  ],2,'2026-10-12');
  assert.deepEqual(merged.possible_work_trains.map(train=>train.train_no),['54702','56020']);
});

test('builds a cross-midnight section notice from split graph markers', () => {
  const graphData={
    operational_markers:[
      {train_no:'54702',line_number:24,station_code:'HLD',time:'06:53',minute:413},
      {train_no:'54702',line_number:24,station_code:'HLD',time:'22:54',minute:1374},
    ],
    operational_sections:[
      {train_no:'54702',line_number:24,time:'01:52',minute:112,section_codes:['HLD','BG']},
      {train_no:'54702',line_number:24,time:'03:54',minute:234,section_codes:['HLD','BG']},
    ],
  };
  const result=buildGraphOperationalNotices(graphData,'2026-10-06','HLD',[
    {code:'HLD',name:'Halden'},{code:'BG',name:'Berg'},
  ]);
  assert.equal(result.length,2);
  assert.deepEqual(result[1],{
    id:'graph:2026-10-06:24:54702:22:54',trainNo:'54702',route:'Halden–Berg',locationCodes:['HLD','BG'],
    startsAt:'2026-10-06T22:54:00+02:00',endsAt:'2026-10-07T06:53:00+02:00',graphDate:'2026-10-06',graphLine:24,
    message:'Toget er ført mellom Halden og Berg i rutegrafen i dette tidsrommet.',
  });
  assert.equal(buildGraphOperationalNotices(graphData,'2026-10-06','OSL',[]).length,0);
});

test('builds a partial notice when a section has no complete time range', () => {
  const result=buildGraphOperationalNotices({
    operational_markers:[{train_no:'54702',line_number:24,station_code:'HLD',time:'22:54',minute:1374,work_hint:true}],
    operational_sections:[
      {train_no:'54702',line_number:24,time:'01:52',minute:112,section_codes:['HLD','BG']},
      {train_no:'54702',line_number:24,time:'03:54',minute:234,section_codes:['HLD','BG']},
    ],
  },'2026-10-08','HLD',[{code:'HLD',name:'Halden'},{code:'BG',name:'Berg'}]);
  assert.equal(result.length,1);
  assert.equal(result[0].route,'Halden–Berg');
  assert.deepEqual(result[0].missing,['fullstendig tidsrom']);
  assert.deepEqual(result[0].knownTimes,['22:54']);
});

test('a partial notice without any train in or out gives the times the number is written in the graph', () => {
  const result=buildGraphOperationalNotices({
    operational_markers:[],
    operational_sections:[
      {train_no:'54907',line_number:19,time:'12:46',minute:766,section_codes:['BOS','SKN']},
      {train_no:'54907',line_number:19,time:'09:50',minute:590,section_codes:['BOS','SKN']},
    ],
  },'2026-12-22','BOS',[{code:'BOS',name:'Borgestad'},{code:'SKN',name:'Skien'}]);
  assert.equal(result.length,1);
  assert.deepEqual(result[0].knownTimes,['09:50','12:46']);
});

test('a work train drawn out and back under the numbers next to its own gives the time range (54907 Borgestad–Skien)', () => {
  const marker=(train_no,station_code,time)=>{const [h,m]=time.split(':').map(Number);return {train_no,line_number:19,station_code,time,minute:h*60+m,work_hint:true};};
  const result=buildGraphOperationalNotices({
    operational_markers:[
      marker('54906','NGU','07:26'),marker('54906','SKN','07:55'),
      marker('54908','SKN','13:55'),marker('54908','NGU','14:24'),
      // Another work train, not next to 54907 in number.
      marker('54913','BOS','12:15'),
    ],
    operational_sections:[
      {train_no:'54907',line_number:19,time:'09:50',minute:590,section_codes:['BOS','SKN']},
      {train_no:'54907',line_number:19,time:'12:46',minute:766,section_codes:['BOS','SKN']},
    ],
  },'2026-12-22','BOS',[{code:'BOS',name:'Borgestad'},{code:'SKN',name:'Skien'}]);
  assert.equal(result.length,1);
  assert.equal(result[0].startsAt,'2026-12-22T07:55:00+01:00');
  assert.equal(result[0].endsAt,'2026-12-22T13:55:00+01:00');
  assert.equal(result[0].message,'Toget er ført mellom Borgestad og Skien i rutegrafen i dette tidsrommet.');
});

test('the own line of the train goes before the trains next to it in number (53344 Hallingskeid–Myrdal)', () => {
  const marker=(train_no,station_code,time)=>{const [h,m]=time.split(':').map(Number);return {train_no,line_number:5,station_code,time,minute:h*60+m,work_hint:true};};
  const result=buildGraphOperationalNotices({
    operational_markers:[marker('53344','MYR','07:00'),marker('53344','MYR','15:13'),marker('53345','HAL','07:20'),marker('53345','HAL','15:15')],
    operational_sections:[{train_no:'53344',line_number:5,time:'09:02',minute:542,section_codes:['HAL','MYR']}],
  },'2026-12-22','HAL',[{code:'HAL',name:'Hallingskeid'},{code:'MYR',name:'Myrdal'}]);
  assert.equal(result.length,1);
  assert.equal(result[0].startsAt,'2026-12-22T07:00:00+01:00');
  assert.equal(result[0].endsAt,'2026-12-22T15:13:00+01:00');
});

test('does not build a notice when the occupied section is missing', () => {
  const result=buildGraphOperationalNotices({
    operational_markers:[
      {train_no:'54702',line_number:24,station_code:'HLD',time:'22:54',minute:1374,work_hint:true},
      {train_no:'123',line_number:24,station_code:'HLD',time:'23:10',minute:1390,work_hint:false},
    ],operational_sections:[],
  },'2026-10-08','HLD',[{code:'HLD',name:'Halden'}]);
  assert.equal(result.length,0);
});

test('does not build a notice for a short section occupation', () => {
  const result=buildGraphOperationalNotices({
    operational_markers:[
      {train_no:'55001',line_number:24,station_code:'HLD',time:'10:00',minute:600,work_hint:true},
      {train_no:'55001',line_number:24,station_code:'BG',time:'10:35',minute:635,work_hint:true},
    ],
    operational_sections:[{train_no:'55001',line_number:24,time:'10:15',minute:615,section_codes:['HLD','BG']}],
  },'2026-10-08','HLD',[{code:'HLD',name:'Halden'},{code:'BG',name:'Berg'}]);
  assert.equal(result.length,0);
});

test('lets a next-day graph cancellation override uncancelled ET data', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VY</OperatorRef><LineRef>RE20</LineRef><DirectionRef>HLD</DirectionRef><DatedVehicleJourney><DatedVehicleJourneyCode>139:2026-10-07</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls><DatedCall><StopPointRef>HLD</StopPointRef><StopPointName>Halden</StopPointName><AimedArrivalTime>2026-10-07T02:01:00+02:00</AimedArrivalTime><ArrivalPlatformName>1</ArrivalPlatformName></DatedCall></DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const et='<Siri><ServiceDelivery><EstimatedTimetableDelivery><ResponseTimestamp>2026-10-06T23:40:00+02:00</ResponseTimestamp><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>RE20</LineRef><DirectionRef>HLD</DirectionRef><DatedVehicleJourneyRef>139:2026-10-07</DatedVehicleJourneyRef><OriginName>Oslo S</OriginName><DestinationName>Halden</DestinationName><OperatorRef>VY</OperatorRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>139</VehicleRef><EstimatedCalls><EstimatedCall><StopPointRef>HLD</StopPointRef><StopPointName>Halden</StopPointName><AimedArrivalTime>2026-10-07T02:01:00+02:00</AimedArrivalTime><ArrivalPlatformName>1</ArrivalPlatformName></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  const graph={graphs_loaded:1,graphs_expected:1,checked_at:'2026-10-06T23:45:00+02:00',possible_work_trains:[{
    journey_id:'graph:139',train_no:'139',line_number:24,origin_code:'SKD',destination_code:'HLD',cancelled_hint:true,
    route:[{code:'HLD',time:'02:01',minute:121}],
  }]};
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/et')) return new Response(et,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HLD',lines:[24]});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HLD',location:'Halden',date:'2026-10-07',today:'2026-10-06',fromTime:'00:00',toTime:'03:00'});
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].train_no,'139');
    assert.equal(result.items[0].status,'Innstilt ifølge rutegraf');
    assert.equal(result.items[0].graph_cancelled,true);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('builds a date-specific Bane NOR graph link for the selected route', () => {
  const url=new URL(dailyGraphUrl('2026-10-06',24));
  assert.equal(url.searchParams.get('dateInput'),'2026-10-06');
  assert.equal(url.searchParams.get('selectLine'),'24');
});

test('has an official name for every daily route graph', () => {
  for(let line=1;line<=25;line++) {
    assert.notEqual(dailyGraphName(line),`Rutegraf ${line}`);
  }
  assert.equal(dailyGraphName(25),'Vestby – Oslo S – Høvik');
  assert.equal(dailyGraphName(9),'Trondheim S – Dombås');
});

test('adds the official route name to station graph links', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    assert.equal(String(url),'/api/daily-graph-lines?location=OSL');
    return Response.json({location:'OSL',lines:[1,6,24]});
  };
  try {
    const graphs=await routeGraphsForLocation('osl','2026-10-07');
    assert.deepEqual(graphs.map(graph=>({line:graph.line,name:graph.name})),[
      {line:1,name:'Lillestrøm – Charlottenberg'},
      {line:6,name:'Oslo S – Drammen'},
      {line:24,name:'Skøyen – Oslo S – Kornsjø (V.L)'},
    ]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('uses the route-matched graph for a train at a station with many graphs', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    assert.equal(String(url),'/api/daily-graph-lines?location=OSL&route=OSL%2CBG%2CHLD');
    return Response.json({location:'OSL',lines:[1,3,6,7,21,23,24,25],matched_lines:[24]});
  };
  try {
    const graphs=await trainGraphsForJourney('OSL','2026-10-09',[{code:'OSL'},{code:'BG'},{code:'HLD'}]);
    assert.deepEqual(graphs,[{
      line:24,name:'Skøyen – Oslo S – Kornsjø (V.L)',url:dailyGraphUrl('2026-10-09',24),
    }]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('treats an expected delay before the journey has started as a forecast, not a delay', () => {
  const origin={code:'STB',aimed_departure_iso:'2026-12-02T23:36:00+01:00',expected_departure_iso:'2026-12-02T23:40:14+01:00',status_raw:'delayed',state:'estimated'};
  const next={code:'LYS',aimed_arrival_iso:'2026-12-02T23:38:00+01:00',expected_arrival_iso:'2026-12-02T23:42:08+01:00',status_raw:'delayed',state:'estimated'};
  const journey={route:[origin,next]};
  assert.equal(journeyCallStatus(journey,origin,'departure'),'Planlagt');
  assert.equal(forecastDelayMinutes(journey,origin,'departure'),4);
  const started={route:[{...origin,state:'recorded',actual_departure_iso:'2026-12-02T23:40:14+01:00'},next]};
  assert.equal(journeyCallStatus(started,started.route[1],'arrival'),'Forsinket +4 min');
  assert.equal(forecastDelayMinutes(started,started.route[1],'arrival'),null);
});

test('marks a train as passed when another feed confirms it at a later stop', () => {
  const item={journey_id:'5735:2026-12-02',train_no:'5735',time:'22:53',planned_time:'22:53',actual_time:null,status:'Forsinket',unconfirmed_remaining_minutes:20};
  const togkartJourney={journey_id:'5735:2026-12-02',route:[
    {code:'HØB',state:'recorded',actual_iso:'2026-12-02T22:47:00+01:00'},
    {code:'LØR',state:'planned',aimed_arrival_iso:'2026-12-02T22:53:00+01:00'},
    {code:'STN',state:'recorded',actual_iso:'2026-12-02T22:51:00+01:00'},
  ]};
  const [passed]=applyDownstreamConfirmations([item],[togkartJourney],'LØR');
  assert.equal(passed.status,'Passert');
  assert.equal(passed.unconfirmed_remaining_minutes,null);
  const notYet={...togkartJourney,route:togkartJourney.route.map(call=>call.code==='STN'?{code:'STN',state:'planned'}:call)};
  assert.equal(applyDownstreamConfirmations([item],[notYet],'LØR')[0].status,'Forsinket');
  assert.equal(applyDownstreamConfirmations([item],[{...togkartJourney,journey_id:'5735:2026-12-01'}],'LØR')[0].status,'Forsinket');
});

test('builds limited train details from the board row when no feed has the journey', () => {
  const detail=detailFromItem({journey_id:'37767:2026-12-02',train_no:'37767',time:'22:00',planned_time:'22:00',status:'Forsinket',platform:'12',category:'Ukjent'},'OSL','Oslo S');
  assert.equal(detail.train_no,'37767');
  assert.equal(detail.route.length,1);
  assert.equal(detail.route[0].name,'Oslo S');
  assert.equal(detail.route[0].platform,'12');
  assert.equal(detail.route[0].selected,true);
  assert.equal(detailFromItem(null,'OSL'),null);
});

test('loads graph parts from one bundle request and fetches only the missing parts', async () => {
  const originalFetch=globalThis.fetch;
  const emptyPt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const calls=[];
  globalThis.fetch=async url=>{
    const path=String(url); calls.push(path);
    if(path.startsWith('/api/pt')) return new Response(emptyPt,{status:200});
    if(path.startsWith('/api/daily-graphs-bundle')) return Response.json({date:'2099-01-07',graphs_loaded:1,graphs_expected:2,
      possible_work_trains:[{journey_id:'graph:a',train_no:'56030',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,route:[{code:'HLD',time:'08:00',minute:480}]}],
      operational_markers:[],operational_sections:[],missing:[{line:24,part:2,parts:2}]});
    if(path.startsWith('/api/daily-graphs?')) return Response.json({date:'2099-01-07',graphs_loaded:1,graphs_expected:1,
      possible_work_trains:[{journey_id:'graph:b',train_no:'56031',line_number:24,origin_code:'HLD',destination_code:'HLD',work_hint:true,route:[{code:'HLD',time:'09:00',minute:540}]}]});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HLD',location:'Halden',date:'2099-01-07',today:'2099-01-05',fromTime:'00:00',toTime:'23:59'});
    assert.deepEqual(result.items.map(item=>item.train_no),['56030','56031']);
    assert.equal(calls.filter(path=>path.startsWith('/api/daily-graphs?')).length,1);
    assert.ok(calls.some(path=>path.includes('part=2')));
    assert.equal(result.graphs_loaded,2);
    assert.equal(result.graphs_expected,2);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('shows a train that passes the same station twice as two rows', () => {
  const call=(code,time,extra={})=>({code,name:code,aimed_departure_iso:`2026-12-02T${time}:00+01:00`,planned_iso:`2026-12-02T${time}:00+01:00`,state:'estimated',...extra});
  const journey={journey_id:'10014:2026-12-02',train_no:'10014',route:[call('LYS','22:12'),call('OSL','22:27'),call('NTH','22:33'),call('OSL','22:41'),call('HEG','22:53')],source:'Bane NOR SIRI PT'};
  assert.equal(locationOccurrences(journey,'OSL').length,2);
  const items=queryDataset({journeys:[journey]},'OSL','2026-12-02','22:00','23:59',false,'departure');
  assert.deepEqual(items.map(item=>[item.time,item.occurrence || 0]),[['22:27',0],['22:41',1]]);
  assert.notEqual(itemKey(items[0]),itemKey(items[1]));
  // A feed listing the same stop twice a few minutes apart is still one passing.
  const duplicate={...journey,route:[call('OSL','22:27'),call('OSL','22:30')]};
  assert.equal(locationOccurrences(duplicate,'OSL').length,1);
});

test('keeps an unconfirmed train from yesterday on the board just after midnight', () => {
  const journey={journey_id:'1199:2026-12-02',train_no:'1199',source:'Bane NOR SIRI ET',route:[
    {code:'OSL',name:'Oslo S',aimed_departure_iso:'2026-12-02T23:55:00+01:00',expected_departure_iso:'2026-12-02T23:58:00+01:00',planned_iso:'2026-12-02T23:55:00+01:00',state:'estimated'},
  ]};
  const items=queryDataset({journeys:[journey]},'OSL','2026-12-03','00:10','23:59',true,'departure');
  assert.equal(items.length,1);
  assert.equal(items[0].day_offset,-1);
  const kept=filterLiveItems(items,'00:10','23:59',true);
  assert.equal(kept.length,1);
  assert.match(kept[0].status,/Forsinket/);
  assert.ok(kept[0].unconfirmed_remaining_minutes>0);
  assert.equal(queryDataset({journeys:[journey]},'OSL','2026-12-03','00:40','23:59',true,'departure').length,0);
});

test('does not merge different journeys that share a train number', () => {
  const yesterday={journey_id:'1174:2026-12-01',train_no:'1174',time:'23:19',planned_time:'23:19',status:'I rute'};
  const today={journey_id:'graph:2026-12-02:25:1174:23:19',train_no:'1174',time:'23:19',planned_time:'23:19',status:'Planlagt'};
  assert.equal(mergeLiveItems([today],[yesterday]).length,2);
  const farApart={journey_id:'other:2026-12-02',train_no:'1174',time:'08:00',planned_time:'08:00',status:'Planlagt'};
  assert.equal(mergeLiveItems([today],[farApart]).length,2);
  const sameTrain={journey_id:'1174:2026-12-02',train_no:'1174',time:'23:21',planned_time:'23:19',status:'I rute'};
  const merged=mergeLiveItems([today],[sameTrain]);
  assert.equal(merged.length,1);
  assert.equal(merged[0].status,'I rute');
});

test('a train cancelled on only part of its route is cancelled only there', () => {
  const graph={cancelled_graph_trains:[{train_no:'5264',line_number:7,cancelled_hint:false,route:[
    {code:'LBG',time:'05:19',minute:319},{code:'LLS',time:'05:29',minute:329,cancelled:true},
  ]}]};
  const items=[
    {train_no:'5264',time:'05:19',planned_time:'05:19',status:'Planlagt',source:'Bane NOR SIRI PT'},
  ];
  assert.equal(applyGraphCancellations(items,graph,'2026-12-04','LBG')[0].graph_cancelled,undefined);
  assert.equal(applyGraphCancellations([{...items[0],time:'05:29',planned_time:'05:29'}],graph,'2026-12-04','LLS')[0].graph_cancelled,true);
});

test('reports route graphs Bane NOR has published but the server has not parsed yet', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  let bundle;
  let partOk=false;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graphs-bundle')) return Response.json(bundle);
    if(path.startsWith('/api/daily-graphs')) return partOk ? Response.json({graphs_loaded:1,graphs_expected:1,possible_work_trains:[]}) : new Response('{}',{status:503});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const query=date=>queryTrains({locationCode:'LBG',location:'Lindeberg',date,today:'2099-01-01',fromTime:'17:00',toTime:'18:59'});
    bundle={graphs_loaded:2,graphs_expected:2,possible_work_trains:[],missing:[],stale:[{line:7,part:2,parts:2}],pending:[{line:7,part:2,parts:2}]};
    assert.equal((await query('2099-01-06')).graphs_pending,1);
    // En ny graf som ikke er tolket, og som heller ikke kunne hentes direkte.
    bundle={graphs_loaded:1,graphs_expected:2,possible_work_trains:[],missing:[{line:7,part:2,parts:2}],stale:[],pending:[{line:7,part:2,parts:2}]};
    assert.equal((await query('2099-01-07')).graphs_pending,1);
    // Kunne den hentes direkte, er den ikke lenger ventende.
    partOk=true;
    assert.equal((await query('2099-01-08')).graphs_pending,0);
  } finally {
    globalThis.fetch=originalFetch;
  }
});


test('a graph-only train is named by its whole route on the board, as in the train view', async () => {
  const originalFetch=globalThis.fetch;
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  const piece=(no,stops)=>({journey_id:`graph:2099-02-01:9:${no}:${stops[0][0]}:1`,train_no:no,line_number:9,
    origin_code:stops[0][0],destination_code:stops.at(-1)[0],work_hint:false,cancelled_hint:false,
    route:stops.map(([code,time])=>({code,time,minute:minute(time)}))});
  // Graf 9 har bare Marienborg–Trondheim S. Hele ruta starter på Lerkendal (graf 12).
  const bundle={date:'2099-02-01',graphs_loaded:2,graphs_expected:2,missing:[],stale:[],pending:[],possible_work_trains:[
    piece('11763',[['SVN','08:29'],['MBG','08:31'],['SKS','08:33'],['TND','08:35']]),
    piece('11800',[['TND','08:40'],['SKS','08:42']]),
  ]};
  const requests=[];
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return Response.json([{code:'LRK',name:'Lerkendal'},{code:'SVN',name:'Marienborg'},
      {code:'MBG',name:'Trondheim M'},{code:'SKS',name:'Skansen'},{code:'TND',name:'Trondheim S'},{code:'HMD',name:'Heimdal'}]);
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graphs-bundle')) return Response.json(bundle);
    if(path.startsWith('/api/daily-graph-trains?')) {
      requests.push(Object.fromEntries(new URL(path,'https://togoversikt.no').searchParams));
      return Response.json({date:'2099-02-01',trains:[
        {train_no:'11763',time:'08:35',lines:[12,9],route:[{code:'LRK',time:'08:26'},{code:'SVN',time:'08:29',arrival:'08:29'},
          {code:'MBG',time:'08:31'},{code:'SKS',time:'08:33'},{code:'TND',time:'08:35'}]},
        {train_no:'11800',time:'08:40',lines:[9,12],route:[{code:'TND',time:'08:40'},{code:'SKS',time:'08:42'},{code:'HMD',time:'08:50'}]},
      ]});
    }
    if(path.startsWith('/api/daily-graph-train?')) throw new Error('Togvisningen skal bruke svaret fra tavla');
    return Response.json({},{status:404});
  };
  try {
    const result=await queryTrains({locationCode:'TND',location:'Trondheim S',date:'2099-02-01',today:'2099-01-01',fromTime:'08:00',toTime:'09:00',eventType:'both'});
    // Ett oppslag for begge togene, selv om ankomst- og avgangstavla spør hver for seg.
    assert.deepEqual(requests,[{date:'2099-02-01',location:'TND',trains:'11763@08:35,11800@08:40'}]);
    const arriving=result.items.find(item=>item.train_no==='11763');
    assert.equal(arriving.origin,'Lerkendal');
    assert.equal(arriving.destination,'Trondheim S');
    // Toget ender her: det er en ankomst, ikke en avgang.
    assert.equal(arriving.event_type,'arrival');
    const leaving=result.items.find(item=>item.train_no==='11800');
    assert.equal(leaving.origin,'Trondheim S');
    assert.equal(leaving.destination,'Heimdal');
    assert.equal(leaving.event_type,'departure');
    assert.equal(result.items.filter(item=>item.graph_only).length,2);
    const departures=await queryTrains({locationCode:'TND',location:'Trondheim S',date:'2099-02-01',today:'2099-01-01',fromTime:'08:00',toTime:'09:00',eventType:'departure'});
    assert.deepEqual(departures.items.filter(item=>item.graph_only).map(item=>item.train_no),['11800']);
    const detail=await trainDetail({journeyId:arriving.journey_id,date:'2099-02-01',locationCode:'TND',today:'2099-01-01',item:arriving});
    assert.equal(detail.origin,arriving.origin);
    assert.equal(detail.destination,arriving.destination);
    assert.deepEqual(detail.route.map(stop=>stop.name),['Lerkendal','Marienborg','Trondheim M','Skansen','Trondheim S']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('prefers a nonblank SIRI track on the board and keeps Togkart as fallback', () => {
  const id={journey_id:'1617:2026-12-07',train_no:'1617',time:'09:37'};
  const togkart={...id,platform:'2',source:'Bane NOR Togkart'};
  const siri={...id,platform:1,source:'Bane NOR SIRI ET'};
  assert.equal(mergeLiveItems([],[siri],[togkart])[0].platform,'1');
  const fallback=mergeLiveItems([],[{...siri,platform:' '}],[togkart])[0];
  assert.equal(fallback.platform,'2');
  assert.equal(fallback.siri_platform,'');
});

test('applies the selected SIRI board track and ET tracks to the matching route visits only', () => {
  const call=(code,planned,platform)=>({code,planned,platform,planned_iso:`2026-12-07T${planned}:00+01:00`});
  const route=[call('LBG','09:37','2'),call('LLS','09:45','4'),call('LBG','10:37','5'),call('DAL','11:00','6')];
  const siri={route:[call('LBG','10:37','7'),call('LLS','09:45','3'),call('DAL','11:00',' ')]};
  const board={occurrence:1,planned_time:'10:37',platform:'1',source:'Bane NOR SIRI SM'};
  assert.deepEqual(preferSiriRoutePlatforms({route},siri,'LBG',board).route.map(c=>c.platform),['2','3','1','6']);
  assert.deepEqual(preferSiriRoutePlatforms({route},siri,'LBG',{...board,siri_platform:''}).route.map(c=>c.platform),['2','3','7','6']);
  assert.deepEqual(preferSiriRoutePlatforms({route},null,'LBG',{planned_time:'09:37',platform:'1',source:board.source}).route.map(c=>c.platform),['1','4','5','6']);
});

function stubRealtimeSources({locationCode,et,smCalls}) {
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  return async url=>{
    const path=String(url);
    if(path.startsWith('/api/sm')) { smCalls.push(path); return new Response('<html>502 Bad Gateway</html>',{status:502}); }
    if(path.startsWith('/api/togkart')) return new Response('<html>503</html>',{status:503});
    if(path.startsWith('/api/et')) return et?new Response(et,{status:200}):new Response('utilgjengelig',{status:502});
    if(path.startsWith('/api/pt')) return new Response(pt,{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:locationCode,lines:[]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:0,graphs_expected:0});
    throw new Error(`Uventet kall: ${path}`);
  };
}

test('falls back to the station ET when Stop Monitoring and Togkart both fail', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T19:47:00+01:00')});
  const originalFetch=globalThis.fetch, smCalls=[];
  const et='<Siri><ServiceDelivery><EstimatedTimetableDelivery><ResponseTimestamp>2026-12-17T19:47:00+01:00</ResponseTimestamp><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>R60</LineRef><DirectionRef>ROS</DirectionRef><DatedVehicleJourneyRef>2391:2026-12-17</DatedVehicleJourneyRef><OriginName>Hamar</OriginName><DestinationName>Røros</DestinationName><OperatorRef>SJN</OperatorRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>2391</VehicleRef><EstimatedCalls><EstimatedCall><StopPointRef>ROS</StopPointRef><StopPointName>Røros</StopPointName><AimedArrivalTime>2026-12-17T21:43:00+01:00</AimedArrivalTime><ExpectedArrivalTime>2026-12-17T21:48:00+01:00</ExpectedArrivalTime><ArrivalPlatformName>2</ArrivalPlatformName></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  globalThis.fetch=stubRealtimeSources({locationCode:'ROS',et,smCalls});
  try {
    const result=await queryTrains({locationCode:'ROS',location:'Røros',date:'2026-12-17',today:'2026-12-17',fromTime:'19:47',toTime:'23:59'});
    assert.equal(smCalls.length,2,'Stop Monitoring is asked once more before giving up');
    assert.equal(result.realtime_unavailable,false);
    assert.deepEqual(result.items.map(item=>item.train_no),['2391']);
    assert.equal(result.items[0].expected_time,'21:48');
    assert.equal(result.source_time,'2026-12-17T19:47:00+01:00');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('warns that real-time data is missing when Stop Monitoring, Togkart and ET all fail', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T19:47:00+01:00')});
  const originalFetch=globalThis.fetch, smCalls=[];
  globalThis.fetch=stubRealtimeSources({locationCode:'RRS',et:null,smCalls});
  try {
    const result=await queryTrains({locationCode:'RRS',location:'Test',date:'2026-12-17',today:'2026-12-17',fromTime:'19:47',toTime:'23:59'});
    assert.equal(smCalls.length,2);
    assert.equal(result.realtime_unavailable,true);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

function smVisit({train,code,aimedArrival,expectedArrival,aimedDeparture='',atStop}) {
  return `<MonitoredStopVisit><MonitoringRef>${code}</MonitoringRef><MonitoredVehicleJourney><LineRef>F4</LineRef><FramedVehicleJourneyRef><DatedVehicleJourneyRef>${train}:2026-12-17</DatedVehicleJourneyRef></FramedVehicleJourneyRef><OperatorRef>VYT</OperatorRef><ProductCategoryRef>Rt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><OriginName>Oslo S</OriginName><DestinationName>Bergen</DestinationName><VehicleRef>${train}</VehicleRef><MonitoredCall><VehicleAtStop>${atStop}</VehicleAtStop><AimedArrivalTime>${aimedArrival}</AimedArrivalTime><ExpectedArrivalTime>${expectedArrival}</ExpectedArrivalTime><ArrivalStatus>noReport</ArrivalStatus><ArrivalPlatformName>3</ArrivalPlatformName>${aimedDeparture?`<AimedDepartureTime>${aimedDeparture}</AimedDepartureTime><ExpectedDepartureTime>${aimedDeparture}</ExpectedDepartureTime>`:''}</MonitoredCall></MonitoredVehicleJourney></MonitoredStopVisit>`;
}
function stubSmBoard(locationCode,visits) {
  const sm=`<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><ResponseTimestamp>2026-12-17T23:41:00+01:00</ResponseTimestamp><Status>true</Status><StopMonitoringDelivery><Status>yes</Status>${visits.join('')}</StopMonitoringDelivery></ServiceDelivery></Siri>`;
  return async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/sm')) return new Response(sm,{status:200});
    if(path.startsWith('/api/togkart')) return new Response('<html>503</html>',{status:503});
    if(path.startsWith('/api/et')) return new Response('<Siri><ServiceDelivery><EstimatedTimetableDelivery></EstimatedTimetableDelivery></ServiceDelivery></Siri>',{status:200});
    if(path.startsWith('/api/pt')) return new Response('<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>',{status:200});
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:locationCode,lines:[]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:0,graphs_expected:0});
    throw new Error(`Uventet kall: ${path}`);
  };
}

// Two type 75 sets as Bane NOR's Stop Monitoring reported train 1003 at Oslo S on 21 December 2026
// (cut to the wagons that matter here).
const wagon=(id,type,number,services=[],state='OPEN')=>`<tf:Wagon id="${id}" type="${type}" length="20.8" state="${state}" commercialNumber="${number}">`
  +(services.length?`<tf:Passenger>${services.map(category=>`<tf:Service category="${category}"/>`).join('')}</tf:Passenger>`:'')+'</tf:Wagon>';
const formation1003='<Extensions><SiriExtensionsContainer><tf:TrainFormation xmlns:tf="http://www.funkwerk-itk.com/Siri/TrainFormationExport" direction="FROM" stopPoint="218"><tf:Vehicle>'
  +`<tf:TrainPart type="MAIN">${wagon('75142','BMA75',1)}${wagon('75342','BCMU75',3,['conductor','wheelchair'])}${wagon('75542','BMB75',5)}</tf:TrainPart>`
  +`<tf:TrainPart type="MAIN">${wagon('75182','BMA75',6)}${wagon('75382','BCMU75',8,['wheelchair'],'CLOSED')}${wagon('75582','BMB75',10)}</tf:TrainPart>`
  +'</tf:Vehicle></tf:TrainFormation></SiriExtensionsContainer></Extensions>';

test('reads the wagons, sets and services of a train formation', () => {
  const formation=parseTrainFormation(formation1003);
  assert.deepEqual(formation.parts.map(part=>part.set),['75-42','75-82']);
  assert.deepEqual(formation.parts[0].cars.map(car=>car.number),['1','3','5']);
  assert.deepEqual(formation.parts[0].cars[1].services,['conductor','wheelchair']);
  assert.equal(formation.parts[1].cars[1].closed,true);
  assert.equal(formationSummary(formation),'Type 75 · 2 sett · 6 vogner');
  assert.equal(parseTrainFormation('<MonitoredCall></MonitoredCall>'),null);
});

test('the wagons stand in the same order whichever end Bane NOR lists them from', () => {
  // SJ 406 was listed engine first at Lillestrøm (direction TO) and engine last at Oslo S (FROM).
  const engine='<tf:Engine type="EL18"/>';
  const coaches=[wagon('50761','B5-7',7),wagon('50762','B5-5',5),wagon('50763','WLAB2',3)];
  const listed=(direction,cars)=>`<tf:TrainFormation xmlns:tf="x" direction="${direction}" stopPoint="5"><tf:Vehicle><tf:TrainPart type="MAIN">${cars.join('')}</tf:TrainPart></tf:Vehicle></tf:TrainFormation>`;
  const atLillestrom=parseTrainFormation(listed('TO',[engine,...[...coaches].reverse()]));
  const atOslo=parseTrainFormation(listed('FROM',[...coaches,engine]));
  assert.deepEqual(atLillestrom,atOslo);
  assert.deepEqual(atOslo.parts[0].cars.map(car=>car.number||car.kind),['7','5','3','engine']);
  // Two sets listed TO come back in the order of the FROM list, sets included.
  const toSets=formation1003.replace('direction="FROM"','direction="TO"')
    .replace(/(<tf:TrainPart type="MAIN">)([\s\S]*?)(<\/tf:TrainPart>)(<tf:TrainPart type="MAIN">)([\s\S]*?)(<\/tf:TrainPart>)/,
      (match,open1,first,close1,open2,second,close2)=>{
        const flip=body=>body.match(/<tf:Wagon[\s\S]*?<\/tf:Wagon>/g).reverse().join('');
        return `${open1}${flip(second)}${close1}${open2}${flip(first)}${close2}`;
      });
  assert.deepEqual(parseTrainFormation(toSets),parseTrainFormation(formation1003));
});

test('the power unit of a type 76 has no wagon number, and the wagon beside it gets it back', () => {
  // Train 425 at Støren on 21 December 2026: Bane NOR gave the power unit wagon 3 and the BC76 none.
  const listed=(cars)=>`<tf:TrainFormation xmlns:tf="x" direction="FROM"><tf:Vehicle><tf:TrainPart type="MAIN">${cars.map(([id,type,number,services=[]])=>wagon(id,type,number,services)).join('')}</tf:TrainPart></tf:Vehicle></tf:TrainFormation>`;
  const train425=parseTrainFormation(listed([['76505','BMB76',1],['76405','BPB76',2],['76605','XDE76',3],['76305','BC76','',['wheelchair']],['76205','BPA76',4],['76105','BMA76',5]]));
  const cars=train425.parts[0].cars;
  assert.deepEqual(cars.map(car=>car.kind),['wagon','wagon','power','wagon','wagon','wagon']);
  assert.deepEqual(cars.map(car=>car.number),['1','2','','3','4','5']);
  assert.equal(train425.parts[0].set,'76-05');
  assert.equal(formationSummary(train425),'Type 76 · 1 sett · 5 vogner');
  // Listed from the other end, Bane NOR numbers it right; it stays as it is.
  const train423=parseTrainFormation(listed([['76105','BMA76',1],['76205','BPA76',2],['76305','BC76',3,['wheelchair']],['76605','XDE76',''],['76405','BPB76',4],['76505','BMB76',5]]));
  assert.deepEqual(train423.parts[0].cars.map(car=>car.number),['1','2','3','','4','5']);
});

test('an engine-hauled train has no sets, only an engine and wagons', () => {
  const formation=parseTrainFormation('<tf:TrainFormation xmlns:tf="x"><tf:Vehicle><tf:TrainPart type="MAIN"><tf:Engine id="2256" type="EL 18" length="18.5" state="CLOSED"/></tf:TrainPart>'
    +`<tf:TrainPart type="MAIN">${wagon('7012','B7',1)}${wagon('7044','B7',2)}</tf:TrainPart><tf:TrainPart type="MAIN">${wagon('7130','BF14',3)}</tf:TrainPart></tf:Vehicle></tf:TrainFormation>`);
  assert.equal(formation.parts[0].cars[0].kind,'engine');
  assert.deepEqual(formation.parts.map(part=>part.set || null),[null,null,null]);
  assert.equal(formationSummary(formation),'Lok · 3 vogner');
});

test('a board row from Stop Monitoring carries the formation at the station', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T23:41:00+01:00')});
  const originalFetch=globalThis.fetch;
  const withFormation=smVisit({train:'1003',code:'OSL',aimedArrival:'2026-12-17T23:50:00+01:00',expectedArrival:'2026-12-17T23:50:00+01:00',
    aimedDeparture:'2026-12-17T23:52:00+01:00',atStop:false}).replace('</MonitoredCall>',`${formation1003}</MonitoredCall>`);
  const without=smVisit({train:'1005',code:'OSL',aimedArrival:'2026-12-17T23:55:00+01:00',expectedArrival:'2026-12-17T23:55:00+01:00',
    aimedDeparture:'2026-12-17T23:56:00+01:00',atStop:false});
  globalThis.fetch=stubSmBoard('OSL',[withFormation,without]);
  try {
    const result=await queryTrains({locationCode:'OSL',location:'Oslo S',date:'2026-12-17',today:'2026-12-17',fromTime:'23:41',toTime:'23:59',eventType:'departure'});
    const train1003=result.items.find(item=>item.train_no==='1003'), train1005=result.items.find(item=>item.train_no==='1005');
    assert.deepEqual(train1003.formation.parts.map(part=>part.set),['75-42','75-82']);
    assert.equal(train1005.formation,undefined);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the formation of a train is found at the stops ahead of it', async () => {
  // 1772 on 31 December 2026: gone from Bodø, and set 93-02 given at Fauske.
  const wagon=(id,type,no)=>`<tf:Wagon id="${id}" type="${type}" state="OPEN" commercialNumber="${no}"><tf:Passenger/></tf:Wagon>`;
  const formation=`<Extensions><tf:TrainFormation xmlns:tf="x" direction="FROM"><tf:Vehicle><tf:TrainPart type="MAIN">${wagon(9302,'BM93',1)}${wagon(9352,'BCM93',2)}</tf:TrainPart></tf:Vehicle></tf:TrainFormation></Extensions>`;
  const visit=smVisit({train:'1772',code:'FAU',aimedArrival:'2026-12-31T13:35:30+01:00',expectedArrival:'2026-12-31T13:35:30+01:00',aimedDeparture:'2026-12-31T13:36:00+01:00',atStop:false})
    .replace(/<DatedVehicleJourneyRef>[^<]*/,'<DatedVehicleJourneyRef>1772:2026-12-31').replace('</MonitoredCall>',`${formation}</MonitoredCall>`);
  const originalFetch=globalThis.fetch, asked=[], answer=stubSmBoard('FAU',[visit]);
  globalThis.fetch=async url=>{ asked.push(new URL(String(url),'https://x').searchParams); return asked.at(-1).get('MonitoringRef')==='FAU' ? answer(url) : new Response('<Siri/>'); };
  try {
    const route=[{code:'BO',planned_departure:'12:51',actual_departure:'12:51',state:'current'},{code:'MØR',planned_arrival:'12:59',passing:true},
      {code:'VAL',planned_arrival:'13:27'},{code:'FAU',planned_arrival:'13:35',planned_departure:'13:36'},{code:'ROG',planned_arrival:'13:59'}];
    const found=await trainFormation({journey_id:'1772:2026-12-31',category:'Persontog',route},'2026-12-31');
    assert.deepEqual(found.parts.map(part=>part.set),['93-02']);
    assert.equal(formationSummary(found),'Type 93 · 1 sett · 2 vogner');
    assert.deepEqual(asked.map(p=>p.get('MonitoringRef')),['VAL','FAU']);
    assert.equal(asked[1].get('StartTime'),'2026-12-31T13:25:00+01:00');
    // After midnight the stops are on the next day. Nothing is asked for a
    // freight train, or for one that has come all the way.
    asked.length=0;
    assert.equal(await trainFormation({journey_id:'605:2026-12-31',route:[{code:'OSL',planned_departure:'23:20',actual_departure:'23:20'},{code:'BRG',planned_arrival:'06:51'}]},'2026-12-31'),null);
    assert.equal(asked[0].get('StartTime'),'2027-01-01T06:40:00+01:00');
    asked.length=0;
    assert.equal(await trainFormation({journey_id:'5790:2026-12-31',category:'Godstog',route},'2026-12-31'),null);
    assert.equal(await trainFormation({journey_id:'1772:2026-12-31',route:route.map(stop=>({...stop,actual_arrival:'13:00'}))},'2026-12-31'),null);
    assert.equal(asked.length,0);
  } finally { globalThis.fetch=originalFetch; }
});

test('a train reported at the platform of its final stop counts as arrived, not delayed', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T23:41:00+01:00')});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=stubSmBoard('BRG',[smVisit({train:'67',code:'BRG',aimedArrival:'2026-12-17T23:18:00+01:00',
    expectedArrival:'2026-12-17T23:20:09+01:00',atStop:true})]);
  try {
    // Seen from now the train is no longer shown as overdue.
    const now=await queryTrains({locationCode:'BRG',location:'Bergen',date:'2026-12-17',today:'2026-12-17',fromTime:'23:41',toTime:'23:59'});
    assert.equal(now.items.some(item=>item.train_no==='67'),false);
    // Like any arrived train it leaves the live board at once, also in a window
    // that includes its arrival time.
    const window=await queryTrains({locationCode:'BRG',location:'Bergen',date:'2026-12-17',today:'2026-12-17',fromTime:'23:15',toTime:'23:59'});
    assert.equal(window.items.some(item=>item.train_no==='67'),false);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a train at the platform of an intermediate stop stays active until it departs', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-17T23:41:00+01:00')});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=stubSmBoard('VSS',[smVisit({train:'65',code:'VSS',aimedArrival:'2026-12-17T23:38:00+01:00',
    expectedArrival:'2026-12-17T23:39:00+01:00',aimedDeparture:'2026-12-17T23:45:00+01:00',atStop:true})]);
  try {
    const result=await queryTrains({locationCode:'VSS',location:'Voss',date:'2026-12-17',today:'2026-12-17',fromTime:'23:41',toTime:'23:59',eventType:'departure'});
    const train=result.items.find(item=>item.train_no==='65');
    assert.ok(train);
    assert.notEqual(train.status,'Passert');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a graph-only train shows its whole route from the other graphs', async () => {
  const originalFetch=globalThis.fetch;
  const requested=[];
  globalThis.fetch=async url=>{
    url=String(url);
    if(url==='/locations.json') return Response.json([{code:'BO',name:'Bodø'},{code:'MSJ',name:'Mosjøen'},{code:'GRG',name:'Grong'},{code:'TND',name:'Trondheim S'}]);
    if(url.startsWith('/api/daily-graph-train?')) {
      requested.push(Object.fromEntries(new URL(url,'https://togoversikt.no').searchParams));
      return Response.json({date:'2026-12-20',train_no:'5798',lines:[13,12],route:[
        {code:'BO',time:'18:36',date:'2026-12-19'},{code:'MSJ',time:'23:53',date:'2026-12-19'},
        {code:'GRG',time:'02:37',date:'2026-12-20',arrival:'02:30',arrival_date:'2026-12-20'},
        {code:'TND',time:'05:44',date:'2026-12-20'}]});
    }
    return new Response('',{status:404});
  };
  try {
    const item={journey_id:'graph:2026-12-20:12:5798:02:37:1',train_no:'5798',time:'02:37',planned_time:'02:37',graph_only:true,
      origin:'Bodø',destination:'Trondheim S',graph_route:[{code:'GRG',name:'Grong',time:'02:37'},{code:'TND',name:'Trondheim S',time:'05:44'}]};
    const detail=await trainDetail({journeyId:item.journey_id,date:'2026-12-20',locationCode:'GRG',today:'2026-12-19',item});
    assert.deepEqual(requested,[{date:'2026-12-20',train:'5798',location:'GRG',time:'02:37'}]);
    assert.deepEqual(detail.route.map(stop=>stop.name),['Bodø','Mosjøen','Grong','Trondheim S']);
    assert.equal(detail.origin,'Bodø');
    const unnamed=await trainDetail({journeyId:item.journey_id,date:'2026-12-20',locationCode:'GRG',today:'2026-12-19',item:{...item,origin:'Grong'}});
    assert.equal(unnamed.origin,'Bodø');
    assert.equal(unnamed.destination,'Trondheim S');
    assert.equal(detail.route[0].planned_date,'2026-12-19');
    const grong=detail.route[2];
    assert.equal(grong.selected,true);
    assert.equal(grong.planned_arrival,'02:30');
    assert.equal(grong.planned_departure,'02:37');
    // Svaret gjenbrukes, så tavla og togvisningen viser det samme.
    const again=await trainDetail({journeyId:item.journey_id,date:'2026-12-20',locationCode:'GRG',today:'2026-12-19',item});
    assert.equal(requested.length,1);
    assert.equal(again.origin,'Bodø');
    // Uten svar fra den nye tjenesten vises biten fra grafen på stasjonen.
    globalThis.fetch=async url=>String(url)==='/locations.json'?Response.json([]):new Response('',{status:500});
    const fallback=await trainDetail({journeyId:item.journey_id,date:'2026-12-21',locationCode:'GRG',today:'2026-12-19',item});
    assert.deepEqual(fallback.route.map(stop=>stop.code),['GRG','TND']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('finds a train by its number on the chosen date: live today, the timetable later', async () => {
  const originalFetch=globalThis.fetch;
  const requested=[];
  const call=(code,name,arr,dep)=>`<EstimatedCall><StopPointRef>${code}</StopPointRef><StopPointName>${name}</StopPointName>${arr?`<AimedArrivalTime>${arr}</AimedArrivalTime>`:''}${dep?`<AimedDepartureTime>${dep}</AimedDepartureTime>`:''}</EstimatedCall>`;
  const et='<Siri><ServiceDelivery><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>'
    // Yesterday's 601 still in the feed after midnight is not today's.
    +'<EstimatedVehicleJourney><DatedVehicleJourneyRef>601:2026-12-20</DatedVehicleJourneyRef><OriginName>Oslo S</OriginName><DestinationName>Bergen</DestinationName><OperatorRef>VYT</OperatorRef><VehicleRef>601</VehicleRef><EstimatedCalls>'
    +call('OSL','Oslo S','','2026-12-20T08:25:00+01:00')+call('BRG','Bergen','2026-12-20T15:12:00+01:00','')+'</EstimatedCalls></EstimatedVehicleJourney>'
    +'<EstimatedVehicleJourney><DatedVehicleJourneyRef>601:2026-12-21</DatedVehicleJourneyRef><OriginName>Oslo S</OriginName><DestinationName>Bergen</DestinationName><OperatorRef>VYT</OperatorRef><VehicleRef>601</VehicleRef><EstimatedCalls>'
    +call('OSL','Oslo S','','2026-12-21T08:25:00+01:00')+call('BRG','Bergen','2026-12-21T15:12:00+01:00','')+'</EstimatedCalls></EstimatedVehicleJourney>'
    +'</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>VYT</OperatorRef><DatedVehicleJourney><DatedVehicleJourneyCode>601:2026-12-23</DatedVehicleJourneyCode><DatedCalls>'
    +'<DatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName><AimedDepartureTime>2026-12-23T08:25:00+01:00</AimedDepartureTime></DatedCall>'
    +'<DatedCall><StopPointRef>BRG</StopPointRef><StopPointName>Bergen</StopPointName><AimedArrivalTime>2026-12-23T15:12:00+01:00</AimedArrivalTime></DatedCall>'
    +'</DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  globalThis.fetch=async url=>{
    url=String(url); requested.push(url);
    if(url==='/locations.json') return Response.json([{code:'OSL',name:'Oslo S'},{code:'BRG',name:'Bergen'}]);
    if(url.startsWith('/api/et?')) return new Response(et);
    if(url.startsWith('/api/togkart?')) return Response.json({Fares:[]});
    if(url.startsWith('/api/pt?')) return new Response(pt);
    return new Response('',{status:404});
  };
  try {
    const today=await findTrainsByNumber('601','2026-12-21','2026-12-21');
    assert.equal(today.length,1);
    assert.deepEqual({...today[0],codes:today[0].codes.join(',')},{journey_id:'601:2026-12-21',train_no:'601',line:'',operator_code:'VYT',
      operator:today[0].operator,category:today[0].category,direction_ref:'',origin:'Oslo S',destination:'Bergen',departure:'08:25',arrival:'15:12',
      cancelled:false,codes:'OSL,BRG',date:'2026-12-21'});
    assert.ok(requested.some(url=>url==='/api/togkart?train=601'));
    assert.ok(!requested.some(url=>url.startsWith('/api/pt?')),'the live feed was enough');
    const later=await findTrainsByNumber('601','2026-12-23','2026-12-21');
    assert.deepEqual(later.map(train=>[train.journey_id,train.departure,train.arrival]),[['601:2026-12-23','08:25','15:12']]);
    const pt=new URL(requested.find(url=>url.startsWith('/api/pt?')),'https://togoversikt.no').searchParams;
    assert.equal(pt.get('TrainNumbers'),'601');
    assert.equal(pt.get('StopPointRef'),'');
    assert.equal(pt.get('IncludeFullJourney'),'true');
    assert.deepEqual(await findTrainsByNumber('60a','2026-12-21','2026-12-21'),[]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a train only the graphs know of is found by its number too, as its whole route', async () => {
  const originalFetch=globalThis.fetch;
  const requested=[];
  globalThis.fetch=async url=>{
    url=String(url); requested.push(url);
    if(url==='/locations.json') return Response.json([{code:'LRK',name:'Lerkendal'},{code:'TND',name:'Trondheim S'}]);
    if(url.startsWith('/api/et?')) return new Response('<Siri><ServiceDelivery><EstimatedTimetableDelivery></EstimatedTimetableDelivery></ServiceDelivery></Siri>');
    if(url.startsWith('/api/togkart?')) return Response.json({Fares:[]});
    if(url.startsWith('/api/pt?')) return new Response('<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>');
    if(url.startsWith('/api/daily-graph-find?')) return Response.json({date:'2026-12-22',train_no:'11763',trains:[{train_no:'11763',lines:[12,9],
      route:[{code:'LRK',time:'08:26',date:'2026-12-22'},{code:'SVN',time:'08:29',date:'2026-12-22'},{code:'TND',time:'08:35',date:'2026-12-22'}]}]});
    return new Response('',{status:404});
  };
  try {
    const found=await findTrainsByNumber('11763','2026-12-22','2026-12-22');
    assert.equal(found.length,1);
    assert.equal(found[0].graph,true);
    assert.deepEqual([found[0].origin,found[0].destination,found[0].departure,found[0].arrival,found[0].category],
      ['Lerkendal','Trondheim S','08:26','08:35','Rutegraf']);
    assert.deepEqual(found[0].codes,['LRK','SVN','TND']);
    const find=new URL(requested.find(url=>url.startsWith('/api/daily-graph-find?')),'https://togoversikt.no').searchParams;
    assert.deepEqual(Object.fromEntries(find),{date:'2026-12-22',train:'11763'});
    // As the train view gets it from the search: the whole route, from the place in the field.
    const item={...found[0],graph_only:true,graph_route_resolved:true,time:'08:35',planned_time:'08:35',
      graph_route:found[0].graph_whole_route.map(stop=>({code:stop.code,name:stop.code,time:stop.time}))};
    const detail=await trainDetail({journeyId:item.journey_id,date:'2026-12-22',locationCode:'TND',today:'2026-12-22',item});
    assert.deepEqual(detail.route.map(stop=>stop.code),['LRK','SVN','TND']);
    assert.equal(detail.route.at(-1).selected,true);
    assert.equal(detail.origin,'Lerkendal');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('blokkposter skrives «BP»', () => {
  assert.equal(placeName('Kjerringmyrene Bp.'), 'Kjerringmyrene BP');
  assert.equal(placeName('Røykås Bp'), 'Røykås BP');
  assert.equal(placeName('Lagerud Bp.B'), 'Lagerud Bp.B');
  assert.equal(placeName('Bpstasjon'), 'Bpstasjon');
  assert.equal(placeName('Oslo S'), 'Oslo S');
  assert.equal(placeName(undefined), undefined);
});

test('an earlier date reads only the archive of the place, and a train elsewhere by its number', async () => {
  archiveRequests.length=0;
  await withArchiveFetch('2026-12-17',archived1617,async () => {
    // Opened from the train search while Oslo S is chosen: 1617 does not call there.
    const detail=await trainDetail({journeyId:'siri:1617:2026-12-17',date:'2026-12-17',locationCode:'OSL',locationName:'Oslo S',
      today:'2026-12-18',item:{journey_id:'siri:1617:2026-12-17',train_no:'1617',time:'09:41'}});
    assert.equal(detail.route.find(stop=>stop.code==='KLØ').actual_departure,'09:46');
  });
  // Never the whole day. (The lookup by number may come from the cache of an earlier test.)
  assert.equal(archiveRequests[0],'?date=2026-12-17&location=OSL');
  assert.ok(archiveRequests.every(query=>/&(location|trains)=/.test(query)),archiveRequests.join(' '));
});

test('a graph train on the board of a block post opens with real-time data when it runs (300 at Kråkvål BP)', async () => {
  const epoch=iso=>Date.parse(iso)/1000;
  const fare={train_id:'300:2026-12-22',train_no:300,company:'VY',line_no:'RE10',origin:'LHM',destination:'EVL',stopindex:1,stops:[
    {city:'LHM',std:epoch('2026-12-22T03:36:00+01:00'),atd:epoch('2026-12-22T03:36:30+01:00')},
    {city:'HMR',sta:epoch('2026-12-22T04:22:00+01:00'),std:epoch('2026-12-22T04:24:00+01:00'),ata:epoch('2026-12-22T04:23:00+01:00'),atd:epoch('2026-12-22T04:24:10+01:00')},
    {city:'EVL',sta:epoch('2026-12-22T04:58:00+01:00'),eta:epoch('2026-12-22T04:59:00+01:00')}]};
  const item={journey_id:'graph:2026-12-22:8:300:04:56',train_no:'300',graph_only:true,graph_fallback:true,origin:'Hamar',destination:'Eidsvoll',
    time:'04:56',planned_time:'04:56',graph_route:[{code:'HMR',name:'Hamar',time:'04:24'},{code:'KRK',name:'Kråkvål BP',time:'04:56'},{code:'EVL',name:'Eidsvoll',time:'04:58'}]};
  let togkart={Fares:[fare]};
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/togkart?train=300')) return Response.json(togkart);
    if(path.startsWith('/api/et')) return new Response('<Siri><ServiceDelivery><EstimatedTimetableDelivery/></ServiceDelivery></Siri>');
    if(path.startsWith('/api/daily-graph')) return Response.json({detail:'ingen'},{status:404});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const detail=await trainDetail({journeyId:item.journey_id,date:'2026-12-22',locationCode:'KRK',today:'2026-12-22',item,force:true});
    assert.equal(detail.graph_only,undefined);
    assert.doesNotMatch(detail.status,/Hentet fra rutegraf/);
    const krk=detail.route.find(stop=>stop.code==='KRK');
    assert.equal(krk.selected,true);
    assert.equal(krk.graph_passing,true);
    assert.equal(detail.route.find(stop=>stop.code==='HMR').actual_departure,'04:24');
    // Not in Togkart: a train only the graphs know of.
    togkart={Fares:[]};
    const graph=await trainDetail({journeyId:item.journey_id,date:'2026-12-22',locationCode:'KRK',today:'2026-12-22',item,force:true});
    assert.equal(graph.graph_only,true);
    assert.match(graph.status,/Hentet fra rutegraf/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a train the board of a block post has from the graphs only shows its real-time status when Togkart has it running', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-06-15T12:30:00+02:00')});
  const epoch=iso=>Date.parse(iso)/1000;
  const graph={date:'2026-06-15',trains:[],graphs_loaded:1,graphs_expected:1,checked_at:'2026-06-15T01:50:00+02:00',possible_work_trains:[
    {journey_id:'graph:2026-06-15:8:330:12:20:1',train_no:'330',line_number:8,origin_code:'HMR',destination_code:'EVL',work_hint:false,
      route:[{code:'HMR',time:'12:20',minute:740},{code:'KRK',time:'12:50',minute:770},{code:'EVL',time:'12:52',minute:772}]},
    {journey_id:'graph:2026-06-15:8:10805:12:40:1',train_no:'10805',line_number:8,origin_code:'HMR',destination_code:'EVL',work_hint:true,
      route:[{code:'HMR',time:'12:40',minute:760},{code:'KRK',time:'12:55',minute:775},{code:'EVL',time:'12:58',minute:778}]}]};
  // Started the day before, as a night train: found by the time, not the date.
  const fare={train_id:'330:2026-06-14',train_no:330,company:'VY',line_no:'RE10',origin:'HOV',destination:'EVL',stopindex:1,stops:[
    {city:'TRD',std:epoch('2026-06-14T23:36:00+02:00'),atd:epoch('2026-06-14T23:36:20+02:00')},
    {city:'HMR',sta:epoch('2026-06-15T12:18:00+02:00'),std:epoch('2026-06-15T12:20:00+02:00'),ata:epoch('2026-06-15T12:19:00+02:00'),atd:epoch('2026-06-15T12:21:10+02:00')},
    {city:'EVL',sta:epoch('2026-06-15T12:52:00+02:00'),eta:epoch('2026-06-15T12:54:00+02:00')}]};
  const et='<Siri><ServiceDelivery><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>RE10</LineRef><DatedVehicleJourneyRef>330:2026-06-14</DatedVehicleJourneyRef><OriginName>Lillehammer</OriginName><DestinationName>Skien</DestinationName><OperatorRef>VY</OperatorRef><VehicleRef>330</VehicleRef><EstimatedCalls><EstimatedCall><StopPointRef>EVL</StopPointRef><StopPointName>Eidsvoll</StopPointName><AimedArrivalTime>2026-06-15T12:52:00+02:00</AimedArrivalTime></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
  const asked=[];
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    if(path.startsWith('/api/pt')) return new Response('<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>');
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'KRK',lines:[8]});
    if(path.startsWith('/api/daily-graph-train')) return Response.json({detail:'ingen'},{status:404});
    if(path.startsWith('/api/daily-graphs')) return Response.json(graph);
    if(path.startsWith('/api/sm')) return new Response('<Siri><ServiceDelivery><StopMonitoringDelivery></StopMonitoringDelivery></ServiceDelivery></Siri>');
    if(path.startsWith('/api/togkart?trains=')) { asked.push(path); return Response.json({Fares:[fare]}); }
    if(path.startsWith('/api/togkart')) return Response.json({Fares:[]});
    if(path.startsWith('/api/et')) return new Response(et);
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'KRK',location:'Kråkvål BP',date:'2026-06-15',today:'2026-06-15',fromTime:'12:30',toTime:'23:59'});
    assert.deepEqual(asked.filter(path=>path.startsWith('/api/togkart')),['/api/togkart?trains=10805,330']);
    const train=result.items.find(item=>item.train_no==='330');
    assert.equal(train.graph_live,true);
    assert.ok(!train.graph_only);
    assert.equal(train.planned_time,'12:50');
    // No real-time data at the block post: its plan, not Eidsvoll's +2. It
    // left Hamar 12:21:10 for 12:20: a warning that it may be 1 min late.
    assert.equal(train.expected_time || '','');
    assert.equal(train.delay_source,undefined);
    assert.deepEqual(train.delay_warning,{kind:'recorded',name:train.delay_warning.name,minutes:1});
    assert.match(train.delay_warning.name,/^(Hamar|HMR)$/);
    assert.equal(train.status,'I rute');
    assert.equal(train.origin,'Lillehammer');
    assert.equal(train.destination,'Skien');
    // Not in Togkart: still from the graph.
    const other=result.items.find(item=>item.train_no==='10805');
    assert.equal(other.graph_only,true);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a timetable train that has finished gets its registered times from today\'s archive', async t => {
  // 2382 left Røros at 08:22 this morning. Stop Monitoring and Togkart no
  // longer have it, so only the timetable and today's archive know it.
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-22T14:50:00+01:00')});
  const pt='<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame><OperatorRef>SJN</OperatorRef><LineRef>R60</LineRef><DirectionRef>HMR</DirectionRef><DatedVehicleJourney><DatedVehicleJourneyCode>2382:2026-12-22</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls>'
    +'<DatedCall><StopPointRef>TND</StopPointRef><StopPointName>Trondheim S</StopPointName><AimedDepartureTime>2026-12-22T05:20:00+01:00</AimedDepartureTime></DatedCall>'
    +'<DatedCall><StopPointRef>ROS</StopPointRef><StopPointName>Røros</StopPointName><AimedArrivalTime>2026-12-22T08:17:00+01:00</AimedArrivalTime><AimedDepartureTime>2026-12-22T08:22:00+01:00</AimedDepartureTime><DeparturePlatformName>1</DeparturePlatformName></DatedCall>'
    +'<DatedCall><StopPointRef>HMR</StopPointRef><StopPointName>Hamar</StopPointName><AimedArrivalTime>2026-12-22T11:52:00+01:00</AimedArrivalTime></DatedCall>'
    +'</DatedCalls></DatedVehicleJourney><DatedVehicleJourney><DatedVehicleJourneyCode>2381:2026-12-22</DatedVehicleJourneyCode><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><DatedCalls>'
    +'<DatedCall><StopPointRef>HMR</StopPointRef><StopPointName>Hamar</StopPointName><AimedDepartureTime>2026-12-22T08:00:00+01:00</AimedDepartureTime></DatedCall>'
    +'<DatedCall><StopPointRef>ROS</StopPointRef><StopPointName>Røros</StopPointName><AimedArrivalTime>2026-12-22T11:38:00+01:00</AimedArrivalTime><ArrivalPlatformName>2</ArrivalPlatformName></DatedCall>'
    +'</DatedCalls></DatedVehicleJourney></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const archive={archived_at:'2026-12-22T14:45:00+01:00',Fares:[{train_no:'2381',train_id:'siri:2381:2026-12-22',origin:'HMR',destination:'ROS',line_no:'R60',company:'SJN',
    stops:[
      {city:'HMR',std:epoch('2026-12-22T08:00:00+01:00'),atd:epoch('2026-12-22T08:00:30+01:00')},
      {city:'ROS',sta:epoch('2026-12-22T11:38:00+01:00'),ata:epoch('2026-12-22T11:39:00+01:00'),track:'2'},
    ]},{train_no:'2382',train_id:'siri:2382:2026-12-22',origin:'TND',destination:'HMR',line_no:'R60',company:'SJN',company_name:'SJ Norge AS',
    stops:[
      {city:'TND',std:epoch('2026-12-22T05:20:00+01:00'),atd:epoch('2026-12-22T05:21:00+01:00')},
      {city:'ROS',sta:epoch('2026-12-22T08:17:00+01:00'),std:epoch('2026-12-22T08:22:00+01:00'),ata:epoch('2026-12-22T08:16:00+01:00'),atd:epoch('2026-12-22T08:22:30+01:00'),track:'1'},
      {city:'HMR',sta:epoch('2026-12-22T11:52:00+01:00'),ata:epoch('2026-12-22T11:49:00+01:00')},
    ]}]};
  const sm='<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><ResponseTimestamp>2026-12-22T14:50:00+01:00</ResponseTimestamp><Status>true</Status><StopMonitoringDelivery><Status>yes</Status></StopMonitoringDelivery></ServiceDelivery></Siri>';
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    const archived=archiveAnswer(path,'2026-12-22',archive);
    if(archived) return archived;
    if(path.startsWith('/api/sm')) return new Response(sm);
    if(path.startsWith('/api/togkart')) return Response.json({Fares:[]});
    if(path.startsWith('/api/et')) return new Response('<Siri><ServiceDelivery><EstimatedTimetableDelivery></EstimatedTimetableDelivery></ServiceDelivery></Siri>');
    if(path.startsWith('/api/pt')) return new Response(pt);
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'ROS',lines:[]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:0,graphs_expected:0});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'ROS',location:'Røros',date:'2026-12-22',today:'2026-12-22',fromTime:'06:00',toTime:'23:59',eventType:'departure'});
    const train=result.items.find(item=>item.train_no==='2382');
    assert.ok(train,'2382 står på tavla');
    assert.match(train.status,/Passert|Avgått/);
    assert.equal(train.operator,'SJ Norge','same operator name as the rest of the board');
    assert.equal(train.actual_time,'08:22');
    // 2381 ended at Røros: looking back, it stays on the board as arrived.
    const arrivals=await queryTrains({locationCode:'ROS',location:'Røros',date:'2026-12-22',today:'2026-12-22',fromTime:'06:00',toTime:'23:59',eventType:'arrival'});
    const arrived=arrivals.items.find(item=>item.train_no==='2381');
    assert.ok(arrived,'2381 står på tavla');
    assert.match(arrived.status,/Ankommet/);
    assert.equal(arrived.actual_time,'11:39');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a board that looks back in time keeps the trains that have arrived', () => {
  const items=[
    {train_no:'2381',time:'11:39',planned_time:'11:38',actual_time:'11:39',status:'Ankommet'},
    {train_no:'2382',time:'08:22',planned_time:'08:22',actual_time:'08:22',status:'Passert'},
    {train_no:'2378',time:'04:18',planned_time:'04:18',actual_time:'04:18',status:'Passert'},
  ];
  assert.deepEqual(filterLiveItems(items,'06:00','23:59',false,true).map(item=>[item.train_no,item.status]),
    [['2381','Ankommet'],['2382','Passert']]);
  // The board for now still lets an arrived train go.
  assert.deepEqual(filterLiveItems(items,'06:00','23:59',false).map(item=>item.train_no),['2382']);
});

test('a train that has gone from the station it set off from is marked so the page says «Avgått»', () => {
  const items=[
    {train_no:'2388',origin:'Røros',destination:'Hamar',status:'Passert'},
    {train_no:'2382',origin:'Trondheim S',destination:'Hamar',status:'Passert'},
    {train_no:'2381',origin:'Hamar',destination:'Røros',status:'Ankommet'},
    {train_no:'2390',origin:'Røros',destination:'Hamar',status:'Planlagt'},
  ];
  const marked=markDepartedFromOrigin(items,'ROS','Røros');
  assert.deepEqual(marked.filter(item=>item.from_origin).map(item=>item.train_no),['2388']);
  // The status itself stays «Passert», so every rule for a train that has gone still holds.
  assert.equal(marked[0].status,'Passert');
});

// 2385 left Røros 5 min late. On Røros–Støren SIRI ET only repeats the
// timetable (Glåmos «on time»), and Togkart has no forecast at Støren.
function journey2385() {
  const at=(clock,offset='+01:00')=>`2026-12-22T${clock}:00${offset}`;
  const call=(code,name,arrival,departure,extra={})=>({code,name,aimed_arrival_iso:arrival?at(arrival):'',aimed_departure_iso:departure?at(departure):'',
    planned_iso:at(arrival || departure),planned:arrival || departure,expected_arrival_iso:'',expected_departure_iso:'',expected_iso:'',expected:'',
    actual_arrival_iso:'',actual_departure_iso:'',actual_iso:'',actual:'',platform:'1',passing:false,status_raw:'',state:'estimated',...extra});
  return {journey_id:'2385:2026-12-22',train_no:'2385',origin:'Hamar',destination:'Trondheim S',source:'Bane NOR Togkart',route:[
    call('HMR','Hamar','','12:30',{actual_departure_iso:at('12:30'),actual_iso:at('12:30'),state:'recorded'}),
    call('ROS','Røros','15:39','15:44',{actual_arrival_iso:at('15:39'),actual_departure_iso:at('15:49'),actual_iso:at('15:49'),state:'recorded'}),
    call('GOS','Glåmos','15:53','15:54',{expected_arrival_iso:at('15:53'),expected_departure_iso:at('15:54'),expected_iso:at('15:53'),expected:'15:53'}),
    call('RGN','Rognes','17:11','17:12'),
    call('STØ','Støren','17:23','17:27'),
    call('TND','Trondheim S','18:10','',{expected_arrival_iso:at('18:12'),expected_iso:at('18:12'),expected:'18:12'}),
  ]};
}

test('on Røros–Støren a stop keeps its plan, with a warning when the train left Røros late', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-22T15:50:00+01:00')});
  const route=withNearestDelay(journey2385()).route;
  const byCode=Object.fromEntries(route.map(call=>[call.code,call]));
  // Left Røros 15:49 for 15:44: Glåmos and Rognes keep their plan (the
  // forecast only repeats it), and may be 5 min late.
  assert.equal(byCode.GOS.expected_arrival_iso,'2026-12-22T15:53:00+01:00','the timetable echo, not +5');
  assert.equal(byCode.GOS.delay_source,undefined);
  assert.deepEqual(byCode.GOS.delay_warning,{kind:'recorded',name:'Røros',minutes:5});
  assert.equal(byCode.RGN.expected_arrival_iso,'');
  assert.deepEqual(byCode.RGN.delay_warning,{kind:'recorded',name:'Røros',minutes:5});
  // Støren is a station with real-time data: without a forecast it keeps its plan, as Bane NOR has it.
  assert.equal(byCode['STØ'].expected_arrival_iso,'');
  assert.equal(byCode['STØ'].delay_warning,undefined);
  assert.equal(byCode.TND.expected_arrival_iso,'2026-12-22T18:12:00+01:00','a forecast of its own is kept');
  const [glamos]=queryDataset({journeys:[journey2385()]},'GOS','2026-12-22','00:00','23:59',true,'arrival');
  assert.equal(glamos.status,'I rute');
  assert.equal(glamos.time,'15:53');
  assert.deepEqual(glamos.delay_warning,{kind:'recorded',name:'Røros',minutes:5});
  // Left Røros on time: no warning.
  const onTime=journey2385(); onTime.route=onTime.route.map(call=>call.code==='ROS'?{...call,actual_departure_iso:'2026-12-22T15:44:00+01:00',actual_iso:'2026-12-22T15:44:00+01:00'}:call);
  assert.equal(withNearestDelay(onTime).route.find(call=>call.code==='GOS').delay_warning,undefined);
  // Not yet registered anywhere: nothing to go by, the timetable stands.
  const planned=journey2385(); planned.route=planned.route.map(call=>({...call,actual_arrival_iso:'',actual_departure_iso:'',actual_iso:'',state:'estimated'}));
  assert.equal(withNearestDelay(planned),planned);
});

test('on Røros–Støren the board gets the warning from the train\'s journey, and keeps the plan', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-22T15:50:00+01:00')});
  const echo={journey_id:'2385:2026-12-22',train_no:'2385',time:'15:53',planned_time:'15:53',expected_time:'15:53',actual_time:'',status:'I rute',event_type:'arrival'};
  const [glamos]=estimateOnStretch([echo],[journey2385()],'GOS','2026-12-22','arrival');
  assert.equal(glamos.status,'I rute');
  assert.equal(glamos.time,'15:53');
  assert.deepEqual(glamos.delay_warning,{kind:'recorded',name:'Røros',minutes:5});
  // Outside the stretch Stop Monitoring's forecast stands.
  assert.deepEqual(estimateOnStretch([echo],[journey2385()],'HMR','2026-12-22','arrival'),[echo]);
});

test('once its time has gone, a point without registrations says what is known: trolig passert, still standing, or passed', () => {
  const now=Date.parse('2026-12-22T16:05:00+01:00');
  // Left Røros 5 min late, nothing after: Glåmos (15:53, may be 5 min late) «Trolig passert» from 15:58.
  const gone=withNearestDelay(journey2385());
  const glamos=gone.route.find(call=>call.code==='GOS');
  assert.deepEqual(uncertainPointStatus(gone,glamos,'arrival',now),{status:'Trolig passert'});
  // Before its time and the 5 min: nothing to say yet.
  assert.equal(uncertainPointStatus(gone,glamos,'arrival',Date.parse('2026-12-22T15:57:00+01:00')),null);
  // Still standing at Røros (came, not gone): delayed, a minute more each minute.
  const standing=journey2385();
  standing.route=standing.route.map(call=>call.code==='ROS'?{...call,actual_departure_iso:'',actual_iso:call.actual_arrival_iso}:call);
  // At 15:50, 6 min past its departure: Glåmos keeps its plan, with a warning that it stands at Røros.
  const early=withNearestDelay(standing,Date.parse('2026-12-22T15:50:00+01:00'));
  assert.equal(early.route.find(call=>call.code==='GOS').expected_arrival_iso,'2026-12-22T15:53:00+01:00');
  assert.deepEqual(early.route.find(call=>call.code==='GOS').delay_warning,{kind:'standing',name:'Røros',minutes:6});
  // At 16:05 still there, past even that: a minute more each minute.
  const estimated=withNearestDelay(standing,Date.parse('2026-12-22T15:50:00+01:00'));
  const waiting=uncertainPointStatus(estimated,estimated.route.find(call=>call.code==='GOS'),'arrival',now);
  assert.equal(waiting.status,'Forsinket +12 min');
  assert.equal(waiting.standing_at,'Røros');
  // Registered further on (Støren): not uncertain, the train has passed.
  const later=journey2385();
  later.route=later.route.map(call=>call.code==='STØ'?{...call,actual_arrival_iso:'2026-12-22T17:30:00+01:00',actual_iso:'2026-12-22T17:30:00+01:00'}:call);
  const passed=withNearestDelay(later);
  assert.equal(uncertainPointStatus(passed,passed.route.find(call=>call.code==='GOS'),'arrival',now),null);
  assert.equal(journeyCallStatus(passed,passed.route.find(call=>call.code==='GOS')),'Passert');
});

test('«Trolig passert» stays on the board for a while, as a train not confirmed does', () => {
  const item={train_no:'2385',time:'15:58',planned_time:'15:53',expected_time:'15:58',active_until_time:'15:58',status:'Trolig passert'};
  assert.equal(filterLiveItems([item],'16:05','23:59').length,1);
  assert.equal(filterLiveItems([item],'16:40','23:59').length,0);
  assert.equal(filterLiveItems([item],'16:05','23:59',false).length,0,'not before a start that is ahead of now');
});

test('a block post the train has gone by without a registration after it is «Trolig passert» too', () => {
  const at=clock=>`2026-12-22T${clock}:00+01:00`;
  const journey={journey_id:'325:2026-12-22',train_no:'325',route:[
    {code:'EVL',name:'Eidsvoll',aimed_departure_iso:at('16:50'),actual_departure_iso:at('16:54'),actual_iso:at('16:54'),planned_iso:at('16:50')},
    {code:'KRK',name:'Kråkvål',aimed_arrival_iso:at('17:00'),aimed_departure_iso:at('17:00'),planned_iso:at('17:00'),
      expected_arrival_iso:at('17:04'),expected_departure_iso:at('17:04'),expected_iso:at('17:04'),passing:true,graph_point:true},
    {code:'HMR',name:'Hamar',aimed_arrival_iso:at('17:30'),planned_iso:at('17:30'),expected_arrival_iso:at('17:34'),expected_iso:at('17:34')},
  ]};
  const post=journey.route[1];
  assert.equal(uncertainPointStatus(journey,post,'arrival',Date.parse(at('17:03'))),null);
  assert.deepEqual(uncertainPointStatus(journey,post,'arrival',Date.parse(at('17:06'))),{status:'Trolig passert'});
  // A station with real-time data of its own is not guessed at.
  assert.equal(uncertainPointStatus(journey,journey.route[2],'arrival',Date.parse(at('17:40'))),null);
});

test('on Røros–Støren Bane NOR\'s own forecast is shown, and warns the stops after it', () => {
  // Left Røros early (15:43 for 15:44): no warning from there. Bane NOR
  // forecasts Glåmos 2 min late, as Togkart had 416 at Rognes: Glåmos shows
  // it, and Rognes after it may be 2 min late.
  const journey=journey2385();
  journey.route=journey.route.map(call=>call.code==='ROS'?{...call,actual_departure_iso:'2026-12-22T15:43:00+01:00',actual_iso:'2026-12-22T15:43:00+01:00'}:
    call.code==='GOS'?{...call,expected_arrival_iso:'2026-12-22T15:55:00+01:00',expected_departure_iso:'2026-12-22T15:56:00+01:00',expected_iso:'2026-12-22T15:55:00+01:00'}:call);
  const route=withNearestDelay(journey,Date.parse('2026-12-22T15:50:00+01:00')).route;
  const byCode=Object.fromEntries(route.map(call=>[call.code,call]));
  assert.equal(byCode.GOS.expected_arrival_iso,'2026-12-22T15:55:00+01:00');
  assert.equal(byCode.GOS.delay_warning,undefined);
  assert.deepEqual(byCode.RGN.delay_warning,{kind:'forecast',name:'Glåmos',minutes:2});
  assert.equal(byCode.RGN.expected_arrival_iso,'');
  // A train early is not taken to be early further on: no warning, no time.
  const early=journey2385();
  early.route=early.route.map(call=>call.code==='TND'?{...call,expected_arrival_iso:'2026-12-22T18:07:00+01:00',expected_iso:'2026-12-22T18:07:00+01:00'}:
    call.code==='ROS'?{...call,actual_departure_iso:'2026-12-22T15:43:00+01:00',actual_iso:'2026-12-22T15:43:00+01:00'}:call);
  const rognes=withNearestDelay(early,Date.parse('2026-12-22T15:50:00+01:00')).route.find(call=>call.code==='RGN');
  assert.equal(rognes.expected_arrival_iso,'');
  assert.equal(rognes.delay_warning,undefined);
});

test('a train at the platform of its first station is not early: only its departure counts', () => {
  const at=clock=>`2026-12-22T${clock}:00+01:00`;
  // 51 came to the platform at Oslo S 17:45 for its departure at 18:02.
  const journey={journey_id:'51:2026-12-22',train_no:'51',route:[
    {code:'OSL',name:'Oslo S',aimed_departure_iso:at('18:02'),planned_iso:at('18:02'),actual_arrival_iso:at('17:45'),actual_iso:at('17:45')},
    {code:'KRK',name:'Kråkvål',aimed_arrival_iso:at('18:39'),aimed_departure_iso:at('18:39'),planned_iso:at('18:39'),passing:true,graph_point:true},
  ]};
  // At 17:50 it waits for its time: Kråkvål keeps its plan, not 17 min early, and no warning.
  const kråkvål=withNearestDelay(journey,Date.parse(at('17:50'))).route[1];
  assert.equal(kråkvål.expected_arrival_iso,undefined);
  assert.equal(kråkvål.delay_warning,undefined);
});

test('a train that came early to a station and waits there is not early further on', () => {
  const at=clock=>`2026-12-22T${clock}:00+01:00`;
  // 2389 skipped Rena–Koppang and came to Koppang 17:14 for its departure at 17:42.
  const journey={journey_id:'2389:2026-12-22',train_no:'2389',route:[
    {code:'KOP',name:'Koppang',aimed_arrival_iso:at('17:41'),aimed_departure_iso:at('17:42'),planned_iso:at('17:42'),actual_arrival_iso:at('17:14'),actual_iso:at('17:14')},
    {code:'RGN',name:'Rognes',aimed_arrival_iso:at('21:11'),aimed_departure_iso:at('21:12'),planned_iso:at('21:12')},
  ]};
  const rognes=withNearestDelay(journey,Date.parse(at('17:30'))).route[1];
  assert.equal(rognes.delay_warning,undefined,'on time, not 27 min early');
  // Still at Koppang at 17:50, 8 min past its time: Rognes, on Røros–Støren, may be 8 min late.
  assert.deepEqual(withNearestDelay(journey,Date.parse(at('17:50'))).route[1].delay_warning,{kind:'standing',name:'Koppang',minutes:8});
  // Only its arrival at Koppang is cancelled: it still leaves from there.
  journey.route[0].arrival_cancelled=true;
  assert.deepEqual(withNearestDelay(journey,Date.parse(at('17:50'))).route[1].delay_warning,{kind:'standing',name:'Koppang',minutes:8});
  // A station with real-time data and no forecast after it is late by as long as the train has stood.
  journey.route.push({code:'TND',name:'Trondheim S',aimed_arrival_iso:at('23:05'),planned_iso:at('23:05')});
  assert.equal(withNearestDelay(journey,Date.parse(at('17:50'))).route[2].expected_arrival_iso,at('23:13'));
});

test('Togkart: a stop with only its arrival or departure cancelled is not cancelled', async () => {
  const t=clock=>Date.parse(`2026-12-22T${clock}:00+01:00`)/1000;
  const stop=(city,arr,dep,cancel,extra={})=>({city,sta:t(arr),std:t(dep),cancel,activity:'S',...extra});
  const parsed=await parseTogkart({Fares:[{train_no:2389,origin:'HMR',destination:'TND',train_id:'2389:2026-12-22',company:'SJN',cancel:'N',stops:[
    stop('REN','16:58','16:59','D',{ata:t('16:56')}),stop('SNV','17:06','17:07','Y'),stop('KOP','17:41','17:42','A',{ata:t('17:14')}),stop('ATN','18:01','18:03','N'),
  ]}]});
  const route=parsed.journeys[0].route;
  assert.deepEqual(route.map(call=>call.status_raw),['','cancelled','','']);
  assert.equal(route[0].departure_cancelled,true);
  assert.equal(route[2].arrival_cancelled,true);
});

test('a train standing past its time: the plan repeated further on is no forecast', () => {
  const at=clock=>`2026-12-22T${clock}:00+01:00`;
  // 2388 came to Rena 17:13 for its departure 16:58; Togkart kept Hamar at 17:46.
  const journey={journey_id:'2388:2026-12-22',train_no:'2388',source:'Bane NOR Togkart',route:[
    {code:'REN',name:'Rena',aimed_arrival_iso:at('16:55'),aimed_departure_iso:at('16:58'),planned_iso:at('16:58'),actual_arrival_iso:at('17:13'),actual_iso:at('17:13'),arrival_cancelled:true},
    {code:'HMR',name:'Hamar',aimed_arrival_iso:at('17:46'),planned_iso:at('17:46'),expected_arrival_iso:at('17:46'),expected_iso:at('17:46')},
  ]};
  const hamar=withNearestDelay(journey,Date.parse(at('18:00'))).route[1];
  assert.equal(hamar.expected_arrival_iso,at('18:48'),'62 min late, not on time');
  // Not yet past its time at Rena: the forecast stands.
  assert.equal(withNearestDelay(journey,Date.parse(at('16:58'))).route[1].expected_arrival_iso,at('17:46'));
});

// 2388 on 22 December: came to Rena 17:13 for its departure 16:58 (Koppang–Rena
// cancelled), stood there until 19:36. Togkart dropped it while it stood;
// SIRI ET had it last at Koppang and no times further on.
const et2388='<Siri><ServiceDelivery><ResponseTimestamp>2026-12-22T18:45:00+01:00</ResponseTimestamp><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame><EstimatedVehicleJourney>'
  +'<LineRef>R60</LineRef><DirectionRef>HMR</DirectionRef><DatedVehicleJourneyRef>2388:2026-12-22</DatedVehicleJourneyRef><VehicleMode>rail</VehicleMode><OriginRef>ROS</OriginRef><OriginName>Røros</OriginName><DestinationRef>HMR</DestinationRef><DestinationName>Hamar</DestinationName><OperatorRef>SJN</OperatorRef><ProductCategoryRef>Rt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><VehicleRef>2388</VehicleRef>'
  +'<RecordedCalls><RecordedCall><StopPointRef>KOP</StopPointRef><StopPointName>Koppang</StopPointName><AimedArrivalTime>2026-12-22T16:12:00+01:00</AimedArrivalTime><ActualArrivalTime>2026-12-22T16:12:25+01:00</ActualArrivalTime><ArrivalStatus>arrived</ArrivalStatus><AimedDepartureTime>2026-12-22T16:13:00+01:00</AimedDepartureTime><DepartureStatus>cancelled</DepartureStatus></RecordedCall></RecordedCalls>'
  +'<EstimatedCalls><EstimatedCall><StopPointRef>REN</StopPointRef><StopPointName>Rena</StopPointName><PredictionInaccurate>true</PredictionInaccurate><AimedArrivalTime>2026-12-22T16:55:00+01:00</AimedArrivalTime><ArrivalStatus>cancelled</ArrivalStatus><AimedDepartureTime>2026-12-22T16:58:00+01:00</AimedDepartureTime><DepartureStatus>delayed</DepartureStatus></EstimatedCall>'
  +'<EstimatedCall><StopPointRef>HMR</StopPointRef><StopPointName>Hamar</StopPointName><PredictionInaccurate>true</PredictionInaccurate><AimedArrivalTime>2026-12-22T17:46:00+01:00</AimedArrivalTime><ArrivalStatus>delayed</ArrivalStatus><ArrivalPlatformName>2</ArrivalPlatformName></EstimatedCall></EstimatedCalls>'
  +'</EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
const archive2388={archived_at:'2026-12-22T18:44:00+01:00',Fares:[{train_no:'2388',train_id:'2388:2026-12-22',origin:'ROS',destination:'HMR',line_no:'R60',company:'SJN',company_name:'SJ Norge AS',
  stops:[
    {city:'KOP',sta:epoch('2026-12-22T16:12:00+01:00'),std:epoch('2026-12-22T16:13:00+01:00'),ata:epoch('2026-12-22T16:12:25+01:00'),cancel:'D',track:'1'},
    {city:'REN',sta:epoch('2026-12-22T16:55:00+01:00'),std:epoch('2026-12-22T16:58:00+01:00'),eta:epoch('2026-12-22T16:55:00+01:00'),etd:epoch('2026-12-22T16:58:00+01:00'),ata:epoch('2026-12-22T17:13:53+01:00'),cancel:'A',track:'2'},
    {city:'HMR',sta:epoch('2026-12-22T17:46:00+01:00'),eta:epoch('2026-12-22T17:46:00+01:00'),cancel:'N',track:'2'},
  ]}]};

test('a train Togkart dropped while it stood: the board goes by the archive', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-22T18:45:00+01:00')});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    const path=String(url);
    if(path==='/locations.json') return new Response(readFileSync(new URL('../public/locations.json',import.meta.url),'utf8'));
    const archived=archiveAnswer(path,'2026-12-22',archive2388);
    if(archived) return archived;
    if(path.startsWith('/api/sm')) return new Response('feil',{status:502});
    if(path.startsWith('/api/togkart')) return Response.json({Fares:[]});
    if(path.startsWith('/api/et')) return new Response(et2388);
    if(path.startsWith('/api/daily-graph-lines')) return Response.json({location:'HMR',lines:[]});
    if(path.startsWith('/api/daily-graphs')) return Response.json({trains:[],possible_work_trains:[],graphs_loaded:0,graphs_expected:0});
    throw new Error(`Uventet kall: ${path}`);
  };
  try {
    const result=await queryTrains({locationCode:'HMR',location:'Hamar',date:'2026-12-22',today:'2026-12-22',fromTime:'18:40',toTime:'23:59',eventType:'arrival'});
    const train=result.items.find(item=>item.train_no==='2388');
    assert.ok(train,'2388 står på tavla');
    // 1 h 47 min past its departure from Rena at 18:45: Hamar 17:46 + 107 min.
    assert.equal(train.status,'Forsinket +107 min');
    assert.equal(train.expected_time,'19:33');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a train standing past its departure has been stopped', async () => {
  const journey=(await parseTogkart(archive2388)).journeys[0];
  assert.equal(haltedAt(journey,Date.parse('2026-12-22T16:59:00+01:00')),null,'a minute past its time is no stop');
  // Came to Rena 17:13:53, a quarter past its departure, with a three-minute
  // stop planned: it could have left 17:16:53, and has stopped ten minutes on.
  assert.equal(haltedAt(journey,Date.parse('2026-12-22T17:26:00+01:00')),null);
  assert.equal(haltedAt(journey,Date.parse('2026-12-22T17:27:00+01:00'))?.name,'Rena');
  assert.deepEqual(haltedAt(journey,Date.parse('2026-12-22T18:45:00+01:00')),{name:'Rena',arrived:'17:13',departure:'16:58',minutes:107});
  const detail=detailFromJourney(journey,'HMR');
  assert.equal(detail.halted?.name,'Rena');
  // Gone from Rena: no longer stopped.
  journey.route[1].actual_departure_iso='2026-12-22T19:36:00+01:00';
  assert.equal(haltedAt(journey,Date.parse('2026-12-22T19:40:00+01:00')),null);
});

test('a stop with only its departure or arrival cancelled is cancelled on that board only', async () => {
  let journey;
  await withArchiveFetch('2026-12-22',archive2388,async()=>{ journey=(await parseTogkart(archive2388)).journeys[0]; });
  const at=(code,eventType)=>queryDataset({journeys:[journey]},code,'2026-12-22','00:00','23:59',true,eventType)[0]?.status;
  // Koppang: came, went no further. Rena: came, to go on from there.
  assert.equal(at('KOP','departure'),'Innstilt');
  assert.notEqual(at('KOP','arrival'),'Innstilt');
  assert.equal(at('REN','arrival'),'Innstilt');
  assert.notEqual(at('REN','departure'),'Innstilt');
});

test('a point Togkart has no forecast for gets SIRI ET\'s', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23T03:33:00+01:00')});
  const at=clock=>`2026-12-23T${clock}:00+01:00`;
  // 405 at Dombås 03:30 on time; Togkart forecasts no further than the next points.
  const togkart={journey_id:'405:2026-12-23',train_no:'405',route:[
    {code:'DOM',name:'Dombås',aimed_arrival_iso:at('03:30'),aimed_departure_iso:at('03:36'),actual_arrival_iso:at('03:30'),actual_iso:at('03:30')},
    {code:'TND',name:'Trondheim S',aimed_arrival_iso:at('06:41'),planned_iso:at('06:41')},
  ]};
  const et={route:[{code:'TND',aimed_arrival_iso:at('06:41'),expected_arrival_iso:at('06:41'),expected_iso:at('06:41'),expected:'06:41'}]};
  const filled=withSiriForecasts(togkart,et);
  assert.equal(filled.route[1].expected_arrival_iso,at('06:41'));
  assert.equal(detailFromJourney(filled,'TND').delay_source,undefined,'its own forecast, not worked out');
  // 10 min late at Dombås: ET repeating the plan does not make it on time.
  togkart.route[0].actual_arrival_iso=togkart.route[0].actual_iso=at('03:40');
  assert.equal(withSiriForecasts(togkart,et),togkart);
  // But a forecast of its own from ET is taken.
  const late={route:[{...et.route[0],expected_arrival_iso:at('06:48'),expected_iso:at('06:48')}]};
  assert.equal(withSiriForecasts(togkart,late).route[1].expected_arrival_iso,at('06:48'));
});

test('neither a station nor a blokkpost takes over the time of another point', async () => {
  // 5782 passed Steinkjer 03:32, 45 min early. Levanger, a station, and
  // Akersvika, a blokkpost, keep their plan, with no warning (early).
  await withArchiveFetch('2026-12-23',{Fares:[]},async()=>{ await searchLocations('Akersvika'); });
  const at=clock=>`2026-12-23T${clock}:00+01:00`;
  const journey={journey_id:'5782:2026-12-22',train_no:'5782',route:[
    {code:'STK',name:'Steinkjer',aimed_arrival_iso:at('04:17'),aimed_departure_iso:at('04:17'),planned_iso:at('04:17'),passing:true,actual_arrival_iso:at('03:32'),actual_departure_iso:at('03:32'),actual_iso:at('03:32')},
    {code:'AVI',name:'Akersvika BP',aimed_arrival_iso:at('04:40'),aimed_departure_iso:at('04:40'),planned_iso:at('04:40'),passing:true},
    {code:'LEV',name:'Levanger',aimed_arrival_iso:at('04:52'),aimed_departure_iso:at('04:52'),planned_iso:at('04:52'),passing:true},
  ]};
  const route=withNearestDelay(journey,Date.parse(at('03:40'))).route;
  assert.equal(route[1].expected_arrival_iso || '','');
  assert.equal(route[1].delay_warning,undefined);
  assert.equal(route[2].expected_arrival_iso || '','');
  // 10 min late at Steinkjer: the blokkpost may be 10 min late, the station keeps its plan.
  journey.route[0]={...journey.route[0],actual_arrival_iso:at('04:27'),actual_departure_iso:at('04:27'),actual_iso:at('04:27')};
  const late=withNearestDelay(journey,Date.parse(at('04:30'))).route;
  assert.deepEqual(late[1].delay_warning,{kind:'recorded',name:'Steinkjer',minutes:10});
  assert.equal(late[1].expected_arrival_iso || '','');
  assert.equal(late[2].delay_warning,undefined);
});

// 1178 on 26 December, as Togkart had it: only the departure from Oslo S is
// cancelled (D), the stops after it wholly (Y), yet it is registered leaving
// Oslo S and coming to Stabekk.
const archive1178={archived_at:'2026-12-27T22:59:59.000Z',complete:true,Fares:[{train_no:1178,train_id:'1178:2026-12-25',origin:'MOS',destination:'HVK',line_no:'R21',company:'VY',stopindex:3,stops:[
  {city:'SKI',sta:epoch('2026-12-25T23:50:00+01:00'),std:epoch('2026-12-25T23:52:00+01:00'),ata:epoch('2026-12-25T23:49:27+01:00'),atd:epoch('2026-12-25T23:52:21+01:00'),cancel:'N',track:3,activity:'S'},
  {city:'OSL',sta:epoch('2026-12-26T00:04:00+01:00'),std:epoch('2026-12-26T00:07:00+01:00'),ata:epoch('2026-12-26T00:33:47+01:00'),atd:epoch('2026-12-26T00:35:05+01:00'),cancel:'D',track:8,activity:'S'},
  {city:'LYS',sta:epoch('2026-12-26T00:17:00+01:00'),std:epoch('2026-12-26T00:17:00+01:00'),cancel:'Y',track:1,activity:'P'},
  {city:'STB',sta:epoch('2026-12-26T00:19:00+01:00'),ata:epoch('2026-12-26T00:42:45+01:00'),atd:epoch('2026-12-26T00:42:45+01:00'),cancel:'Y',track:1,activity:'S'},
]}]};

test('a cancelled departure stays cancelled in the train view when the train is registered further on', async () => {
  await withArchiveFetch('2026-12-26',archive1178,async()=>{
    const open=(event_type,locationCode='OSL')=>trainDetail({journeyId:'1178:2026-12-25',date:'2026-12-26',locationCode,today:'2026-12-28',item:{train_no:'1178',event_type}});
    const detail=await open('departure');
    assert.equal(detail.status,'Innstilt','as on the board');
    assert.deepEqual(detail.route.map(stop=>stop.status),['Passert','Passert','Innstilt','Innstilt']);
    // It did come to Oslo S: only its departure is cancelled.
    assert.equal(detail.route[1].departure_cancelled,true);
    assert.equal(detail.route[1].arrival_cancelled,undefined);
    assert.equal(detail.route[1].actual_arrival,'00:33');
    assert.equal((await open('arrival')).status,'Passert');
    assert.equal((await open(undefined)).status,'Innstilt');
    assert.equal((await open('arrival','STB')).status,'Innstilt');
  });
});

test('a cancelled arrival is cancelled in the train view from the arrival board only', async () => {
  await withArchiveFetch('2026-12-22',archive2388,async()=>{
    const journey=(await parseTogkart(archive2388)).journeys[0];
    journey.route[1].actual_departure_iso='2026-12-22T19:36:00+01:00';
    assert.equal(detailFromJourney(journey,'REN',null,'arrival').status,'Innstilt');
    assert.notEqual(detailFromJourney(journey,'REN',null,'departure').status,'Innstilt');
  });
});

test('graph points are cancelled where the train is cancelled on both sides', () => {
  const stop=(code,time,extra={})=>({code,name:code,planned:time,planned_departure:time,status:'Passert',state:'recorded',...extra});
  const detail={source:'x',route:[stop('SKI','10:00'),stop('OSL','10:20',{departure_cancelled:true}),stop('LYS','10:40',{status:'Innstilt'}),stop('ASR','11:00',{arrival_cancelled:true}),stop('DRM','11:20')]};
  const graph=[['SKI','10:00'],['A','10:10'],['OSL','10:20'],['B','10:30'],['LYS','10:40'],['C','10:50'],['ASR','11:00'],['D','11:10'],['DRM','11:20']].map(([code,time])=>({code,time}));
  const status=Object.fromEntries(mergeDetailRouteWithGraph(detail,graph).route.map(item=>[item.code,item.status]));
  assert.deepEqual([status.A,status.B,status.C,status.D],['Passert','Innstilt','Innstilt','Passert']);
});

test('a train not registered since it left a point is late, with where it was last seen', () => {
  const at=clock=>`2026-12-28T${clock}+01:00`;
  // 320 on 28 December: gone from Langeland 15:10, the forecast repeated the plan.
  const call=(code,name,clock,extra={})=>({code,name,aimed_arrival_iso:at(clock),aimed_departure_iso:at(clock),planned_iso:at(clock),expected_arrival_iso:at(clock),expected_departure_iso:at(clock),expected_iso:at(clock),...extra});
  const seen=clock=>({state:'recorded',actual_arrival_iso:at(clock),actual_departure_iso:at(clock),actual_iso:at(clock)});
  const journey=()=>({journey_id:'320:2026-12-28',train_no:'320',route:[
    call('GAR','Oslo lufthavn','15:03:00',seen('15:04:26')),call('LAL','Langeland','15:07:30',{passing:true,...seen('15:10:08')}),
    call('KLØ','Kløfta','15:09:30',{passing:true}),call('LLS','Lillestrøm','15:15:00'),call('OSL','Oslo S','15:26:00'),call('DRM','Drammen','16:02:00')]});
  const now=clock=>Date.parse(at(clock));
  // Due at Lillestrøm 7.5 min after Langeland, 15:17:38: said ten minutes on.
  assert.equal(silentSince(journey(),now('15:27:00')),null);
  assert.deepEqual(silentSince(journey(),now('15:28:00')),{name:'Langeland',at:'15:10',next:'Lillestrøm',planned:'15:15'});
  assert.equal(silentSince({...journey(),archived:true},now('15:28:00')),null);
  assert.equal(silentSince(journey(),now('19:00:00')),null,'long over');
  const changed=(index,extra)=>{ const copy=journey(); Object.assign(copy.route[index],extra); return silentSince(copy,now('15:28:00')); };
  assert.equal(changed(3,{expected_arrival_iso:at('15:30:00')}),null,'a later forecast from Bane NOR counts');
  assert.equal(changed(3,{status_raw:'cancelled'}),null);
  assert.equal(changed(3,seen('15:20:00')),null,'seen at Lillestrøm');
  // Bleiken never has a time: the train counts as missing first at the stop after it.
  const past=journey(); past.route[3].code='BLE';
  assert.equal(silentSince(past,now('15:28:00')),null);
  assert.equal(silentSince(past,now('15:39:00')).next,'Oslo S');
  // Only the last stop left: Bane NOR drops the train as it arrives.
  const ending=journey(); ending.route=ending.route.slice(0,4);
  assert.equal(silentSince(ending,now('15:28:00')),null);
});

test('the train view says late, not on time, for a train not seen since it left a point', t => {
  const at=clock=>`2026-12-28T${clock}:00+01:00`;
  const call=(code,clock,extra={})=>({code,name:code,aimed_arrival_iso:at(clock),aimed_departure_iso:at(clock),planned_iso:at(clock),...extra});
  const journey={journey_id:'320:2026-12-28',train_no:'320',route:[
    call('GAR','15:03',{state:'recorded',actual_arrival_iso:at('15:03'),actual_departure_iso:at('15:04'),actual_iso:at('15:04')}),call('LLS','15:15'),call('OSL','15:26'),call('DRM','16:02')]};
  t.mock.timers.enable({apis:['Date'],now:Date.parse(at('15:39'))});
  const detail=detailFromJourney(journey,'OSL');
  assert.match(detail.status,/^Forsinket/);
  assert.equal(detail.silent.name,'GAR');
  assert.equal(detailFromJourney(journey,'GAR').status,'Passert');
});

test('a train that ends here and was never registered has most likely arrived', () => {
  const at=clock=>`2026-12-28T${clock}+01:00`, now=clock=>Date.parse(at(clock));
  // 416 on 28 December: gone from Støren 17:25, the forecast for Røros stopped at 19:24:33.
  const call=(code,planned,expected,extra={})=>({code,name:code,aimed_arrival_iso:at(planned),aimed_departure_iso:at(planned),planned_iso:at(planned),expected_arrival_iso:at(expected),expected_iso:at(expected),...extra});
  const journey=()=>({journey_id:'416:2026-12-28',train_no:'416',route:[
    call('STØ','17:24:00','17:25:17',{actual_arrival_iso:at('17:22:55'),actual_departure_iso:at('17:25:17'),actual_iso:at('17:25:17')}),
    call('ÅLN','18:28:50','18:31:46'),call('GOS','18:50:50','18:55:31'),
    {...call('ROS','19:02:00','19:24:33'),aimed_departure_iso:'',name:'Røros'}]});
  const changed=(index,extra)=>{ const copy=journey(); Object.assign(copy.route.at(index),extra); return copy; };
  assert.equal(likelyArrival(journey(),now('19:30:00')),null,'not yet ten minutes');
  assert.deepEqual(likelyArrival(journey(),now('19:35:00')),{name:'Røros',code:'ROS',at:'19:24'});
  assert.equal(likelyArrival({...journey(),archived:true},now('19:35:00')),null);
  assert.equal(likelyArrival(changed(-1,{prediction_inaccurate:true}),now('19:35:00')),null,'Bane NOR is not sure');
  assert.equal(likelyArrival(changed(-1,{expected_arrival_iso:''}),now('19:35:00')),null,'no forecast');
  assert.equal(likelyArrival(changed(-1,{actual_arrival_iso:at('19:24:40')}),now('19:35:00')),null,'registered');
  assert.equal(likelyArrival(changed(0,{actual_departure_iso:''}),now('19:35:00')),null,'still standing');
  // A station left where trains are registered: lost on the way, as 320 was.
  assert.equal(likelyArrival(changed(2,{code:'LLS'}),now('19:35:00')),null);
  const item={journey_id:'416:2026-12-28',train_no:'416',event_type:'arrival',planned_time:'19:02',expected_time:'19:24',time:'19:02',status:'Forsinket',unconfirmed_remaining_minutes:12};
  const [marked]=markLikelyArrivals([item],[journey()],'ROS',now('19:35:00'));
  assert.deepEqual([marked.status,marked.time,marked.unconfirmed_remaining_minutes],['Trolig ankommet','19:24',null]);
  assert.equal(markLikelyArrivals([{...item,event_type:'departure'}],[journey()],'ROS',now('19:35:00'))[0].status,'Forsinket');
  // Stays on the board half an hour, unlike a train registered as arrived.
  assert.equal(filterLiveItems([marked],'19:40','23:59')[0].status,'Trolig ankommet');
  assert.equal(filterLiveItems([marked],'19:55','23:59').length,0);
});

test('a train that goes only part of the way is marked on the boards it does call at', async () => {
  // 472 on 28 December 2026: from Bodø, no further than Mosjøen.
  const time=clock=>Date.parse(`2026-12-28T${clock}:00+01:00`)/1000;
  const fare={train_no:472,train_id:'472:2026-12-28',origin:'BO',destination:'TND',company:'SJN',train_type:'Rt',stops:[
    {city:'BO',cancel:'N',std:time('12:14'),etd:time('12:14'),atd:time('12:14'),activity:'S'},
    {city:'MSJ',cancel:'D',sta:time('16:20'),std:time('16:25'),eta:time('16:25'),ata:time('16:25'),activity:'S'},
    {city:'TND',cancel:'Y',sta:time('21:47'),activity:'S'}]};
  const board=async (changed,code,eventType)=>queryDataset(await parseTogkart({Fares:[changed]}),code,'2026-12-28','00:00','23:59',false,eventType)[0];
  const bodo=await board(fare,'BO','departure');
  assert.equal(bodo.partly_cancelled,true);
  assert.doesNotMatch(bodo.status,/Innstilt/);
  assert.equal((await board(fare,'MSJ','arrival')).partly_cancelled,true);
  assert.equal((await board(fare,'MSJ','arrival')).departure_cancelled,true,'which half of the stop is cancelled');
  assert.equal((await board(fare,'MSJ','departure')).status,'Innstilt');
  assert.equal(bodo.departure_cancelled,undefined);
  assert.equal((await board(fare,'TND','arrival')).status,'Innstilt');
  const stops=codes=>({...fare,stops:fare.stops.map((stop,index)=>({...stop,cancel:codes[index]}))});
  assert.equal((await board(stops(['N','N','N']),'BO','departure')).partly_cancelled,undefined);
  assert.equal((await board(stops(['Y','Y','Y']),'BO','departure')).partly_cancelled,undefined);
  // «Departure cancelled» at the last stop says nothing: there is none.
  assert.equal((await board(stops(['N','N','D']),'BO','departure')).partly_cancelled,undefined);
  const ended=stops(['N','N','D']);
  Object.assign(ended.stops[2],{eta:time('21:47'),ata:time('21:47')});
  const last=await board(ended,'TND','arrival');
  assert.equal(last.status,'Ankommet');
  assert.equal(last.departure_cancelled,undefined);
  assert.equal(partlyCancelled({route:[{status_raw:''},{status_raw:'cancelled',passing:true},{status_raw:''}]}),false);
  assert.equal(partlyCancelled({partly_cancelled:true,route:[{status_raw:''}]}),true);
});
