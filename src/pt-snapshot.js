// Bane NOR's production timetable for the whole network is about 15 MB and
// takes 8–14 seconds to answer. The scheduled job downloads it ahead of time
// and keeps a gzip copy (about 0.6 MB) in KV, so /api/pt can answer from there
// instead of making the user wait for Bane NOR.

const PT_SNAPSHOT_VERSION='v1';
// Today's timetable is fetched every 10 minutes, tomorrow's every 30.
export const PT_SNAPSHOT_MAX_AGE_MS={today:25*60*1000,tomorrow:75*60*1000};
const PT_SNAPSHOT_TTL_SECONDS=2*24*60*60;

const OSLO_LOCAL=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const OSLO_OFFSET=new Intl.DateTimeFormat('en-US',{timeZone:'Europe/Oslo',timeZoneName:'longOffset'});

function osloLocal(ms) {
  const parts=Object.fromEntries(OSLO_LOCAL.formatToParts(new Date(ms)).map(part=>[part.type,part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
function offsetFor(date,time) {
  const value=OSLO_OFFSET.formatToParts(new Date(`${date}T${time}:00Z`)).find(part=>part.type==='timeZoneName')?.value || 'GMT+01:00';
  return value==='GMT'?'+00:00':value.replace('GMT','');
}
export function addDays(date,days) {
  const value=new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate()+days);
  return value.toISOString().slice(0,10);
}
// The same window the board asks for: from 16:00 the day before until
// midnight after the date, so overnight trains are included.
export function ptWindow(date) {
  const start=addDays(date,-1), end=addDays(date,1);
  return {start:`${start}T16:00:00${offsetFor(start,'16:00')}`,end:`${end}T00:00:00${offsetFor(end,'00:00')}`};
}
// Which date's snapshot answers this window, or null if it is another window.
export function ptSnapshotDateForWindow(start,end) {
  const startMs=Date.parse(start || ''), endMs=Date.parse(end || '');
  if(!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const startLocal=osloLocal(startMs), endLocal=osloLocal(endMs);
  if(!startLocal.endsWith(' 16:00') || !endLocal.endsWith(' 00:00')) return null;
  const date=addDays(startLocal.slice(0,10),1);
  return addDays(date,1)===endLocal.slice(0,10)?date:null;
}
export function ptSnapshotKey(date) {
  return `pt-snapshot:${PT_SNAPSHOT_VERSION}:${date}`;
}

// A complete answer starts with a successful delivery and ends with </Siri>;
// a cut-off or error answer must not replace a good snapshot.
function completeTimetable(bytes) {
  const decoder=new TextDecoder();
  const head=decoder.decode(bytes.subarray(0,2000)), tail=decoder.decode(bytes.subarray(Math.max(0,bytes.length-200)));
  // Bane NOR sometimes answers with an empty delivery; that is no timetable.
  const start=decoder.decode(bytes.subarray(0,50000));
  return head.includes('<ProductionTimetableDelivery>') && !/<Status>false<\/Status>/.test(head) && tail.trimEnd().endsWith('</Siri>') &&
    start.includes('<DatedVehicleJourney>');
}

export async function storePtSnapshot(store, date, fetchTimetable, now=new Date()) {
  if(!store) throw new Error('KV mangler');
  const {start,end}=ptWindow(date);
  const response=await fetchTimetable(start,end);
  if(!response.ok) { await response.body?.cancel(); throw new Error(`Bane NOR PT svarte ${response.status}`); }
  const bytes=new Uint8Array(await response.arrayBuffer());
  if(!completeTimetable(bytes)) throw new Error('Bane NOR PT var ufullstendig');
  const compressed=await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  await store.put(ptSnapshotKey(date),compressed,{
    expirationTtl:PT_SNAPSHOT_TTL_SECONDS,
    metadata:{fetched_at:now.toISOString(),bytes:bytes.length},
  });
  return {date,bytes:bytes.length,compressed:compressed.byteLength};
}

// When the snapshot was fetched, without reading the timetable itself, or
// null when there is none.
export async function ptSnapshotFetchedAt(store, date) {
  if(!store || typeof store.getWithMetadata!=='function') return null;
  const {value,metadata}=await store.getWithMetadata(ptSnapshotKey(date),{type:'stream'});
  await value?.cancel?.();
  const fetchedAt=Date.parse(metadata?.fetched_at || '');
  return value && Number.isFinite(fetchedAt) ? fetchedAt : null;
}

// Returns the snapshot's XML when it is fresh enough, otherwise null so the
// caller asks Bane NOR directly.
export async function readPtSnapshot(store, date, maxAgeMs, now=new Date()) {
  if(!store || typeof store.getWithMetadata!=='function') return null;
  const {value,metadata}=await store.getWithMetadata(ptSnapshotKey(date),{type:'stream'});
  if(!value) return null;
  const fetchedAt=Date.parse(metadata?.fetched_at || '');
  if(!Number.isFinite(fetchedAt) || now.getTime()-fetchedAt>maxAgeMs) { await value.cancel?.(); return null; }
  const xml=await new Response(value.pipeThrough(new DecompressionStream('gzip'))).text();
  // An empty timetable stored before that was checked is no snapshot.
  if(!xml.includes('<DatedVehicleJourney>')) return null;
  return {xml,fetched_at:metadata.fetched_at,age_ms:now.getTime()-fetchedAt};
}
