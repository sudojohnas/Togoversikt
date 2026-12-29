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

test('the scheduled job checks every graph part of today and tomorrow every third minute', async () => {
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
    const heads=fetches.filter(call=>call.method==='HEAD');
    return {heads:heads.length,dates:[...new Set(heads.map(call=>new URL(call.url).searchParams.get('dateInput')))],
      gets:fetches.filter(call=>call.method==='GET').length,storeOps,subrequests:fetches.length+storeOps};
  };
  try {
    // Hvert tredje minutt: alle 40 delene for i dag, med én HEAD per graf
    // (de 12 delene av linje 6 deler én PDF).
    for(const minute of ['00','03','27']) {
      const result=await run(`2026-10-08T02:${minute}:00+02:00`);
      assert.equal(result.heads,25);
      assert.deepEqual(result.dates,['2026-10-08']);
      // 40 KV-lesinger og to skrivinger (markør og eventuell feil) er godt
      // under grensen på 1000 KV-operasjoner per kjøring.
      assert.ok(result.storeOps<=42,`for mange KV-operasjoner: ${result.storeOps}`);
    }
    // Minuttet etter: morgendagens grafer.
    for(const minute of ['01','04','58']) assert.deepEqual((await run(`2026-10-08T02:${minute}:00+02:00`)).dates,['2026-10-09']);
    // Minutt 2, 17, 32 og 47: overmorgen, så den er klar ved midnatt.
    for(const minute of ['02','17','32','47']) assert.deepEqual((await run(`2026-10-08T02:${minute}:00+02:00`)).dates,['2026-10-10']);
    // Andre minutter med rest 2: SIRI-arkivet (Bane NOR, fire Entur-datasett
    // og to KV-lesinger; ingen skriving når feedene er tomme) og togkart-
    // arkivet (Togkart, to lesinger og to skrivinger), og livstegnet til
    // /health (en lesing og en skriving).
    assert.deepEqual(await run('2026-10-08T02:20:00+02:00'),{heads:0,dates:[],gets:6,storeOps:8,subrequests:14});
    // Minutt 11 og 41: 3–7 dager fram etter tur; 26 og 56: 8–14 dager fram.
    for(const [minute,date] of [['11','2026-10-11'],['41','2026-10-12'],['26','2026-10-16'],['56','2026-10-17']]) {
      assert.deepEqual((await run(`2026-10-08T02:${minute}:00+02:00`)).dates,[date]);
    }
    // I løpet av et døgn blir hver dag fram til 14 dager sjekket flere ganger.
    const ahead=new Map();
    for(let hour=0;hour<24;hour++) for(const minute of ['11','26','41','56']) {
      const [date]=(await run(`2026-10-08T${String(hour).padStart(2,'0')}:${minute}:00Z`)).dates;
      ahead.set(date,(ahead.get(date) || 0)+1);
    }
    assert.deepEqual([...ahead.keys()].sort(),['11','12','13','14','15','16','17','18','19','20','21','22'].map(day=>`2026-10-${day}`));
    assert.ok([...ahead.values()].every(count=>count>=6),[...ahead.values()].join(','));
    // Verste tilfelle uten tolkebindingen: alle delene er endret. Bare noen
    // få PDF-er lastes ned og tolkes i selve kjøringen; resten utsettes.
    changed=true;
    const worst=await run('2026-10-08T02:30:00+02:00');
    assert.equal(worst.gets,4);
    assert.ok(worst.subrequests<200,`for mange delforespørsler i verste tilfelle: ${worst.subrequests}`);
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
    // A few trains only, for a train that has left the live Togkart.
    const only=async trains=>worker.fetch(new Request(`https://togoversikt.no/api/togkart-archive?date=2026-10-08&trains=${trains}`),{ROUTE_GRAPHS:store},{});
    assert.deepEqual((await (await only('137')).json()).Fares.map(fare=>fare.train_no),[137]);
    assert.deepEqual((await (await only('5509,138')).json()).Fares,[]);
    assert.equal((await only('abc')).status,400);
    assert.equal((await only('')).status,400);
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

test('looks up one train in Togkart by its number, wherever it runs', async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async ()=>Response.json({Fares:[
    {train_no:601,origin:'OSL',destination:'BRG',stops:[{city:'OSL'},{city:'BRG'}]},
    {train_no:2,origin:'BGO',destination:'VOS',stops:[{city:'BGO'},{city:'VOS'}]},
  ]});
  try {
    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart?train=601'),{},{});
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).Fares.map(fare=>fare.train_no),[601]);
    // Several trains at once: the trains a board has from the graphs only.
    const several=await worker.fetch(new Request('https://togoversikt.no/api/togkart?trains=2,601,9'),{},{});
    assert.deepEqual((await several.json()).Fares.map(fare=>fare.train_no),[601,2]);
    const tooMany=Array.from({length:61},(_,i)=>i+1).join(',');
    for(const bad of ['', '?train=abc', '?train=1234567', '?trains=1,,2', `?trains=${tooMany}`]) {
      assert.equal((await worker.fetch(new Request(`https://togoversikt.no/api/togkart${bad}`),{},{})).status,400);
    }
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

test('reports API failures to ntfy only when they repeat, without exposing the topic', async () => {
  const originalFetch=globalThis.fetch;
  const notifications=[];
  globalThis.fetch=async (url,options={})=>{
    if(String(url)==='https://ntfy.sh/test-topic') {
      notifications.push({title:options.headers.Title,body:options.body});
      return new Response('ok',{status:200});
    }
    throw new Error('oppstrøms nede');
  };
  const values=new Map();
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:{
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); },
  }};
  const call=async () => {
    const pending=[];
    const response=await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),env,{waitUntil(promise){pending.push(promise);}});
    await Promise.all(pending);
    return response;
  };
  try {
    assert.equal((await call()).status,502);
    assert.equal((await call()).status,502);
    assert.equal(notifications.length,0);
    assert.equal((await call()).status,502);
    assert.equal(notifications.length,1);
    assert.equal(notifications[0].title,'Togoversikt: API-feil');
    assert.match(notifications[0].body,/oppstrøms nede \(3 feil på 10 minutter\)/);
    await call();
    assert.equal(notifications.length,1);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('serves the last good answer for five minutes when Bane NOR does not answer', async () => {
  const originalFetch=globalThis.fetch, originalCaches=globalThis.caches;
  const stored=new Map();
  globalThis.caches={default:{
    async match(request){ const hit=stored.get(request.url); return hit ? hit.clone() : undefined; },
    async put(request,response){ if(new URL(request.url).searchParams.has('__stale')) stored.set(request.url,response.clone()); },
  }};
  let down=false;
  globalThis.fetch=async url=>{
    if(down) throw new DOMException('The operation was aborted due to timeout','TimeoutError');
    return new Response('<Siri>fersk</Siri>',{headers:{'Content-Type':'application/xml'}});
  };
  const request=()=>new Request('https://togoversikt.no/api/et?OperatorRef=VY');
  try {
    const pending=[];
    const ok=await worker.fetch(request(),{},{waitUntil(p){pending.push(p);}});
    await Promise.all(pending);
    assert.equal(ok.status,200);
    assert.equal(ok.headers.get('x-togoversikt-stale'),null);
    down=true;
    const stale=await worker.fetch(request(),{},{waitUntil(){}});
    assert.equal(stale.status,200);
    assert.equal(await stale.text(),'<Siri>fersk</Siri>');
    assert.ok(stale.headers.get('x-togoversikt-stale'));
    assert.equal(stale.headers.get('cache-control'),'no-store');
    stored.clear();
    const failed=await worker.fetch(new Request('https://togoversikt.no/api/et?OperatorRef=VY'),{},{waitUntil(){}});
    assert.equal(failed.status,502);
  } finally {
    globalThis.fetch=originalFetch; globalThis.caches=originalCaches;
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

test('lists the dates the archives hold', async () => {
  const names=['togkart-archive:v1:2026-12-02','togkart-archive:v1:2026-12-03','siri-archive:v1:2026-12-03','siri-archive:v1:2026-12-16','daily-graph:v9:2026-12-01:1'];
  const store={async list({prefix}) { return {keys:names.filter(name=>name.startsWith(prefix)).map(name=>({name})),list_complete:true}; }};
  const response=await worker.fetch(new Request('https://togoversikt.no/api/archive-days'),{ROUTE_GRAPHS:store},{});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{dates:['2026-12-02','2026-12-03','2026-12-16']});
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

test('the bundle keeps the trains next in number to a work train on a section, which may run out to it and back', async () => {
  const fresh=new Date().toISOString();
  const marker=train_no=>({train_no,line_number:6,station_code:'STB',time:'10:00',minute:600,work_hint:true});
  const store={async get(key){
    if(key.endsWith(':6:1-of-12')) return {date:'2026-12-02',line:6,numbers:[],possible_work_trains:[],checked_at:fresh,
      operational_markers:[marker('54906'),marker('54907'),marker('54908'),marker('54910')],
      operational_sections:[{train_no:'54907',line_number:6,time:'11:00',minute:660,section_codes:['STB','SKØ']}]};
    return null;
  }};
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const data=await (await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=STB`),{ROUTE_GRAPHS:store},{})).json();
  assert.deepEqual(data.operational_markers.map(item=>item.train_no),['54906','54907','54908']);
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

test('the scheduled job writes one check marker per round and nothing else without changes', async () => {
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
    // Én markør per runde: 20 for i dag, 20 for i morgen, fire for i
    // overmorgen og fire for dagene lenger fram, hver stemplet med minuttet
    // runden startet.
    assert.equal(markers.length,48);
    assert.deepEqual(markers.filter(write=>/:2026-10-(11|12|16|17)$/.test(write.key)).length,4);
    assert.equal(markers.filter(write=>write.key.endsWith(':2026-10-08')).length,20);
    assert.equal(markers.filter(write=>write.key.endsWith(':2026-10-09')).length,20);
    assert.equal(markers.filter(write=>write.key.endsWith(':2026-10-10')).length,4);
    assert.ok(markers.every(write=>JSON.parse(write.value).checked_at.endsWith(':00.000Z')));
    assert.equal(JSON.parse(markers[0].value).checked_at,'2026-10-08T00:00:00.000Z');
    assert.equal(writes.filter(write=>write.key.startsWith('graph-check-failed:')).length,0);
    assert.equal(writes.filter(write=>write.key==='cron-status:last-archive').length,1);
    // Ellers bare togkart-arkivet: to datoer hvert tredje minutt.
    assert.equal(writes.filter(write=>write.key.startsWith('togkart-archive:')).length,40);
    // Og et livstegn til /health i hver av de rundene.
    assert.equal(writes.filter(write=>write.key==='cron-status:heartbeat').length,20);
    assert.equal(writes.length,109);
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
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:00:00Z')},{ROUTE_GRAPHS:store},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    const failure=writes.get('graph-check-failed:v9:2026-10-08');
    // Uten tolkebindingen lastes noen få endrede deler ned (og feiler her fordi
    // svaret ikke er en PDF); resten venter på en senere kjøring.
    assert.equal(failure.at,'2026-10-08T00:00:00.000Z');
    assert.equal(failure.failed.length,40);
    assert.equal(failure.pending.length,36);
    assert.deepEqual(writes.get('graph-check:v9:2026-10-08'),{checked_at:'2026-10-08T00:00:00.000Z'});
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
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:00:00Z')},{ROUTE_GRAPHS:store,GRAPH_PARSER:parser},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
  };
  try {
    await run();
    // Ingen tolking i selve cron-kallet: alle 40 endrede deler sendes videre.
    assert.equal(calls.length,40);
    assert.ok(calls.every(url=>url.hostname==='graph-parser.internal' && url.pathname==='/parse' && url.searchParams.get('date')==='2026-10-08'));
    assert.equal(writes.has('graph-check-failed:v9:2026-10-08'),false);
    // En del som ikke ble tolket nå, venter på neste runde.
    calls.length=0; writes.clear();
    failLine=8;
    await run();
    assert.equal(calls.length,40);
    assert.deepEqual(writes.get('graph-check-failed:v9:2026-10-08'),{at:'2026-10-08T00:00:00.000Z',failed:['8:1'],pending:['8:1']});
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
  globalThis.fetch=async url=>String(url).includes('EstimatedTimetable') ? new Response('<Siri/>')
    : String(url).includes('getongoing') ? Response.json({Fares:[]}) : new Response('nei',{status:404});
  const writes=[];
  const store={async get(){ return null; },async put(key){ writes.push(key); }};
  try {
    const waits=[];
    await worker.scheduled({scheduledTime:Date.parse('2026-10-08T00:32:00Z')},{ROUTE_GRAPHS:store},{waitUntil(promise){waits.push(promise);}});
    await Promise.all(waits);
    // Rundens markør og feilnøkkel lagres, og togkart-arkivet, men ingen
    // feilstatus eller varsel.
    assert.deepEqual(writes.sort(),['cron-status:heartbeat','graph-check-failed:v9:2026-10-10','graph-check:v9:2026-10-10','togkart-archive:v1:2026-10-07','togkart-archive:v1:2026-10-08']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

import { ptSnapshotDateForWindow, ptSnapshotKey, ptWindow, readPtSnapshot, storePtSnapshot } from '../src/pt-snapshot.js';

function memoryKv() {
  const data=new Map();
  return {data,
    async put(key,value,options={}){ data.set(key,{value,metadata:options.metadata || null}); },
    async get(key){ return data.get(key)?.value ?? null; },
    async getWithMetadata(key){
      const entry=data.get(key);
      return entry ? {value:new Blob([entry.value]).stream(),metadata:entry.metadata} : {value:null,metadata:null};
    },
    async list(){ return {keys:[],list_complete:true}; },
  };
}
const PT_FIXTURE='<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><Status>true</Status><ProductionTimetableDelivery><Status>true</Status>'+
  '<DatedTimetableVersionFrame><OperatorRef>SJN</OperatorRef><LineRef>R60</LineRef>'+
  '<DatedVehicleJourney><DatedVehicleJourneyCode>2391</DatedVehicleJourneyCode><DatedCalls><DatedCall><StopPointRef>ROS</StopPointRef><AimedArrivalTime>2026-12-17T21:43:00+01:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney>'+
  '<DatedVehicleJourney><DatedVehicleJourneyCode>451</DatedVehicleJourneyCode><DatedCalls><DatedCall><StopPointRef>TND</StopPointRef><AimedArrivalTime>2026-12-17T20:14:00+01:00</AimedArrivalTime></DatedCall></DatedCalls></DatedVehicleJourney>'+
  '</DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';

test('maps the board PT window to its snapshot date, also across daylight saving changes', () => {
  assert.deepEqual(ptWindow('2026-12-17'),{start:'2026-12-16T16:00:00+01:00',end:'2026-12-18T00:00:00+01:00'});
  for(const date of ['2026-12-17','2026-03-29','2026-03-30','2026-10-25','2026-10-26','2026-07-01']) {
    const {start,end}=ptWindow(date);
    assert.equal(ptSnapshotDateForWindow(start,end),date);
  }
  // The same instants written with another offset still match.
  assert.equal(ptSnapshotDateForWindow('2026-12-16T15:00:00Z','2026-12-17T23:00:00Z'),'2026-12-17');
  assert.equal(ptSnapshotDateForWindow('2026-12-16T17:00:00+01:00','2026-12-18T00:00:00+01:00'),null);
  assert.equal(ptSnapshotDateForWindow('2026-12-16T16:00:00+01:00','2026-12-19T00:00:00+01:00'),null);
  assert.equal(ptSnapshotDateForWindow('tull',''),null);
});

test('the scheduled job stores today\'s PT every 10 minutes and tomorrow\'s every 30', async () => {
  const originalFetch=globalThis.fetch;
  const ptCalls=[];
  globalThis.fetch=async url=>{
    if(String(url).includes('/pt/production-timetable.xml')) {
      const params=new URL(String(url)).searchParams;
      ptCalls.push(`${params.get('ValidityPeriod.StartTime')}|${params.get('ValidityPeriod.EndTime')}`);
      return new Response(PT_FIXTURE,{status:200});
    }
    if(String(url).includes('getongoing')) return Response.json({Fares:[]});
    return new Response(null,{status:200,headers:{ETag:'"same"'}});
  };
  const store=memoryKv();
  try {
    const start=Date.parse('2026-12-17T10:00:00Z');
    for(let minute=0;minute<60;minute++) {
      const pending=[];
      await worker.scheduled({scheduledTime:start+minute*60000},{ROUTE_GRAPHS:store},{waitUntil(promise){pending.push(promise);}});
      await Promise.all(pending);
    }
    const today=ptWindow('2026-12-17'), tomorrow=ptWindow('2026-12-18');
    assert.equal(ptCalls.filter(call=>call===`${today.start}|${today.end}`).length,6);
    assert.equal(ptCalls.filter(call=>call===`${tomorrow.start}|${tomorrow.end}`).length,2);
    assert.equal(ptCalls.length,8);
    const stored=store.data.get(ptSnapshotKey('2026-12-17'));
    assert.ok(stored.value.byteLength>0);
    assert.equal(stored.metadata.bytes,new TextEncoder().encode(PT_FIXTURE).length);
    assert.ok(store.data.has(ptSnapshotKey('2026-12-18')));
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('/api/pt answers today\'s board from the stored snapshot without asking Bane NOR', async () => {
  const originalFetch=globalThis.fetch;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const store=memoryKv();
  let upstreamCalls=0;
  globalThis.fetch=async ()=>{ upstreamCalls++; return new Response(PT_FIXTURE,{status:200}); };
  try {
    await storePtSnapshot(store,today,async()=>new Response(PT_FIXTURE,{status:200}));
    const {start,end}=ptWindow(today);
    const params=new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,StopPointRef:'ROS'});
    const response=await worker.fetch(new Request(`https://togoversikt.no/api/pt?${params}`),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200);
    assert.ok(response.headers.get('x-togoversikt-snapshot'));
    const xml=await response.text();
    assert.match(xml,/<StopPointRef>ROS<\/StopPointRef>/);
    assert.doesNotMatch(xml,/<StopPointRef>TND<\/StopPointRef>/);
    assert.equal(upstreamCalls,0);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('/api/pt finds a train by its number alone, without a place', async () => {
  const originalFetch=globalThis.fetch;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const store=memoryKv();
  globalThis.fetch=async ()=>new Response(PT_FIXTURE,{status:200});
  try {
    await storePtSnapshot(store,today,async()=>new Response(PT_FIXTURE,{status:200}));
    const {start,end}=ptWindow(today);
    const ask=params=>worker.fetch(new Request(`https://togoversikt.no/api/pt?${new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,...params})}`),{ROUTE_GRAPHS:store},{});
    const trainNo=PT_FIXTURE.match(/<DatedVehicleJourneyCode>(\d+)[:<]/)[1];
    const response=await ask({TrainNumbers:trainNo,IncludeFullJourney:'true'});
    assert.equal(response.status,200);
    const codes=[...(await response.text()).matchAll(/<DatedVehicleJourneyCode>(\d+)[:<]/g)].map(match=>match[1]);
    assert.ok(codes.length>0);
    assert.ok(codes.every(code=>code===trainNo));
    // Neither a place nor a train number: still refused.
    assert.equal((await ask({})).status,400);
    assert.equal((await ask({TrainNumbers:'x1'})).status,400);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('/api/pt asks Bane NOR when the snapshot is too old', async () => {
  const originalFetch=globalThis.fetch;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const store=memoryKv();
  let upstreamCalls=0;
  globalThis.fetch=async ()=>{ upstreamCalls++; return new Response(PT_FIXTURE,{status:200}); };
  try {
    await storePtSnapshot(store,today,async()=>new Response(PT_FIXTURE,{status:200}),new Date(Date.now()-60*60*1000));
    const {start,end}=ptWindow(today);
    const params=new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,StopPointRef:'ROS'});
    const response=await worker.fetch(new Request(`https://togoversikt.no/api/pt?${params}`),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('x-togoversikt-snapshot'),null);
    assert.equal(upstreamCalls,1);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('an incomplete or failed PT download never replaces the snapshot', async () => {
  const store=memoryKv();
  await assert.rejects(storePtSnapshot(store,'2026-12-17',async()=>new Response(PT_FIXTURE.slice(0,-40),{status:200})),/ufullstendig/);
  await assert.rejects(storePtSnapshot(store,'2026-12-17',async()=>new Response('<html>502</html>',{status:502})),/502/);
  await assert.rejects(storePtSnapshot(store,'2026-12-17',async()=>new Response('<Siri><ServiceDelivery><Status>false</Status><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>',{status:200})),/ufullstendig/);
  assert.equal(store.data.size,0);
});

test('a single slow SIRI round gives no alert, two in a row do', async () => {
  const originalFetch=globalThis.fetch;
  const values=new Map(), notifications=[];
  const store={
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  let siriDown=true;
  globalThis.fetch=async (url,options={})=>{
    const href=String(url);
    if(href.startsWith('https://ntfy.sh/')) { notifications.push(String(options.body)); return new Response('ok'); }
    if(href.includes('getongoing')) return Response.json({Fares:[]});
    if(href.includes('EstimatedTimetable')) {
      if(siriDown) throw new DOMException('The operation was aborted due to timeout','TimeoutError');
      return new Response('<Siri></Siri>');
    }
    return new Response('<Siri></Siri>');
  };
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:store};
  const run=async iso=>{ const waits=[]; await worker.scheduled({scheduledTime:Date.parse(iso)},env,{waitUntil(p){waits.push(p);}}); await Promise.all(waits); };
  try {
    // Minutt 11: én feil gir ikke varsel.
    await run('2026-10-08T06:11:00+02:00');
    assert.equal(notifications.length,0);
    // Minutt 14: andre feil på rad gir varsel.
    await run('2026-10-08T06:14:00+02:00');
    assert.equal(notifications.length,1);
    assert.match(notifications[0],/SIRI-arkiv: The operation was aborted due to timeout \(2 ganger på rad\)/);
    // En vellykket runde imellom nullstiller tellingen.
    siriDown=false;
    await run('2026-10-08T06:20:00+02:00');
    siriDown=true;
    await run('2026-10-08T06:26:00+02:00');
    assert.equal(JSON.parse(values.get('cron-status:siri-failures')).count,1);
    assert.equal(notifications.length,1);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('reports a Togkart archive outage once a day, and says the API may have moved after a day', async () => {
  const originalFetch=globalThis.fetch;
  const notifications=[], values=new Map();
  const store={
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); },
    async delete(key){ values.delete(key); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  let togkartDown=true;
  globalThis.fetch=async (url,options={})=>{
    const href=String(url);
    if(href.startsWith('https://ntfy.sh/')) { notifications.push({title:options.headers.Title,body:String(options.body)}); return new Response('ok'); }
    if(href.includes('togkart')) return togkartDown ? new Response('nede',{status:503}) : Response.json({Fares:[]});
    return new Response('<Siri></Siri>');
  };
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:store};
  const run=async iso=>{ const waits=[]; await worker.scheduled({scheduledTime:Date.parse(iso)},env,{waitUntil(p){waits.push(p);}}); await Promise.all(waits); };
  try {
    await run('2026-10-08T06:08:00+02:00');
    await run('2026-10-08T07:08:00+02:00');
    await run('2026-10-08T08:08:00+02:00');
    assert.equal(notifications.length,1);
    assert.equal(notifications[0].title,'Togoversikt: cron-feil');
    assert.match(notifications[0].body,/Togkart-arkiv: Togkart svarte 503 \(feilet første gang 8\. oktober kl\. 06:08\)/);
    assert.doesNotMatch(notifications[0].body,/VITE_API_ROOT/);
    // Et døgn senere: fortsatt nede, og varselet sier at adressen kan være flyttet.
    await run('2026-10-09T06:08:00+02:00');
    assert.equal(notifications.length,2);
    assert.equal(notifications[1].title,'Togoversikt: Togkart nede i 1 døgn');
    assert.match(notifications[1].body,/har feilet uten stopp siden 8\. oktober kl\. 06:08/);
    assert.match(notifications[1].body,/VITE_API_ROOT togkart\.banenor\.no/);
    // En runde som virker, nullstiller starttidspunktet.
    togkartDown=false;
    await run('2026-10-09T07:08:00+02:00');
    assert.equal(values.has('cron-status:togkart-outage'),false);
    togkartDown=true;
    await run('2026-10-10T07:08:00+02:00');
    assert.equal(notifications.length,3);
    assert.match(notifications[2].body,/feilet første gang 10\. oktober kl\. 07:08/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('/api/pt falls back to an older snapshot when Bane NOR does not answer', async () => {
  const originalFetch=globalThis.fetch;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const store=memoryKv();
  globalThis.fetch=async ()=>new Response('Internal Server Error',{status:500});
  try {
    await storePtSnapshot(store,today,async()=>new Response(PT_FIXTURE,{status:200}),new Date(Date.now()-60*60*1000));
    const {start,end}=ptWindow(today);
    const params=new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,StopPointRef:'ROS'});
    const response=await worker.fetch(new Request(`https://togoversikt.no/api/pt?${params}`),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200);
    assert.ok(response.headers.get('x-togoversikt-stale'));
    assert.match(await response.text(),/<StopPointRef>ROS<\/StopPointRef>/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('/api/pt answers yesterday from its last snapshot without asking Bane NOR', async () => {
  const originalFetch=globalThis.fetch;
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const yesterday=new Date(`${today}T12:00:00Z`); yesterday.setUTCDate(yesterday.getUTCDate()-1);
  const date=yesterday.toISOString().slice(0,10);
  const store=memoryKv();
  let upstreamCalls=0;
  globalThis.fetch=async ()=>{ upstreamCalls++; return new Response('nede',{status:502}); };
  try {
    await storePtSnapshot(store,date,async()=>new Response(PT_FIXTURE,{status:200}),new Date(Date.now()-6*60*60*1000));
    const {start,end}=ptWindow(date);
    const params=new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,StopPointRef:'ROS'});
    const response=await worker.fetch(new Request(`https://togoversikt.no/api/pt?${params}`),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('x-togoversikt-stale'),null);
    assert.equal(upstreamCalls,0);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('an empty PT answer is never stored or served as a snapshot', async () => {
  const empty='<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><Status>true</Status><ProductionTimetableDelivery><Status>true</Status></ProductionTimetableDelivery></ServiceDelivery></Siri>';
  const store=memoryKv();
  await assert.rejects(storePtSnapshot(store,'2026-12-19',async()=>new Response(empty,{status:200})),/ufullstendig/);
  assert.equal(store.data.size,0);
  // One stored before the check came in is ignored.
  const compressed=await new Response(new Blob([empty]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  await store.put(ptSnapshotKey('2026-12-19'),compressed,{metadata:{fetched_at:new Date().toISOString(),bytes:empty.length}});
  assert.equal(await readPtSnapshot(store,'2026-12-19',Number.POSITIVE_INFINITY),null);
});

test('/api/pt leaves Bane NOR alone for a while after it failed', async () => {
  const originalFetch=globalThis.fetch, originalCaches=globalThis.caches;
  const stored=new Map();
  globalThis.caches={default:{
    async match(request){ const hit=stored.get(request.url); return hit ? hit.clone() : undefined; },
    async put(request,response){ stored.set(request.url,response.clone()); },
  }};
  let upstreamCalls=0;
  globalThis.fetch=async ()=>{ upstreamCalls++; return new Response('Internal Server Error',{status:500}); };
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const {start,end}=ptWindow(today);
  const ask=code=>worker.fetch(new Request(`https://togoversikt.no/api/pt?${new URLSearchParams({'ValidityPeriod.StartTime':start,'ValidityPeriod.EndTime':end,StopPointRef:code})}`),{ROUTE_GRAPHS:memoryKv()},{});
  try {
    assert.equal((await ask('OSL')).status,500);
    assert.equal(upstreamCalls,1);
    assert.ok((await ask('LLS')).status>=500);
    assert.equal(upstreamCalls,1);
  } finally {
    globalThis.fetch=originalFetch; globalThis.caches=originalCaches;
  }
});

test('/api/pt does not mark Bane NOR as down for an empty answer', async () => {
  const originalFetch=globalThis.fetch, originalCaches=globalThis.caches;
  const stored=new Map();
  globalThis.caches={default:{
    async match(request){ const hit=stored.get(request.url); return hit ? hit.clone() : undefined; },
    async put(request,response){ stored.set(request.url,response.clone()); },
  }};
  globalThis.fetch=async ()=>new Response('<Siri><ServiceDelivery><ProductionTimetableDelivery></ProductionTimetableDelivery></ServiceDelivery></Siri>',{status:200});
  try {
    const params=new URLSearchParams({'ValidityPeriod.StartTime':'2027-01-09T16:00:00+01:00','ValidityPeriod.EndTime':'2027-01-11T00:00:00+01:00',StopPointRef:'OSL'});
    const response=await worker.fetch(new Request(`https://togoversikt.no/api/pt?${params}`),{ROUTE_GRAPHS:memoryKv()},{});
    assert.equal(response.status,200);
    assert.equal(stored.has('https://togoversikt.no/__bane-nor-pt-down'),false);
  } finally {
    globalThis.fetch=originalFetch; globalThis.caches=originalCaches;
  }
});

test('the whole graph route of a train is put together across graphs and midnight', async () => {
  const oslo=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
  const today=oslo.format(new Date());
  const tomorrow=oslo.format(new Date(Date.parse(`${today}T12:00:00Z`)+86400000));
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  const piece=(day,line,stops)=>({journey_id:`graph:${day}:${line}:5798:${stops[0][1]}:1`,train_no:'5798',line_number:line,
    origin_code:stops[0][0],destination_code:stops.at(-1)[0],work_hint:false,
    route:stops.map(([code,time,arrival])=>({code,time,minute:minute(time),...(arrival?{arrival_time:arrival,arrival_minute:minute(arrival)}:{})}))});
  // Tog 5798 Bodø–Trondheim S som rutegrafene tegner det: Bodø–Mosjøen før
  // midnatt og Eiteråga–Grong etter midnatt i graf 13, Grong–Trondheim S i graf 12.
  const evening=[['BO','18:36'],['FAU','19:53'],['MO','22:41'],['MSJ','23:53']];
  const night=[['EIT','00:12'],['MAJ','01:12'],['HAR','02:24'],['GRG','02:38']];
  const south=[['GRG','02:37'],['STK','03:53','03:40'],['STJ','05:16'],['TND','05:44']];
  const parts={
    [`${today}:13`]:[piece(today,13,night),piece(today,13,evening)],
    [`${today}:12`]:[piece(today,12,south)],
    [`${tomorrow}:13`]:[piece(tomorrow,13,night),{...piece(tomorrow,13,[['BO','09:00'],['FAU','10:10']]),train_no:'1'}],
    [`${tomorrow}:12`]:[piece(tomorrow,12,south)],
  };
  const store={async get(key){
    const match=/^daily-graph:[^:]+:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(key);
    if(!match) return null;
    return {date:match[1],numbers:[],possible_work_trains:parts[`${match[1]}:${match[2]}`] || [],
      operational_markers:[],operational_sections:[],checked_at:new Date().toISOString()};
  }};
  const fetchRoute=async(date,location,time)=>worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-train?date=${date}&train=5798&location=${location}&time=${time}`),{ROUTE_GRAPHS:store},{});
  const response=await fetchRoute(tomorrow,'GRG','02:37');
  assert.equal(response.status,200);
  const data=await response.json();
  assert.deepEqual(data.route.map(stop=>stop.code),['BO','FAU','MO','MSJ','EIT','MAJ','HAR','GRG','STK','STJ','TND']);
  assert.deepEqual(data.route.map(stop=>stop.date),[today,today,today,today,tomorrow,tomorrow,tomorrow,tomorrow,tomorrow,tomorrow,tomorrow]);
  const grong=data.route.find(stop=>stop.code==='GRG');
  assert.equal(grong.time,'02:37');
  assert.equal(grong.arrival,'02:38');
  // Står toget på en stasjon inne i en graf, følger ankomsten med.
  const steinkjer=data.route.find(stop=>stop.code==='STK');
  assert.deepEqual([steinkjer.arrival,steinkjer.arrival_date,steinkjer.time],['03:40',tomorrow,'03:53']);
  assert.deepEqual(data.lines,[13,12]);
  // Samme tognummer natt til i dag hører til gårsdagens tog, og kobles ikke på.
  const earlier=await (await fetchRoute(today,'STK','03:53')).json();
  assert.equal(earlier.route[0].code,'EIT');
  assert.equal(earlier.route.at(-1).code,'TND');
  assert.equal((await fetchRoute(tomorrow,'GRG','12:00')).status,404);
});

test('a very long graph route is followed through every graph it passes', async () => {
  const oslo=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
  const today=oslo.format(new Date());
  const tomorrow=oslo.format(new Date(Date.parse(`${today}T12:00:00Z`)+86400000));
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  const pieces=new Map(), reads=[];
  const add=(day,line,part,stops)=>{
    const key=`${day}:${line}${part?`:${part}`:''}`;
    pieces.set(key,[...(pieces.get(key) || []),{journey_id:`graph:${day}:${line}:9001:${stops[0][1]}:1`,train_no:'9001',line_number:line,
      route:stops.map(([code,time])=>({code,time,minute:minute(time)}))}]);
  };
  // Bodø–Stavanger gjennom ti grafer, over midnatt, og gjennom den siste
  // delen av graf 6, som er delt i tolv.
  add(today,13,null,[['BO','18:00'],['MSJ','23:50']]);
  add(tomorrow,13,null,[['EIT','00:10'],['GRG','02:30']]);
  add(tomorrow,12,null,[['GRG','02:30'],['TND','05:40']]);
  add(tomorrow,9,null,[['TND','05:50'],['DOM','09:00']]);
  add(tomorrow,8,null,[['DOM','09:05'],['HMR','11:00'],['EVL','12:30']]);
  add(tomorrow,7,'2-of-2',[['EVL','12:30'],['LLS','13:10'],['OSL','13:30']]);
  add(tomorrow,6,'12-of-12',[['OSL','13:40'],['DRM','14:10']]);
  add(tomorrow,19,null,[['DRM','14:15'],['HBØ','15:00'],['NGU','15:30']]);
  add(tomorrow,16,null,[['NGU','16:00'],['NEL','18:00'],['KRS','20:00']]);
  add(tomorrow,17,null,[['KRS','20:10'],['STV','23:30']]);
  const store={async get(key){
    const match=/^daily-graph:[^:]+:(\d{4}-\d{2}-\d{2}):(\d+)(?::(\d+-of-\d+))?$/.exec(key);
    if(!match) return null;
    reads.push(key);
    return {date:match[1],numbers:[],possible_work_trains:pieces.get(`${match[1]}:${match[2]}${match[3]?`:${match[3]}`:''}`) || [],
      operational_markers:[],operational_sections:[],checked_at:new Date().toISOString()};
  }};
  for(const [location,time] of [['TND','05:50'],['BO','18:00'],['STV','23:30']]) {
    const date=location==='BO'?today:tomorrow;
    const response=await worker.fetch(new Request(
      `https://togoversikt.no/api/daily-graph-train?date=${date}&train=9001&location=${location}&time=${time}`),{ROUTE_GRAPHS:store},{});
    assert.equal(response.status,200,location);
    const data=await response.json();
    assert.deepEqual(data.route.map(stop=>stop.code),
      ['BO','MSJ','EIT','GRG','TND','DOM','HMR','EVL','LLS','OSL','DRM','HBØ','NGU','NEL','KRS','STV'],location);
    assert.deepEqual(data.lines,[13,12,9,8,7,6,19,16,17],location);
  }
});

test('the whole routes of several graph-only trains come in one request', async () => {
  const oslo=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
  const today=oslo.format(new Date());
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  const piece=(line,no,stops)=>({journey_id:`graph:${today}:${line}:${no}:${stops[0][1]}:1`,train_no:no,line_number:line,
    route:stops.map(([code,time])=>({code,time,minute:minute(time)}))});
  // Tog 11763 som rutegrafene tegner det: Lerkendal–Marienborg i graf 12 og
  // Marienborg–Trondheim S i graf 9. Bare biten i graf 9 går innom Trondheim S.
  const parts={
    12:[piece(12,'11763',[['LRK','08:26'],['SVN','08:29']])],
    9:[piece(9,'11763',[['SVN','08:29'],['MBG','08:31'],['SKS','08:33'],['TND','08:35']]),
      piece(9,'456',[['TND','09:00'],['SKS','09:02']])],
  };
  const reads=[];
  const store={async get(key){
    const match=/^daily-graph:[^:]+:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(key);
    if(!match) return null;
    reads.push(key);
    return {date:match[1],numbers:[],possible_work_trains:match[1]===today?parts[match[2]] || []:[],
      operational_markers:[],operational_sections:[],checked_at:new Date().toISOString()};
  }};
  const response=await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-trains?date=${today}&location=TND&trains=11763@08:35,456@09:00,789@10:00`),{ROUTE_GRAPHS:store},{});
  assert.equal(response.status,200);
  const data=await response.json();
  assert.deepEqual(data.trains.map(train=>[train.train_no,train.time,train.route?.map(stop=>stop.code) || null]),[
    ['11763','08:35',['LRK','SVN','MBG','SKS','TND']],
    ['456','09:00',['TND','SKS']],
    ['789','10:00',null],
  ]);
  assert.deepEqual(data.trains[0].lines,[12,9]);
  // Hver grafdel leses bare én gang, selv om flere tog bruker den.
  assert.equal(reads.length,new Set(reads).size);
  // Samme rute som for ett tog om gangen.
  const single=await (await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-train?date=${today}&train=11763&location=TND&time=08:35`),{ROUTE_GRAPHS:store},{})).json();
  assert.deepEqual(single.route,data.trains[0].route);
  for(const trains of ['','11763','11763@8:35',Array.from({length:61},(_,i)=>`${i+1}@08:00`).join(',')]) {
    const bad=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-trains?date=${today}&location=TND&trains=${trains}`),{ROUTE_GRAPHS:store},{});
    assert.equal(bad.status,400,trains.slice(0,20));
  }
});

test('the train search finds a graph-only train by its number alone, as one whole route', async () => {
  const oslo=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
  const today=oslo.format(new Date());
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  const piece=(line,no,stops)=>({journey_id:`graph:${today}:${line}:${no}:${stops[0][1]}:1`,train_no:no,line_number:line,
    route:stops.map(([code,time])=>({code,time,minute:minute(time)}))});
  // 11763 i to grafer om morgenen, og igjen fra Trondheim S om ettermiddagen.
  const parts={
    12:[piece(12,'11763',[['LRK','08:26'],['SVN','08:29']])],
    9:[piece(9,'11763',[['SVN','08:29'],['MBG','08:31'],['SKS','08:33'],['TND','08:35']]),
      piece(9,'11763',[['TND','15:00'],['SKS','15:02']]),piece(9,'456',[['TND','09:00'],['SKS','09:02']])],
  };
  const store={async get(key){
    const match=/^daily-graph:[^:]+:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(key);
    if(!match) return null;
    return {date:match[1],numbers:[],possible_work_trains:match[1]===today?parts[match[2]] || []:[],
      operational_markers:[],operational_sections:[],checked_at:new Date().toISOString()};
  }};
  const find=train=>worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-find?date=${today}&train=${train}`),{ROUTE_GRAPHS:store},{});
  const response=await find('11763');
  assert.equal(response.status,200);
  const data=await response.json();
  assert.deepEqual(data.trains.map(train=>train.route.map(stop=>`${stop.code} ${stop.time}`)),[
    ['LRK 08:26','SVN 08:29','MBG 08:31','SKS 08:33','TND 08:35'],
    ['TND 15:00','SKS 15:02'],
  ]);
  assert.deepEqual((await (await find('789')).json()).trains,[]);
  for(const bad of ['','abc','1234567']) assert.equal((await find(bad)).status,400);
});

test('a work train drawn only as points is read from start to end, or not shown when it cannot be read safely', async () => {
  const oslo=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'});
  const today=oslo.format(new Date());
  const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
  let id=0;
  const piece=(line,no,stops,work=true)=>({journey_id:`graph:${today}:${line}:${no}:${stops[0][1]}:${++id}`,train_no:no,line_number:line,
    work_hint:work,route:stops.map(([code,time])=>({code,time,minute:minute(time)}))});
  // Graf 11: 55219 Røros 08:34 og Tynset 09:35, 55220 tilbake. Graf 5:
  // 53344 holder Hallingskeid–Myrdal, 54679-lignende punkt alene på Finse,
  // og 53129 Voss–Bulken med et punkt i Arna.
  const parts={
    11:[piece(11,'2384',[['TYN','06:10'],['TOL','06:25'],['OS','06:40'],['ROS','06:55']],false),
      piece(11,'55219',[['ROS','08:34']]),piece(11,'55219',[['TYN','09:35']]),
      piece(11,'55220',[['TYN','09:35']]),piece(11,'55220',[['ROS','12:11']])],
    5:[piece(5,'61',[['MYR','06:00'],['HAL','06:10'],['FGN','06:20'],['FIN','06:30']],false),
      piece(5,'612',[['VOS','06:00'],['BUL','06:10'],['DL','06:40'],['ARN','07:10']],false),
      piece(5,'53344',[['MYR','07:00']]),piece(5,'53344',[['HAL','15:13']]),
      piece(5,'50818',[['FIN','10:00']]),
      piece(5,'53129',[['VOS','05:15'],['BUL','05:28']]),piece(5,'53129',[['ARN','09:15']])],
  };
  const sections={5:[{train_no:'53344',line_number:5,section_codes:['HAL','MYR'],time:'09:02'}]};
  const store={async get(key){
    const match=/^daily-graph:[^:]+:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(key);
    if(!match) return null;
    return {date:match[1],numbers:[],possible_work_trains:match[1]===today?parts[match[2]] || []:[],
      operational_markers:[],operational_sections:match[1]===today?sections[match[2]] || []:[],checked_at:new Date().toISOString()};
  }};
  const route=async(train,location,time)=>(await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-train?date=${today}&train=${train}&location=${location}&time=${time}`),{ROUTE_GRAPHS:store},{})).json();
  const text=data=>data.route.map(stop=>stop.time?`${stop.code} ${stop.arrival?`${stop.arrival}–`:''}${stop.time}`:stop.code);
  const roros=await route('55219','ROS','08:34');
  assert.deepEqual(text(roros),['ROS 08:34','OS','TOL','TYN 09:35']);
  assert.deepEqual(roros.route.map(stop=>Boolean(stop.untimed)),[false,true,true,false]);
  assert.equal(roros.pieces_read,true);
  // Samme tog fra Tynset, og 55220 tilbake.
  assert.deepEqual(text(await route('55219','TYN','09:35')),['ROS 08:34','OS','TOL','TYN 09:35']);
  assert.deepEqual(text(await route('55220','ROS','12:11')),['TYN 09:35','TOL','OS','ROS 12:11']);
  assert.deepEqual(text(await route('53129','ARN','09:15')),['VOS 05:15','BUL 05:28','DL','ARN 09:15']);
  // Tog som ikke kan tolkes trygt: svaret sier det, uten rute.
  for(const [train,location,time,reason] of [['53344','MYR','07:00','holds-line'],['50818','FIN','10:00','one-point']]) {
    const data=await route(train,location,time);
    assert.equal(data.route,null);
    assert.equal(data.unreadable,reason);
  }
  const many=await (await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-trains?date=${today}&location=ROS&trains=55219@08:34,55220@12:11`),{ROUTE_GRAPHS:store},{})).json();
  assert.deepEqual(many.trains.map(train=>train.route.map(stop=>stop.code)),[['ROS','OS','TOL','TYN'],['TYN','TOL','OS','ROS']]);
  // Søket på tognummer viser det tolkede toget én gang, og ikke tog som ikke kan tolkes.
  const find=async train=>(await (await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-find?date=${today}&train=${train}`),{ROUTE_GRAPHS:store},{})).json()).trains;
  assert.deepEqual((await find('55219')).map(text),[['ROS 08:34','OS','TOL','TYN 09:35']]);
  assert.deepEqual(await find('53344'),[]);
  assert.deepEqual(await find('50818'),[]);
  // Tavla på Os får togene som går forbi uten tid der, fra den hele grafen.
  const bundle=async location=>(await (await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=${location}`),{ROUTE_GRAPHS:store},{waitUntil(){}})).json()).passing_work_trains;
  assert.deepEqual((await bundle('OS')).map(train=>text(train)),[['ROS 08:34','OS','TOL','TYN 09:35'],['TYN 09:35','TOL','OS','ROS 12:11']]);
  assert.deepEqual(await bundle('ROS'),[]);
  // Toget slås opp fra Os med tiden før: Røros 08:34. En annen tid finner det ikke.
  const os=await route('55219','OS','08:34');
  assert.deepEqual(text(os),['ROS 08:34','OS','TOL','TYN 09:35']);
  assert.equal((await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-train?date=${today}&train=55219&location=OS&time=11:00`),{ROUTE_GRAPHS:store},{})).status,404);
  // Mangler grafen, finnes ikke toget.
  const partial={async get(key){ return /:11$/.test(key)?null:store.get(key); }};
  const without=await worker.fetch(new Request(
    `https://togoversikt.no/api/daily-graph-train?date=${today}&train=55219&location=ROS&time=08:34`),{ROUTE_GRAPHS:partial},{});
  assert.equal(without.status,404);
});

test('ET and Togkart come from the live feeds when they answer, from Bane NOR when they do not', async () => {
  const originalFetch=globalThis.fetch;
  const upstream=[], asked=[];
  globalThis.fetch=async url=>{
    upstream.push(String(url));
    return String(url).includes('getongoing') ? Response.json({Fares:[{train_no:7,origin:'OSL',destination:'DRM',stops:[]}]})
      : new Response('<Siri><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><VehicleRef>7</VehicleRef><StopPointRef>OSL</StopPointRef></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></Siri>');
  };
  let liveDown=false;
  const env={LIVE:{
    idFromName:name=>`id:${name}`,
    get:(id,options)=>({fetch:async url=>{
      asked.push({id,hint:options?.locationHint,url:String(url)});
      if(liveDown) return Response.json({detail:'nede'},{status:502});
      return String(url).includes('/togkart') ? new Response('{"Fares":["live"]}',{headers:{'Content-Type':'application/json; charset=utf-8','X-Togoversikt-Age':'12'}})
        : new Response('<Siri>live</Siri>',{headers:{'Content-Type':'application/xml; charset=utf-8','X-Togoversikt-Age':'3'}});
    }}),
  }};
  try {
    const et=await worker.fetch(new Request('https://togoversikt.no/api/et?StopPointRef=osl'),env,{waitUntil(){}});
    assert.equal(await et.text(),'<Siri>live</Siri>');
    assert.equal(et.headers.get('X-Togoversikt-Age'),'3');
    assert.equal(et.headers.get('Cache-Control'),'public, max-age=15');
    assert.deepEqual(asked[0],{id:'id:bane-nor',hint:'weur',url:'https://live.internal/et?StopPointRef=OSL'});
    await worker.fetch(new Request('https://togoversikt.no/api/et?TrainNumbers=200,300'),env,{waitUntil(){}});
    assert.equal(asked[1].url,'https://live.internal/et?TrainNumbers=200%2C300');
    await worker.fetch(new Request('https://togoversikt.no/api/et'),env,{waitUntil(){}});
    assert.equal(asked[2].url,'https://live.internal/et?');
    const togkart=await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),env,{});
    assert.deepEqual(await togkart.json(),{Fares:['live']});
    assert.equal(asked[3].url,'https://live.internal/togkart?location=OSL');
    await worker.fetch(new Request('https://togoversikt.no/api/togkart?train=601'),env,{});
    assert.equal(asked[4].url,'https://live.internal/togkart?train=601');
    assert.equal(upstream.length,0);
    // Other ET filters go to Bane NOR as before.
    await worker.fetch(new Request('https://togoversikt.no/api/et?OperatorRef=VY'),env,{waitUntil(){}});
    assert.equal(asked.length,5);
    assert.equal(upstream.length,1);
    // The live feeds failing: Bane NOR directly, same answer as before.
    liveDown=true;
    const fallback=await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),env,{});
    assert.deepEqual((await fallback.json()).Fares.map(fare=>fare.train_no),[7]);
    const etFallback=await worker.fetch(new Request('https://togoversikt.no/api/et?StopPointRef=OSL'),env,{waitUntil(){}});
    assert.match(await etFallback.text(),/<VehicleRef>7<\/VehicleRef>/);
    // Without the binding (tests, previews): Bane NOR directly.
    assert.equal((await worker.fetch(new Request('https://togoversikt.no/api/togkart?location=OSL'),{},{})).status,200);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('Stop Monitoring: fresh for 30 seconds, then answered from the cache and fetched again in the background up to 90', async () => {
  const originalFetch=globalThis.fetch, originalCaches=globalThis.caches, originalNow=Date.now;
  let clock=Date.parse('2026-12-22T12:00:00Z'), version=1;
  const upstream=[], store=new Map();
  globalThis.caches={default:{
    async match(request){ const hit=store.get(request.url); return hit ? new Response(hit.body,{status:hit.status,headers:hit.headers}) : undefined; },
    async put(request,response){ store.set(request.url,{body:await response.text(),status:response.status,headers:new Headers(response.headers)}); },
  }};
  Date.now=()=>clock;
  globalThis.fetch=async url=>{ upstream.push(String(url)); return new Response(`<Siri>v${version}</Siri>`,{headers:{'Content-Type':'application/xml'}}); };
  const ask=async()=>{
    const waits=[];
    const response=await worker.fetch(new Request('https://togoversikt.no/api/sm?MonitoringRef=BRG&StartTime=2026-12-22T06:00:00%2B01:00&PreviewInterval=PT1080M&MaximumStopVisits=2000'),{},{waitUntil(p){waits.push(p);}});
    const body=await response.text();
    await Promise.all(waits);
    return {body,age:response.headers.get('X-Togoversikt-Age'),cache:response.headers.get('Cache-Control')};
  };
  try {
    assert.deepEqual(await ask(),{body:'<Siri>v1</Siri>',age:null,cache:'public, max-age=30'});
    assert.equal(upstream.length,1);
    version=2;
    clock+=20000;
    assert.deepEqual(await ask(),{body:'<Siri>v1</Siri>',age:'20',cache:'public, max-age=30'});
    assert.equal(upstream.length,1);
    // 60 seconds: the cached answer at once, a new one fetched for the next time.
    clock+=40000;
    assert.equal((await ask()).body,'<Siri>v1</Siri>');
    assert.equal(upstream.length,2);
    assert.equal((await ask()).body,'<Siri>v2</Siri>');
    // More than 90 seconds old: waits for Bane NOR.
    version=3;
    clock+=100000;
    assert.equal((await ask()).body,'<Siri>v3</Siri>');
    assert.equal(upstream.length,3);
  } finally {
    globalThis.fetch=originalFetch; globalThis.caches=originalCaches; Date.now=originalNow;
  }
});

test('daily graph PDFs come straight from Bane NOR, to open or to download', async () => {
  const originalFetch=globalThis.fetch;
  const asked=[];
  let answer=()=>new Response('%PDF-1.7',{status:200,headers:{'Content-Type':'application/pdf'}});
  globalThis.fetch=async url=>{ asked.push(String(url)); return answer(); };
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  try {
    const open=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-pdf?date=${today}&line=6`),{},{});
    assert.equal(open.status,200);
    assert.equal(open.headers.get('Content-Type'),'application/pdf');
    assert.equal(open.headers.get('Content-Disposition'),`inline; filename="rutegraf-6-${today}.pdf"`);
    assert.equal(await open.text(),'%PDF-1.7');
    assert.match(asked[0],/banenor\.no\/.*dateInput=\d{4}-\d{2}-\d{2}&selectLine=6/);
    const download=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-pdf?date=${today}&line=6&download=1`),{},{});
    assert.equal(download.headers.get('Content-Disposition'),`attachment; filename="rutegraf-6-${today}.pdf"`);
    // Bane NOR answers with a page instead of the PDF: send the browser there.
    answer=()=>new Response('<html>',{status:403,headers:{'Content-Type':'text/html'}});
    const blocked=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-pdf?date=${today}&line=6`),{},{});
    assert.equal(blocked.status,302);
    assert.equal(blocked.headers.get('Location'),asked.at(-1));
    for(const query of ['date=2026-13-01&line=6',`date=${today}&line=26`,`date=${today}&line=abc`,'date=2000-01-01&line=6']) {
      const bad=await worker.fetch(new Request(`https://togoversikt.no/api/daily-graph-pdf?${query}`),{},{});
      assert.equal(bad.status,400,query);
    }
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('graph rounds: Bane NOR not answering, a graph read without trains and a stopped job give alerts when they last', async () => {
  const originalFetch=globalThis.fetch;
  const values=new Map(), notifications=[];
  const store={
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); },
    async delete(key){ values.delete(key); },
    async list(){ return {keys:[],list_complete:true}; },
  };
  const date='2026-10-08';
  const partsOf=line=>line===6?12:[7,23,24,25].includes(line)?2:1;
  for(let line=1;line<=25;line++) for(let part=1;part<=partsOf(line);part++) {
    const key=`daily-graph:v9:${date}:${line}${partsOf(line)>1?`:${part}-of-${partsOf(line)}`:''}`;
    values.set(key,JSON.stringify({date,line,numbers:line===5?[]:['2150'],possible_work_trains:[],operational_markers:[],
      operational_sections:[],checked_at:'2026-10-08T03:00:00Z',remote_version:'etag:"a"',content_hash:'x'}));
  }
  let banenor='block';
  globalThis.fetch=async (url,options={})=>{
    const href=String(url);
    if(href.startsWith('https://ntfy.sh/')) { notifications.push({title:options.headers.Title,body:String(options.body)}); return new Response('ok'); }
    if(href.includes('banenor.no/for-deg-i-bransjen')) return banenor==='block'
      ? new Response('',{status:403}) : new Response('',{status:200,headers:{ETag:'"a"'}});
    if(href.includes('getongoing')) return Response.json({Fares:[]});
    return new Response('<Siri></Siri>');
  };
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:store};
  const run=async iso=>{ const waits=[]; await worker.scheduled({scheduledTime:Date.parse(iso)},env,{waitUntil(p){waits.push(p);}}); await Promise.all(waits); };
  try {
    // Bane NOR blocks the check: two rounds give no alert, the third does.
    await run('2026-10-08T06:00:00+02:00');
    await run('2026-10-08T06:03:00+02:00');
    assert.equal(notifications.length,0);
    await run('2026-10-08T06:06:00+02:00');
    assert.equal(notifications.length,1);
    assert.match(notifications[0].body,/Bane NOR svarer ikke når rutegraf 1, 2, 3, .*25 sjekkes \(Bane NOR svarte 403\)\. Siden viser sist tolkede versjon\. \(2026-10-08, 3 runder på rad\)/);
    assert.match(notifications[0].body,/Rutegraf 5 ble tolket uten et eneste tognummer/);
    // The parts are marked as possibly out of date for the boards.
    assert.ok(JSON.parse(values.get(`graph-check-failed:v9:${date}`)).failed.includes('6:12'));
    // Bane NOR answers again: only the empty graph is left, and a clean
    // count starts over before it alerts again.
    banenor='ok';
    await run('2026-10-08T07:00:00+02:00');
    assert.equal(JSON.parse(values.get('cron-status:graph-trouble:0')).count,1);
  } finally {
    globalThis.fetch=originalFetch;
  }
});

test('a board asking for today alerts when the graph job has stopped checking', async () => {
  const originalFetch=globalThis.fetch;
  const notifications=[], values=new Map();
  const store={
    async get(key,type){ const value=values.get(key); return type==='json' && value ? JSON.parse(value) : value || null; },
    async put(key,value){ values.set(key,value); },
  };
  globalThis.fetch=async (url,options={})=>{
    if(String(url).startsWith('https://ntfy.sh/')) { notifications.push({title:options.headers.Title,body:String(options.body)}); return new Response('ok'); }
    return new Response('',{status:404});
  };
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo'}).format(new Date());
  const env={NTFY_TOPIC_URL:'https://ntfy.sh/test-topic',ROUTE_GRAPHS:store};
  const ask=async()=>{ const waits=[]; await worker.fetch(new Request(`https://togoversikt.no/api/daily-graphs-bundle?date=${today}&location=OSL`),env,{waitUntil(p){waits.push(p);}}); await Promise.all(waits); };
  try {
    values.set(`graph-check:v9:${today}`,JSON.stringify({checked_at:new Date(Date.now()-5*60*1000).toISOString()}));
    await ask();
    assert.equal(notifications.length,0,'sjekket for fem minutter siden: ikke noe varsel');
    values.set(`graph-check:v9:${today}`,JSON.stringify({checked_at:new Date(Date.now()-45*60*1000).toISOString()}));
    await ask();
    await ask();
    assert.equal(notifications.length,1,'ett varsel, ikke ett per tavle');
    assert.equal(notifications[0].title,'Togoversikt: rutegrafene sjekkes ikke');
    assert.match(notifications[0].body,/Dagens rutegrafer er ikke sjekket siden \d\d:\d\d/);
  } finally {
    globalThis.fetch=originalFetch;
  }
});
