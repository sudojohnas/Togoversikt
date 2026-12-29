// Live data held ready. One Durable Object fetches Bane NOR's whole SIRI ET
// (about 15 MB) and Togkart every 25 seconds while the site is in use, and
// answers each board from memory. While nobody uses it, only Togkart (0.16 MB
// sent) is still fetched, every 50 seconds: the whole ET is 12 MB each time. Before, every board that was not in the
// cache of its Cloudflare location waited one to three seconds for Bane NOR,
// and the Worker went through the whole ET file for every station.
//
// The answers are the same as before: a station's ET is the whole file cut
// down to the journeys that call there, then filtered as before.
import { filterEstimatedTimetableByTrains, filterEstimatedTimetableXml } from './pt-filter.js';

export const LIVE_ET_URL='https://siri.banenor.no/jbv/et/EstimatedTimetable.xml';
export const LIVE_TOGKART_URL='https://togkartapi.banenor.cloudgis.no/api/fares/getongoing';
export const LIVE_HOST='live.internal';
// How old an answer may be before it is fetched again in the background, as
// the caches allowed before (ET 30 s, Togkart 20 s).
export const LIVE_FRESH_MS={et:30000,togkart:20000};
// Older than this (the site has not been used for a while), a request waits
// for Bane NOR instead of being answered at once.
const WAIT_AFTER_MS=60000;
// When Bane NOR fails, the last answer is used for this long.
const MAX_STALE_MS=15*60000;
// Kept fresh this long after the last request, then left to sleep.
const ACTIVE_MS=10*60000;
const ALARM_MS=25000, IDLE_ALARM_MS=50000;
// A board waits this long for Bane NOR, then gets the last answer, or an error
// so the caller can ask Entur. The fetch goes on for the next one.
const MAX_WAIT_MS=6000;
// Written down so it outlives the object's memory, which Cloudflare may empty.
const TOGKART_KEY='togkart', LAST_USED_KEY='last-used', LAST_USED_STEP_MS=60000;
const TIMEOUT_MS={et:45000,togkart:15000};
const TRANSIENT=new Set([429,500,502,503,504]);

async function gzip(text) {
  return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}
async function gunzip(bytes) {
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

// Each byte is one character, so places in the text are places in the bytes.
const BYTES_AS_TEXT=new TextDecoder('latin1');
const UTF8=new TextEncoder();
const asBytesText=value=>BYTES_AS_TEXT.decode(UTF8.encode(String(value)));
const OPEN='<EstimatedVehicleJourney>', CLOSE='</EstimatedVehicleJourney>';

function between(text, open, close, from, to) {
  const start=text.indexOf(open,from);
  if(start<0 || start>=to) return null;
  const end=text.indexOf(close,start+open.length);
  return end<0 || end>to ? null : text.slice(start+open.length,end);
}

// Where each journey is in the file, and which journeys call at a place or
// carry a train number. The lookups match the filters in pt-filter.js.
export function indexEstimatedTimetable(bytes) {
  const text=BYTES_AS_TEXT.decode(bytes);
  const journeys=[], byStop=new Map(), byTrain=new Map();
  const add=(map,key,index)=>{
    if(!key) return;
    const list=map.get(key);
    if(!list) map.set(key,[index]);
    else if(list.at(-1)!==index) list.push(index);
  };
  let at=0;
  for(;;) {
    const start=text.indexOf(OPEN,at);
    if(start<0) break;
    const close=text.indexOf(CLOSE,start+OPEN.length);
    if(close<0) break;
    const end=close+CLOSE.length, index=journeys.length;
    journeys.push([start,end]);
    for(let p=text.indexOf('<StopPointRef>',start);p>=0 && p<end;p=text.indexOf('<StopPointRef>',p+1)) {
      const valueEnd=text.indexOf('</StopPointRef>',p);
      if(valueEnd<0 || valueEnd>end) break;
      add(byStop,text.slice(p+14,valueEnd),index);
    }
    const vehicle=between(text,'<VehicleRef>','</VehicleRef>',start,end);
    const dated=between(text,'<DatedVehicleJourneyRef>','</DatedVehicleJourneyRef>',start,end);
    add(byTrain,vehicle?.trim(),index);
    add(byTrain,dated?.split(':')[0].trim(),index);
    at=end;
  }
  return {bytes,journeys,byStop,byTrain};
}

// The file with only the given journeys; everything around them is kept.
export function estimatedTimetableSubset(index, selected) {
  const keep=new Set(selected), parts=[];
  let previous=0, length=0;
  const take=(from,to)=>{ if(to>from) { parts.push(index.bytes.subarray(from,to)); length+=to-from; } };
  index.journeys.forEach(([start,end],i)=>{
    take(previous,start);
    if(keep.has(i)) take(start,end);
    previous=end;
  });
  take(previous,index.bytes.length);
  const out=new Uint8Array(length);
  let at=0;
  for(const part of parts) { out.set(part,at); at+=part.length; }
  return new TextDecoder().decode(out);
}

export function estimatedTimetableFor(index, {locationCode='', trainNumbers=[]}={}) {
  if(trainNumbers.length) {
    const ids=trainNumbers.flatMap(number=>index.byTrain.get(String(number)) || []);
    return filterEstimatedTimetableByTrains(estimatedTimetableSubset(index,ids),trainNumbers);
  }
  if(locationCode) {
    const ids=index.byStop.get(asBytesText(locationCode)) || [];
    return filterEstimatedTimetableXml(estimatedTimetableSubset(index,ids),locationCode);
  }
  return new TextDecoder().decode(index.bytes);
}

// The trains at a place, or some trains (numbers separated by commas)
// wherever they run.
export function filterTogkartPayload(payload, locationCode='', trainNo='') {
  const numbers=new Set(String(trainNo).split(',').filter(Boolean));
  return {...payload,Fares:(payload?.Fares || []).filter(fare=>locationCode ?
    fare?.origin===locationCode || fare?.destination===locationCode || (fare?.stops || []).some(stop=>stop?.city===locationCode) :
    numbers.has(String(fare?.train_no ?? '')))};
}

export class LiveFeeds {
  constructor(state, env, options={}) {
    this.state=state;
    this.env=env;
    this.fetcher=options.fetcher || ((url,init)=>fetch(url,init));
    this.now=options.now || (()=>Date.now());
    this.maxWait=options.maxWait ?? MAX_WAIT_MS;
    this.data={};
    this.loading={};
    this.lastUsed=0;
    this.lastUsedSaved=0;
    this.alarmAt=0;
  }

  async fetch(request) {
    const url=new URL(request.url);
    if(url.pathname==='/status') return Response.json(await this.status());
    this.lastUsed=this.now();
    await this.saveLastUsed();
    await this.keepAwake();
    try {
      if(url.pathname==='/et') {
        const feed=await this.feed('et');
        const trainNumbers=(url.searchParams.get('TrainNumbers') || '').split(',').filter(Boolean);
        const body=estimatedTimetableFor(feed.index,{locationCode:url.searchParams.get('StopPointRef') || '',trainNumbers});
        return this.answer(body,'application/xml; charset=utf-8',feed);
      }
      if(url.pathname==='/togkart') {
        const feed=await this.feed('togkart');
        const body=JSON.stringify(filterTogkartPayload(feed.payload,url.searchParams.get('location') || '',url.searchParams.get('train') || url.searchParams.get('trains') || ''));
        return this.answer(body,'application/json; charset=utf-8',feed);
      }
      return new Response('Not found',{status:404});
    } catch(error) {
      return Response.json({detail:error instanceof Error?error.message:String(error)},{status:502});
    }
  }

  // For /health. Asking does not count as using the site, so an outside check
  // does not keep the whole ET coming; it only starts a round that has stopped.
  async status() {
    if(!this.data.togkart) await this.restoreTogkart();
    const keepReady=this.env?.KEEP_READY==='1';
    if(keepReady && await this.state?.storage?.getAlarm?.()===null) { this.alarmAt=0; await this.keepAwake(); }
    const at=feed=>feed ? new Date(feed.fetchedAt).toISOString() : null;
    return {keep_ready:keepReady,togkart_at:at(this.data.togkart),et_at:at(this.data.et)};
  }

  answer(body, type, feed) {
    return new Response(body,{headers:{'Content-Type':type,
      'X-Togoversikt-Fetched':new Date(feed.fetchedAt).toISOString(),
      'X-Togoversikt-Age':String(Math.max(0,Math.round((this.now()-feed.fetchedAt)/1000)))}});
  }

  // What we have, fetched again first if it is too old to show.
  async feed(kind) {
    if(kind==='togkart' && !this.data.togkart) await this.restoreTogkart();
    const current=this.data[kind], age=current ? this.now()-current.fetchedAt : Infinity;
    if(age>WAIT_AFTER_MS) {
      try { await this.within(this.refresh(kind)); }
      catch(error) { if(!current || age>MAX_STALE_MS) throw error; }
    } else if(age>LIVE_FRESH_MS[kind]) {
      const background=this.refresh(kind).catch(()=>{});
      this.state?.waitUntil?.(background);
    }
    return this.data[kind];
  }

  refresh(kind) {
    if(this.loading[kind]) return this.loading[kind];
    const promise=(async()=>{
      const url=kind==='et' ? LIVE_ET_URL : LIVE_TOGKART_URL;
      let response;
      for(let attempt=0;attempt<2;attempt++) {
        response=await this.fetcher(url,{headers:{'User-Agent':'Togoversikt.no/1.0'},signal:AbortSignal.timeout(TIMEOUT_MS[kind])});
        if(!TRANSIENT.has(response.status) || attempt===1) break;
        await response.body?.cancel();
      }
      if(!response.ok) throw new Error(`${kind==='et'?'SIRI ET':'Togkart'} svarte ${response.status}`);
      const fetchedAt=this.now();
      if(kind==='et') this.data.et={fetchedAt,index:indexEstimatedTimetable(new Uint8Array(await response.arrayBuffer()))};
      else {
        const text=await response.text();
        this.data.togkart={fetchedAt,payload:JSON.parse(text)};
        await this.saveTogkart(fetchedAt,text);
      }
      return this.data[kind];
    })();
    this.loading[kind]=promise;
    promise.finally(()=>{ if(this.loading[kind]===promise) delete this.loading[kind]; }).catch(()=>{});
    return promise;
  }

  // Rejects when Bane NOR takes too long; the fetch itself goes on.
  async within(promise) {
    this.state?.waitUntil?.(promise.catch(()=>{}));
    let timer;
    try {
      return await Promise.race([promise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Bane NOR svarer ikke')),this.maxWait);
      })]);
    } finally { clearTimeout(timer); }
  }

  // Storage only makes a wake-up quicker: without it, Bane NOR is asked.
  async saveTogkart(fetchedAt, text) {
    try { await this.state?.storage?.put?.(TOGKART_KEY,{fetchedAt,body:await gzip(text)}); } catch {}
  }

  async restoreTogkart() {
    try {
      const saved=await this.state?.storage?.get?.(TOGKART_KEY);
      if(saved && !this.data.togkart) {
        const payload=JSON.parse(await gunzip(saved.body));
        if(!this.data.togkart) this.data.togkart={fetchedAt:saved.fetchedAt,payload};
      }
    } catch {}
  }

  async saveLastUsed() {
    if(this.lastUsed-this.lastUsedSaved<LAST_USED_STEP_MS) return;
    this.lastUsedSaved=this.lastUsed;
    try { await this.state?.storage?.put?.(LAST_USED_KEY,this.lastUsed); } catch {}
  }

  async keepAwake(wait=ALARM_MS) {
    if(this.alarmAt>this.now() || !this.state?.storage?.setAlarm) return;
    this.alarmAt=this.now()+wait;
    await this.state.storage.setAlarm(this.alarmAt);
  }

  // While the site is in use, both feeds are fetched again before anyone
  // has to wait for them. After that only Togkart, and only where KEEP_READY
  // is set (togoversikt.no, not the previews).
  async alarm() {
    this.alarmAt=0;
    if(!this.lastUsed) { try { this.lastUsed=await this.state?.storage?.get?.(LAST_USED_KEY) || 0; } catch {} }
    const active=this.now()-this.lastUsed<=ACTIVE_MS;
    if(!active && this.env?.KEEP_READY!=='1') return;
    // The whole ET takes much of the object's memory, and is too old to use.
    if(!active) delete this.data.et;
    await Promise.allSettled(active ? [this.refresh('et'),this.refresh('togkart')] : [this.refresh('togkart')]);
    await this.keepAwake(active ? ALARM_MS : IDLE_ALARM_MS);
  }
}
