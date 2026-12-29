// Archive of what actually happened, built from Bane NOR's SIRI ET feed.
//
// The feed only holds journeys that are running or still to run, and drops a
// journey soon after it has arrived. The scheduled job therefore reads it every
// few minutes and keeps every journey that touches a date in one KV value per
// date. Journeys are stored in the same compact shape as the Togkart archive
// ("fares" with epoch-second times per stop), so the browser reads both alike.

export const SIRI_ARCHIVE_VERSION='v1';
export const SIRI_ARCHIVE_SOURCE='Bane NOR SIRI ET';

export function siriArchiveKey(date) {
  return `siri-archive:${SIRI_ARCHIVE_VERSION}:${date}`;
}

function tag(xml, name) {
  const match=xml.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return match ? decodeXml(match[1].trim()) : '';
}

function decodeXml(value) {
  return value.replace(/&(lt|gt|amp|quot|apos);/g,(_m,entity)=>({lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"})[entity]);
}

function epoch(value) {
  const time=Date.parse(value || '');
  return Number.isFinite(time) ? Math.round(time/1000) : null;
}

const SERVICE_KINDS={passengerTrain:'PT',freightTrain:'GT'};

function parseCall(xml) {
  const stop={city:tag(xml,'StopPointRef')};
  const track=tag(xml,'DeparturePlatformName') || tag(xml,'ArrivalPlatformName');
  if(track) stop.track=track;
  // As Togkart marks them, and by the same rule as the live SIRI ET: A when
  // only the arrival is cancelled, D when only the departure is, Y for both.
  const arrival=tag(xml,'ArrivalStatus'), departure=tag(xml,'DepartureStatus');
  if(arrival==='cancelled' && departure && departure!=='cancelled') stop.cancel='A';
  else if(departure==='cancelled' && arrival && arrival!=='cancelled') stop.cancel='D';
  else if(tag(xml,'Cancellation')==='true' || arrival==='cancelled' || departure==='cancelled') stop.cancel='Y';
  for(const [field,name] of [['sta','AimedArrivalTime'],['std','AimedDepartureTime'],['eta','ExpectedArrivalTime'],
    ['etd','ExpectedDepartureTime'],['ata','ActualArrivalTime'],['atd','ActualDepartureTime']]) {
    const value=epoch(tag(xml,name));
    if(value!=null) stop[field]=value;
  }
  return stop;
}

// Reads the journeys of a SIRI ET document without building a DOM: the
// network-wide feed is about 15 MB.
export function siriEtFares(xml) {
  const fares=[];
  for(const [,journey] of String(xml).matchAll(/<EstimatedVehicleJourney>([\s\S]*?)<\/EstimatedVehicleJourney>/g)) {
    const callsStart=journey.search(/<(?:RecordedCalls|EstimatedCalls)>/);
    const head=callsStart<0 ? journey : journey.slice(0,callsStart);
    const stops=[...journey.matchAll(/<(RecordedCall|EstimatedCall)>([\s\S]*?)<\/\1>/g)].map(([,,call])=>parseCall(call)).filter(stop=>stop.city);
    if(!stops.length) continue;
    const id=tag(head,'DatedVehicleJourneyRef'), trainNo=tag(head,'VehicleRef') || id.split(':')[0];
    if(!trainNo) continue;
    if(tag(head,'Cancellation')==='true') for(const stop of stops) stop.cancel='Y';
    const feature=tag(head,'ServiceFeatureRef'), product=tag(head,'ProductCategoryRef');
    const fare={train_no:trainNo,train_id:`siri:${id || trainNo}`,origin:tag(head,'OriginRef') || stops[0].city,
      destination:tag(head,'DestinationRef') || stops.at(-1).city,line_no:tag(head,'LineRef'),company:tag(head,'OperatorRef'),
      train_type:product,train_kind:SERVICE_KINDS[feature] || '',service_feature:feature,source:SIRI_ARCHIVE_SOURCE,stops};
    for(const key of Object.keys(fare)) if(fare[key]==='') delete fare[key];
    fares.push(withStopIndex(fare));
  }
  return fares;
}

function withStopIndex(fare) {
  let index=-1;
  fare.stops.forEach((stop,position)=>{ if(stop.ata!=null || stop.atd!=null) index=position; });
  if(index>=0) fare.stopindex=index; else delete fare.stopindex;
  return fare;
}

function stopKey(stop) {
  return `${stop.city}:${stop.sta ?? ''}:${stop.std ?? ''}`;
}

function stopTime(stop) {
  return stop.std ?? stop.sta ?? stop.atd ?? stop.ata ?? stop.etd ?? stop.eta ?? 0;
}

// The newest snapshot wins, but an actual time once seen is never lost, and a
// stop the feed no longer lists is kept.
export function mergeFare(previous, next) {
  if(!previous) return next;
  const old=new Map(previous.stops.map(stop=>[stopKey(stop),stop]));
  const stops=next.stops.map(stop=>{
    const before=old.get(stopKey(stop));
    old.delete(stopKey(stop));
    if(!before) return stop;
    const merged={...stop};
    for(const field of ['ata','atd']) if(merged[field]==null && before[field]!=null) merged[field]=before[field];
    return merged;
  });
  // A stop whose planned time changed has a new key; keep only stops the
  // feed has dropped altogether.
  for(const stop of [...old.values()].filter(stop=>!next.stops.some(item=>item.city===stop.city))) {
    const at=stops.findIndex(item=>stopTime(item)>stopTime(stop));
    stops.splice(at<0?stops.length:at,0,stop);
  }
  return withStopIndex({...previous,...next,stops});
}

export function fareDates(fare, dateOf) {
  const dates=new Set();
  for(const stop of fare.stops) for(const field of ['sta','std','eta','etd','ata','atd']) {
    if(stop[field]!=null) { const date=dateOf(stop[field]); if(date) dates.add(date); }
  }
  return dates;
}

// Adds a snapshot of the feed to the archives of the given dates. Returns the
// archives that changed.
export function mergeSiriSnapshot(archives, fares, dates, dateOf, archivedAt) {
  const changed=new Map();
  for(const date of dates) {
    const archive=archives.get(date) || {date,Fares:[]};
    const byId=new Map(archive.Fares.map(fare=>[fare.train_id,fare]));
    let dirty=false;
    for(const fare of fares) {
      if(!fareDates(fare,dateOf).has(date)) continue;
      const before=byId.get(fare.train_id), after=mergeFare(before,fare);
      if(!before || JSON.stringify(before)!==JSON.stringify(after)) { byId.set(fare.train_id,after); dirty=true; }
    }
    if(dirty) changed.set(date,{date,Fares:[...byId.values()],archived_at:archivedAt});
  }
  return changed;
}

function actualCount(fare) {
  return (fare?.stops || []).reduce((count,stop)=>count+(stop.ata!=null)+(stop.atd!=null),0);
}

function fareIdentity(fare, dateOf) {
  const first=fare?.stops?.[0];
  const time=first ? (first.std ?? first.sta ?? first.etd ?? first.eta) : null;
  return `${fare?.train_no}:${time!=null ? dateOf(time) : ''}`;
}

const SAME_CALL_SECONDS=60;
const cancelledEvent=(stop,field)=>{
  const code=String(stop.cancel || 'N').toUpperCase();
  return code!=='N' && (code==='A' ? field==='ata' : code==='D' ? field==='atd' : true);
};

const sameCall=(stops,stop,planned)=>{
  const matches=stop[planned]==null ? [] : (stops || []).filter(call=>call.city===stop.city && call[planned]!=null &&
    Math.abs(call[planned]-stop[planned])<SAME_CALL_SECONDS);
  return matches.length===1 ? matches[0] : null;
};

// Entur gives the timetable as the actual time where a train was not registered:
// 2073 left Nelaug 21 minutes late on 26 December and was still said to pass
// Flaten and Bøylestad on the second. Such a time counts only when Togkart has
// the train registered there too, or expected it about then.
const PLAN_AS_ACTUAL_SECONDS=5*60;
function withoutPlanAsActual(siri, togkart) {
  let dropped=false;
  const stops=(siri.stops || []).map(stop=>{
    const out={...stop};
    for(const [planned,actual,expected] of [['sta','ata','eta'],['std','atd','etd']]) {
      if(stop[actual]==null || stop[actual]!==stop[planned]) continue;
      const call=sameCall(togkart.stops,stop,planned);
      if(!call || call[actual]!=null || (call[expected]!=null && Math.abs(call[expected]-stop[actual])<=PLAN_AS_ACTUAL_SECONDS)) continue;
      delete out[actual];
      dropped=true;
    }
    return out;
  });
  return dropped ? withStopIndex({...siri,stops}) : siri;
}

// The actual times a fare lacks, from the same train in the other archive. A
// call is matched on place and planned time, and only when exactly one fits; a
// time the fare has is never changed, and a cancelled call gets none.
function fillActuals(fare, other) {
  let filled=false;
  const stops=(fare.stops || []).map(stop=>{
    const added={};
    for(const [planned,actual] of [['sta','ata'],['std','atd']]) {
      if(stop[actual]!=null || cancelledEvent(stop,actual)) continue;
      const match=sameCall(other.stops,stop,planned);
      if(match?.[actual]!=null && !cancelledEvent(match,actual)) added[actual]=match[actual];
    }
    if(!Object.keys(added).length) return stop;
    filled=true;
    return {...stop,...added};
  });
  return filled ? withStopIndex({...fare,stops}) : fare;
}

// Combines the Togkart and SIRI archives of a date: one fare per train and
// departure date, the one with the most actual times (Togkart on a tie, since
// it also covers trains SIRI does not), with the times only the other has. 471
// came to Bodø 17:42 on 28 December: only the SIRI archive had that, and
// Togkart had more times in all.
export function combineArchives(togkart, siri, dateOf) {
  const fares=new Map();
  for(const fare of togkart?.Fares || []) fares.set(fareIdentity(fare,dateOf),fare);
  for(const siriFare of siri?.Fares || []) {
    const key=fareIdentity(siriFare,dateOf), existing=fares.get(key);
    const fare=existing ? withoutPlanAsActual(siriFare,existing) : siriFare;
    fares.set(key,!existing ? fare : actualCount(fare)>actualCount(existing) ? fillActuals(fare,existing) : fillActuals(existing,fare));
  }
  return [...fares.values()];
}

// Bane NOR drops a journey from its feed the moment it reaches its last stop,
// before the actual arrival there is recorded. Entur republishes the same
// SIRI data and keeps finished journeys for some ten minutes, with the actual
// arrival at the last stop. These are Entur's datasets for the passenger
// train operators; freight trains are only in Bane NOR's feed.
export const ENTUR_ET_DATASETS=['VYG','GOA','FLT','SJN'];
export const ENTUR_ET_URL='https://api.entur.io/realtime/v1/rest/et';

// The actual times of an Entur ET document: per journey the train number and,
// per recorded call, the aimed time with the actual time beside it.
export function enturActuals(xml) {
  const journeys=[];
  for(const [,journey] of String(xml).matchAll(/<EstimatedVehicleJourney>([\s\S]*?)<\/EstimatedVehicleJourney>/g)) {
    const trainNo=tag(journey,'VehicleRef');
    if(!trainNo) continue;
    // A replacement bus carries the number of the train it replaces, and its
    // times must not be taken for the train's.
    const callsStart=journey.search(/<(?:RecordedCalls|EstimatedCalls)>/);
    const mode=tag(callsStart<0 ? journey : journey.slice(0,callsStart),'VehicleMode');
    if(mode!=='rail') continue;
    const calls=[];
    for(const [,call] of journey.matchAll(/<RecordedCall>([\s\S]*?)<\/RecordedCall>/g)) {
      for(const [aimed,actual,planned,field] of [['AimedArrivalTime','ActualArrivalTime','sta','ata'],['AimedDepartureTime','ActualDepartureTime','std','atd']]) {
        const plannedAt=epoch(tag(call,aimed)), actualAt=epoch(tag(call,actual));
        if(plannedAt!=null && actualAt!=null) calls.push({planned,field,at:plannedAt,value:actualAt});
      }
    }
    if(calls.length) journeys.push({train_no:trainNo,calls});
  }
  return journeys;
}

// Entur gives aimed times in whole minutes, Bane NOR to the second.
const ENTUR_MATCH_SECONDS=60;

// Fills actual times the archives lack from Entur. A time is matched to an
// archived stop by train number and aimed time, and only when exactly one stop
// fits; a time already archived is never changed. Returns the archives that
// changed and how many times were added.
export function applyEnturActuals(archives, journeys) {
  const changed=new Map();
  let filled=0;
  for(const [date,archive] of archives) {
    const byTrain=new Map();
    archive.Fares.forEach((fare,index)=>{
      const list=byTrain.get(String(fare.train_no)) || [];
      list.push(index);
      byTrain.set(String(fare.train_no),list);
    });
    let fares=null;
    for(const journey of journeys) {
      const indexes=byTrain.get(journey.train_no);
      if(!indexes) continue;
      for(const call of journey.calls) {
        const source=fares || archive.Fares;
        const matches=[];
        for(const index of indexes) source[index].stops.forEach((stop,position)=>{
          if(stop[call.planned]!=null && Math.abs(stop[call.planned]-call.at)<ENTUR_MATCH_SECONDS) matches.push([index,position]);
        });
        if(matches.length!==1) continue;
        const [index,position]=matches[0];
        if(source[index].stops[position][call.field]!=null) continue;
        fares=fares || [...archive.Fares];
        const stops=[...fares[index].stops];
        stops[position]={...stops[position],[call.field]:call.value};
        fares[index]=withStopIndex({...fares[index],stops});
        filled++;
      }
    }
    if(fares) changed.set(date,{...archive,Fares:fares});
  }
  return {changed,filled};
}
