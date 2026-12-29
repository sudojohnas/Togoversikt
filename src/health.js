// What /health says. Anything here that is wrong makes it answer 503, so a
// plain outside check (.github/workflows/uptime.yml) sees it.
//
// A part that is not set up, or has not reported yet, is not a problem: a
// preview has no scheduled job, and a new version starts without a heartbeat.
const LIVE_MAX_MS=5*60000, ARCHIVE_MAX_MS=20*60000, GRAPHS_MAX_MS=30*60000;
export const HEARTBEAT_KEY='cron-status:heartbeat';
export const ENTUR_CHECK_KEY='cron-status:entur-check';

const clock=value=>new Date(value).toLocaleString('nb-NO',{timeZone:'Europe/Oslo',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});

export function healthProblems({live, heartbeat, graphs, entur}, now=Date.now()) {
  const problems=[];
  const old=(value,limit,text)=>{ const time=Date.parse(value || ''); if(Number.isFinite(time) && now-time>limit) problems.push(`${text} ${clock(time)}`); };
  if(live?.error) problems.push(`Sanntidstjenesten svarer ikke: ${live.error}`);
  else if(live?.keep_ready) old(live.togkart_at,LIVE_MAX_MS,'Togkart er ikke hentet siden');
  // One silent job explains the other old times.
  const before=problems.length;
  old(heartbeat?.at,ARCHIVE_MAX_MS,'Den planlagte jobben har ikke gått siden');
  if(problems.length===before) {
    old(heartbeat?.siri_at,ARCHIVE_MAX_MS,'SIRI fra Bane NOR er ikke hentet til arkivet siden');
    old(heartbeat?.togkart_at,ARCHIVE_MAX_MS,'Togkart er ikke hentet til arkivet siden');
    old(graphs?.checked_at,GRAPHS_MAX_MS,'Dagens rutegrafer er ikke sjekket siden');
  }
  if(entur?.failures>=2) problems.push(`Reserven fra Entur virker ikke: ${entur.error}`);
  return problems;
}

// The reserve is seldom used, so it is tried once a day. Trains with
// real-time data at Oslo S at ten in the morning: there are always some.
export function enturCheck(xml) {
  const trains=(String(xml || '').match(/<EstimatedVehicleJourney>/g) || []).length;
  const times=(String(xml || '').match(/<(?:Expected|Actual)(?:Arrival|Departure)Time>/g) || []).length;
  if(trains<5) throw new Error(`Entur ga bare ${trains} tog for Oslo S`);
  if(!times) throw new Error('Entur ga ingen sanntid for Oslo S');
  return trains;
}
