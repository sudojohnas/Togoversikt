export function filterProductionTimetableXml(xml, locationCode, trainNumbers=[], compact=true) {
  const needle=`<StopPointRef>${locationCode}</StopPointRef>`;
  const requested=new Set(trainNumbers.map(String));
  return String(xml).replace(/<DatedTimetableVersionFrame>[\s\S]*?<\/DatedTimetableVersionFrame>/g,frame=>{
    let found=false;
    const filtered=frame.replace(/<DatedVehicleJourney>[\s\S]*?<\/DatedVehicleJourney>/g,journey=>{
      const code=journey.match(/<DatedVehicleJourneyCode>([^<]+)<\/DatedVehicleJourneyCode>/)?.[1] || '';
      const trainNo=String(code).split(':')[0];
      if(journey.includes(needle) || requested.has(trainNo)) {
        found=true;
        if(!compact) return journey;
        return journey.replace(/<DatedCalls>[\s\S]*?<\/DatedCalls>/g,block=>{
          const calls=block.match(/<DatedCall>[\s\S]*?<\/DatedCall>/g) || [];
          const kept=calls.filter((call,index)=>index===0 || index===calls.length-1 || call.includes(needle));
          return `<DatedCalls>${[...new Set(kept)].join('')}</DatedCalls>`;
        });
      }
      return '';
    });
    return found ? filtered : '';
  });
}

// A stop or a stretch of the journey is cancelled, but not all of it. The
// same rule as partlyCancelled in frontend/data.js, which sees only the calls
// a station's timetable keeps.
function partlyCancelledXml(journey) {
  if(!/cancelled<|<Cancellation>true/i.test(journey)) return false;
  const calls=journey.match(/<(RecordedCall|EstimatedCall)>[\s\S]*?<\/\1>/g) || [];
  const states=calls.map((call,index)=>{
    const status=name=>call.match(new RegExp(`<${name}Status>([^<]*)`))?.[1].toLowerCase() || '';
    const known=[status('Arrival'),status('Departure')].filter(Boolean);
    return {whole:/<Cancellation>true/i.test(call) || (known.length>0 && known.every(value=>value==='cancelled')),
      ends:status('Departure')==='cancelled' && index<calls.length-1,passing:/passthru/i.test(call)};
  });
  return states.some(state=>!state.whole) && states.some(state=>state.whole ? !state.passing : state.ends);
}
const PARTLY_CANCELLED='<PartlyCancelled>true</PartlyCancelled>';

export function filterEstimatedTimetableXml(xml, locationCode) {
  const needle=`<StopPointRef>${locationCode}</StopPointRef>`;
  return String(xml).replace(/<EstimatedJourneyVersionFrame>[\s\S]*?<\/EstimatedJourneyVersionFrame>/g,frame=>{
    let found=false;
    const filtered=frame.replace(/<EstimatedVehicleJourney>[\s\S]*?<\/EstimatedVehicleJourney>/g,journey=>{
      if(!journey.includes(needle)) return '';
      found=true;
      const marked=!journey.includes(PARTLY_CANCELLED) && partlyCancelledXml(journey) ?
        journey.replace('<EstimatedVehicleJourney>',`<EstimatedVehicleJourney>${PARTLY_CANCELLED}`) : journey;
      return marked
        .replace(/<RecordedCalls>[\s\S]*?<\/RecordedCalls>/g,block=>{
          const calls=block.match(/<RecordedCall>[\s\S]*?<\/RecordedCall>/g) || [];
          // Keep the last recorded call (where the train is now), the
          // selected location, and the last call with an actual time: Bane
          // NOR records small stops without times, and without one actual
          // time the train would look as if it had not started.
          const lastActual=calls.findLastIndex(call=>/<Actual(?:Arrival|Departure)Time>/.test(call));
          const kept=calls.filter((call,index)=>index===calls.length-1 || index===lastActual || call.includes(needle));
          return kept.length?`<RecordedCalls>${[...new Set(kept)].join('')}</RecordedCalls>`:'';
        })
        .replace(/<EstimatedCalls>[\s\S]*?<\/EstimatedCalls>/g,block=>{
          const calls=block.match(/<EstimatedCall>[\s\S]*?<\/EstimatedCall>/g) || [];
          return `<EstimatedCalls>${calls.filter(call=>call.includes(needle)).join('')}</EstimatedCalls>`;
        });
    });
    return found?filtered:'';
  });
}

// Keeps complete journeys for the requested train numbers only.
export function filterEstimatedTimetableByTrains(xml, trainNumbers=[]) {
  const requested=new Set(trainNumbers.map(String));
  return String(xml).replace(/<EstimatedJourneyVersionFrame>[\s\S]*?<\/EstimatedJourneyVersionFrame>/g,frame=>{
    let found=false;
    const filtered=frame.replace(/<EstimatedVehicleJourney>[\s\S]*?<\/EstimatedVehicleJourney>/g,journey=>{
      const vehicle=journey.match(/<VehicleRef>([^<]+)<\/VehicleRef>/)?.[1] || '';
      const dated=journey.match(/<DatedVehicleJourneyRef>([^<]+)<\/DatedVehicleJourneyRef>/)?.[1] || '';
      if(!requested.has(vehicle.trim()) && !requested.has(dated.split(':')[0].trim())) return '';
      found=true;
      return journey;
    });
    return found?filtered:'';
  });
}
