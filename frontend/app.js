import { watchErrors } from './error-report.js';
import { watchKeepTogether } from './keep-together.js';
import { blockpostCodes, noRegistrationStretch, DAILY_GRAPH_NAMES, dailyGraphName, findTrainsByNumber, formationSummary, markGraphCancelledDetail, oldestArchiveDate, searchLocations as searchLocationData, nearestLocation, queryTrains, routeGraphsForLocation, shouldApplyGraphCancellationDetail, trainDetail, trainFormation, trainGraphsForJourney, loadSeldomRegistered, serverNow } from './data.js';
import { mergeOperationalNotices, operationalNoticesForLocation } from './operational-notices.js';
watchErrors();
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const osloDateFmt = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Oslo',year:'numeric',month:'2-digit',day:'2-digit'});
const osloTimeFmt = new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Oslo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const osloShortDateFmt = new Intl.DateTimeFormat('nb-NO',{timeZone:'Europe/Oslo',day:'numeric',month:'short',year:'numeric'});
const localDate = d => osloDateFmt.format(d);
const osloDayMonthFmt = new Intl.DateTimeFormat('nb-NO',{timeZone:'Europe/Oslo',day:'numeric',month:'short'});
const localTime = d => osloTimeFmt.format(d);
let searchTimer = null;
let suggestions = [];
let activeSuggestion = -1;
// The train search: the latest lookup wins, and a train opened from it is kept
// here so the train view can refresh it. typedOver is the place that was in the
// field before the user started typing, put back when a train is chosen.
let suggestionRequest = 0, trainSearchPending = '';
const searchedTrains = new Map();
let selectedLocation = null, typedOver = null;
let autoFromNow = true;
let lastDataSignature = null;
let updateCheckRunning = false;
let lastTrainItems = [];
// «Fra»-tiden tavla sist ble hentet med.
let lastBoardFrom = '00:00';
let activeLocationCode = null;
let loadRequestId = 0;
let boardMode = 'both';
let boardModeManuallySelected = false;
const hiddenCategories = new Set();
const hiddenTracks = new Set();
let lastOperationalNotices = [];

const noticeDateFmt = new Intl.DateTimeFormat('nb-NO', {
  timeZone:'Europe/Oslo', weekday:'short', day:'numeric', month:'short',
});

function noticeTime(value) {
  const date = new Date(value);
  return `${noticeDateFmt.format(date)} kl. ${localTime(date)}`;
}

function noticeTimeSummary(notice) {
  if(Number.isFinite(Date.parse(notice.startsAt)) && Number.isFinite(Date.parse(notice.endsAt))) {
    return `${noticeTime(notice.startsAt)} – ${noticeTime(notice.endsAt)}`;
  }
  const times=[...new Set(notice.knownTimes || [])];
  if(times.length>1) return `Registrerte tider: ${times.join(' og ')}`;
  if(times.length===1) return `Kun ett tidspunkt funnet: ${times[0]}`;
  return 'Tidsrom ikke funnet i rutegrafen';
}

function renderOperationalNotices() {
  const container = $('operational-notices');
  const notices = operationalNoticesForLocation($('station-search').dataset.code,new Date(),lastOperationalNotices);
  container.hidden = !notices.length;
  container.innerHTML = notices.map(notice => `
    <article class="operational-notice">
      <div class="operational-notice-mark" aria-hidden="true">!</div>
      <div class="operational-notice-copy">
        <div class="kicker">OBS</div>
        <h2 class="dot-parts"><span class="dot-parts-inner"><span class="dot-part">Tog ${esc(notice.trainNo)}</span><span class="dot-part">${esc(notice.route)}</span></span></h2>
        <p class="operational-notice-time">${esc(noticeTimeSummary(notice))}</p>
        <p>${esc(notice.message)} <strong>Sjekk rutegrafen.</strong></p>
        ${(notice.missing || []).length ? `<p class="operational-notice-missing"><strong>Mangler:</strong> ${esc(notice.missing.join(' og '))}.</p>` : ''}
      </div>
    </article>`).join('');
}

renderOperationalNotices();
setInterval(renderOperationalNotices, 60000);

// No real-time data at this point, and the train late before it: it may be
// late here too. The time shown is the plan.
function delayWarned(x) {
  return Boolean(x?.delay_warning?.minutes) && /^(I rute|Planlagt|Forsinket)?$/.test(String(x.status || ''));
}
function warningShort(w) {
  return w.kind === 'standing' ? `Står på ${w.name}` : `${w.name} +${w.minutes} min`;
}
function warningSentence(w) {
  const why = w.kind === 'standing' ? `Toget står fortsatt på ${w.name}, ${w.minutes} min etter tiden.`
    : w.kind === 'forecast' ? `Bane NOR venter toget ${w.minutes} min forsinket på ${w.name}.`
    : `Toget var ${w.minutes} min forsinket på ${w.name}.`;
  return `${why} Bane NOR har ingen sanntidsdata her, så tiden er den planlagte.`;
}
function rowClass(x) {
  if (delayWarned(x)) return 'delayed';
  const s = String(x.status || '').toLowerCase();
  if (s.includes('innstilt')) return 'cancelled';
  if (s.includes('forsinket')) return 'delayed';
  if (s.includes('passert') || s.includes('ankommet')) return 'passed';
  return 'ontime';
}

function statusClass(status) {
  const s = String(status || '').toLowerCase();
  if (s.includes('innstilt')) return 'cancelled';
  if (s.includes('forsinket')) return 'delayed';
  if (s.includes('passert') || s.includes('ankommet')) return 'passed';
  return 'normal';
}

function formatSourceTime(value) {
  if (!value) return 'SIRI';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'Sist oppdatert –' : `Sist oppdatert ${localTime(d)}`;
}

function dataSignature(data) {
  return JSON.stringify((data.items || []).map(x => [
    x.journey_id, x.occurrence, x.time, x.planned_time, x.expected_time, x.actual_time,
    x.platform, x.status, x.current_location, x.graph_fallback, x.graph_checked_at, x.event_type, x.partly_cancelled,
    x.departure_cancelled, x.arrival_cancelled
  ]));
}

function currentTrainQuery(fromTime=$('from').value || '00:00') {
  return {
    location: $('station-search').value.trim(),
    locationCode: $('station-search').dataset.code || '',
    date: $('date').value,
    fromTime,
    toTime: $('to').value || '23:59',
    today: localDate(new Date()),
    eventType: boardMode,
  };
}
async function fetchLocations(q) { return searchLocationData(q); }

function hideSuggestions() {
  // A list still to be fetched after typing, or being fetched, is not shown
  // after this: a place picked right after typing keeps the list closed.
  clearTimeout(searchTimer);
  suggestionRequest++;
  $('suggestions').hidden = true;
  $('station-search').setAttribute('aria-expanded','false');
  $('station-search').removeAttribute('aria-activedescendant');
  activeSuggestion = -1;
}

function trainSuggestionHtml(x) {
  const times = [x.departure, x.arrival].filter(Boolean).join('–');
  const details = [`Tog ${x.train_no}`, x.operator || x.category, times, x.cancelled ? 'Innstilt' : ''].filter(Boolean);
  return `<span><strong>${esc(x.origin)} → ${esc(x.destination)}</strong><small>${esc(details.join(' · '))}</small></span>
      <b>${esc(x.train_no)}</b>`;
}

function drawSuggestions() {
  const searching = trainSearchPending ? `<div class="suggestion-empty suggestion-searching" role="status"><span class="spinner"></span> Søker etter tog ${esc(trainSearchPending)} …</div>` : '';
  if (!suggestions.length) {
    $('suggestions').innerHTML = searching || '<div class="suggestion-empty">Ingen treff</div>';
    $('suggestions').hidden = false;
    $('station-search').setAttribute('aria-expanded','true');
    return;
  }
  $('suggestions').innerHTML = suggestions.map((x, i) => `
    <button id="suggestion-${i}" class="suggestion${x.type === 'train' ? ' train-suggestion' : ''} ${i === activeSuggestion ? 'active' : ''}" type="button" role="option" aria-selected="${i === activeSuggestion}" data-index="${i}">
      ${x.type === 'train' ? trainSuggestionHtml(x) : `<span><strong>${esc(x.name)}</strong><small>${esc(x.kind)}</small></span>
      <b>${esc(x.code)}</b>`}
    </button>`).join('') + searching;
  $('suggestions').hidden = false;
  $('station-search').setAttribute('aria-expanded','true');
  if(activeSuggestion>=0) $('station-search').setAttribute('aria-activedescendant',`suggestion-${activeSuggestion}`);
  else $('station-search').removeAttribute('aria-activedescendant');
  $('suggestions').querySelectorAll('.suggestion').forEach(btn => {
    btn.addEventListener('mousedown', e => {
      e.preventDefault();
      chooseSuggestion(Number(btn.dataset.index));
    });
  });
}

function resetFromToNow() {
  if ($('date').value !== localDate(new Date())) return;
  $('from').value = localTime(new Date());
  autoFromNow = true;
  syncPickerButtons();
}

// The × in the search field shows only when there is something to clear.
function syncSearchClear() {
  $('search-clear').hidden = !$('station-search').value;
}

function selectLocation(location) {
  selectedLocation = location;
  typedOver = null;
  $('station-search').value = location.name;
  syncSearchClear();
  $('station-search').dataset.code = location.code;
  $('station-search').dataset.kind = location.kind;
  // Only a place found by «Min posisjon» has a distance.
  const far = distanceText(location.distance);
  showLocateNote(far ? `Nærmeste sted: ${location.name}, ${far} unna i luftlinje` : '');
}
// The line under the search field: how far away the place is, or why the
// position could not be used.
function showLocateNote(text, failed = false) {
  $('locate-note').textContent = text;
  $('locate-note').classList.toggle('failed', failed);
  $('locate-note').hidden = !text;
}
function distanceText(metres) {
  if (!Number.isFinite(metres)) return '';
  if (metres < 100) return 'under 100 m';
  if (metres < 950) return `${Math.round(metres / 50) * 50} m`;
  const km = metres / 1000;
  return `${(km < 9.95 ? km.toFixed(1) : String(Math.round(km))).replace('.', ',')} km`;
}

// A train from the search opens in the train view. The board behind it and
// the place in the field stay as they were before the train number was typed.
function chooseTrain(train) {
  hideSuggestions();
  suggestionRequest++;
  trainSearchPending = '';
  if (typedOver) {
    const {location, notices} = typedOver;
    selectLocation(location);
    lastOperationalNotices = notices;
    renderOperationalNotices();
  } else if (!$('station-search').dataset.code) {
    $('station-search').value = '';
    syncSearchClear();
  }
  $('station-search').blur();
  const onBoard = $('date').value === train.date && lastTrainItems.find(x => x.journey_id === train.journey_id);
  if (onBoard) { openDetail(trainItemKey(onBoard)); return; }
  const code = $('station-search').dataset.code || '';
  const key = `search::${train.journey_id}`;
  let item = {...train, time: train.departure, planned_time: train.departure, status: train.cancelled ? 'Innstilt' : '',
    search_location: train.codes.includes(code) ? code : ''};
  if (train.graph) {
    // A train only the graphs know of: shown like a graph train from the board,
    // from the place in the field when it is on the route that day.
    // A station the train passes without a time (a work train without fixed
    // times along the way) is not where it is opened from.
    const here = train.graph_whole_route.find(stop => stop.code === code && stop.time && (stop.date || train.date) === train.date);
    item = {...item, graph_only: true, graph_fallback: true, graph_route_resolved: true, category: 'Ukjent',
      status: 'Hentet fra rutegraf, ingen sanntidsdata', search_location: here ? code : '',
      time: here?.time || train.departure, planned_time: here?.time || train.departure,
      graph_route: train.graph_whole_route.map(stop => ({code: stop.code, name: stop.code, time: stop.time}))};
  }
  searchedTrains.set(key, item);
  openDetail(key);
}

function chooseSuggestion(index) {
  const x = suggestions[index];
  if (!x) return;
  if (x.type === 'train') { chooseTrain(x); return; }
  selectLocation(x);
  lastOperationalNotices = [];
  renderOperationalNotices();
  boardModeManuallySelected = false;
  resetFromToNow();
  hideSuggestions();
  // Close the on-screen keyboard and start the new board from the top. With
  // the field still focused, iPhone Safari kept the keyboard open while the
  // board was reloaded and could leave the page scrolled to the bottom.
  $('station-search').blur();
  window.scrollTo({top: 0, left: 0, behavior: 'instant'});
  loadTrains();
}

let suggestionsFor = '';
async function updateSuggestions() {
  const q = $('station-search').value.trim();
  const request = ++suggestionRequest;
  trainSearchPending = '';
  if (!q) { hideSuggestions(); return; }
  const trainNo = /^\d{1,6}$/.test(q) ? q : '';
  const trains = trainNo ? findTrainsByNumber(trainNo, $('date').value, localDate(new Date())).catch(() => []) : null;
  const places = await fetchLocations(q);
  if (request !== suggestionRequest) return;
  // The same text again (the field gets focus back): a place highlighted with
  // the arrow keys while the list was fetched stays highlighted.
  const highlighted = q === suggestionsFor ? suggestions[activeSuggestion] : null;
  suggestions = places;
  suggestionsFor = q;
  activeSuggestion = highlighted && highlighted.type !== 'train' ? places.findIndex(place => place.code === highlighted.code) : -1;
  if (!trains) { drawSuggestions(); return; }
  // The places show at once; the trains come when the lookup answers.
  trainSearchPending = trainNo;
  drawSuggestions();
  const found = await trains;
  if (request !== suggestionRequest) return;
  trainSearchPending = '';
  const active = suggestions[activeSuggestion];
  suggestions = [...found.map(train => ({...train, type: 'train'})), ...places];
  activeSuggestion = active ? suggestions.indexOf(active) : -1;
  if (!$('suggestions').hidden) drawSuggestions();
}
// Bane NORs prognose for tog som ikke har startet ennå (ikke en faktisk forsinkelse).
function forecastNote(x) {
  const delay = Number(x.forecast_delay_minutes);
  if (String(x.status || '') !== 'Planlagt' || !Number.isFinite(delay) || delay < 1) return '';
  return x.forecast_event ? `Prognose ${x.forecast_event} +${delay} min` : `Prognose +${delay} min`;
}

function mobileOperator(x) {
  const operator=String(x.operator || '').trim();
  if(!operator || x.operator_code === 'BN' || operator === 'Bane NOR') return 'Ukjent';
  return operator;
}

function graphLineNumber(x) {
  try { return new URL(x.graph_url || x.source_url || '').searchParams.get('selectLine') || ''; } catch { return ''; }
}

function isGraphSourced(x) {
  return Boolean(x.graph_only || (String(x.status || '').includes('Innstilt') && shouldApplyGraphCancellationDetail(x)));
}

// Én gul boks over tavla for et punkt uten sanntidsdata: en blokkpost, eller
// et punkt der tog fra rutegrafen er funnet i sanntid. Statusen til de togene
// er hentet fra et annet stopp. Den grå boksen om rutegraftog står for seg.
function renderGraphLiveNotice(items) {
  const notice = $('graph-live-notice');
  if (!notice) return;
  // A station on a stretch where Bane NOR registers no trains (Røros–Støren).
  const stretch = noRegistrationStretch($('station-search').dataset.code);
  if (stretch) {
    notice.hidden = false;
    notice.textContent = `Bane NOR har som regel ikke sanntidsdata mellom ${stretch.from} og ${stretch.to}. Vi viser det Bane NOR har: planlagte tider, prognoser og registreringer når de finnes. Går et tog fra ${stretch.from} eller ${stretch.to} etter tiden, står det «Mulig forsinkelse». ${stretch.resumes}`;
    return;
  }
  const blockpost = $('station-search').dataset.kind === 'Blokkpost';
  const live = items.some(x => x.graph_live);
  notice.hidden = !blockpost && !live;
  if (notice.hidden) return;
  const place = blockpost ? 'denne blokkposten' : 'dette punktet';
  notice.textContent = `Bane NOR har ikke sanntidsdata for ${place}. ` + (live
    ? `Vi viser planlagte tider, og prognoser når Bane NOR har dem. Er toget forsinket ved forrige punkt med sanntidsdata, står det «Mulig forsinkelse» her.`
    : 'Tidene er hentet fra rutegrafen og kan avvike fra faktisk trafikk.');
}

function renderGraphSourceNotice(items) {
  renderGraphLiveNotice(items);
  const notice = $('graph-source-notice');
  if (!notice) return;
  if (boardFilling) {
    notice.hidden = false;
    notice.innerHTML = '<span class="spinner" aria-hidden="true"></span><span class="graph-source-text">Viser bare tog med sanntid. Henter resten fra rutetabellen og rutegrafene …</span>';
    return;
  }
  const graphItems = items.filter(isGraphSourced);
  notice.hidden = !graphItems.length;
  if (!graphItems.length) return;
  const times = graphItems.map(x => new Date(x.graph_checked_at || '')).filter(d => !Number.isNaN(d.getTime()));
  const latest = times.length ? new Date(Math.max(...times)) : null;
  const when = latest ? `${localDate(latest) === localDate(new Date()) ? '' : `${osloDayMonthFmt.format(latest)} `}kl. ${localTime(latest)}` : '';
  // The two parts wrap as units; the dot between them is hidden when the
  // second part starts a new line (see .graph-source-parts in style.css).
  notice.innerHTML = `<span class="graph-source-icon" aria-hidden="true">i</span><span class="graph-source-text"><span class="graph-source-parts">` +
    `<span class="graph-source-part">Rutegraf-tog er hentet${when ? ` <span class="nowrap">${esc(when)}</span>` : ' fra Bane NOR'}</span>` +
    `<span class="graph-source-part nowrap">Disse har ingen sanntidsdata</span></span></span>`;
}

// «Avgått» from the station the train set off from, «Passert» on the way, and
// «Ankommet» where it stopped and its departure is cancelled.
function passedWord(x) {
  return x.from_origin ? 'Avgått' : x.departure_cancelled && !x.passing ? 'Ankommet' : 'Passert';
}
function statusText(x) {
  if (delayWarned(x)) return 'Mulig forsinkelse';
  return String(x.status || '') === 'Passert' ? passedWord(x) : x.status;
}
// Under a status that is right here only: «Avgått» for a train that goes no
// further than halfway. Is the other half of the stop cancelled, it says which:
// 472 came to Mosjøen, but its departure from there was cancelled. A row that
// is cancelled itself says so already.
function mobileStatus(x) {
  const note = String(x.status || '').includes('Innstilt') ? ''
    : x.departure_cancelled ? 'Avgang innstilt' : x.arrival_cancelled ? 'Ankomst innstilt'
    : x.partly_cancelled ? 'Delvis innstilt' : '';
  return stopStatus(x) + (note ? `<small class="st-partly">${note}</small>` : '');
}
function stopStatus(x) {
  const s = String(x.status || '');
  const status = (label, detail='', neutral=false) => `<strong class="mc-st${neutral ? ' neutral' : ''}">${esc(label)}</strong>${detail ? `<small>${esc(detail)}</small>` : ''}`;
  if (s.includes('Innstilt') && shouldApplyGraphCancellationDetail(x)) {
    const line = graphLineNumber(x);
    return status('Innstilt', line ? `Rutegraf ${line}` : 'Rutegraf');
  }
  if (x.graph_only) {
    const line = graphLineNumber(x);
    return status(line ? `Rutegraf ${line}` : 'Rutegraf', x.graph_until ? 'Tid ikke fastsatt' : '', true);
  }
  if (s.includes('Innstilt')) return status('Innstilt');
  if (delayWarned(x)) return status('Mulig forsinkelse', warningShort(x.delay_warning));
  if (s.includes('Forsinket')) {
    const match = s.match(/\+(\d+) min/);
    const delay = match ? Number(match[1]) : (x.delay_minutes ?? delayMinutes(x));
    return status(delay ? `+${delay} min` : 'Forsinket', x.planned_time ? `Planlagt ${x.planned_time}` : '');
  }
  // An earlier day: the train came, but no departure was registered, or it
  // was never registered here. The card says which time the plan had.
  if (s === 'Avgang ikke registrert' || s === 'Ikke registrert') return status(x.status_label || 'Ikke registrert', x.planned_time ? `Planlagt ${x.planned_time}` : '', true);
  // Not registered here: gone by the time worked out for this point.
  if (s === 'Trolig passert') return status('Trolig passert', x.time ? `Ikke registrert her · beregnet ${x.time}` : 'Ikke registrert her', true);
  // The train ends here and should have come, but no one registered it.
  if (s === 'Trolig ankommet') return status('Trolig ankommet', 'Ikke registrert', true);
  // Before its time: as many minutes as the clocks shown differ, with a
  // minus (5782 past Steinkjer 03:32, planned 04:17: −45 min).
  const early = x.early_minutes !== undefined ? x.early_minutes : earlyMinutes(x);
  if (s.includes('Passert')) return status(passedWord(x), early ? `−${early} min` : '');
  if (s.includes('Ankommet')) return status('Ankommet', early ? `−${early} min` : '');
  if ((!s || s === 'I rute') && early) return status(`−${early} min`, x.planned_time ? `Planlagt ${x.planned_time}` : '');
  const label = s || 'I rute';
  return status(label, forecastNote(x) || (x.graph_fallback ? 'Fra rutegraf' : ''), label !== 'I rute');
}

// Landskap og PC: tabell med samme innhold som mobilkortet. Når «Begge» er
// valgt, står ankomst og avgang for samme tog på én rad. Mobilen viser fortsatt
// ett kort per ankomst og avgang.
// Samme grense som i style.css: minst 721 px, eller minst 540 px i landskap (mobil liggende).
const wideScreen = window.matchMedia?.('(min-width: 721px), (min-width: 540px) and (orientation: landscape)');
// Bare PC får egen Passering-kolonne; en telefon i landskap har ikke plass til den.
// A computer or tablet: wide and tall. A phone on its side is wide but low.
const pcScreen = window.matchMedia?.('(min-width: 721px) and (min-height: 501px)');
const PAIR_ROWS_STORAGE_KEY = 'togoversikt-pair-rows';
let pairSameTrain = true;
try { pairSameTrain = localStorage.getItem(PAIR_ROWS_STORAGE_KEY) !== 'off'; } catch {}
$('pair-rows').checked = pairSameTrain;
$('pair-rows').addEventListener('change', () => {
  pairSameTrain = $('pair-rows').checked;
  try { localStorage.setItem(PAIR_ROWS_STORAGE_KEY, pairSameTrain ? 'on' : 'off'); } catch {}
  if (!$('results').hidden && !$('table-panel').hidden && lastTrainItems.length) renderTrainRows();
  else renderTableHead();
});
const pairedRows = () => boardMode === 'both' && pairSameTrain && Boolean(wideScreen?.matches);

// Visningsvalg: farge på hele raden (som den gamle visningen) eller bare på teksten.
const ROW_COLORS_STORAGE_KEY = 'togoversikt-row-colors';
let rowColors = false;
try { rowColors = localStorage.getItem(ROW_COLORS_STORAGE_KEY) === 'on'; } catch {}
$('row-colors').checked = rowColors;
document.documentElement.classList.toggle('row-colors', rowColors);
$('row-colors').addEventListener('change', () => {
  rowColors = $('row-colors').checked;
  document.documentElement.classList.toggle('row-colors', rowColors);
  try { localStorage.setItem(ROW_COLORS_STORAGE_KEY, rowColors ? 'on' : 'off'); } catch {}
});

function setViewOptionsOpen(open) {
  $('view-options-panel').hidden = !open;
  $('view-options-toggle').setAttribute('aria-expanded', String(open));
}
$('view-options-toggle').addEventListener('click', () => setViewOptionsOpen($('view-options-panel').hidden));
document.addEventListener('click', e => { if (!e.target.closest('.view-options')) setViewOptionsOpen(false); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('view-options-panel').hidden) { setViewOptionsOpen(false); $('view-options-toggle').focus(); }
});
for (const query of [wideScreen, pcScreen]) query?.addEventListener?.('change', () => {
  if (!$('results').hidden && !$('table-panel').hidden && lastTrainItems.length) renderTrainRows();
  else renderTableHead();
});

function renderTableHead() {
  // data-short: the heading on a phone on its side, where the time columns are narrow.
  const timeHead = label => `<th class="col-time" data-short="${label === 'Ankomst' ? 'Ank.' : 'Avg.'}">${label}</th>`;
  const times = pairedRows() ? timeHead('Ankomst') + timeHead('Avgang')
    : boardMode === 'both' ? '<th class="col-time">Tid</th><th class="col-event"><span class="sr-only">Ankomst eller avgang</span></th>'
    : timeHead(boardMode === 'arrival' ? 'Ankomst' : 'Avgang');
  const passing = pcScreen?.matches ? '<th class="col-pass">Passering</th>' : '';
  document.querySelector('#table-panel thead').innerHTML = `<tr>${times}<th class="col-train">Tog</th><th class="col-status">Status</th><th class="col-track">Spor</th>${passing}</tr>`;
}

// An earlier day with no time registered for this arrival or departure (713
// at Jåttåvågen 22.12: came 01:07, no departure registered). It is placed by
// the time Togkart expected, but that is no time it went: «–», and the plan.
function unregisteredEvent(x) {
  return x?.status === 'Avgang ikke registrert' || x?.status === 'Ikke registrert';
}

function tableTime(x) {
  // No arrival or departure here: an empty cell, named only for screen readers.
  if (!x) return '<span class="sr-only">Ingen</span>';
  if (unregisteredEvent(x)) return `<span class="tt ${rowClass(x)}"><b aria-label="Ikke registrert">–</b>${x.planned_time ? `<small class="plan-only"><span class="planned-word">Planlagt </span><span class="planned-clock">${esc(x.planned_time)}</span></small>` : ''}</span>`;
  const cancelled = String(x.status || '').includes('Innstilt');
  const delayed = String(x.status || '').includes('Forsinket');
  const time = cancelled ? (x.planned_time || x.time) : x.time;
  // On a phone on its side the word is hidden and the planned time struck through.
  const planned = (delayed || earlyMinutes(x)) && x.planned_time && x.planned_time !== x.time
    ? `<small><span class="planned-word">Planlagt </span><span class="planned-clock">${esc(x.planned_time)}</span></small>` : '';
  // A possible work train that passes without a time here: the time between.
  if (x.graph_until) return `<span class="tt graph-window ${rowClass(x)}"><b>${esc(time)}</b>${graphUntil(x)}</span>`;
  return `<span class="tt ${rowClass(x)}"><b>${esc(time)}</b>${planned}</span>`;
}

// Tidsrommet til et tog uten fast tid her: tidene under hverandre med en
// strek mellom. Skjermlesere hører «til».
function graphUntil(x) {
  return `<span class="graph-dash" aria-hidden="true">–</span><b class="graph-until"><span class="sr-only">til </span>${esc(x.graph_until)}</b>`;
}

// Et tog bare fra rutegrafen som har stasjoner uten tid på veien, er et
// mulig arbeidstog. Det står etter togtypen «Ukjent» på tavla.
function possibleWorkTrain(x) {
  return Boolean(x.graph_only && (x.graph_until || (x.graph_whole_route || x.graph_route || []).some(stop => !stop.time)));
}

// What a train only the graphs know of may be, from its number and route.
// Read off five weekdays of graphs against Togkart (December 2026):
// - 50000–55999: drawn in the graphs' blue, often back and forth at one
//   station; the few in Togkart are Bane NOR's. Work trains.
// - 10000–13999: run before or after the passenger train with the number
//   without the 1 (11503 to Oslo S before 1503), to and from depots such as
//   Skøyen and Eidsvoll. Empty stock.
// - 20000–29999 within the freight area of Alnabru, Loenga and Bryn: moves
//   between the terminals.
// Other numbers (17xxx between Oslo S and Drammen, 20000 to Dombås) show no
// clear pattern and get no guess.
const OSLO_FREIGHT_CODES = new Set(['ALB', 'BR', 'LOE', 'GRO', 'AKE', 'NYL']);
// The board passes the item; the train view its own route and whether it
// has stations without a time.
function graphTrainGuess(x, {untimed = possibleWorkTrain(x), codes = (x?.graph_whole_route || x?.graph_route || []).map(stop => stop.code)} = {}) {
  if (!x?.graph_only) return null;
  const no = Number(x.train_no);
  codes = codes.filter(Boolean);
  if (untimed || (no >= 50000 && no <= 55999)) return {label: 'Mulig arbeidstog',
    note: untimed ? '' : 'Tognummeret er i serien Bane NOR bruker til arbeidstog (50000–55999).'};
  if (no >= 10000 && no <= 13999) return {label: 'Mulig tomtog',
    note: `Tognummeret er i serien for tog uten passasjerer (10000–13999), som regel til eller fra tog ${no % 10000} eller et verksted.`};
  if (no >= 20000 && no <= 29999 && codes.length && codes.every(code => OSLO_FREIGHT_CODES.has(code))) return {label: 'Mulig skiftetog',
    note: 'Toget kjører bare mellom godsterminalene på Alnabru, Loenga og Bryn, og flytter trolig vogner eller lok.'};
  return null;
}

function tableTrain(x) {
  const line = x.line && x.line !== '-' && !/^graf\b/i.test(String(x.line)) ? ` · ${esc(x.line)}` : '';
  const category = filterCategory(x);
  const guess = graphTrainGuess(x);
  const kind = guess ? guess.label : category !== 'Persontog' ? category : '';
  // «Ukjent · Ukjent» says it once.
  const type = kind && kind !== mobileOperator(x) ? ` · ${esc(kind)}` : '';
  // On one line in three places: the number first, the route, and the
  // company, line and kind of train to the right, the same on every row.
  return `<div class="tr-grid"><div class="tr-route">${esc(x.origin)} <i>→</i> ${esc(x.destination)}</div><div class="tr-meta"><b class="tr-no">${esc(x.train_no)}</b><span class="tr-sep"> · </span><span class="tr-info">${esc(mobileOperator(x))}${line}${type}</span></div></div>${unconfirmedNote(x)}`;
}

// I en parrad gjelder statusen avgangen. Har bare ankomsten en prognose (toget
// ventes sent inn, men skal likevel gå i rute), står den i statusen med «ankomst».
function pairStatusItem(primary, other) {
  const item = {...primary, planned_time: '', delay_minutes: delayMinutes(primary), early_minutes: earlyMinutes(primary),
    // Beside a registered arrival the row says which time is missing.
    ...(primary.status === 'Avgang ikke registrert' && other ? {status_label: 'Avgang ikke registrert'} : {})};
  if (forecastNote(primary) || !other || other.event_type !== 'arrival' || !forecastNote(other)) return item;
  if (String(primary.status || '') !== 'Planlagt') return item;
  return {...item, forecast_delay_minutes: other.forecast_delay_minutes, forecast_event: 'ankomst'};
}

function tableRow(primary, timeCells, other = null) {
  const platform = String(primary.platform || '').trim();
  return `<tr class="train-row ${rowClass(primary)}" tabindex="0" data-id="${esc(trainItemKey(primary))}">
    ${timeCells}
    <td class="train-cell">${tableTrain(primary)}</td>
    <td class="status-cell">${mobileStatus(pairStatusItem(primary, other))}</td>
    <td class="track-cell"><b>${esc(platform || '–')}</b>${primary.passing && !pcScreen?.matches ? '<small>Passerer</small>' : ''}</td>
    ${pcScreen?.matches ? `<td class="pass-cell">${primary.passing ? PASSING_CHECK : ''}</td>` : ''}
    ${mobileCard(primary)}
  </tr>`;
}

const PASSING_CHECK = '<svg viewBox="0 0 24 24" role="img" aria-label="Passerer"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

// Et tog som passerer uten stopp, står én gang med «Passerer» når ankomst og
// avgang har samme planlagte tid. Venter det, for eksempel på et kryssingsspor,
// står ankomst og avgang hver for seg.
function mergePassings(items) {
  const key = x => `${x.journey_id}::${Number(x.occurrence) || 0}`;
  const plannedClock = x => String(x.planned_time || x.time || '');
  const arrivals = new Map();
  for (const x of items) if (x.passing && x.event_type === 'arrival') arrivals.set(key(x), x);
  const merged = new Set();
  for (const x of items) {
    const arrival = x.passing && x.event_type === 'departure' ? arrivals.get(key(x)) : null;
    if (arrival && plannedClock(arrival) === plannedClock(x)) merged.add(key(x));
  }
  if (!merged.size) return items;
  return items.flatMap(x => {
    if (!x.passing || !merged.has(key(x))) return [x];
    if (x.event_type === 'arrival') return [];
    return [{...x, passing_row: true}];
  });
}

// En ankomst før «Fra»-tiden står på tavla så lenge toget står på stasjonen og
// venter på avgang. I parraden hører den sammen med avgangen, men som eget kort
// (mobil i stående, eller uten parrader) er den bare i veien: avgangskortet
// viser toget. Ankomsten blir stående bare når den ikke er bekreftet ennå.
function withoutPastArrivals(items) {
  const visit = x => `${x.journey_id}::${Number(x.occurrence) || 0}`;
  const departures = new Set(items.filter(x => x.event_type === 'departure').map(visit));
  return items.filter(x => {
    if (x.event_type !== 'arrival' || x.passing) return true;
    if (!(Number(x.day_offset) < 0 || String(x.time || '') < lastBoardFrom)) return true;
    if (departures.has(visit(x))) return false;
    return !x.actual_time && (Number(x.unconfirmed_remaining_minutes) > 0 || x.status === 'Trolig ankommet');
  });
}

// Slår sammen ankomst og avgang for samme tog og samme besøk.
function pairEvents(items) {
  const pairs = [], open = new Map();
  for (const x of items) {
    const id = `${x.journey_id}::${Number(x.occurrence) || 0}`;
    const kind = x.event_type === 'arrival' ? 'arr' : 'dep';
    let pair = open.get(id);
    if (!pair || pair[kind]) { pair = {}; open.set(id, pair); pairs.push(pair); }
    pair[kind] = x;
  }
  return pairs;
}

function singleRow(x) {
  const event = boardMode === 'both' ? `<td class="event-cell">${eventLabel(x)}</td>` : '';
  return tableRow(x, `<td class="time-cell">${tableTime(x)}</td>${event}`);
}

function eventLabel(x) {
  return x.passing_row ? 'Passerer' : x.event_type === 'arrival' ? 'Ankomst' : x.event_type === 'graph' ? 'Rutegraf' : 'Avgang';
}

// The row is the train's as long as it comes or goes. Is only one of the two
// cancelled, the status is that of the other.
function pairPrimary({arr, dep}) {
  const cancelled = x => String(x.status || '').includes('Innstilt');
  if (!arr || !dep || cancelled(arr) === cancelled(dep)) return dep || arr;
  return cancelled(dep) ? {...arr, departure_cancelled: true} : {...dep, arrival_cancelled: true};
}

function pairRow(pair) {
  return tableRow(pairPrimary(pair), `<td class="time-cell">${tableTime(pair.arr)}</td><td class="time-cell">${tableTime(pair.dep)}</td>`, pair.dep && pair.arr);
}

function mobileCard(x) {
  const cancelled = String(x.status || '').includes('Innstilt');
  const time = cancelled ? (x.planned_time || x.time) : unregisteredEvent(x) ? '–' : x.time;
  // På mobil står «Passerer» bare under tiden. Et tog som venter og har to
  // tider, står med ankomst og avgang.
  const passingLabel = x.passing_row || (x.passing && boardMode !== 'both');
  const event = x.graph_until ? graphUntil(x)
    : passingLabel ? '<small class="mc-passing">Passerer</small>'
    : boardMode === 'both' ? `<small>${eventLabel(x)}</small>` : '';
  const line = x.line && x.line !== '-' && !/^graf\b/i.test(String(x.line)) ? ` · ${esc(x.line)}` : '';
  const platform = String(x.platform || '').trim();
  return `<td class="mcard">
      <div class="mc-time${x.graph_until ? ' graph-window' : ''}"><b>${esc(time)}</b>${event}</div>
      <div class="mc-main"><div class="mc-route">${esc(x.origin)} <i>→</i> ${esc(x.destination)}</div><div class="mc-meta"><b>${esc(x.train_no)}</b> · ${esc(mobileOperator(x))}${line}</div>${graphTrainGuess(x) ? `<div class="mc-meta mc-work">${esc(graphTrainGuess(x).label)}</div>` : ''}${unconfirmedNote(x).replace('unconfirmed-note','mc-note')}</div>
      <div class="mc-status">${mobileStatus(x)}</div>
      <div class="mc-track"><small>Spor</small><b>${esc(platform || '–')}</b></div>
    </td>`;
}

const clockMinutes = value => {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

// Minutter før tiden mellom planlagt og vist tid, også over midnatt.
function earlyMinutes(x) {
  if (!x || x.graph_only || String(x.status || '').includes('Innstilt')) return null;
  const planned = clockMinutes(x.planned_time), shown = clockMinutes(x.time);
  if (planned == null || shown == null) return null;
  const diff = ((shown - planned) % 1440 + 2160) % 1440 - 720;
  return diff < 0 ? -diff : null;
}
// Minutter forsinket mellom planlagt og vist tid, også over midnatt.
function delayMinutes(x) {
  const planned = clockMinutes(x.planned_time), shown = clockMinutes(x.time);
  if (planned == null || shown == null) return null;
  const diff = ((shown - planned) % 1440 + 2160) % 1440 - 720;
  return diff > 0 ? diff : null;
}

const isTodayBoard = () => $('date').value === localDate(new Date());
const nowMinutes = () => clockMinutes(localTime(new Date()));

// Et tog som ikke er startet, vises med planlagt tid og en prognose. Når den
// planlagte tiden har passert uten melding om avgang eller ankomst, er den
// nyeste forventede tiden fra Bane NOR mer nyttig: den vises som tid, med
// forsinkelsen i statusfeltet.
function overdueDisplay(x) {
  if (!x || x.actual_time || x.graph_only || !x.expected_time || !x.planned_time) return x;
  if (!isTodayBoard() || /Innstilt|Passert|passert|[Aa]nkommet/.test(String(x.status || ''))) return x;
  const planned = clockMinutes(x.planned_time) - (Number(x.day_offset) < 0 ? 1440 : 0);
  const remaining = Number(x.unconfirmed_remaining_minutes);
  if (!(planned < nowMinutes()) && !(Number.isFinite(remaining) && remaining > 0)) return x;
  const delay = delayMinutes({planned_time: x.planned_time, time: x.expected_time});
  if (!delay) return x;
  return {...x, time: x.expected_time, status: `Forsinket +${delay} min`, forecast_delay_minutes: null};
}

// Når den planlagte tiden har passert uten at toget er meldt avgått (eller
// ankommet), vises den nyeste forventede tiden fra Bane NOR. Har også den
// passert, står det at hendelsen ikke er bekreftet.
// Et punkt uten egen prognose (blokkpost): togvisningen sier hvor
// forsinkelsen er hentet fra.
function delaySourceSentence(source) {
  if (!source?.name) return '';
  return `Ingen prognose her. Beregnet ut fra nærmeste punkt med sanntidsdata eller prognose: ${source.kind === 'forecast' ? `prognosen for ${source.name}` : `registrert på ${source.name}`}.`;
}

function unconfirmedNote(x) {
  if (!x || x.actual_time || x.graph_only) return '';
  if (/Innstilt|Passert|passert|[Aa]nkommet/.test(String(x.status || ''))) return '';
  const kind = x.passing_row ? 'passering' : x.event_type === 'arrival' ? 'ankomst' : 'avgang';
  const expected = delayMinutes(x) ? x.time : '';
  // Hver del holdes samlet på én linje; skilleprikken forsvinner der teksten brytes.
  const note = (...parts) => `<small class="unconfirmed-note"><span class="note-parts">${parts.map((part, i) => `<span class="note-part">${i ? '<span class="sr-only">· </span>' : ''}${esc(part)}</span>`).join('')}</span></small>`;
  // Statusen er hentet fra et annet punkt: det sier den gule boksen over tavla.
  if (x.graph_live) return '';
  const remaining = Number(x.unconfirmed_remaining_minutes);
  if (Number.isFinite(remaining) && remaining > 0) {
    return expected ? note(`Forventet\u00a0${expected}`, `${kind} ikke\u00a0bekreftet`) : note(`${kind[0].toUpperCase()}${kind.slice(1)} ikke\u00a0bekreftet`);
  }
  if (!expected || !isTodayBoard() || Number(x.day_offset) < 0) return '';
  const now = nowMinutes(), planned = clockMinutes(x.planned_time);
  const shown = planned + delayMinutes(x);
  return planned < now && shown >= now ? note(`Ny forventet ${kind}\u00a0${expected}`) : '';
}

// «Bane NOR-bestilt» og tog uten type vises som «Ukjent» (filter, typekolonne og detaljer).
function filterCategory(x) {
  const category = x.category || 'Ukjent';
  return category === 'Bane NOR-bestilt' ? 'Ukjent' : category;
}

function categoryLabel(value) {
  if (value === 'Persontog') return 'Passasjertog';
  if (!value || value === 'Ukjent') return 'Ukjente';
  return value;
}

function trackKey(x) {
  return String(x.platform || '–');
}

function trainItemKey(x) {
  return `${x.journey_id}::${x.event_type || 'auto'}::${Number(x.occurrence) || 0}`;
}

// Kort varsel når sanntid ikke svarer eller rutegrafer mangler.
function renderDataWarning(d) {
  const parts = [];
  if (d.beyond_archive) parts.push('Arkivet går ikke så langt tilbake. Velg en nyere dato for å se faktiske tider.');
  else if (d.archive_missing) parts.push('Ingen faktiske tider er lagret for denne datoen. Togene vises slik de var planlagt i rutegrafen.');
  else if (d.archive_partial) parts.push('Arkivet er ufullstendig for denne datoen. Tog uten faktiske tider vises slik de var planlagt i rutegrafen.');
  if (d.realtime_unavailable) parts.push('Sanntid utilgjengelig');
  else if (d.entur) parts.push('Bane NOR svarer ikke akkurat nå. Sanntiden kommer fra Entur, og godstog og tog som passerer kan mangle.');
  // Bane NOR's timetable server is down: say so, so missing or old details
  // are not taken for the real picture.
  if (d.plan_unavailable && !d.entur) parts.push('Bane NOR svarer ikke akkurat nå. Togene vises fra rutegrafen og sanntid, men noen tog kan mangle eller ha feil tider.');
  else if (d.plan_stale_since) parts.push(`Bane NOR svarer ikke akkurat nå. Rutetabellen er sist oppdatert kl.\u00a0${localTime(new Date(d.plan_stale_since))}, så endringer etter det vises ikke.`);
  // Bane NOR har publisert nye rutegrafer som serveren ikke har tolket ennå.
  // Det dekker også grafer som mangler av samme grunn.
  if (Number(d.graphs_pending) > 0) parts.push('Bane NOR har nettopp lagt ut nye rutegrafer for denne dagen, og vi er ikke ferdige med å tolke dem. Inntil da vises togene slik de sto i forrige rutegraf, så noen tog kan ha fått nye tider, være innstilt eller være lagt til uten at det vises her ennå. For helt oppdatert informasjon kan du se på rutegrafene selv under «Velg rutegraf fra Bane NOR» lenger opp på siden.');
  else if (Number(d.graphs_expected) > 0 && Number(d.graphs_loaded) < Number(d.graphs_expected)) parts.push('Noen rutegrafer mangler');
  $('data-warning').hidden = !parts.length;
  $('data-warning').innerHTML = parts.length ? `<span class="data-warning-icon" aria-hidden="true">!</span><span>${esc(parts.join(' · '))}</span>` : '';
}

// How old the board's real-time data is, by when Bane NOR (or Entur) gave it.
// Checked also between the refreshes: they may be what has stopped.
const STALE_AFTER_MS = 2 * 60000;
let boardRealtimeAt = null, pageShownAt = 0;
function renderFreshness() {
  const at = Date.parse(boardRealtimeAt || '');
  const stale = Number.isFinite(at) && $('date').value === localDate(new Date()) && serverNow() - at > STALE_AFTER_MS;
  // A page just taken up again gets time to fetch before it is called old.
  if (stale && $('stale-note').hidden && Date.now() - pageShownAt < 10000) return;
  $('stale-note').hidden = !stale;
  if (stale) $('stale-note-text').textContent = `Sanntid fra kl.\u00a0${localTime(new Date(at))}. Nyere data har ikke kommet, så tider og spor kan ha endret seg.`;
}
setInterval(renderFreshness, 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pageShownAt = Date.now(); });

// Store lister vises i porsjoner for å holde siden rask på mobil.
const ROW_PAGE_SIZE = 150;
let visibleRowCount = ROW_PAGE_SIZE;

function filteredTrainItems() {
  return lastTrainItems.filter(x => !hiddenCategories.has(filterCategory(x)) && !hiddenTracks.has(trackKey(x)));
}

// When the dialog closes, the browser hands focus back to the row that opened
// it, and iPhone Safari then draws the keyboard focus ring around that card.
// Only keyboard users need focus kept there, so a tapped row lets it go.
let detailOpenedByPointer = false;
$('detail').addEventListener('close', () => {
  plannedPointsChoice = null;
  if (!detailOpenedByPointer) return;
  const active = document.activeElement;
  if (active?.classList?.contains('train-row')) active.blur();
});

function bindTrainRows() {
  $('rows').querySelectorAll('.train-row').forEach(row => {
    const open = () => openDetail(row.dataset.id);
    row.addEventListener('click', () => { detailOpenedByPointer = true; open(); });
    row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); detailOpenedByPointer = false; open(); } });
  });
}

function renderTrainRows() {
  const items = filteredTrainItems();
  const shown = items.map(overdueDisplay);
  const visible = pairedRows() ? shown : withoutPastArrivals(shown);
  renderTableHead();
  if (!visible.length) {
    renderGraphSourceNotice([]);
    const noTrains = boardMode === 'arrival' ? 'Ingen ankomster funnet i valgt tidsrom.'
      : boardMode === 'departure' ? 'Ingen avganger funnet i valgt tidsrom.' : 'Ingen ankomster eller avganger funnet i valgt tidsrom.';
    $('rows').innerHTML = `<tr><td colspan="${document.querySelectorAll('#table-panel thead th').length}" class="empty">${lastTrainItems.length && !items.length ? 'Ingen tog samsvarer med filteret.' : noTrains}</td></tr>`;
    $('show-more').hidden = true;
    updateFilterSummary();
    return;
  }
  renderGraphSourceNotice(visible);
  const rows = pairedRows() ? pairEvents(visible) : boardMode === 'both' ? mergePassings(visible) : visible;
  const remaining = Math.max(0, rows.length - visibleRowCount);
  $('show-more').hidden = !remaining;
  $('show-more-btn').textContent = `Vis flere tog (${remaining} til)`;
  $('rows').innerHTML = rows.slice(0, visibleRowCount)
    .map(row => pairedRows() ? pairRow(row) : singleRow(row)).join('');
  bindTrainRows();
  updateFilterSummary();
}

function updateFilterSummary() {
  const count = hiddenCategories.size + hiddenTracks.size;
  $('filter-summary').textContent = count ? `${count} filter${count === 1 ? '' : 'e'} aktiv` : 'Alle tog og spor';
}

function renderFilterOptions() {
  const alwaysCategories = ['Persontog', 'Godstog', 'Ukjent'];
  const cats = [...new Set([...alwaysCategories, ...lastTrainItems.map(filterCategory)])]
    .sort((a,b) => categoryLabel(a).localeCompare(categoryLabel(b), 'no'));
  const tracks = [...new Set(lastTrainItems.map(trackKey))].sort((a,b) => a.localeCompare(b, 'no', {numeric:true}));
  $('filter-categories').innerHTML = cats.map(x => `<label class="filter-option"><input type="checkbox" data-filter-category="${esc(x)}" ${hiddenCategories.has(x) ? '' : 'checked'}><span>${esc(categoryLabel(x))}</span></label>`).join('') || '<p class="muted">Ingen togtyper tilgjengelig.</p>';
  $('filter-tracks').innerHTML = tracks.map(x => `<label class="filter-option"><input type="checkbox" data-filter-track="${esc(x)}" ${hiddenTracks.has(x) ? '' : 'checked'}><span>${x === '–' ? 'Ukjent spor' : `Spor ${esc(x)}`}</span></label>`).join('') || '<p class="muted">Ingen spor tilgjengelig.</p>';
  document.querySelectorAll('[data-filter-category]').forEach(el => el.onchange = () => {
    el.checked ? hiddenCategories.delete(el.dataset.filterCategory) : hiddenCategories.add(el.dataset.filterCategory);
    renderTrainRows();
  });
  document.querySelectorAll('[data-filter-track]').forEach(el => el.onchange = () => {
    el.checked ? hiddenTracks.delete(el.dataset.filterTrack) : hiddenTracks.add(el.dataset.filterTrack);
    renderTrainRows();
    updateFilterGroupToggles();
  });
  document.querySelectorAll('[data-filter-category]').forEach(el => el.addEventListener('change', updateFilterGroupToggles));
  updateFilterGroupToggles();
}

// "Fjern alle valg" clears a group so one choice is quick to make (only freight
// trains on track 2, say); with nothing chosen it turns into "Velg alle".
const filterGroups = {
  categories: {selector: '[data-filter-category]', key: 'filterCategory', hidden: hiddenCategories},
  tracks: {selector: '[data-filter-track]', key: 'filterTrack', hidden: hiddenTracks},
};
function updateFilterGroupToggles() {
  for (const [name, group] of Object.entries(filterGroups)) {
    const inputs = [...document.querySelectorAll(group.selector)];
    const button = $(`filter-${name}-toggle`);
    button.hidden = !inputs.length;
    button.textContent = inputs.some(input => input.checked) ? 'Fjern alle valg' : 'Velg alle';
  }
}
for (const [name, group] of Object.entries(filterGroups)) {
  $(`filter-${name}-toggle`).addEventListener('click', () => {
    const inputs = [...document.querySelectorAll(group.selector)];
    const clear = inputs.some(input => input.checked);
    for (const input of inputs) clear ? group.hidden.add(input.dataset[group.key]) : group.hidden.delete(input.dataset[group.key]);
    renderFilterOptions();
    renderTrainRows();
  });
}

function resetFilters() {
  hiddenCategories.clear();
  hiddenTracks.clear();
  renderFilterOptions();
  renderTrainRows();
}

// silent: the board's own refresh. Shows as many trains as before and keeps
// the trains on screen where they are.
function applyTrainData(d, {silent=false}={}) {
  lastDataSignature = dataSignature(d);
  if (d.location_code) $('station-search').dataset.code = d.location_code;
  if (d.location) { $('station-search').value = d.location; syncSearchClear(); }
  if (activeLocationCode && d.location_code && activeLocationCode !== d.location_code) {
    hiddenCategories.clear();
    hiddenTracks.clear();
  }
  activeLocationCode = d.location_code || activeLocationCode;
  lastTrainItems = d.items || [];
  lastBoardFrom = $('from').value || '00:00';
  if (!silent) visibleRowCount = ROW_PAGE_SIZE;
  renderDataWarning(d);
  lastOperationalNotices = d.operational_notices || [];
  renderOperationalNotices();
  $('source').textContent = 'Oppdater';
  $('updated').textContent = formatSourceTime(d.source_time);
  boardRealtimeAt = d.realtime_at || null;
  renderFreshness();
  $('welcome').hidden = true;
  $('results').hidden = false;
  $('results').removeAttribute('aria-busy');
  $('train-loading').hidden = true;
  $('table-panel').hidden = false;
  if (silent) keepRowsInPlace(renderTrainRows);
  else renderTrainRows();
  updateNextDayButton();
}

// The first train row on screen, and where it stands. After the board is
// drawn again, the page is scrolled so it stands there again: trains that
// left above it do not pull it up, new ones do not push it down. A train that
// is gone is replaced by the next one that is still there.
function keepRowsInPlace(render) {
  const rows = [...$('rows').querySelectorAll('.train-row')];
  const tableTop = $('table-panel').getBoundingClientRect().top;
  const visible = rows.findIndex(row => row.getBoundingClientRect().bottom > 0);
  const anchors = tableTop < 0 && visible >= 0
    ? rows.slice(visible).map(row => ({id: row.dataset.id, top: row.getBoundingClientRect().top})) : [];
  const focusedId = document.activeElement?.classList?.contains('train-row') ? document.activeElement.dataset.id : null;
  render();
  const byId = id => [...$('rows').querySelectorAll('.train-row')].find(row => row.dataset.id === id);
  for (const anchor of anchors) {
    const row = byId(anchor.id);
    if (!row) continue;
    const shift = row.getBoundingClientRect().top - anchor.top;
    if (shift) window.scrollBy({top: shift, left: 0, behavior: 'instant'});
    break;
  }
  if (focusedId) byId(focusedId)?.focus({preventScroll: true});
}

async function loadRouteGraphs(requestId) {
  const locationCode=$('station-search').dataset.code || '';
  const locationName=$('station-search').value.trim() || locationCode;
  if(!locationCode) { $('route-graphs').hidden=true; return; }
  $('route-graphs').hidden=false;
  $('route-graphs-title').textContent=`Rutegrafer for ${locationName}`;
  $('route-graphs-description').textContent='Henter aktuelle strekninger …';
  $('route-graph-links').innerHTML='';
  try {
    const graphs=await routeGraphsForLocation(locationCode,$('date').value);
    if(requestId!==loadRequestId) return;
    if(!graphs.length) {
      $('route-graphs-description').textContent='Fant ingen rutegraf koblet til dette stedet.';
      return;
    }
    $('route-graphs-title').textContent=`${graphs.length===1?'Rutegraf':'Rutegrafer'} for ${locationName}`;
    $('route-graphs-description').textContent=graphs.length===1
      ? 'Åpnes hos Bane NOR i en ny fane.'
      : `${graphs.length} rutegrafer dekker valgt sted · åpnes hos Bane NOR i en ny fane.`;
    const links=graphs.map(graph=>
      `<a href="${esc(graph.url)}" target="_blank" rel="noopener noreferrer"><span>${esc(graph.name)}</span><small>Rutegraf ${esc(graph.line)}</small></a>`
    ).join('');
    $('route-graph-links').innerHTML=graphs.length>3
      ? `<details class="route-graph-picker"><summary><span class="route-graph-picker-copy"><strong>Velg rutegraf fra Bane NOR</strong><small>Åpnes i ny fane</small></span><span class="route-graph-count">${graphs.length}</span><span class="route-graph-chevron" aria-hidden="true"></span></summary><div class="route-graph-menu">${links}</div></details>`
      : links;
  } catch {
    if(requestId!==loadRequestId) return;
    $('route-graphs-description').textContent='Kunne ikke hente aktuelle rutegrafer.';
  }
}

// The board is shown when all of it is there. When today's takes more than
// three seconds, a button offers the trains with real-time data at once, with
// the timetable's and the graphs' trains fetched on in the background.
const OFFER_REALTIME_MS = 3000;
let boardFilling = false;
async function offerRealtimeFirst(query, requestId, whole) {
  if (query.date !== query.today) return;
  let done = false;
  whole.then(() => { done = true; }, () => { done = true; });
  try {
    const [d] = await Promise.all([queryTrains({...query, realtimeOnly: true}), new Promise(resolve => setTimeout(resolve, OFFER_REALTIME_MS))]);
    if (done || requestId !== loadRequestId || d.realtime_unavailable || !(d.items || []).length) return;
    $('realtime-first').hidden = false;
    $('realtime-first-btn').onclick = () => {
      if (requestId !== loadRequestId || boardFilling) return;
      $('realtime-first').hidden = true;
      boardFilling = true;
      applyTrainData(d);
    };
  } catch (_) {
    // The whole board is on its way.
  }
}
const graphsMissing = d => Boolean(d.graphs_failed || (d.graphs_expected > 0 && !d.graphs_loaded));
// The trains with real-time data are on screen, but the rest did not come.
function showFillError() {
  boardFilling = false;
  renderTrainRows();
  $('fill-error').hidden = false;
}
$('fill-retry').onclick = () => loadTrains();

async function loadTrains(allowModeFallback=true) {
  const requestId = ++loadRequestId;
  boardFilling = false;
  $('realtime-first').hidden = true;
  $('fill-error').hidden = true;
  if (autoFromNow && $('date').value === localDate(new Date())) {
    $('from').value = localTime(new Date());
    syncPickerButtons();
  }
  const locationName = $('station-search').value.trim();
  $('welcome').hidden = true;
  $('results').hidden = false;
  $('results').setAttribute('aria-busy','true');
  $('train-loading-location').textContent = locationName ? `Valgt sted: ${locationName}` : 'Valgt sted';
  $('train-loading').hidden = false;
  $('table-panel').hidden = true;
  $('next-day').hidden = true;
  $('show-more').hidden = true;
  $('data-warning').hidden = true;
  loadRouteGraphs(requestId);
  try {
    const query = currentTrainQuery(), whole = queryTrains(query);
    offerRealtimeFirst(query, requestId, whole);
    let d = await whole;
    if (requestId !== loadRequestId) return;
    if (allowModeFallback && boardMode !== 'both' && !boardModeManuallySelected && !(d.items || []).length) {
      const fallbackMode = boardMode === 'arrival' ? 'departure' : 'arrival';
      try {
        const fallback = await queryTrains({...currentTrainQuery(), eventType:fallbackMode});
        if (requestId !== loadRequestId) return;
        fallback.operational_notices = mergeOperationalNotices(d.operational_notices || [],fallback.operational_notices || []);
        if ((fallback.items || []).length) {
          boardMode = fallbackMode;
          updateBoardModeControls();
          d = fallback;
        }
      } catch (_) {
        // Behold den valgte, tomme visningen hvis alternativet ikke kan lastes.
      }
    }
    if (requestId !== loadRequestId) return;
    if (!boardFilling) { applyTrainData(d); return; }
    if (graphsMissing(d)) { showFillError(); return; }
    // Trains are on screen already: filled in as an automatic refresh is, so
    // no train moves away under a tap.
    pendingBoardData = {d, fromTime: null, requestId};
    applyWhenStill();
  } catch (e) {
    if (requestId !== loadRequestId) return;
    if (boardFilling) {
      showFillError();
      return;
    }
    $('welcome').hidden = true;
    $('results').hidden = false;
    $('results').removeAttribute('aria-busy');
    $('train-loading').hidden = true;
    $('table-panel').hidden = false;
    $('rows').innerHTML = `<tr><td colspan="7" class="empty error">${esc(e.message)}</td></tr>`;
  }
}
// Formation at the chosen station, from Bane NOR's Stop Monitoring. Only the
// summary shows until the button opens the wagons, so it takes one line.
const SERVICE_ICONS = {
  wheelchair: ['Rullestolplass', '<circle cx="11" cy="4" r="2"/><path d="M11 7v6h6l2 6M11 10h5M8 11a6 6 0 1 0 8 7"/>'],
  bicycle: ['Sykkel', '<circle cx="6" cy="16" r="4"/><circle cx="18" cy="16" r="4"/><path d="M6 16l4-8h5l3 8M10 8l2 8"/>'],
  restaurant: ['Kafé', '<path d="M5 9h11v5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5zM16 11h2a2 2 0 0 1 0 4h-2M8 3v3M12 3v3"/>'],
  quiet: ['Stillesone', '<path d="M4 10v4h4l5 4V6l-5 4zM17 9l5 6M22 9l-5 6"/>'],
  bed: ['Sovekupé', '<path d="M3 7v12M3 15h18v4M3 12h6a2 2 0 0 1 2 2v1M11 11h7a3 3 0 0 1 3 3v1"/>'],
};
const serviceIcon = key => `<svg viewBox="0 0 24 24" aria-hidden="true">${SERVICE_ICONS[key][1]}</svg>`;
let formationOpenFor = null;
// Formations looked up for trains the board has none for. A set stays the same
// for most of the way; a train without one is asked for again after a while.
const formations = new Map();
async function loadFormation(itemKey, detail, date) {
  const id = detail.journey_id, known = formations.get(id);
  if (known && (known.loading || Date.now() - known.at < (known.found ? 10 : 2) * 60000)) return;
  formations.set(id, {...known, loading: true});
  const found = await trainFormation(detail, date).catch(() => null);
  formations.set(id, {found: found || known?.found || null, at: Date.now()});
  if (found && $('detail').open && detailKey === itemKey) openDetail(itemKey, false, {silent: true});
}
// Route points without real-time data (blokkposter, and points that only the
// route graph knows): hidden when a train is opened, unless it was opened from
// such a point. The choice holds through Oppdater but is not remembered.
let plannedPointsChoice = null;
// The explanation under the route: closed until opened, and kept open through
// the automatic refresh.
let routeLegendOpen = false;
// Minutes late (negative when early), across midnight, as the clocks shown
// differ, as Balise counts: planned 17:40, expected 17:42 is 2 min late.
function minutesLate(planned, real) {
  const p = clockMinutes(planned), r = clockMinutes(real);
  if (p == null || r == null) return null;
  let d = r - p;
  if (d < -720) d += 1440;
  if (d > 720) d -= 1440;
  return d;
}
const lateBy = (stop, kind, real) => minutesLate(stop[`planned_${kind}`], real);
const lateSign = d => d > 0 ? `+${d}` : d < 0 ? `−${-d}` : '0';
// A point the train has passed without its own actual time (Bane NOR only
// confirmed a later one) is coloured by the time it was expected there.
// Togkart registers when the set came in at the first station: shown as when
// the train stood ready, green before its departure time and yellow after,
// and used for nothing else.
function setArrivalCell(stop) {
  return `<span class="rt-now" title="Toget sto klart ${esc(stop.set_arrival)}"><span class="${stop.set_arrival_late ? 'late' : 'ok'}">${esc(stop.set_arrival)}</span></span>`;
}

function routeTableCell(stop, kind, passed) {
  const planned = stop[`planned_${kind}`], actual = stop[`actual_${kind}`], real = actual || stop[`expected_${kind}`];
  if (!planned && !real) return '';
  // Passed, but never registered there (Seimsgrend: Togkart has only the
  // plan): the planned time is not a time the train came, so it is not green.
  if (passed && !real) return `<span class="rt-now"><span class="rt-unreg">${esc(planned)}</span></span>`;
  const d = lateBy(stop, kind, real);
  const shown = real || planned;
  if (!actual && !d) return `<span class="rt-now"><span class="${passed ? 'ok' : 'rt-exp'}">${esc(shown)}</span></span>`;
  const tone = d >= 1 ? 'late' : 'ok';
  return `${d ? `<s>${esc(planned)}</s>` : ''}<span class="rt-now"><span class="${actual || passed ? tone : 'rt-exp'}">${esc(shown)}</span>${d ? `<span class="rt-delay ${tone}">${lateSign(d)}</span>` : ''}</span>`;
}
// How late the train was where it was registered: arrival first, else departure.
function stopDelay(stop) {
  // A train passing through shows only the time it passed, its departure.
  // A cancelled arrival or departure is not late, whatever is registered.
  if (stop.arrival_cancelled) return stop.planned_departure && !stop.departure_cancelled ? lateBy(stop, 'departure', stop.actual_departure || stop.expected_departure) : null;
  if (stop.departure_cancelled) return stop.planned_arrival ? lateBy(stop, 'arrival', stop.actual_arrival || stop.expected_arrival) : null;
  if (stop.passing && stop.actual_departure) return lateBy(stop, 'departure', stop.actual_departure);
  if (stop.actual_arrival) return lateBy(stop, 'arrival', stop.actual_arrival);
  if (stop.actual_departure) return lateBy(stop, 'departure', stop.actual_departure);
  if (stop.planned_arrival && stop.expected_arrival) return lateBy(stop, 'arrival', stop.expected_arrival);
  if (stop.planned_departure && stop.expected_departure) return lateBy(stop, 'departure', stop.expected_departure);
  return minutesLate(stop.planned_arrival || stop.planned_departure || stop.planned,
    stop.actual || stop.expected_arrival || stop.expected_departure || stop.expected);
}
// Stretches of the route that are cancelled, by their first and last stop. A
// stop where only the departure is cancelled starts one, and a stop where only
// the arrival is cancelled ends it: 1178 is cancelled from Oslo S.
function cancelledStretches(route) {
  const out = [];
  let open = null;
  route.forEach((stop, i) => {
    const cancelled = stop.status === 'Innstilt';
    if (open && (cancelled || stop.arrival_cancelled)) { open.end = i; open.to = stop.name; }
    if (open && !cancelled) open = null;
    if (!open && (cancelled || (stop.departure_cancelled && i < route.length - 1))) out.push(open = {start: i, end: i, from: stop.name, to: stop.name});
  });
  return out;
}
// Bane NOR can register a train where its arrival or departure is cancelled:
// the set runs on without being the train in the timetable. The route says
// «Innstilt» there, and what was registered stands on a line of its own.
function cancelledMovement(stop) {
  if (stop.passing) return '';
  const whole = stop.status === 'Innstilt', name = stop.name;
  const arrived = (whole || stop.arrival_cancelled) && stop.planned_arrival ? stop.actual_arrival : '';
  const left = (whole || stop.departure_cancelled) && stop.planned_departure ? stop.actual_departure : '';
  if (!arrived && !left) return '';
  const what = whole ? 'Stoppet er innstilt' : left ? `Avgangen ${stop.planned_departure} er innstilt` : `Ankomsten ${stop.planned_arrival} er innstilt`;
  const seen = [arrived ? `inn på ${name} ${arrived}` : '', left ? `ut fra ${name} ${left}` : ''].filter(Boolean).join(' og ');
  return `${what}, men toget er registrert ${seen}.`;
}
// isPlannedOnly: the points the switch hides. withoutLiveData: every point
// without real-time data, also the one the train was opened from, which is
// never hidden but still shows only its planned time.
// A train over midnight (from the route graphs) says which day, where the day changes.
function routeDayLabel(route, i) {
  const day = route[i].planned_date;
  if (!day || (i > 0 && route[i - 1].planned_date === day)) return '';
  const date = new Date(`${day}T12:00:00Z`);
  return `<small class="rt-day">${esc(Number.isNaN(date.getTime()) ? day : noticeDateFmt.format(date))}</small>`;
}
// When a graph train leaves a point, and when it comes to it. They differ
// only where it stands (10 min at Trondheim S).
const graphStopTime = stop => stop.planned_departure || stop.planned_arrival || stop.planned || '';
const graphArrivalTime = stop => stop.planned_arrival || stop.planned || stop.planned_departure || '';
const graphDwell = stop => {
  const arrival = graphArrivalTime(stop), departure = graphStopTime(stop);
  if (!arrival || !departure || arrival === departure) return null;
  const minutes = clockMinutesBetween(arrival, departure);
  return minutes ? {arrival, departure, minutes} : null;
};
// Minutes from one clock time to the next, over midnight too.
function clockMinutesBetween(from, to) {
  const a = clockMinutes(from), b = clockMinutes(to);
  return a == null || b == null ? null : (b - a + 24 * 60) % (24 * 60);
}
// From leaving the first point to coming to the last, the day included.
function graphMinutesBetween(from, to) {
  const at = (stop, clock) => clockMinutes(clock) == null ? NaN : (stop.planned_date ? Date.parse(`${stop.planned_date}T00:00:00Z`) / 60000 : 0) + clockMinutes(clock);
  let minutes = at(to, graphArrivalTime(to)) - at(from, graphStopTime(from));
  if (Number.isFinite(minutes) && minutes < 0 && !(from.planned_date && to.planned_date)) minutes += 24 * 60;
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : null;
}
const graphTimeText = stop => {
  const dwell = graphDwell(stop);
  return dwell ? `${dwell.arrival}–${dwell.departure}` : graphStopTime(stop);
};
const durationText = minutes => minutes == null ? '' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} t${minutes % 60 ? ` ${minutes % 60} min` : ''}`;

// A train only the route graphs know of: one planned time per point, no
// real-time data, no tracks, and the graphs do not say where it stops. So the
// route is one plain list of planned times, every point drawn the same.
function graphRouteHtml(route) {
  if (!route.length) return '<div id="route" class="route-table graph-route"><p class="muted">Ingen rutepunkter tilgjengelig.</p></div>';
  const stretches = cancelledStretches(route);
  const note = stretches.length === 1 && stretches[0].start === 0 && stretches[0].end === route.length - 1
    ? 'Innstilt på hele strekningen ifølge rutegrafen'
    : stretches.map(c => c.from === c.to ? `Innstilt ved ${c.from}` : `Innstilt fra ${c.from} til ${c.to}`).join(' · ');
  const rows = route.map((stop, i) => {
    const cancelled = stop.status === 'Innstilt';
    const tone = cancelled ? 'cancelled' : 'ahead', next = route[i + 1]?.status === 'Innstilt' ? 'cancelled' : 'ahead';
    const cls = ['rt-row', 'ahead', 'stops', cancelled ? 'cancelled' : '', stop.selected ? 'selected' : '',
      i === 0 ? 'first' : '', i === route.length - 1 ? 'last' : ''].filter(Boolean).join(' ');
    const dwell = graphDwell(stop), untimed = !graphStopTime(stop);
    return `<div class="${cls}${dwell ? ' dwell' : ''}${untimed ? ' untimed' : ''}"><div class="rt-c rt-line in-${tone} out-${next} dot-${tone}"><i></i></div><div class="rt-c rt-name"><strong>${esc(stop.name)}</strong>${dwell && !cancelled ? `<small class="rt-dwell">Står ${dwell.minutes} min</small>` : ''}${routeDayLabel(route, i)}</div>${cancelled ? '<div class="rt-c rt-cancelled rt-gt">Innstilt</div>' : `<div class="rt-c rt-t rt-gt">${esc(graphTimeText(stop))}</div>`}</div>`;
  }).join('');
  return `${note ? `<p class="rt-cancel-note">${esc(note)}</p>` : ''}<div id="route" class="route-table graph-route"><div class="rt-h"></div><div class="rt-h">Sted</div><div class="rt-h">Planlagt</div>${rows}</div>
    <p class="muted graph-route-foot">Tidene er de toget er tegnet inn med i rutegrafen. Rutegrafen viser ikke hvor toget stopper.</p>`;
}

// plannedStop: a station the train stops at with only the plan shown (Reitan
// between Røros and Støren). It has «Planlagt» over the times but looks like
// any other stop: the small grey italic is for points it does not stop at.
function routeTableHtml(route, {isPlannedOnly, withoutLiveData = isPlannedOnly, lastSeen, showPlanned, plannedStop = () => false}) {
  if (!route.length) return '<div id="route" class="route-table"><p class="muted">Ingen rutepunkter tilgjengelig.</p></div>';
  const done = stop => stop.state === 'recorded' || stop.state === 'current';
  // Where the train stands now (Kom til Hamar), it has not left yet: the
  // departure gets its colour once it is registered or the train is seen further on.
  // A point it passes has one event: registered there, it has gone by (Disenå).
  const departed = stop => stop.state === 'recorded' || Boolean(stop.actual_departure) || (stop.passing && done(stop));
  const live = stop => !withoutLiveData(stop);
  // A point without real-time data takes the colour of the next point that has it.
  const tone = i => {
    const stop = route[i];
    if (stop.status === 'Innstilt') return 'cancelled';
    if (!done(stop)) return 'ahead';
    const ref = live(stop) ? stop : route.slice(i + 1).find(live) || stop;
    return (stopDelay(ref) ?? 0) >= 1 ? 'late' : 'ok';
  };
  const tones = route.map((_, i) => tone(i));
  const liveIdx = route.map((stop, i) => live(stop) ? i : -1).filter(i => i >= 0);
  const stretches = cancelledStretches(route);
  const note = stretches.length === 1 && stretches[0].start === 0 && stretches[0].end === route.length - 1
    ? 'Innstilt på hele strekningen'
    : stretches.map(c => c.from === c.to ? `Innstilt ved ${c.from}` : `Innstilt fra ${c.from} til ${c.to}`).join(' · ');
  const dayLabel = i => routeDayLabel(route, i);
  const cancelledCell = planned => planned ? `<s>${esc(planned)}</s><span class="rt-now"><span class="rt-off">Innstilt</span></span>` : '';
  const rows = route.map((stop, i) => {
    const planOnly = withoutLiveData(stop), cancelled = stop.status === 'Innstilt';
    const arrivalOnlyEcho = stop.passing && stop.planned_arrival && stop.planned_arrival === stop.planned_departure;
    const split = stop.planned_arrival || stop.planned_departure || stop.expected_arrival || stop.expected_departure;
    let times;
    if (cancelled) times = '<div class="rt-c rt-cancelled">Innstilt</div>';
    else if (planOnly) {
      // Only the plan: «Planlagt» above the time, where a delayed row has its
      // planned time; greyed once the train has gone by.
      const cell = t => t ? `<small class="rt-plan">Planlagt</small><span class="rt-now"><span class="${done(stop) ? 'rt-unreg' : 'rt-exp'}">${esc(t)}</span></span>` : '';
      const arrival = stop.planned_arrival && stop.planned_arrival !== stop.planned_departure ? stop.planned_arrival : '';
      times = `<div class="rt-c rt-t">${cell(arrival)}</div><div class="rt-c rt-t">${cell(stop.planned_departure || (arrival ? '' : stop.planned_arrival || stop.planned || ''))}</div>`;
    } else if (!split) {
      const t = stop.actual || stop.expected || stop.planned || '';
      times = `<div class="rt-c rt-t"></div><div class="rt-c rt-t">${t ? `<span class="rt-now"><span class="rt-exp">${esc(t)}</span></span>` : ''}</div>`;
    } else times = `<div class="rt-c rt-t">${stop.arrival_cancelled ? cancelledCell(stop.planned_arrival) : arrivalOnlyEcho ? '' : stop.set_arrival ? setArrivalCell(stop) : routeTableCell(stop, 'arrival', done(stop))}</div><div class="rt-c rt-t">${stop.departure_cancelled ? cancelledCell(stop.planned_departure) : routeTableCell(stop, 'departure', departed(stop))}</div>`;
    const cls = ['rt-row', done(stop) ? 'done' : 'ahead', stop.state === 'current' ? 'current' : '', stop.passing ? 'passing' : 'stops',
      isPlannedOnly(stop) ? 'route-planned-only' : '', planOnly ? (plannedStop(stop) ? 'planned-stop' : 'no-live') : '', stop.estimated && !planOnly ? 'estimated' : '', cancelled ? 'cancelled' : '', stop.selected ? 'selected' : '',
      i === 0 ? 'first' : '', i === route.length - 1 ? 'last' : '',
      i === liveIdx[0] ? 'first-live' : '', i === liveIdx.at(-1) ? 'last-live' : ''].filter(Boolean).join(' ');
    // Into this point the line has this point's colour; out of it, the next one's.
    const into = `in-${tones[i]}`, out = `out-${tones[i + 1] || 'ahead'}`;
    const nextLive = route.slice(i + 1).findIndex(live);
    const outLive = `outlive-${nextLive < 0 ? 'ahead' : tones[i + 1 + nextLive]}`;
    let html = `<div class="${cls}"><div class="rt-c rt-line ${into} ${out} ${outLive} dot-${tones[i]}"><i></i></div><div class="rt-c rt-name"${stop === lastSeen ? ' id="route-last-seen"' : ''}><strong>${esc(stop.name)}</strong>${dayLabel(i)}</div>${times}<div class="rt-c rt-track">${cancelled ? '' : esc(stop.platform || '')}</div></div>`;
    if (stop === lastSeen && !cancelled) {
      const departed = Boolean(stop.actual_departure) && !stop.departure_cancelled;
      const d = departed ? lateBy(stop, 'departure', stop.actual_departure) : stop.arrival_cancelled ? null : lateBy(stop, 'arrival', stop.actual_arrival);
      // «Kjørte fra Lillestrøm 1 min forsinket», «Kom til Oslo lufthavn i rute»,
      // «Kom fram til Steinkjer 3 min før tiden».
      const where = i === route.length - 1 ? 'Kom fram til' : stop.passing ? 'Passerte' : departed ? 'Kjørte fra' : 'Kom til';
      const how = d == null ? '' : d >= 1 ? ` ${d} min forsinket` : d <= -1 ? ` ${-d} min før tiden` : ' i rute';
      html += `<div class="rt-position">${where} ${esc(stop.name)}${how}</div>`;
    }
    const movement = cancelledMovement(stop);
    if (movement) html += `<div class="rt-movement">${esc(movement)}</div>`;
    return html;
  }).join('');
  // A long track (D01, 12A) gets a wider track column; otherwise it stays slim.
  const longTracks = route.some(stop => stop.status !== 'Innstilt' && String(stop.platform || '').trim().length > 2);
  return `${note ? `<p class="rt-cancel-note">${esc(note)}</p>` : ''}<div id="route" class="route-table${showPlanned ? ' show-planned' : ''}${longTracks ? ' long-tracks' : ''}"><div class="rt-h"></div><div class="rt-h">Sted</div><div class="rt-h">Ank.</div><div class="rt-h">Avg.</div><div class="rt-h rt-track">Spor</div>${rows}</div>
    ${routeLegendHtml()}`;
}
// What the dots, colours and numbers in the route mean: a button that opens it.
function routeLegendHtml() {
  const row = (symbol, text) => `<span class="rt-legend-symbol" aria-hidden="true">${symbol}</span><span>${text}</span>`;
  return `<details id="route-legend" class="rt-legend"${routeLegendOpen ? ' open' : ''}>
    <summary>Forklaring<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg></summary>
    <div class="rt-legend-grid">
      ${row('<i class="lg-dot stop done"></i>', '<strong>Stopp</strong> – fylt når toget har vært der')}
      ${row('<i class="lg-dot stop"></i>', '<strong>Stopp</strong> som toget ikke har kommet til ennå')}
      ${row('<i class="lg-dot pass"></i>', '<strong>Passering</strong> – kjører gjennom uten å stoppe <em>(kursiv)</em>')}
      ${row('<i class="lg-dot plan"></i>', '<strong>Uten sanntidsdata</strong> – bare planlagt tid')}
      ${row('<i class="lg-dot current"></i>', '<strong>Sist registrert</strong> – der toget sist ble meldt')}
      <span class="rt-legend-sep"></span>
      ${row('<i class="lg-bar ok"></i>', '<strong>I rute</strong>')}
      ${row('<i class="lg-bar late"></i>', '<strong>Forsinket</strong> – minst ett helt minutt')}
      ${row('<i class="lg-bar cancelled"></i>', '<strong>Innstilt</strong>')}
      <span class="rt-legend-sep"></span>
      ${row('<b class="lg-num">+2</b>', 'Minutter forsinket, eller <strong>−1</strong> før tiden. Overstreket tid er planlagt tid.')}
      ${row('', '<strong>Grå tid</strong> der toget har vært: ikke registrert der, bare planlagt tid.')}
    </div>
  </details>`;
}
// How wide each kind of vehicle is drawn, against a wagon; also each set's share of the row.
const CAR_WIDTH = {wagon: 1, engine: 0.8, power: 0.35};
function formationHtml(formation, open) {
  const parts = formation?.parts || [];
  if (!parts.some(part => part.cars.some(car => car.kind === 'wagon'))) return '';
  // A multiple unit is a set of its own; engine-hauled wagons stand together.
  const groups = [];
  for (const part of parts) {
    const last = groups.at(-1);
    if (!part.set && last && !last.set) last.cars.push(...part.cars);
    else groups.push({ set: part.set || null, cars: [...part.cars] });
  }
  const used = new Set();
  let closed = 0;
  const car = c => {
    if (c.kind === 'engine') return '<div class="formation-car engine" title="Lok"><span class="formation-number">Lok</span></div>';
    if (c.kind === 'power') return '<div class="formation-car power" title="Kraftenhet"><span class="sr-only">Kraftenhet</span></div>';
    const services = Object.keys(SERVICE_ICONS).filter(key => c.services.includes(key));
    services.forEach(key => used.add(key));
    if (c.closed) closed++;
    const title = [c.number ? `Vogn ${c.number}` : 'Vogn', c.type, c.closed ? 'stengt' : '', ...services.map(key => SERVICE_ICONS[key][0].toLowerCase())].filter(Boolean).join(' · ');
    return `<div class="formation-car${c.closed ? ' closed' : ''}" title="${esc(title)}"><span class="formation-number">${esc(c.number)}</span>${services.length ? `<span class="formation-icons">${services.map(serviceIcon).join('')}</span>` : ''}</div>`;
  };
  const sets = groups.map(group => `<div class="formation-set" data-cars="${group.cars.reduce((sum, c) => sum + (CAR_WIDTH[c.kind] ?? 1), 0)}"><div class="formation-cars">${group.cars.map(car).join('')}</div>${group.set ? `<div class="formation-set-label">${esc(group.set)}</div>` : ''}</div>`)
    .join('<div class="formation-coupler" aria-hidden="true"><i></i></div>');
  const legend = [...[...used].map(key => `<span>${serviceIcon(key)}${SERVICE_ICONS[key][0]}</span>`),
    closed ? `<span><i class="formation-closed-swatch"></i>${closed} ${closed === 1 ? 'vogn' : 'vogner'} stengt</span>` : ''].filter(Boolean).join('');
  return `<div class="formation">
    <button id="formation-toggle" class="formation-toggle" type="button" aria-expanded="${open}" aria-controls="formation-detail"><span class="formation-toggle-summary">${esc(formationSummary(formation))}</span> <b>· <span class="formation-toggle-text">${open ? 'Skjul vogner' : 'Vis vogner'}</span></b><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
    <div id="formation-detail" class="formation-detail"${open ? '' : ' hidden'}><div class="formation-direction">Kjøreretning ikke oppgitt</div><div class="formation-sets">${sets}</div>${legend ? `<div class="formation-legend">${legend}</div>` : ''}</div>
  </div>`;
}

// The train view of a train only the route graphs know of.
function graphDetailHtml(x, {route, lineNo, sourceLinks}) {
  const first = route[0], last = route.at(-1), selected = route.find(stop => stop.selected);
  const fullyCancelled = route.length > 0 && route.every(stop => stop.status === 'Innstilt');
  const cell = (label, stop, time, sub = '', cls = '') => stop ? `<div${cls ? ` class="${cls}"` : ''}><span>${esc(label)}</span><strong>${esc(stop.name)} <span class="detail-at">${esc(time)}</span></strong>${sub ? `<small class="detail-sub">${esc(sub)}</small>` : ''}</div>` : '';
  const duration = first && last && first !== last ? durationText(graphMinutesBetween(first, last)) : '';
  const here = selected && selected !== first && selected !== last && graphStopTime(selected) ? selected : null;
  // A work train without fixed times along the way (55219 Røros–Tynset): the
  // graphs give a time only where it is drawn, the stations between are shown
  // without times.
  const untimed = route.some(stop => !graphStopTime(stop));
  const guess = graphTrainGuess({...x, graph_only: true}, {untimed, codes: route.map(stop => stop.code)});
  // Opened from a station it passes without a time: the times around it.
  const passing = selected && !graphStopTime(selected) ? (() => {
    const at = route.indexOf(selected);
    const before = route.slice(0, at).reverse().find(graphStopTime), after = route.slice(at + 1).find(graphStopTime);
    return before && after ? `Mellom ${graphStopTime(before)} og ${graphArrivalTime(after)}` : '';
  })() : '';
  return `
      <div class="detail-head"><div><div class="kicker">Rutegraftog${guess ? ` · ${esc(guess.label)}` : ''}</div><h2>Tog ${esc(x.train_no)}</h2>${x.origin || x.destination ? `<p>${lineNo ? `<span class="detail-line">${esc(lineNo)}</span>` : ''}${esc(x.origin)} → ${esc(x.destination)}</p>` : ''}</div><button id="detail-refresh" class="detail-refresh" type="button">Oppdater</button></div>
      <p class="graph-train-note">${fullyCancelled ? 'Toget er innstilt ifølge rutegrafen hos Bane NOR.' : untimed
        ? 'Toget står bare i rutegrafen hos Bane NOR, og vi har ingen sanntidsdata for det. Det er et mulig arbeidstog uten faste tider hele veien: rutegrafen viser bare tidene som står i ruta. Stasjonene uten tid ligger på veien imellom, men når toget er der, er ikke fastsatt.'
        : 'Toget står bare i rutegrafen hos Bane NOR, og vi har ingen sanntidsdata for det. Alle tider er planlagte og kan avvike fra når toget faktisk kjører.'}${guess?.note ? ` ${esc(guess.note)}` : ''}</p>
      <div class="detail-grid graph-detail-grid">
        ${cell('Avgang', first, graphStopTime(first))}
        ${first !== last ? cell('Ankomst', last, graphArrivalTime(last), duration ? `Kjøretid ${duration}` : '') : ''}
        ${here ? cell('Ved valgt punkt', here, graphTimeText(here), graphDwell(here) ? `Står ${graphDwell(here).minutes} min` : '', 'graph-here') : ''}
        ${passing ? cell('Ved valgt punkt', selected, '', `${passing}, tid ikke fastsatt`, 'graph-here') : ''}
      </div>
      ${sourceLinks}
      <div class="route-head"><h3>Rute</h3><span class="graph-route-count">${route.length} punkter</span></div>
      <div id="route-view">${graphRouteHtml(route)}</div>`;
}

// The open train view refreshes itself this often while the page is visible.
// Bane NOR's data is cached for 20 s (Togkart) and 30 s (SIRI ET), so a
// shorter interval would only show the same data again.
const DETAIL_REFRESH_MS = 10000;
let detailKey = null, detailRequest = 0, detailInFlight = 0, detailHtml = '', detailLoadedAt = 0;

// silent: an automatic refresh. It keeps what is on screen, scroll position
// and focus included, and only swaps the content when something changed.
async function openDetail(itemKey, force=false, {silent=false}={}) {
  const dialog = $('detail');
  if (silent && (!dialog.open || detailKey !== itemKey)) return;
  const request = ++detailRequest;
  if (!silent) {
    if (detailKey !== itemKey || !dialog.open) routeLegendOpen = false;
    detailKey = itemKey;
    detailHtml = '';
    $('detail-content').innerHTML = '<div class="detail-loading"><span class="spinner"></span> Henter togrute …</div>';
  }
  if (!dialog.open) { plannedPointsChoice = null; dialog.showModal(); updateClosePill(); }
  detailInFlight++;
  try {
    const item = lastTrainItems.find(x => trainItemKey(x) === itemKey) || searchedTrains.get(itemKey) || null;
    const journeyId = item?.journey_id || itemKey;
    // A searched train is shown from the place in the field only if it stops there.
    const searched = Boolean(item && 'search_location' in item);
    const locationCode = searched ? item.search_location : ($('station-search').dataset.code || '');
    const date = searched ? item.date : $('date').value;
    const x = await trainDetail({
      journeyId,
      date,
      locationCode,
      locationName: locationCode ? $('station-search').value.trim() : '',
      today: localDate(new Date()),
      item,
      force,
    });
    if (!x) throw new Error('Toget finnes ikke lenger i datasettet');
    // A graph-only train is named by its whole route. When the board could not
    // look it up, the train view knows better: the board follows it.
    if (item?.graph_only && x.origin && x.destination && (x.origin !== item.origin || x.destination !== item.destination)) {
      for (const other of lastTrainItems.filter(other => other.journey_id === item.journey_id)) Object.assign(other, {origin: x.origin, destination: x.destination});
      renderTrainRows();
    }
    if (shouldApplyGraphCancellationDetail(item)) {
      Object.assign(x,markGraphCancelledDetail(x),{source_url:item.graph_url || x.source_url});
    }
    // The board calls a train «Forsinket» once its expected time has passed with
    // nothing registered (4903 stuck at Saggrenda); the train view says the same.
    if (/Forsinket/.test(String(item?.status || '')) && /^(I rute|Planlagt)$/.test(String(x.status || ''))) x.status = item.status;
    // When the train was last registered: the time at the stop it was last seen at.
    const lastSeen = (x.route || []).findLast(stop => stop.state === 'current') || (x.route || []).findLast(stop => stop.state === 'recorded');
    const lastSeenAt = lastSeen && lastSeen.name === x.current_location ? (lastSeen.actual_departure || lastSeen.actual_arrival || lastSeen.actual || '') : '';
    // Registered where it is cancelled (1178 at Stabekk): say so beside it.
    const seenCancelled = !lastSeenAt ? '' : lastSeen.status === 'Innstilt' ? 'stoppet' :
      lastSeen.actual_departure ? (lastSeen.departure_cancelled ? 'avgangen' : '') : lastSeen.arrival_cancelled ? 'ankomsten' : '';
    // A train cancelled on its whole route will not be registered anywhere.
    const fullyCancelled = (x.route || []).length > 1 && x.route.every(stop => stop.status === 'Innstilt');
    const blockposts = await blockpostCodes();
    // Togkart has times only where it detects the train. Elsewhere on a
    // running train (Seimsgrend, Dale for 5511) there is only the plan: such a
    // point is without real-time data too. The ends always show.
    const route = x.route || [];
    const timed = stop => Boolean(stop.actual_arrival || stop.actual_departure || stop.expected_arrival || stop.expected_departure || stop.actual || stop.expected);
    // Only points behind the last place the train was registered: a stop
    // ahead often has no forecast (300 towards Hamar, with a forecast for
    // Eidsvoll only), and that is no lack of real-time data.
    const lastRegistered = route.findLastIndex(stop => Boolean(stop.actual_arrival || stop.actual_departure || stop.actual));
    const untimed = new Set(route.filter((stop, i) => i > 0 && i < lastRegistered && stop.status !== 'Innstilt' && !timed(stop)));
    const withoutLiveData = stop => Boolean(stop.graph_passing) || blockposts.has(stop.code) || untimed.has(stop);
    const isPlannedOnly = stop => withoutLiveData(stop) && !stop.selected;
    // A train only the graphs know of has no real-time data anywhere: all its
    // points show, and there is no switch.
    const graphTrain = Boolean(x.graph_only);
    const plannedCount = graphTrain ? 0 : (x.route || []).filter(isPlannedOnly).length;
    // The place whose board the train was opened from decides: on from a
    // block post or a point only the graphs have, off from a station with
    // real-time data. Each time a train is opened; the choice holds while it
    // is open (it refreshes itself), no longer.
    const fromPlannedPoint = blockposts.has(locationCode) || (x.route || []).some(stop => stop.selected && (stop.graph_passing || blockposts.has(stop.code)));
    if (plannedPointsChoice?.key !== itemKey) plannedPointsChoice = {key: itemKey, on: fromPlannedPoint};
    const showPlanned = graphTrain || plannedPointsChoice.on;
    // Stations on a stretch where Bane NOR seldom registers trains: never
    // hidden, and the route says why. They show the plan, or Bane NOR's own
    // forecast or registration when there is one.
    const onStretch = stop => Boolean(noRegistrationStretch(stop.code));
    const unregistered = stop => onStretch(stop) && !(stop.actual_arrival || stop.actual_departure || stop.actual);
    const shownPlanned = stop => withoutLiveData(stop) || (onStretch(stop) && !timed(stop));
    const plannedStop = stop => onStretch(stop) && !stop.passing && !withoutLiveData(stop);
    const stretches = [...new Set(route.filter(unregistered).map(stop => noRegistrationStretch(stop.code)))];
    // Only the end the train comes to after the stretch: Støren for a train
    // to Trondheim, Røros for one to Hamar. A train that ends there (416 at
    // Røros) has no more real-time data: only its arrival.
    const resumesFor = stretch => {
      const last = route.findLastIndex(stop => stretch.codes.includes(stop.code));
      const end = stretch.ends.find(item => route.slice(last + 1).some(stop => stop.code === item.code));
      if (!end) return stretch.resumes;
      const endsThere = route.at(-1)?.code === end.code && (!x.destination || [end.name, end.code].includes(x.destination));
      return endsThere ? `Vi får ankomsttiden når toget kommer fram til ${end.name}.` : `Toget får sanntidsdata igjen fra ${end.name}.`;
    };
    // Late where it left the stretch's end, or stands there: it may be late on the stretch.
    const warningFor = stretch => {
      const w = route.find(stop => stretch.codes.includes(stop.code) && stop.delay_warning?.minutes)?.delay_warning;
      if (!w) return '';
      if (w.kind === 'standing') return `Toget står fortsatt på ${w.name}, ${w.minutes} min etter tiden: mulig forsinkelse på strekningen.`;
      if (w.kind === 'forecast') return `Bane NOR venter toget ${w.minutes} min forsinket på ${w.name}: mulig forsinkelse videre på strekningen.`;
      const end = stretch.ends.find(item => item.name === w.name || item.code === w.name);
      return end ? `Toget gikk fra ${end.name} ${w.minutes} min etter tiden: mulig forsinkelse på strekningen.`
        : `Toget var ${w.minutes} min forsinket på ${w.name}: mulig forsinkelse på strekningen.`;
    };
    const stretchNote = stretches.map(stretch => `<p class="planned-note stretch-note">Bane NOR har som regel ikke sanntidsdata mellom ${esc(stretch.from)} og ${esc(stretch.to)}. Vi viser det Bane NOR har: planlagte tider, prognoser og registreringer når de finnes. ${esc(resumesFor(stretch))}${warningFor(stretch) ? ` ${esc(warningFor(stretch))}` : ''}</p>`).join('');
    // Standing at a station past its time, or Bane NOR's forecast marked
    // inaccurate.
    const haltNote = x.halted
      ? `<p class="rt-cancel-note halt-note">Toget har stoppet på ${esc(x.halted.name)}. Det kom ${esc(x.halted.arrived)} og skulle gått ${esc(x.halted.departure)}, og står der fortsatt. Tidene videre er beregnet ut fra hvor lenge det har stått, og blir senere jo lenger det står.</p>`
      : x.silent
      ? `<p class="rt-cancel-note halt-note">Toget er ikke registrert siden ${esc(x.silent.name)} ${esc(x.silent.at)}. Det skulle vært på ${esc(x.silent.next)} ${esc(x.silent.planned)}. Tidene videre er ikke oppdatert og kan være feil.</p>`
      : x.likely_arrival
      ? `<p class="planned-note halt-note">Toget kom trolig til ${esc(x.likely_arrival.name)} ca. ${esc(x.likely_arrival.at)}. Bane NOR har ikke registrert ankomsten, så tiden er den siste prognosen.</p>`
      : x.uncertain_forecast ? '<p class="planned-note halt-note">Bane NOR melder at prognosen for toget er usikker.</p>' : '';
    const routeView = (x.route || []).length ? haltNote + stretchNote + routeTableHtml(x.route, {isPlannedOnly, withoutLiveData: shownPlanned, lastSeen, showPlanned, plannedStop}) : '<div id="route"><p class="muted">Ingen rutepunkter tilgjengelig.</p></div>';
    let graphLinks=[];
    try { graphLinks=await trainGraphsForJourney(locationCode,date,x.route || []); } catch {}
    const sourceUrl=x.source_url || item?.graph_url;
    if(sourceUrl) {
      const sourceLine=Number(new URL(sourceUrl).searchParams.get('selectLine'));
      const known=graphLinks.find(link=>link.line===sourceLine);
      graphLinks=[{line:sourceLine,name:known?.name || dailyGraphName(sourceLine),url:sourceUrl},...graphLinks.filter(link=>link.url!==sourceUrl)];
    }
    const sourceLinks=graphLinks.length ? `<div class="detail-source-links"><span>Rutegraf hos Bane NOR</span>${graphLinks.map(link=>
      `<a class="detail-source-link" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer"><span class="detail-source-name">${esc(link.name)}</span> <span aria-hidden="true">↗</span></a>`
    ).join('')}</div>` : '';
    // The line (R12, L1, FLY2 …) as a small sign in front of the route, as on the board.
    const lineNo = [x.line, item?.line].find(line => line && line !== '-' && !/^graf\b/i.test(String(line))) || '';
    // A newer request, a closed view or another train: this answer is no longer wanted.
    if (request !== detailRequest || !dialog.open || detailKey !== itemKey) return;
    detailLoadedAt = Date.now();
    let html = `
      <div class="detail-head"><div><div class="kicker">${esc(filterCategory(x))}</div><h2>Tog ${esc(x.train_no)}</h2>${x.origin || x.destination ? `<p>${lineNo ? `<span class="detail-line">${esc(lineNo)}</span>` : ''}${esc(x.origin)} → ${esc(x.destination)}</p>` : ''}</div><button id="detail-refresh" class="detail-refresh" type="button">Oppdater</button></div>
      ${formationHtml(item?.formation || formations.get(x.journey_id)?.found, formationOpenFor === itemKey)}
      <div class="detail-grid">
        ${x.operator ? `<div><span>Operatør</span><strong>${esc(x.operator)}</strong></div>` : ''}
        <div><span>Status<span class="detail-long"> ved valgt punkt</span></span><strong>${esc(statusText(x))}</strong>${delayWarned(x) ? `<small class="detail-sub">${esc(warningSentence(x.delay_warning))}</small>` : x.delay_source ? `<small class="detail-sub">${esc(delaySourceSentence(x.delay_source))}</small>` : ''}</div>
        ${x.passing ? '<div class="detail-stop"><span>Stopper<span class="detail-long"> ved valgt punkt</span></span><strong>Nei<span class="detail-long"> – passerer uten stopp</span></strong></div>' : ''}
        ${fullyCancelled ? '' : `<div${lastSeen ? ' class="detail-seen"' : ''}><div><span>Sist registrert</span><strong>${esc(x.current_location)}${lastSeenAt ? ` <span class="detail-at">${esc(lastSeenAt)}</span>` : ''}</strong>${seenCancelled ? `<small class="detail-sub">Registrert selv om ${seenCancelled} er innstilt</small>` : ''}</div>${lastSeen ? '<button type="button" class="seen-pill" id="seen-pill">Vis i ruten <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg></button>' : ''}</div>`}
      </div>
      ${x.limited ? '<p class="muted detail-limited">Bane NOR har ikke publisert hele ruten for dette toget. Viser det som er kjent fra valgt sted.</p>' : ''}
      ${sourceLinks}
      <div class="route-head"><h3>Rute</h3><div class="route-switches">${plannedCount ? `<button id="planned-switch" class="planned-switch" type="button" role="switch" aria-checked="${showPlanned}"><span class="planned-track" aria-hidden="true"></span>Punkter uten sanntidsdata</button>` : ''}</div></div>
      ${plannedCount ? `<p id="planned-note" class="planned-note"${showPlanned ? '' : ' hidden'}>Noen punkter har ikke sanntidsdata. De viser planlagte tidspunkt.</p>` : ''}
      <div id="route-view">${routeView}</div>`;
    if (graphTrain) html = graphDetailHtml(x, {route, lineNo, sourceLinks});
    if (silent && html === detailHtml) return;
    const scrolled = [dialog, $('detail-content')].map(el => [el, el.scrollTop]);
    const focusedId = silent && $('detail-content').contains(document.activeElement) ? document.activeElement.id : '';
    $('detail-content').innerHTML = html;
    detailHtml = html;
    if (silent) {
      for (const [el, top] of scrolled) el.scrollTop = top;
      if (focusedId) $(focusedId)?.focus({preventScroll: true});
    }
    // The page's CSP refuses inline style attributes, so each set's share of the row is set here.
    $('detail-content').querySelectorAll('.formation-set[data-cars]').forEach(set => { set.style.flexGrow = set.dataset.cars; });
    const refresh = $('detail-refresh');
    if (refresh) refresh.onclick = () => openDetail(itemKey, true);
    if (!item?.formation && date >= localDate(new Date())) loadFormation(itemKey, x, date);
    // Sist registrert takes you down to that stop in the route, and lights it up briefly.
    const seenBox = $('detail-content').querySelector('.detail-seen');
    if (seenBox) seenBox.onclick = () => {
      const stop = $('route-last-seen');
      if (!stop) return;
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      stop.scrollIntoView({behavior: still ? 'auto' : 'smooth', block: 'center'});
      stop.classList.remove('flash');
      void stop.offsetWidth;
      stop.classList.add('flash');
      clearTimeout(stop.flashTimer);
      stop.flashTimer = setTimeout(() => stop.classList.remove('flash'), 1700);
    };
    const plannedSwitch = $('planned-switch');
    if (plannedSwitch) plannedSwitch.onclick = () => {
      const on = plannedSwitch.getAttribute('aria-checked') !== 'true';
      plannedPointsChoice = {key: itemKey, on};
      plannedSwitch.setAttribute('aria-checked', String(on));
      $('route').classList.toggle('show-planned', on);
      $('planned-note').hidden = !on;
    };
    const legend = $('route-legend');
    if (legend) legend.ontoggle = () => { routeLegendOpen = legend.open; };
    const formationToggle = $('formation-toggle');
    if (formationToggle) formationToggle.onclick = () => {
      const open = formationToggle.getAttribute('aria-expanded') !== 'true';
      formationOpenFor = open ? itemKey : null;
      formationToggle.setAttribute('aria-expanded', String(open));
      formationToggle.querySelector('.formation-toggle-text').textContent = open ? 'Skjul vogner' : 'Vis vogner';
      $('formation-detail').hidden = !open;
    };
  } catch (e) {
    // An automatic refresh that fails leaves the train view as it was.
    if (silent || request !== detailRequest || detailKey !== itemKey) return;
    detailHtml = '';
    $('detail-content').innerHTML = `<p class="error">${esc(e.message)}</p>`;
  } finally {
    detailInFlight--;
  }
}

// Today's trains move; an earlier day's are done.
function refreshOpenDetail() {
  if (!$('detail').open || !detailKey || detailInFlight || document.hidden) return;
  if ($('date').value < localDate(new Date())) return;
  if (Date.now() - detailLoadedAt < DETAIL_REFRESH_MS - 1000) return;
  openDetail(detailKey, 'live', {silent: true});
}
setInterval(refreshOpenDetail, DETAIL_REFRESH_MS);
// Back on the page after a while: refresh at once instead of waiting.
document.addEventListener('visibilitychange', refreshOpenDetail);
$('search-clear').addEventListener('click', () => {
  const input = $('station-search');
  input.value = '';
  input.dispatchEvent(new Event('input', {bubbles: true}));
  input.focus();
});
$('station-search').addEventListener('input', () => {
  syncSearchClear();
  $('locate-note').hidden = true;
  if (!typedOver && selectedLocation && $('station-search').dataset.code) typedOver = {location: selectedLocation, notices: lastOperationalNotices};
  $('station-search').dataset.code = '';
  $('station-search').dataset.kind = '';
  lastOperationalNotices = [];
  renderOperationalNotices();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(updateSuggestions, 120);
});

$('station-search').addEventListener('focus', () => {
  if ($('station-search').value.trim()) updateSuggestions();
});

$('station-search').addEventListener('keydown', e => {
  // Enter picks a suggestion only when one is highlighted with the arrow
  // keys. Otherwise (the keyboard's «Søk» key on a phone) it just closes the
  // keyboard and leaves the suggestions to tap.
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!$('suggestions').hidden && activeSuggestion >= 0) chooseSuggestion(activeSuggestion);
    else $('station-search').blur();
    return;
  }
  if ($('suggestions').hidden || !suggestions.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); activeSuggestion = Math.min(activeSuggestion + 1, suggestions.length - 1); drawSuggestions(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); activeSuggestion = Math.max(activeSuggestion - 1, 0); drawSuggestions(); }
  if (e.key === 'Escape') hideSuggestions();
});

document.addEventListener('click', e => { if (!e.target.closest('.location-field')) hideSuggestions(); });
const monthNames = ['jan.','feb.','mars','apr.','mai','juni','juli','aug.','sep.','okt.','nov.','des.'];
const dayNames = ['Søndag','Mandag','Tirsdag','Onsdag','Torsdag','Fredag','Lørdag'];
let calendarCursor = new Date();

function formatDateButton(value) {
  const [y,m,d] = value.split('-').map(Number);
  const dayName = dayNames[new Date(y,m-1,d).getDay()];
  return `${dayName} ${d}. ${monthNames[m-1]} ${y}`;
}
// «Forrige døgn» og «Neste døgn»: samme sted, dagen før eller etter, hele
// døgnet (00:00–23:59). Forrige døgn bare så langt arkivet går.
const nextDayLabelFmt = new Intl.DateTimeFormat('nb-NO',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long'});
function nextDateString(value, days = 1) {
  const [y,m,d] = String(value).split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return next.toISOString().slice(0,10);
}
const dayLabel = value => { const [y,m,d] = value.split('-').map(Number); return nextDayLabelFmt.format(new Date(Date.UTC(y, m - 1, d))); };
function updateNextDayButton() {
  const date = $('date').value;
  if (!date || !$('station-search').dataset.code) { $('next-day').hidden = true; return; }
  // A page cached from before «Forrige døgn» lacks the button.
  const previous = nextDateString(date, -1), prevButton = $('prev-day-btn');
  if (prevButton) {
    prevButton.hidden = previous < oldestArchiveDate(localDate(new Date()));
    $('prev-day-label').textContent = dayLabel(previous);
  }
  $('next-day-label').textContent = dayLabel(nextDateString(date));
  $('next-day').hidden = false;
}
$('show-more-btn').addEventListener('click', () => {
  visibleRowCount += ROW_PAGE_SIZE;
  renderTrainRows();
});
function showDay(days) {
  $('date').value = nextDateString($('date').value, days);
  $('from').value = '00:00';
  $('to').value = '23:59';
  autoFromNow = false;
  syncPickerButtons();
  $('results').scrollIntoView({behavior:'smooth', block:'start'});
  loadTrains();
}
$('next-day-btn').addEventListener('click', () => showDay(1));
$('prev-day-btn')?.addEventListener('click', () => showDay(-1));

function syncPickerButtons() {
  // Kort variant brukes når telefonen ligger og det er trangt om plassen.
  const [y,m,d] = $('date').value.split('-').map(Number);
  const shortDate = `${dayNames[new Date(y,m-1,d).getDay()].slice(0,3)}. ${d}. ${monthNames[m-1]}`;
  $('date-display').innerHTML = `<span class="date-long">${formatDateButton($('date').value)}</span><span class="date-short">${shortDate}</span>`;
  $('from-display').textContent = $('from').value;
  $('to-display').textContent = $('to').value;
}
function openDatePicker() {
  const [y,m,d] = $('date').value.split('-').map(Number);
  calendarCursor = new Date(y,m-1,d);
  renderCalendar();
  $('value-picker').showModal();
}
function renderCalendar() {
  const y=calendarCursor.getFullYear(), m=calendarCursor.getMonth();
  const first=new Date(y,m,1), days=new Date(y,m+1,0).getDate();
  const offset=(first.getDay()+6)%7;
  let cells='';
  for(let i=0;i<offset;i++) cells+='<span></span>';
  for(let d=1;d<=days;d++){
    const val=`${y}-${pad(m+1)}-${pad(d)}`;
    const active=val===$('date').value?' active':'';
    // Older than the archive: nothing to show for those days.
    const beyond=val<oldestArchiveDate(localDate(new Date()));
    cells+=`<button type="button" class="calendar-day${active}${beyond?' beyond-archive':''}" data-date="${val}"${beyond?' disabled title="Arkivet går ikke så langt tilbake"':''}>${d}</button>`;
  }
  $('picker-title').textContent='Velg dato';
  const prevDisabled=`${y}-${pad(m+1)}-01`<=oldestArchiveDate(localDate(new Date()));
  $('picker-body').innerHTML=`<div class="calendar-nav"><button id="cal-prev" type="button"${prevDisabled?' disabled':''}>‹</button><strong>${monthNames[m]} ${y}</strong><button id="cal-next" type="button">›</button></div><div class="weekdays"><span>Ma</span><span>Ti</span><span>On</span><span>To</span><span>Fr</span><span>Lø</span><span>Sø</span></div><div class="calendar-grid">${cells}</div>`;
  $('cal-prev').onclick=()=>{calendarCursor=new Date(y,m-1,1);renderCalendar();};
  $('cal-next').onclick=()=>{calendarCursor=new Date(y,m+1,1);renderCalendar();};
  document.querySelectorAll('.calendar-day:not([disabled])').forEach(b=>b.onclick=()=>{
    $('date').value=b.dataset.date;
    if ($('date').value===localDate(new Date())) { $('from').value=localTime(new Date()); autoFromNow=true; }
    else { $('from').value='00:00'; autoFromNow=false; }
    syncPickerButtons(); $('value-picker').close();
    if ($('station-search').dataset.code) loadTrains();
  });
}
$('date-display').onclick=openDatePicker;
for(const target of ['from','to']) $(target).addEventListener('change',()=>{
  if(!$(target).value) return;
  if(target==='from') autoFromNow=false;
  syncPickerButtons();
  if($('station-search').dataset.code) loadTrains();
});
$('picker-close').onclick=()=>$('value-picker').close();
$('value-picker').addEventListener('click',e=>{if(e.target===$('value-picker')) $('value-picker').close();});
$('date').value = localDate(new Date());
$('from').value = localTime(new Date());
$('to').value = '23:59';
syncPickerButtons();
// On mobile a swipe inside a dialog with nothing to scroll (a train with
// one or two stops) scrolls the page behind it. Pin the page in place while
// any dialog is open and put it back where it was when the last one closes.
let lockedScrollY = null;
function syncPageScrollLock() {
  const open = Boolean(document.querySelector('dialog[open]')) || (!$('site-menu-panel').hidden && Boolean($('site-menu-panel').closest('.header-toolbox')));
  if (open && lockedScrollY === null) {
    lockedScrollY = window.scrollY;
    document.body.style.top = `-${lockedScrollY}px`;
    document.body.classList.add('scroll-locked');
  } else if (!open && lockedScrollY !== null) {
    const y = lockedScrollY;
    lockedScrollY = null;
    document.body.classList.remove('scroll-locked');
    document.body.style.top = '';
    window.scrollTo({top: y, left: 0, behavior: 'instant'});
  }
}
const dialogObserver = new MutationObserver(syncPageScrollLock);
for (const dialog of document.querySelectorAll('dialog')) dialogObserver.observe(dialog, {attributes: true, attributeFilter: ['open']});

$('close-detail').addEventListener('click', () => $('detail').close());
$('close-detail-pill').addEventListener('click', () => $('detail').close());
// A "Lukk" pill floats at the bottom of the train view. On a phone held
// upright it is the only Lukk button, there where the thumb reaches; the one
// at the top is hidden by the stylesheet. Elsewhere it appears once the Lukk
// button at the top has scrolled out of sight. The dialog itself is the
// scroll container. Keep the media query in step with style.css.
const closePillOnly = matchMedia('(max-width: 720px) and (orientation: portrait), (max-width: 539px)');
let topCloseVisible = true;
function updateClosePill() {
  const shown = $('detail').open && (closePillOnly.matches || !topCloseVisible);
  const pill = $('close-detail-pill');
  pill.classList.toggle('shown', shown);
  pill.setAttribute('aria-hidden', String(!shown));
  pill.tabIndex = shown ? 0 : -1;
}
if ('IntersectionObserver' in window) {
  new IntersectionObserver(entries => {
    topCloseVisible = entries[entries.length - 1].isIntersecting;
    updateClosePill();
  }, {root: $('detail'), threshold: 0}).observe($('close-detail'));
}
closePillOnly.addEventListener('change', updateClosePill);
$('detail').addEventListener('close', updateClosePill);
$('detail').addEventListener('click', e => { if (e.target === $('detail')) $('detail').close(); });

async function useMyLocation() {
  const btn = $('locate');
  if (!navigator.geolocation) { showLocateNote('Nettleseren støtter ikke posisjon. Søk etter stedet i stedet.', true); return; }
  if (!window.isSecureContext) { showLocateNote('Posisjon virker bare på en sikker side (https). Søk etter stedet i stedet.', true); return; }
  btn.disabled = true;
  btn.textContent = 'Finner posisjon';
  showLocateNote('');
  navigator.geolocation.getCurrentPosition(async pos => {
    try {
      const x = await nearestLocation(pos.coords.latitude, pos.coords.longitude);
      selectLocation(x);
      lastOperationalNotices = [];
      renderOperationalNotices();
      boardModeManuallySelected = false;
      resetFromToNow();
      hideSuggestions();
      btn.textContent = 'Finner tog';
      await loadTrains();
    } catch { showLocateNote('Fikk ikke hentet nærmeste sted. Sjekk nettforbindelsen og prøv igjen, eller søk etter stedet.', true); }
    finally { btn.disabled = false; btn.textContent = 'Min posisjon'; }
  }, err => {
    showLocateNote(err.code === 1 ? 'Siden har ikke tilgang til posisjonen din. Tillat posisjon for nettleseren i innstillingene og prøv igjen, eller søk etter stedet.'
      : err.code === 3 ? 'Det tok for lang tid å finne posisjonen. Prøv igjen, gjerne med friere sikt mot himmelen, eller søk etter stedet.'
      : 'Fant ikke posisjonen din. Sjekk at posisjon er slått på og prøv igjen, eller søk etter stedet.', true);
    btn.disabled = false; btn.textContent = 'Min posisjon';
  // A new position each time: on a train one a minute old is kilometres off.
  }, {enableHighAccuracy: true, timeout: 12000, maximumAge: 0});
}

$('locate').addEventListener('click', useMyLocation);


const THEME_STORAGE_KEY = 'togoversikt-theme';
const themeToggle = $('theme-toggle');

function setTheme(theme, persist=false) {
  const dark=theme==='dark';
  document.documentElement.dataset.theme=dark?'dark':'light';
  document.documentElement.style.colorScheme=dark?'dark':'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content',dark?'#071421':'#f4f6f8');
  themeToggle.setAttribute('aria-pressed',String(dark));
  themeToggle.setAttribute('aria-label',dark?'Bytt til lys modus':'Bytt til mørk modus');
  $('theme-label').textContent=dark?'Lys modus':'Mørk modus';
  if(persist) try { localStorage.setItem(THEME_STORAGE_KEY,dark?'dark':'light'); } catch {}
}

setTheme(document.documentElement.dataset.theme || 'light');
themeToggle.addEventListener('click',()=>setTheme(document.documentElement.dataset.theme==='dark'?'light':'dark',true));
const systemTheme=window.matchMedia?.('(prefers-color-scheme: dark)');
systemTheme?.addEventListener?.('change',event=>{
  let stored=null;
  try { stored=localStorage.getItem(THEME_STORAGE_KEY); } catch {}
  if(!stored) setTheme(event.matches?'dark':'light');
});

const menuToggle = $('menu-toggle');
const siteMenuPanel = $('site-menu-panel');
const trainMapFrame = $('train-map-frame');

// «Verktøykassa» på startsiden folder seg ut nedover på siden, så hele
// lista får plass også på en liten telefon. Når en tavle er åpen, står
// knappen i toppen i stedet, og den samme lista svever under den med
// uskarp bakgrunn, slik menyen gjorde før.
const toolboxTop = $('toolbox-top');
const headerToolbox = $('header-toolbox');
const startToolbox = menuToggle.closest('.toolbox');
let menuFromHeader = false;

function setMenuOpen(open, fromHeader = menuFromHeader) {
  if (open) {
    menuFromHeader = fromHeader;
    const home = fromHeader ? headerToolbox : startToolbox;
    if (siteMenuPanel.parentElement !== home) home.append(siteMenuPanel);
  }
  siteMenuPanel.hidden = !open;
  // Tapping the backdrop closes the menu, also on iPhone, where taps on
  // plain page content never reach a document listener.
  $('site-menu-backdrop').hidden = !(open && menuFromHeader);
  syncPageScrollLock();
  menuToggle.setAttribute('aria-expanded', String(open && !menuFromHeader));
  toolboxTop.setAttribute('aria-expanded', String(open && menuFromHeader));
  startToolbox.classList.toggle('open', open && !menuFromHeader);
  if (open && menuFromHeader) $('graphs-open').focus({preventScroll: true});
}

// Knappen i toppen vises bare når startsiden ikke gjør det.
function syncHeaderToolbox() {
  const onStart = !$('welcome').hidden;
  if (!siteMenuPanel.hidden && menuFromHeader === onStart) setMenuOpen(false);
  headerToolbox.hidden = onStart;
}
new MutationObserver(syncHeaderToolbox).observe($('welcome'), {attributes: true, attributeFilter: ['hidden']});
syncHeaderToolbox();

function showTrainMap() {
  setMenuOpen(false);
  $('overview-view').hidden = true;
  $('train-map-view').hidden = false;
  if (!trainMapFrame.src) trainMapFrame.src = trainMapFrame.dataset.src;
  history.replaceState(null, '', '#togkart');
  $('close-train-map').focus();
}

function hideTrainMap() {
  $('train-map-view').hidden = true;
  $('overview-view').hidden = false;
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  ($('welcome').hidden ? toolboxTop : menuToggle).focus({preventScroll: true});
}

menuToggle.addEventListener('click', () => setMenuOpen(siteMenuPanel.hidden || menuFromHeader, false));
toolboxTop.addEventListener('click', () => setMenuOpen(siteMenuPanel.hidden || !menuFromHeader, true));
$('site-menu-backdrop').addEventListener('click', () => setMenuOpen(false));
$('open-train-map').addEventListener('click', showTrainMap);
$('close-train-map').addEventListener('click', hideTrainMap);
trainMapFrame.addEventListener('load', () => $('train-map-loading').classList.add('loaded'));
siteMenuPanel.addEventListener('click', e => {
  if (e.target.closest('a')) setMenuOpen(false);
});
siteMenuPanel.addEventListener('keydown',e=>{
  if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
  const items=[...siteMenuPanel.querySelectorAll('[role="menuitem"]')];
  if(!items.length) return;
  e.preventDefault();
  const current=Math.max(0,items.indexOf(document.activeElement));
  const next=e.key==='Home'?0:e.key==='End'?items.length-1:
    e.key==='ArrowDown'?(current+1)%items.length:(current-1+items.length)%items.length;
  items[next].focus();
});
document.addEventListener('click', e => {
  if (!e.target.closest('.site-menu')) setMenuOpen(false);
});
// Rutegraf-rullegardin: mørk bakgrunn som i dialogene, og lukk ved klikk utenfor.
function openGraphPicker() { return document.querySelector('.route-graph-picker[open]'); }
function closeGraphPicker() { openGraphPicker()?.removeAttribute('open'); }
document.addEventListener('toggle', e => {
  if (!e.target.classList?.contains('route-graph-picker')) return;
  $('graph-picker-backdrop').hidden = !openGraphPicker();
}, true);
$('graph-picker-backdrop').addEventListener('click', closeGraphPicker);
document.addEventListener('click', e => {
  const picker = openGraphPicker();
  if (!picker) return;
  if (!picker.contains(e.target)) closeGraphPicker();
  else if (e.target.closest('.route-graph-menu a')) setTimeout(closeGraphPicker, 0);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { const picker = openGraphPicker(); if (picker) { picker.removeAttribute('open'); picker.querySelector('summary')?.focus(); } }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !siteMenuPanel.hidden) {
    const button = menuFromHeader ? toolboxTop : menuToggle;
    setMenuOpen(false);
    button.focus({preventScroll: true});
  }
});
if (location.hash === '#togkart') showTrainMap();

// Today's board refreshes itself this often while the page is visible.
const BOARD_REFRESH_MS = 30000;
let boardPointerDown = false, pendingBoardData = null, lastScrollAt = 0;

// Fetches the board again in the background and shows it without loading
// or scrolling. Nothing is swapped while a finger or the mouse is down on
// the page, or while it scrolls, so a train does not move away under a tap
// or a swipe; it waits until the page is still.
async function checkForUpdates() {
  if (updateCheckRunning || $('results').hidden || $('table-panel').hidden || !$('station-search').dataset.code) return;
  if ($('date').value !== localDate(new Date()) || document.hidden) return;
  updateCheckRunning = true;
  try {
    const requestId = loadRequestId, query = currentTrainQuery(autoFromNow ? localTime(new Date()) : ($('from').value || '00:00'));
    const d = await queryTrains(query);
    // A new search, another mode or date while this was under way wins.
    if (requestId !== loadRequestId || $('station-search').dataset.code !== query.locationCode ||
      boardMode !== query.eventType || $('date').value !== query.date) return;
    // The rest came after all, with the automatic refresh.
    if (!graphsMissing(d)) $('fill-error').hidden = true;
    const changedFrom = autoFromNow && $('from').value !== query.fromTime;
    if (!changedFrom && dataSignature(d) === lastDataSignature) {
      // The same trains, but newly confirmed.
      if (d.source_time) $('updated').textContent = formatSourceTime(d.source_time);
      boardRealtimeAt = d.realtime_at || boardRealtimeAt;
      renderFreshness();
      return;
    }
    pendingBoardData = {d, fromTime: changedFrom ? query.fromTime : null, requestId};
    applyWhenStill();
  } catch (_) {
    // Bakgrunnssjekk skal aldri forstyrre brukeren.
  } finally {
    updateCheckRunning = false;
  }
}

function applyPendingBoardData() {
  const pending = pendingBoardData;
  pendingBoardData = null;
  if (!pending || pending.requestId !== loadRequestId) return;
  if (pending.fromTime) { $('from').value = pending.fromTime; syncPickerButtons(); }
  boardFilling = false;
  applyTrainData(pending.d, {silent: true});
}
const STILL_MS = 400;
let stillTimer = 0;
function applyWhenStill() {
  clearTimeout(stillTimer);
  if (!pendingBoardData) return;
  const wait = STILL_MS - (Date.now() - lastScrollAt);
  if (boardPointerDown) return;
  if (wait > 0) { stillTimer = setTimeout(applyWhenStill, wait); return; }
  applyPendingBoardData();
}
document.addEventListener('pointerdown', () => { boardPointerDown = true; }, true);
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => {
  boardPointerDown = false;
  // Let the tap finish (and open a train) before the board changes.
  lastScrollAt = Math.max(lastScrollAt, Date.now());
  applyWhenStill();
}, true);
window.addEventListener('scroll', () => { lastScrollAt = Date.now(); if (pendingBoardData) applyWhenStill(); }, {passive: true});


$('filter-open').addEventListener('click', () => { renderFilterOptions(); $('filter-dialog').showModal(); });
$('filter-close').addEventListener('click', () => $('filter-dialog').close());
// «Finn rutegrafer»: alle Bane NORs daglige rutegrafer, eller bare dem for
// strekningene en stasjon ligger på. Hver kan åpnes eller lastes ned, og
// PDF-en hentes fra Bane NOR i det den blir bedt om.
let graphsStation = null;
// Navnet står på én linje. Bare rutegraf 22 har et navn for langt til det.
const GRAPH_LIST_NAMES = {22: 'Skifteområde Kongsberg IV og Hønefoss VII'};
// Et navn som ikke får plass, får litt mindre skrift, ned til 9,5 px (bare
// med en bred skrift på en smal skjerm; Inter, SF og Roboto trenger 11 px).
function fitGraphNames() {
  for (const el of document.querySelectorAll('#graphs-list .graphs-name')) {
    el.style.fontSize = '';
    let size = parseFloat(getComputedStyle(el).fontSize);
    while (el.scrollWidth > el.clientWidth + 0.5 && size > 9.5) {
      size -= 0.5;
      el.style.fontSize = `${size}px`;
    }
  }
}
let graphsSuggestions = [];
let graphsActive = -1;
let graphsRequest = 0;
// Bane NOR har rutegrafene en stund bakover og noen dager framover: samme
// grenser som /api/daily-graph-pdf.
const GRAPHS_DAYS_BACK = 31, GRAPHS_DAYS_AHEAD = 14;
let graphsChosenDate = '';
function graphsDateLimits() {
  const today = localDate(new Date());
  return {today, min: nextDateString(today, -GRAPHS_DAYS_BACK), max: nextDateString(today, GRAPHS_DAYS_AHEAD)};
}
function graphsDate() {
  const {today, min, max} = graphsDateLimits();
  const chosen = graphsChosenDate || $('date').value || today;
  return chosen >= min && chosen <= max ? chosen : today;
}
const graphsDateLabelFmt = new Intl.DateTimeFormat('nb-NO',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long',year:'numeric'});
function syncGraphsDate() {
  const {today, min, max} = graphsDateLimits();
  const date = graphsDate();
  const [y, m, d] = date.split('-').map(Number);
  const label = graphsDateLabelFmt.format(new Date(Date.UTC(y, m - 1, d)));
  const relative = {[today]: 'I dag', [nextDateString(today, 1)]: 'I morgen', [nextDateString(today, -1)]: 'I går'}[date];
  // Året står bare med når det ikke er i år.
  const short = date.slice(0, 4) === today.slice(0, 4) ? label.replace(/ \d{4}$/, '') : label;
  $('graphs-date-label').textContent = relative ? `${relative}, ${short}` : short.charAt(0).toUpperCase() + short.slice(1);
  $('graphs-date').value = date;
  $('graphs-date').min = min;
  $('graphs-date').max = max;
  $('graphs-date-prev').disabled = date <= min;
  $('graphs-date-next').disabled = date >= max;
}
function setGraphsDate(date) {
  const {min, max} = graphsDateLimits();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date < min || date > max) { syncGraphsDate(); return; }
  graphsChosenDate = date;
  syncGraphsDate();
  drawGraphsList(graphsLines);
}
let graphsLines = null;
function drawGraphsList(lines) {
  graphsLines = lines;
  const date = graphsDate();
  const all = Object.keys(DAILY_GRAPH_NAMES).map(Number).sort((a, b) => a - b);
  const shown = lines ? all.filter(line => lines.includes(line)) : all;
  $('graphs-summary').textContent = !lines ? `Alle ${all.length} rutegrafer`
    : shown.length ? `${shown.length} ${shown.length === 1 ? 'rutegraf' : 'rutegrafer'} for strekningene ${graphsStation?.name || ''} ligger på`
    : `Fant ingen rutegrafer for ${graphsStation?.name || 'stedet'}`;
  $('graphs-list').innerHTML = shown.map(line => {
    const p = new URLSearchParams({date, line: String(line)});
    const name = dailyGraphName(line);
    const shown = GRAPH_LIST_NAMES[line] || name;
    return `<li class="graphs-item">
      <span class="graphs-no" aria-hidden="true">${line}</span>
      <span class="graphs-name" title="${esc(name)}">${esc(shown)}</span>
      <span class="graphs-actions">
        <a class="graphs-open-link" href="/api/daily-graph-pdf?${p}" target="_blank" rel="noopener" aria-label="Åpne rutegraf ${line}, ${esc(name)}">Åpne</a>
        <a class="graphs-download-link" href="/api/daily-graph-pdf?${p}&amp;download=1" download="rutegraf-${line}-${date}.pdf" aria-label="Last ned rutegraf ${line}, ${esc(name)}">Last ned</a>
      </span>
    </li>`;
  }).join('');
  if ($('graphs-dialog').open) fitGraphNames();
}
function hideGraphsSuggestions() {
  $('graphs-suggestions').hidden = true;
  $('graphs-suggestions').innerHTML = '';
  graphsSuggestions = [];
  graphsActive = -1;
}
function drawGraphsSuggestions() {
  if (!graphsSuggestions.length) {
    $('graphs-suggestions').innerHTML = '<div class="suggestion-empty">Ingen treff</div>';
    $('graphs-suggestions').hidden = false;
    return;
  }
  $('graphs-suggestions').innerHTML = graphsSuggestions.map((x, i) => `
    <button class="suggestion ${i === graphsActive ? 'active' : ''}" type="button" role="option" aria-selected="${i === graphsActive}" data-index="${i}">
      <span><strong>${esc(x.name)}</strong><small>${esc(x.kind)}</small></span><b>${esc(x.code)}</b>
    </button>`).join('');
  $('graphs-suggestions').hidden = false;
  $('graphs-suggestions').querySelectorAll('.suggestion').forEach(btn => btn.addEventListener('mousedown', e => {
    e.preventDefault();
    chooseGraphsStation(graphsSuggestions[Number(btn.dataset.index)]);
  }));
}
async function chooseGraphsStation(location) {
  if (!location) return;
  hideGraphsSuggestions();
  graphsStation = location;
  $('graphs-search').value = location.name;
  $('graphs-search-clear').hidden = false;
  const request = ++graphsRequest;
  $('graphs-summary').textContent = `Finner rutegrafene for ${location.name} …`;
  let lines = [];
  try { lines = (await routeGraphsForLocation(location.code, graphsDate())).map(graph => graph.line); }
  catch { if (request === graphsRequest) $('graphs-summary').textContent = 'Kunne ikke hente rutegrafene for stasjonen. Prøv igjen.'; return; }
  if (request === graphsRequest) drawGraphsList(lines);
}
function resetGraphsSearch() {
  graphsRequest++;
  graphsStation = null;
  $('graphs-search').value = '';
  $('graphs-search-clear').hidden = true;
  hideGraphsSuggestions();
  drawGraphsList(null);
}
$('graphs-open').addEventListener('click', () => {
  setMenuOpen(false);
  graphsChosenDate = '';
  syncGraphsDate();
  resetGraphsSearch();
  $('graphs-dialog').showModal();
  $('graphs-dialog').scrollTop = 0;
  fitGraphNames();
});
window.addEventListener('resize', () => { if ($('graphs-dialog').open) fitGraphNames(); });
$('graphs-close').addEventListener('click', () => $('graphs-dialog').close());
// «Last ned» på iPhone og iPad: Safari, og særlig siden lagt på hjemskjermen,
// viser PDF-en i stedet for å laste den ned. Der hentes PDF-en, og
// delingsmenyen åpnes med filen, så den kan arkiveres i Filer. Andre steder
// laster lenken ned filen som vanlig.
const isAppleTouch = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const graphPdfFiles = new Map();
async function shareGraphPdf(link) {
  const href = link.getAttribute('href'), name = link.getAttribute('download') || 'rutegraf.pdf';
  let file = graphPdfFiles.get(href);
  if (!file) {
    link.textContent = 'Henter …';
    try {
      const response = await fetch(href);
      if (!response.ok || !String(response.headers.get('Content-Type') || '').includes('pdf')) throw new Error('ingen pdf');
      file = new File([await response.blob()], name, {type: 'application/pdf'});
      graphPdfFiles.set(href, file);
    } catch {
      link.textContent = 'Last ned';
      window.open(href, '_blank', 'noopener');
      return;
    }
  }
  try {
    await navigator.share({files: [file], title: name});
    link.textContent = 'Last ned';
  } catch (error) {
    // Henting tok for lang tid til at Safari lot delingsmenyen åpnes: neste
    // trykk deler filen som allerede er hentet.
    link.textContent = error?.name === 'NotAllowedError' ? 'Lagre PDF' : 'Last ned';
  }
}
$('graphs-list').addEventListener('click', e => {
  const link = e.target.closest('.graphs-download-link');
  if (!link || !isAppleTouch() || !navigator.canShare?.({files: [new File([''], 'x.pdf', {type: 'application/pdf'})]})) return;
  e.preventDefault();
  shareGraphPdf(link);
});
$('graphs-date-prev').addEventListener('click', () => setGraphsDate(nextDateString(graphsDate(), -1)));
$('graphs-date-next').addEventListener('click', () => setGraphsDate(nextDateString(graphsDate(), 1)));
$('graphs-date').addEventListener('change', () => setGraphsDate($('graphs-date').value));
// På PC åpner et klikk hvor som helst på datoen kalenderen.
$('graphs-date').addEventListener('click', () => { try { $('graphs-date').showPicker?.(); } catch {} });
$('graphs-dialog').addEventListener('click', e => { if (e.target === $('graphs-dialog')) $('graphs-dialog').close(); });
$('graphs-search-clear').addEventListener('click', () => { resetGraphsSearch(); $('graphs-search').focus(); });
$('graphs-search').addEventListener('input', async () => {
  const q = $('graphs-search').value;
  $('graphs-search-clear').hidden = !q;
  if (graphsStation) { graphsStation = null; graphsRequest++; drawGraphsList(null); }
  if (!q.trim()) { hideGraphsSuggestions(); return; }
  const request = ++graphsRequest;
  let found = [];
  try { found = await searchLocationData(q, 8); } catch {}
  if (request !== graphsRequest || $('graphs-search').value !== q) return;
  graphsSuggestions = found;
  graphsActive = found.length ? 0 : -1;
  drawGraphsSuggestions();
});
$('graphs-search').addEventListener('keydown', e => {
  if ($('graphs-suggestions').hidden || !graphsSuggestions.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    graphsActive = (graphsActive + (e.key === 'ArrowDown' ? 1 : -1) + graphsSuggestions.length) % graphsSuggestions.length;
    drawGraphsSuggestions();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    chooseGraphsStation(graphsSuggestions[Math.max(0, graphsActive)]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    hideGraphsSuggestions();
  }
});
$('graphs-search').addEventListener('blur', () => setTimeout(hideGraphsSuggestions, 150));

$('tips-open').addEventListener('click', () => {
  $('tips-dialog').showModal();
  $('tips-dialog').scrollTop = 0;
  markTipsSection(tipsQuickButtons[0]?.dataset.target);
});
$('tips-close').addEventListener('click', () => $('tips-dialog').close());
// Hurtigvalg: ned til delen du vil lese. Knappen for delen du er i, er
// valgt: «Slik fungerer siden» når siden åpnes, så det er tydelig at det er
// knapper, og den følger med når du ruller.
const tipsQuickButtons = [...document.querySelectorAll('.tips-quick button[data-target]')];
let tipsScrollLock = 0;
function markTipsSection(id) {
  for (const button of tipsQuickButtons) {
    const on = button.dataset.target === id;
    button.classList.toggle('active', on);
    if (on) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current');
  }
}
function tipsSectionInView() {
  const dialog = $('tips-dialog');
  const top = dialog.getBoundingClientRect().top + 80;
  // Rullet helt ned: den siste delen, selv om den ikke når toppen.
  if (dialog.scrollTop > 0 && dialog.scrollTop + dialog.clientHeight >= dialog.scrollHeight - 2) return tipsQuickButtons.at(-1)?.dataset.target;
  let current = tipsQuickButtons[0]?.dataset.target;
  for (const button of tipsQuickButtons) {
    const section = $(button.dataset.target);
    if (section && section.getBoundingClientRect().top <= top) current = button.dataset.target;
  }
  return current;
}
tipsQuickButtons.forEach(button => button.addEventListener('click', () => {
  markTipsSection(button.dataset.target);
  // Ikke la rullingen dit flytte valget innom delene imellom.
  tipsScrollLock = Date.now() + 1200;
  $(button.dataset.target)?.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start'});
}));
$('tips-dialog').addEventListener('scroll', () => {
  if (Date.now() < tipsScrollLock) { tipsScrollLock = Date.now() + 150; return; }
  markTipsSection(tipsSectionInView());
}, {passive: true, capture: true});
$('tips-dialog').addEventListener('click', e => { if (e.target === $('tips-dialog')) $('tips-dialog').close(); });
$('support-open').addEventListener('click', () => $('support-dialog').showModal());
$('support-close').addEventListener('click', () => $('support-dialog').close());
$('support-dialog').addEventListener('click', e => { if (e.target === $('support-dialog')) $('support-dialog').close(); });
$('filter-done').addEventListener('click', () => $('filter-dialog').close());
$('filter-reset').addEventListener('click', resetFilters);
$('filter-dialog').addEventListener('click', e => { if (e.target === $('filter-dialog')) $('filter-dialog').close(); });

function updateBoardModeControls() {
  for(const [id,mode] of [['show-arrivals','arrival'],['show-departures','departure'],['show-both','both']]) {
    const active=boardMode===mode;
    $(id).classList.toggle('active',active);
    $(id).setAttribute('aria-pressed',String(active));
  }
  renderTableHead();
}

function setBoardMode(mode) {
  if (!['arrival','departure','both'].includes(mode)) return;
  boardMode = mode;
  boardModeManuallySelected = true;
  updateBoardModeControls();
  if ($('station-search').dataset.code) loadTrains(false);
}

$('show-arrivals').addEventListener('click', () => setBoardMode('arrival'));
$('show-departures').addEventListener('click', () => setBoardMode('departure'));
$('show-both').addEventListener('click', () => setBoardMode('both'));

function refreshTrains() {
  if (autoFromNow && $('date').value === localDate(new Date())) $('from').value = localTime(new Date());
  loadTrains();
}
$('source-card').addEventListener('click', refreshTrains);
$('source-card').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); refreshTrains(); }
});

loadSeldomRegistered().catch(() => {});
setInterval(checkForUpdates, BOARD_REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdates(); });

// Words that belong together are never split over two lines (see keep-together.js).
watchKeepTogether(document.body);

// The title and «Verktøykassa» fit side by side in our font, but a device with
// a wider one pushed the button out of the screen. It keeps only its icon then.
function fitHeader() {
  const bar = document.querySelector('.topbar');
  bar.classList.remove('tight');
  bar.classList.toggle('tight', bar.scrollWidth > bar.clientWidth);
}
if (typeof ResizeObserver === 'function') {
  // In the next frame: changing sizes inside the observer is reported as an error.
  const headerSize = new ResizeObserver(() => requestAnimationFrame(fitHeader));
  headerSize.observe(document.querySelector('.topbar'));
  headerSize.observe($('header-toolbox'));
}
