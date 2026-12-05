import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { archiveTogkart, maintainKvRetention } from '../src/index.js';

test('retries a transient SIRI 503 once', async () => {
  const originalFetch=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async ()=>{
    calls++;
    return calls===1
      ? new Response('utilgjengelig',{status:503})
      : new Response('<Siri/>',{status:200,headers:{'Content-Type':'application/xml'}});
  };
  try {
    const response=await worker.fetch(new Request('https://togoversikt.no/api/et'),{},{});
    assert.equal(response.status,200);
    assert.equal(calls,2);
    assert.equal(await response.text(),'<Siri/>');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('returns the configured graph lines without parsing PDFs', async () => {
  const response=await worker.fetch(new Request('https://togoversikt.no/api/daily-graph-lines?location=OSL'),{},{});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{location:'OSL',lines:[1,3,6,7,21,23,24,25]});
  const skotterud=await worker.fetch(new Request('https://togoversikt.no/api/daily-graph-lines?location=SKO'),{},{});
  assert.deepEqual(await skotterud.json(),{location:'SKO',lines:[1]});
  const haldenTrain=await worker.fetch(new Request('https://togoversikt.no/api/daily-graph-lines?location=OSL&route=OSL,BG,HLD'),{},{});
  assert.deepEqual(await haldenTrain.json(),{
    location:'OSL',lines:[1,3,6,7,21,23,24,25],matched_lines:[24],
  });
  const bergenTrain=await worker.fetch(new Request('https://togoversikt.no/api/daily-graph-lines?location=OSL&route=OSL,DRM'),{},{});
  assert.deepEqual((await bergenTrain.json()).matched_lines,[6]);
  const gjovikTrain=await worker.fetch(new Request('https://togoversikt.no/api/daily-graph-lines?location=OSL&route=OSL,GJ%C3%98'),{},{});
  assert.deepEqual((await gjovikTrain.json()).matched_lines,[3]);
});

test('the scheduled job spreads graph checks over minutes and stays under the subrequest limit', async () => {
  const originalFetch=globalThis.fetch;
  const fetches=[];
  let storeOps=0, changed=false;
  globalThis.fetch=async (url,options={})=>{
    fetches.push({url:String(url),method:options.method || 'GET'});
    if(String(url).includes('getongoing')) return Response.json({Fares:[]});
    if(changed && (options.method || 'GET')==='GET') return new Response('ikke pdf',{status:200,headers:{'Content-Type':'text/html'}});
    return new Response(null,{status:200,headers:{ETag:changed?'"new"':'"same"'}});
  };
  const store={
    async get(){ storeOps++; return {possible_work_trains:[],operational_sections:[],checked_at:'2026-10-08T01:59:59+02:00',remote_version:'etag:"same"'}; },
    async put(){ storeOps++; },
    async list(){ storeOps++; return {keys:[],list_complete:true}; },
  };
  const run=async iso=>{
    fetches.length=0; storeOps=0;
    const pending=[];
    await worker.scheduled({scheduledTime:Date.parse(iso)},{ROUTE_GRAPHS:store},{waitUntil(promise){pending.push(promise);}});
    await Promise.all(pending);
    return {heads:fetches.filter(call=>call.method==='HEAD').length,gets:fetches.filter(call=>call.method==='GET').length,
      subrequests:fetches.length+storeOps};
  };
  try {
    // Kvarterets første fire minutter: dagens grafer, ti deler hver gang.
    for(const minute of ['00','01','02','03']) {
      const result=await run(`2026-10-08T02:${minute}:00+02:00`);
      assert.equal(result.heads,10);
      assert.ok(result.subrequests<=50,`for mange delforespørsler: ${result.subrequests}`);
    }
    // Minutt 4–7 i hvert kvarter: morgendagens grafer.
    assert.equal((await run('2026-10-08T02:04:00+02:00')).heads,10);
    assert.equal((await run('2026-10-08T02:19:00+02:00')).heads,10);
    // Minutt 10–13: én gruppe til, med to ekstra KV-lesinger for å velge dato.
    const catchUp=await run('2026-10-08T02:25:00+02:00');
    assert.equal(catchUp.heads,10);
    assert.ok(catchUp.subrequests<=50,`for mange delforespørsler: ${catchUp.subrequests}`);
    // Minutt 14: ingenting.
    assert.deepEqual(await run('2026-10-08T02:29:00+02:00'),{heads:0,gets:0,subrequests:0});
    // Minutt 8 i hvert kvarter: togkart-arkivet.
    const archive=await run('2026-10-08T02:23:00+02:00');
    assert.equal(archive.heads,0);
    assert.equal(archive.gets,1);
    // Verste tilfelle: alle delene i en gruppe er endret. Bare én PDF lastes ned
    // og tolkes per kjøring; resten utsettes.
    changed=true;
    const worst=await run('2026-10-08T02:30:00+02:00');
    assert.ok(worst.subrequests<=50,`for mange delforespørsler i verste tilfelle: ${worst.subrequests}`);
    assert.equal(worst.gets,1);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('archives yesterday until every observed train has reached its terminal', async () => {
  const originalFetch=globalThis.fetch;
  const values=new Map();
  const writeOptions=[];
  const store={
    async get(key,type){
      const value=values.get(key);
      return type==='json' && value ? JSON.parse(value) : value || null;
    },
    async put(key,value,options){ values.set(key,value); writeOptions.push(options); },
  };
  let arrived=false;
  globalThis.fetch=async ()=>Response.json({Fares:[{
    train_no:137,train_id:'137:2026-10-08',origin:'OSL',destination:'HLD',stopindex:arrived?1:0,
    stops:[
      {city:'OSL',std:Date.parse('2026-10-08T23:14:00+02:00')/1000,atd:Date.parse('2026-10-08T23:15:00+02:00')/1000},
      {city:'HLD',sta:Date.parse('2026-10-09T00:46:00+02:00')/1000,
        ...(arrived?{ata:Date.parse('2026-10-09T00:48:01+02:00')/1000}: {})},
    ],
  }]});
  try {
    let result=await archiveTogkart(new Date('2026-10-09T00:15:00+02:00'),store);
    assert.equal(result.dates.find(item=>item.date==='2026-10-08').complete,false);
    arrived=true;
    result=await archiveTogkart(new Date('2026-10-09T00:30:00+02:00'),store);
    assert.equal(result.dates.find(item=>item.date==='2026-10-08').complete,true);
    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart-archive?date=2026-10-08'),{ROUTE_GRAPHS:store},{});
    const archive=await response.json();
    assert.equal(response.status,200);
    assert.equal(archive.complete,true);
    assert.equal(archive.Fares[0].stops.at(-1).ata,Date.parse('2026-10-09T00:48:01+02:00')/1000);
    assert.ok(writeOptions.length>0);
    assert.ok(writeOptions.every(options=>Number.isInteger(options?.expiration)));
    assert.ok(writeOptions.every(options=>options.expiration>=Date.parse('2026-11-08T00:00:00Z')/1000));
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('rejects invalid expensive API input before contacting upstream', async () => {
  const originalFetch=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async ()=>{ calls++; throw new Error('skal ikke kalles'); };
  try {
    const graph=await worker.fetch(new Request('https://togoversikt.no/api/daily-graphs?date=2026-10-10&location=IKKEFINNES'),{},{});
    assert.equal(graph.status,400);
    const nearest=await worker.fetch(new Request('https://togoversikt.no/api/nearest?lat=abc&lon=999'),{},{});
    assert.equal(nearest.status,400);
    const pt=await worker.fetch(new Request('https://togoversikt.no/api/pt?StopPointRef=OSL'),{},{});
    assert.equal(pt.status,400);
    const sm=await worker.fetch(new Request('https://togoversikt.no/api/sm?MonitoringRef=OSL&PreviewInterval=PT9999M&MaximumStopVisits=9000'),{},{});
    assert.equal(sm.status,400);
    assert.equal(calls,0);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('filters Togkart payload to the requested location', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async ()=>Response.json({Fares:[
    {train_no:1,origin:'OSL',destination:'HLD',stops:[{city:'OSL'},{city:'HLD'}]},
    {train_no:2,origin:'BGO',destination:'VOS',stops:[{city:'BGO'},{city:'VOS'}]},
  ]});
  try {
    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),{},{});
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).Fares.map(fare=>fare.train_no),[1]);
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('enforces the expensive endpoint rate limiter', async () => {
  const response=await worker.fetch(new Request('https://togoversikt.no/api/pt?StopPointRef=OSL'),{
    EXPENSIVE_RATE_LIMITER:{async limit(){ return {success:false}; }},
  },{});
  assert.equal(response.status,429);
  assert.equal(response.headers.get('retry-after'),'60');
});

test('reports unexpected API failures to ntfy without exposing the topic', async () => {
  const originalFetch=globalThis.fetch;
  const notifications=[];
  globalThis.fetch=async (url,options={})=>{
    if(String(url)==='https://ntfy.sh/test-topic') {
      notifications.push({title:options.headers.Title,body:options.body});
      return new Response('ok',{status:200});
    }
    throw new Error('oppstrøms nede');
  };
  const pending=[];
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:{async get(){return null;},async put(){}}};
  try {
    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),env,{waitUntil(promise){pending.push(promise);}});
    await Promise.all(pending);
    assert.equal(response.status,502);
    assert.equal(notifications.length,1);
    assert.equal(notifications[0].title,'Togoversikt: API-feil');
    assert.match(notifications[0].body,/oppstrøms nede/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('health exposes deployment metadata and notification readiness', async () => {
  const response=await worker.fetch(new Request('https://togoversikt.no/health'),{
    CF_VERSION_METADATA:{id:'version-123'},NTFY_TOPIC_URL:'configured',
  },{});
  const data=await response.json();
  assert.equal(data.status,'ok');
  assert.equal(data.mode,'Cloudflare Worker proxy');
  assert.equal(data.version,'version-123');
  assert.equal(data.notifications,true);
  assert.ok(Number.isFinite(Date.parse(data.time)));
});

test('retention removes obsolete parser data and expires current data after 30 days', async () => {
  const values=new Map([
    ['daily-graph:v8:2026-10-10:1','old-parser'],
    ['daily-graph:v9:2026-10-10:1','current'],
    ['togkart-archive:v1:2026-08-01','expired'],
  ]);
  const expirations=new Map();
  const store={
    async list({prefix}) { return {keys:[...values.keys()].filter(name=>name.startsWith(prefix)).map(name=>({name})),list_complete:true}; },
    async get(key) { return values.get(key) ?? null; },
    async put(key,value,options) { values.set(key,value); expirations.set(key,options.expiration); },
    async delete(key) { values.delete(key); },
  };
  const result=await maintainKvRetention(store,new Date('2026-10-10T12:00:00Z'));
  assert.deepEqual(result,{scanned:3,deleted:2,migrated:1});
  assert.equal(values.has('daily-graph:v8:2026-10-10:1'),false);
  assert.equal(values.has('togkart-archive:v1:2026-08-01'),false);
  assert.equal(expirations.get('daily-graph:v9:2026-10-10:1'),Date.parse('2026-11-10T00:00:00Z')/1000);
});

test('filters the estimated timetable to the requested train numbers', async () => {
  const originalFetch=globalThis.fetch;
  const journey=(no)=>`<EstimatedVehicleJourney><DatedVehicleJourneyRef>${no}:2026-12-02</DatedVehicleJourneyRef><VehicleRef>${no}</VehicleRef><EstimatedCalls><EstimatedCall><StopPointRef>OSL</StopPointRef></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney>`;
  globalThis.fetch=async ()=>new Response(`<Siri><ServiceDelivery><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>${journey('100')}${journey('200')}${journey('300')}</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`,{status:200,headers:{'Content-Type':'application/xml'}});
  try {
    const response=await worker.fetch(new Request('https://togoversikt.no/api/et?TrainNumbers=200,300'),{},{});
    const xml=await response.text();
    assert.equal(response.status,200);
    assert.ok(xml.includes('<VehicleRef>200</VehicleRef>') && xml.includes('<VehicleRef>300</VehicleRef>'));
    assert.ok(!xml.includes('<VehicleRef>100</VehicleRef>'));
    const invalid=await worker.fetch(new Request('https://togoversikt.no/api/et?TrainNumbers=abc'),{},{});
    assert.equal(invalid.status,400);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('returns cached graph parts in one bundle and lists the missing parts', async () => {
  const fresh=new Date().toISOString();
  const store={async get(key){
    if(key.endsWith(':6:1-of-12')) return {date:'2026-12-02',line:6,numbers:['1'],possible_work_trains:[{train_no:'90001',route:[{code:'OSL',time:'10:00'}]}],operational_markers:[],operational_sections:[],checked_at:fresh};
    return null;
  }};
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const response=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=STB`),{ROUTE_GRAPHS:store},{});
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.graphs_expected,14);
  assert.equal(data.graphs_loaded,1);
  assert.equal(data.missing.length,13);
  assert.ok(!data.missing.some(part=>part.line===6 && part.part===1));
});

test('the bundle trusts graph parts the scheduled job has revalidated', async () => {
  const old='2026-01-01T00:00:00.000Z', fresh=new Date().toISOString();
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const part={date:today,numbers:[],possible_work_trains:[],operational_markers:[],operational_sections:[],checked_at:old};
  let failureAt=fresh;
  const store={async get(key){
    if(key.startsWith('graph-check:')) return {checked_at:fresh};
    if(key.startsWith('graph-check-failed:')) return {at:failureAt,failed:['6:2']};
    if(key.startsWith('daily-graph:')) return part;
    return null;
  }};
  const bundle=async()=>(await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=STB`),{ROUTE_GRAPHS:store},{})).json();
  const data=await bundle();
  assert.equal(data.graphs_expected,14);
  // En del som ikke kunne sjekkes, sendes likevel med, men merket som utdatert,
  // så nettleseren ikke må tolke PDF-en selv.
  assert.equal(data.graphs_loaded,14);
  assert.deepEqual(data.missing,[]);
  assert.deepEqual(data.stale,[{line:6,part:2,parts:12}]);
  // En feil fra en tidligere runde gjelder ikke lenger når en nyere runde er sjekket.
  failureAt=old;
  const later=await bundle();
  assert.equal(later.graphs_loaded,14);
  assert.deepEqual(later.missing,[]);
  assert.deepEqual(later.stale,[]);
});

test('the bundle serves an old parse rather than none when no check is recent', async () => {
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const store={async get(key){
    if(key.startsWith('daily-graph:') && key.endsWith(':7:2-of-2')) return {date:today,numbers:[],possible_work_trains:[],operational_markers:[],operational_sections:[],checked_at:'2026-01-01T00:00:00.000Z'};
    return null;
  }};
  const data=await (await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=LBG`),{ROUTE_GRAPHS:store},{})).json();
  assert.equal(data.graphs_loaded,1);
  assert.deepEqual(data.missing,[{line:7,part:1,parts:2}]);
  assert.deepEqual(data.stale,[{line:7,part:2,parts:2}]);
});

test('the scheduled job uses its idle minutes for today when parts are pending, otherwise tomorrow or the day after', async () => {
  const originalFetch=globalThis.fetch;
  const heads=[];
  globalThis.fetch=async (url,options)=>{
    if(options?.method==='HEAD') heads.push(String(url));
    return String(url).includes('getongoing') ? Response.json({Fares:[]}) : new Response(null,{status:200,headers:{ETag:'"same"'}});
  };
  const writes=[];
  let pending=null;
  const store={
    async get(key){
      if(key.startsWith('daily-graph:')) return {possible_work_trains:[],operational_sections:[],checked_at:'2026-10-08T01:59:59+02:00',remote_version:'etag:"same"'};
      if(key.startsWith('graph-check:')) return {checked_at:'2026-10-08T00:15:00.000Z'};
      if(key.startsWith('graph-check-failed:') && key.endsWith(':2026-10-08:1')) return pending;
      return null;
    },
    async put(key,value){ writes.push({key,value}); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  const run=async(at='2026-10-08T00:26:00Z')=>{
    heads.length=0;
    const waits=[];
    await worker.scheduled({scheduledTime:Date.parse(at)},{ROUTE_GRAPHS:store},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    return heads;
  };
  try {
    // Dagens gruppe er à jour: bruk minuttet på grafene for i overmorgen
    // annethvert kvarter, så de er klare ved midnatt, ellers på morgendagens.
    let checked=await run();
    assert.equal(checked.length,10);
    assert.ok(checked.every(url=>url.includes('dateInput=2026-10-10')));
    checked=await run('2026-10-08T00:41:00Z');
    assert.equal(checked.length,10);
    assert.ok(checked.every(url=>url.includes('dateInput=2026-10-09')));
    // Dagens gruppe har deler som ble utsatt i siste runde: ta dem først.
    pending={at:'2026-10-08T00:15:00.000Z',failed:['6:12']};
    checked=await run();
    assert.ok(checked.every(url=>url.includes('dateInput=2026-10-08')));
    // En utsettelse fra før siste fullførte runde gjelder ikke lenger.
    pending={at:'2026-10-08T00:00:00.000Z',failed:['6:12']};
    checked=await run();
    assert.ok(checked.every(url=>url.includes('dateInput=2026-10-10')));
    assert.equal(writes.length,0);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the scheduled job keeps KV writes within the free daily limit', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>String(url).includes('getongoing')
    ? Response.json({Fares:[]})
    : new Response(null,{status:200,headers:{ETag:'"same"'}});
  const writes=[];
  const store={
    async get(key){ return key.startsWith('daily-graph:')
      ? {possible_work_trains:[],operational_sections:[],checked_at:'2026-10-08T01:59:59+02:00',remote_version:'etag:"same"'} : null; },
    async put(key,value){ writes.push({key,value}); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  try {
    const start=Date.parse('2026-10-08T00:00:00Z');
    for(let minute=0;minute<60;minute++) {
      const pending=[];
      await worker.scheduled({scheduledTime:start+minute*60000},{ROUTE_GRAPHS:store},{waitUntil(promise){pending.push(promise);}});
      await Promise.all(pending);
    }
    const markers=writes.filter(write=>write.key.startsWith('graph-check:'));
    // Én markør per runde for i dag (fire), og én i timen for i morgen, stemplet med rundens start.
    assert.equal(markers.length,5);
    assert.ok(markers.every(write=>JSON.parse(write.value).checked_at.endsWith(':00.000Z')));
    assert.equal(JSON.parse(markers[0].value).checked_at,'2026-10-08T00:00:00.000Z');
    assert.equal(writes.filter(write=>write.key.startsWith('graph-check-failed:')).length,0);
    assert.equal(writes.filter(write=>write.key==='cron-status:last-archive').length,1);
    // Uten endringer: under 15 skrivinger i timen, altså under 360 i døgnet.
    assert.ok(writes.length<15,`for mange KV-skrivinger i timen: ${writes.length}`);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the bundle lists graph parts Bane NOR has published but the server has not parsed yet', async () => {
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const old='2026-01-01T00:00:00.000Z', recent=new Date(Date.now()-5*60*1000).toISOString();
  const part={date:today,numbers:[],possible_work_trains:[],operational_markers:[],operational_sections:[],checked_at:old};
  let failure={at:recent,failed:['7:2','7:1'],pending:['7:2']};
  const store={async get(key){
    if(key.startsWith('graph-check:')) return {checked_at:recent};
    if(key.startsWith('graph-check-failed:')) return failure;
    if(key.startsWith('daily-graph:')) return part;
    return null;
  }};
  const bundle=async()=>(await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=LBG`),{ROUTE_GRAPHS:store},{})).json();
  let data=await bundle();
  assert.equal(data.graphs_loaded,2);
  assert.deepEqual(data.pending,[{line:7,part:2,parts:2}]);
  // Del 1 kunne ikke sjekkes, men det er ikke kjent at den har en ny versjon.
  assert.deepEqual(data.stale,[{line:7,part:1,parts:2},{line:7,part:2,parts:2}]);
  // Tolket etter at den nye versjonen ble oppdaget: ikke lenger ventende.
  part.checked_at=new Date().toISOString();
  data=await bundle();
  assert.deepEqual(data.pending,[]);
  // En utsettelse fra før siste fullførte runde gjelder ikke.
  part.checked_at=old;
  failure={...failure,at:old};
  data=await bundle();
  assert.deepEqual(data.pending,[]);
});

test('the scheduled job records which graph parts wait for parsing', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (url,options)=>new Response(options?.method==='HEAD'?null:'%PDF',{status:200,headers:{ETag:'"new"','Content-Type':'text/html'}});
  const writes=new Map();
  const store={
    async get(key){ return key.startsWith('daily-graph:') ? {possible_work_trains:[],operational_sections:[],checked_at:'2026-10-08T01:59:59+02:00',remote_version:'etag:"same"'} : null; },
    async put(key,value){ writes.set(key,JSON.parse(value)); },
  };
  try {
    const waits=[];
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:01:00Z')},{ROUTE_GRAPHS:store},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    const failure=writes.get('graph-check-failed:v9:2026-10-08:1');
    // Den første endrede delen lastes ned (og feiler her fordi svaret ikke er en
    // PDF); resten venter på en senere kjøring.
    assert.equal(failure.failed.length,10);
    assert.equal(failure.pending.length,9);
    assert.ok(!failure.pending.includes(failure.failed[0]));
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the scheduled job parses every changed graph part in parallel through the parser binding', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (url,options)=>new Response(options?.method==='HEAD'?null:'%PDF',{status:200,headers:{ETag:'"new"','Content-Type':'text/html'}});
  const writes=new Map(), calls=[];
  const store={
    async get(key){ return key.startsWith('daily-graph:') ? {possible_work_trains:[],operational_sections:[],checked_at:'2026-10-08T01:59:59+02:00',remote_version:'etag:"same"'} : null; },
    async put(key,value){ writes.set(key,JSON.parse(value)); },
  };
  let failLine=null;
  const parser={async fetch(url){
    const parsed=new URL(url);
    calls.push(parsed);
    return Number(parsed.searchParams.get('line'))===failLine ? new Response('',{status:503}) : Response.json({ok:true});
  }};
  const run=async()=>{
    const waits=[];
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:01:00Z')},{ROUTE_GRAPHS:store,GRAPH_PARSER:parser},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
  };
  try {
    await run();
    // Ingen tolking i selve cron-kallet: alle ti endrede deler sendes videre.
    assert.equal(calls.length,10);
    assert.ok(calls.every(url=>url.hostname==='graph-parser.internal' && url.pathname==='/parse' && url.searchParams.get('date')==='2026-10-08'));
    assert.equal(writes.has('graph-check-failed:v9:2026-10-08:1'),false);
    // En del som ikke ble tolket nå, venter på neste runde.
    // Gruppe 2 er linje 6 del 6–12, linje 7 og linje 8.
    calls.length=0; writes.clear();
    failLine=8;
    await run();
    assert.equal(calls.length,10);
    assert.deepEqual(writes.get('graph-check-failed:v9:2026-10-08:1'),{at:'2026-10-08T00:00:00.000Z',failed:['8:1'],pending:['8:1']});
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the graph parser endpoint is reachable only through the internal host and validates its input', async () => {
  const originalFetch=globalThis.fetch;
  const fetched=[];
  globalThis.fetch=async (url,options)=>{ fetched.push({url:String(url),method:options?.method || 'GET'}); return new Response('nei',{status:404}); };
  try {
    const env={ROUTE_GRAPHS:{async get(){ return null; },async put(){}},ASSETS:{fetch:async()=>new Response('asset',{status:404})}};
    const call=url=>worker.fetch(new Request(url),env,{waitUntil(){}});
    // Fra internett er stien bare en vanlig (manglende) fil.
    let response=await call('https://togoversikt.no/parse?date=2026-10-08&line=1&part=1&parts=1');
    assert.equal(await response.text(),'asset');
    assert.equal(fetched.length,0);
    for(const query of ['date=x&line=1','date=2026-10-08&line=99','date=2026-10-08&line=6&part=1&parts=1','date=2026-10-08&line=6&part=13&parts=12']) {
      response=await call(`https://graph-parser.internal/parse?${query}`);
      assert.equal(response.status,400,query);
    }
    assert.equal(fetched.length,0);
    response=await call('https://graph-parser.internal/parse?date=2026-10-08&line=1&part=1&parts=1');
    assert.equal(response.status,502);
    assert.equal(fetched.length,1);
    assert.ok(fetched[0].url.includes('dateInput=2026-10-08') && fetched[0].url.includes('selectLine=1'));
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('the scheduled job does not alert when the graphs for the day after tomorrow are not published yet', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async ()=>new Response('nei',{status:404});
  const writes=[];
  const store={async get(){ return null; },async put(key){ writes.push(key); }};
  try {
    const waits=[];
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:26:00Z')},{ROUTE_GRAPHS:store},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    assert.deepEqual(writes,[]);
  } finally {
    globalThis.fetch=originalFetch;
  }
});
