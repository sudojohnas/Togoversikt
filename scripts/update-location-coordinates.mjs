// Fill in WGS84 coordinates for railway stations from Entur's national stop
// register (NSR), through the Journey Planner API.
//
//   node scripts/update-location-coordinates.mjs            add stations that lack coordinates
//   node scripts/update-location-coordinates.mjs --refresh  also replace existing station coordinates
//   node scripts/update-location-coordinates.mjs --dry-run  only report, write nothing
//
// Bane NOR's Banekart, the earlier source, moved to a new map solution in
// December 2026 and no longer serves its data. Block posts are not stops and
// are not in NSR; their coordinates, calculated earlier along the track from
// src/blockpost-chainages.json, are kept as they are.
import { readFile, writeFile } from 'node:fs/promises';

const ENDPOINT='https://api.entur.io/journey-planner/v3/graphql';
// Entur asks every client to identify itself.
const CLIENT_NAME=process.env.ENTUR_CLIENT_NAME || 'johnas-togoversikt';
const COORDINATES_FILE='src/location-coordinates.json';
// Norway and the Swedish stations served by trains to and from Norway. Entur
// answers 502 for very large boxes, so the area is read in tiles.
const AREA={minLat:55,maxLat:71.5,minLon:4,maxLon:25}, TILE={lat:1,lon:2};
// Names that differ between the location list and NSR. Code -> NSR stop place.
const NSR_IDS={};

const args=new Set(process.argv.slice(2));
const refresh=args.has('--refresh'), dryRun=args.has('--dry-run');

async function railStopsInTile(minLat,minLon) {
  const query=`{ stopPlacesByBbox(minimumLatitude:${minLat},minimumLongitude:${minLon},maximumLatitude:${minLat+TILE.lat},maximumLongitude:${minLon+TILE.lon},multiModalMode:child) { id name latitude longitude transportMode } }`;
  let lastError;
  for(let attempt=0;attempt<3;attempt++) {
    try {
      const response=await fetch(ENDPOINT,{method:'POST',signal:AbortSignal.timeout(60000),
        headers:{'Content-Type':'application/json','ET-Client-Name':CLIENT_NAME},body:JSON.stringify({query})});
      if(!response.ok) throw new Error(`Entur svarte HTTP ${response.status}`);
      const data=await response.json();
      if(data.errors?.length) throw new Error(data.errors[0].message);
      return (data.data?.stopPlacesByBbox || []).filter(stop=>(stop.transportMode || []).includes('rail'));
    } catch(error) {
      lastError=error;
      await new Promise(resolve=>setTimeout(resolve,2000*(attempt+1)));
    }
  }
  throw new Error(`Entur-ruten ${minLat},${minLon}: ${lastError.message}`);
}

async function railStops() {
  const stops=new Map();
  for(let lat=AREA.minLat;lat<AREA.maxLat;lat+=TILE.lat) {
    for(let lon=AREA.minLon;lon<AREA.maxLon;lon+=TILE.lon) {
      for(const stop of await railStopsInTile(lat,lon)) stops.set(stop.id,stop);
    }
  }
  return [...stops.values()];
}

// «Horten stasjon» and «Horten», «Göteborg Centralstation» and «Göteborg C».
function normalName(name) {
  return String(name).toLocaleLowerCase('no')
    .replace(/\s+(stasjon|station|holdeplass)$/u,'')
    .replace(/centralstation$/u,'c')
    .replace(/[^a-zæøåäö0-9]/gu,'');
}

function distanceKm(a,b) {
  return Math.hypot((a[0]-b[0])*111.2,(a[1]-b[1])*111.2*Math.cos(a[0]*Math.PI/180));
}

const locations=JSON.parse(await readFile('public/locations.json','utf8'));
const blockposts=JSON.parse(await readFile('src/blockpost-chainages.json','utf8'));
const existing=JSON.parse(await readFile(COORDINATES_FILE,'utf8'));
const stops=await railStops();
if(stops.length<300) throw new Error(`Fant bare ${stops.length} jernbanestopp hos Entur; avbryter`);

const byName=new Map(), byId=new Map(stops.map(stop=>[stop.id,stop]));
for(const stop of stops) {
  const key=normalName(stop.name);
  byName.set(key,[...(byName.get(key) || []),stop]);
}

const codes=new Set(locations.map(location=>location.code));
const output={}, added=[], moved=[], unmatched=[], ambiguous=[];
// Keep what is there for codes still in the list; drop codes that were removed.
for(const [code,value] of Object.entries(existing)) if(codes.has(code)) output[code]=value;
for(const location of locations) {
  if(location.kind==='Blokkpost') continue;
  const matches=NSR_IDS[location.code] ? [byId.get(NSR_IDS[location.code])].filter(Boolean) : byName.get(normalName(location.name)) || [];
  if(matches.length>1) { ambiguous.push(`${location.code} ${location.name}`); continue; }
  if(!matches.length) { if(!output[location.code]) unmatched.push(`${location.code} ${location.name}`); continue; }
  const point=[Number(matches[0].latitude.toFixed(7)),Number(matches[0].longitude.toFixed(7))];
  const before=output[location.code];
  if(!before) { output[location.code]=point; added.push(`${location.code} ${location.name}`); }
  else if(refresh) {
    const km=distanceKm(before,point);
    if(km>0.5) moved.push(`${location.code} ${location.name}: ${km.toFixed(1)} km`);
    output[location.code]=point;
  }
}
const blockpostsWithout=Object.keys(blockposts).filter(code=>codes.has(code) && !output[code]);

const sorted=Object.fromEntries(Object.entries(output).sort(([a],[b])=>a.localeCompare(b,'no')));
console.log(`${stops.length} jernbanestopp fra Entur. ${Object.keys(sorted).length} steder med koordinater.`);
if(added.length) console.log(`Nye koordinater (${added.length}): ${added.join(', ')}`);
if(moved.length) console.log(`Flyttet mer enn 500 m, kontroller (${moved.length}): ${moved.join(', ')}`);
if(ambiguous.length) console.log(`Flere treff hos Entur, legg inn i NSR_IDS (${ambiguous.length}): ${ambiguous.join(', ')}`);
if(blockpostsWithout.length) console.log(`Blokkposter uten koordinater (${blockpostsWithout.length}): ${blockpostsWithout.join(', ')}`);
console.log(`Stasjoner og stoppesteder uten treff hos Entur: ${unmatched.length}`);
if(!dryRun) {
  await writeFile(COORDINATES_FILE,`${JSON.stringify(sorted,null,2)}\n`);
  console.log(`Lagret ${COORDINATES_FILE}.`);
}
