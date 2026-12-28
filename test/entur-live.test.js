import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { enturTimetable } from '../src/entur-live.js';

const at=clock=>`2026-12-28T${clock}:00+01:00`;
const call=(id,name,clock,extra={})=>({aimedArrivalTime:at(clock),expectedArrivalTime:at(clock),actualArrivalTime:null,aimedDepartureTime:at(clock),expectedDepartureTime:at(clock),
  actualDepartureTime:null,realtime:true,cancellation:false,predictionInaccurate:false,quay:{publicCode:'1',stopPlace:{id:`NSR:StopPlace:${id}`,name}},...extra});
const train=(no,mode='rail',calls)=>({serviceJourney:{privateCode:no,transportMode:mode,operator:{id:'SJN:Operator:SJN',name:'SJ Nord'},line:{publicCode:'R60'}},
  datedServiceJourney:{operatingDay:'2026-12-28',estimatedCalls:calls || [
    call(1,'Et sted & to','17:00',{actualDepartureTime:at('17:02')}),
    call(337,'Oslo S','17:30',{expectedArrivalTime:at('17:34'),expectedDepartureTime:at('17:35')}),
    call(53,'Røros stasjon','19:02',{cancellation:true})]}});
const answer=calls=>Response.json({data:{stopPlace:{estimatedCalls:calls}}});

test('Entur’s answer is written as Bane NOR’s SIRI ET', async () => {
  const asked=[];
  const xml=await enturTimetable({locationCode:'OSL'},{now:new Date(at('17:10')),fetcher:async(url,init)=>{
    asked.push(JSON.parse(init.body).variables);
    return answer([train('416'),train('416'),train('90','bus')]);
  }});
  assert.deepEqual(asked,[{id:'NSR:StopPlace:337',start:'2026-12-28T15:10:00.000Z',range:18000}]);
  assert.equal(xml.match(/<EstimatedVehicleJourney>/g).length,1,'each train once, and no buses');
  assert.match(xml,/<ProducerRef>Entur<\/ProducerRef>/);
  assert.match(xml,/<DatedVehicleJourneyRef>416:2026-12-28<\/DatedVehicleJourneyRef>/);
  assert.match(xml,/<OperatorRef>SJN<\/OperatorRef>/);
  assert.match(xml,/<DestinationRef>ROS<\/DestinationRef><DestinationName>Røros<\/DestinationName>/);
  assert.match(xml,/Et sted &amp; to/);
  assert.match(xml,/<StopPointRef>OSL<\/StopPointRef>[\s\S]*<ExpectedArrivalTime>2026-12-28T17:34:00\+01:00<\/ExpectedArrivalTime><ArrivalStatus>delayed/);
  // Without real-time data the timetable is not given as a forecast.
  const planned=await enturTimetable({locationCode:'OSL'},{fetcher:async()=>answer([train('1','rail',[
    call(337,'Oslo S','18:00',{realtime:false}),call(53,'Røros','19:00',{realtime:false})])])});
  assert.doesNotMatch(planned,/Expected\w+Time/);
  // A place Entur does not have, and more trains than it is asked for.
  assert.equal(await enturTimetable({locationCode:'XXX'}),null);
  assert.equal(await enturTimetable({trainNumbers:Array.from({length:61},(_,i)=>String(i))}),null);
});

test('Entur is asked when Bane NOR does not answer, and Bane NOR directly when Entur does not either', async () => {
  const originalFetch=globalThis.fetch, upstream=[];
  let enturDown=false;
  globalThis.fetch=async url=>{
    upstream.push(new URL(String(url)).hostname);
    if(String(url).includes('entur')) return enturDown ? new Response('',{status:503}) : answer([train('416')]);
    return new Response('<Siri>direkte</Siri>');
  };
  const env={LIVE:{idFromName:name=>name,get:()=>({fetch:async()=>Response.json({detail:'svarer ikke'},{status:502})})}};
  try {
    const entur=await worker.fetch(new Request('https://togoversikt.no/api/et?StopPointRef=OSL'),env,{waitUntil(){}});
    assert.equal(entur.headers.get('X-Togoversikt-Upstream'),'Entur');
    assert.match(await entur.text(),/<VehicleRef>416</);
    assert.deepEqual(upstream,['api.entur.io']);
    enturDown=true;
    const direct=await worker.fetch(new Request('https://togoversikt.no/api/et?StopPointRef=ROS'),env,{waitUntil(){}});
    assert.match(await direct.text(),/direkte/);
    assert.equal(upstream.at(-1),'siri.banenor.no');
  } finally { globalThis.fetch=originalFetch; }
});
