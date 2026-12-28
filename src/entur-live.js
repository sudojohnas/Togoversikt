// Real-time data from Entur, for when Bane NOR does not answer. Entur has the
// passenger trains; freight trains, block posts and passings are only at Bane NOR. The answer is written as Bane NOR's SIRI
// ET, so the page reads it as any other, with ProducerRef saying it is Entur's.
import { filterEstimatedTimetableXml } from './pt-filter.js';

export const ENTUR_JOURNEY_URL='https://api.entur.io/journey-planner/v3/graphql';
// Bane NOR's code and the number in Entur's NSR:StopPlace id, for the 324
// stations where trains of 29 December 2026 had the same number and times at both.
const STOP_PLACES=('ADL:380 ALA:385 ALV:392 ARN:398 ASM:412 ASR:418 ATN:427 AUD:434 AUL:441 AUM:447 BEG:453 BER:457 BJE:460 BJO:467 BLA:472 BLE:478 BLH:484 BLK:487 '+
  'BLO:493 BMO:500 BO:507 BOL:518 BON:523 BR:529 BRA:536 BRD:542 BRG:548 BRL:555 BRS:561 BRY:568 BST:577 BUL:584 BÅK:602 BÅS:608 BØ:590 BØY:597 DAL:621 '+
  'DAR:628 DL:639 DOM:645 DOV:652 DRD:1 DRM:11 DUN:25 DVT:44 EBE:54 EBG:63 EGS:82 EIN:105 ELV:117 EVE:143 EVG:151 EVL:159 EVV:166 FAU:176 FET:186 FIN:200 '+
  'FJE:208 FLA:216 FLÅ:223 FM:231 FRE:239 FRL:247 FRO:255 GAN:261 GAR:269 GAU:282 GHA:289 GJE:296 GJÅ:311 GJØ:302 GLO:318 GOL:324 GOS:331 GRA:338 GRE:343 '+
  'GRG:351 GRO:359 GRU:365 GUD:6 GUL:18 GYL:29 HAB:41 HAG:51 HAK:61 HAL:71 HAN:81 HAR:90 HAU:99 HDN:116 HEG:126 HEI:133 HEL:141 HEV:149 HFS:158 HGA:167 '+
  'HJN:175 HLD:192 HMA:202 HMD:210 HMR:219 HMV:229 HOI:237 HOK:245 HSD:259 HSR:268 HSS:274 HST:280 HTN:63811 HTO:287 HVA:295 HVK:303 HÅR:326 HØB:313 '+
  'HØN:319 ILS:329 JAR:336 JEH:344 JÅT:362 JØR:357 KAM:513 KBG:519 KJE:530 KJF:535 KLP:543 KLV:549 KLØ:553 KNA:560 KOL:572 KOP:580 KOT:586 KRS:609 '+
  'KRÅ:617 KVA:629 KVG:635 KVI:59129 KVL:641 KVÅ:369 LAN:375 LBG:382 LDM:388 LEA:393 LER:400 LES:406 LEV:413 LHM:420 LIE:426 LJA:433 LJB:439 LLE:446 '+
  'LLS:451 LMO:461 LND:466 LSD:475 LSM:481 LSV:488 LU:494 LUN:501 LVK:506 LYS:157 LØN:161 LØR:163 LØT:169 MAJ:173 MDL:177 MFJ:183 MJD:187 MLV:191 MO:195 '+
  'MOI:199 MOS:203 MRO:206 MSJ:211 MSK:214 MVT:218 MYR:222 MYS:226 MYV:230 MØR:234 NBY:238 NBØ:242 NDL:246 NEL:250 NER:254 NES:260 NGU:263 NIT:267 '+
  'NNN:271 NSK:275 NST:279 NTD:61101 NTH:288 NTR:291 NVT:297 NYD:301 NYL:305 OGN:309 OPD:316 OPG:323 OPH:328 OS:332 OSL:337 OTA:4 OTR:58415 PAR:8 PG:12 '+
  'RAU:15 RBU:17 REI:20 REN:23 RFS:27 RGN:31 RHM:33 RIS:35 RLA:38 RMG:42 RNU:45 ROA:46 ROG:49 ROS:53 ROT:57 RSH:60 RST:64 RVO:67 RYG:70 RÅD:84 RØ:74 '+
  'RØK:77 RØY:80 SAS:87 SBG:91 SBO:94 SBU:97 SDA:101 SEG:104 SFJ:108 SGN:110 SGR:114 SIN:118 SIR:120 SKA:123 SKI:127 SKK:132 SKN:136 SKS:144 SKV:148 '+
  'SKØ:152 SLB:155 SLE:648 SLU:654 SNA:658 SND:662 SNI:666 SNV:669 SNÅ:673 SOA:676 SOL:680 SON:684 SPB:687 SPG:691 SPI:694 SPL:698 SSE:702 STA:704 '+
  'STB:706 STC:58635 STG:708 STH:710 STJ:712 STK:714 STN:716 STO:585 STV:596 STØ:603 SV:610 SVN:618 SVÅ:624 SY:630 SØR:640 TAN:646 TBG:653 TND:659 '+
  'TOL:663 TOM:667 TOR:672 TRD:677 TRO:685 TRY:690 TVL:575 TYN:699 TØY:339 UPS:349 URD:354 UST:358 VAD:364 VAK:368 VAL:372 VAR:379 VBY:384 VDL:390 '+
  'VEV:396 VFS:401 VGH:407 VHG:411 VHR:416 VIG:421 VIN:425 VKS:429 VNL:435 VOS:440 VRN:445 VTH:448 VÆR:456 YGH:462 ÅBY:502 ÅL:508 ÅLN:514 ÅND:520 ÅRN:540 '+
  'ÅS:547 ÅSE:554 ØBG:468 ØFL:474 ØKP:480')
  .split(' ').map(pair=>pair.split(':'));
const STOP_PLACE_BY_CODE=new Map(STOP_PLACES);
const CODE_BY_STOP_PLACE=new Map(STOP_PLACES.map(([code,number])=>[`NSR:StopPlace:${number}`,code]));
const OPERATORS={'VYG:Operator:VY':'VY','VYG:Operator:VYT':'VYT','FLT:Operator:507':'FLY','GOA:Operator:GOA':'GAG','SJN:Operator:SJN':'SJN','SJV:Operator:505':'SJ'};
// Trains from an hour ago until four hours ahead; later ones are in the timetable.
const HOURS_BACK=1, HOURS=5;
export const ENTUR_MAX_TRAINS=60;

const CALLS=`estimatedCalls{aimedArrivalTime expectedArrivalTime actualArrivalTime aimedDepartureTime expectedDepartureTime actualDepartureTime
  realtime cancellation predictionInaccurate quay{publicCode stopPlace{id name}}}`;
const JOURNEY='privateCode transportMode operator{id name} line{publicCode}';
const STATION_QUERY=`query($id:String!,$start:DateTime!,$range:Int!){stopPlace(id:$id){estimatedCalls(startTime:$start,timeRange:$range,
  numberOfDepartures:600,arrivalDeparture:both,includeCancelledTrips:true,whiteListedModes:[rail]){serviceJourney{${JOURNEY}} datedServiceJourney{operatingDay ${CALLS}}}}}`;
const TRAINS_QUERY=`query($days:[Date!]!,$numbers:[String!]){datedServiceJourneys(operatingDays:$days,privateCodes:$numbers){operatingDay
  serviceJourney{${JOURNEY}} ${CALLS}}}`;

const escapeXml=value=>String(value ?? '').replace(/[&<>"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[char]));
const element=(name,value)=>value==null || value==='' ? '' : `<${name}>${escapeXml(value)}</${name}>`;
const stationName=name=>String(name || '').replace(/ (stasjon|holdeplass|skysstasjon)$/i,'');

function eventXml(kind, call) {
  const aimed=call[`aimed${kind}Time`], expected=call[`expected${kind}Time`], actual=call[`actual${kind}Time`];
  const status=call.cancellation ? 'cancelled' : !call.realtime ? '' : Date.parse(expected)-Date.parse(aimed)>=60000 ? 'delayed' : 'onTime';
  // Without real-time data Entur repeats the timetable: that is no forecast.
  return element(`Aimed${kind}Time`,aimed)+(actual ? element(`Actual${kind}Time`,actual) : call.realtime && !call.cancellation ? element(`Expected${kind}Time`,expected) : '')+
    element(`${kind}Status`,status)+element(`${kind}PlatformName`,call.quay?.publicCode);
}

function journeyXml(journey) {
  const train=journey.serviceJourney || {}, calls=journey.estimatedCalls || [];
  if(train.transportMode!=='rail' || !/^\d{1,6}$/.test(train.privateCode || '') || calls.length<2) return '';
  const code=call=>CODE_BY_STOP_PLACE.get(call.quay?.stopPlace?.id) || call.quay?.stopPlace?.id || '';
  const name=call=>stationName(call.quay?.stopPlace?.name);
  const parts=calls.map((call,index)=>{
    const tag=call.actualArrivalTime || call.actualDepartureTime ? 'RecordedCall' : 'EstimatedCall';
    return {tag,xml:`<${tag}>${element('StopPointRef',code(call))}${element('StopPointName',name(call))}`+
      `${call.predictionInaccurate?'<PredictionInaccurate>true</PredictionInaccurate>':''}`+
      `${index ? eventXml('Arrival',call) : ''}${index<calls.length-1 ? eventXml('Departure',call) : ''}</${tag}>`};
  });
  // Up to the last registered call the train has been; what is after is ahead.
  const last=parts.findLastIndex(part=>part.tag==='RecordedCall');
  const recorded=parts.slice(0,last+1).map(part=>part.xml.replaceAll('EstimatedCall>','RecordedCall>')).join('');
  const ahead=parts.slice(last+1).map(part=>part.xml).join('');
  const origin=calls[0], destination=calls.at(-1);
  return `<EstimatedVehicleJourney>${element('LineRef',train.line?.publicCode)}${element('DirectionRef',code(destination))}`+
    element('DatedVehicleJourneyRef',`${train.privateCode}:${journey.operatingDay}`)+
    (calls.every(call=>call.cancellation) ? '<Cancellation>true</Cancellation>' : '')+
    `<VehicleMode>rail</VehicleMode>${element('OriginRef',code(origin))}${element('OriginName',name(origin))}${element('DestinationRef',code(destination))}${element('DestinationName',name(destination))}`+
    `${element('OperatorRef',OPERATORS[train.operator?.id] || train.operator?.name)}<ServiceFeatureRef>passengerTrain</ServiceFeatureRef>${element('VehicleRef',train.privateCode)}`+
    `${recorded ? `<RecordedCalls>${recorded}</RecordedCalls>` : ''}${ahead ? `<EstimatedCalls>${ahead}</EstimatedCalls>` : ''}</EstimatedVehicleJourney>`;
}

export function enturTimetableXml(journeys, now=new Date()) {
  const seen=new Set(), body=[];
  for(const journey of journeys) {
    const id=`${journey.serviceJourney?.privateCode}:${journey.operatingDay}`;
    if(seen.has(id)) continue;
    const xml=journeyXml(journey);
    if(xml) { seen.add(id); body.push(xml); }
  }
  return `<?xml version="1.0" encoding="UTF-8"?><Siri><ServiceDelivery><ResponseTimestamp>${now.toISOString()}</ResponseTimestamp><ProducerRef>Entur</ProducerRef>`+
    `<EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>${body.join('')}</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
}

const osloDate=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);

// The trains at a station, or some trains by number. Null when Entur cannot
// be asked: a place it does not have, or too many trains.
export async function enturTimetable({locationCode='',trainNumbers=[]}, {fetcher=fetch,now=new Date(),timeout=6000}={}) {
  const stopPlace=STOP_PLACE_BY_CODE.get(locationCode);
  if(trainNumbers.length ? trainNumbers.length>ENTUR_MAX_TRAINS : !stopPlace) return null;
  const day=offset=>osloDate(new Date(now.getTime()+offset*86400000));
  const body=trainNumbers.length
    ? {query:TRAINS_QUERY,variables:{days:[day(-1),day(0),day(1)],numbers:trainNumbers.map(String)}}
    : {query:STATION_QUERY,variables:{id:`NSR:StopPlace:${stopPlace}`,start:new Date(now.getTime()-HOURS_BACK*3600000).toISOString(),range:HOURS*3600}};
  const response=await fetcher(ENTUR_JOURNEY_URL,{method:'POST',signal:AbortSignal.timeout(timeout),
    headers:{'Content-Type':'application/json','ET-Client-Name':'togoversikt-reserve','User-Agent':'Togoversikt.no/1.0'},body:JSON.stringify(body)});
  if(!response.ok) { await response.body?.cancel(); throw new Error(`Entur svarte ${response.status}`); }
  const {data,errors}=await response.json();
  const found=trainNumbers.length ? data?.datedServiceJourneys : data?.stopPlace?.estimatedCalls;
  if(!Array.isArray(found)) throw new Error(`Entur: ${errors?.[0]?.message || 'uventet svar'}`);
  const journeys=trainNumbers.length ? found : found.filter(call=>call.datedServiceJourney).map(call=>({...call.datedServiceJourney,serviceJourney:call.serviceJourney}));
  const xml=enturTimetableXml(journeys,now);
  return locationCode && !trainNumbers.length ? filterEstimatedTimetableXml(xml,locationCode) : xml;
}
