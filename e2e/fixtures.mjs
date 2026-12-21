// Faste testdata for nettlesertestene. Klokken i nettleseren settes til
// 15. juni 2026 kl. 12:00 (Oslo), så tidene under er relative til det.
export const DATE = '2026-06-15';
export const NOW = new Date('2026-06-15T10:00:00Z');
const at = time => `${DATE}T${time}:00+02:00`;

// Valgfri ankomst (arrival/arrivalExpected) for tog som stopper og går videre.
// Et tog med passing: true kjører gjennom uten å stoppe.
const arrivalCall = ({arrival, arrivalExpected, platform = '1', passing}) => (arrival
  ? `<AimedArrivalTime>${at(arrival)}</AimedArrivalTime><ExpectedArrivalTime>${at(arrivalExpected || arrival)}</ExpectedArrivalTime><ArrivalPlatformName>${platform}</ArrivalPlatformName>`
  : '') + (passing ? '<ArrivalBoardingActivity>passThru</ArrivalBoardingActivity><DepartureBoardingActivity>passThru</DepartureBoardingActivity>' : '');

// formation: Bane NORs <Extensions> med tf:TrainFormation, lagt inn som den er.
// arrivalOnly: toget ender her og har ingen avgang.
function smVisit({no, line = '', operator = 'VY', origin, destination, aimed, expected, platform = '1', arrival, arrivalExpected, passing, formation = '', arrivalOnly}) {
  return `<MonitoredStopVisit><ItemIdentifier>${DATE}:${no}:OSL</ItemIdentifier><MonitoredVehicleJourney>`
    + `<LineRef>${line}</LineRef><FramedVehicleJourneyRef><DatedVehicleJourneyRef>${no}:${DATE}</DatedVehicleJourneyRef></FramedVehicleJourneyRef>`
    + `<OperatorRef>${operator}</OperatorRef><ProductCategoryRef>Lt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef>`
    + `<OriginName>${origin}</OriginName><DestinationName>${destination}</DestinationName><VehicleRef>${no}</VehicleRef>`
    + `<MonitoredCall>${arrivalCall({arrival, arrivalExpected, platform, passing})}`
    + (arrivalOnly ? '' : `<AimedDepartureTime>${at(aimed)}</AimedDepartureTime><ExpectedDepartureTime>${at(expected || aimed)}</ExpectedDepartureTime><DepartureStatus>noReport</DepartureStatus><DeparturePlatformName>${platform}</DeparturePlatformName>`)
    + `</MonitoredCall>${formation}</MonitoredVehicleJourney></MonitoredStopVisit>`;
}

export const BASE_TRAINS = [
  // I rute: startet (registrert på Lysaker), går som planlagt.
  {no: '2150', line: 'L1', origin: 'Spikkestad', destination: 'Lillestrøm', aimed: '12:10', platform: '2', started: true},
  // Forsinket: startet og 5 minutter sent.
  {no: '823', line: 'R11', origin: 'Skien', destination: 'Eidsvoll', aimed: '12:20', expected: '12:25', platform: '4', started: true},
  // Ikke startet, men Bane NOR har en prognose på +4 min.
  {no: '1175', line: 'R21', origin: 'Oslo S', destination: 'Moss', aimed: '12:40', expected: '12:44', platform: '3', started: false},
];

export function smXml(trains = BASE_TRAINS) {
  return `<?xml version="1.0"?><Siri><ServiceDelivery><ResponseTimestamp>${at('12:00')}</ResponseTimestamp><StopMonitoringDelivery>`
    + trains.map(smVisit).join('') + '</StopMonitoringDelivery></ServiceDelivery></Siri>';
}

// cancelled: toget er innstilt på hele ruta (Oslo S og Lillestrøm).
function etJourney({no, line = '', origin, destination, aimed, expected, platform = '1', started, arrival, arrivalExpected, passing, cancelled, arrivalOnly}) {
  const recorded = started
    ? `<RecordedCalls><RecordedCall><StopPointRef>LYS</StopPointRef><StopPointName>Lysaker</StopPointName><AimedDepartureTime>${at('11:50')}</AimedDepartureTime><ActualDepartureTime>${at('11:50')}</ActualDepartureTime></RecordedCall></RecordedCalls>`
    : '';
  return `<EstimatedVehicleJourney><LineRef>${line}</LineRef><DatedVehicleJourneyRef>${no}:${DATE}</DatedVehicleJourneyRef><OperatorRef>VY</OperatorRef>`
    + `<ProductCategoryRef>Lt</ProductCategoryRef><ServiceFeatureRef>passengerTrain</ServiceFeatureRef><OriginName>${origin}</OriginName><DestinationName>${destination}</DestinationName><VehicleRef>${no}</VehicleRef>`
    + (cancelled ? '<Cancellation>true</Cancellation>' : '')
    + recorded + `<EstimatedCalls><EstimatedCall><StopPointRef>OSL</StopPointRef><StopPointName>Oslo S</StopPointName>${arrivalCall({arrival, arrivalExpected, platform, passing})}`
    + (arrivalOnly ? '' : `<AimedDepartureTime>${at(aimed)}</AimedDepartureTime><ExpectedDepartureTime>${at(expected || aimed)}</ExpectedDepartureTime><DeparturePlatformName>${platform}</DeparturePlatformName>`)
    + '</EstimatedCall>'
    + (cancelled ? `<EstimatedCall><StopPointRef>LLS</StopPointRef><StopPointName>Lillestrøm</StopPointName><AimedArrivalTime>${at('12:59')}</AimedArrivalTime></EstimatedCall>` : '')
    + '</EstimatedCalls></EstimatedVehicleJourney>';
}

export function etXml(trains = BASE_TRAINS) {
  return `<?xml version="1.0"?><Siri><ServiceDelivery><ResponseTimestamp>${at('12:00')}</ResponseTimestamp><EstimatedTimetableDelivery><EstimatedJourneyVersionFrame>`
    + trains.map(etJourney).join('') + '</EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>';
}

export const EMPTY_PT = '<Siri><ServiceDelivery><ProductionTimetableDelivery><DatedTimetableVersionFrame></DatedTimetableVersionFrame></ProductionTimetableDelivery></ServiceDelivery></Siri>';

export const GRAPH_LINES = [1, 3, 6, 7];
export const GRAPH_BUNDLE = {date: DATE, graphs_loaded: 4, graphs_expected: 4, possible_work_trains: [], operational_markers: [], operational_sections: [], missing: []};
