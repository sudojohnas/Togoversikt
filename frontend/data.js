import { SELDOM_REGISTERED } from '../src/seldom-registered.js';
import { XMLParser } from 'fast-xml-parser';

const OPERATOR_NAMES = {
  VY:'Vy', FLY:'Flytoget', VYT:'Vy Tåg', GAG:'Go-Ahead Nordic', SJN:'SJ Norge', SJ:'SJ',
  CN:'CargoNet', GR:'Grenland Rail', ONR:'OnRail', RCT:'Railcare', HER:'Hector Rail',
  BLS:'BLS Rail', GC:'Green Cargo', KAU:'Kaunis Iron', MTA:'LKAB Malmtrafik', NJM:'Norsk Jernbanemuseum',
  TM:'Arctic Train', TMG:'TM Togdrift', VYG:'Vy Gjøvikbanen', 'TÅB':'Tågåkeriet i Bergslagen', BN:'Bane NOR'
};
const parser = new XMLParser({
  removeNSPrefix:true, ignoreAttributes:true, parseTagValue:false, trimValues:true,
  isArray:(name)=>['EstimatedJourneyVersionFrame','EstimatedVehicleJourney','RecordedCall','EstimatedCall',
    'DatedTimetableVersionFrame','DatedVehicleJourney','DatedCall','MonitoredStopVisit'].includes(name),
});
const arr = value => value == null ? [] : Array.isArray(value) ? value : [value];
const LIVE_LOOKBACK_MINUTES = 360;
const UNCONFIRMED_OVERDUE_MINUTES = 30;
// Two calls at the same station count as separate passings (e.g. a train that
// reverses at Oslo S) only when their planned times are at least this far apart.
const OCCURRENCE_GAP_MINUTES = 10;
const DAILY_GRAPH_URL = 'https://www.banenor.no/for-deg-i-bransjen/togselskap/kapasitetsfordeling/daglige-rutegrafer/';
const SPLIT_GRAPH_LINES = new Set([7,23,24,25]);
export const DAILY_GRAPH_NAMES = {
  1:'Lillestrøm – Charlottenberg', 2:'Kongsvinger – Elverum', 3:'Skøyen – Oslo S – Gjøvik', 4:'Myrdal – Flåm',
  5:'Hønefoss – Bergen', 6:'Oslo S – Drammen', 7:'Skøyen – Oslo S – Eidsvoll', 8:'Eidsvoll – Dombås',
  9:'Trondheim S – Dombås', 10:'Dombås – Åndalsnes', 11:'Støren – Tynset – Hamar', 12:'Grong – Trondheim S',
  13:'Bodø – Grong', 14:'Ofotbanen', 15:'Drammen – Neslandsvatn', 16:'Nordagutu – Kristiansand',
  17:'Kristiansand – Stavanger', 18:'Hokksund – Hønefoss', 19:'Drammen – Larvik – Nordagutu', 20:'Arendal – Nelaug',
  21:'Gardermobanen', 22:'Kongsberg skifteområde IV og Hønefoss skifteområde VII', 23:'Oslo S – Sarpsborg',
  24:'Skøyen – Oslo S – Kornsjø (V.L)', 25:'Vestby – Oslo S – Høvik',
};

export function dailyGraphName(line) {
  return DAILY_GRAPH_NAMES[Number(line)] || `Rutegraf ${line}`;
}
let locationsPromise = null;
let liveEtCache = null;
const togkartCache = new Map();
let liveEtPromise = null;
const togkartPromises = new Map();
const planCache = new Map();
const filteredEtCache = new Map();
const locationEtCache = new Map();
const dailyGraphCache = new Map();
const togkartArchiveCache = new Map();

export function dailyGraphUrl(date,line) {
  const url=new URL(DAILY_GRAPH_URL);
  url.searchParams.set('dateInput',date);
  url.searchParams.set('selectLine',String(line));
  return url.toString();
}

export async function routeGraphsForLocation(locationCode,date) {
  const p=new URLSearchParams({location:String(locationCode || '').toUpperCase()});
  const response=await fetchJson(`/api/daily-graph-lines?${p}`);
  return (response.lines || []).map(line=>({line:Number(line),name:dailyGraphName(line),url:dailyGraphUrl(date,line)}));
}

export async function trainGraphsForJourney(locationCode,date,route=[]) {
  const codes=[...new Set(route.map(stop=>String(stop?.code || '').toUpperCase()).filter(code=>/^[A-ZÆØÅ0-9]{1,8}$/u.test(code)))];
  const p=new URLSearchParams({location:String(locationCode || '').toUpperCase()});
  if(codes.length) p.set('route',codes.join(','));
  const response=await fetchJson(`/api/daily-graph-lines?${p}`);
  const matched=response.matched_lines?.length?response.matched_lines:response.lines || [];
  return [...new Set(matched.map(Number).filter(Number.isFinite))].map(line=>({
    line,name:dailyGraphName(line),url:dailyGraphUrl(date,line),
  }));
}

// Blokkposter are written «BP» everywhere in the app: Bane NOR writes «Bp» or «Bp.».
export function placeName(name) {
  return typeof name === 'string' ? name.replace(/(^|\s)Bp\.?(?=\s|$)/g, '$1BP') : name;
}
// Where Bane NOR as a rule does not register trains (no detection along the
// line), there are no exact times: the plan, and Bane NOR's own forecasts and
// registrations when there are any. The stations at the ends register trains.
export const NO_REGISTRATION_STRETCHES = [
  {from:'Røros', to:'Støren', codes:['GOS','REI','ÅLN','HDN','LLE','SIN','KOT','RGN'],
    ends:[{code:'STØ',name:'Støren'},{code:'ROS',name:'Røros'}],
    resumes:'Sanntidsdata starter igjen på Støren for tog nordover og på Røros for tog sørover. Tog som slutter på Røros, får registrert ankomsttiden når de kommer fram.'},
];
export function noRegistrationStretch(code) {
  const value = String(code || '').toUpperCase();
  return NO_REGISTRATION_STRETCHES.find(stretch => stretch.codes.includes(value)) || null;
}

export async function blockpostCodes() {
  try { return new Set((await locations()).filter(item => item.kind === 'Blokkpost').map(item => item.code)); }
  catch { return new Set(); }
}
// Our name for each location code, once the list has loaded. Bane NOR's live data
// sometimes names a stop differently (MSK is «Melhus» there, next to MEL Melhus).
let locationNameByCode = new Map();
// The blokkposter, once the list has loaded.
let blockpostSet = new Set();
function searchKey(value='') {
  return String(value).replaceAll('.','').toLocaleLowerCase('no').replaceAll('ø','o').replaceAll('æ','ae').replaceAll('å','a')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g,'');
}
function editDistance(a, b) {
  let previous=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++) {
    const current=[i];
    for(let j=1;j<=b.length;j++) current[j]=Math.min(
      current[j-1]+1, previous[j]+1, previous[j-1]+(a[i-1]===b[j-1]?0:1)
    );
    previous=current;
  }
  return previous[b.length];
}
export function locationSearchRank(item, q) {
  const needle=searchKey(String(q).trim()), nk=searchKey(item?.name), ck=searchKey(item?.code);
  // Older or everyday names, such as Gardermoen for Oslo lufthavn.
  const aliases=(Array.isArray(item?.aliases) ? item.aliases : []).map(searchKey);
  if(!needle) return {rank:0,distance:0};
  if(nk.startsWith(needle) || aliases.some(alias=>alias.startsWith(needle))) return {rank:0,distance:0};
  if(ck.startsWith(needle)) return {rank:1,distance:0};
  if(nk.includes(needle) || ck.includes(needle) || aliases.some(alias=>alias.includes(needle))) return {rank:2,distance:0};
  if(needle.length<5) return null;
  const distance=editDistance(nk,needle), allowed=needle.length>=10?2:1;
  return distance<=allowed ? {rank:3,distance} : null;
}
async function locations() {
  if (!locationsPromise) {
    const promise = fetch('/locations.json').then(r => { if(!r.ok) throw new Error('Kunne ikke laste stedskoder'); return r.json(); })
      .then(items => items.map(item => ({...item, name: placeName(item.name)})));
    locationsPromise = promise;
    // A failed load is tried again next time instead of being remembered.
    promise.then(items => { locationNameByCode = new Map(items.map(item => [item.code, item.name]));
      blockpostSet = new Set(items.filter(item => item.kind === 'Blokkpost').map(item => item.code)); },
      () => { if (locationsPromise === promise) locationsPromise = null; });
  }
  return locationsPromise;
}
export async function searchLocations(q, limit=15) {
  const items = await locations();
  const needle = searchKey(String(q).trim());
  if (!needle) return items.slice(0,limit);
  return items.map(item => {
    const score=locationSearchRank(item,needle);
    return score ? {...score,item} : null;
  }).filter(Boolean).sort((a,b)=>a.rank-b.rank || a.distance-b.distance || Boolean(a.item.search_secondary)-Boolean(b.item.search_secondary) || a.item.name.length-b.item.name.length || a.item.name.localeCompare(b.item.name,'no'))
    .slice(0,limit).map(x=>x.item);
}
export async function nearestLocation(lat, lon) {
  const p=new URLSearchParams({lat:String(lat),lon:String(lon)});
  const r=await fetch(`/api/nearest?${p}`); const data=await r.json();
  if(!r.ok) throw new Error(data?.detail || 'Fant ikke nærmeste jernbanested');
  const items=await locations();
  for(const feature of data.features || []) {
    const code=feature?.properties?.code;
    const found=items.find(item=>item.code===code);
    // distance: metres as the crow flies, shown beside the place.
    const distance=feature.properties.distance;
    if(found) return Number.isFinite(distance) ? {...found,distance} : found;
  }
  throw new Error('Fant ingen nærliggende jernbanesteder');
}
function deepValue(obj,key) {
  if(!obj || typeof obj!=='object') return null;
  if(Object.prototype.hasOwnProperty.call(obj,key)) return obj[key];
  for(const value of Object.values(obj)) { const found=deepValue(value,key); if(found!=null) return found; }
  return null;
}
const isoClock = iso => iso ? String(iso).slice(11,16) : null;
const isoDate = iso => iso ? String(iso).slice(0,10) : null;
// Bane NOR marks a point «passing» when nothing is done there, also where the
// train is planned to stand still, for example waiting for a train the other
// way on a single track (5782 at Lassemoen 02:18–02:34). With a minute or more
// between planned arrival and departure, the train stops there.
function plannedDwell(arrival, departure) {
  const dwell=Date.parse(departure || '')-Date.parse(arrival || '');
  return Number.isFinite(dwell) && dwell>=60000;
}
function parseCall(call={}, state='planned') {
  const aimedArr=call.AimedArrivalTime || '', aimedDep=call.AimedDepartureTime || '';
  const expectedArr=call.ExpectedArrivalTime || '', expectedDep=call.ExpectedDepartureTime || '';
  const actualArr=call.ActualArrivalTime || '', actualDep=call.ActualDepartureTime || '';
  const planned=aimedDep || aimedArr, expected=expectedDep || expectedArr, actual=actualDep || actualArr;
  // Only the arrival or only the departure can be cancelled: 2388 came to
  // Koppang and went no further (departure cancelled), and came to Rena to go
  // on from there (arrival cancelled). The stop is cancelled when both are.
  const arrivalStatus=String(call.ArrivalStatus || '').toLowerCase(), departureStatus=String(call.DepartureStatus || '').toLowerCase();
  const arrivalCancelled=arrivalStatus==='cancelled', departureCancelled=departureStatus==='cancelled';
  const partly=(arrivalCancelled && departureStatus && !departureCancelled) || (departureCancelled && arrivalStatus && !arrivalCancelled);
  const raw=partly ? (arrivalCancelled ? call.DepartureStatus : call.ArrivalStatus) : (call.DepartureStatus || call.ArrivalStatus || '');
  const cancelled=!partly && (String(raw).toLowerCase()==='cancelled' || String(deepValue(call,'Cancellation') || '').toLowerCase()==='true');
  return {
    code:call.StopPointRef || '', name:locationNameByCode.get(call.StopPointRef) || placeName(call.StopPointName) || call.StopPointRef || '',
    planned_iso:planned, expected_iso:expected, actual_iso:actual,
    aimed_arrival_iso:aimedArr, aimed_departure_iso:aimedDep,
    expected_arrival_iso:expectedArr, expected_departure_iso:expectedDep,
    actual_arrival_iso:actualArr, actual_departure_iso:actualDep,
    planned:isoClock(planned), expected:isoClock(expected), actual:isoClock(actual),
    platform:call.DeparturePlatformName || call.ArrivalPlatformName || '',
    passing:[call.DepartureBoardingActivity,call.ArrivalBoardingActivity].some(v=>String(v || '').toLowerCase()==='passthru') && !plannedDwell(aimedArr,aimedDep),
    status_raw:cancelled?'cancelled':raw, state,
    ...(partly && arrivalCancelled?{arrival_cancelled:true}:{}),...(partly && departureCancelled?{departure_cancelled:true}:{}),
    ...(String(call.PredictionInaccurate || '').toLowerCase()==='true'?{prediction_inaccurate:true}:{}),
  };
}
function category(feature='', product='', operator='') {
  if(operator==='BN') return 'Bane NOR-bestilt';
  if(operator==='FLY') return 'Persontog';
  const f=String(feature).toLowerCase(), p=String(product).toUpperCase();
  if(p==='A2') return 'Bane NOR-bestilt';
  if(f==='freighttrain' || f==='goodstrain') return 'Godstog';
  if(f==='passengertrain') return 'Persontog';
  if(p==='GMB') return 'Godstog';
  if(['LT','RT','CH','CHT'].includes(p)) return 'Persontog';
  return 'Ukjent';
}
function delayMinutes(call, eventType='auto') {
  const useArrival=eventType==='arrival' || (eventType==='auto' && callHasArrival(call));
  const planned=useArrival?call?.aimed_arrival_iso:(call?.aimed_departure_iso || call?.planned_iso);
  const expected=useArrival?(call?.actual_arrival_iso || call?.expected_arrival_iso):
    (call?.actual_departure_iso || call?.expected_departure_iso || call?.expected_iso);
  if(!planned || !expected) return null;
  return clockDelay(planned,expected);
}
// Minutes late (negative when early) as the clocks shown differ, seconds
// dropped, as Balise counts: planned 17:40:50, expected 17:42:40 is 2 min late.
function clockDelay(planned, real) {
  const a=Date.parse(planned || ''), b=Date.parse(real || '');
  if(!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.floor(b/60000)-Math.floor(a/60000);
}
function delayStatus(call, eventType='auto') {
  const raw=String(call?.status_raw || '').toLowerCase();
  if(raw==='cancelled') return 'Innstilt';
  // A stop with only its arrival or its departure cancelled: cancelled on the
  // board of that event.
  const useArrival=eventType==='arrival' || (eventType==='auto' && !callHasDeparture(call));
  if(useArrival ? call?.arrival_cancelled : call?.departure_cancelled) return 'Innstilt';
  const delay=delayMinutes(call,eventType);
  if(delay!=null && delay<=0) return null;
  if(delay!=null && delay>=1) return `Forsinket +${delay} min`;
  if(raw==='delayed') return 'Forsinket';
  return null;
}
function callHasDeparture(call) {
  return Boolean(call?.aimed_departure_iso || call?.expected_departure_iso || call?.actual_departure_iso);
}
function callIsRecorded(call) {
  return call?.state==='recorded' || call?.reached===true;
}
function callHasPassed(call) {
  if(!call) return false;
  // At a stop with a scheduled departure, arrival alone must not count as passed.
  // This keeps a passenger train at the platform as active until it actually departs.
  if(callHasDeparture(call)) return Boolean(call.actual_departure_iso || (callIsRecorded(call) && !call.awaiting_departure));
  // At the final stop there is no departure; actual arrival completes the call.
  return Boolean(call.actual_arrival_iso || call.actual_iso || callIsRecorded(call));
}
// Togkart registers a set at its first station long before it leaves (3701
// at Drammen 00:36 for 04:02): that is no start. Come to a station further
// on, it has started, also while it stands there (2388 at Rena).
function journeyStarted(journey) {
  return Boolean(journey?.route?.some((call,index) => call.state==='recorded' && (!call.awaiting_departure || index>0) &&
    (call.actual_departure_iso || call.actual_arrival_iso || call.actual_iso)));
}
// Expected delay (whole minutes) for a journey that has not started yet, or null.
export function forecastDelayMinutes(journey, call, eventType='auto') {
  if(journeyStarted(journey)) return null;
  const delay=delayMinutes(call,eventType);
  return delay!=null && delay>=1 ? delay : null;
}
function journeyHasPassedCall(journey, call) {
  if(callHasPassed(call)) return true;
  const index=journey?.route?.indexOf(call) ?? -1;
  if(index<0) return false;
  return journey.route.slice(index+1).some(later=>
    Boolean(later.actual_departure_iso || later.actual_arrival_iso || later.actual_iso));
}
// «Ankommet» only where the train ends. The location's own ET holds only the
// calls there, so the last call in the route need not be the destination:
// 2382 Røros–Hamar, read from Røros' ET, has Røros as its only call. A call
// with a departure and no arrival is where it starts, and a known destination
// elsewhere says it goes on.
function passedStatus(journey, call) {
  const startsHere=Boolean(call?.aimed_departure_iso && !call?.aimed_arrival_iso);
  const endsElsewhere=Boolean(journey?.destination_ref && call?.code && call.code!==journey.destination_ref);
  const isDestination=journey?.route?.at(-1)===call && !startsHere && !endsElsewhere;
  return isDestination && Boolean(call?.actual_arrival_iso || call?.actual_iso || callIsRecorded(call)) ? 'Ankommet' : 'Passert';
}
// An earlier day in the archive says only what was registered. Where the
// train came but no departure was registered, or where it never was
// registered, nothing is known: it is not standing there still (713 at
// Jåttåvågen 22.12: came 01:07, no departure registered).
function archivedCallStatus(journey, call, eventType) {
  if(!journey?.archived || !call) return '';
  const arrivalBoard=eventType==='arrival' || (eventType==='auto' && !callHasDeparture(call));
  if(!isRegistered(call)) return 'Ikke registrert';
  if(!arrivalBoard && callHasDeparture(call) && !call.actual_departure_iso && !call.departure_cancelled) return 'Avgang ikke registrert';
  return '';
}
// Earlier days from the archive: what was registered, and nothing worked out
// from the clock now.
export function markArchived(dataset) {
  return dataset ? {...dataset,journeys:(dataset.journeys || []).map(journey=>({...journey,archived:true}))} : dataset;
}
export function journeyCallStatus(journey, call, eventType='auto') {
  if(journey?.cancelled) return 'Innstilt';
  const delayed=delayStatus(call,eventType);
  if(delayed==='Innstilt') return delayed;
  if(journeyHasPassedCall(journey,call)) return passedStatus(journey,call);
  const archived=archivedCallStatus(journey,call,eventType);
  if(archived) return archived;
  // Before the first recorded movement, the train is still only planned. Bane NOR
  // may already publish an expected delay (a forecast); that is not a real delay yet,
  // so it is exposed separately via forecastDelayMinutes() instead of as the status.
  if(!journeyStarted(journey)) return 'Planlagt';
  if(delayed) return delayed;
  return 'I rute';
}
export function smFallbackStatus(call, eventType='auto') {
  const delayed=delayStatus(call,eventType);
  if(delayed==='Innstilt') return delayed;
  if(callHasPassed(call)) return callHasDeparture(call)?'Passert':'Ankommet';
  if(delayed) return delayed;
  // Stop Monitoring alone does not tell us whether the journey has actually begun.
  // The ET enrichment below upgrades started journeys to "I rute".
  return 'Planlagt';
}
// ET with our own place names: the location list is loaded alongside the feed.
async function etFrom(textPromise) {
  const [text] = await Promise.all([textPromise, locations().catch(() => null)]);
  return parseEt(text);
}
// Bane NOR moves calls to «recorded» once their time has gone, also where
// the train is never registered (Røros–Støren). Such a call counts as passed
// only when the train is registered at a call further on; until then it is
// still ahead of the train as far as anyone knows.
// The location's own ET leaves out the calls it does not need, so whether
// the journey goes on is told by its destination as well.
function withUncertainPassingsAhead(route, destinationRef='') {
  const goesOn=route.some(call=>call.state==='estimated') || Boolean(destinationRef && route.at(-1)?.code!==destinationRef);
  if(!goesOn) return route;
  const lastActual=route.findLastIndex(call=>call.actual_arrival_iso || call.actual_departure_iso || call.actual_iso);
  return route.map((call,index)=>index>lastActual && call.state==='recorded' &&
    !(call.actual_arrival_iso || call.actual_departure_iso || call.actual_iso) ? {...call,state:'estimated'} : call);
}
function parseEt(xml) {
  const root=parser.parse(xml); const service=root?.Siri?.ServiceDelivery || {};
  const delivery=service.EstimatedTimetableDelivery || {};
  // Bane NOR did not answer, and the server asked Entur (src/entur-live.js).
  const entur=service.ProducerRef==='Entur';
  const frames=arr(delivery.EstimatedJourneyVersionFrame); const journeys=[];
  for(const frame of frames) for(const elem of arr(frame?.EstimatedVehicleJourney)) {
    const operator=elem?.OperatorRef || '', product=elem?.ProductCategoryRef || '', feature=elem?.ServiceFeatureRef || '';
    const route=withUncertainPassingsAhead([...arr(elem?.RecordedCalls?.RecordedCall).map(c=>parseCall(c,'recorded')),
      ...arr(elem?.EstimatedCalls?.EstimatedCall).map(c=>parseCall(c,'estimated'))],String(elem?.DestinationRef || ''));
    if(!route.length) continue;
    const id=elem?.DatedVehicleJourneyRef || ''; const trainNo=elem?.VehicleRef || String(id).split(':')[0] || '–';
    journeys.push({journey_id:id || `${trainNo}:${route[0]?.planned_iso || ''}`,train_no:trainNo,line:elem?.LineRef || '',
      operator_code:operator,operator:OPERATOR_NAMES[operator] || operator || '',category:category(feature,product,operator),
      origin:placeName(elem?.OriginName) || route[0].name,destination:placeName(elem?.DestinationName) || route.at(-1).name,direction_ref:elem?.DirectionRef || '',
      ...(elem?.DestinationRef?{destination_ref:String(elem.DestinationRef)}:{}),
      ...(String(elem?.PartlyCancelled || '').toLowerCase()==='true'?{partly_cancelled:true}:{}),
      product,feature,route,cancelled:String(elem?.Cancellation || '').toLowerCase()==='true' || route.every(call=>call.status_raw==='cancelled'),
      source:entur?'Entur SIRI ET':'Bane NOR SIRI ET'});
  }
  return {journeys,source_time:delivery.ResponseTimestamp || service.ResponseTimestamp || null,...(entur?{entur:true}:{})};
}
function parsePt(xml) {
  const root=parser.parse(xml); const service=root?.Siri?.ServiceDelivery || {}; const delivery=service.ProductionTimetableDelivery || {};
  const journeys=[];
  for(const frame of arr(delivery.DatedTimetableVersionFrame)) {
    const operator=frame?.OperatorRef || '', line=frame?.LineRef || '', direction=frame?.DirectionRef || '';
    for(const elem of arr(frame?.DatedVehicleJourney)) {
      const id=elem?.DatedVehicleJourneyCode || '–', trainNo=String(id).split(':')[0] || '–';
      const product=elem?.ProductCategoryRef || '', feature=elem?.ServiceFeatureRef || '';
      const route=arr(elem?.DatedCalls?.DatedCall).map(c=>parseCall(c,'planned')); if(!route.length) continue;
      journeys.push({journey_id:id,train_no:trainNo,line,operator_code:operator,operator:OPERATOR_NAMES[operator] || operator || '',
        category:category(feature,product,operator),origin:route[0].name,destination:route.at(-1).name,direction_ref:direction,
        product,feature,route,cancelled:String(elem?.Cancellation || '').toLowerCase()==='true' || route.every(call=>call.status_raw==='cancelled'),
        source:'Bane NOR SIRI PT'});
    }
  }
  return {journeys,source_time:delivery.ResponseTimestamp || service.ResponseTimestamp || null};
}
// Creating an Intl.DateTimeFormat is slow, and an archived day has some
// hundred thousand times to convert, so the formatters are made once.
const OSLO_PARTS_FORMAT=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Europe/Oslo',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
});
const OSLO_OFFSET_FORMAT=new Intl.DateTimeFormat('en-US',{timeZone:'Europe/Oslo',timeZoneName:'longOffset'});
const offsetCache=new Map();
function epochOsloIso(value) {
  if(!value) return '';
  const d=new Date(Number(value)*1000);
  if(Number.isNaN(d.getTime())) return '';
  const parts=Object.fromEntries(OSLO_PARTS_FORMAT.formatToParts(d).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
  const date=`${parts.year}-${parts.month}-${parts.day}`, time=`${parts.hour}:${parts.minute}:${parts.second}`;
  return `${date}T${time}${offsetFor(date,`${parts.hour}:${parts.minute}`)}`;
}
function togkartCategory(fare) {
  // Journeys archived from SIRI ET carry SIRI's own service feature.
  if(fare?.service_feature) return category(fare.service_feature,fare.train_type || '',fare.company || '');
  if(fare?.company==='BN') return 'Bane NOR-bestilt';
  const kind=String(fare?.train_kind || '').toUpperCase();
  if(kind==='AT' || kind==='TRT') return 'Bane NOR-bestilt';
  if(kind==='GT' || kind==='EGT') return 'Godstog';
  if(kind==='PT' || kind==='EPT') return 'Persontog';
  return category('',fare?.train_type || '',fare?.company || '');
}
// Togkart names the depot the set runs to or from empty (406 Trondheim S–Oslo S
// has destination LOD, Lodalen). Where the route ends or starts at a station
// with no departure or no arrival, and the named place is not one of its
// stops, the train ends or starts there.
function fareEnd(code, call, end, names) {
  const named=names.get(code) || code || '';
  if(!call) return named || '';
  const terminal=end==='end' ? call.aimed_arrival_iso && !call.aimed_departure_iso : call.aimed_departure_iso && !call.aimed_arrival_iso;
  return !named || (terminal && code && call.code!==code) ? call.name : named;
}
export async function parseTogkart(data) {
  const locs=await locations(), names=new Map(locs.map(x=>[x.code,x.name]));
  const journeys=[];
  for(const fare of data?.Fares || []) {
    const stops=fare.stops || [];
    const currentIndex=Number(fare.stopindex);
    const route=stops.map((stop,index)=>{
      const aimedArr=epochOsloIso(stop.sta), aimedDep=epochOsloIso(stop.std);
      const expectedArr=epochOsloIso(stop.eta);
      const actualArr=epochOsloIso(stop.ata);
      // At the first station Togkart registers the set coming in long before
      // it leaves (2382 at Røros 07:36 for 08:22). That is no arrival of this
      // train: without a scheduled arrival it makes no arrival on the board
      // and no time of its own, only that the train stands there.
      const setArrival=index===0 && !aimedArr && Boolean(aimedDep);
      const shownArr=setArrival?'':actualArr;
      // Togkart can report an operational movement after arrival at the
      // terminal. Without a scheduled departure it is not a passenger event.
      const terminalWithoutDeparture=index===stops.length-1 && !aimedDep;
      const expectedDep=terminalWithoutDeparture?'':epochOsloIso(stop.etd);
      const actualDep=terminalWithoutDeparture?'':epochOsloIso(stop.atd);
      const planned=aimedDep || aimedArr, expected=expectedDep || expectedArr, actual=actualDep || shownArr;
      // Togkart marks a stop Y when the train does not call there at all, A
      // when only its arrival is cancelled and D when only its departure is:
      // 2389 was cancelled Rena–Koppang, D at Rena and A at Koppang, and came
      // to Koppang to go on from there.
      const cancelCode=String(stop.cancel || 'N').toUpperCase();
      const cancelled=cancelCode!=='N' && cancelCode!=='A' && cancelCode!=='D';
      return {
        code:stop.city || '', name:names.get(stop.city) || stop.city || '',
        planned_iso:planned, expected_iso:expected, actual_iso:actual,
        aimed_arrival_iso:aimedArr, aimed_departure_iso:aimedDep,
        expected_arrival_iso:expectedArr, expected_departure_iso:expectedDep,
        actual_arrival_iso:shownArr, actual_departure_iso:actualDep,
        // Only for the train view: when the train stood ready at the platform.
        ...(setArrival && actualArr?{set_arrival_iso:actualArr}:{}),
        planned:isoClock(planned), expected:isoClock(expected), actual:isoClock(actual),
        platform:String(stop.track ?? stop.planned_track ?? ''), passing:String(stop.activity || '').toUpperCase()==='P' && !plannedDwell(aimedArr,aimedDep),
        status_raw:cancelled?'cancelled':'',
        ...(cancelCode==='A'?{arrival_cancelled:true}:{}),...(cancelCode==='D'?{departure_cancelled:true}:{}),
        state:(actualArr || actualDep || (Number.isInteger(currentIndex) && index===stops.length-1 && currentIndex>=index))?'recorded':'estimated',
        reached:Number.isInteger(currentIndex) && index===stops.length-1 && currentIndex>=index,
        // Arrived, but the scheduled departure has not happened yet: the train is
        // still at the platform. Togkart also records a set's arrival at the first
        // stop long before it leaves (3701 at Drammen 00:36 for 04:02).
        ...(actualArr && !actualDep && aimedDep && cancelCode!=='D' ? {awaiting_departure:true} : {}),
        activity:stop.activity || ''
      };
    });
    if(!route.length) continue;
    const operator=fare.company || '';
    journeys.push({
      journey_id:fare.train_id || `${fare.train_no || '–'}:${isoDate(route[0]?.planned_iso || '')}`,
      train_no:String(fare.train_no ?? '–'), line:fare.line_no || '', operator_code:operator,
      operator:OPERATOR_NAMES[operator] || fare.company_name || operator || '', category:togkartCategory(fare),
      origin:fareEnd(fare.origin,route[0],'start',names),
      destination:fareEnd(fare.destination,route.at(-1),'end',names),
      direction_ref:'', product:fare.train_type || '', feature:fare.train_kind || '', route,
      source:fare.source || 'Bane NOR Togkart'
    });
  }
  return {journeys,source_time:new Date().toISOString()};
}

function selectedCall(journey, code) { return journey.route.find(c=>c.code===code) || null; }
function callSortTime(call) {
  return Date.parse(call?.aimed_departure_iso || call?.aimed_arrival_iso || call?.planned_iso ||
    call?.expected_departure_iso || call?.expected_arrival_iso || call?.expected_iso || call?.actual_iso || '');
}
// Every distinct passing of a station on a journey. Calls closer than
// OCCURRENCE_GAP_MINUTES are one passing (feeds sometimes list a stop twice);
// the most informative call of such a group represents it.
export function locationOccurrences(journey, code) {
  const calls=journey.route.filter(call=>call.code===code);
  if(calls.length<=1) return calls;
  const groups=[];
  for(const call of [...calls].sort((a,b)=>(callSortTime(a) || 0)-(callSortTime(b) || 0))) {
    const time=callSortTime(call), last=groups.at(-1);
    if(last && (!Number.isFinite(time) || !Number.isFinite(last.time) || time-last.time<OCCURRENCE_GAP_MINUTES*60000)) last.calls.push(call);
    else groups.push({time,calls:[call]});
  }
  return groups.map(group=>group.calls.find(call=>callHasPassed(call)) ||
    group.calls.find(call=>call.actual_iso || call.actual_arrival_iso || call.actual_departure_iso) || group.calls[0]);
}
// Identity of a row across feeds: the journey plus which passing of the station.
export function itemKey(item) {
  return `${item.journey_id}${item.occurrence ? `#${item.occurrence}` : ''}`;
}
// Rows from yesterday (shown just after midnight) sort before today's rows.
export function compareItems(a, b) {
  return (Number(a.day_offset) || 0)-(Number(b.day_offset) || 0) || String(a.time).localeCompare(String(b.time)) ||
    String(a.train_no).localeCompare(String(b.train_no),undefined,{numeric:true}) || (Number(a.occurrence) || 0)-(Number(b.occurrence) || 0);
}
function currentPosition(journey) { const recorded=journey.route.filter(c=>c.state==='recorded'); return recorded.at(-1) || null; }
function callHasArrival(call) {
  return Boolean(call?.aimed_arrival_iso || call?.expected_arrival_iso || call?.actual_arrival_iso);
}
function callHasEvent(call, eventType='auto') {
  if(eventType==='arrival') return callHasArrival(call);
  if(eventType==='departure') return callHasDeparture(call);
  return callHasArrival(call) || callHasDeparture(call);
}
function callIso(call, eventType='auto') {
  if(!call) return '';
  if(eventType==='arrival' || (eventType==='auto' && callHasArrival(call))) {
    return call.actual_arrival_iso || call.expected_arrival_iso || call.aimed_arrival_iso || '';
  }
  return call.actual_departure_iso || call.expected_departure_iso || call.aimed_departure_iso || call.actual_iso || call.expected_iso || call.planned_iso || '';
}
function activeUntilIso(call, eventType='auto') {
  const eventIso=callIso(call,eventType);
  if(eventType!=='arrival' || call?.actual_departure_iso) return eventIso;
  const departureIso=call?.expected_departure_iso || call?.aimed_departure_iso || '';
  const eventTime=new Date(eventIso).getTime(), departureTime=new Date(departureIso).getTime();
  return Number.isFinite(departureTime) && (!Number.isFinite(eventTime) || departureTime>eventTime) ? departureIso : eventIso;
}
export function callDisplayTimes(call, eventType='auto') {
  if(eventType==='arrival' || (eventType==='auto' && callHasArrival(call))) return {
    planned:isoClock(call.aimed_arrival_iso || call.planned_iso), expected:isoClock(call.expected_arrival_iso || call.expected_iso),
    actual:isoClock(call.actual_arrival_iso || call.actual_iso)
  };
  return {
    planned:isoClock(call.aimed_departure_iso || call.planned_iso), expected:isoClock(call.expected_departure_iso || call.expected_iso),
    actual:isoClock(call.actual_departure_iso || call.actual_iso)
  };
}
export function callWindowState(call, selectedDate, fromTime, toTime, includeOverdue=false, eventType='auto') {
  if(!callHasEvent(call,eventType)) return {include:false,clock:null,overdue:false};
  const iso=callIso(call,eventType); if(!iso || isoDate(iso)!==selectedDate) return {include:false,clock:null,overdue:false};
  const clock=isoClock(iso); if(!clock || clock>toTime) return {include:false,clock,overdue:false};
  if(clock>=fromTime) return {include:true,clock,overdue:false};
  if(!includeOverdue || callHasPassed(call) || delayStatus(call,eventType)==='Innstilt') return {include:false,clock,overdue:false};
  const useArrival=eventType==='arrival' || (eventType==='auto' && callHasArrival(call));
  const actualEvent=useArrival?call.actual_arrival_iso:(call.actual_departure_iso || call.actual_iso);
  // An arrival is still active while the train is waiting for a later expected
  // departure. Start the no-information timeout at that departure instead.
  const activeUntil=activeUntilIso(call,eventType);
  const now=new Date(zonedIso(selectedDate,fromTime)).getTime();
  const activeUntilTime=new Date(activeUntil).getTime();
  const unconfirmedAge=Number.isFinite(now) && Number.isFinite(activeUntilTime)?(now-activeUntilTime)/60000:minutes(fromTime)-minutes(clock);
  if(!actualEvent && unconfirmedAge>=UNCONFIRMED_OVERDUE_MINUTES) return {include:false,clock,overdue:false};
  const plannedIso=useArrival?call.aimed_arrival_iso:(call.aimed_departure_iso || call.planned_iso || '');
  const plannedClock=isoClock(plannedIso);
  const overdue=isoDate(plannedIso)===selectedDate && Boolean(plannedClock) && plannedClock<fromTime && plannedClock<=toTime;
  const alreadyArrived=useArrival && Boolean(call.actual_arrival_iso);
  return {include:overdue,clock,overdue:overdue && !alreadyArrived};
}
// Just after midnight a train from yesterday that is still unconfirmed must stay
// on today's board until the normal no-information timeout has passed.
function previousDayWindow(call, selectedDate, fromTime, eventType) {
  if(!callHasEvent(call,eventType)) return null;
  const iso=callIso(call,eventType);
  if(!iso || isoDate(iso)!==addDays(selectedDate,-1)) return null;
  if(callHasPassed(call) || delayStatus(call,eventType)==='Innstilt') return null;
  const useArrival=eventType==='arrival' || (eventType==='auto' && callHasArrival(call));
  if(useArrival?call.actual_arrival_iso:(call.actual_departure_iso || call.actual_iso)) return null;
  const age=(new Date(zonedIso(selectedDate,fromTime)).getTime()-new Date(activeUntilIso(call,eventType)).getTime())/60000;
  if(!(age>0 && age<UNCONFIRMED_OVERDUE_MINUTES)) return null;
  return {include:true,clock:isoClock(iso),overdue:true,day_offset:-1};
}
// A stop with no forecast of its own, ahead of the train, gets the delay at
// the nearest point with a forecast or a registration, before or after it:
// the stops where Bane NOR seldom registers trains (Røros–Støren), whose
// forecast in SIRI ET only repeats the timetable, and any other stop without
// a forecast. Glåmos goes by Røros just behind it, Kotsøy by Støren's
// forecast just ahead.
const plannedAt=call=>Date.parse(call?.aimed_arrival_iso || call?.aimed_departure_iso || call?.planned_iso || '');
function delayBetween(call,pairs) {
  for(const [real,planned] of pairs) {
    const minutes=clockDelay(call[planned],call[real]);
    if(minutes!=null) return minutes*60000;
  }
  return null;
}
// An arrival is measured against the planned arrival, a departure against
// the planned departure: 51 came to the platform at Oslo S 17:45, its first
// station, for a departure at 18:02, and is not 17 min early. The combined
// time only for a point with no arrival or departure of its own.
const registeredDelay=call=>delayBetween(call,[['actual_departure_iso','aimed_departure_iso'],['actual_arrival_iso','aimed_arrival_iso'],
  ...(call.actual_arrival_iso || call.actual_departure_iso ? [] : [['actual_iso','planned_iso']])]);
const forecastDelay=call=>delayBetween(call,[['expected_arrival_iso','aimed_arrival_iso'],['expected_departure_iso','aimed_departure_iso'],['expected_iso','planned_iso']]);
// The nearer in time of the two wins; at equal distance, the registration.
function nearestDelaySource(at,registered,forecast) {
  const options=[registered && {...registered,distance:Math.abs(at-registered.at)},forecast && {...forecast,distance:Math.abs(forecast.at-at)}]
    .filter(option=>option && option.delay!=null && Number.isFinite(option.distance));
  return options.sort((a,b)=>a.distance-b.distance || (a.kind==='recorded'?-1:1))[0] || null;
}
const isRegistered=call=>Boolean(call.actual_departure_iso || call.actual_arrival_iso || call.actual_iso);
const hasOwnForecast=call=>Boolean(call.expected_arrival_iso || call.expected_departure_iso || call.expected_iso);
// On Røros–Støren a forecast that only repeats the timetable says nothing.
// One that differs from it is Bane NOR's own, worked out from where the train
// is: Togkart had 416 at Rognes 17:35:56, planned 17:33:50, with no
// registration there.
const differs=(expected,aimed)=>{ const a=Date.parse(expected || ''), b=Date.parse(aimed || ''); return Number.isFinite(a) && Number.isFinite(b) && a!==b; };
const ownStretchForecast=call=>differs(call.expected_arrival_iso,call.aimed_arrival_iso) || differs(call.expected_departure_iso,call.aimed_departure_iso);
const realForecast=call=>hasOwnForecast(call) && (!noRegistrationStretch(call.code) || ownStretchForecast(call));
// Bane NOR has no real-time data here: a blokkpost, a station on
// Røros–Støren, or a point only the graphs have.
const noLiveData=call=>Boolean(call?.graph_point || blockpostSet.has(String(call?.code || '').toUpperCase()) || noRegistrationStretch(call?.code));
export function withNearestDelay(journey,now=Date.now()) {
  const route=journey?.route;
  if(!Array.isArray(route) || !route.length || journey.archived) return journey;
  const lastIndex=route.findLastIndex(isRegistered);
  if(lastIndex<0 || lastIndex===route.length-1) return journey;
  const last=route[lastIndex];
  let measured=registeredDelay(last), stalled=false;
  // Come to a station and not yet gone: it leaves at its time at the
  // earliest, however early it came (2389 at Koppang 17:14 for 17:42), and
  // later the longer it stands there.
  if(last.aimed_departure_iso && !last.actual_departure_iso && !last.passing && !last.departure_cancelled) {
    const departure=Date.parse(last.aimed_departure_iso);
    stalled=Number.isFinite(departure) && now-departure>=60000;
    measured=Math.max(measured ?? 0,0,Number.isFinite(departure)?now-departure:0);
  }
  // Still standing past its time, a forecast that only repeats the plan
  // further on says nothing: 2388 stood at Rena from 17:13 for 16:58, while
  // Togkart kept Hamar at 17:46.
  const forecastHere=call=>realForecast(call) && (!stalled || ownStretchForecast(call));
  // A point without real-time data (a blokkpost, a station on Røros–Støren,
  // a point only the graphs have) keeps its plan, or Bane NOR's own forecast
  // for it: no time is taken over from another point. When the train is late
  // at the point before it with real-time data, it gets a warning that it
  // may be late here too. A station with real-time data and no forecast
  // keeps its plan as well, as Bane NOR has it: 5782 passed Steinkjer 45 min
  // early, and Levanger is not taken to be 45 min early. Only a train
  // standing past its time is late at the stations after it, by at least as
  // long as it has stood.
  const registered={kind:'recorded',name:last.name || last.code,at:plannedAt(last),delay:measured};
  const standing=stalled && Boolean(last.actual_arrival_iso);
  // The point before this one that says most: Bane NOR's own forecast,
  // where it differs from the plan (416 expected at Rognes 2 min late), or
  // else where the train was last registered.
  const warningFor=index=>{
    const call=route.slice(lastIndex+1,index).findLast(earlier=>!isRegistered(earlier) && realForecast(earlier) && ownStretchForecast(earlier) &&
      String(earlier.status_raw || '').toLowerCase()!=='cancelled');
    const source=call ? {kind:'forecast',name:call.name || call.code,delay:forecastDelay(call)} :
      {kind:standing?'standing':'recorded',name:last.name || last.code,delay:measured};
    const minutes=source.delay!=null && source.delay>=60000 ? Math.floor(source.delay/60000) : 0;
    return minutes ? {kind:source.kind,name:source.name,minutes} : null;
  };
  // A forecast to go by: a stop of its own, not on a stretch where the
  // forecast only repeats the timetable.
  const forecastAt=index=>{
    const call=route.slice(index+1).find(later=>!isRegistered(later) && forecastHere(later) &&
      String(later.status_raw || '').toLowerCase()!=='cancelled');
    return call ? {kind:'forecast',name:call.name || call.code,at:plannedAt(call),delay:forecastDelay(call)} : null;
  };
  let changed=false;
  const estimated=route.map((call,index)=>{
    if(index<=lastIndex || String(call.status_raw || '').toLowerCase()==='cancelled') return call;
    if(noLiveData(call)) {
      if(realForecast(call)) return call;
      const warning=warningFor(index);
      if(!warning) return call;
      changed=true;
      return {...call,delay_warning:warning};
    }
    if(forecastHere(call) || !stalled) return call;
    const source=nearestDelaySource(plannedAt(call),registered,forecastAt(index));
    if(!source) return call;
    // Whole minutes, as the board counts them: a full minute late or early.
    // A train can come early, and pass a point early, but does not leave a
    // station it stops at before its time.
    const minutesOff=source.delay>=0?Math.floor(source.delay/60000):-Math.floor(-source.delay/60000);
    const arrivalShift=minutesOff*60000, departureShift=call.passing?arrivalShift:Math.max(0,arrivalShift);
    const shift=(iso,by)=>{ const at=Date.parse(iso || ''); return Number.isFinite(at)?epochOsloIso(Math.round((at+by)/1000)):''; };
    changed=true;
    const expected_arrival_iso=shift(call.aimed_arrival_iso,arrivalShift), expected_departure_iso=shift(call.aimed_departure_iso,departureShift);
    const expected_iso=call.aimed_arrival_iso ? expected_arrival_iso : shift(call.planned_iso || call.aimed_departure_iso,departureShift);
    const late=arrivalShift>0 || departureShift>0;
    return {...call,expected_arrival_iso,expected_departure_iso,expected_iso,expected:isoClock(expected_iso),
      status_raw:late?'delayed':call.status_raw==='delayed'?'':call.status_raw,estimated:true,
      delay_source:{kind:source.kind,name:source.name}};
  });
  return changed?{...journey,route:estimated}:journey;
}
// A point where trains are not registered: on Røros–Støren, or a block post.
// Once the time worked out for it has gone, what is known of the train says
// what it shows. Registered further on: «Passert» (journeyCallStatus). Still
// standing at the last station it came to: delayed, a minute more each
// minute. Gone from there with nothing after: «Trolig passert», never
// «Passert», as no one confirmed it.
const eventIso=(call,eventType)=>eventType==='departure' ?
  call.expected_departure_iso || call.aimed_departure_iso || call.expected_iso || call.planned_iso :
  call.expected_arrival_iso || call.aimed_arrival_iso || call.expected_departure_iso || call.aimed_departure_iso || call.expected_iso || call.planned_iso;
const plannedEventIso=(call,eventType)=>eventType==='departure' ?
  call.aimed_departure_iso || call.planned_iso : call.aimed_arrival_iso || call.aimed_departure_iso || call.planned_iso;
export function uncertainPointStatus(journey,call,eventType='auto',now=Date.now()) {
  if(!call || journey?.archived || isRegistered(call) || !(call.estimated || noLiveData(call))) return null;
  if(String(call.status_raw || '').toLowerCase()==='cancelled' || journey?.cancelled) return null;
  const route=journey?.route || [], index=route.indexOf(call), lastIndex=route.findLastIndex(isRegistered);
  if(index<0 || lastIndex<0 || lastIndex>index) return null;
  // A train late where it was last seen is not taken to have passed before
  // its time and that delay have both gone.
  const at=Date.parse(eventIso(call,eventType) || '')+(call.delay_warning?.minutes || 0)*60000;
  if(!Number.isFinite(at) || now<=at) return null;
  const last=route[lastIndex];
  const standing=Boolean(last.actual_arrival_iso) && !last.actual_departure_iso && !last.passing && !last.departure_cancelled;
  if(standing) {
    const planned=Date.parse(plannedEventIso(call,eventType) || '');
    const late=Number.isFinite(planned)?Math.floor(now/60000)-Math.floor(planned/60000):0;
    return {status:late>=1?`Forsinket +${late} min`:'I rute',expected_iso:epochOsloIso(Math.floor(now/60000)*60),standing_at:last.name || last.code};
  }
  return {status:'Trolig passert'};
}
// On a stretch where Bane NOR seldom registers trains, Stop Monitoring and
// ET only repeat the timetable there. The time and status come instead from
// the train's journey, from the delay where it was last registered.
// The time a journey was last registered anywhere.
const lastRegisteredAt=journey=>Math.max(0,...(journey.route || []).map(call=>
  Math.max(...[call.actual_departure_iso,call.actual_arrival_iso,call.actual_iso].map(iso=>Date.parse(iso || '') || 0))));
// A point the train gets no registration at: on Røros–Støren, and wherever
// its time or status is worked out from where it was registered. The source
// registered last wins:
// Togkart had 2389 at Koppang 17:14 when SIRI ET had it last at Rena.
export function estimateOnStretch(items=[],journeys=[],locationCode='',date='',eventType='arrival') {
  const stretch=noRegistrationStretch(locationCode);
  return items.map(item=>{
    if(!stretch && !/trolig/i.test(String(item.status || ''))) return item;
    if(item.actual_time || item.graph_only || /innstilt|ankommet/i.test(String(item.status || '')) ||
      (/passert/i.test(String(item.status || '')) && !/trolig/i.test(String(item.status || '')))) return item;
    // The source registered last first; on a tie Togkart, which has Bane
    // NOR's own times on the stretch, where SIRI ET only marks the stations passed.
    const own=journeys.filter(journey=>String(journey.train_no)===String(item.train_no) && lastRegisteredAt(journey)>0)
      .sort((a,b)=>lastRegisteredAt(b)-lastRegisteredAt(a) ||
        Number(/Togkart/.test(String(b.source || '')))-Number(/Togkart/.test(String(a.source || ''))));
    // Off the stretch a train taken to have passed is only kept back by a
    // source that registered it later, still standing at a station: Togkart
    // had 2389 at Koppang when SIRI ET had it last at Rena. Elsewhere Togkart's
    // times only repeat the plan once it has lost the train too (2388 to Hamar).
    if(!stretch) {
      const from=journeys.find(journey=>String(journey.train_no)===String(item.train_no) && journey.source===item.source);
      const last=own[0]?.route?.findLast(isRegistered);
      const standing=last && last.actual_arrival_iso && !last.actual_departure_iso && !last.passing && !last.departure_cancelled;
      const later=standing && (!from || lastRegisteredAt(own[0])-lastRegisteredAt(from)>=120000) ? own[0] : null;
      own.splice(0,own.length,...(later?[later]:[]));
    }
    for(const journey of own) {
      const estimate=queryDataset({journeys:[journey]},locationCode,date,'00:00','23:59',true,item.event_type==='departure'?'departure':eventType)
        .find(found=>found.planned_time===item.planned_time && !found.actual_time);
      if(!estimate || !(estimate.expected_time || estimate.delay_warning || /trolig|forsinket \+/i.test(String(estimate.status || '')))) continue;
      const {delay_source,delay_warning,...rest}=item;
      return {...rest,time:estimate.time,expected_time:estimate.expected_time,status:estimate.status,forecast_delay_minutes:null,
        unconfirmed_remaining_minutes:estimate.unconfirmed_remaining_minutes ?? null,
        ...(estimate.delay_source?{delay_source:estimate.delay_source}:{}),
        ...(estimate.delay_warning?{delay_warning:estimate.delay_warning}:{}),
        ...(estimate.standing_at?{standing_at:estimate.standing_at}:{})};
    }
    return item;
  });
}
// Only the departure or only the arrival is cancelled here. The first stop has
// no arrival and the last no departure, whatever the feed says of them.
function oneEventCancelled(journey, call) {
  const index=journey.route.indexOf(call);
  return {...(call?.departure_cancelled && index<journey.route.length-1?{departure_cancelled:true}:{}),
    ...(call?.arrival_cancelled && index>0?{arrival_cancelled:true}:{})};
}
// The train runs, but a stop or a stretch of its route is cancelled: 472 left
// Bodø on 28 December and went no further than Mosjøen, and on the board it
// said only «Avgått». As the train view's «Innstilt fra … til …», apart from a
// single point the train would only have passed.
export function partlyCancelled(journey) {
  if(!journey || journey.cancelled) return false;
  const route=journey.route || [], whole=call=>String(call.status_raw || '').toLowerCase()==='cancelled';
  if(route.length && route.every(whole)) return false;
  return Boolean(journey.partly_cancelled) ||
    route.some((call,index)=>whole(call) ? !call.passing : Boolean(call.departure_cancelled) && index<route.length-1);
}
export function queryDataset(dataset, locationCode, selectedDate, fromTime, toTime, includeOverdue=false, eventType='arrival') {
  const items=[];
  const nearMidnight=includeOverdue && minutes(fromTime)<UNCONFIRMED_OVERDUE_MINUTES;
  for(const registeredJourney of dataset.journeys) {
    const journey=withNearestDelay(registeredJourney), partly=partlyCancelled(registeredJourney);
    const occurrences=locationOccurrences(journey,locationCode);
    occurrences.forEach((call,occurrence)=>{
      let window=callWindowState(call,selectedDate,fromTime,toTime,includeOverdue,eventType);
      if(!window.include && nearMidnight) window=previousDayWindow(call,selectedDate,fromTime,eventType) || window;
      if(!window.include) return;
      const clock=window.clock;
      const current=currentPosition(journey);
      const uncertain=uncertainPointStatus(journey,call,eventType);
      const baseStatus=uncertain?.status || journeyCallStatus(journey,call,eventType);
      const display=uncertain?.expected_iso ? {...callDisplayTimes(call,eventType),expected:isoClock(uncertain.expected_iso)} : callDisplayTimes(call,eventType);
      const forecast=baseStatus==='Planlagt' && !window.overdue ? forecastDelayMinutes(journey,call,eventType) : null;
      const activeUntil=activeUntilIso(call,eventType);
      const now=new Date(zonedIso(selectedDate,fromTime)).getTime();
      const activeUntilTime=new Date(activeUntil).getTime();
      const unconfirmedAge=Number.isFinite(now) && Number.isFinite(activeUntilTime)?(now-activeUntilTime)/60000:minutes(fromTime)-minutes(clock);
      const terminal=['Passert','passert','Ankommet','Innstilt'].some(value=>String(baseStatus).includes(value));
      const unconfirmedRemaining=!terminal && !display.actual && unconfirmedAge>0 && unconfirmedAge<UNCONFIRMED_OVERDUE_MINUTES?
        UNCONFIRMED_OVERDUE_MINUTES-unconfirmedAge:null;
      items.push({journey_id:journey.journey_id,train_no:journey.train_no,line:journey.line,category:journey.category,
        operator:journey.operator,operator_code:journey.operator_code,origin:journey.origin,destination:journey.destination,
        direction_ref:journey.direction_ref,time:forecast && display.planned?display.planned:clock,planned_time:display.planned,expected_time:display.expected,actual_time:display.actual,
        active_until_time:isoClock(activeUntil),forecast_delay_minutes:forecast,
        ...(occurrence?{occurrence}:{}),...(window.day_offset?{day_offset:window.day_offset}:{}),
        platform:call.platform,passing:Boolean(call.passing),status:window.overdue && !uncertain && !String(baseStatus).includes('Forsinket')?'Forsinket':baseStatus,
        ...(String(baseStatus).includes('Innstilt') && String(journey.source || '').includes('SIRI')?{siri_cancelled:true}:{}),
        unconfirmed_remaining_minutes:unconfirmedRemaining,
        ...(call.delay_source && !/Passert|passert|Ankommet|Innstilt/.test(String(baseStatus))?{delay_source:call.delay_source}:{}),
        ...(partly?{partly_cancelled:true}:{}),...oneEventCancelled(journey,call),
        ...(uncertain?.standing_at?{standing_at:uncertain.standing_at}:{}),
        ...(call.delay_warning && !terminal && !uncertain?.standing_at?{delay_warning:call.delay_warning}:{}),
        current_location:current?.name || null,current_location_code:current?.code || null,source:journey.source,event_type:eventType});
    });
  }
  items.sort(compareItems);
  return items;
}
// keepCompleted: a board that looks back in time keeps the trains that have
// arrived, so they stand there as «Ankommet» instead of leaving the board.
export function filterLiveItems(items, fromTime, toTime, includeEarlier=true, keepCompleted=false) {
  // Minutes on the selected day; yesterday's rows (day_offset -1) are negative.
  const itemMinutes=item=>minutes(item.time)-(Number(item.day_offset)<0?1440:0);
  const beforeFrom=item=>Number(item.day_offset)<0 || item.time<fromTime;
  const referenceMinutes=item=>{
    const event=itemMinutes(item), offset=Number(item.day_offset)<0?1440:0;
    const active=item.active_until_time?minutes(item.active_until_time)-offset:event;
    return active<event?active+1440:Math.max(event,active);
  };
  return items.filter(item=>{
    if(!item.time || (!(Number(item.day_offset)<0) && item.time>toTime)) return false;
    const status=String(item.status || '').toLowerCase();
    // An actual terminal arrival completes the journey immediately. In
    // particular, do not retain an early arrival until its scheduled time.
    if(status.includes('ankommet') && !status.includes('trolig') && !keepCompleted) return false;
    if(!beforeFrom(item)) return true;
    // «Trolig passert» stays a while, as a train not confirmed does.
    if(status.includes('trolig')) return includeEarlier && minutes(fromTime)-referenceMinutes(item)<UNCONFIRMED_OVERDUE_MINUTES;
    if(status.includes('passert')) return false;
    if(!includeEarlier) return false;
    // Keep upcoming cancellations on the board, but remove them once their
    // scheduled time has passed just like other completed calls.
    if(status.includes('innstilt')) return false;
    const unconfirmedAge=minutes(fromTime)-referenceMinutes(item);
    return Boolean(item.actual_time) || unconfirmedAge<UNCONFIRMED_OVERDUE_MINUTES;
  }).map(item=>{
    const status=String(item.status || '').toLowerCase();
    if(status.includes('passert') || status.includes('innstilt') || status.includes('trolig')) {
      return {...item,unconfirmed_remaining_minutes:null};
    }
    if(beforeFrom(item) && !item.actual_time) {
      const unconfirmedAge=minutes(fromTime)-referenceMinutes(item);
      if(unconfirmedAge>0) return {...item,status:status.includes('forsinket')?item.status:'Forsinket',
        unconfirmed_remaining_minutes:UNCONFIRMED_OVERDUE_MINUTES-unconfirmedAge};
    }
    return item;
  });
}
export function applyDownstreamConfirmations(items=[], journeys=[], locationCode='') {
  const byId=new Map();
  for(const journey of journeys) {
    if(!journey?.journey_id || !Array.isArray(journey.route)) continue;
    byId.set(journey.journey_id,[...(byId.get(journey.journey_id) || []),journey]);
  }
  const confirmedPast=(journey,occurrence)=>{
    const call=locationOccurrences(journey,locationCode)[occurrence];
    if(!call) return false;
    if(callHasPassed(call) || call.actual_arrival_iso || call.actual_iso) return true;
    const index=journey.route.indexOf(call);
    // Only stops after this passing count; later passings of the same station
    // belong to their own rows.
    return journey.route.slice(index+1).some(later=>later.code!==locationCode &&
      Boolean(later.actual_departure_iso || later.actual_arrival_iso || later.actual_iso));
  };
  return items.map(item=>{
    const status=String(item.status || '').toLowerCase();
    if(item.actual_time || ['passert','ankommet','innstilt'].some(value=>status.includes(value))) return item;
    const passed=(byId.get(item.journey_id) || []).some(journey=>confirmedPast(journey,Number(item.occurrence) || 0));
    return passed?{...item,status:'Passert',unconfirmed_remaining_minutes:null,confirmed_downstream:true}:item;
  });
}

const knownPlatform = value => String(value ?? '').trim();
const platformFromSiri = item => knownPlatform(item?.siri_platform ??
  (['Bane NOR SIRI SM','Bane NOR SIRI ET'].includes(item?.source) ? item.platform : ''));

const journeyDate=item=>String(item?.journey_id || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || null;
// Different feeds may use different journey ids for the same train. Matching by
// train number is only safe for the same date and (almost) the same time.
function sameTrainCandidate(a, b) {
  const dateA=journeyDate(a), dateB=journeyDate(b);
  // A route graph dates a train by the day of the graph it is drawn in; the
  // live feeds by the day it set off. After midnight (41621 past Disenå 02:58,
  // set off 21.12) the graph's day is the next one.
  const overMidnight=(graph,live)=>Boolean(graph.graph_only) && !live.graph_only && journeyDate(graph)===addDays(journeyDate(live),1);
  if(dateA && dateB && dateA!==dateB && !overMidnight(a,b) && !overMidnight(b,a)) return false;
  if((Number(a.day_offset) || 0)!==(Number(b.day_offset) || 0)) return false;
  return clockDistance(a.planned_time || a.time,b.planned_time || b.time)<=90;
}
export function mergeLiveItems(plannedItems=[], smItems=[], togkartItems=[]) {
  const merged=new Map(), keysByTrainNumber=new Map();
  const trainKey=item=>`${String(item?.train_no || '').trim()}#${Number(item?.occurrence) || 0}`;
  const put=(item,live=false)=>{
    const number=trainKey(item), ownKey=itemKey(item);
    const existingKey=merged.has(ownKey)?ownKey:
      (keysByTrainNumber.get(number) || []).find(key=>merged.has(key) && sameTrainCandidate(merged.get(key),item));
    const base=existingKey?merged.get(existingKey):null;
    const key=item.journey_id?ownKey:existingKey || `train:${number}`;
    if(existingKey && existingKey!==key) merged.delete(existingKey);
    const category=item.category && item.category!=='Ukjent'?item.category:base?.category;
    const operator=item.operator && item.operator!=='Ukjent'?item.operator:base?.operator;
    if(base) {
      const next={...base,...item,...(live?{graph_fallback:false}:{}),
        ...((base.graph_only || item.graph_only) && live?{graph_only:false}:{})};
      // A later feed can lag behind Togkart at the terminal and still report
      // the call as planned/delayed. Never discard already observed completion
      // evidence, otherwise the generic 30-minute no-information timeout keeps
      // an arrived train on the board.
      const baseStatus=String(base.status || '').toLowerCase();
      const itemStatus=String(item.status || '').toLowerCase();
      if((baseStatus.includes('ankommet') || baseStatus.includes('passert')) &&
        !itemStatus.includes('ankommet') && !itemStatus.includes('passert')) next.status=base.status;
      // Stop Monitoring says «Planlagt» when it does not know whether the train
      // has set off; ET upgrades that, but ET has no freight trains. When
      // Togkart has the train running (5782 past Svenningdal), it is running.
      else if(live && itemStatus==='planlagt' && /^(i rute|forsinket)/.test(baseStatus)) {
        next.status=base.status;
        next.forecast_delay_minutes=null;
        if(!item.current_location && base.current_location) next.current_location=base.current_location;
      }
      // SIRI past the time without knowing how late («Forsinket», «Trolig
      // passert») while Togkart has a time: Togkart's time stands (2388 to
      // Hamar while it stood at Rena, SIRI ET without times).
      else if(live && !item.actual_time && /^(forsinket|trolig passert)$/.test(itemStatus) &&
        (!item.expected_time || item.expected_time===item.planned_time) && base.expected_time && base.expected_time!==base.planned_time) {
        for(const field of ['time','expected_time','status','delay_source','delay_warning','standing_at']) if(base[field]!=null) next[field]=base[field];
      }
      if(!item.actual_time && base.actual_time) next.actual_time=base.actual_time;
      for(const [field,value] of Object.entries({
        origin:item.origin || base.origin,destination:item.destination || base.destination,
        operator:operator || item.operator,category:category || item.category,
        line:item.line || base.line,direction_ref:item.direction_ref || base.direction_ref,
      })) if(value!=null && value!=='') next[field]=value;
      const siriPlatform=platformFromSiri(item) || platformFromSiri(base);
      const platform=siriPlatform || knownPlatform(item.platform) || knownPlatform(base.platform);
      if(platform) {
        next.siri_platform=siriPlatform;
        next.platform=platform;
      }
      merged.set(key,next);
    } else merged.set(key,item);
    if(number && !number.startsWith('–#') && !number.startsWith('#')) {
      const keys=(keysByTrainNumber.get(number) || []).filter(existing=>existing!==existingKey && existing!==key);
      keysByTrainNumber.set(number,[...keys,key]);
    }
  };
  for(const item of plannedItems) put(item);
  // Togkart fills gaps, while SIRI SM/ET remains authoritative whenever both
  // sources describe the same journey.
  for(const item of [...togkartItems,...smItems]) put(item,true);
  return [...merged.values()];
}

function offsetFor(date,time='12:00') {
  const key=`${date}T${time}`;
  const cached=offsetCache.get(key);
  if(cached) return cached;
  const probe=new Date(`${key}:00Z`);
  const value=OSLO_OFFSET_FORMAT.formatToParts(probe).find(p=>p.type==='timeZoneName')?.value || 'GMT+01:00';
  const offset=value.replace('GMT','');
  if(offsetCache.size>5000) offsetCache.clear();
  offsetCache.set(key,offset);
  return offset;
}
function zonedIso(date,time) { return `${date}T${time}:00${offsetFor(date,time)}`; }
function addDays(date,days) { const d=new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate()+days); return d.toISOString().slice(0,10); }

// The archive keeps actual times for 31 days, today included.
export const ARCHIVE_DAYS=31;
export function oldestArchiveDate(today) { return addDays(today,-(ARCHIVE_DAYS-1)); }
// How many of the last 31 days the archive holds, until it is full.
export function archiveDayCount(dates=[],today) {
  const oldest=oldestArchiveDate(today);
  return new Set(dates.filter(date=>date>=oldest && date<=today)).size;
}
export async function getArchiveDays() {
  const data=await fetchJson('/api/archive-days');
  return Array.isArray(data?.dates)?data.dates:[];
}
// A day the archive covers only in part, e.g. the day it was started.
const PARTIAL_ARCHIVE_JOURNEYS=500;
function minutes(hhmm) { const [h,m]=hhmm.split(':').map(Number); return h*60+m; }
// The phone's clock may be wrong: how old the data is, is told by the server's.
// Under a minute and a half it is an answer kept by the browser, not the clock.
let clockOffset=0;
export const serverNow=()=>Date.now()+clockOffset;
async function fetchWithTimeout(url, options={}) {
  const signal=options.signal || (typeof AbortSignal?.timeout==='function'?AbortSignal.timeout(options.timeout || 15000):undefined);
  const response=await fetch(url,{...options,signal});
  const offset=Date.parse(response.headers?.get?.('Date') || '')-Date.now();
  if(Number.isFinite(offset)) clockOffset=Math.abs(offset)>90000 ? offset : 0;
  return response;
}
const newestTime=(...values)=>values.filter(value=>Number.isFinite(Date.parse(value || ''))).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1) || null;
async function fetchText(url, options={}) { const r=await fetchWithTimeout(url,options); const text=await r.text(); if(!r.ok) throw new Error(`Datakilden svarte ${r.status}`); return text; }
async function fetchJson(url) { const r=await fetchWithTimeout(url); const data=await r.json(); if(!r.ok) throw new Error(`Datakilden svarte ${r.status}`); return data; }
// Togkart for one place, or, with trainNo and no place, for one train.
async function getTogkart(locationCode='',force=false,trainNo='') {
  const code=String(locationCode || '').toUpperCase(), train=code?'':String(trainNo || '');
  const key=train?`train:${train}`:code;
  const cached=togkartCache.get(key);
  if(!force && cached && Date.now()-cached.ts<20000) return cached.data;
  if(!force && togkartPromises.has(key)) return togkartPromises.get(key);
  const promise=(async()=>{
    const query=train?`?train=${encodeURIComponent(train)}`:code?`?location=${encodeURIComponent(code)}`:'';
    const response=await fetchWithTimeout(`/api/togkart${query}`), body=await response.json();
    if(!response.ok) throw new Error(`Datakilden svarte ${response.status}`);
    // When Bane NOR was asked, not when the page asked us.
    const data=await parseTogkart(body), fetched=response.headers?.get?.('X-Togoversikt-Fetched');
    if(fetched) data.source_time=fetched;
    togkartCache.set(key,{ts:Date.now(),data}); return data;
  })();
  if(!force) togkartPromises.set(key,promise);
  try { return await promise; }
  finally { if(togkartPromises.get(key)===promise) togkartPromises.delete(key); }
}
// The archive of a date: with a place, only the trains that call there (a
// whole day is several megabytes).
async function getArchivedTogkart(date,locationCode='') {
  const code=String(locationCode || '').toUpperCase(), key=`${date}|${code}`;
  // A finished day never changes; today's archive grows every few minutes.
  const cached=togkartArchiveCache.get(key);
  if(cached && (cached.complete || Date.now()-cached.ts<60000)) return cached.promise;
  const entry={ts:Date.now(),complete:false};
  entry.promise=(async()=>{
    const response=await fetchJson(`/api/togkart-archive?date=${encodeURIComponent(date)}${code?`&location=${encodeURIComponent(code)}`:''}`);
    const data=await parseTogkart(response);
    entry.complete=Boolean(response.complete);
    return {...data,source_time:response.archived_at || data.source_time,archive_complete:Boolean(response.complete),
      fare_count:Number.isFinite(response.fare_count)?response.fare_count:data.journeys.length};
  })();
  if(togkartArchiveCache.size>60) togkartArchiveCache.clear();
  togkartArchiveCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(togkartArchiveCache.get(key)===entry) togkartArchiveCache.delete(key); throw error; }
}
// Some trains from the archive: when Togkart drops a train after it has
// arrived, today's archive still has the times Togkart registered.
const togkartArchiveTrainsCache=new Map();
async function getArchivedTogkartTrains(date,trainNumbers) {
  const numbers=[...new Set(trainNumbers.map(String))].filter(number=>/^\d{1,6}$/.test(number)).sort().slice(0,60);
  if(!numbers.length) return {journeys:[]};
  const key=`${date}|${numbers.join(',')}`;
  const cached=togkartArchiveTrainsCache.get(key);
  if(cached && Date.now()-cached.ts<60000) return cached.promise;
  const entry={ts:Date.now()};
  entry.promise=(async()=>{
    const response=await fetchJson(`/api/togkart-archive?date=${encodeURIComponent(date)}&trains=${numbers.join(',')}`);
    const data=await parseTogkart(response);
    return {...data,source_time:response.archived_at || data.source_time};
  })();
  if(togkartArchiveTrainsCache.size>200) togkartArchiveTrainsCache.clear();
  togkartArchiveTrainsCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(togkartArchiveTrainsCache.get(key)===entry) togkartArchiveTrainsCache.delete(key); throw error; }
}
const latestActual=journey=>(journey?.route || []).map(call=>call.actual_arrival_iso || call.actual_departure_iso || call.actual_iso || '')
  .filter(Boolean).map(value=>Date.parse(value)).filter(Number.isFinite).reduce((a,b)=>Math.max(a,b),-Infinity);
// Togkart drops a train once it has arrived. Without it the board keeps
// SIRI's last guess (5509 «Forsinket +31 min» in Bergen, after it came in
// 02:04). Trains whose time has come and that live Togkart no longer has are
// looked up in today's archive. So are trains on their way that it dropped
// before they came in: 2388 stood at Rena from 17:13 to 19:36, gone from
// Togkart, while SIRI ET had it last at Koppang and took it to have passed
// Hamar. The archive's journeys go along, to work out times from.
async function droppedTogkartItems(items,live,locationCode,date,fromTime,toTime,includeRecent,eventType,etJourneys=[]) {
  if(!live) return {items:[],journeys:[]};
  const liveNumbers=new Set((live.journeys || []).map(journey=>String(journey.train_no)));
  const now=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Oslo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
  const status=item=>String(item.status || '').toLowerCase();
  const numbers=items.filter(item=>!item.graph_only && !item.actual_time && item.time && !liveNumbers.has(String(item.train_no)) &&
    (Number(item.day_offset)<0 || item.time<=now || Boolean(item.current_location)) &&
    (status(item).includes('trolig') || !['passert','ankommet','innstilt'].some(value=>status(item).includes(value)))).map(item=>String(item.train_no));
  // And trains SIRI ET has on their way here, not yet in, that live Togkart
  // has lost: their row may be gone from the board's window.
  for(const journey of etJourneys) {
    const number=String(journey.train_no || '');
    if(!number || liveNumbers.has(number) || !journey.route?.some(isRegistered) || callHasPassed(journey.route.at(-1))) continue;
    if(locationOccurrences(journey,locationCode).some(call=>!callHasPassed(call))) numbers.push(number);
  }
  if(!numbers.length) return {items:[],journeys:[]};
  try {
    const archive=await getArchivedTogkartTrains(date,numbers);
    return {items:await enrichTogkartMetadata(queryDataset(archive,locationCode,date,fromTime,toTime,includeRecent,eventType),locationCode),
      journeys:archive.journeys || []};
  } catch { return {items:[],journeys:[]}; }
}
async function getLiveEt(force=false) {
  if(!force && liveEtCache && Date.now()-liveEtCache.ts<45000) return liveEtCache.data;
  if(!force && liveEtPromise) return liveEtPromise;
  const promise=(async()=>{
    const data=await etFrom(fetchText('/api/et')); liveEtCache={ts:Date.now(),data}; return data;
  })();
  if(!force) liveEtPromise=promise;
  try { return await promise; }
  finally { if(liveEtPromise===promise) liveEtPromise=null; }
}
async function getFilteredEt(item, force=false) {
  const key=[item.operator_code,item.line,item.direction_ref].join('|'); const cached=filteredEtCache.get(key);
  if(!force && cached && Date.now()-cached.ts<45000) return cached.data || cached.promise;
  const p=new URLSearchParams(); if(item.operator_code) p.set('OperatorRef',item.operator_code);
  if(item.line) p.set('Lines.LineDirection.LineRef',item.line); if(item.direction_ref) p.set('Lines.LineDirection.DirectionRef',item.direction_ref);
  const entry={ts:Date.now()};
  entry.promise=(async()=>{
    const data=await etFrom(fetchText(`/api/et?${p}`)); filteredEtCache.set(key,{ts:Date.now(),data}); return data;
  })();
  if(!force) filteredEtCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(filteredEtCache.get(key)===entry) filteredEtCache.delete(key); throw error; }
}
async function getLocationEt(locationCode, force=false) {
  const key=String(locationCode || '').toUpperCase(), cached=locationEtCache.get(key);
  if(!force && cached && Date.now()-cached.ts<45000) return cached.data || cached.promise;
  const entry={ts:Date.now()};
  const p=new URLSearchParams({StopPointRef:key});
  entry.promise=(async()=>{
    const data=await etFrom(fetchText(`/api/et?${p}`));
    locationEtCache.set(key,{ts:Date.now(),data});
    return data;
  })();
  locationEtCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(locationEtCache.get(key)===entry) locationEtCache.delete(key); throw error; }
}
// Full ET journeys for specific train numbers only. Avoids downloading and
// parsing the network-wide feed (~13 MB XML) in the browser.
const trainsEtCache=new Map();
async function getTrainsEt(trainNumbers=[], force=false) {
  const numbers=[...new Set(trainNumbers.map(String).filter(value=>/^\d{1,6}$/.test(value)))]
    .sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).slice(0,300);
  if(!numbers.length) return {journeys:[],source_time:null};
  const key=numbers.join(','), cached=trainsEtCache.get(key);
  if(!force && cached && Date.now()-cached.ts<45000) return cached.data || cached.promise;
  const entry={ts:Date.now()};
  entry.promise=(async()=>{
    const data=await etFrom(fetchText(`/api/et?${new URLSearchParams({TrainNumbers:key})}`));
    trainsEtCache.set(key,{ts:Date.now(),data}); return data;
  })();
  trainsEtCache.set(key,entry);
  for(const [cacheKey,value] of trainsEtCache) if(Date.now()-value.ts>300000) trainsEtCache.delete(cacheKey);
  try { return await entry.promise; }
  catch(error) { if(trainsEtCache.get(key)===entry) trainsEtCache.delete(key); throw error; }
}
// Many train numbers make an address too long for Cloudflare (414), so they
// are asked for in parts.
const PLAN_TRAIN_NUMBERS_PER_REQUEST=150;
async function getPlan(date, locationCode, force=false, trainNumbers=[], fullJourney=false, timeout=50000) {
  const requested=[...new Set(trainNumbers.map(String).filter(value=>/^\d{1,6}$/.test(value)))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  if(requested.length>PLAN_TRAIN_NUMBERS_PER_REQUEST) {
    const parts=[];
    for(let index=0;index<requested.length;index+=PLAN_TRAIN_NUMBERS_PER_REQUEST) parts.push(requested.slice(index,index+PLAN_TRAIN_NUMBERS_PER_REQUEST));
    // The first part warms the server's copy of the timetable; the rest then
    // need not each download it from Bane NOR.
    const first=await getPlan(date,locationCode,force,parts[0],fullJourney,timeout);
    const answers=[first,...await Promise.all(parts.slice(1).map(part=>getPlan(date,locationCode,force,part,fullJourney,timeout)))];
    const journeys=[...new Map(answers.flatMap(answer=>answer.journeys).map(journey=>[journey.journey_id,journey])).values()];
    return {journeys,source_time:answers[0].source_time,stale_since:answers.map(answer=>answer.stale_since).find(Boolean) || null};
  }
  const key=`${date}|${locationCode}|${requested.join(',')}|${fullJourney?'full':'compact'}`;
  const cached=planCache.get(key); if(!force && cached && Date.now()-cached.ts<600000) return cached.data || cached.promise;
  const p=new URLSearchParams({'ValidityPeriod.StartTime':zonedIso(addDays(date,-1),'16:00'),'ValidityPeriod.EndTime':zonedIso(addDays(date,1),'00:00')});
  p.set('StopPointRef',locationCode);
  if(requested.length) p.set('TrainNumbers',requested.join(','));
  if(fullJourney) p.set('IncludeFullJourney','true');
  const entry={ts:Date.now()};
  entry.promise=(async()=>{
    const response=await fetchWithTimeout(`/api/pt?${p}`,{timeout}); const text=await response.text();
    if(!response.ok) throw new Error(`Datakilden svarte ${response.status}`);
    // The server answers from an older stored timetable when Bane NOR is down.
    const data={...parsePt(text),stale_since:response.headers?.get?.('X-Togoversikt-Stale') || null};
    planCache.set(key,{ts:Date.now(),data}); return data;
  })();
  if(!force) planCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(planCache.get(key)===entry) planCache.delete(key); throw error; }
}

export function metadataJourneyForTrain(journeys=[], trainNo, date) {
  const matches=journeys.filter(journey=>String(journey.train_no)===String(trainNo));
  return matches.find(journey=>String(journey.journey_id || '').endsWith(`:${date}`)) ||
    matches.find(journey=>journey.route?.some(call=>isoDate(call.planned_iso)===date)) || matches[0] || null;
}
export function cancelledTrainNumbersForDate(journeys=[], trainNumbers=[], date) {
  const requested=new Set(trainNumbers.map(String));
  return new Set(journeys.filter(journey=>requested.has(String(journey.train_no)) && (
    String(journey.journey_id || '').endsWith(`:${date}`) || journey.route?.some(call=>isoDate(call.planned_iso)===date)
  ) && (journey.cancelled || journey.route?.every(call=>call.status_raw==='cancelled'))).map(journey=>String(journey.train_no)));
}
function mergeCrossMidnightWorkTrains(trains=[], date='') {
  const used=new Set(), merged=[];
  for(let index=0;index<trains.length;index++) {
    const train=trains[index], route=train.route || [];
    if(!train.work_hint || !route.length || !route.some(stop=>Number(stop.minute)>=18*60)) continue;
    if(used.has(index)) continue;
    const lateMinute=Math.max(...route.map(stop=>Number(stop.minute)));
    const earlyIndex=trains.findIndex((candidate,candidateIndex)=>candidateIndex!==index && !used.has(candidateIndex) &&
      candidate.work_hint && String(candidate.train_no)===String(train.train_no) &&
      Number(candidate.line_number)===Number(train.line_number) &&
      (candidate.route || []).some(stop=>Number(stop.minute)<=12*60) &&
      Math.min(...candidate.route.map(stop=>Number(stop.minute)))+1440-lateMinute<=12*60);
    if(earlyIndex<0) continue;
    const early=trains[earlyIndex], previousDate=date?addDays(date,-1):'';
    used.add(index); used.add(earlyIndex);
    const combinedRoute=[
      ...route.map(stop=>({...stop,...(previousDate?{date:previousDate}:{})})),
      ...early.route.map(stop=>({...stop,...(date?{date}:{})})),
    ];
    merged.push({...train,
      journey_id:`graph:${date || 'unknown'}:${train.line_number}:${train.train_no}:${route[0]?.time || ''}:overnight`,
      destination_code:early.route.at(-1)?.code || train.destination_code,
      work_hint:true,cancelled_hint:Boolean(train.cancelled_hint || early.cancelled_hint),
      crosses_midnight:true,route:combinedRoute,
    });
  }
  return [...merged,...trains.filter((_train,index)=>!used.has(index))];
}

export function mergeDailyGraphResponses(responses=[], expected=responses.length, date='') {
  const loaded=responses.filter(Boolean);
  const graphDate=date || loaded.map(response=>response.date).find(Boolean) || '';
  const distinct=[...new Map(loaded.flatMap(response=>response.possible_work_trains || [])
    .map(train=>[train.journey_id || `${train.line_number}:${train.train_no}:${train.origin_code}:${train.destination_code}`,train])).values()]
    .map(train=>Array.isArray(train.route) ? {...train,route:collapseGraphDwellEchoes(train.route)} : train);
  const possible=mergeCrossMidnightWorkTrains(distinct,graphDate);
  // Split graph requests can place a section label in one PDF part and its
  // start/end path crossing in another. The endpoint deliberately returns the
  // parsed work-train routes for both parts, so use those route points as
  // operational marker fallbacks before building occupied-track intervals.
  const routeMarkers=possible.filter(train=>train.work_hint).flatMap(train=>(train.route || []).map(stop=>({
    train_no:train.train_no,line_number:train.line_number,station_code:stop.code,
    time:stop.time,minute:Number(stop.minute),work_hint:true,
  })));
  const parsedMarkers=loaded.flatMap(response=>response.operational_markers || []);
  const operationalMarkers=[...new Map([...routeMarkers,...parsedMarkers].map(marker=>[
    [marker.line_number,marker.train_no,marker.station_code,marker.time].join(':'),marker,
  ])).values()];
  return {
    trains:[...new Set(loaded.flatMap(response=>response.trains || []).map(String))],
    possible_work_trains:possible,
    // Work trains that pass the location without a time there (the bundle
    // reads them from whole graphs only).
    passing_work_trains:[...new Map(loaded.flatMap(response=>response.passing_work_trains || [])
      .map(train=>[train.journey_id,train])).values()],
    operational_markers:operationalMarkers,
    operational_sections:[...new Map(loaded.flatMap(response=>response.operational_sections || [])
      .map(section=>[[section.line_number,section.train_no,(section.section_codes || []).join('-'),section.time].join(':'),section])).values()],
    graphs_loaded:loaded.reduce((sum,response)=>sum+(Number(response.graphs_loaded) || 0),0),
    graphs_expected:expected,
    source_time:loaded.map(response=>response.source_time).filter(Boolean).sort().at(-1) || null,
    checked_at:loaded.map(response=>response.checked_at).filter(Boolean).sort().at(-1) || null,
  };
}

function cyclicDistance(start,end) { return (end-start+1440)%1440; }
function clockDistance(first,second) {
  if(!/^\d{2}:\d{2}$/.test(first || '') || !/^\d{2}:\d{2}$/.test(second || '')) return Infinity;
  const forward=cyclicDistance(minutes(first),minutes(second));
  return Math.min(forward,1440-forward);
}
const MIN_OPERATIONAL_SECTION_MINUTES=60;

function graphStopsAt(train, locationCode) {
  return (train?.route || []).filter(stop=>stop.code===locationCode);
}

// The parser marks each stop drawn in a cancelled colour. A train can be
// cancelled on only part of its route, so check the stop at this location.
// Routes without per-stop marks are taken as cancelled throughout, since
// only cancelled trains are passed in.
function graphStopCancelled(train, stop) {
  if(!stop) return false;
  if((train?.route || []).some(item=>'cancelled' in item)) return stop.cancelled===true;
  return train?.cancelled_hint!==false;
}

function closestGraphStop(train, locationCode, time) {
  return graphStopsAt(train,locationCode)
    .sort((a,b)=>clockDistance(a.time,time)-clockDistance(b.time,time))[0] || null;
}

export function applyGraphCancellations(items=[], graphResult={}, date='', locationCode='') {
  const cancelled=graphResult.cancelled_graph_trains || [];
  if(!cancelled.length) return items;
  return items.map(item=>{
    const matches=cancelled.filter(train=>String(train.train_no)===String(item.train_no));
    const graphTrain=matches.map(train=>({train,stop:closestGraphStop(train,locationCode,item.planned_time || item.time)}))
      .filter(match=>match.stop && graphStopCancelled(match.train,match.stop) && clockDistance(match.stop.time,item.planned_time || item.time)<=30)
      .sort((a,b)=>clockDistance(a.stop.time,item.planned_time || item.time)-clockDistance(b.stop.time,item.planned_time || item.time))[0]?.train;
    if(!graphTrain) return item;
    const source=String(item.source || '');
    const siriCancelled=item.siri_cancelled===true ||
      (source.includes('SIRI') && String(item.status || '').toLowerCase().includes('innstilt'));
    return {...item,status:siriCancelled?item.status:'Innstilt ifølge rutegraf',passing:false,graph_cancelled:true,graph_fallback:true,
      graph_url:dailyGraphUrl(date,graphTrain.line_number),
      ...((graphResult.checked_at || graphResult.source_time)?{graph_checked_at:graphResult.checked_at || graphResult.source_time}:{}),
      source:source.includes('rutegraf')?source:`${source}${source?' + ':''}Bane NOR rutegraf`};
  });
}

// The daily graphs draw a train's stop as a short level line between its
// arrival and departure. Where two station rows lie close together (Oslo S and
// Nationaltheatret), the reader can pick that line up as a visit to the
// neighbouring station too, so a route reads Oslo S 05:39, Nationaltheatret
// 05:40, Oslo S 05:41, Nationaltheatret 05:43. A station seen again within
// DWELL_ECHO_MINUTES, with only a station in between that the route also has
// elsewhere close in time, is one stop: the echo and the repeat are dropped.
const DWELL_ECHO_MINUTES = 10;
export function collapseGraphDwellEchoes(route=[]) {
  const result=[...route];
  for(let index=0;index+2<result.length;index++) {
    const first=result[index], between=result[index+1], repeat=result[index+2];
    if(repeat.code!==first.code || between.code===first.code) continue;
    if(clockDistance(first.time,repeat.time)>DWELL_ECHO_MINUTES) continue;
    const echo=result.some((stop,other)=>other!==index+1 && stop.code===between.code &&
      clockDistance(stop.time,between.time)<=DWELL_ECHO_MINUTES);
    if(!echo) continue;
    result.splice(index+1,2);
    index--;
  }
  return result;
}

function graphTrainForItem(item, graphTrains=[], locationCode='') {
  return graphTrains.map(train=>({train,stop:closestGraphStop(train,locationCode,item.planned_time || item.time)}))
    .filter(match=>String(match.train.train_no)===String(item.train_no) && match.stop &&
      clockDistance(match.stop.time,item.planned_time || item.time)<=30)
    .sort((a,b)=>clockDistance(a.stop.time,item.planned_time || item.time)-clockDistance(b.stop.time,item.planned_time || item.time) ||
      (b.train.route?.length || 0)-(a.train.route?.length || 0))[0]?.train || null;
}

function addGraphRoutes(items, graphTrains, date, locationCode, names) {
  return items.map(item=>{
    const graphTrain=graphTrainForItem(item,graphTrains,locationCode);
    if(!graphTrain) return item;
    return {...item,
      graph_route:(graphTrain.route || []).map(stop=>({code:stop.code,name:names.get(stop.code) || stop.code,time:stop.time,
        ...(stop.date?{date:stop.date}:{})})),
      graph_url:dailyGraphUrl(date,graphTrain.line_number),
    };
  });
}

function longestOperationalAnchorSpan(anchors=[]) {
  let longest=0;
  for(const start of anchors) for(const end of anchors) {
    const duration=cyclicDistance(Number(start),Number(end));
    if(duration>0 && duration<=720) longest=Math.max(longest,duration);
  }
  return longest;
}

export function buildGraphOperationalNotices(graphData, date, locationCode, locationItems=[]) {
  const nameByCode=new Map(locationItems.map(location=>[location.code,location.name]));
  const allSections=graphData.operational_sections || [];
  const relevant=allSections.filter(section=>(section.section_codes || []).includes(locationCode));
  const groups=new Map();
  for(const section of relevant) {
    const codes=section.section_codes || [];
    const key=[section.line_number,section.train_no,codes.join('-')].join(':');
    if(!groups.has(key)) groups.set(key,{...section,anchors:[],anchorTimes:[]});
    groups.get(key).anchors.push(Number(section.minute));
    if(section.time) groups.get(key).anchorTimes.push({minute:Number(section.minute),time:String(section.time)});
  }
  const notices=[];
  for(const group of groups.values()) {
    const sameLine=(graphData.operational_markers || []).filter(marker=>Number(marker.line_number)===Number(group.line_number));
    const ownMarkers=sameLine.filter(marker=>String(marker.train_no)===String(group.train_no));
    const bestSpan=markers=>{
      let best=null;
      for(const start of markers) for(const end of markers) {
        if(start===end) continue;
        const duration=cyclicDistance(Number(start.minute),Number(end.minute));
        if(duration<=0 || duration>720) continue;
        const covered=group.anchors.filter(anchor=>cyclicDistance(Number(start.minute),anchor)<=duration).length;
        if(!covered) continue;
        if(!best || covered>best.covered || (covered===best.covered && duration<best.duration)) best={start,end,duration,covered};
      }
      return best;
    };
    // Without a time range from the train's own line: it is often drawn out
    // to the section and back under the numbers next to its own (54906 to
    // Skien and 54908 back for 54907 Borgestad–Skien). Their work trains at
    // the section's own stations give the range then.
    const own=Number(group.train_no), sectionCodes=new Set(group.section_codes || []);
    let markers=ownMarkers, best=bestSpan(ownMarkers);
    if(!best) {
      const withNeighbours=[...ownMarkers,...sameLine.filter(marker=>Math.abs(Number(marker.train_no)-own)===1 &&
        marker.work_hint && sectionCodes.has(marker.station_code))];
      const neighbourBest=bestSpan(withNeighbours);
      if(neighbourBest) { markers=withNeighbours; best=neighbourBest; }
    }
    const route=(group.section_codes || []).map(code=>nameByCode.get(code) || code).join('–');
    if(!best) {
      if(longestOperationalAnchorSpan(group.anchors)<MIN_OPERATIONAL_SECTION_MINUTES) continue;
      // Without the train's own line: the times its number is written
      // between the stations in the graph.
      const markerTimes=[...new Set(markers.map(marker=>marker.time).filter(Boolean))];
      const knownTimes=markerTimes.length ? markerTimes :
        [...new Set(group.anchorTimes.sort((a,b)=>a.minute-b.minute).map(anchor=>anchor.time))];
      notices.push({
        id:`graph-partial:${date}:${group.line_number}:${group.train_no}:${(group.section_codes || []).join('-')}`,
        trainNo:String(group.train_no),route,locationCodes:group.section_codes || [],startsAt:null,endsAt:null,
        activeDate:date,knownTimes,missing:['fullstendig tidsrom'],graphDate:date,graphLine:Number(group.line_number),
        message:`Toget er ført mellom ${route.replace('–',' og ')} i rutegrafen, men hele tidsrommet kunne ikke tolkes.`,
      });
      continue;
    }
    if(best.duration<MIN_OPERATIONAL_SECTION_MINUTES) continue;
    const crossesMidnight=Number(best.end.minute)<=Number(best.start.minute);
    const starts=[crossesMidnight?addDays(date,-1):date, date];
    for(const startDate of [...new Set(starts)]) {
      const endDate=crossesMidnight?addDays(startDate,1):startDate;
      notices.push({
        id:`graph:${startDate}:${group.line_number}:${group.train_no}:${best.start.time}`,
        trainNo:String(group.train_no),route,locationCodes:group.section_codes || [],
        startsAt:zonedIso(startDate,best.start.time),endsAt:zonedIso(endDate,best.end.time),
        graphDate:date,graphLine:Number(group.line_number),
        message:`Toget er ført mellom ${route.replace('–',' og ')} i rutegrafen i dette tidsrommet.`,
      });
    }
  }
  return notices;
}
async function getDailyGraphs(date, locationCode) {
  const cacheKey=`${date}|${locationCode}`;
  const cached=dailyGraphCache.get(cacheKey);
  if(cached && Date.now()-cached.ts<300000) return cached.data || cached.promise;
  const entry={ts:Date.now()};
  entry.promise=(async()=>{
    const fetchPart=async ({line,part,parts})=>{
      const p=new URLSearchParams({date,location:locationCode,line:String(line),part:String(part),parts:String(parts)});
      for(let attempt=0;attempt<3;attempt++) {
        try { return await fetchJson(`/api/daily-graphs?${p}`); }
        catch { if(attempt<2) await new Promise(resolve=>setTimeout(resolve,150*(attempt+1))); }
      }
      return null;
    };
    // Normally every part is already parsed by the scheduled job, so one bundle
    // request is enough. Only parts that are missing are fetched one by one.
    try {
      const bundle=await fetchJson(`/api/daily-graphs-bundle?${new URLSearchParams({date,location:locationCode})}`);
      const missing=Array.isArray(bundle.missing) ? bundle.missing : [];
      const parts=await Promise.all(missing.map(fetchPart));
      // A pending part is a new graph from Bane NOR that the server has not
      // parsed yet. It is no longer pending if it could be fetched here.
      const fetched=new Set(missing.filter((_part,index)=>parts[index]).map(part=>`${part.line}:${part.part}`));
      const pending=(Array.isArray(bundle.pending) ? bundle.pending : []).filter(part=>!fetched.has(`${part.line}:${part.part}`));
      return {...mergeDailyGraphResponses([bundle,...parts],Number(bundle.graphs_expected) || missing.length,date),graphs_pending:pending.length};
    } catch {}
    const manifest=await fetchJson(`/api/daily-graph-lines?${new URLSearchParams({location:locationCode})}`);
    const lines=Array.isArray(manifest.lines) ? manifest.lines : [];
    const requests=lines.flatMap(line=>{
      // Oslo S–Drammen må deles for Worker-minnet. De øvrige grafene er små nok
      // til å behandles samlet, som halverer antall rutegrafkall for de linjene.
      const parts=Number(line)===6?12:SPLIT_GRAPH_LINES.has(Number(line))?2:1;
      return Array.from({length:parts},(_,index)=>({line,part:index+1,parts}));
    });
    return mergeDailyGraphResponses(await Promise.all(requests.map(fetchPart)),requests.length,date);
  })();
  dailyGraphCache.set(cacheKey,entry);
  try {
    const data=await entry.promise;
    dailyGraphCache.set(cacheKey,{ts:Date.now(),data});
    return data;
  } catch(error) {
    if(dailyGraphCache.get(cacheKey)===entry) dailyGraphCache.delete(cacheKey);
    throw error;
  }
}
async function graphFallbackItems(plan, locationCode, date, fromTime, toTime, eventType, today) {
  const items=queryDataset(plan,locationCode,date,fromTime,toTime,false,eventType);
  const response=await getDailyGraphs(date,locationCode);
  if(!response.graphs_loaded) return {items,operational_notices:[],source_time:plan.source_time,cancelled_graph_trains:[],graphs_loaded:0,graphs_expected:response.graphs_expected || 0,graphs_pending:response.graphs_pending || 0};
  const possibleWorkTrains=response.possible_work_trains || [];
  const locationItems=await locations(), names=new Map(locationItems.map(item=>[item.code,item.name]));
  const cancelledGraphTrains=possibleWorkTrains.filter(train=>train.cancelled_hint || (train.route || []).some(stop=>stop.cancelled===true));
  // SIRI PT is the primary plan. A daily graph may add pass-through trains,
  // but must never turn a departure-only SIRI call into a guessed arrival (or
  // vice versa) merely because the current board filters out the other event.
  // Yellow and light-brown graph paths mean cancelled and withdrawn trains;
  // they must also override an otherwise present SIRI timetable entry.
  const graphResult={...response,cancelled_graph_trains:cancelledGraphTrains};
  const confirmed=addGraphRoutes(applyGraphCancellations(items,graphResult,date,locationCode),possibleWorkTrains,date,locationCode,names);
  const siriCallNumbers=new Set(plan.journeys.filter(journey=>{
    const call=selectedCall(journey,locationCode);
    return call && [call.aimed_arrival_iso,call.aimed_departure_iso,call.planned_iso].some(value=>isoDate(value)===date);
  }).map(journey=>String(journey.train_no)));
  const missingNumbers=[...new Set(possibleWorkTrains.map(train=>String(train.train_no)).filter(number=>!siriCallNumbers.has(number)))];
  let metadataPlan={journeys:[]};
  // When the timetable just failed, asking it again for a few trains would
  // only make the board wait as long once more.
  if(missingNumbers.length && !plan.failed) {
    try { metadataPlan=await getPlan(date,locationCode,false,missingNumbers,false,today && date<today?PAST_PLAN_TIMEOUT_MS:50000); } catch {}
  }
  let cancelledNumbers=new Set();
  if(missingNumbers.length && (date===today || date===addDays(today,1))) {
    try { cancelledNumbers=cancelledTrainNumbersForDate((await getTrainsEt(missingNumbers)).journeys,missingNumbers,date); } catch {}
  }
  // A train number that runs between stations in any graph is not a local move.
  const multiPointNumbers=new Set(possibleWorkTrains.filter(train=>new Set((train.route || []).map(stop=>stop.code)).size>1)
    .map(train=>String(train.train_no)));
  const graphCandidates=possibleWorkTrains.filter(train=>!siriCallNumbers.has(String(train.train_no)) &&
    (train.cancelled_hint || !cancelledNumbers.has(String(train.train_no)))).flatMap(train=>{
    const locationStops=graphStopsAt(train,locationCode);
    const stop=locationStops.find(item=>item.date===date) || locationStops[0];
    return !stop || stop.time<fromTime || stop.time>toTime ? [] : [{train,stop}];
  });
  // A possible work train that passes here without a time (Os for 55219
  // Røros 08:34–Tynset 09:35): on the board for the time between the times
  // before and after, from the time before it.
  const passingCandidates=(response.passing_work_trains || []).flatMap(train=>{
    if(siriCallNumbers.has(String(train.train_no))) return [];
    const index=(train.route || []).findIndex(stop=>stop.code===locationCode && !stop.time);
    if(index<0) return [];
    const from=train.route.slice(0,index).reverse().find(stop=>stop.time);
    const to=train.route.slice(index+1).find(stop=>stop.time);
    if(!from || !to || from.time>toTime || to.time<fromTime) return [];
    return [{train,stop:{...from,code:locationCode},until:to.time}];
  });
  // The piece in the graph at this station may be only part of the train's
  // route. The whole route, as the train view shows it, names where the train
  // starts and ends, and whether it arrives or leaves here. A work train drawn
  // as a point is asked for too: the worker puts its pieces together, or says
  // it cannot be read.
  const wholeRoutes=await graphWholeRoutes(date,locationCode,[...graphCandidates
    .filter(({train})=>new Set((train.route || []).map(stop=>stop.code)).size>1 || train.work_hint),...passingCandidates]
    .map(({train,stop})=>({train_no:String(train.train_no),time:stop.time})));
  const graphOnly=[...graphCandidates,...passingCandidates].flatMap(({train,stop,until})=>{
    const metadata=metadataJourneyForTrain(metadataPlan.journeys,train.train_no,date);
    const route=(train.route || []).map(item=>({code:item.code,name:names.get(item.code) || item.code,time:item.time,
      ...(item.date?{date:item.date}:{})}));
    const resolved=wholeRoutes.get(graphRouteKey(train.train_no,stop.time));
    if(resolved===UNREADABLE_GRAPH_TRAIN) return [];
    // Shown only when the worker reads it the same way, with its checks across graphs.
    if(until && !(Array.isArray(resolved) && resolved.some(item=>item.code===locationCode && !item.time))) return [];
    const whole=longerGraphRoute(resolved,route);
    const singlePoint=route.length===1 && !whole;
    // A work train drawn as a short line at one station only, such as a
    // shunting move, starts and ends there. Other single points stay unknown:
    // they can be trains that continue in a graph not shown here.
    const localMove=singlePoint && train.work_hint && !multiPointNumbers.has(String(train.train_no));
    const localName=localMove ? route[0].name : null;
    const ends=whole || route;
    const event=resolved ? graphEventAt(ends,locationCode,stop.time) : null;
    // A train that starts here is not an arrival, and one that ends here is not a departure.
    if(event && eventType!=='auto' && event!==eventType) return [];
    const endName=end=>names.get(end.code) || end.code;
    return [{journey_id:train.journey_id,train_no:String(train.train_no),line:metadata?.line || `Graf ${train.line_number}`,
      category:metadata?.category && metadata.category!=='Ukjent'?metadata.category:train.work_hint?'Bane NOR-bestilt':'Ukjent',
      operator:metadata?.operator && metadata.operator!=='Ukjent'?metadata.operator:'',
      operator_code:metadata?.operator_code || '',
      origin:metadata?.origin || localName || (singlePoint?'Ikke oppgitt':whole?endName(whole[0]):names.get(train.origin_code) || train.origin_code),
      destination:metadata?.destination || localName || (singlePoint?'Ikke oppgitt':whole?endName(whole.at(-1)):names.get(train.destination_code) || train.destination_code),
      direction_ref:metadata?.direction_ref || (singlePoint?'':whole?.at(-1)?.code || train.destination_code || ''),time:stop.time,
      planned_time:stop.time,expected_time:null,actual_time:null,platform:'',passing:false,status:'Hentet fra rutegraf, ingen sanntidsdata',
      current_location:null,current_location_code:null,source:metadata?'Bane NOR SIRI PT + rutegraf':'Bane NOR rutegraf (tolket)',event_type:eventType,
      graph_fallback:true,graph_only:true,graph_route:route,graph_url:dailyGraphUrl(date,train.line_number),
      // Kept on the board until the time after it, as a train that is still to come.
      ...(until?{graph_until:until,active_until_time:until}:{}),
      ...(resolved?{graph_route_resolved:true}:{}),...(whole?{graph_whole_route:whole}:{}),...(event?{graph_event:event}:{}),
      ...((response.checked_at || response.source_time)?{graph_checked_at:response.checked_at || response.source_time}:{})}];
  });
  const combined=applyGraphCancellations([...confirmed,...graphOnly],graphResult,date,locationCode);
  return {items:combined.sort(compareItems),
    operational_notices:buildGraphOperationalNotices(response,date,locationCode,locationItems),source_time:plan.source_time,
    cancelled_graph_trains:cancelledGraphTrains,checked_at:response.checked_at,graph_source_time:response.source_time,
    graphs_loaded:response.graphs_loaded || 0,graphs_expected:response.graphs_expected || 0,graphs_pending:response.graphs_pending || 0};
}
// For an earlier date the archive carries the board, and the timetable only
// adds names, so a slow answer from Bane NOR must not hold the board up.
const PAST_PLAN_TIMEOUT_MS=12000;
async function getGraphItems(locationCode,date,fromTime,toTime,eventType,today) {
  let plan={journeys:[],source_time:null};
  try { plan=await getPlan(date,locationCode,false,[],false,today && date<today?PAST_PLAN_TIMEOUT_MS:50000); }
  catch { plan={journeys:[],source_time:null,failed:true}; }
  const planStatus={plan_failed:Boolean(plan.failed),plan_stale_since:plan.stale_since || null};
  try { return {...await graphFallbackItems(plan,locationCode,date,fromTime,toTime,eventType,today),...planStatus}; }
  catch {
    let expected=0;
    try { expected=(await fetchJson(`/api/daily-graph-lines?${new URLSearchParams({location:locationCode})}`)).lines?.length || 0; } catch {}
    return {items:queryDataset(plan,locationCode,date,fromTime,toTime,false,eventType),operational_notices:[],source_time:plan.source_time,
      cancelled_graph_trains:[],graphs_loaded:0,graphs_expected:expected,graphs_failed:true,...planStatus};
  }
}
// Arrival and departure boards request the same Stop Monitoring URL at the same
// time ("Begge"); fetch and parse it once and share the parsed document briefly.
const smRootCache=new Map();
// Bane NOR's Stop Monitoring carries the train formation at the station in
// an extension (tf:TrainFormation): one TrainPart per unit, wagons and engines
// in the order they stand, each with its number for passengers and services
// on board. The values are all attributes, which the shared parser drops, so
// the formation is read from the XML text of each visit instead.
const XML_ENTITIES={lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"};
function xmlAttributes(text='') {
  const attributes={};
  for(const [,name,value] of String(text).matchAll(/([\w:-]+)="([^"]*)"/g)) {
    attributes[name.replace(/^.*:/,'')]=value.replace(/&(lt|gt|amp|quot|apos);/g,(_m,entity)=>XML_ENTITIES[entity]);
  }
  return attributes;
}
// A multiple unit's wagons share the unit's number: 75142, 75242 … 75542 are
// the five wagons of set 75-42. The two of a diesel set are fifty apart: 9302
// and 9352 are set 93-02.
function formationSet(cars) {
  const ids=cars.filter(car=>car.kind==='wagon').map(car=>car.id);
  if(ids.length===2 && cars.length===2 && ids.every(id=>/^\d{4}$/.test(id))) {
    const [low,high]=ids.map(Number).sort((a,b)=>a-b), type=String(low).slice(0,2);
    return high-low===50 && low%100<50 ? {type,set:`${type}-${String(low).slice(2)}`} : null;
  }
  if(ids.length<2 || !ids.every(id=>/^\d{5}$/.test(id))) return null;
  const type=ids[0].slice(0,2), unit=ids[0].slice(3);
  return ids.every(id=>id.slice(0,2)===type && id.slice(3)===unit) ? {type,set:`${type}-${unit}`} : null;
}
export function parseTrainFormation(xml='') {
  const block=String(xml).match(/<(?:\w+:)?TrainFormation\b[\s\S]*?<\/(?:\w+:)?TrainFormation>/)?.[0];
  if(!block) return null;
  const parts=[];
  for(const [,body] of block.matchAll(/<(?:\w+:)?TrainPart\b[^>]*>([\s\S]*?)<\/(?:\w+:)?TrainPart>/g)) {
    const cars=[];
    for(const [,tag,attributeText,,inner] of body.matchAll(/<(?:\w+:)?(Wagon|Engine)\b([^>]*?)(\/>|>([\s\S]*?)<\/(?:\w+:)?\1>)/g)) {
      const attributes=xmlAttributes(attributeText);
      // XDE76 is the short power unit in the middle of a type 76 set: no seats, no number.
      cars.push({kind:tag==='Engine'?'engine':/^XDE/i.test(attributes.type || '')?'power':'wagon',id:attributes.id || '',type:attributes.type || '',
        number:attributes.commercialNumber || '',closed:String(attributes.state || '').toUpperCase()==='CLOSED',
        services:[...String(inner || '').matchAll(/category="([^"]+)"/g)].map(match=>match[1])});
    }
    // Bane NOR numbers the type 76 wagons by place in the list and skips the fourth,
    // where it expects the power unit. Listed from the other end, the power unit is
    // third: it gets wagon 3 and the wagon beside it none. Give the number back.
    cars.forEach((car,index)=>{
      if(car.kind!=='power' || !car.number) return;
      const neighbour=[cars[index+1],cars[index-1]].find(other=>other?.kind==='wagon' && !other.number);
      if(neighbour) neighbour.number=car.number;
      car.number='';
    });
    if(cars.length) parts.push({...formationSet(cars),cars});
  }
  // Bane NOR lists the wagons from one end at some stations and from the other
  // at others (direction="FROM" or "TO"), even for a train that never turns.
  // Turning the TO lists round gives the same order at every station, and most
  // often wagon numbers that count up. Which end leads is not given.
  if(/^\s*TO\s*$/i.test(xmlAttributes(block.match(/<(?:\w+:)?TrainFormation\b([^>]*)>/)?.[1] || '').direction || '')) {
    parts.reverse();
    for(const part of parts) part.cars.reverse();
  }
  return parts.length ? {parts} : null;
}
// «Type 75 · 2 sett · 10 vogner»; trains hauled by an engine have no sets.
export function formationSummary(formation) {
  const parts=formation?.parts || [];
  const cars=parts.flatMap(part=>part.cars);
  const wagons=cars.filter(car=>car.kind==='wagon').length, engines=cars.filter(car=>car.kind==='engine').length;
  const sets=parts.filter(part=>part.set), types=[...new Set(sets.map(part=>part.type))];
  return [types.length?`Type ${types.join(' + ')}`:'',sets.length?`${sets.length} sett`:'',engines?(engines===1?'Lok':`${engines} lok`):'',
    wagons?`${wagons} ${wagons===1?'vogn':'vogner'}`:''].filter(Boolean).join(' · ');
}
function attachFormations(root, xml) {
  const visits=arr(root?.Siri?.ServiceDelivery?.StopMonitoringDelivery?.MonitoredStopVisit);
  if(!visits.length || !String(xml).includes('TrainFormation')) return root;
  const blocks=String(xml).match(/<(?:\w+:)?MonitoredStopVisit\b[\s\S]*?<\/(?:\w+:)?MonitoredStopVisit>/g) || [];
  // Only pair them up when the text and the parsed tree agree on the visits.
  if(blocks.length!==visits.length) return root;
  blocks.forEach((block,index)=>{
    const formation=block.includes('TrainFormation') ? parseTrainFormation(block) : null;
    if(formation && visits[index] && typeof visits[index]==='object') visits[index].train_formation=formation;
  });
  return root;
}
function getSmRoot(url) {
  const cached=smRootCache.get(url);
  if(cached && Date.now()-cached.ts<15000) return cached.promise;
  const entry={ts:Date.now()};
  entry.promise=fetchText(url).then(xml=>attachFormations(parser.parse(xml),xml));
  entry.promise.catch(()=>{ if(smRootCache.get(url)===entry) smRootCache.delete(url); });
  smRootCache.set(url,entry);
  for(const [key,value] of smRootCache) if(Date.now()-value.ts>60000) smRootCache.delete(key);
  return entry.promise;
}
// Bane NOR's Stop Monitoring sometimes answers 502 for a minute. Ask once more
// after a short pause before the board falls back to other sources.
const SM_RETRY_DELAY_MS=1500;
async function getSmRootWithRetry(url) {
  try { return await getSmRoot(url); }
  catch {
    await new Promise(resolve=>setTimeout(resolve,SM_RETRY_DELAY_MS));
    return getSmRoot(url);
  }
}
// The formation of a train the board has none for: found by its number, or gone
// from the place it was opened at. Bane NOR gives it only with the stops ahead,
// so the next one is asked, then the one after it and the last.
const FORMATION_STOPS=3;
export async function trainFormation(detail, date) {
  const id=String(detail?.journey_id || ''), route=detail?.route || [];
  if(!id || detail.graph_only || /gods/i.test(String(detail.category || ''))) return null;
  // The route has clock times only; the date turns where they start over.
  let day=id.match(/\d{4}-\d{2}-\d{2}/)?.[0] || date, previous=null;
  const stops=route.map(stop=>{
    const first=stop.planned_arrival || stop.planned_departure || stop.planned;
    if(first && previous!==null && minutes(first)<previous-720) day=addDays(day,1);
    if(first) previous=minutes(first);
    return {stop,day,first};
  });
  const seen=route.findLastIndex(stop=>stop.actual_arrival || stop.actual_departure || stop.actual || stop.state==='current');
  const ahead=stops.filter(({stop,first},index)=>first && !stop.passing && stop.status!=='Innstilt' &&
    (index>seen || (index===seen && !stop.actual_departure && index<route.length-1)));
  const asked=ahead.length>FORMATION_STOPS ? [...ahead.slice(0,FORMATION_STOPS-1),ahead.at(-1)] : ahead;
  for(const {stop,day:stopDay,first} of asked) {
    const start=Math.max(0,Math.floor((minutes(first)-10)/5)*5);
    const p=new URLSearchParams({MonitoringRef:stop.code,StartTime:zonedIso(stopDay,`${String(Math.floor(start/60)).padStart(2,'0')}:${String(start%60).padStart(2,'0')}`),
      PreviewInterval:'PT60M',MaximumStopVisits:'200'});
    try {
      const root=await getSmRoot(`/api/sm?${p}`);
      const visit=arr(root?.Siri?.ServiceDelivery?.StopMonitoringDelivery?.MonitoredStopVisit).find(found=>found?.train_formation &&
        found.MonitoredVehicleJourney?.FramedVehicleJourneyRef?.DatedVehicleJourneyRef===id);
      if(visit) return visit.train_formation;
    } catch {}
  }
  return null;
}
function parseSm(xml, locationCode, date, fromTime, toTime, includeOverdue=false, eventType='arrival') {
  return parseSmRoot(attachFormations(parser.parse(xml),xml),locationCode,date,fromTime,toTime,includeOverdue,eventType);
}
function parseSmRoot(root, locationCode, date, fromTime, toTime, includeOverdue=false, eventType='arrival') {
  const service=root?.Siri?.ServiceDelivery || {};
  if(String(service.Status).toLowerCase()==='false' || service.ErrorCondition) return {unsupported:true,items:[],source_time:service.ResponseTimestamp || null};
  const delivery=service.StopMonitoringDelivery || {}; const items=[];
  for(const visit of arr(delivery.MonitoredStopVisit)) {
    const j=visit?.MonitoredVehicleJourney || {}, c=parseCall(j.MonitoredCall || {},'estimated');
    // Bane NOR often reports a train at its final stop only as VehicleAtStop,
    // without an actual arrival time. The train has then arrived; no arrival
    // time is invented. At a stop with a departure the train is still active.
    if(String(j.MonitoredCall?.VehicleAtStop).toLowerCase()==='true' && !callHasDeparture(c)) c.reached=true;
    c.code=locationCode; const window=callWindowState(c,date,fromTime,toTime,includeOverdue,eventType); if(!window.include) continue;
    const clock=window.clock;
    const operator=j.OperatorRef || '', product=j.ProductCategoryRef || '', feature=j.ServiceFeatureRef || '';
    const id=j?.FramedVehicleJourneyRef?.DatedVehicleJourneyRef || visit.ItemIdentifier || `${j.VehicleRef || '–'}:${date}`;
    const display=callDisplayTimes(c,eventType);
    const status=window.overdue?'Forsinket':smFallbackStatus(c,eventType);
    items.push({journey_id:id,train_no:j.VehicleRef || String(id).split(':')[0] || '–',line:j.LineRef || j.PublishedLineName || '',
      category:category(feature,product,operator),operator:OPERATOR_NAMES[operator] || operator || '',operator_code:operator,
      origin:placeName(j.OriginName) || '',destination:placeName(j.DestinationName) || '',direction_ref:j.DirectionRef || '',time:clock,
      planned_time:display.planned,expected_time:display.expected,actual_time:display.actual,
      active_until_time:isoClock(activeUntilIso(c,eventType)),platform:c.platform,passing:Boolean(c.passing),
      status,...(status==='Innstilt'?{siri_cancelled:true}:{}),...(visit.train_formation?{formation:visit.train_formation}:{}),
      current_location:null,source:'Bane NOR SIRI SM',event_type:eventType});
  }
  // A train that passes the station twice has two visits with the same journey
  // id; number them the same way as locationOccurrences().
  const byJourney=new Map();
  for(const item of items) byJourney.set(item.journey_id,[...(byJourney.get(item.journey_id) || []),item]);
  for(const visits of byJourney.values()) {
    if(visits.length<2) continue;
    visits.sort((a,b)=>(a.planned_time || a.time).localeCompare(b.planned_time || b.time));
    let occurrence=0, previous=null;
    for(const visit of visits) {
      const time=visit.planned_time || visit.time;
      if(previous && clockDistance(previous,time)>=OCCURRENCE_GAP_MINUTES) occurrence++;
      if(occurrence) visit.occurrence=occurrence;
      previous=time;
    }
  }
  items.sort(compareItems);
  return {unsupported:false,items,source_time:delivery.ResponseTimestamp || service.ResponseTimestamp || null};
}
// For a repeated visit, only use a uniquely matching call near the scheduled
// time. A partial feed can omit the earlier visit, so its index is not enough.
function matchingPlatformCall(calls, clock, repeated) {
  if(!repeated && calls.length===1 && (!clock || !(calls[0].planned || calls[0].expected || calls[0].actual))) return calls[0];
  if(!clock) return null;
  const matches=calls.filter(call=>clockDistance(call.planned || call.expected || call.actual,clock)<OCCURRENCE_GAP_MINUTES/2);
  return matches.length===1 ? matches[0] : null;
}

async function enrichTogkartMetadata(items, locationCode) {
  if(!items.length) return items;
  let dataset;
  try { dataset=await getLocationEt(locationCode); } catch { dataset=null; }
  if(!dataset?.journeys?.length) return items;
  const journeys=new Map(dataset.journeys.map(journey=>[journey.journey_id,journey]));
  return items.map(item=>{
    const meta=journeys.get(item.journey_id);
    if(!meta) return item;
    const routeNames=new Map(meta.route.filter(call=>call.name && call.name!==call.code).map(call=>[call.code,call.name]));
    const siriCalls=locationOccurrences(meta,locationCode);
    const siriPlatform=knownPlatform(matchingPlatformCall(siriCalls,item.planned_time || item.time,
      Boolean(item.occurrence) || siriCalls.length>1)?.platform);
    return {...item,...(siriPlatform?{platform:siriPlatform,siri_platform:siriPlatform}:{}),
      origin:meta.origin || item.origin,destination:meta.destination || item.destination,
      operator:meta.operator || item.operator,category:meta.category || item.category,
      direction_ref:meta.direction_ref || item.direction_ref,
      current_location:routeNames.get(item.current_location_code) || item.current_location};
  });
}

export function enrichJourneyRouteNames(journey, metadataJourney) {
  if(!journey || !metadataJourney) return journey;
  const names=new Map(metadataJourney.route.filter(call=>call.name && call.name!==call.code).map(call=>[call.code,call.name]));
  return {...journey,route:journey.route.map(call=>({...call,name:names.get(call.code) || call.name}))};
}

// Togkart forecasts only the next few points; SIRI ET has a forecast for the
// rest of the route. A point Togkart has neither a time nor a forecast for
// gets ET's (405 from Dombås: Trondheim S 06:41, on time).
export function withSiriForecasts(journey, siriJourney) {
  if(!journey?.route || !siriJourney?.route) return journey;
  const same=(a,b)=>a && b && Date.parse(a)===Date.parse(b);
  // A forecast that only repeats the plan is believed only of a train on time
  // where it was last registered; a late one goes on being worked out.
  const last=journey.route.findLast(isRegistered);
  const onTime=last ? Math.abs(registeredDelay(last) ?? Infinity)<60000 : false;
  let changed=false;
  const route=journey.route.map(call=>{
    if(isRegistered(call) || hasOwnForecast(call) || String(call.status_raw || '').toLowerCase()==='cancelled') return call;
    const match=siriJourney.route.find(other=>other.code===call.code &&
      (same(other.aimed_arrival_iso,call.aimed_arrival_iso) || same(other.aimed_departure_iso,call.aimed_departure_iso)));
    if(!match || !hasOwnForecast(match) || (!onTime && !ownStretchForecast(match))) return call;
    changed=true;
    return {...call,expected_arrival_iso:match.expected_arrival_iso || '',expected_departure_iso:match.expected_departure_iso || '',
      expected_iso:match.expected_iso || '',expected:match.expected ?? null,...(match.prediction_inaccurate?{prediction_inaccurate:true}:{})};
  });
  return changed?{...journey,route}:journey;
}
export function preferSiriRoutePlatforms(journey, siriJourney, locationCode, item) {
  const boardPlatform=platformFromSiri(item);
  const visits=locationOccurrences(journey,locationCode);
  const boardCall=boardPlatform ? matchingPlatformCall(visits,item.planned_time || item.time,
    Boolean(item.occurrence) || visits.length>1) : null;
  const siriCallsByCode=new Map(), routeCounts=new Map();
  for(const call of journey.route) routeCounts.set(call.code,(routeCounts.get(call.code) || 0)+1);
  return {...journey,route:journey.route.map(call=>{
    if(call===boardCall) return {...call,platform:boardPlatform};
    if(!call.code || !siriJourney) return call;
    if(!siriCallsByCode.has(call.code)) siriCallsByCode.set(call.code,locationOccurrences(siriJourney,call.code));
    const candidates=siriCallsByCode.get(call.code);
    const match=matchingPlatformCall(candidates,call.planned || call.expected || call.actual,
      candidates.length>1 || routeCounts.get(call.code)>1);
    const platform=knownPlatform(match?.platform);
    return platform ? {...call,platform} : call;
  })};
}

async function enrichSmItems(items, locationCode, eventType) {
  if(!items.length) return items;
  let dataset;
  try { dataset=await getLocationEt(locationCode); }
  catch {
    // One retry: without ET, trains that have not started could be shown as
    // delayed from Stop Monitoring forecasts alone.
    try { dataset=await getLocationEt(locationCode,true); } catch { return items; }
  }
  const journeys=new Map(dataset.journeys.map(journey=>[journey.journey_id,journey]));
  return items.map(item => {
    const journey=journeys.get(item.journey_id);
    if(!journey) return item;
    const call=locationOccurrences(journey,locationCode)[Number(item.occurrence) || 0];
    if(!call) return item;
    const current=currentPosition(journey);
    const display=callDisplayTimes(call,eventType);
    const status=journeyCallStatus(journey,call,eventType);
    const forecast=status==='Planlagt' ? forecastDelayMinutes(journey,call,eventType) : null;
    return {...item,
      time:(forecast && display.planned) || isoClock(callIso(call,eventType)) || item.time,forecast_delay_minutes:forecast,
      planned_time:display.planned || item.planned_time, expected_time:display.expected || item.expected_time,
      actual_time:display.actual || item.actual_time, active_until_time:isoClock(activeUntilIso(call,eventType)) || item.active_until_time,
      platform:knownPlatform(call.platform) || item.platform, passing:Boolean(call.passing || item.passing),
      status, current_location:current?.name || null, source:'Bane NOR SIRI ET'};
  });
}
export function combineEventItems(arrivalItems=[],departureItems=[]) {
  const graphJourneys=new Set();
  const items=[
    ...arrivalItems.map(item=>({...item,event_type:item.graph_only?item.graph_event || 'graph':'arrival'})),
    ...departureItems.map(item=>({...item,event_type:item.graph_only?item.graph_event || 'graph':'departure'})),
  ];
  // A graph-only item is an inference. If either event feed has an ordinary
  // record for the same train number, keep that record and discard the guess.
  const trainNumber=item=>{
    const value=String(item?.train_no || '').trim();
    return value && value!=='–'?value:null;
  };
  const authoritativeNumbers=new Set(items.filter(item=>!item.graph_only).map(trainNumber).filter(Boolean));
  return items.filter(item=>{
    if(!item.graph_only) return true;
    if(authoritativeNumbers.has(trainNumber(item))) return false;
    if(graphJourneys.has(item.journey_id)) return false;
    graphJourneys.add(item.journey_id);
    return true;
  }).sort((a,b)=>compareItems(a,b) || a.event_type.localeCompare(b.event_type));
}
// Status shown to the user: whether real-time sources answered and how many of
// the route graphs for the location could be loaded.
function sourceStatus(graphResult, realtimeUnavailable=false) {
  return {realtime_unavailable:Boolean(realtimeUnavailable),
    plan_unavailable:Boolean(graphResult?.plan_failed),plan_stale_since:graphResult?.plan_stale_since || null,
    graphs_loaded:Number(graphResult?.graphs_loaded) || 0,graphs_expected:Number(graphResult?.graphs_expected) || 0,
    graphs_pending:Number(graphResult?.graphs_pending) || 0,
    ...(graphResult?.graphs_failed?{graphs_failed:true}:{})};
}
// Trains the board has from the graphs only: at a block post, or any other
// point without real-time data, no feed has the train there. Togkart may
// still have it running: then a point is put in its route at the time the
// graph gives, with the train's delay from the next forecast or the last
// registered stop, and the board shows it like any other train there.
const togkartTrainsCache=new Map();
async function getTogkartTrains(numbers) {
  const key=[...numbers].sort().join(',');
  const cached=togkartTrainsCache.get(key);
  if(cached && Date.now()-cached.ts<20000) return cached.promise;
  const entry={ts:Date.now(),promise:fetchJson(`/api/togkart?trains=${key}`).then(parseTogkart)};
  if(togkartTrainsCache.size>50) togkartTrainsCache.clear();
  togkartTrainsCache.set(key,entry);
  try { return await entry.promise; }
  catch(error) { if(togkartTrainsCache.get(key)===entry) togkartTrainsCache.delete(key); throw error; }
}
// When the graph has the train at this point.
function graphPointTime(item,locationCode,date) {
  const point=(item.graph_route || []).find(stop=>stop.code===locationCode && stop.time===item.planned_time)
    || (item.graph_route || []).find(stop=>stop.code===locationCode);
  const time=point?.time || item.planned_time || item.time;
  if(!time) return null;
  const aimed=zonedIso(point?.date || (item.day_offset ? addDays(date,item.day_offset) : date),time);
  return {time,aimed,at:Date.parse(aimed)};
}
// The one running journey of the graph train that passes this point at the
// graph's time. Matched on time, not on the date the journey started, so a
// night train from yesterday is found too.
function graphLiveJourney(journeys,item,locationCode,date) {
  const no=String(item?.train_no || '').trim(), when=graphPointTime(item,locationCode,date);
  if(!no || !when) return null;
  const found=journeys.filter(journey=>String(journey.train_no).trim()===no && journey.route?.length).filter(journey=>{
    const here=journey.route.filter(call=>call.code===locationCode);
    if(here.length) return here.some(call=>Math.abs(callSortTime(call)-when.at)<=90*60000);
    return when.at>=callSortTime(journey.route[0])-30*60000 && when.at<=callSortTime(journey.route.at(-1))+30*60000;
  });
  return found.length===1 ? found[0] : null;
}
function graphPointCall(journey,item,locationCode,date,locationName) {
  const when=graphPointTime(item,locationCode,date);
  if(!when) return null;
  const {time,aimed,at}=when;
  const route=journey.route;
  if(!(at>=callSortTime(route[0])-30*60000 && at<=callSortTime(route.at(-1))+30*60000)) return null;
  // The plan for the point: a warning that the train may be late here comes
  // with the journey (withNearestDelay), no time taken over from elsewhere.
  return {code:locationCode,name:locationName || locationCode,planned_iso:aimed,expected_iso:'',actual_iso:'',
    aimed_arrival_iso:aimed,aimed_departure_iso:aimed,expected_arrival_iso:'',expected_departure_iso:'',
    actual_arrival_iso:'',actual_departure_iso:'',planned:time,expected:'',actual:'',
    platform:'',passing:true,status_raw:'',state:'estimated',activity:'P',graph_point:true};
}
async function liveGraphItems(items,locationCode,locationName,date,eventType) {
  const graphItems=items.filter(item=>item.graph_only && item.train_no && !/innstilt/i.test(String(item.status || '')));
  const numbers=[...new Set(graphItems.map(item=>String(item.train_no).trim()))].filter(no=>/^\d{1,6}$/.test(no)).slice(0,60);
  if(!numbers.length) return items;
  let live;
  try { live=await getTogkartTrains(numbers); } catch { return items; }
  const result=items.map(item=>{
    if(!graphItems.includes(item)) return item;
    const journey=graphLiveJourney(live.journeys,item,locationCode,date);
    if(!journey) return item;
    let call=journey.route.some(stop=>stop.code===locationCode) ? null : graphPointCall(journey,item,locationCode,date,locationName);
    if(!call && !journey.route.some(stop=>stop.code===locationCode)) return item;
    const route=call ? [...journey.route,call].sort((a,b)=>callSortTime(a)-callSortTime(b)) : journey.route;
    const [liveItem]=queryDataset({journeys:[{...journey,route}]},locationCode,date,'00:00','23:59',true,eventType);
    if(!liveItem) return item;
    return {...liveItem,origin:liveItem.origin || item.origin,destination:liveItem.destination || item.destination,
      category:liveItem.category || item.category,operator:liveItem.operator || item.operator,line:liveItem.line || item.line,
      passing:true,graph_live:true,graph_route:item.graph_route,graph_url:item.graph_url,
      ...(item.graph_whole_route?{graph_whole_route:item.graph_whole_route}:{}),event_type:item.event_type};
  });
  // Names, operator and the ends of the journey from SIRI ET, as on a station board.
  const found=result.filter(item=>item.graph_live);
  if(!found.length) return result;
  let et;
  try { et=await getTrainsEt([...new Set(found.map(item=>String(item.train_no).trim()))]); } catch { return result; }
  return result.map(item=>{
    if(!item.graph_live) return item;
    const meta=et.journeys.find(journey=>journey.journey_id===item.journey_id);
    if(!meta) return item;
    const names=new Map(meta.route.filter(call=>call.name && call.name!==call.code).map(call=>[call.code,call.name]));
    return {...item,origin:meta.origin || item.origin,destination:meta.destination || item.destination,
      operator:meta.operator || item.operator,category:meta.category || item.category,line:meta.line || item.line,
      direction_ref:meta.direction_ref || item.direction_ref,current_location:names.get(item.current_location_code) || item.current_location};
  });
}

// A train that has gone from the station it set off from has «Avgått» there;
// on the way it has «Passert». The status stays «Passert», so every rule for a
// train that has gone still holds, and from_origin tells the page which word.
export function markDepartedFromOrigin(items=[],locationCode='',location='') {
  const here=new Set([locationCode,location].filter(Boolean).map(value=>String(value).trim().toLowerCase()));
  return items.map(item=>{
    const origin=String(item.origin || '').trim().toLowerCase();
    return origin && here.has(origin) && /passert/i.test(String(item.status || '')) ? {...item,from_origin:true} : item;
  });
}
export async function queryTrains(args) {
  const result=await queryTrainsForEvent(args);
  return {...result,items:markDepartedFromOrigin(result.items,args.locationCode,args.location)};
}
// Today's board can ask with realtimeOnly first: the trains the live feeds
// have, without the timetable and the graphs, which take the longest. The
// whole answer comes from the same question without it.
const NO_GRAPHS={items:[],operational_notices:[],source_time:null,cancelled_graph_trains:[],graphs_loaded:0,graphs_expected:0,graphs_pending:0};
async function queryTrainsForEvent({locationCode,location,date,fromTime,toTime,today,eventType='arrival',realtimeOnly=false}) {
  if(eventType==='both') {
    const [arrival,departure]=await Promise.all([
      queryTrains({locationCode,location,date,fromTime,toTime,today,realtimeOnly,eventType:'arrival'}),
      queryTrains({locationCode,location,date,fromTime,toTime,today,realtimeOnly,eventType:'departure'}),
    ]);
    const notices=[...new Map([...(arrival.operational_notices || []),...(departure.operational_notices || [])].map(notice=>[notice.id,notice])).values()];
    return {...arrival,items:combineEventItems(arrival.items,departure.items),operational_notices:notices,
      source_time:[arrival.source_time,departure.source_time].filter(Boolean).sort().at(-1) || null,
      realtime_at:newestTime(arrival.realtime_at,departure.realtime_at),
      realtime_unavailable:Boolean(arrival.realtime_unavailable || departure.realtime_unavailable),
      ...(arrival.entur || departure.entur?{entur:true}:{}),...(arrival.graphs_failed || departure.graphs_failed?{graphs_failed:true}:{}),
      plan_unavailable:Boolean(arrival.plan_unavailable || departure.plan_unavailable),
      plan_stale_since:[arrival.plan_stale_since,departure.plan_stale_since].filter(Boolean).sort()[0] || null,
      graphs_loaded:Math.min(arrival.graphs_loaded,departure.graphs_loaded),
      graphs_expected:Math.max(arrival.graphs_expected,departure.graphs_expected),
      graphs_pending:Math.max(arrival.graphs_pending || 0,departure.graphs_pending || 0)};
  }
  const base={location,location_code:locationCode,date};
  if(today && date<oldestArchiveDate(today)) {
    return {...base,items:[],operational_notices:[],source_time:null,mode:'beyond_archive',beyond_archive:true,
      realtime_unavailable:false,graphs_loaded:0,graphs_expected:0,graphs_pending:0};
  }
  if(date===today) {
    const graphs=()=>realtimeOnly ? NO_GRAPHS : getGraphItems(locationCode,date,fromTime,toTime,eventType,today);
    const nowOslo=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Oslo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
    const strictStart=minutes(fromTime)>minutes(nowOslo);
    const historical=minutes(toTime)<minutes(nowOslo) || minutes(fromTime)<minutes(nowOslo)-30;
    if(historical) {
      const [et,graphResult,liveResult]=await Promise.all([
        (async()=>{ try { return await getLocationEt(locationCode); } catch { return null; } })(),
        graphs(),
        (async()=>{ try {
          const live=await getTogkart(locationCode);
          return {live,items:await enrichTogkartMetadata(queryDataset(live,locationCode,date,fromTime,toTime,false,eventType),locationCode)};
        } catch { return null; } })(),
      ]);
      const etItems=et ? queryDataset(et,locationCode,date,fromTime,toTime,false,eventType) : [];
      // Trains that have finished are no longer in ET or Togkart: the times
      // Togkart registered come from today's archive, for the timetable's
      // trains too (2382 at Røros this morning).
      const dropped=await droppedTogkartItems([...etItems,...graphResult.items],liveResult?.live,locationCode,date,fromTime,toTime,false,eventType,et?.journeys || []);
      const knownJourneys=[...(et?.journeys || []),...(liveResult?.live?.journeys || []),...dropped.journeys];
      const merged=await liveGraphItems(mergeLiveItems(graphResult.items,etItems,[...(liveResult?.items || []),...dropped.items]),locationCode,location,date,eventType);
      const items=filterLiveItems(
        markLikelyArrivals(estimateOnStretch(applyDownstreamConfirmations(applyGraphCancellations(merged,graphResult,date,locationCode),knownJourneys,locationCode),knownJourneys,locationCode,date,eventType),knownJourneys,locationCode),
        fromTime,toTime,false,true,
      ).sort(compareItems);
      return {...base,items,operational_notices:graphResult.operational_notices,
        source_time:et?.source_time || liveResult?.live?.source_time || null,realtime_at:newestTime(et?.source_time,liveResult?.live?.source_time),mode:'live',...sourceStatus(graphResult,!et && !liveResult),...(et?.entur?{entur:true}:{})};
    }
    // On a five-minute step, so the same board asks the same question for
    // five minutes and the server can answer it from its cache.
    const smStartMinutes=Math.max(0,Math.floor((minutes(fromTime)-LIVE_LOOKBACK_MINUTES)/5)*5);
    const smStart=`${String(Math.floor(smStartMinutes/60)).padStart(2,'0')}:${String(smStartMinutes%60).padStart(2,'0')}`;
    const span=Math.max(1,minutes(toTime)-smStartMinutes);
    const p=new URLSearchParams({MonitoringRef:locationCode,StartTime:zonedIso(date,smStart),PreviewInterval:`PT${span}M`,MaximumStopVisits:'2000'});
    const [graphResult,smResult,liveResult]=await Promise.all([
      graphs(),
      (async()=>{ try {
        const sm=parseSmRoot(await getSmRootWithRetry(`/api/sm?${p}`),locationCode,date,fromTime,toTime,!strictStart,eventType);
        return sm.unsupported ? {items:[],time:null,failed:true} : {items:await enrichSmItems(sm.items,locationCode,eventType),time:sm.source_time};
      } catch { return {items:[],time:null,failed:true}; } })(),
      (async()=>{ try {
        const live=await getTogkart(locationCode);
        // Keep today's completed calls until after merging so their actual times can
        // replace stale Stop Monitoring entries before the final time filter.
        return {items:await enrichTogkartMetadata(queryDataset(live,locationCode,date,strictStart?fromTime:'00:00',toTime,!strictStart,eventType),locationCode),time:live.source_time,live};
      } catch { return {items:[],time:null,failed:true}; } })(),
    ]);
    // When Stop Monitoring fails, the station's Estimated Timetable carries the
    // same real-time calls. Only when that is missing too is there no real-time
    // source left, and the board says so.
    let locationEt=null, locationEtTried=false;
    const loadLocationEt=async()=>{
      if(!locationEtTried) { locationEtTried=true; try { locationEt=await getLocationEt(locationCode); } catch {} }
      return locationEt;
    };
    let smItems=smResult.items, smTime=smResult.time;
    if(smResult.failed) {
      const et=await loadLocationEt();
      if(et) { smItems=queryDataset(et,locationCode,date,strictStart?fromTime:'00:00',toTime,!strictStart,eventType); smTime=et.source_time || null; }
    }
    const realtimeUnavailable=smResult.failed && liveResult.failed && !locationEt;
    const dropped=await droppedTogkartItems([...smItems,...graphResult.items],liveResult.live,locationCode,date,strictStart?fromTime:'00:00',toTime,!strictStart,eventType,locationEt?.journeys || []);
    const liveItems=[...liveResult.items,...dropped.items];
    if(graphResult.items.length || smItems.length || liveItems.length) {
      const merged=await liveGraphItems(applyGraphCancellations(mergeLiveItems(graphResult.items,smItems,liveItems),graphResult,date,locationCode),locationCode,location,date,eventType);
      const awaitingConfirmation=merged.some(item=>!item.actual_time && item.time && (Number(item.day_offset)<0 || item.time<fromTime) &&
        !['passert','ankommet','innstilt'].some(value=>String(item.status || '').toLowerCase().includes(value)));
      if(awaitingConfirmation) await loadLocationEt();
      const knownJourneys=[...(locationEt?.journeys || []),...(liveResult.live?.journeys || []),...dropped.journeys];
      const items=filterLiveItems(markLikelyArrivals(estimateOnStretch(applyDownstreamConfirmations(merged,knownJourneys,locationCode),knownJourneys,locationCode,date,eventType),knownJourneys,locationCode),fromTime,toTime,!strictStart).sort(compareItems);
      return {...base,items,operational_notices:graphResult.operational_notices,source_time:smTime || liveResult.time,realtime_at:newestTime(smTime,liveResult.time,locationEt?.source_time),mode:'live',
        ...sourceStatus(graphResult,realtimeUnavailable),...(smResult.failed && locationEt?.entur?{entur:true}:{})};
    }
    const et=await loadLocationEt();
    const items=et?filterLiveItems(applyGraphCancellations(queryDataset(et,locationCode,date,fromTime,toTime,!strictStart,eventType),graphResult,date,locationCode),fromTime,toTime,!strictStart):[];
    return {...base,items,operational_notices:graphResult.operational_notices,source_time:et?.source_time || null,realtime_at:newestTime(et?.source_time,smTime,liveResult.time),mode:'live',
      ...sourceStatus(graphResult,smResult.failed && liveResult.failed && !et),...(et?.entur?{entur:true}:{})};
  }
  // The archive of an earlier date is fetched alongside the graphs.
  const archivePromise=date<today ? getArchivedTogkart(date,locationCode).catch(()=>null) : null;
  const graphResult=await getGraphItems(locationCode,date,fromTime,toTime,eventType,today);
  if(date===addDays(today,1)) {
    let et=null;
    try { et=await getLocationEt(locationCode); } catch {}
    const liveItems=et?queryDataset(et,locationCode,date,fromTime,toTime,false,eventType):[];
    return {...base,items:applyGraphCancellations(mergeLiveItems(graphResult.items,liveItems),graphResult,date,locationCode).sort(compareItems),
      operational_notices:graphResult.operational_notices,source_time:et?.source_time || graphResult.source_time || null,mode:et?'live':'planned',
      ...sourceStatus(graphResult),...(et?.entur?{entur:true}:{})};
  }
  let archive=null;
  try { archive=await (archivePromise || getArchivedTogkart(date,locationCode)); } catch {}
  const archivedItems=archive?queryDataset(date<today?markArchived(archive):archive,locationCode,date,fromTime,toTime,false,eventType):[];
  return {...base,items:mergeLiveItems(graphResult.items,[],archivedItems).sort(compareItems),
    operational_notices:graphResult.operational_notices,source_time:archive?.source_time || graphResult.source_time,
    archive_complete:archive?.archive_complete || false,mode:archive?'archived':'planned',
    archive_missing:date<today && !archive,
    archive_partial:date<today && Boolean(archive) && (archive.fare_count ?? archive.journeys?.length ?? 0)<PARTIAL_ARCHIVE_JOURNEYS,
    ...sourceStatus(graphResult),
    // An earlier date with an archive does not need the timetable.
    ...(archive?{plan_unavailable:false,plan_stale_since:null}:{})};
}

// A graph point is this stop when it is near any of the stop's times. A long
// stop has its arrival and departure far apart (2386 at Røros: 11:27 and
// 12:21), and the graph can draw either, or both as two pieces.
function graphPointAtStop(stop, point) {
  if(stop.code!==point.code) return false;
  const times=[stop.planned_arrival,stop.planned_departure,stop.planned,stop.expected_arrival,stop.expected_departure,
    stop.expected,stop.actual_arrival,stop.actual_departure,stop.actual].filter(Boolean);
  return times.some(time=>clockDistance(time,point.time)<=30);
}

export function mergeDetailRouteWithGraph(detail, graphRoute=[], locationCode='') {
  if(!detail?.route?.length || !graphRoute?.length) return detail;
  const route=detail.route, matches=[];
  let previousRouteIndex=-1;
  for(let graphIndex=0;graphIndex<graphRoute.length;graphIndex++) {
    const point=graphRoute[graphIndex];
    const routeIndex=route.findIndex((stop,index)=>index>previousRouteIndex && graphPointAtStop(stop,point));
    if(routeIndex<0) continue;
    matches.push({graphIndex,routeIndex});
    previousRouteIndex=routeIndex;
  }
  if(!matches.length) return detail;
  const routeMatchByGraph=new Map(matches.map(match=>[match.graphIndex,match.routeIndex]));
  const firstRouteIndex=matches[0].routeIndex, lastRouteIndex=matches.at(-1).routeIndex;
  // SIRI decides which stations the train calls at and in what order. The
  // graph only adds the points SIRI leaves out (block posts and stations the
  // train runs through), so a graph misread can never put a SIRI station in
  // the route twice or out of order.
  const inSiriRoute=point=>route.some(stop=>graphPointAtStop(stop,point));
  const graphStops=graphRoute.flatMap((point,index)=>{
    const routeIndex=routeMatchByGraph.get(index);
    if(routeIndex!=null) return [route[routeIndex]];
    if(inSiriRoute(point)) return [];
    return [{
      code:point.code,name:point.name || point.code,planned:point.time,expected:null,actual:null,
      ...(point.date?{planned_date:point.date}:{}),
      planned_arrival:null,expected_arrival:null,actual_arrival:null,
      planned_departure:null,expected_departure:null,actual_departure:null,
      platform:'',passing:true,status:'Planlagt passering',state:'planned',
      selected:point.code===locationCode,graph_passing:true,
    }];
  });
  const matchedRouteIndexes=new Set(matches.map(match=>match.routeIndex));
  const missingSiriStops=route.slice(firstRouteIndex,lastRouteIndex+1)
    .filter((stop,index)=>!matchedRouteIndexes.has(firstRouteIndex+index));
  for(const stop of missingSiriStops) {
    const stopTime=stop.planned || stop.actual || stop.expected;
    let insertAt=graphStops.findIndex(point=>clockDistance(stopTime,point.planned || point.actual || point.expected)<=30 &&
      minutes(stopTime)<minutes(point.planned || point.actual || point.expected));
    if(insertAt<0) insertAt=graphStops.length;
    graphStops.splice(insertAt,0,stop);
  }
  const merged=[...route.slice(0,firstRouteIndex),...graphStops,...route.slice(lastRouteIndex+1)];
  for(let index=0;index<merged.length;index++) {
    const stop=merged[index];
    if(!stop.graph_passing) continue;
    if(merged.slice(index+1).some(later=>!later.graph_passing && ['recorded','current'].includes(later.state))) {
      stop.state='recorded';
      stop.status='Passert';
    }
  }
  // A graph point is cancelled when the train is cancelled out of the station
  // before it and into the station after it.
  for(let index=0;index<merged.length;index++) {
    if(!merged[index].graph_passing) continue;
    const before=merged.slice(0,index).findLast(stop=>!stop.graph_passing), after=merged.slice(index+1).find(stop=>!stop.graph_passing);
    if((before?.status==='Innstilt' || before?.departure_cancelled) && (after?.status==='Innstilt' || after?.arrival_cancelled)) merged[index].status='Innstilt';
  }
  return {...detail,route:merged,source:detail.source?.includes('rutegraf')?detail.source:`${detail.source} + rutegraf`};
}

// A train standing at a station a few minutes past its departure, with no
// departure registered: it has been stopped (2389 at Koppang from 17:14, to
// leave 17:42, gone 19:54).
const HALTED_AFTER_MINUTES=10;
export function haltedAt(journey, now=Date.now()) {
  if(journey?.archived) return null;
  const route=journey?.route || [];
  const index=route.findLastIndex(isRegistered), last=route[index];
  if(!last || index===route.length-1 || !last.actual_arrival_iso || last.actual_departure_iso || last.passing || last.departure_cancelled) return null;
  const departure=Date.parse(last.aimed_departure_iso || '');
  if(!Number.isFinite(departure)) return null;
  // A train that came in late leaves once it has had its stop, so the time it
  // should be gone is its departure or its arrival plus the planned stop,
  // whichever is later. Only ten minutes past that, with nothing new heard,
  // has it stopped there (707 came to Kongsberg 08:40 for 08:36).
  const arrived=Date.parse(last.actual_arrival_iso), aimedArrival=Date.parse(last.aimed_arrival_iso || '');
  const dwell=Number.isFinite(aimedArrival) ? Math.max(0,departure-aimedArrival) : 0;
  const leaveBy=Math.max(departure,Number.isFinite(arrived) ? arrived+dwell : departure);
  if(now-leaveBy<HALTED_AFTER_MINUTES*60000) return null;
  return {name:last.name || last.code,arrived:isoClock(last.actual_arrival_iso),departure:isoClock(last.aimed_departure_iso),
    minutes:Math.floor(now/60000)-Math.floor(departure/60000)};
}
// Stops where a missing time says nothing about the train: it is seldom
// registered there. The server works the list out from the archive.
let seldomRegistered=new Set(SELDOM_REGISTERED);
export async function loadSeldomRegistered() {
  const codes=(await fetchJson('/api/seldom-registered'))?.codes;
  if(Array.isArray(codes) && codes.length) seldomRegistered=new Set(codes);
}
// A train registered as gone from a point and then not seen again, ten minutes
// after it should have come to its next stop: 320 left Langeland 15:10 on 28
// December and never came to Lillestrøm 15:15, with a forecast that only
// repeated the plan. Only a stop where trains are registered counts, and not
// the last one: Bane NOR drops a train as it arrives there.
const SILENT_MAX_MS=3*60*60*1000;
export function silentSince(journey, now=Date.now()) {
  if(journey?.archived || journey?.cancelled) return null;
  const route=journey?.route || [];
  const index=route.findLastIndex(isRegistered), last=route[index];
  if(!last || last.departure_cancelled) return null;
  const leftAt=Date.parse(last.actual_departure_iso || (last.passing && last.actual_arrival_iso) || '');
  const leftPlanned=Date.parse(last.aimed_departure_iso || last.aimed_arrival_iso || '');
  const nextIndex=route.findIndex((call,at)=>at>index && !call.passing && !noRegistrationStretch(call.code) && !seldomRegistered.has(call.code)), next=route[nextIndex];
  if(nextIndex<0 || nextIndex===route.length-1) return null;
  if(route.slice(index+1,nextIndex+1).some(call=>String(call.status_raw || '').toLowerCase()==='cancelled' || call.arrival_cancelled)) return null;
  const planned=next.aimed_arrival_iso || next.aimed_departure_iso, plannedAt=Date.parse(planned || '');
  if(![leftAt,leftPlanned,plannedAt].every(Number.isFinite)) return null;
  // As long as planned from where it was seen, or Bane NOR's own later forecast.
  const forecast=Date.parse(next.expected_arrival_iso || next.expected_departure_iso || '');
  const due=Math.max(plannedAt,leftAt+Math.max(0,plannedAt-leftPlanned),Number.isFinite(forecast) ? forecast : 0);
  if(now-due<HALTED_AFTER_MINUTES*60000 || now-due>SILENT_MAX_MS) return null;
  return {name:last.name || last.code,at:isoClock(last.actual_departure_iso || last.actual_arrival_iso),next:next.name || next.code,planned:isoClock(planned)};
}
// A train that ends at a station and has most likely come there, though no one
// registered it: 416 left Støren 17:25 on 28 December, Bane NOR moved the
// forecast for Røros on until 19:24, and then left it there. In a sample of 40
// arrivals the last forecast was within a minute of the arrival. A
// forecast also stops when a train is lost on the way (320 before Lillestrøm),
// so there may be no point left where it should have been registered, and
// Bane NOR must not have marked the forecast as inaccurate.
export function likelyArrival(journey, now=Date.now()) {
  if(journey?.archived || journey?.cancelled) return null;
  const route=journey?.route || [], final=route.at(-1);
  const index=route.findLastIndex(isRegistered), last=route[index];
  if(!last || index===route.length-1 || last.departure_cancelled) return null;
  if(String(final.status_raw || '').toLowerCase()==='cancelled' || final.arrival_cancelled || final.prediction_inaccurate) return null;
  const leftAt=Date.parse(last.actual_departure_iso || (last.passing && last.actual_arrival_iso) || '');
  const leftPlanned=Date.parse(last.aimed_departure_iso || last.aimed_arrival_iso || '');
  const planned=Date.parse(final.aimed_arrival_iso || ''), forecast=Date.parse(final.expected_arrival_iso || '');
  if(![leftAt,leftPlanned,planned,forecast].every(Number.isFinite)) return null;
  if(route.slice(index+1,-1).some(call=>!noRegistrationStretch(call.code) && !seldomRegistered.has(call.code) && !blockpostSet.has(call.code))) return null;
  // A forecast that has the train there much sooner than it can run is no forecast.
  if(forecast-leftAt<(planned-leftPlanned)*0.7) return null;
  if(now-forecast<HALTED_AFTER_MINUTES*60000 || now-forecast>SILENT_MAX_MS) return null;
  return {name:final.name || final.code,code:final.code,at:isoClock(final.expected_arrival_iso)};
}
const LIKELY_ARRIVED='Trolig ankommet';
// On the board of the station where the train ends. The source that
// registered it last decides.
export function markLikelyArrivals(items=[],journeys=[],locationCode='',now=Date.now()) {
  return items.map(item=>{
    if(item.event_type==='departure' || item.actual_time || item.graph_only || /innstilt|passert|ankommet/i.test(String(item.status || ''))) return item;
    const [journey]=journeys.filter(found=>found.journey_id===item.journey_id && lastRegisteredAt(found)>0)
      .sort((a,b)=>lastRegisteredAt(b)-lastRegisteredAt(a));
    const likely=journey && likelyArrival(journey,now);
    if(!likely || likely.code!==locationCode || item.planned_time!==isoClock(journey.route.at(-1).aimed_arrival_iso)) return item;
    const {delay_source,delay_warning,...rest}=item;
    return {...rest,time:likely.at,expected_time:likely.at,status:LIKELY_ARRIVED,forecast_delay_minutes:null,unconfirmed_remaining_minutes:null};
  });
}
// An earlier day keeps only what was registered: a forecast Togkart still had
// for a stop the train never was registered at is no time it came there.
function archivedRegisteredOnly(journey) {
  if(!journey?.archived) return journey;
  return {...journey,route:journey.route.map(call=>({...call,
    expected_arrival_iso:call.actual_arrival_iso || '',expected_departure_iso:call.actual_departure_iso || '',
    expected_iso:call.actual_departure_iso || call.actual_arrival_iso || '',expected:isoClock(call.actual_departure_iso || call.actual_arrival_iso || '') || ''}))};
}
// The status of a stop in the train view. A cancelled stop stays cancelled
// also when the train is registered there or further on: 1178 was cancelled
// from Oslo S on 26 December, yet Togkart had it leave there 00:35 and come to
// Stabekk, its last stop. eventType: the board the train was opened from. In
// the route a stop with only one of its events cancelled follows the other.
function detailCallStatus(journey, call, passed, eventType) {
  if(journey?.cancelled || String(call?.status_raw || '').toLowerCase()==='cancelled') return 'Innstilt';
  let event='auto';
  if(call?.departure_cancelled || call?.arrival_cancelled) {
    event=['arrival','departure'].includes(eventType) ? eventType :
      eventType==='route' ? (call.departure_cancelled && callHasArrival(call) ? 'arrival' : 'departure') : 'auto';
    if(delayStatus(call,event)==='Innstilt') return 'Innstilt';
  }
  return passed ? 'Passert' : journeyCallStatus(journey,call,event);
}
export function detailFromJourney(journeyIn, locationCode, sourceTime, eventType='auto') {
  if(!journeyIn) return null;
  const registeredJourney=archivedRegisteredOnly(journeyIn);
  const halted=haltedAt(registeredJourney), silent=halted ? null : silentSince(registeredJourney);
  const likely=halted || silent ? null : likelyArrival(registeredJourney);
  // Bane NOR marks the forecast inaccurate where the train goes next.
  const lastIndex=registeredJourney.route?.findLastIndex(isRegistered) ?? -1;
  const uncertainForecast=!halted && Boolean(registeredJourney.route?.slice(lastIndex+1).find(call=>
    String(call.status_raw || '').toLowerCase()!=='cancelled')?.prediction_inaccurate);
  const journey=withNearestDelay(registeredJourney);
  const selected=selectedCall(journey,locationCode), current=currentPosition(journey);
  const currentIndex=current ? journey.route.indexOf(current) : -1;
  const route=journey.route.map((call,index)=>({code:call.code,name:call.name,planned:call.planned,expected:call.expected,actual:call.actual,
    planned_arrival:isoClock(call.aimed_arrival_iso),expected_arrival:isoClock(call.expected_arrival_iso),actual_arrival:isoClock(call.actual_arrival_iso),
    planned_departure:isoClock(call.aimed_departure_iso),expected_departure:isoClock(call.expected_departure_iso),actual_departure:isoClock(call.actual_departure_iso),
    ...(call.estimated?{estimated:true}:{}),...(call.delay_warning?{delay_warning:call.delay_warning}:{}),
    ...(call.set_arrival_iso?{set_arrival:isoClock(call.set_arrival_iso),
      // Came in a whole minute or more after it should have left.
      set_arrival_late:Date.parse(call.set_arrival_iso)-Date.parse(call.aimed_departure_iso)>=60000}:{}),
    platform:call.platform,passing:Boolean(call.passing),status:detailCallStatus(journey,call,currentIndex>=0 && index<currentIndex,'route'),
    ...(call.arrival_cancelled?{arrival_cancelled:true}:{}),...(call.departure_cancelled?{departure_cancelled:true}:{}),
    state:currentIndex>=0 && index<currentIndex?'recorded':current===call?'current':call.state,selected:call.code===locationCode}));
  const selectedIndex=selected ? journey.route.indexOf(selected) : -1;
  const selectedPassed=currentIndex>=0 && selectedIndex<currentIndex;
  const knownStatus=selected ? (!selectedPassed && uncertainPointStatus(journey,selected)?.status ||
    detailCallStatus(journey,selected,selectedPassed,eventType)) : '–';
  const selectedStatus=likely && selectedIndex===journey.route.length-1 ? LIKELY_ARRIVED : silent && selectedIndex>currentIndex && knownStatus==='I rute' ? 'Forsinket' : knownStatus;
  return {journey_id:journey.journey_id,train_no:journey.train_no,line:journey.line,category:journey.category,operator:journey.operator,
    origin:journey.origin,destination:journey.destination,status:selectedStatus,from_origin:selectedIndex===0 && journey.route.length>1,passing:Boolean(selected?.passing),...(selected?oneEventCancelled(journey,selected):{}),selected_time:selected?isoClock(callIso(selected)):null,
    ...(selected?.delay_source && !/Passert|passert|[Aa]nkommet|Innstilt/.test(selectedStatus)?{delay_source:selected.delay_source}:{}),
    ...(selected?.delay_warning && !/Passert|passert|[Aa]nkommet|Innstilt|Forsinket \+/.test(selectedStatus)?{delay_warning:selected.delay_warning}:{}),
    ...(halted?{halted}:{}),...(silent?{silent}:{}),...(likely?{likely_arrival:likely}:{}),...(uncertainForecast?{uncertain_forecast:true}:{}),
    current_location:current?.name || 'Ikke registrert ennå',route,source:journey.source,source_time:sourceTime};
}

export function markGraphCancelledDetail(detail) {
  if(!detail) return detail;
  return {...detail,status:'Innstilt ifølge rutegraf',route:(detail.route || []).map(stop=>({...stop,status:'Innstilt'}))};
}

export function shouldApplyGraphCancellationDetail(item) {
  return Boolean(item?.graph_cancelled && String(item.status || '').toLowerCase().includes('ifølge rutegraf'));
}

// Used when a train is on the board (e.g. from Stop Monitoring only) but no feed
// has its full journey: show what the board knows instead of failing.
export function detailFromItem(item, locationCode, locationName='') {
  if(!item) return null;
  const status=String(item.status || '–');
  const graphRoute=item.graph_route || [];
  const route=graphRoute.length
    ? graphRoute.map(stop=>({code:stop.code,name:stop.name,planned:stop.time,expected:null,actual:null,
      ...(stop.date?{planned_date:stop.date}:{}),
      planned_arrival:null,expected_arrival:null,actual_arrival:null,planned_departure:null,expected_departure:null,
      actual_departure:null,platform:stop.code===locationCode?item.platform || '':'',passing:false,status:'Planlagt',state:'planned',selected:stop.code===locationCode}))
    : [{code:locationCode,name:locationName || locationCode,planned:item.planned_time || item.time || null,expected:item.expected_time || null,
      actual:item.actual_time || null,planned_arrival:null,expected_arrival:null,actual_arrival:null,planned_departure:null,expected_departure:null,
      actual_departure:null,platform:item.platform || '',passing:Boolean(item.passing),status,state:item.actual_time?'recorded':'planned',selected:true}];
  return {journey_id:item.journey_id,train_no:item.train_no,line:item.line,category:item.category || 'Ukjent',operator:item.operator || '',
    origin:item.origin || '',destination:item.destination || '',status,passing:Boolean(item.passing),selected_time:item.time || null,
    current_location:item.current_location || 'Ikke tilgjengelig',route,source:item.source,source_url:item.graph_url || null,source_time:null,
    limited:true};
}

// The archived journey of a train: what actually happened, call by call.
// The board item may carry the id of another feed, so fall back to the
// train number at this location, nearest in time.
async function archivedDetail(date,journeyId,item,locationCode,earlierDay=false) {
  // The trains at this place, as the board has them; a train found some
  // other way (the train search) may not call here, so then by its number.
  const trainNo=String(item?.train_no || '').trim();
  let archive;
  try { archive=await getArchivedTogkart(date,locationCode); } catch { archive=null; }
  if(trainNo && !archive?.journeys?.some(x=>x.journey_id===journeyId || String(x.train_no).trim()===trainNo)) {
    try { archive=await getArchivedTogkartTrains(date,[trainNo]); } catch {}
  }
  if(!archive) return null;
  const journeys=archive?.journeys || [];
  let journey=journeys.find(x=>x.journey_id===journeyId);
  if(!journey && trainNo) {
    const target=item?.planned_time || item?.time;
    journey=journeys
      .filter(x=>String(x.train_no).trim()===trainNo && x.route?.some(call=>call.code===locationCode))
      .map(x=>({x,distance:target?clockDistance(x.route.find(call=>call.code===locationCode)?.planned,target):0}))
      .filter(({distance})=>distance<=90)
      .sort((a,b)=>a.distance-b.distance)[0]?.x;
  }
  return journey?detailFromJourney(earlierDay?{...journey,archived:true}:journey,locationCode,archive.source_time,item?.event_type):null;
}

// The train-number lookup reads the same full ET file as the station board,
// so it agrees with the board; Bane NOR's own filtered ET can lag behind it.
async function liveEtJourney(journeyId,item,force) {
  const loads=[];
  if(item?.train_no) loads.push(()=>getTrainsEt([item.train_no],true));
  if(item) loads.push(()=>getFilteredEt(item,force));
  for(const load of loads) {
    try {
      const dataset=await load(), journey=dataset.journeys.find(x=>x.journey_id===journeyId);
      if(journey) return {journey,source_time:dataset.source_time};
    } catch {}
  }
  return null;
}

function graphRouteStop(stop, locationCode, extra={}) {
  return {code:stop.code,name:stop.name || stop.code,planned:stop.time,expected:null,actual:null,
    ...(stop.date?{planned_date:stop.date}:{}),
    planned_arrival:null,expected_arrival:null,actual_arrival:null,planned_departure:null,expected_departure:null,
    actual_departure:null,platform:'',passing:false,status:'Hentet fra rutegraf, ingen sanntidsdata',state:'planned',
    selected:stop.code===locationCode,...extra};
}

const WHOLE_GRAPH_ROUTE_TIMEOUT_MS=15000;
// The board waits this long for the whole routes before it shows the pieces.
const BOARD_GRAPH_ROUTES_TIMEOUT_MS=8000;
const GRAPH_ROUTES_BATCH=60;
const GRAPH_ROUTE_CACHE_MS=5*60*1000;
// The board and the train view share these answers, so both name a train the same.
const wholeGraphRouteCache=new Map();
const graphRouteKey=(trainNo,time)=>`${trainNo}@${time}`;
// The worker's answer for a work train the graphs do not draw clearly
// enough to read (one point alone, a train that holds a stretch of line):
// it is not shown.
export const UNREADABLE_GRAPH_TRAIN=Object.freeze({unreadable:true});
const wholeRouteOf=data=>data?.unreadable?UNREADABLE_GRAPH_TRAIN:Array.isArray(data?.route)?data.route:null;

// The whole route of each train ({train_no,time}) at this location: its stops
// from the server, or null when the graphs have no more than the piece. A
// train whose lookup failed is left out.
export async function graphWholeRoutes(date, locationCode, trains, timeout=BOARD_GRAPH_ROUTES_TIMEOUT_MS) {
  const now=Date.now(), cacheKey=train=>`${date}:${locationCode}:${graphRouteKey(train.train_no,train.time)}`;
  const wanted=[...new Map(trains.filter(train=>train.train_no && /^\d{1,6}$/.test(String(train.train_no)) && /^\d{2}:\d{2}$/.test(String(train.time || '')))
    .map(train=>[graphRouteKey(train.train_no,train.time),{train_no:String(train.train_no),time:train.time}])).values()];
  for(const [key,entry] of wholeGraphRouteCache) if(now-entry.ts>GRAPH_ROUTE_CACHE_MS) wholeGraphRouteCache.delete(key);
  const missing=wanted.filter(train=>!wholeGraphRouteCache.has(cacheKey(train)));
  for(let index=0;index<missing.length;index+=GRAPH_ROUTES_BATCH) {
    const batch=missing.slice(index,index+GRAPH_ROUTES_BATCH);
    const request=(async()=>{
      // One train, as the train view asks: the single lookup. More: one request for all.
      if(batch.length===1) {
        const [train]=batch;
        const params=new URLSearchParams({date,train:train.train_no,location:locationCode,time:train.time});
        const response=await fetchWithTimeout(`/api/daily-graph-train?${params}`,{timeout});
        if(response.status===404) return new Map([[graphRouteKey(train.train_no,train.time),null]]);
        if(!response.ok) throw new Error(`Datakilden svarte ${response.status}`);
        const data=await response.json();
        return new Map([[graphRouteKey(train.train_no,train.time),wholeRouteOf(data)]]);
      }
      const params=new URLSearchParams({date,location:locationCode,trains:batch.map(train=>graphRouteKey(train.train_no,train.time)).join(',')});
      const response=await fetchWithTimeout(`/api/daily-graph-trains?${params}`,{timeout});
      if(!response.ok) throw new Error(`Datakilden svarte ${response.status}`);
      const data=await response.json();
      return new Map((data?.trains || []).map(train=>[graphRouteKey(train.train_no,train.time),wholeRouteOf(train)]));
    })();
    for(const train of batch) {
      const key=cacheKey(train);
      const entry={ts:now,promise:request.then(routes=>{
        if(!routes.has(graphRouteKey(train.train_no,train.time))) throw new Error('Mangler i svaret');
        return routes.get(graphRouteKey(train.train_no,train.time));
      })};
      // A failed lookup is asked again next time.
      entry.promise.catch(()=>{ if(wholeGraphRouteCache.get(key)===entry) wholeGraphRouteCache.delete(key); });
      wholeGraphRouteCache.set(key,entry);
    }
  }
  const result=new Map();
  await Promise.all(wanted.map(async train=>{
    const entry=wholeGraphRouteCache.get(cacheKey(train));
    try { result.set(graphRouteKey(train.train_no,train.time),await entry.promise); } catch {}
  }));
  return result;
}

// The whole route only counts when it has more than the piece at the station.
function longerGraphRoute(stops, piece=[]) {
  return Array.isArray(stops) && stops.length>piece.length ? stops : null;
}

// Whether the train arrives (ends) or leaves (starts) here, by its route.
function graphEventAt(route, locationCode, time) {
  if(!route?.length || route.length<2) return null;
  const at=route.findIndex(stop=>stop.code===locationCode && stop.time===time);
  const index=at>=0 ? at : route.findIndex(stop=>stop.code===locationCode);
  if(index===route.length-1) return 'arrival';
  if(index===0) return 'departure';
  return null;
}

// A graph-only train is drawn in one graph per stretch of line, and the part
// after midnight is on the next day's graph. The worker follows it through
// the other graphs, so the route shows where it really starts and ends.
// Falls back to the piece at this station when that fails.
async function wholeGraphRoute(item, date, locationCode) {
  const time=item.planned_time || item.time;
  if(!item.train_no || !date || !/^\d{2}:\d{2}$/.test(String(time || ''))) return null;
  let stops;
  // The board has already looked the train up: use the same answer.
  if(item.graph_route_resolved) stops=item.graph_whole_route || null;
  else {
    const routes=await graphWholeRoutes(date,locationCode,[{train_no:String(item.train_no),time}],WHOLE_GRAPH_ROUTE_TIMEOUT_MS);
    stops=longerGraphRoute(routes.get(graphRouteKey(item.train_no,time)),item.graph_route || []);
  }
  if(!stops) return null;
  try {
    let names=new Map();
    try { names=new Map((await locations()).map(location=>[location.code,location.name])); } catch {}
    for(const stop of item.graph_route || []) if(stop.name && stop.name!==stop.code) names.set(stop.code,stop.name);
    const crossesMidnight=stops.some(stop=>stop.date && stop.date!==date);
    let selectedAt=-1;
    if(locationCode) selectedAt=stops.findIndex(stop=>stop.code===locationCode && (stop.date || date)===date && stop.time===time);
    return stops.map((stop,index)=>{
      const shown={...stop,name:names.get(stop.code) || stop.code,date:crossesMidnight?stop.date:undefined};
      // A train that stands at a station, or where two graphs meet (it
      // arrives in one and leaves in the other), has an arrival and a
      // departure. Over midnight too: the date goes with the time.
      const at=(day,clock)=>`${day || stop.date || date}T${clock}`;
      const changes=stop.arrival && at(stop.arrival_date,stop.arrival)<at(stop.date,stop.time);
      const leaves=!changes && stop.departure && at(stop.departure_date,stop.departure)>at(stop.date,stop.time);
      const extra=changes?{planned_arrival:stop.arrival,planned_departure:stop.time}:
        leaves?{planned_arrival:stop.time,planned_departure:stop.departure}:{};
      return graphRouteStop(shown,locationCode,{...extra,selected:selectedAt>=0?index===selectedAt:stop.code===locationCode});
    });
  } catch { return null; }
}

// force: true when the user asks for fresh data; 'live' for the train view's
// own refresh, which asks the live feeds again but keeps the timetable.
// The search field finds a train by its number on the chosen date: the live
// feeds today, the archive for earlier days and the timetable otherwise.
const operatingDate=journey=>journeyDate(journey) ||
  isoDate(journey.route?.[0]?.planned_iso || journey.route?.[0]?.aimed_departure_iso || '');
const stopClock=(stop,arrival=false)=>isoClock(arrival?stop?.aimed_arrival_iso:stop?.aimed_departure_iso) || stop?.planned || '';
// A train that only the graphs know of: its whole route through the graphs.
async function graphTrainsByNumber(no, date) {
  let data;
  try {
    const response=await fetchWithTimeout(`/api/daily-graph-find?${new URLSearchParams({date,train:no})}`,{timeout:WHOLE_GRAPH_ROUTE_TIMEOUT_MS});
    if(!response.ok) return [];
    data=await response.json();
  } catch { return []; }
  let names=new Map();
  try { names=new Map((await locations()).map(location=>[location.code,location.name])); } catch {}
  const name=stop=>names.get(stop.code) || stop.code;
  return (data?.trains || []).filter(train=>train.route?.length).map(train=>{
    const route=train.route, first=route[0], last=route.at(-1);
    return {journey_id:`graph:${date}:${no}:search:${first.code}:${first.time}`,train_no:no,line:`Graf ${train.lines?.[0] || ''}`.trim(),
      operator_code:'',operator:'',category:'Rutegraf',direction_ref:last.code,origin:name(first),destination:name(last),
      departure:first.time,arrival:last.arrival || last.time,cancelled:route.every(stop=>stop.cancelled),
      codes:route.map(stop=>stop.code),date,graph:true,graph_lines:train.lines || [],graph_whole_route:route};
  });
}
export async function findTrainsByNumber(trainNo, date, today) {
  const no=String(trainNo || '').trim();
  if(!/^\d{1,6}$/.test(no) || !date) return [];
  const found=new Map();
  const add=dataset=>{
    for(const journey of dataset?.journeys || []) {
      if(String(journey.train_no).trim()!==no || operatingDate(journey)!==date || !journey.route?.length) continue;
      const key=`${no}:${date}:${journey.route[0].code}`;
      if(!found.has(key)) found.set(key,journey);
    }
  };
  const settle=async loads=>{ for(const result of await Promise.allSettled(loads)) if(result.status==='fulfilled') add(result.value); };
  if(date===today) await settle([getTrainsEt([no]),getTogkart('',false,no)]);
  else if(date<today) await settle([getArchivedTogkartTrains(date,[no])]);
  if(!found.size) await settle([getPlan(date,'',false,[no],true,15000)]);
  if(!found.size) return graphTrainsByNumber(no,date);
  return [...found.values()].map(journey=>({
    journey_id:journey.journey_id,train_no:no,line:journey.line || '',operator_code:journey.operator_code || '',
    operator:journey.operator || '',category:journey.category || '',direction_ref:journey.direction_ref || '',
    origin:journey.origin || journey.route[0].name,destination:journey.destination || journey.route.at(-1).name,
    departure:stopClock(journey.route[0]),arrival:stopClock(journey.route.at(-1),true),
    cancelled:Boolean(journey.cancelled),codes:journey.route.map(stop=>stop.code).filter(Boolean),date,
  })).sort((a,b)=>a.departure.localeCompare(b.departure));
}

// A train on the board from the graphs only, at a block post for instance,
// may still be running with real-time data: Togkart has it by its number.
// One journey that day, or none (a number used twice is left to the graph).
async function liveGraphTrain(item,date,locationCode,force) {
  const no=String(item?.train_no || '').trim();
  if(!no) return null;
  let dataset;
  try { dataset=await getTogkart('',force,no); } catch { return null; }
  let journey=graphLiveJourney(dataset.journeys,item,locationCode,date), meta;
  if(!journey) return null;
  try {
    const et=await getTrainsEt([no],force);
    meta=et.journeys.find(x=>x.journey_id===journey.journey_id) || et.journeys.find(x=>String(x.train_no).trim()===no && operatingDate(x)===operatingDate(journey));
    if(meta) journey={...enrichJourneyRouteNames(journey,meta),origin:meta.origin || journey.origin,destination:meta.destination || journey.destination,
      operator:meta.operator || journey.operator,category:meta.category || journey.category};
  } catch {}
  return {journey:preferSiriRoutePlatforms(journey,meta,locationCode,item),source_time:dataset.source_time};
}

export async function trainDetail({journeyId,date,locationCode,locationName='',today,item,force=false}) {
  const withGraph=detail=>mergeDetailRouteWithGraph(detail,item?.graph_route || [],locationCode);
  const fromJourney=(journey,sourceTime)=>withGraph(detailFromJourney(journey,locationCode,sourceTime,item?.event_type));
  // A graph train found running on the board (graph_live) or not yet.
  if((item?.graph_only || item?.graph_live) && date===today) {
    const live=await liveGraphTrain(item,date,locationCode,force);
    if(live) {
      const detail=fromJourney(live.journey,live.source_time);
      // The point is not in the train's real-time route: its status from the
      // point put in at the graph's time, as on the board.
      const call=detail.status==='–' ? graphPointCall(live.journey,item,locationCode,date,locationName) : null;
      if(call) {
        const journey=withNearestDelay({...live.journey,route:[...live.journey.route,call].sort((a,b)=>callSortTime(a)-callSortTime(b))});
        const point=journey.route.find(stop=>stop.graph_point && stop.code===locationCode) || call;
        detail.status=uncertainPointStatus(journey,point)?.status || journeyCallStatus(journey,point);
        if(point.delay_warning && !/Passert|passert|Ankommet|Innstilt|Forsinket \+/.test(String(detail.status || ''))) detail.delay_warning=point.delay_warning;
      }
      return detail;
    }
  }
  if(item?.graph_only || item?.graph_live) {
    const whole=await wholeGraphRoute(item,date,locationCode);
    const route=whole || (item.graph_route || []).map(stop=>graphRouteStop(stop,locationCode));
    // Without a timetable the board names the ends of the piece in this
    // graph; the whole route knows where the train really starts and ends.
    const piece=item.graph_route || [];
    const origin=whole && item.origin===piece[0]?.name ? whole[0].name : item.origin;
    const destination=whole && item.destination===piece.at(-1)?.name ? whole.at(-1).name : item.destination;
    return {journey_id:item.journey_id,train_no:item.train_no,line:item.line,category:item.category || 'Ukjent',operator:item.operator || '',
      origin,destination,status:'Hentet fra rutegraf, ingen sanntidsdata',current_location:'Ikke tilgjengelig',source_time:null,
      source:item.source,source_url:item.graph_url || null,route,graph_only:true};
  }
  let dataset;
  if(date===today) {
    try {
      dataset=await getTogkart(locationCode,force,item?.train_no);
      let j=dataset.journeys.find(x=>x.journey_id===journeyId);
      if(j) {
        let meta;
        if(item) {
          try {
            const et=await getFilteredEt(item,force);
            meta=et.journeys.find(x=>x.journey_id===journeyId);
            if(meta) j={...withSiriForecasts(enrichJourneyRouteNames(j,meta),meta),origin:meta.origin || j.origin,destination:meta.destination || j.destination,operator:meta.operator || j.operator,category:meta.category || j.category};
          } catch {}
        }
        const route=preferSiriRoutePlatforms(j,meta,locationCode,item);
        return fromJourney(route,dataset.source_time);
      }
    } catch {}
    const live=item ? await liveEtJourney(journeyId,item,force) : null;
    // Gone from live Togkart, a train has often arrived: the archive has the
    // stations Togkart registered, where ET may still be guessing.
    if(item?.train_no) {
      let archived=null;
      try { archived=(await getArchivedTogkartTrains(today,[item.train_no])).journeys.find(x=>x.journey_id===journeyId); } catch {}
      if(archived && (!live || latestActual(archived)>=latestActual(live.journey))) {
        const meta=live?.journey;
        const j=meta?{...withSiriForecasts(enrichJourneyRouteNames(archived,meta),meta),origin:meta.origin || archived.origin,destination:meta.destination || archived.destination,
          operator:meta.operator || archived.operator,category:meta.category || archived.category}:archived;
        return fromJourney(preferSiriRoutePlatforms(j,meta,locationCode,item),archived.source_time);
      }
    }
    if(live) return fromJourney(live.journey,live.source_time);
    if(!item?.train_no) {
      try { dataset=await getLiveEt(true); } catch { dataset={journeys:[]}; }
      const liveJourney=dataset.journeys.find(x=>x.journey_id===journeyId);
      if(liveJourney) return fromJourney(liveJourney,dataset.source_time);
    }
    // A journey that ended earlier today has left the live feeds, but the
    // archive still has its actual times.
    const archived=await archivedDetail(date,journeyId,item,locationCode);
    if(archived) return withGraph(archived);
    // A planned journey may be absent from every live feed, for example when
    // it is cancelled before Togkart starts publishing it.
    try { dataset=await getPlan(date,locationCode,force===true,item?.train_no?[item.train_no]:[],true); } catch { dataset=null; }
  } else {
    // An earlier date: the archive has what actually happened.
    if(date<today) {
      const archived=await archivedDetail(date,journeyId,item,locationCode,true);
      if(archived) return withGraph(archived);
    }
    // After midnight on tomorrow's board: a train that set off today is
    // still in the live feeds, which have the stations it has passed.
    if(date>today && item?.train_no) {
      const live=await liveEtJourney(journeyId,item,force);
      if(live) return fromJourney(live.journey,live.source_time);
    }
    dataset=await getPlan(date,locationCode,force===true,item?.train_no?[item.train_no]:[],true);
  }
  const journey=dataset?.journeys?.find(x=>x.journey_id===journeyId);
  if(journey) return fromJourney(journey,dataset.source_time);
  return detailFromItem(item,locationCode,locationName);
}
