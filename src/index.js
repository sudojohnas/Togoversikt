import { clientErrorCount, deleteClientErrorsBefore, storeClientError } from './client-errors.js';
import { ENTUR_CHECK_KEY, HEARTBEAT_KEY, enturCheck, healthProblems } from './health.js';
import { REGISTRATION_KEY, updateRegistration } from './registration.js';
import { enturTimetable } from './entur-live.js';
import { DAILY_GRAPH_COUNT, extractDailyGraphData, graphResponseVersion, graphUrl, matchCandidateTrainNumbers } from './daily-graphs.js';
import STATION_GRAPH_LINES from './station-graph-map.json' with { type: 'json' };
import { POINT_TRAIN_EDGE_MINUTES, ownPieces, readWorkTrainPieces, untimedWindow, workTrainsPassing } from './point-trains.js';
import LOCATIONS from '../public/locations.json' with { type: 'json' };
import { nearestFeatures } from './nearest-locations.js';
import { ENTUR_ET_DATASETS, ENTUR_ET_URL, applyEnturActuals, combineArchives, enturActuals, mergeSiriSnapshot, siriArchiveKey, siriEtFares } from './siri-archive.js';
import { filterEstimatedTimetableByTrains, filterEstimatedTimetableXml, filterProductionTimetableXml } from './pt-filter.js';
import { archiveStore, fareTouches } from './archive-store.js';
import { LIVE_HOST, LiveFeeds, filterTogkartPayload } from './live-feeds.js';
import { PT_SNAPSHOT_MAX_AGE_MS, addDays as addPtDays, ptSnapshotDateForWindow, ptSnapshotFetchedAt, readPtSnapshot, storePtSnapshot } from './pt-snapshot.js';

const SIRI = 'https://siri.banenor.no/jbv';
const ENTUR = 'https://api.entur.io/geocoder/v1/reverse';
// Bane NOR moved Togkart's API in December 2026; the old geodataonline host only answers 503.
const TOGKART = 'https://togkartapi.banenor.cloudgis.no/api/fares/getongoing';
const GRAPH_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const GRAPH_CACHE_SECONDS = 31 * 24 * 60 * 60;
const MAX_WORK_GRAPH_BYTES = 350 * 1024;
const GRAPH_PARSER_VERSION = 'v9';
// Raised when the reading of train lines improves without a new parser
// version: the scheduled job reads today's and later graphs again, while the
// stored readings of days gone by stay (Bane NOR may no longer have them).
// 2: a number changes where the minutes are written (52748 into 52749 at Røros).
// 3: times are the minute the line falls in, not the nearest (Røros 13:30).
// 4: a part of a split graph follows lines across its edges (13715 to Drammen).
// 5: number changes at large stations and turns, lines broken between close rows joined.
// 6: on sparse sheets the line offset in points and the written minutes give the time.
const GRAPH_PATH_REVISION = 6;
const TRANSIENT_UPSTREAM_STATUSES = new Set([502, 503, 504]);
const SECTION_STATION_CODES = LOCATIONS.filter(location=>location.kind==='Stasjon').map(location=>location.code);
const SPLIT_GRAPH_LINES = new Set([7,23,24,25]);
const TOGKART_ARCHIVE_VERSION = 'v1';
const OSLO_DATE = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo',year:'numeric',month:'2-digit',day:'2-digit'});
const VALID_LOCATION_CODES = new Set(LOCATIONS.map(location=>location.code));
const MAX_QUERY_DATE_DISTANCE_DAYS = 31;
const COMMON_SECURITY_HEADERS = {
  'Strict-Transport-Security':'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'strict-origin-when-cross-origin',
  'Permissions-Policy':'camera=(), microphone=(), payment=(), usb=()',
};

function validCalendarDate(value) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date=new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0,10)===value;
}

function dateWithinQueryWindow(value, now=new Date()) {
  if(!validCalendarDate(value)) return false;
  const today=OSLO_DATE.format(now);
  const distance=Math.round((Date.parse(`${value}T12:00:00Z`)-Date.parse(`${today}T12:00:00Z`))/86400000);
  return Math.abs(distance)<=MAX_QUERY_DATE_DISTANCE_DAYS;
}

function validLocationCode(value) {
  return VALID_LOCATION_CODES.has(String(value || '').toUpperCase());
}

function secureResponse(response) {
  const headers=new Headers(response.headers);
  for(const [name,value] of Object.entries(COMMON_SECURITY_HEADERS)) headers.set(name,value);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}

function upstreamHeaders(response, cacheControl, source, fallbackType) {
  const headers=new Headers();
  headers.set('Content-Type',response.headers.get('Content-Type') || fallbackType);
  headers.set('Cache-Control',response.ok?cacheControl:'no-store');
  headers.set('X-Togoversikt-Upstream',source);
  for(const name of ['ETag','Last-Modified']) {
    const value=response.headers.get(name);
    if(value) headers.set(name,value);
  }
  return headers;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function notifyNtfy(env, title, message, dedupeKey='generic', dedupeSeconds=60*60) {
  if(!env?.NTFY_TOPIC_URL) return false;
  const marker=`alert:v1:${String(dedupeKey).slice(0,300)}`;
  try {
    if(env.ROUTE_GRAPHS) {
      if(await env.ROUTE_GRAPHS.get(marker)) return false;
      await env.ROUTE_GRAPHS.put(marker,'1',{expirationTtl:dedupeSeconds});
    }
    const headers={Title:title,Priority:'high',Tags:'warning,train'};
    if(env.NTFY_TOKEN) headers.Authorization=`Bearer ${env.NTFY_TOKEN}`;
    const response=await fetch(env.NTFY_TOPIC_URL,{method:'POST',headers,body:String(message).slice(0,3500),signal:AbortSignal.timeout(5000)});
    if(!response.ok) throw new Error(`ntfy svarte ${response.status}`);
    return true;
  } catch(error) {
    console.error(JSON.stringify({event:'ntfy_error',error:errorMessage(error)}));
    return false;
  }
}

async function enforceRateLimit(request, env) {
  if(!env?.EXPENSIVE_RATE_LIMITER) return null;
  const url=new URL(request.url);
  if(!['/api/daily-graphs','/api/daily-graph-train','/api/daily-graph-trains','/api/daily-graph-find','/api/daily-graph-pdf','/api/pt','/api/client-error'].includes(url.pathname)) return null;
  const actor=request.headers.get('CF-Connecting-IP') || 'anonymous';
  const {success}=await env.EXPENSIVE_RATE_LIMITER.limit({key:`${actor}:${url.pathname}`});
  return success?null:Response.json({detail:'For mange forespørsler. Prøv igjen om litt.'},{status:429,headers:{'Retry-After':'60'}});
}

function graphParts(line) {
  return Number(line)===6?12:SPLIT_GRAPH_LINES.has(Number(line))?2:1;
}

// The days further ahead, parsed before anyone opens them: a board a week
// ahead otherwise waits for each graph part to be parsed on request. Bane NOR
// has the graphs 14 days ahead; they seldom change, so a few checks a day do.
function graphDaysAhead(at) {
  const minute=at.getUTCMinutes(), turn=at.getUTCHours()*2+(minute>=30?1:0);
  if(minute===11 || minute===41) return 3+turn%5;
  if(minute===26 || minute===56) return 8+turn%7;
  return null;
}

function addDateDays(date,days) {
  const value=new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate()+days);
  return value.toISOString().slice(0,10);
}

function copyParams(source, target, allowed) {
  for (const key of allowed) {
    for (const value of source.getAll(key)) target.append(key, value);
  }
}

async function fetchUpstream(url, options) {
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(url, {...options,signal:options?.signal || AbortSignal.timeout(15000)});
    if (!TRANSIENT_UPSTREAM_STATUSES.has(response.status) || attempt === 1) return response;
    await response.body?.cancel();
  }
  return response;
}

async function proxyXml(request, upstreamBase, allowed, ttl, timeout=15000) {
  const incoming = new URL(request.url);
  const upstream = new URL(upstreamBase);
  copyParams(incoming.searchParams, upstream.searchParams, allowed);
  const response = await fetchUpstream(upstream.toString(), {
    signal: AbortSignal.timeout(timeout),
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': ttl, '300-599': 0 } },
    headers: { 'User-Agent': 'Togoversikt.no/1.0' },
  });
  const headers=upstreamHeaders(response,`public, max-age=${ttl}`,'Bane NOR SIRI','application/xml; charset=utf-8');
  return new Response(response.body, { status: response.status, headers });
}

// Stop Monitoring is asked per station, so it cannot be held ready like ET.
// An answer is fresh for 30 seconds as before; up to 90 seconds old, the same
// station is answered at once from the cache and fetched again in the
// background (the board asks again every 30 seconds while it is open).
const SM_FRESH_SECONDS=30, SM_REVALIDATE_SECONDS=90;
// The board then takes the station's calls from ET instead, or from Entur.
const SM_TIMEOUT_MS=7000;
async function proxyStopMonitoring(request, ctx) {
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const key=new Request(new URL(request.url).toString(),{method:'GET'});
  const fetchFresh=async()=>{
    const response=await proxyXml(request,`${SIRI}/sm/stop-monitoring.xml`,[
      'MonitoringRef','StartTime','PreviewInterval','MaximumStopVisits','OperatorRef','DestinationRef',
    ],SM_FRESH_SECONDS,SM_TIMEOUT_MS);
    if(!cache || !response.ok) return response;
    const body=await response.arrayBuffer();
    const headers=new Headers(response.headers);
    headers.set('X-Togoversikt-Fetched',new Date(Date.now()).toISOString());
    const stored=new Headers(headers);
    stored.set('Cache-Control',`public, max-age=${SM_REVALIDATE_SECONDS}`);
    await cache.put(key,new Response(body,{status:200,headers:stored})).catch(()=>{});
    return new Response(body,{status:200,headers});
  };
  const cached=cache ? await cache.match(key).catch(()=>null) : null;
  const age=cached ? (Date.now()-Date.parse(cached.headers.get('X-Togoversikt-Fetched') || ''))/1000 : Infinity;
  if(!(age<=SM_REVALIDATE_SECONDS)) return fetchFresh();
  if(age>SM_FRESH_SECONDS) ctx?.waitUntil?.(fetchFresh().then(response=>response.body?.cancel()).catch(()=>{}));
  const headers=new Headers(cached.headers);
  headers.set('Cache-Control',`public, max-age=${SM_FRESH_SECONDS}`);
  headers.set('X-Togoversikt-Age',String(Math.round(age)));
  return new Response(cached.body,{status:200,headers});
}

function validateStopMonitoring(request) {
  const params=new URL(request.url).searchParams;
  const locationCode=String(params.get('MonitoringRef') || '').toUpperCase();
  if(!validLocationCode(locationCode)) return 'Ugyldig MonitoringRef';
  const maximum=Number(params.get('MaximumStopVisits') || 2000);
  if(!Number.isInteger(maximum) || maximum<1 || maximum>2000) return 'Ugyldig MaximumStopVisits';
  const preview=params.get('PreviewInterval') || '';
  const match=preview.match(/^PT(\d{1,4})M$/);
  if(!match || Number(match[1])<1 || Number(match[1])>2880) return 'Ugyldig PreviewInterval';
  const start=params.get('StartTime');
  if(start && (!Number.isFinite(Date.parse(start)) || !dateWithinQueryWindow(start.slice(0,10)))) return 'Ugyldig StartTime';
  for(const key of ['OperatorRef','DestinationRef']) {
    const value=params.get(key);
    if(value && !/^[A-ZÆØÅ0-9:_-]{1,40}$/u.test(value)) return `Ugyldig ${key}`;
  }
  return null;
}

async function proxyProductionTimetable(request, ctx, store) {
  const incoming=new URL(request.url), locationCode=String(incoming.searchParams.get('StopPointRef') || '').toUpperCase();
  const fullJourney=incoming.searchParams.get('IncludeFullJourney')==='true';
  // Without a place, only trains asked for by number: the train search.
  const byTrainOnly=!locationCode && /^\d{1,6}(,\d{1,6})*$/.test(incoming.searchParams.get('TrainNumbers') || '');
  if(!validLocationCode(locationCode) && !byTrainOnly) return Response.json({detail:'Mangler gyldig stedskode'},{status:400});
  const start=incoming.searchParams.get('ValidityPeriod.StartTime'), end=incoming.searchParams.get('ValidityPeriod.EndTime');
  const startMs=Date.parse(start || ''), endMs=Date.parse(end || '');
  if(!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs<=startMs || endMs-startMs>72*60*60*1000) {
    return Response.json({detail:'Ugyldig eller for lang gyldighetsperiode'},{status:400});
  }
  if(!dateWithinQueryWindow(String(start).slice(0,10)) || !dateWithinQueryWindow(String(end).slice(0,10))) {
    return Response.json({detail:'Gyldighetsperioden er utenfor tillatt datointervall'},{status:400});
  }
  const rawTrainNumbers=(incoming.searchParams.get('TrainNumbers') || '').split(',').map(value=>value.trim()).filter(Boolean);
  if(rawTrainNumbers.length>500 || rawTrainNumbers.some(value=>!/^\d{1,6}$/.test(value))) {
    return Response.json({detail:'Ugyldige tognumre'},{status:400});
  }
  const trainNumbers=[...new Set(rawTrainNumbers)];
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const cached=cache ? await cache.match(request) : null;
  if(cached) return cached;
  const snapshot=await productionTimetableSnapshot(store,start,end);
  const fromSnapshot=(snap,stale)=>{
    const headers={'Content-Type':'application/xml; charset=utf-8','Cache-Control':stale?'public, max-age=60':'public, max-age=600',
      'X-Togoversikt-Upstream':'Bane NOR SIRI PT','X-Togoversikt-Snapshot':snap.fetched_at};
    if(stale) headers['X-Togoversikt-Stale']=snap.fetched_at;
    return new Response(filterProductionTimetableXml(snap.xml,locationCode,trainNumbers,!fullJourney),{headers});
  };
  const store600=result=>{
    if(!cache) return;
    const stored=cache.put(request,result.clone());
    if(ctx?.waitUntil) ctx.waitUntil(stored); else return stored;
  };
  const fresh=snapshot?.fresh ? await snapshot.read() : null;
  if(fresh) {
    const result=fromSnapshot(fresh,false);
    await store600(result);
    return result;
  }
  const upstream=new URL(`${SIRI}/pt/production-timetable.xml`);
  copyParams(incoming.searchParams,upstream.searchParams,['ValidityPeriod.StartTime','ValidityPeriod.EndTime']);
  // The production timetable for the whole network is about 15 MB and can take
  // well over 15 seconds to download when Bane NOR is busy. With an older
  // snapshot to fall back on, the user does not wait that long.
  let response, failure;
  // After a failed answer, Bane NOR is left alone for two minutes, so every
  // board in that time does not wait for it again.
  const downKey=new Request('https://togoversikt.no/__bane-nor-pt-down');
  const knownDown=cache ? await cache.match(downKey).catch(()=>null) : null;
  if(knownDown) failure=new Error('Bane NOR PT svarer ikke');
  else try {
    response=await fetchUpstream(upstream.toString(),{
      cf:{cacheEverything:true,cacheTtl:600},headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(snapshot?15000:45000)
    });
  } catch(error) { failure=error; }
  const xml=response ? await response.text() : '';
  // Only a real failure marks Bane NOR as down; an empty answer can be right
  // for a date Bane NOR has not published yet.
  if(!knownDown && cache && (failure || !response?.ok)) {
    const marked=cache.put(downKey,new Response('1',{headers:{'Cache-Control':'public, max-age=120'}})).catch(()=>{});
    if(ctx?.waitUntil) ctx.waitUntil(marked); else await marked;
  }
  if(response?.ok && xml.includes('<DatedVehicleJourney>')) {
    const result=new Response(filterProductionTimetableXml(xml,locationCode,trainNumbers,!fullJourney),{
      status:200,headers:upstreamHeaders(response,'public, max-age=600','Bane NOR SIRI PT','application/xml; charset=utf-8')
    });
    await store600(result);
    return result;
  }
  // Bane NOR is down or answered without a timetable: an older snapshot of
  // the same day is far better than nothing.
  const stale=snapshot ? await snapshot.read() : null;
  if(stale) return fromSnapshot(stale,true);
  if(failure) throw failure;
  if(response.ok) {
    const result=new Response(filterProductionTimetableXml(xml,locationCode,trainNumbers,!fullJourney),{
      status:200,headers:upstreamHeaders(response,'public, max-age=600','Bane NOR SIRI PT','application/xml; charset=utf-8')
    });
    await store600(result);
    return result;
  }
  return new Response(xml,{status:response.status,
    headers:upstreamHeaders(response,'no-store','Bane NOR SIRI PT','application/xml; charset=utf-8')});
}

// The scheduled job keeps today's and tomorrow's timetable in KV. Any other
// window, a missing or old snapshot, or a KV error falls through to Bane NOR.
async function productionTimetableSnapshot(store, start, end, now=new Date()) {
  const date=ptSnapshotDateForWindow(start,end);
  if(!date || !store) return null;
  const today=OSLO_DATE.format(now);
  // Yesterday's last snapshot is its final timetable: the day is over, so any
  // age will do, and Bane NOR is slow to answer for a past day.
  const maxAge=date===today?PT_SNAPSHOT_MAX_AGE_MS.today:date===addPtDays(today,1)?PT_SNAPSHOT_MAX_AGE_MS.tomorrow:
    date===addPtDays(today,-1)?Number.POSITIVE_INFINITY:null;
  if(maxAge==null) return null;
  // A snapshot too old to answer with is still kept as a fallback for when
  // Bane NOR does not answer; it is only read if it is needed.
  try {
    const fetchedAt=await ptSnapshotFetchedAt(store,date);
    if(fetchedAt==null) return null;
    const read=()=>readPtSnapshot(store,date,Number.POSITIVE_INFINITY,now).catch(()=>null);
    return {fresh:now.getTime()-fetchedAt<=maxAge,read};
  }
  catch(error) {
    console.error(JSON.stringify({event:'pt_snapshot_read_error',date,error:errorMessage(error)}));
    return null;
  }
}

function fetchProductionTimetable(start, end) {
  const upstream=new URL(`${SIRI}/pt/production-timetable.xml`);
  upstream.searchParams.set('ValidityPeriod.StartTime',start);
  upstream.searchParams.set('ValidityPeriod.EndTime',end);
  return fetchUpstream(upstream.toString(),{headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(45000)});
}

// Bane NOR's whole ET and Togkart, held ready by the LiveFeeds Durable
// Object. Null when it is missing or fails: the caller then asks Bane NOR
// itself, as before. failure.upstream: it was Bane NOR that did not answer.
async function fromLiveFeeds(env, path, failure={}) {
  if(!env?.LIVE) return null;
  try {
    const stub=env.LIVE.get(env.LIVE.idFromName('bane-nor'),{locationHint:'weur'});
    const response=await stub.fetch(`https://${LIVE_HOST}${path}`);
    if(response.ok) return response;
    failure.upstream=true;
    await response.body?.cancel();
    console.warn(JSON.stringify({event:'live_feeds_failed',path,status:response.status}));
  } catch(error) {
    console.warn(JSON.stringify({event:'live_feeds_failed',path,error:errorMessage(error)}));
  }
  return null;
}
function liveHeaders(response, cacheControl, source) {
  const headers=new Headers({'Content-Type':response.headers.get('Content-Type'),'Cache-Control':cacheControl,'X-Togoversikt-Upstream':source});
  for(const name of ['X-Togoversikt-Fetched','X-Togoversikt-Age']) if(response.headers.get(name)) headers.set(name,response.headers.get(name));
  return headers;
}

// Null when Entur has no answer either; the caller then says what Bane NOR did.
async function enturFallback(locationCode, trainNumbers) {
  try {
    const xml=await enturTimetable({locationCode,trainNumbers});
    if(!xml) return null;
    console.warn(JSON.stringify({event:'entur_fallback',location:locationCode,trains:trainNumbers.length}));
    return new Response(xml,{headers:{'Content-Type':'application/xml; charset=utf-8','Cache-Control':'public, max-age=20','X-Togoversikt-Upstream':'Entur'}});
  } catch(error) {
    console.warn(JSON.stringify({event:'entur_fallback_failed',error:errorMessage(error)}));
    return null;
  }
}

async function proxyEstimatedTimetable(request, ctx, env) {
  const incoming=new URL(request.url), locationCode=String(incoming.searchParams.get('StopPointRef') || '').toUpperCase();
  if(locationCode && !validLocationCode(locationCode)) return Response.json({detail:'Ugyldig stedskode'},{status:400});
  const rawTrainNumbers=(incoming.searchParams.get('TrainNumbers') || '').split(',').map(value=>value.trim()).filter(Boolean);
  if(rawTrainNumbers.length>300 || rawTrainNumbers.some(value=>!/^\d{1,6}$/.test(value))) {
    return Response.json({detail:'Ugyldige tognumre'},{status:400});
  }
  const trainNumbers=[...new Set(rawTrainNumbers)];
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const cached=cache ? await cache.match(request) : null;
  if(cached) return cached;
  // The whole file, a station or some trains: from the data held ready.
  const failure={}, plain=[...incoming.searchParams.keys()].every(key=>key==='StopPointRef' || key==='TrainNumbers');
  const live=plain ? await fromLiveFeeds(env,`/et?${new URLSearchParams({
    ...(locationCode?{StopPointRef:locationCode}:{}),...(trainNumbers.length?{TrainNumbers:trainNumbers.join(',')}:{})})}`,failure) : null;
  if(live) {
    const result=new Response(live.body,{status:200,headers:liveHeaders(live,'public, max-age=15','Bane NOR SIRI ET')});
    if(cache) {
      const stored=cache.put(request,result.clone());
      if(ctx?.waitUntil) ctx.waitUntil(stored); else await stored;
      await rememberForFallback(request,ctx,result);
    }
    return result;
  }
  // Bane NOR has just been asked in vain: Entur has the passenger trains.
  if(failure.upstream) {
    const entur=await enturFallback(locationCode,trainNumbers);
    if(entur) return entur;
  }
  const upstream=new URL(`${SIRI}/et/EstimatedTimetable.xml`);
  copyParams(incoming.searchParams,upstream.searchParams,[
    'PreviewInterval','OperatorRef','ServiceFeatureRef',
    'Lines.LineDirection.LineRef','Lines.LineDirection.DirectionRef',
  ]);
  let response, xml;
  try {
    response=await fetchUpstream(upstream.toString(),{signal:AbortSignal.timeout(9000),
      cf:{cacheEverything:true,cacheTtlByStatus:{'200-299':30,'300-599':0}},headers:{'User-Agent':'Togoversikt.no/1.0'}
    });
    xml=await response.text();
  } catch(error) {
    const entur=plain ? await enturFallback(locationCode,trainNumbers) : null;
    if(entur) return entur;
    throw error;
  }
  if(!response.ok && plain) {
    const entur=await enturFallback(locationCode,trainNumbers);
    if(entur) return entur;
  }
  const filteredXml=!response.ok ? xml : trainNumbers.length ? filterEstimatedTimetableByTrains(xml,trainNumbers) :
    locationCode ? filterEstimatedTimetableXml(xml,locationCode) : xml;
  const result=new Response(filteredXml,{
    status:response.status,headers:upstreamHeaders(response,'public, max-age=30','Bane NOR SIRI ET','application/xml; charset=utf-8')
  });
  if(cache && response.ok) {
    const stored=cache.put(request,result.clone());
    if(ctx?.waitUntil) ctx.waitUntil(stored); else await stored;
    await rememberForFallback(request,ctx,result);
  }
  return result;
}


async function proxyTogkart(request, env) {
  const incoming=new URL(request.url);
  const locationCode=String(incoming.searchParams.get('location') || '').toUpperCase();
  // A train looked up by its number: only that train, wherever it runs.
  // Or some trains at once (up to 60), for the trains a board has from the
  // graphs only.
  const trainNo=String(incoming.searchParams.get('train') || incoming.searchParams.get('trains') || '');
  if(!validLocationCode(locationCode) && !/^\d{1,6}(,\d{1,6}){0,59}$/.test(trainNo)) return Response.json({detail:'Mangler gyldig stedskode'},{status:400});
  const live=await fromLiveFeeds(env,`/togkart?${new URLSearchParams(validLocationCode(locationCode)?{location:locationCode}:{train:trainNo})}`);
  if(live) return new Response(live.body,{status:200,headers:liveHeaders(live,'public, max-age=15','Bane NOR Togkart')});
  const upstream = new URL(TOGKART);
  const bucket = Math.floor(Date.now() / 30000) * 30 + 60;
  upstream.searchParams.set('timestamp', String(bucket));
  const response = await fetchUpstream(upstream.toString(), {
    signal: AbortSignal.timeout(8000),
    cf: { cacheEverything: true, cacheTtl: 20 },
    headers: { 'User-Agent': 'Togoversikt.no/1.0' },
  });
  if(!response.ok) {
    return new Response(response.body,{status:response.status,headers:upstreamHeaders(response,'public, max-age=20','Bane NOR Togkart','application/json; charset=utf-8')});
  }
  const payload=filterTogkartPayload(await response.json(),validLocationCode(locationCode)?locationCode:'',trainNo);
  return Response.json(payload,{headers:{'Cache-Control':'public, max-age=20','X-Togoversikt-Upstream':'Bane NOR Togkart'}});
}

function archiveKey(date) {
  return `togkart-archive:${TOGKART_ARCHIVE_VERSION}:${date}`;
}

function archiveStoreFor(env) {
  return archiveStore({kv:env?.ROUTE_GRAPHS || null,db:env?.ARCHIVE || null,
    kvKey:{togkart:archiveKey,siri:siriArchiveKey},kvExpiration:retentionExpiration});
}

function retentionExpiration(date) {
  return Math.floor((Date.parse(`${date}T00:00:00Z`)+(31*24*60*60*1000))/1000);
}

function storedDateFromKey(name) {
  const match=String(name).match(/(\d{4}-\d{2}-\d{2})/);
  return match?.[1] && validCalendarDate(match[1])?match[1]:null;
}

export async function maintainKvRetention(store, now=new Date(), maxChanges=Infinity) {
  if(!store || typeof store.list!=='function') return {scanned:0,deleted:0,migrated:0};
  let scanned=0, deleted=0, migrated=0;
  for(const prefix of ['daily-graph:','togkart-archive:','siri-archive:']) {
    let cursor;
    do {
      const page=await store.list({prefix,cursor,limit:1000});
      for(const item of page.keys || []) {
        scanned++;
        const date=storedDateFromKey(item.name);
        const obsoleteParser=prefix==='daily-graph:' && !item.name.startsWith(`daily-graph:${GRAPH_PARSER_VERSION}:`);
        const expiration=date?retentionExpiration(date):0;
        if(deleted+migrated>=maxChanges) return {scanned,deleted,migrated,partial:true};
        if(obsoleteParser || !date || expiration*1000<=now.getTime()) {
          await store.delete(item.name);
          deleted++;
        } else if(!item.expiration) {
          const value=await store.get(item.name);
          if(value!=null) {
            await store.put(item.name,value,{expiration});
            migrated++;
          }
        }
      }
      cursor=page.list_complete?undefined:page.cursor;
    } while(cursor);
  }
  return {scanned,deleted,migrated};
}

function osloDateFromEpoch(value) {
  const date=new Date(Number(value)*1000);
  return Number.isNaN(date.getTime())?null:OSLO_DATE.format(date);
}

function fareTouchesDate(fare,date) {
  return (fare?.stops || []).some(stop=>['sta','std','eta','etd','ata','atd']
    .some(field=>osloDateFromEpoch(stop?.[field])===date));
}

function fareResolved(fare) {
  const stops=fare?.stops || [], last=stops.at(-1);
  if(!last) return false;
  const cancelled=last.cancel && String(last.cancel).toUpperCase()!=='N';
  return Boolean(last.ata || cancelled || (Number.isInteger(Number(fare.stopindex)) && Number(fare.stopindex)>=stops.length-1));
}

function compactFare(fare) {
  const fields=['train_no','train_id','origin','destination','stopindex','line_no','company','company_name','train_type','train_kind'];
  const compact=Object.fromEntries(fields.filter(field=>fare?.[field]!=null).map(field=>[field,fare[field]]));
  compact.stops=(fare?.stops || []).map(stop=>{
    const stopFields=['city','planned_track','track','cancel','sta','std','eta','etd','ata','atd','activity'];
    return Object.fromEntries(stopFields.filter(field=>stop?.[field]!=null).map(field=>[field,stop[field]]));
  });
  return compact;
}

export async function archiveTogkart(scheduledAt, store, db=null) {
  if(!store && !db) return {dates:[],fares:0};
  const archive=archiveStoreFor({ROUTE_GRAPHS:store,ARCHIVE:db});
  const today=OSLO_DATE.format(scheduledAt), yesterday=addDateDays(today,-1);
  const upstream=new URL(TOGKART);
  upstream.searchParams.set('timestamp',String(Math.floor(scheduledAt.getTime()/30000)*30+60));
  const response=await fetchUpstream(upstream.toString(),{headers:{'User-Agent':'Togoversikt.no/1.0'}});
  if(!response.ok) throw new Error(`Togkart svarte ${response.status}`);
  const payload=await response.json(), incoming=(payload?.Fares || []).map(compactFare);
  const results=[];
  for(const date of [yesterday,today]) {
    const {archive:existing,stored}=await archive.load('togkart',date);
    if(existing?.complete) { results.push({date,complete:true,fares:existing.Fares?.length || 0}); continue; }
    const fares=new Map((existing?.Fares || []).map(fare=>[String(fare.train_id || `${fare.train_no}:${fare.origin_time || ''}`),fare]));
    for(const fare of incoming.filter(item=>fareTouchesDate(item,date))) {
      fares.set(String(fare.train_id || `${fare.train_no}:${fare.origin_time || ''}`),fare);
    }
    const merged=[...fares.values()], complete=date<today && merged.length>0 && merged.every(fareResolved);
    const written=await archive.save('togkart',date,{date,Fares:merged,archived_at:scheduledAt.toISOString(),complete},stored);
    results.push({date,complete,fares:merged.length,written});
  }
  return {dates:results,fares:incoming.length};
}

// Reads SIRI ET for the whole network and adds it to the archives of
// yesterday and today. Journeys that have arrived leave the feed soon after,
// so this runs every few minutes. Actual times Bane NOR's feed never shows,
// above all the arrival at the last stop, are then filled in from Entur.
export async function archiveSiri(scheduledAt, store, db=null) {
  if(!store && !db) return {dates:[],journeys:0};
  const archive=archiveStoreFor({ROUTE_GRAPHS:store,ARCHIVE:db});
  const today=OSLO_DATE.format(scheduledAt), yesterday=addDateDays(today,-1);
  const dates=[yesterday,today], archives=new Map(), stored=new Map();
  const [siri,entur]=await Promise.all([
    (async()=>{
      const response=await fetchUpstream(`${SIRI}/et/EstimatedTimetable.xml`,{
        cf:{cacheEverything:true,cacheTtl:30},headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(45000)
      });
      if(!response.ok) throw new Error(`SIRI ET svarte ${response.status}`);
      return siriEtFares(await response.text());
    })().then(fares=>({fares}),error=>({error})),
    fetchEnturActuals(),
    Promise.all(dates.map(async date=>{
      const loaded=await archive.load('siri',date);
      if(loaded.archive?.Fares) archives.set(date,loaded.archive);
      stored.set(date,loaded.stored);
    })),
  ]);
  const changed=siri.fares ? mergeSiriSnapshot(archives,siri.fares,dates,osloDateFromEpoch,scheduledAt.toISOString()) : new Map();
  const current=new Map([...archives,...changed]);
  const supplement=applyEnturActuals(current,entur.journeys);
  for(const [date,archive] of supplement.changed) changed.set(date,{...archive,archived_at:scheduledAt.toISOString()});
  for(const [date,day] of changed) await archive.save('siri',date,day,stored.get(date));
  if(siri.error) throw siri.error;
  const result={dates:dates.map(date=>({date,journeys:(changed.get(date) || archives.get(date))?.Fares?.length || 0,updated:changed.has(date)})),
    journeys:siri.fares.length,entur_journeys:entur.journeys.length,entur_filled:supplement.filled};
  if(entur.errors.length) result.entur_errors=entur.errors;
  return result;
}

// Entur sends only what changed since the last request with the same
// requestorId, so each round downloads little. A dataset that fails is
// skipped; the next round gets its changes.
async function fetchEnturActuals() {
  const journeys=[], errors=[];
  for(const dataset of ENTUR_ET_DATASETS) {
    try {
      const url=new URL(ENTUR_ET_URL);
      url.searchParams.set('datasetId',dataset);
      url.searchParams.set('requestorId',`togoversikt-arkiv-${dataset.toLowerCase()}`);
      const response=await fetchUpstream(url.toString(),{headers:{'ET-Client-Name':'togoversikt-arkiv','User-Agent':'Togoversikt.no/1.0'},
        signal:AbortSignal.timeout(30000)});
      if(!response.ok) { await response.body?.cancel(); throw new Error(`svarte ${response.status}`); }
      journeys.push(...enturActuals(await response.text()));
    } catch(error) {
      errors.push(`${dataset}: ${errorMessage(error)}`);
    }
  }
  return {journeys,errors};
}

// How many SIRI archive rounds in a row have failed, this one included. Only
// failures are written, so a successful round costs nothing: a failure more
// than one round after the last one starts a new count.
const SIRI_ALERT_AFTER_FAILURES=2;
const SIRI_FAILURE_KEY='cron-status:siri-failures';
// A single slow answer from Bane NOR is common and harmless; only a run of
// failed requests on the same endpoint within a few minutes is worth an alert.
const REQUEST_ALERT_AFTER_FAILURES=3;
const REQUEST_FAILURE_WINDOW_MS=10*60*1000;
async function requestFailureStreak(store, path, now=new Date()) {
  if(!store) return REQUEST_ALERT_AFTER_FAILURES;
  const key=`cron-status:request-failures:${path}`;
  try {
    const previous=await store.get(key,'json');
    const since=previous ? now.getTime()-Date.parse(previous.first) : Infinity;
    const next=since>=0 && since<=REQUEST_FAILURE_WINDOW_MS
      ? {count:Number(previous.count || 0)+1,first:previous.first}
      : {count:1,first:now.toISOString()};
    await store.put(key,JSON.stringify(next),{expirationTtl:60*60});
    return next.count;
  } catch {
    return REQUEST_ALERT_AFTER_FAILURES;
  }
}

async function alertOnRepeatedRequestFailure(env, path, message) {
  const count=await requestFailureStreak(env?.ROUTE_GRAPHS,path);
  if(count<REQUEST_ALERT_AFTER_FAILURES) return false;
  return notifyNtfy(env,'Togoversikt: API-feil',`${path}: ${message} (${count} feil på ${REQUEST_FAILURE_WINDOW_MS/60000} minutter)`,`request:${path}`);
}

// When Bane NOR does not answer, give the user the last good answer for the
// same request if it is at most five minutes old, rather than an error.
const STALE_FALLBACK_SECONDS=300;
function staleCacheKey(request) {
  const url=new URL(request.url);
  url.searchParams.set('__stale','1');
  return new Request(url.toString(),{method:'GET'});
}

// Called only right after a fresh answer from Bane NOR, not for answers
// already served from the cache, so the copy is not rewritten on every hit.
function rememberForFallback(request, ctx, response) {
  const cache=typeof caches!=='undefined' ? caches.default : null;
  if(!cache || !response.ok) return;
  const copy=response.clone(), headers=new Headers(copy.headers);
  headers.set('Cache-Control',`public, max-age=${STALE_FALLBACK_SECONDS}`);
  headers.set('X-Togoversikt-Fetched',new Date().toISOString());
  const stored=cache.put(staleCacheKey(request),new Response(copy.body,{status:200,headers})).catch(()=>{});
  if(ctx?.waitUntil) ctx.waitUntil(stored); else return stored;
}

async function withStaleFallback(request, ctx, produce) {
  const cache=typeof caches!=='undefined' ? caches.default : null;
  let response, failure;
  try { response=await produce(); } catch(error) { failure=error; }
  if(response && response.status<500) return response;
  const stale=cache ? await cache.match(staleCacheKey(request)).catch(()=>null) : null;
  if(stale) {
    const headers=new Headers(stale.headers);
    headers.set('Cache-Control','no-store');
    headers.set('X-Togoversikt-Stale',headers.get('X-Togoversikt-Fetched') || '1');
    console.warn(JSON.stringify({event:'stale_fallback',path:new URL(request.url).pathname,
      error:failure?errorMessage(failure):`status ${response?.status}`}));
    return new Response(stale.body,{status:200,headers});
  }
  if(failure) throw failure;
  return response;
}

async function siriFailureStreak(store, scheduledAt) {
  if(!store) return SIRI_ALERT_AFTER_FAILURES;
  try {
    const previous=await store.get(SIRI_FAILURE_KEY,'json');
    const since=previous ? scheduledAt.getTime()-Date.parse(previous.at) : Infinity;
    const count=since>0 && since<=4*60*1000 ? Number(previous.count || 0)+1 : 1;
    await store.put(SIRI_FAILURE_KEY,JSON.stringify({count,at:scheduledAt.toISOString()}),{expirationTtl:60*60});
    return count;
  } catch {
    return SIRI_ALERT_AFTER_FAILURES;
  }
}

// When the Togkart archive started failing, so the alert can say how long
// Togkart has been gone. An outage of a day or more is rarely Bane NOR having
// a bad day: in December 2026 they moved the API to a new address and the old
// one answered 503 for good. The start is written once per outage and removed
// on the first round that works again.
const TOGKART_OUTAGE_KEY='cron-status:togkart-outage';
const TOGKART_MOVED_AFTER_MS=24*60*60*1000;
const OSLO_DAY_TIME=new Intl.DateTimeFormat('nb-NO',{timeZone:'Europe/Oslo',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
async function togkartOutageSince(store, scheduledAt) {
  if(!store) return scheduledAt;
  try {
    const previous=await store.get(TOGKART_OUTAGE_KEY,'json');
    const since=Date.parse(previous?.since || '');
    if(Number.isFinite(since) && since<=scheduledAt.getTime()) return new Date(since);
    await store.put(TOGKART_OUTAGE_KEY,JSON.stringify({since:scheduledAt.toISOString()}),{expirationTtl:60*24*60*60});
  } catch {}
  return scheduledAt;
}
async function clearTogkartOutage(store) {
  if(!store || typeof store.delete!=='function') return;
  try { if(await store.get(TOGKART_OUTAGE_KEY)) await store.delete(TOGKART_OUTAGE_KEY); } catch {}
}
export function togkartOutageAlert(error, since, now) {
  const lasted=now.getTime()-since.getTime(), from=OSLO_DAY_TIME.format(since);
  if(lasted<TOGKART_MOVED_AFTER_MS) return {title:null,message:`Togkart-arkiv: ${error} (feilet første gang ${from})`};
  const days=Math.floor(lasted/TOGKART_MOVED_AFTER_MS);
  return {title:`Togoversikt: Togkart nede i ${days} døgn`,
    message:`Togkart-arkiv: ${error} (har feilet uten stopp siden ${from})\n`
      +'Så lenge er sjelden et kort brudd hos Bane NOR. Kanskje har de flyttet API-et: '
      +'se hvilken VITE_API_ROOT togkart.banenor.no bruker, og oppdater TOGKART i src/index.js.'};
}

// What actually happened on a date: the Togkart archive and the SIRI archive
// combined, one journey per train.
async function togkartArchive(request, env, ctx) {
  const params=new URL(request.url).searchParams;
  const date=params.get('date') || '';
  if(!validCalendarDate(date)) return Response.json({detail:'Ugyldig dato'},{status:400});
  // A few trains only, for a train that has left the live Togkart: the whole
  // day is hundreds of kilobytes.
  const trainsParam=params.get('trains');
  if(trainsParam!=null && !/^\d{1,6}(,\d{1,6}){0,59}$/.test(trainsParam)) return Response.json({detail:'Ugyldige tognummer'},{status:400});
  const trains=trainsParam==null?null:new Set(trainsParam.split(','));
  // The trains that call at one place, for a board.
  const location=trains ? '' : String(params.get('location') || '').toUpperCase();
  if(location && !validLocationCode(location)) return Response.json({detail:'Mangler gyldig stedskode'},{status:400});
  // A finished day never changes: its answers are kept in the cache.
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const settled=date<addDateDays(OSLO_DATE.format(new Date()),-1);
  const cacheKey=new Request(`https://togoversikt.no/__cache/archive/v2/${date}?${trains?`trains=${[...trains].join(',')}`:location?`location=${encodeURIComponent(location)}`:'all'}`);
  if(settled && cache) {
    const cached=await cache.match(cacheKey).catch(()=>null);
    if(cached) return cached;
  }
  const {togkart,siri,fareCount}=await archiveStoreFor(env).read(date,{trains,location});
  if(!togkart && !siri) return Response.json({detail:'Ingen arkiverte sanntidsdata for datoen'},{status:404});
  // Neither archive changes once the day before yesterday is over.
  const complete=Boolean(togkart?.complete) || settled;
  const archivedAt=[togkart?.archived_at,siri?.archived_at].filter(Boolean).sort().at(-1) || null;
  const fares=combineArchives(togkart,siri,osloDateFromEpoch);
  const selected=trains ? fares.filter(fare=>trains.has(String(fare?.train_no ?? ''))) : location ? fares.filter(fare=>fareTouches(fare,location)) : fares;
  // How many journeys the whole day has, so the page can tell a day the
  // archive covers only in part.
  const archive={date,Fares:selected,archived_at:archivedAt,complete,fare_count:fareCount ?? fares.length};
  const response=Response.json(archive,{headers:{'Cache-Control':complete?'public, max-age=86400':'public, max-age=60'}});
  if(settled && cache) {
    const stored=cache.put(cacheKey,response.clone()).catch(()=>{});
    if(ctx?.waitUntil) ctx.waitUntil(stored); else await stored;
  }
  return response;
}

// The dates the archives hold, so the start page can say how many days back
// actual times go. Cached for an hour: it only grows once a day.
async function archiveDays(env, ctx) {
  const store=env?.ROUTE_GRAPHS;
  if((!store || typeof store.list!=='function') && !env?.ARCHIVE) return Response.json({dates:[]},{headers:{'Cache-Control':'public, max-age=300'}});
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const cacheKey=new Request('https://togoversikt.no/__cache/archive-days');
  const cached=cache ? await cache.match(cacheKey) : null;
  if(cached) return cached;
  const dates=new Set();
  try { for(const date of await archiveStoreFor(env).dates()) dates.add(date); }
  catch(error) { console.warn(JSON.stringify({event:'archive_d1_days_failed',error:errorMessage(error)})); }
  for(const prefix of typeof store?.list==='function' ? ['togkart-archive:','siri-archive:'] : []) {
    let cursor;
    do {
      const page=await store.list({prefix,cursor,limit:1000});
      for(const item of page.keys || []) {
        const date=storedDateFromKey(item.name);
        if(date) dates.add(date);
      }
      cursor=page.list_complete?undefined:page.cursor;
    } while(cursor);
  }
  const response=Response.json({dates:[...dates].sort()},{headers:{'Cache-Control':'public, max-age=3600'}});
  if(cache) {
    const pending=cache.put(cacheKey,response.clone());
    if(ctx?.waitUntil) ctx.waitUntil(pending); else await pending;
  }
  return response;
}

async function graphContentHash(data) {
  const digest=await crypto.subtle.digest('SHA-256',data);
  return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
}

async function storeGraphResult(cache, cacheKey, store, storeKey, data, ctx, persist=false) {
  if(cache) {
    const response=Response.json(data,{headers:{'Cache-Control':`public, max-age=${GRAPH_CACHE_SECONDS}`}});
    const pending=cache.put(cacheKey,response);
    if(ctx?.waitUntil) ctx.waitUntil(pending); else await pending;
  }
  if(persist && store) await store.put(storeKey,JSON.stringify(data),{expiration:retentionExpiration(data.date)});
}

async function dailyGraphLine(date, line, ctx, store, part=1, parts=1, forceCheck=false, useCache=true, parseBudget=null) {
  // The scheduled job skips the edge cache: it is local to one data centre and
  // each cache call counts against the per-invocation subrequest limit.
  const cache=useCache && typeof caches!=='undefined' ? caches.default : null;
  const partKey=parts>1?`:${part}-of-${parts}`:'';
  const cacheKey=new Request(`https://togoversikt.no/__cache/daily-graphs/${GRAPH_PARSER_VERSION}/${date}/${line}${partKey}`);
  const storeKey=`daily-graph:${GRAPH_PARSER_VERSION}:${date}:${line}${partKey}`;
  const cachedResponse=cache ? await cache.match(cacheKey) : null;
  let cached=cachedResponse ? await cachedResponse.json() : null;
  if(!cached && store) {
    cached=await store.get(storeKey,'json');
    if(cached) await storeGraphResult(cache,cacheKey,null,storeKey,cached,ctx);
  }
  const checkedAt=Date.parse(cached?.checked_at || '');
  if(!forceCheck && cached && Array.isArray(cached.possible_work_trains) && Array.isArray(cached.operational_sections) && Number.isFinite(checkedAt) && Date.now()-checkedAt<GRAPH_CHECK_INTERVAL_MS) return cached;

  if(cached && Array.isArray(cached.possible_work_trains) && Array.isArray(cached.operational_sections)) {
    try {
      // The parts of a split graph share one PDF: within a round of the
      // scheduled job they share one HEAD request too.
      const url=graphUrl(date,line);
      const request=()=>fetch(url,{
        method:'HEAD',cf:{cacheEverything:true,cacheTtl:120},headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(10000)
      });
      const heads=parseBudget?.heads;
      if(heads && !heads.has(url)) heads.set(url,request());
      const head=heads ? await heads.get(url) : await request();
      if(!head.ok) {
        // The last parsed version stays in use, but the round reports that
        // Bane NOR did not answer, so a lasting block gives an alert.
        parseBudget?.unchecked?.push({line,part,error:`Bane NOR svarte ${head.status}`});
        return cached;
      }
      const remoteVersion=graphResponseVersion(head.headers);
      const readAgain=(cached.path_revision || 1)<GRAPH_PATH_REVISION && date>=OSLO_DATE.format(new Date());
      if(remoteVersion && remoteVersion===cached.remote_version && !readAgain) {
        const unchanged={...cached,checked_at:new Date().toISOString()};
        await storeGraphResult(cache,cacheKey,null,storeKey,unchanged,ctx);
        return unchanged;
      }
    } catch(error) {
      parseBudget?.unchecked?.push({line,part,error:errorMessage(error)});
      return cached;
    }
  }

  // Parsing a PDF costs up to about a second of CPU and much memory. The
  // scheduled job passes a budget: parts beyond it are parsed elsewhere.
  if(parseBudget) {
    if(parseBudget.remaining<=0) throw new Error('Utsatt: tolkes i en senere kjøring');
    parseBudget.remaining--;
  }
  const response=await fetch(graphUrl(date,line),{
    cf:{cacheEverything:true,cacheTtl:120},headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(20000)
  });
  if(!response.ok || !String(response.headers.get('Content-Type') || '').includes('application/pdf')) throw new Error(`Rutegraf ${line} svarte ${response.status}`);
  const pdf=await response.arrayBuffer();
  const contentHash=await graphContentHash(pdf);
  const remoteVersion=graphResponseVersion(response.headers);
  // A few unusually large graph sheets exceed the Worker's memory budget when
  // PDF drawing operators are expanded. Keep ordinary graph confirmation for
  // those sheets, but never let them take down results from the other lines.
  const parseTrainPaths=pdf.byteLength<=MAX_WORK_GRAPH_BYTES || parts>=12;
  const graphData=await extractDailyGraphData(pdf,date,line,Object.keys(STATION_GRAPH_LINES),parseTrainPaths,part,parts,SECTION_STATION_CODES);
  if(cached?.content_hash===contentHash) {
    const unchanged={...cached,possible_work_trains:graphData.possible_work_trains,
      operational_markers:graphData.operational_markers,operational_sections:graphData.operational_sections,
      remote_version:remoteVersion || cached.remote_version,checked_at:new Date().toISOString(),path_revision:GRAPH_PATH_REVISION};
    await storeGraphResult(cache,cacheKey,store,storeKey,unchanged,ctx,true);
    return unchanged;
  }
  const now=new Date().toISOString();
  const data={date,line,numbers:[...new Set(graphData.numbers)],possible_work_trains:graphData.possible_work_trains,
    operational_markers:graphData.operational_markers,operational_sections:graphData.operational_sections,
    source_time:now,checked_at:now,
    remote_version:remoteVersion,content_hash:contentHash,path_revision:GRAPH_PATH_REVISION};
  await storeGraphResult(cache,cacheKey,store,storeKey,data,ctx,true);
  return data;
}

function graphLinesForLocation(locationCode) {
  const configured=STATION_GRAPH_LINES[locationCode];
  return configured?.length ? configured : Array.from({length:DAILY_GRAPH_COUNT},(_,index)=>index+1);
}

async function dailyGraphNumbers(date, locationCode, ctx, store, requestedLine=null, part=1, parts=1) {
  const configuredLines=graphLinesForLocation(locationCode);
  const lines=requestedLine==null ? configuredLines : configuredLines.includes(requestedLine) ? [requestedLine] : [];
  const results=new Array(lines.length);
  let cursor=0;
  const workers=Array.from({length:Math.min(GRAPH_CONCURRENCY,lines.length)},async()=>{
    while(cursor<lines.length) {
      const index=cursor++;
      try { results[index]=await dailyGraphLine(date,lines[index],ctx,store,part,parts); } catch { results[index]=null; }
    }
  });
  await Promise.all(workers);
  return combineGraphResults(date,results.filter(Boolean),lines.length);
}

// Every graph part on the network, in a fixed order.
function allGraphTasks() {
  return Array.from({length:DAILY_GRAPH_COUNT},(_,index)=>index+1).flatMap(line=>{
    const parts=graphParts(line);
    return Array.from({length:parts},(_,index)=>({line,part:index+1,parts}));
  });
}

// A Worker invocation may have six connections waiting for an answer at a
// time; more are queued, and a queued request's timeout would already run.
const GRAPH_CONCURRENCY=6;
async function eachWithLimit(items, limit, work) {
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(cursor<items.length) { const index=cursor++; await work(items[index],index); }
  }));
}

// The Worker calls itself through this service binding host to parse graph
// parts in parallel: each call is its own invocation with its own CPU budget
// and memory, so a large sheet does not have to share them with the others.
// Requests from the internet can never carry this host name.
const GRAPH_PARSER_HOST='graph-parser.internal';

async function parseGraphPartElsewhere(parser, date, task) {
  const url=new URL(`https://${GRAPH_PARSER_HOST}/parse`);
  url.search=new URLSearchParams({date,line:String(task.line),part:String(task.part),parts:String(task.parts)}).toString();
  const response=await parser.fetch(url.toString(),{signal:AbortSignal.timeout(60000)});
  if(!response.ok) throw new Error(`Utsatt: tolking svarte ${response.status}`);
}

async function graphParserRequest(request, ctx, store) {
  const url=new URL(request.url);
  const date=url.searchParams.get('date') || '', line=Number(url.searchParams.get('line'));
  const part=Number(url.searchParams.get('part') || 1), parts=Number(url.searchParams.get('parts') || 1);
  if(url.pathname!=='/parse' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(line) || line<1 || line>DAILY_GRAPH_COUNT ||
    parts!==graphParts(line) || !Number.isInteger(part) || part<1 || part>parts) return Response.json({detail:'Ugyldig'},{status:400});
  try {
    await dailyGraphLine(date,line,ctx,store,part,parts,true,false,{remaining:1});
    return Response.json({ok:true});
  } catch(error) {
    return Response.json({detail:errorMessage(error)},{status:502});
  }
}

// Checks every graph part of a date in one invocation: a HEAD request per part
// tells whether Bane NOR has published a new version, and every changed part
// is then parsed at once, each in its own invocation through the parser
// binding. Without the binding (local development) a few are parsed here.
async function warmDailyGraphs(date, ctx, store, parser=null) {
  const tasks=allGraphTasks();
  let completed=0;
  const errors=[], toParse=[];
  const parseBudget={remaining:parser?0:4,heads:new Map(),unchecked:[]};
  const numbers=new Map();
  await eachWithLimit(tasks,GRAPH_CONCURRENCY,async task=>{
    try {
      const data=await dailyGraphLine(date,task.line,ctx,store,task.part,task.parts,true,false,parseBudget);
      if(Array.isArray(data?.numbers)) numbers.set(`${task.line}:${task.part}`,data.numbers.length);
      completed++;
    } catch(error) {
      // Én utilgjengelig graf skal ikke stoppe sjekken av de andre.
      const message=errorMessage(error);
      if(parser && message.startsWith('Utsatt')) toParse.push(task);
      else errors.push({line:task.line,part:task.part,error:message,deferred:message.startsWith('Utsatt')});
    }
  });
  await eachWithLimit(toParse,GRAPH_CONCURRENCY,async task=>{
    try { await parseGraphPartElsewhere(parser,date,task); completed++; }
    // A part that could not be parsed now stays pending for the next round.
    catch(error) { errors.push({line:task.line,part:task.part,error:errorMessage(error),deferred:true,parser_failed:true}); }
  });
  const order=new Map(tasks.map((task,index)=>[`${task.line}:${task.part}`,index]));
  errors.sort((a,b)=>order.get(`${a.line}:${a.part}`)-order.get(`${b.line}:${b.part}`));
  const deferred=errors.filter(error=>error.deferred).length;
  // A graph with no train numbers in any part has not been read right: every
  // graph has trains on it (69 to over 3000 numbers on 24 December 2026), so
  // Bane NOR has most likely changed the PDF. Only graphs read whole count.
  const lines=[...new Set(tasks.map(task=>task.line))];
  const emptyLines=lines.filter(line=>{
    const parts=tasks.filter(task=>task.line===line).map(task=>numbers.get(`${task.line}:${task.part}`));
    return parts.every(count=>count!=null) && parts.reduce((sum,count)=>sum+count,0)===0;
  });
  const unchecked=parseBudget.unchecked.sort((a,b)=>order.get(`${a.line}:${a.part}`)-order.get(`${b.line}:${b.part}`));
  return {attempted:tasks.length,completed,deferred,parsed_elsewhere:toParse.length,errors,unchecked,empty_lines:emptyLines};
}

// What a graph round found wrong that is not an outright failure: Bane NOR not
// answering the check (the last version stays in use), a graph read without
// a single train number, and parts the parser could not take. One round of it
// is often a passing hiccup; an alert comes when it lasts.
export function graphRoundTrouble(result) {
  const trouble=[];
  const lineList=items=>[...new Set(items.map(item=>item.line))].join(', ');
  const unchecked=result.unchecked || [];
  if(unchecked.length) trouble.push(`Bane NOR svarer ikke når rutegraf ${lineList(unchecked)} sjekkes (${unchecked[0].error}). Siden viser sist tolkede versjon.`);
  for(const line of result.empty_lines || []) trouble.push(`Rutegraf ${line} ble tolket uten et eneste tognummer. Bane NOR kan ha endret PDF-en.`);
  const parserFailed=(result.errors || []).filter(error=>error.parser_failed);
  if(parserFailed.length) trouble.push(`Tolkingen av ${parserFailed.length} rutegrafdeler feilet (rutegraf ${lineList(parserFailed)}: ${parserFailed[0].error}).`);
  return trouble;
}
// Rounds for one date come every third minute. How many in a row have had
// trouble, this one included; a clean round in between starts over.
const GRAPH_TROUBLE_ALERT_AFTER=3;
async function graphTroubleStreak(store, key, scheduledAt) {
  if(!store) return GRAPH_TROUBLE_ALERT_AFTER;
  try {
    const previous=await store.get(key,'json');
    const since=previous ? scheduledAt.getTime()-Date.parse(previous.at) : Infinity;
    const count=since>0 && since<=4*60*1000 ? Number(previous.count || 0)+1 : 1;
    await store.put(key,JSON.stringify({count,at:scheduledAt.toISOString()}),{expirationTtl:60*60});
    return count;
  } catch {
    return GRAPH_TROUBLE_ALERT_AFTER;
  }
}

function summarizeGraphData(data, locationCode, candidates=[]) {
  const possibleAtLocation=data.possible_work_trains.filter(train=>train.route.some(stop=>stop.code===locationCode));
  const possibleWorkTrains=[...possibleAtLocation.reduce((deduped,train)=>{
    const stop=train.route.find(item=>item.code===locationCode);
    const key=`${train.train_no}:${stop?.time || ''}`;
    const previous=deduped.get(key);
    if(!previous || train.route.length>previous.route.length) deduped.set(key,train);
    return deduped;
  },new Map()).values()];
  const operationalSections=data.operational_sections.filter(section=>(section.section_codes || []).includes(locationCode));
  // The section's own train, and the trains next to it in number that may
  // run out to the section and back (see buildGraphOperationalNotices).
  const operationalTrainKeys=new Set(operationalSections.flatMap(section=>[-1,0,1].map(step=>
    `${section.line_number}:${Number(section.train_no)+step}`)));
  const operationalMarkers=data.operational_markers.filter(marker=>operationalTrainKeys.has(`${marker.line_number}:${marker.train_no}`));
  return {date:data.date,trains:matchCandidateTrainNumbers(candidates,data.numbers),graphs_loaded:data.graphs_loaded,
    graphs_expected:data.graphs_expected,source_time:data.source_time,possible_work_trains:possibleWorkTrains,
    checked_at:data.checked_at,operational_markers:operationalMarkers,operational_sections:operationalSections};
}

function combineGraphResults(date, loaded, expected) {
  return {date,numbers:[...new Set(loaded.flatMap(result=>result.numbers || []))],
    possible_work_trains:loaded.flatMap(result=>result.possible_work_trains || []),graphs_loaded:loaded.length,
    operational_markers:loaded.flatMap(result=>result.operational_markers || []),
    operational_sections:loaded.flatMap(result=>result.operational_sections || []),
    graphs_expected:expected,source_time:loaded.map(result=>result.source_time).filter(Boolean).sort().at(-1) || null,
    checked_at:loaded.map(result=>result.checked_at).filter(Boolean).sort().at(-1) || null};
}

// Reads an already parsed graph part from the edge cache or KV without
// fetching or parsing a PDF. Returns null when it has never been parsed, and
// marks it stale when it may be out of date.
function graphCheckKey(date) {
  return `graph-check:${GRAPH_PARSER_VERSION}:${date}`;
}
function graphFailureKey(date) {
  return `graph-check-failed:${GRAPH_PARSER_VERSION}:${date}`;
}

// Written by the scheduled job after each round. Unchanged parts are not
// rewritten to KV, so their own checked_at can be old even though they are
// current; the marker, stamped with the start of the round, tells the bundle
// they are. A round writes a failure key only when some parts could not be
// checked or parsed; a failure key older than the marker is ignored.
async function storeGraphCheck(store, date, result, roundStart) {
  if(!store) return;
  const checkedAt=roundStart.toISOString();
  // Parts Bane NOR did not answer for may be out of date: shown as such.
  const failed=[...result.errors || [],...result.unchecked || []].map(error=>`${error.line}:${error.part}`);
  // Deferred parts have a version at Bane NOR that is not parsed yet.
  const pending=(result.errors || []).filter(error=>error.deferred).map(error=>`${error.line}:${error.part}`);
  if(failed.length) await store.put(graphFailureKey(date),JSON.stringify({at:checkedAt,failed,pending}),{expirationTtl:2*60*60});
  await store.put(graphCheckKey(date),JSON.stringify({checked_at:checkedAt}),{expiration:retentionExpiration(date)});
}

async function cachedDailyGraphLine(date, line, store, part=1, parts=1, check=null) {
  const cache=typeof caches!=='undefined' ? caches.default : null;
  const partKey=parts>1?`:${part}-of-${parts}`:'';
  const cacheKey=new Request(`https://togoversikt.no/__cache/daily-graphs/${GRAPH_PARSER_VERSION}/${date}/${line}${partKey}`);
  const storeKey=`daily-graph:${GRAPH_PARSER_VERSION}:${date}:${line}${partKey}`;
  const valid=data=>data && Array.isArray(data.possible_work_trains) && Array.isArray(data.operational_sections);
  const recent=value=>{ const time=Date.parse(value || ''); return Number.isFinite(time) && Date.now()-time<2*GRAPH_CHECK_INTERVAL_MS; };
  let cached=null;
  try { const response=cache ? await cache.match(cacheKey) : null; cached=response ? await response.json() : null; } catch {}
  if(valid(cached) && recent(cached.checked_at)) return cached;
  let stored=null;
  if(store) { try { stored=await store.get(storeKey,'json'); } catch {} }
  if(!valid(stored)) return null;
  if(recent(stored.checked_at)) return stored;
  // Revalidated by the scheduled job: current even if its own checked_at is old.
  if(check && recent(check.checked_at) && !(check.failed || []).includes(`${line}:${part}`)) return {...stored,checked_at:check.checked_at};
  // Not checked recently, or changed upstream and still waiting to be parsed
  // again. Parsing a PDF on request can exceed the Worker's CPU limit, so an
  // older parse is better than none; the scheduled job replaces it.
  return {...stored,stale:true};
}

// One request per location: returns every graph part that is already parsed
// and lists the parts the client must still fetch individually.
// The scheduled job checks today's graphs every third minute. If the last
// check is long gone, the job has stopped (or cannot write to KV): the board
// that asks, sends the alert, at most once every six hours.
const GRAPH_CHECK_STALE_MS=30*60*1000;
function alertOnStaleGraphCheck(env, ctx, date, checkedAt, now=new Date()) {
  if(date!==OSLO_DATE.format(now) || !env?.NTFY_TOPIC_URL) return false;
  const time=Date.parse(checkedAt || '');
  if(Number.isFinite(time) && now.getTime()-time<GRAPH_CHECK_STALE_MS) return false;
  const since=Number.isFinite(time) ? `siden ${new Date(time).toLocaleTimeString('nb-NO',{timeZone:'Europe/Oslo',hour:'2-digit',minute:'2-digit'})}` : 'i dag';
  const sent=notifyNtfy(env,'Togoversikt: rutegrafene sjekkes ikke',
    `Dagens rutegrafer er ikke sjekket ${since}. Den planlagte jobben går trolig ikke, så rutegraftog og OBS-bokser kan være utdaterte.`,
    `graph-check-stale:${date}`,6*60*60);
  ctx?.waitUntil?.(sent);
  return true;
}

async function dailyGraphBundle(request, store, env=null, ctx=null) {
  const url=new URL(request.url), date=url.searchParams.get('date') || '';
  if(!dateWithinQueryWindow(date)) return Response.json({detail:'Datoen må være gyldig og innenfor 31 dager'},{status:400});
  const locationCode=String(url.searchParams.get('location') || '').toUpperCase();
  if(!validLocationCode(locationCode)) return Response.json({detail:'Ugyldig stedskode'},{status:400});
  const candidates=(url.searchParams.get('trains') || '').split(',').map(x=>x.trim()).filter(x=>/^\d{1,6}$/.test(x)).slice(0,500);
  const tasks=(STATION_GRAPH_LINES[locationCode] || []).flatMap(line=>{
    const parts=graphParts(line);
    return Array.from({length:parts},(_,index)=>({line,part:index+1,parts}));
  });
  let check=null;
  if(store) {
    let marker=null, failure=null;
    await Promise.all([
      (async()=>{ try { marker=await store.get(graphCheckKey(date),'json'); } catch {} })(),
      (async()=>{ try { failure=await store.get(graphFailureKey(date),'json'); } catch {} })(),
    ]);
    const markerTime=Date.parse(marker?.checked_at || ''), failureTime=Date.parse(failure?.at || '');
    // A failure from before the last completed round no longer applies.
    const current=Number.isFinite(failureTime) && (!Number.isFinite(markerTime) || failureTime>=markerTime);
    check={checked_at:Number.isFinite(markerTime)?marker.checked_at:null,
      failed:current?failure.failed || []:[],pending:current?failure.pending || []:[]};
    alertOnStaleGraphCheck(env,ctx,date,check.checked_at);
  }
  const results=await Promise.all(tasks.map(task=>cachedDailyGraphLine(date,task.line,store,task.part,task.parts,check)));
  const loaded=results.filter(Boolean);
  const missing=tasks.filter((_task,index)=>!results[index]);
  const stale=tasks.filter((_task,index)=>results[index]?.stale);
  // Parts Bane NOR has published a new version of that is not parsed yet.
  // A part parsed since the check that found it is current again.
  const pending=tasks.filter((task,index)=>(!results[index] || results[index].stale) &&
    (check?.pending || []).includes(`${task.line}:${task.part}`));
  // Work trains that pass here without a time, read from their whole graph:
  // only from a graph with every part loaded.
  const lines=[...new Set(tasks.map(task=>task.line))];
  const passingWorkTrains=lines.flatMap(line=>{
    const own=tasks.map((task,index)=>task.line===line?results[index]:undefined).filter(result=>result!==undefined);
    if(!own.every(Boolean)) return [];
    const trains=own.flatMap(result=>result.possible_work_trains || []);
    return workTrainsPassing(trains,locationCode,own.flatMap(result=>result.operational_sections || []));
  });
  return Response.json({...summarizeGraphData(combineGraphResults(date,loaded,tasks.length),locationCode,candidates),
    passing_work_trains:passingWorkTrains,missing,stale,pending},
    {headers:{'Cache-Control':'public, max-age=60'}});
}

async function dailyGraphMatches(request, ctx, store) {
  const url=new URL(request.url), date=url.searchParams.get('date') || '';
  if(!dateWithinQueryWindow(date)) return Response.json({detail:'Datoen må være gyldig og innenfor 31 dager'},{status:400});
  const candidates=(url.searchParams.get('trains') || '').split(',').map(x=>x.trim()).filter(x=>/^\d{1,6}$/.test(x)).slice(0,500);
  const locationCode=String(url.searchParams.get('location') || '').toUpperCase();
  if(!validLocationCode(locationCode)) return Response.json({detail:'Ugyldig stedskode'},{status:400});
  const rawLine=url.searchParams.get('line');
  const requestedLine=rawLine==null ? null : Number(rawLine);
  if(rawLine!=null && (!Number.isInteger(requestedLine) || requestedLine<1 || requestedLine>DAILY_GRAPH_COUNT || !graphLinesForLocation(locationCode).includes(requestedLine))) {
    return Response.json({detail:'Ugyldig rutegraflinje'},{status:400});
  }
  const parts=Number(url.searchParams.get('parts') || 1), part=Number(url.searchParams.get('part') || 1);
  if(!Number.isInteger(parts) || parts<1 || parts>16 || !Number.isInteger(part) || part<1 || part>parts) {
    return Response.json({detail:'Ugyldig grafdel'},{status:400});
  }
  const data=await dailyGraphNumbers(date,locationCode,ctx,store,requestedLine,part,parts);
  return Response.json(summarizeGraphData(data,locationCode,candidates),{
    headers:{'Cache-Control':'public, max-age=300'}
  });
}

// The whole route of one train in the daily graphs. A train is drawn in one
// graph per stretch of line, and the part after midnight is on the next
// day's graph, so one graph only shows a piece of it. Starting from the
// piece at the selected station, this follows the train into the graphs that
// meet it at either end, and across midnight on the same graph, as long as
// the times run on.
// Every graph part of a day is 41 parts, so the limits only stop a runaway
// lookup: a train through every graph over several days still fits.
const GRAPH_TRAIN_MAX_PARTS=250, GRAPH_TRAIN_MAX_STEPS=60;
const GRAPH_TRAIN_SAME_STATION_GAP=120, GRAPH_TRAIN_MIDNIGHT_GAP=60, GRAPH_TRAIN_TOLERANCE=5;

// Reads the graph pieces of one train number, shared by the trains asked
// for in one request so a graph part is read only once.
function graphPieceReader(date, store) {
  const loaded=new Map();
  let partsRead=0;
  const dayStart=day=>Math.round((Date.parse(`${day}T12:00:00Z`)-Date.parse(`${date}T12:00:00Z`))/86400000)*1440;
  // Every train of one graph on one day, as parsed.
  const lineTrains=async(day,line)=>{
    const key=`${day}:${line}`;
    if(!loaded.has(key)) {
      const parts=graphParts(line);
      let task=Promise.resolve(Object.assign([],{complete:false}));
      if(dateWithinQueryWindow(day) && partsRead+parts<=GRAPH_TRAIN_MAX_PARTS) {
        partsRead+=parts;
        // complete: every part of the graph is there, so a train missing
        // from it is not in the graph at all.
        task=Promise.all(Array.from({length:parts},(_,index)=>cachedDailyGraphLine(day,line,store,index+1,parts)))
          .then(results=>Object.assign(results.filter(Boolean).flatMap(result=>result.possible_work_trains || []),
            {complete:results.every(Boolean),sections:results.filter(Boolean).flatMap(result=>result.operational_sections || [])}));
      }
      loaded.set(key,task);
    }
    return loaded.get(key);
  };
  const piecesOn=async(day,line,trainNo)=>{
    const byId=new Map();
    for(const train of await lineTrains(day,line)) {
      if(String(train.train_no)!==trainNo || !train.route?.length) continue;
      const id=train.journey_id || `${line}:${train.route[0].time}`;
      if(!byId.has(id) || train.route.length>byId.get(id).route.length) byId.set(id,train);
    }
    return [...byId.values()].map(train=>({id:`${day}:${train.journey_id}`,line:Number(train.line_number || line),date:day,
      work_hint:Boolean(train.work_hint),
      // A train standing at a station (10 min at Trondheim S) has its
      // arrival there too; time is when it leaves.
      route:train.route.map(stop=>({code:stop.code,time:stop.time,date:day,at:dayStart(day)+Number(stop.minute),
        ...(stop.arrival_time && Number.isFinite(Number(stop.arrival_minute))?{arrival:stop.arrival_time,arrival_date:day,arrival_at:dayStart(day)+Number(stop.arrival_minute)}:{}),
        ...(stop.cancelled?{cancelled:true}:{})}))}));
  };
  return {piecesOn,lineTrains,dayStart};
}

// A work train the graphs draw in pieces without fixed times between them
// (55219: Røros 08:34, Tynset 09:35), read by readWorkTrainPieces. Null when
// the train at the location is not such a train: it is then followed as
// usual. {route} when it is read safely, from start to end with the stations
// filled in without times, and {unreadable} when it cannot be read safely
// and is not to be shown. A train that passes the location without a time
// there is found by the time it has before it (55219 at Os: Røros 08:34).
async function workTrainPiecesAt(reader, date, trainNo, locationCode, time) {
  const {lineTrains}=reader;
  const [hours,minutes]=time.split(':').map(Number), wanted=hours*60+minutes;
  const linesAt=code=>STATION_GRAPH_LINES[code] || [];
  const near=stop=>Math.abs(Number(stop.minute)-wanted)<=GRAPH_TRAIN_TOLERANCE;
  const isHere=train=>String(train.train_no)===trainNo && (train.route || []).some(stop=>stop.code===locationCode && near(stop));
  let line=null, trains=null, read=null;
  for(const candidate of linesAt(locationCode)) {
    const all=await lineTrains(date,candidate);
    if(all.some(isHere)) { line=candidate; trains=all; break; }
  }
  if(trains) {
    // With a part of a graph missing, a piece of the train may be in it.
    if(!trains.complete) return null;
    read=readWorkTrainPieces(trains,trainNo,trains.sections || []);
  } else {
    for(const candidate of linesAt(locationCode)) {
      const all=await lineTrains(date,candidate);
      if(!all.complete || !all.some(train=>String(train.train_no)===trainNo)) continue;
      const passing=readWorkTrainPieces(all,trainNo,all.sections || []);
      const window=passing?.safe ? untimedWindow(passing.train.route,locationCode) : null;
      if(window && near(window.from)) { line=candidate; trains=all; read=passing; break; }
    }
    if(!trains) return null;
  }
  if(!read || read.edge) return null;
  // The train may go on in another graph through one of its stations: then
  // it is followed as usual. Its pieces in another graph through the same
  // stations at the same times are the same pieces drawn twice.
  const own=ownPieces(trains,trainNo).flatMap(piece=>piece.route);
  for(const other of [...new Set(own.flatMap(stop=>linesAt(stop.code)))].filter(other=>other!==line)) {
    const otherTrains=await lineTrains(date,other);
    if(!otherTrains.complete) return null;
    const drawnTwice=train=>(train.route || []).every(stop=>own.some(point=>point.code===stop.code &&
      Math.abs(Number(point.minute)-Number(stop.minute))<=2));
    if(otherTrains.some(train=>String(train.train_no)===trainNo && !drawnTwice(train))) return null;
  }
  if(!read.safe) return {unreadable:read.reason};
  return {line,route:read.train.route.map(stop=>({code:stop.code,time:stop.time,date,
    ...(stop.arrival_time?{arrival:stop.arrival_time,arrival_date:date}:{}),
    ...(stop.untimed?{untimed:true}:{}),...(stop.cancelled?{cancelled:true}:{})}))};
}

// Follows one train from its piece at the location through the graphs that
// meet it at either end. Null when the train is not at the location then.
async function followGraphTrain(reader, date, trainNo, locationCode, time) {
  const pieces=await workTrainPiecesAt(reader,date,trainNo,locationCode,time);
  if(pieces?.route) return {date,train_no:trainNo,lines:[pieces.line],pieces_read:true,route:pieces.route};
  if(pieces?.unreadable) return {date,train_no:trainNo,lines:[],unreadable:pieces.unreadable,route:null};
  const {piecesOn,dayStart}=reader;
  const [hours,minutes]=time.split(':').map(Number), wanted=hours*60+minutes;
  const linesAt=code=>STATION_GRAPH_LINES[code] || [];
  const candidates=async(day,lines)=>(await Promise.all([...new Set(lines)].map(line=>piecesOn(day,line,trainNo)))).flat();

  const start=(await candidates(date,linesAt(locationCode)))
    .map(piece=>({piece,stop:piece.route.find(stop=>stop.code===locationCode && Math.abs(stop.at-wanted)<=GRAPH_TRAIN_TOLERANCE)}))
    .filter(match=>match.stop)
    .sort((a,b)=>b.piece.route.length-a.piece.route.length)[0];
  if(!start) return null;
  const used=new Set([start.piece.id]);
  let route=start.piece.route.slice(), lines=[start.piece.line];
  let firstLine=start.piece.line, lastLine=start.piece.line;
  const dayOf=at=>addDateDays(date,Math.floor(at/1440));

  for(let step=0;step<GRAPH_TRAIN_MAX_STEPS;step++) {
    const head=route[0], headDay=dayOf(head.at);
    const pool=await candidates(headDay,linesAt(head.code));
    if(head.at-dayStart(headDay)<GRAPH_TRAIN_MIDNIGHT_GAP*3) pool.push(...await piecesOn(addDateDays(headDay,-1),firstLine,trainNo));
    let best=null;
    for(const piece of pool) {
      if(used.has(piece.id)) continue;
      const index=piece.route.findIndex((stop,i)=>i>0 && stop.code===head.code &&
        stop.at<=head.at+GRAPH_TRAIN_TOLERANCE && head.at-stop.at<=GRAPH_TRAIN_SAME_STATION_GAP);
      if(index>0) {
        const gap=Math.abs(head.at-piece.route[index].at);
        if(!best || gap<best.gap) best={piece,before:piece.route.slice(0,index),join:piece.route[index],gap};
        continue;
      }
      const last=piece.route.at(-1), gap=head.at-last.at;
      if(piece.line===firstLine && piece.date!==headDay && gap>=0 && gap<=GRAPH_TRAIN_MIDNIGHT_GAP &&
        (!best || gap<best.gap)) best={piece,before:piece.route,join:null,gap};
    }
    if(!best) break;
    used.add(best.piece.id);
    if(best.join) route[0]={...route[0],arrival:best.join.time,arrival_date:best.join.date,arrival_at:best.join.at};
    route=[...best.before,...route];
    firstLine=best.piece.line;
    lines.unshift(best.piece.line);
  }
  for(let step=0;step<GRAPH_TRAIN_MAX_STEPS;step++) {
    const tail=route.at(-1), tailDay=dayOf(tail.at);
    const pool=await candidates(tailDay,linesAt(tail.code));
    if(dayStart(tailDay)+1440-tail.at<GRAPH_TRAIN_MIDNIGHT_GAP*3) pool.push(...await piecesOn(addDateDays(tailDay,1),lastLine,trainNo));
    let best=null;
    for(const piece of pool) {
      if(used.has(piece.id)) continue;
      const index=piece.route.findIndex((stop,i)=>i<piece.route.length-1 && stop.code===tail.code &&
        stop.at>=tail.at-GRAPH_TRAIN_TOLERANCE && stop.at-tail.at<=GRAPH_TRAIN_SAME_STATION_GAP);
      if(index>=0) {
        const gap=Math.abs(piece.route[index].at-tail.at);
        if(!best || gap<best.gap) best={piece,after:piece.route.slice(index+1),join:piece.route[index],gap};
        continue;
      }
      const first=piece.route[0], gap=first.at-tail.at;
      if(piece.line===lastLine && piece.date!==tailDay && gap>=0 && gap<=GRAPH_TRAIN_MIDNIGHT_GAP &&
        (!best || gap<best.gap)) best={piece,after:piece.route,join:null,gap};
    }
    if(!best) break;
    used.add(best.piece.id);
    if(best.join) route[route.length-1]={...tail,departure:best.join.time,departure_date:best.join.date,departure_at:best.join.at};
    route=[...route,...best.after];
    lastLine=best.piece.line;
    lines.push(best.piece.line);
  }
  // A work train that is still one point alone: where it comes from and goes
  // to is not drawn, so it is not shown. Near midnight it may be the end of a
  // train in another day's graph, and is left as it is.
  const minuteOfDay=route[0].at-dayStart(dayOf(route[0].at));
  if(route.length===1 && start.piece.work_hint && minuteOfDay>=POINT_TRAIN_EDGE_MINUTES && minuteOfDay<=1440-POINT_TRAIN_EDGE_MINUTES) {
    return {date,train_no:trainNo,lines:[...new Set(lines)],unreadable:'one-point',route:null};
  }
  return {date,train_no:trainNo,lines:[...new Set(lines)],
    route:route.map(({at,arrival_at,departure_at,...stop})=>stop)};
}

function graphTrainQuery(url) {
  const date=url.searchParams.get('date') || '';
  if(!dateWithinQueryWindow(date)) return {error:'Datoen må være gyldig og innenfor 31 dager'};
  const locationCode=String(url.searchParams.get('location') || '').toUpperCase();
  if(!validLocationCode(locationCode)) return {error:'Ugyldig stedskode'};
  return {date,locationCode};
}

export async function dailyGraphTrain(request, store) {
  const url=new URL(request.url);
  const query=graphTrainQuery(url);
  if(query.error) return Response.json({detail:query.error},{status:400});
  const trainNo=String(url.searchParams.get('train') || '').trim();
  if(!/^\d{1,6}$/.test(trainNo)) return Response.json({detail:'Ugyldig tognummer'},{status:400});
  const time=String(url.searchParams.get('time') || '');
  if(!/^\d{2}:\d{2}$/.test(time)) return Response.json({detail:'Ugyldig klokkeslett'},{status:400});
  const result=await followGraphTrain(graphPieceReader(query.date,store),query.date,trainNo,query.locationCode,time);
  if(!result) return Response.json({detail:'Fant ikke toget i rutegrafen'},{status:404});
  return Response.json(result,{headers:{'Cache-Control':'public, max-age=300'}});
}

// The whole routes of the graph-only trains on a board, in one request:
// trains=11763@08:35,5798@02:37. The board names each train by where its
// whole route starts and ends, the same as the train view.
const GRAPH_TRAINS_MAX=60;
export async function dailyGraphTrains(request, store) {
  const url=new URL(request.url);
  const query=graphTrainQuery(url);
  if(query.error) return Response.json({detail:query.error},{status:400});
  const wanted=(url.searchParams.get('trains') || '').split(',').map(value=>value.trim()).filter(Boolean);
  if(!wanted.length || wanted.length>GRAPH_TRAINS_MAX || !wanted.every(value=>/^\d{1,6}@\d{2}:\d{2}$/.test(value))) {
    return Response.json({detail:'Ugyldige tog'},{status:400});
  }
  const reader=graphPieceReader(query.date,store);
  const trains=[];
  // One after another: the pieces read for one train are there for the next.
  for(const value of [...new Set(wanted)]) {
    const [trainNo,time]=value.split('@');
    const result=await followGraphTrain(reader,query.date,trainNo,query.locationCode,time);
    trains.push(result?{time,...result}:{train_no:trainNo,time,route:null});
  }
  return Response.json({date:query.date,trains},{headers:{'Cache-Control':'public, max-age=300'}});
}

// The train search: a train number looked up in every graph of the day, for
// trains found nowhere else. Each piece is followed into its whole route;
// pieces already part of a route found are not followed again.
export async function dailyGraphFind(request, store) {
  const url=new URL(request.url), date=url.searchParams.get('date') || '';
  if(!dateWithinQueryWindow(date)) return Response.json({detail:'Datoen må være gyldig og innenfor 31 dager'},{status:400});
  const trainNo=String(url.searchParams.get('train') || '').trim();
  if(!/^\d{1,6}$/.test(trainNo)) return Response.json({detail:'Ugyldig tognummer'},{status:400});
  const reader=graphPieceReader(date,store);
  const lines=Array.from({length:DAILY_GRAPH_COUNT},(_,index)=>index+1);
  const pieces=(await Promise.all(lines.map(line=>reader.piecesOn(date,line,trainNo)))).flat()
    .sort((a,b)=>a.route[0].at-b.route[0].at);
  const trains=[], covered=new Set();
  const stopKey=stop=>`${stop.code}@${stop.date || date}T${stop.time}`;
  for(const piece of pieces) {
    if(trains.length>=10) break;
    const first=piece.route[0];
    if(covered.has(stopKey(first))) continue;
    const result=await followGraphTrain(reader,date,trainNo,first.code,first.time) ||
      {date,train_no:trainNo,lines:[piece.line],route:piece.route.map(({at,...stop})=>stop)};
    covered.add(stopKey(first));
    // A work train the graphs do not draw clearly enough to read is not shown.
    if(result.unreadable) continue;
    for(const stop of result.route) if(stop.time) covered.add(stopKey(stop));
    trains.push(result);
  }
  return Response.json({date,train_no:trainNo,trains},{headers:{'Cache-Control':'public, max-age=300'}});
}

// One daily graph as a PDF, fetched from Bane NOR when it is asked for, so it
// is always the newest version. «download=1» saves it, otherwise the browser
// opens it. If Bane NOR does not hand over the PDF, the browser is sent to
// Bane NOR's own page for the graph.
async function dailyGraphPdf(request) {
  const url=new URL(request.url);
  const date=url.searchParams.get('date') || '';
  const line=Number(url.searchParams.get('line'));
  if(!validCalendarDate(date) || !Number.isInteger(line) || line<1 || line>DAILY_GRAPH_COUNT) {
    return Response.json({detail:'Ugyldig dato eller rutegraf'},{status:400});
  }
  const days=(Date.parse(`${date}T12:00:00Z`)-Date.parse(`${OSLO_DATE.format(new Date())}T12:00:00Z`))/86400000;
  if(days<-31 || days>14) return Response.json({detail:'Datoen er utenfor rutegrafene Bane NOR har'},{status:400});
  const source=graphUrl(date,line);
  try {
    const response=await fetch(source,{
      cf:{cacheEverything:true,cacheTtl:120},headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(20000)
    });
    if(response.ok && String(response.headers.get('Content-Type') || '').includes('application/pdf')) {
      const filename=`rutegraf-${line}-${date}.pdf`;
      return new Response(request.method==='HEAD'?null:response.body,{headers:{
        'Content-Type':'application/pdf',
        'Content-Disposition':`${url.searchParams.get('download')==='1'?'attachment':'inline'}; filename="${filename}"`,
        'Cache-Control':'public, max-age=120',
        'X-Togoversikt-Upstream':'banenor-daily-graph',
      }});
    }
  } catch {}
  return new Response(null,{status:302,headers:{Location:source,'Cache-Control':'no-store'}});
}

function dailyGraphLines(request) {
  const url=new URL(request.url);
  const locationCode=String(url.searchParams.get('location') || '').toUpperCase();
  if(!validLocationCode(locationCode)) return Response.json({detail:'Ugyldig stedskode'},{status:400});
  const lines=STATION_GRAPH_LINES[locationCode] || [];
  const routeCodes=[...new Set((url.searchParams.get('route') || '').split(',').map(code=>code.trim().toUpperCase())
    .filter(code=>/^[A-ZÆØÅ0-9]{1,8}$/u.test(code)).slice(0,150))];
  if(routeCodes.length) {
    const scored=lines.map(line=>({line,score:routeCodes.filter(code=>code!==locationCode && (STATION_GRAPH_LINES[code] || []).includes(line)).length}));
    const best=Math.max(0,...scored.map(item=>item.score));
    const matchedLines=best>0?scored.filter(item=>item.score===best).map(item=>item.line):lines;
    return Response.json({location:locationCode,lines,matched_lines:matchedLines},
      {headers:{'Cache-Control':'public, max-age=86400'}});
  }
  return Response.json({location:locationCode,lines},
    {headers:{'Cache-Control':'public, max-age=86400'}});
}

async function proxyNearest(request) {
  const incoming = new URL(request.url);
  const upstream = new URL(ENTUR);
  const rawLat=incoming.searchParams.get('lat'), rawLon=incoming.searchParams.get('lon');
  const lat=Number(rawLat), lon=Number(rawLon);
  if(rawLat==null || rawLat.trim()==='' || rawLon==null || rawLon.trim()==='' ||
    !Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return Response.json({detail:'Ugyldig posisjon'},{status:400});
  }
  upstream.searchParams.set('point.lat', String(lat));
  upstream.searchParams.set('point.lon', String(lon));
  upstream.searchParams.set('size', '100');
  upstream.searchParams.set('lang', 'no');
  upstream.searchParams.set('layers', 'venue');
  upstream.searchParams.set('categories', 'railStation');
  upstream.searchParams.set('boundary.country', 'NOR');
  upstream.searchParams.set('boundary.circle.radius', '20000');
  let upstreamFeatures=[];
  try {
    const response=await fetchUpstream(upstream.toString(),{
      headers:{'ET-Client-Name':'johnas-togoversikt'},cf:{cacheTtl:60},
    });
    if(response.ok) upstreamFeatures=(await response.json()).features || [];
  } catch {
    // Railway coordinates also cover stations and block posts when Entur is unavailable.
  }
  return Response.json({type:'FeatureCollection',features:nearestFeatures(lat,lon,upstreamFeatures)},{
    headers:{'Cache-Control':'private, max-age=60'},
  });
}

// What the parts of the site last reported (src/health.js).
async function health(env, now=new Date()) {
  const store=env.ROUTE_GRAPHS, read=async key=>{ try { return store ? await store.get(key,'json') : null; } catch { return null; } };
  const live=async()=>{
    if(!env.LIVE) return null;
    try {
      const stub=env.LIVE.get(env.LIVE.idFromName('bane-nor'),{locationHint:'weur'});
      const response=await stub.fetch(`https://${LIVE_HOST}/status`,{signal:AbortSignal.timeout(8000)});
      return response.ok ? await response.json() : {error:`svarte ${response.status}`};
    } catch(error) { return {error:errorMessage(error)}; }
  };
  const date=OSLO_DATE.format(now);
  const [liveStatus,heartbeat,graphs,entur,registration,lastArchive,lastError,clientErrors]=await Promise.all([
    live(),read(HEARTBEAT_KEY),read(graphCheckKey(date)),read(ENTUR_CHECK_KEY),read(REGISTRATION_KEY),
    read('cron-status:last-archive'),read('cron-status:last-error'),
    env.ARCHIVE ? clientErrorCount(env.ARCHIVE,date).catch(()=>null) : null]);
  const problems=healthProblems({live:liveStatus,heartbeat,graphs,entur},now.getTime());
  return Response.json({status:problems.length?'degraded':'ok',problems,mode:'Cloudflare Worker proxy',time:now.toISOString(),
    version:env.CF_VERSION_METADATA?.id || null,notifications:Boolean(env.NTFY_TOPIC_URL),
    live:liveStatus,heartbeat,graphs,entur_check:entur,client_errors_today:clientErrors,
    seldom_registered:registration ? {places:registration.codes.length,days:registration.days,through:registration.through} : null,
    cron:store ? {last_archive:lastArchive,last_error:lastError} : null},
    {status:problems.length?503:200,headers:{'Cache-Control':'no-store'}});
}

// The reserve from Entur, tried at ten every morning, and again every hour
// while it fails.
async function checkEnturReserve(env, scheduledAt) {
  const store=env.ROUTE_GRAPHS, previous=await store.get(ENTUR_CHECK_KEY,'json');
  const hour=Number(scheduledAt.toLocaleString('en-GB',{timeZone:'Europe/Oslo',hour:'2-digit',hourCycle:'h23'}));
  // At night Oslo S may have too few trains to tell anything.
  if(hour!==10 && !(previous?.failures && hour>=6 && hour<22)) return null;
  let status;
  try { status={ok:true,at:scheduledAt.toISOString(),trains:enturCheck(await enturTimetable({locationCode:'OSL'})),failures:0}; }
  catch(error) { status={ok:false,at:scheduledAt.toISOString(),error:errorMessage(error),failures:(previous?.failures || 0)+1}; }
  await store.put(ENTUR_CHECK_KEY,JSON.stringify(status));
  if(status.failures===2) await notifyNtfy(env,'Togoversikt: reserven virker ikke',
    `Sanntid fra Entur, som brukes når Bane NOR ikke svarer, virker ikke: ${status.error}`,`entur-check:${OSLO_DATE.format(scheduledAt)}`,20*60*60);
  return status;
}

async function clientError(request, env, ctx) {
  const version=env.CF_VERSION_METADATA?.id || '';
  const {response,alert}=await storeClientError(request,env.ARCHIVE,version,OSLO_DATE.format(new Date()));
  if(alert) ctx?.waitUntil?.(notifyNtfy(env,'Togoversikt: feil hos brukerne',
    `${alert.message} (${alert.total} ganger i dag)\n${alert.place}\n${alert.platforms.join('\n')}`,`client-error:${version}:${alert.message}`,24*60*60));
  return response;
}

async function seldomRegisteredPlaces(env) {
  const stored=env.ROUTE_GRAPHS ? await env.ROUTE_GRAPHS.get(REGISTRATION_KEY,'json').catch(()=>null) : null;
  return Response.json({codes:stored?.codes || null,through:stored?.through || null},{headers:{'Cache-Control':'public, max-age=3600'}});
}

export { LiveFeeds };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if(request.url.length>4096) return secureResponse(Response.json({detail:'For lang forespørsel'},{status:414}));
      if(url.pathname==='/api/client-error' && request.method==='POST') {
        const limited=await enforceRateLimit(request,env);
        return secureResponse(limited || await clientError(request,env,ctx).catch(()=>new Response(null,{status:204})));
      }
      if (!['GET','HEAD'].includes(request.method) && url.pathname.startsWith('/api/')) {
        return secureResponse(new Response('Method Not Allowed',{status:405,headers:{Allow:'GET, HEAD'}}));
      }
      if(url.hostname===GRAPH_PARSER_HOST) return await graphParserRequest(request,ctx,env.ROUTE_GRAPHS);
      const limited=await enforceRateLimit(request,env);
      if(limited) return secureResponse(limited);
      let response;
      if (url.pathname === '/api/sm') {
        const validationError=validateStopMonitoring(request);
        response=validationError?Response.json({detail:validationError},{status:400}):
          await proxyStopMonitoring(request,ctx);
      } else if (url.pathname === '/api/et') response=await withStaleFallback(request,ctx,()=>proxyEstimatedTimetable(request,ctx,env));
      else if (url.pathname === '/api/pt') response=await proxyProductionTimetable(request,ctx,env.ROUTE_GRAPHS);
      else if (url.pathname === '/api/togkart') response=await proxyTogkart(request,env);
      else if (url.pathname === '/api/togkart-archive') response=await togkartArchive(request,env,ctx);
      else if (url.pathname === '/api/archive-days') response=await archiveDays(env,ctx);
      else if (url.pathname === '/api/daily-graphs') response=await dailyGraphMatches(request,ctx,env.ROUTE_GRAPHS);
      else if (url.pathname === '/api/daily-graphs-bundle') response=await dailyGraphBundle(request,env.ROUTE_GRAPHS,env,ctx);
      else if (url.pathname === '/api/daily-graph-lines') response=dailyGraphLines(request);
      else if (url.pathname === '/api/daily-graph-pdf') response=await dailyGraphPdf(request);
      else if (url.pathname === '/api/daily-graph-train') response=await dailyGraphTrain(request,env.ROUTE_GRAPHS);
      else if (url.pathname === '/api/daily-graph-trains') response=await dailyGraphTrains(request,env.ROUTE_GRAPHS);
      else if (url.pathname === '/api/daily-graph-find') response=await dailyGraphFind(request,env.ROUTE_GRAPHS);
      else if (url.pathname === '/api/nearest') response=await proxyNearest(request);
      else if (url.pathname === '/api/seldom-registered') response=await seldomRegisteredPlaces(env);
      else if (url.pathname === '/health') response=await health(env);
      else return env.ASSETS.fetch(request);
      return secureResponse(response);
    } catch(error) {
      const message=errorMessage(error);
      console.error(JSON.stringify({event:'request_error',path:url.pathname,error:message}));
      ctx?.waitUntil?.(alertOnRepeatedRequestFailure(env,url.pathname,message));
      return secureResponse(Response.json({detail:'Tjenesten kunne ikke hente togdata akkurat nå.'},{status:502,headers:{'Cache-Control':'no-store'}}));
    }
  },
  // Runs every minute. Each run checks every graph part of one date:
  //   minute divisible by 3       today's graphs (every third minute)
  //   minute 1 after that         tomorrow's graphs (every third minute)
  //   minute 2, 17, 32 and 47     the day after tomorrow's, so it is ready at midnight
  //   minute 11 and 41            3–7 days ahead in turn (each about every 2.5 hours)
  //   minute 26 and 56            8–14 days ahead in turn (each about every 3.5 hours)
  //   minute 8, 23, 38 and 53     Togkart archive (success status saved once an hour)
  //   minute 5                    KV retention (once an hour)
  //   every minute with rest 2    SIRI ET archive (also with the tasks above)
  //   minute 13                   the reserve from Entur (once a day)
  //   minute 28                   where trains are seldom registered, one day at a time
  // Bane NOR's HEAD answers are cached for two minutes, so checking more often
  // would not find new graphs sooner. Changed parts are parsed in parallel
  // through the GRAPH_PARSER binding (the Worker itself), one part per
  // invocation. Bane NOR publishes the graphs for the coming days in the late
  // afternoon, so tomorrow's graphs must be parsed well before midnight.
  async scheduled(controller, env, ctx) {
    const scheduledAt=Number.isFinite(controller?.scheduledTime)?new Date(controller.scheduledTime):new Date();
    const date=OSLO_DATE.format(scheduledAt);
    const minute=scheduledAt.getUTCMinutes(), slot=minute%15;
    const days=minute%3===0 ? 0 : minute%3===1 ? 1 : slot===2 ? 2 : graphDaysAhead(scheduledAt);
    // Production timetable snapshot: today's every 10 minutes, tomorrow's
    // every 30. It runs alongside the other tasks of the minute.
    const ptDays=minute%10===4 ? 0 : minute===19 || minute===49 ? 1 : null;
    // Togkart archive every third minute, with the SIRI archive (2, 5, 8 …).
    // Togkart keeps a train from about four minutes to over an hour after it
    // has arrived; once it is gone, the archive is the only place the arrival
    // is (5509 in Bergen). Every 15 minutes missed some.
    const archiveTogkartNow=minute%3===2;
    ctx.waitUntil((async()=>{
      const log={event:'scheduled_complete',date,minute};
      const problems=[];
      let alertTitle=null;
      const heard={};
      // A failed snapshot is only logged: /api/pt then asks Bane NOR directly.
      const ptTask=ptDays==null ? null : storePtSnapshot(env.ROUTE_GRAPHS,addDateDays(date,ptDays),fetchProductionTimetable,scheduledAt)
        .then(result=>{ log.pt_snapshot=result; },error=>{ log.pt_snapshot_error=errorMessage(error); });
      const archiveTask=!archiveTogkartNow ? null : (async()=>{
        try {
          log.archive=await archiveTogkart(scheduledAt,env.ROUTE_GRAPHS,env.ARCHIVE);
          heard.togkart_at=scheduledAt.toISOString();
          if(!env.ROUTE_GRAPHS) problems.push('Togkart-arkiv: KV mangler');
          await clearTogkartOutage(env.ROUTE_GRAPHS);
        } catch(error) {
          log.archive_error=errorMessage(error);
          const since=await togkartOutageSince(env.ROUTE_GRAPHS,scheduledAt);
          log.togkart_down_since=since.toISOString();
          const alert=togkartOutageAlert(log.archive_error,since,scheduledAt);
          problems.push(alert.message);
          if(alert.title) alertTitle=alert.title;
        }
      })();
      const extraTask=!env.ROUTE_GRAPHS ? null : minute===13 ? checkEnturReserve(env,scheduledAt).then(result=>{ if(result) log.entur_check=result; },
        error=>{ log.entur_check_error=errorMessage(error); }) :
        minute===28 && env.ARCHIVE ? (async()=>{
          try {
            // Trains from the evening before may still be under way at night.
            const last=addDateDays(OSLO_DATE.format(new Date(scheduledAt.getTime()-8*60*60*1000)),-1);
            const result=await updateRegistration(env.ROUTE_GRAPHS,async day=>(await archiveStoreFor(env).load('togkart',day)).archive,
              Array.from({length:7},(_,index)=>addDateDays(last,-index)));
            if(result) log.registration=result;
          } catch(error) { log.registration_error=errorMessage(error); problems.push(`Steder uten registrering: ${log.registration_error}`); }
        })() : null;
      // SIRI ET every third minute, in the minutes without a graph round for
      // today or tomorrow.
      if(minute%3===2) {
        try { log.siri_archive=await archiveSiri(scheduledAt,env.ROUTE_GRAPHS,env.ARCHIVE); heard.siri_at=scheduledAt.toISOString(); }
        catch(error) {
          log.siri_archive_error=errorMessage(error);
          // Bane NOR answers slowly now and then; the next round three minutes
          // later catches up. Only failures in a row are worth an alert.
          log.siri_archive_failures=await siriFailureStreak(env.ROUTE_GRAPHS,scheduledAt);
          if(log.siri_archive_failures>=SIRI_ALERT_AFTER_FAILURES) {
            problems.push(`SIRI-arkiv: ${log.siri_archive_error} (${log.siri_archive_failures} ganger på rad)`);
          }
        }
      }
      if(days!=null) {
        const graphDate=addDateDays(date,days);
        const roundStart=new Date(scheduledAt);
        roundStart.setUTCSeconds(0,0);
        const result=await warmDailyGraphs(graphDate,ctx,env.ROUTE_GRAPHS,env.GRAPH_PARSER || null);
        try { await storeGraphCheck(env.ROUTE_GRAPHS,graphDate,result,roundStart); } catch {}
        const failures=result.errors.filter(error=>!error.deferred);
        Object.assign(log,{graph_date:graphDate,graphs_attempted:result.attempted,graphs_completed:result.completed,
          graphs_deferred:result.deferred,graphs_parsed_elsewhere:result.parsed_elsewhere,graph_errors:failures.length});
        // The day after tomorrow may not be published yet; that is no error.
        if(failures.length && days<2) problems.push(`${failures.length} rutegrafdeler feilet (${graphDate}): ${failures.slice(0,3).map(error=>`rutegraf ${error.line}: ${error.error}`).join('; ')}`);
        const trouble=days<2 ? graphRoundTrouble(result) : [];
        if(trouble.length) {
          log.graph_trouble=trouble;
          log.graph_trouble_rounds=await graphTroubleStreak(env.ROUTE_GRAPHS,`cron-status:graph-trouble:${days}`,scheduledAt);
          if(log.graph_trouble_rounds>=GRAPH_TROUBLE_ALERT_AFTER) problems.push(...trouble.map(item=>`${item} (${graphDate}, ${log.graph_trouble_rounds} runder på rad)`));
        }
      } else if(minute===5) {
        try { log.retention=await maintainKvRetention(env.ROUTE_GRAPHS,scheduledAt,30); }
        catch(error) { log.retention_error=errorMessage(error); problems.push(`KV-retention: ${log.retention_error}`); }
        // The archive in D1 keeps the same 31 days as KV.
        if(env.ARCHIVE) {
          try { log.archive_retention=await archiveStoreFor(env).deleteBefore(addDateDays(OSLO_DATE.format(scheduledAt),-30)); }
          catch(error) { log.archive_retention_error=errorMessage(error); problems.push(`D1-retention: ${log.archive_retention_error}`); }
          try { await deleteClientErrorsBefore(env.ARCHIVE,addDateDays(date,-30)); } catch {}
        }
      } else if(minute%3!==2 && !ptTask && !archiveTask) return;
      await Promise.all([ptTask,archiveTask,extraTask]);
      if(archiveTogkartNow && env.ROUTE_GRAPHS) {
        try {
          const previous=await env.ROUTE_GRAPHS.get(HEARTBEAT_KEY,'json');
          await env.ROUTE_GRAPHS.put(HEARTBEAT_KEY,JSON.stringify({at:scheduledAt.toISOString(),siri_at:previous?.siri_at,togkart_at:previous?.togkart_at,...heard}));
        } catch {}
      }
      console.log(JSON.stringify(log));
      // Siste status lagres så /health kan vise om cron-jobben virker; loggene
      // tar bare vare på et utvalg av kjøringene. Vellykket arkivering lagres
      // bare én gang i timen for å spare KV-skrivinger; feil lagres alltid.
      const statusKey=problems.length?'cron-status:last-error':minute===5?'cron-status:last-archive':null;
      if(statusKey && env.ROUTE_GRAPHS) {
        try { await env.ROUTE_GRAPHS.put(statusKey,JSON.stringify({...log,at:scheduledAt.toISOString(),problems}),{expirationTtl:14*24*60*60}); } catch {}
      }
      if(problems.length) {
        // Togkart can be down for days, so the same Togkart error is reported
        // once a day; any other problem once an hour.
        const togkartOnly=problems.every(problem=>problem.startsWith('Togkart-arkiv:'));
        const scope=togkartOnly?date:`${date}:${scheduledAt.getUTCHours()}`;
        await notifyNtfy(env,togkartOnly && alertTitle || 'Togoversikt: cron-feil',problems.join('\n'),`cron:${scope}:${problems.join('|').slice(0,120)}`,togkartOnly?26*60*60:60*60);
      }
    })().catch(async error=>{
      const message=errorMessage(error);
      console.error(JSON.stringify({event:'scheduled_error',date,error:message}));
      await notifyNtfy(env,'Togoversikt: alvorlig cron-feil',message,`cron-fatal:${date}:${message}`);
    }));
  },
};
