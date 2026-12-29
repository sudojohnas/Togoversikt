// Where Bane NOR seldom registers a train, worked out from the Togkart
// archive. The board warns when a train is not registered where it should have
// been; at these places a missing time says nothing (Bleiken, Bellingmo).
//
// One earlier day is counted at a time and kept in KV; the list is made from
// the latest week. The page has a list of its own for when this one is missing.
import { SELDOM_REGISTERED } from './seldom-registered.js';

const DAYS=7, MIN_DAYS=4;
const MAX_UNREGISTERED_SHARE=0.05;
// Fewer trains than this past a place in a week do not say anything.
const MIN_TRAINS=20;
// A day when Togkart was down looks like a network without registrations.
const MIN_DAY_SHARE=0.7, MIN_DAY_FARES=300;
// A list outside these limits is a sign of changed data, not of the railway.
const MIN_CODES=30, MAX_CODES=200;
export const REGISTRATION_KEY='registration:v1';
const dayKey=date=>`registration-day:v1:${date}`;

// Per place: the trains registered there, and those registered further on
// but not there.
export function countRegistrations(fares=[]) {
  const counts={};
  for(const fare of fares) {
    const stops=fare?.stops || [];
    const last=stops.findLastIndex(stop=>stop?.ata || stop?.atd);
    for(let index=0;index<last;index++) {
      const stop=stops[index];
      if(!stop?.city || (stop.cancel && stop.cancel!=='N')) continue;
      const count=counts[stop.city] ||= [0,0];
      count[stop.ata || stop.atd ? 0 : 1]++;
    }
  }
  return counts;
}

export function seldomRegistered(days, previous=[]) {
  const total=new Map();
  for(const counts of days) for(const [code,[yes,no]] of Object.entries(counts)) {
    const sum=total.get(code) || [0,0];
    total.set(code,[sum[0]+yes,sum[1]+no]);
  }
  const codes=new Set(previous.filter(code=>{ const sum=total.get(code); return !sum || sum[0]+sum[1]<MIN_TRAINS; }));
  for(const [code,[yes,no]] of total) if(yes+no>=MIN_TRAINS && no/(yes+no)>MAX_UNREGISTERED_SHARE) codes.add(code);
  return [...codes].sort();
}

// Counts the latest day not counted yet, if any, and makes the list again.
// loadDay: the Togkart archive of a date, or null.
export async function updateRegistration(store, loadDay, dates) {
  if(!store) return null;
  const stored=await Promise.all(dates.slice(0,DAYS).map(date=>store.get(dayKey(date),'json')));
  const missing=stored.findIndex(day=>!day);
  if(missing<0) return null;
  const date=dates[missing], fares=(await loadDay(date))?.Fares || [], counts=countRegistrations(fares);
  const sums=Object.values(counts).reduce(([a,b],[yes,no])=>[a+yes,b+no],[0,0]);
  const usable=fares.length>=MIN_DAY_FARES && sums[0]/(sums[0]+sums[1])>=MIN_DAY_SHARE;
  stored[missing]=usable ? {counts} : {skipped:true};
  await store.put(dayKey(date),JSON.stringify(stored[missing]),{expirationTtl:14*24*60*60});
  const used=stored.filter(day=>day?.counts);
  if(used.length<MIN_DAYS) return {date,usable,days:used.length};
  const previous=await store.get(REGISTRATION_KEY,'json') || {codes:SELDOM_REGISTERED};
  const codes=seldomRegistered(used.map(day=>day.counts),previous.codes);
  if(codes.length<MIN_CODES || codes.length>MAX_CODES) throw new Error(`${codes.length} steder uten registrering, beholder forrige liste`);
  await store.put(REGISTRATION_KEY,JSON.stringify({codes,days:used.length,through:dates[0]}));
  return {date,usable,days:used.length,codes:codes.length};
}
