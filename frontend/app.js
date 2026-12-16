import { dailyGraphName, markGraphCancelledDetail, searchLocations as searchLocationData, nearestLocation, queryTrains, routeGraphsForLocation, shouldApplyGraphCancellationDetail, trainDetail, trainGraphsForJourney } from './data.js';
import { mergeOperationalNotices, operationalNoticesForLocation } from './operational-notices.js';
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
let autoFromNow = true;
let lastDataSignature = null;
let updateCheckRunning = false;
let lastTrainItems = [];
let activeLocationCode = null;
let loadRequestId = 0;
let boardMode = 'both';
let boardModeManuallySelected = false;
const hiddenCategories = new Set();
const hiddenTracks = new Set();
let lastOperationalNotices = [];

// Prototype: bred visning basert på mobilkortene. Velges med ?visning=a|b|c.
//  a: kortliste med ekstra kolonner, b: ankomst og avgang side om side,
//  c: kortliste med fast rutepanel til høyre.
const requestedLayout = new URLSearchParams(window.location.search).get('visning');
const wideLayout = ['a','b','c'].includes(requestedLayout) ? requestedLayout : '';
if (wideLayout) document.documentElement.dataset.layout = wideLayout;
//  d: dagens tabell, men med hvite rader, spor til høyre og ankomst/avgang i egen kolonne.
//  e: ren tabell med fem kolonner, f: som e, men ankomst og avgang for samme tog på én rad.
const tableLayout = ['d','e','f'].includes(requestedLayout) ? requestedLayout : '';
if (tableLayout) document.documentElement.dataset.tableLayout = tableLayout;
if (tableLayout === 'd') {
  document.querySelector('#table-panel thead').innerHTML = '<tr><th id="time-heading" class="c-time">Tid</th><th class="c-event">Ank./avg.</th><th class="c-train">Tog</th><th class="c-type">Type</th><th class="c-operator">Operatør</th><th class="c-route">Retning</th><th class="c-status">Status</th><th class="c-track">Spor</th></tr>';
}
const sidePanelQuery = window.matchMedia?.('(min-width: 1100px)');
let selectedTrainKey = null;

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
  const notices = operationalNoticesForLocation($('location').dataset.code,new Date(),lastOperationalNotices);
  container.hidden = !notices.length;
  container.innerHTML = notices.map(notice => `
    <article class="operational-notice">
      <div class="operational-notice-mark" aria-hidden="true">!</div>
      <div class="operational-notice-copy">
        <div class="kicker">OBS</div>
        <h2>Tog ${esc(notice.trainNo)} · ${esc(notice.route)}</h2>
        <p class="operational-notice-time">${esc(noticeTimeSummary(notice))}</p>
        <p>${esc(notice.message)} <strong>Sjekk rutegrafen.</strong></p>
        ${(notice.missing || []).length ? `<p class="operational-notice-missing"><strong>Mangler:</strong> ${esc(notice.missing.join(' og '))}.</p>` : ''}
      </div>
    </article>`).join('');
}

renderOperationalNotices();
setInterval(renderOperationalNotices, 60000);

function rowClass(x) {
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
    x.platform, x.status, x.current_location, x.graph_fallback, x.graph_checked_at, x.event_type
  ]));
}

function currentTrainQuery(fromTime=$('from').value || '00:00') {
  return {
    location: $('location').value.trim(),
    locationCode: $('location').dataset.code || '',
    date: $('date').value,
    fromTime,
    toTime: $('to').value || '23:59',
    today: localDate(new Date()),
    eventType: boardMode,
  };
}
async function fetchLocations(q) { return searchLocationData(q); }

function hideSuggestions() {
  $('suggestions').hidden = true;
  $('location').setAttribute('aria-expanded','false');
  $('location').removeAttribute('aria-activedescendant');
  activeSuggestion = -1;
}

function drawSuggestions() {
  if (!suggestions.length) {
    $('suggestions').innerHTML = '<div class="suggestion-empty">Ingen treff</div>';
    $('suggestions').hidden = false;
    $('location').setAttribute('aria-expanded','true');
    return;
  }
  $('suggestions').innerHTML = suggestions.map((x, i) => `
    <button id="suggestion-${i}" class="suggestion ${i === activeSuggestion ? 'active' : ''}" type="button" role="option" aria-selected="${i === activeSuggestion}" data-index="${i}">
      <span><strong>${esc(x.name)}</strong><small>${esc(x.kind)}</small></span>
      <b>${esc(x.code)}</b>
    </button>`).join('');
  $('suggestions').hidden = false;
  $('location').setAttribute('aria-expanded','true');
  if(activeSuggestion>=0) $('location').setAttribute('aria-activedescendant',`suggestion-${activeSuggestion}`);
  else $('location').removeAttribute('aria-activedescendant');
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

function selectLocation(location) {
  $('location').value = location.name;
  $('location').dataset.code = location.code;
  $('location').dataset.kind = location.kind;
  $('blockpost-notice').hidden = location.kind !== 'Blokkpost';
}

function chooseSuggestion(index) {
  const x = suggestions[index];
  if (!x) return;
  selectLocation(x);
  lastOperationalNotices = [];
  renderOperationalNotices();
  boardModeManuallySelected = false;
  resetFromToNow();
  hideSuggestions();
  loadTrains();
}

async function updateSuggestions() {
  const q = $('location').value.trim();
  if (!q) { hideSuggestions(); return; }
  suggestions = await fetchLocations(q);
  activeSuggestion = -1;
  drawSuggestions();
}
function timeCell(x) {
  const delayed = String(x.status || '').toLowerCase().includes('forsinket');
  const eventType = x.event_type === 'arrival' ? 'arrival' : 'departure';
  const event = boardMode === 'both' ? `<small class="event-kind ${eventType}">${eventType === 'arrival' ? 'Ankomst' : 'Avgang'}</small>` : '';
  if (String(x.status || '').includes('Innstilt')) return `<span class="main-time cancelled-time">${esc(x.planned_time || x.time)}</span>${event}`;
  const sub = delayed && x.planned_time ? `<small>Planlagt ${esc(x.planned_time)}</small>` : '';
  return `<span class="main-time">${esc(x.time)}</span>${event}${sub}`;
}

function statusCell(x) {
  const s = String(x.status || '');
  const passing = x.passing ? '<span class="desktop-passing">Passerende</span>' : '';
  const fetched = new Date(x.graph_checked_at || '');
  const fetchedLabel = Number.isNaN(fetched.getTime()) ? ''
    : `kl. ${localTime(fetched)} ${localDate(fetched) === localDate(new Date()) ? 'i dag' : osloShortDateFmt.format(fetched)}`;
  if (s.includes('Innstilt') && shouldApplyGraphCancellationDetail(x)) {
    return `<strong>Innstilt</strong><small>Funnet innstilt i rutegraf${fetchedLabel ? ` · ${esc(fetchedLabel)}` : ''}</small>`;
  }
  if (x.graph_only) {
    return `${passing}<strong class="neutral-status">Hentet fra rutegraf</strong><small>${fetchedLabel ? `${esc(fetchedLabel)} · ` : ''}Ingen sanntidsdata</small>`;
  }
  const graph = x.graph_fallback ? '<small>Hentet fra rutegraf</small>' : '';
  if (s.includes('Innstilt')) return `${passing}<strong>Innstilt</strong>`;
  if (s.includes('Forsinket')) {
    const match = s.match(/\+(\d+) min/);
    const delay = match ? `+${match[1]} min` : 'Forsinket';
    return `${passing}<strong>${esc(delay)}</strong>`;
  }
  if (s.includes('Passert')) return `${passing}<strong>Passert</strong>`;
  if (s.includes('Ankommet')) return `${passing}<strong>Ankommet</strong>`;
  const label = s || 'I rute';
  const forecast = forecastNote(x);
  return `${passing}<strong${label !== 'I rute' ? ' class="neutral-status"' : ''}>${esc(label)}</strong>${forecast ? `<small>${esc(forecast)}</small>` : graph}`;
}

// Bane NORs prognose for tog som ikke har startet ennå (ikke en faktisk forsinkelse).
function forecastNote(x) {
  const delay = Number(x.forecast_delay_minutes);
  return String(x.status || '') === 'Planlagt' && Number.isFinite(delay) && delay >= 1 ? `Prognose +${delay} min` : '';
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

function renderGraphSourceNotice(items) {
  const notice = $('graph-source-notice');
  if (!notice) return;
  const graphItems = items.filter(isGraphSourced);
  notice.hidden = !graphItems.length;
  if (!graphItems.length) return;
  const times = graphItems.map(x => new Date(x.graph_checked_at || '')).filter(d => !Number.isNaN(d.getTime()));
  const latest = times.length ? new Date(Math.max(...times)) : null;
  const when = latest ? `${localDate(latest) === localDate(new Date()) ? '' : `${osloDayMonthFmt.format(latest)} `}kl. ${localTime(latest)}` : '';
  notice.innerHTML = `<span class="graph-source-icon" aria-hidden="true">i</span><span>Rutegraf-tog er hentet${when ? ` <span class="nowrap">${esc(when)}</span>` : ' fra Bane NOR'} · <span class="nowrap">ingen sanntidsdata</span></span>`;
}

function mobileStatus(x) {
  const s = String(x.status || '');
  const status = (label, detail='', neutral=false) => `<strong class="mc-st${neutral ? ' neutral' : ''}">${esc(label)}</strong>${detail ? `<small>${esc(detail)}</small>` : ''}`;
  if (s.includes('Innstilt') && shouldApplyGraphCancellationDetail(x)) {
    const line = graphLineNumber(x);
    return status('Innstilt', line ? `Rutegraf ${line}` : 'Rutegraf');
  }
  if (x.graph_only) {
    const line = graphLineNumber(x);
    return status(line ? `Rutegraf ${line}` : 'Rutegraf', '', true);
  }
  if (s.includes('Innstilt')) return status('Innstilt');
  if (s.includes('Forsinket')) {
    const match = s.match(/\+(\d+) min/);
    return status(match ? `+${match[1]} min` : 'Forsinket', x.planned_time ? `Planlagt ${x.planned_time}` : '');
  }
  if (s.includes('Passert')) return status('Passert');
  if (s.includes('Ankommet')) return status('Ankommet');
  const label = s || 'I rute';
  return status(label, forecastNote(x) || (x.graph_fallback ? 'Fra rutegraf' : ''), label !== 'I rute');
}

// «om 8 min» for dagens tog som ikke har gått ennå.
function countdownLabel(x) {
  if (/Innstilt|Passert|Ankommet/.test(String(x.status || ''))) return '';
  const now = new Date();
  if ($('date').value !== localDate(now) || x.day_offset) return '';
  const [h, m] = String(x.time || '').split(':').map(Number);
  const [nh, nm] = localTime(now).split(':').map(Number);
  if (![h, m, nh, nm].every(Number.isFinite)) return '';
  const diff = h * 60 + m - (nh * 60 + nm);
  if (diff < 0 || diff > 180) return '';
  if (diff === 0) return 'Nå';
  return diff < 60 ? `om ${diff} min` : `om ${Math.floor(diff / 60)} t ${diff % 60} min`;
}

function lastSeenLabel(x) {
  return x.current_location && !x.graph_only ? `Sist registrert: ${x.current_location}` : '';
}

// Visning e og f: rolig tabell med samme innhold som mobilkortet.
const cleanLayout = tableLayout === 'e' || tableLayout === 'f';
const pairedRows = () => tableLayout === 'f' && boardMode === 'both';

function renderCleanHead() {
  const time = boardMode === 'arrival' ? 'Ankomst' : boardMode === 'departure' ? 'Avgang' : 'Tid';
  const first = pairedRows() ? '<th class="k-time">Ankomst</th><th class="k-time">Avgang</th>'
    : `<th id="time-heading" class="k-time">${time}</th>${boardMode === 'both' ? '<th class="k-event"></th>' : ''}`;
  document.querySelector('#table-panel thead').innerHTML = `<tr>${first}<th class="k-train">Tog</th><th class="k-status">Status</th><th class="k-track">Spor</th></tr>`;
}

function cleanTime(x) {
  if (!x) return '<span class="ct-none">–</span>';
  const cancelled = String(x.status || '').includes('Innstilt');
  const delayed = String(x.status || '').includes('Forsinket');
  const time = cancelled ? (x.planned_time || x.time) : x.time;
  const planned = delayed && x.planned_time && x.planned_time !== x.time ? `<small>Planlagt ${esc(x.planned_time)}</small>` : '';
  return `<span class="ct ${rowClass(x)}"><b>${esc(time)}</b>${planned}</span>`;
}

function cleanTrain(x) {
  const line = x.line && x.line !== '-' && !/^graf\b/i.test(String(x.line)) ? ` · ${esc(x.line)}` : '';
  const category = filterCategory(x);
  const type = category && category !== 'Persontog' ? ` · ${esc(category)}` : '';
  return `<div class="cr-route">${esc(x.origin)} <i>→</i> ${esc(x.destination)}</div><div class="cr-meta"><b>${esc(x.train_no)}</b> · ${esc(mobileOperator(x))}${line}${type}</div>${unconfirmedNote(x)}`;
}

function cleanRow(primary, key, timeCells) {
  const platform = String(primary.platform || '').trim();
  return `<tr class="train-row ${rowClass(primary)}${key === selectedTrainKey ? ' selected' : ''}" tabindex="0" data-id="${esc(key)}">
    ${timeCells}
    <td class="k-train-cell">${cleanTrain(primary)}</td>
    <td class="k-status-cell"><div class="mc-status">${mobileStatus({...primary, planned_time: ''})}</div></td>
    <td class="d-track"><b>${esc(platform || '–')}</b>${primary.passing ? '<small>Passerer</small>' : ''}</td>
    ${mobileCard(primary)}
  </tr>`;
}

function cleanRowE(x, key) {
  const event = boardMode === 'both' ? `<td class="k-event-cell">${x.event_type === 'arrival' ? 'Ankomst' : x.event_type === 'graph' ? 'Rutegraf' : 'Avgang'}</td>` : '';
  return cleanRow(x, key, `<td class="k-time-cell">${cleanTime(x)}</td>${event}`);
}

// Slår sammen ankomst og avgang for samme tog og samme besøk til én rad.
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

function cleanRowF(pair) {
  const primary = pair.dep || pair.arr;
  const mainCard = pair.dep || pair.arr;
  return cleanRow(primary, trainItemKey(mainCard), `<td class="k-time-cell">${cleanTime(pair.arr)}</td><td class="k-time-cell">${cleanTime(pair.dep)}</td>`);
}

// Visning d: tabellrad med egen kolonne for ankomst/avgang og spor helt til høyre.
function tableRowD(x, key) {
  const cancelled = String(x.status || '').includes('Innstilt');
  const delayed = String(x.status || '').includes('Forsinket');
  const time = cancelled ? (x.planned_time || x.time) : x.time;
  const planned = delayed && x.planned_time && x.planned_time !== x.time ? `<small>Planlagt ${esc(x.planned_time)}</small>` : '';
  const eventType = x.event_type === 'arrival' ? 'arrival' : x.event_type === 'graph' ? 'graph' : 'departure';
  const eventLabel = eventType === 'arrival' ? 'Ankomst' : eventType === 'graph' ? 'Rutegraf' : 'Avgang';
  const operator = String(x.operator || '').trim();
  const platform = String(x.platform || '').trim();
  const seen = lastSeenLabel(x);
  return `<tr class="train-row ${rowClass(x)}${key === selectedTrainKey ? ' selected' : ''}" tabindex="0" data-id="${esc(key)}">
    <td class="d-time"><span class="main-time">${esc(time)}</span>${planned}</td>
    <td class="d-event"><span class="event-kind ${eventType}">${eventLabel}</span></td>
    <td class="trainno train-cell">${esc(x.train_no)}${x.line && x.line !== '-' ? `<small>${esc(x.line)}</small>` : ''}</td>
    <td class="type-text type-cell">${esc(filterCategory(x))}</td>
    <td class="operator-cell">${esc(operator)}</td>
    <td class="direction route-cell">${esc(x.origin)} <span>→</span> ${esc(x.destination)}${seen ? `<small class="d-seen">${esc(seen)}</small>` : ''}${unconfirmedNote(x)}</td>
    <td class="status-text status-cell">${statusCell(x)}</td>
    <td class="d-track"><b>${esc(platform || '–')}</b></td>
    ${mobileCard(x)}
  </tr>`;
}

function mobileCard(x) {
  const cancelled = String(x.status || '').includes('Innstilt');
  const time = cancelled ? (x.planned_time || x.time) : x.time;
  const event = boardMode === 'both' ? `<small>${x.event_type === 'arrival' ? 'Ankomst' : 'Avgang'}</small>` : '';
  const line = x.line && x.line !== '-' && !/^graf\b/i.test(String(x.line)) ? ` · ${esc(x.line)}` : '';
  const platform = String(x.platform || '').trim();
  const when = countdownLabel(x);
  const seen = lastSeenLabel(x);
  const eventType = x.event_type === 'arrival' ? 'arrival' : x.event_type === 'graph' ? 'graph' : 'departure';
  const eventChip = boardMode === 'both' && eventType !== 'graph' ? `<span class="event-kind ${eventType}">${eventType === 'arrival' ? 'Ankomst' : 'Avgang'}</span>` : '';
  return `<td class="mcard">
      <div class="mc-time"><b>${esc(time)}</b>${event}${when ? `<small class="mc-when">${esc(when)}</small>` : ''}</div>
      <div class="mc-main"><div class="mc-route">${esc(x.origin)} <i>→</i> ${esc(x.destination)}</div><div class="mc-meta"><b>${esc(x.train_no)}</b> · ${esc(mobileOperator(x))}${line}</div>${seen ? `<div class="mc-seen">${esc(seen)}</div>` : ''}${unconfirmedNote(x).replace('unconfirmed-note','mc-note')}</div>
      <div class="mc-info"><div class="mc-chips">${eventChip}<span class="mc-chip">${esc(filterCategory(x))}</span></div>${seen ? `<small>${esc(seen)}</small>` : ''}</div>
      <div class="mc-status">${mobileStatus(x)}</div>
      <div class="mc-track"><small>Spor</small><b>${esc(platform || '–')}</b>${x.passing ? '<em>Passerer</em>' : ''}</div>
    </td>`;
}

function unconfirmedNote(x) {
  const remaining=Number(x.unconfirmed_remaining_minutes);
  if(!Number.isFinite(remaining) || remaining<=0) return '';
  return `<small class="unconfirmed-note">Ingen ny info mottatt · fjernes om ${remaining} min</small>`;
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
  if (d.realtime_unavailable) parts.push('Sanntid utilgjengelig');
  // Bane NOR har publisert nye rutegrafer som serveren ikke har tolket ennå.
  // Det dekker også grafer som mangler av samme grunn.
  if (Number(d.graphs_pending) > 0) parts.push('Bane NOR har nettopp lagt ut nye rutegrafer for denne dagen, og vi er ikke ferdige med å tolke dem. Inntil da vises togene slik de sto i forrige rutegraf, så noen tog kan ha fått nye tider, være innstilt eller være lagt til uten at det vises her ennå. For helt oppdatert informasjon kan du se på rutegrafene selv under «Velg rutegraf fra Bane NOR» lenger opp på siden.');
  else if (Number(d.graphs_expected) > 0 && Number(d.graphs_loaded) < Number(d.graphs_expected)) parts.push('Noen rutegrafer mangler');
  $('data-warning').hidden = !parts.length;
  $('data-warning').innerHTML = parts.length ? `<span class="data-warning-icon" aria-hidden="true">!</span><span>${esc(parts.join(' · '))}</span>` : '';
}

// Store lister vises i porsjoner for å holde siden rask på mobil.
const ROW_PAGE_SIZE = 150;
let visibleRowCount = ROW_PAGE_SIZE;

function filteredTrainItems() {
  return lastTrainItems.filter(x => !hiddenCategories.has(filterCategory(x)) && !hiddenTracks.has(trackKey(x)));
}

function bindTrainRows() {
  $('rows').querySelectorAll('.train-row').forEach(row => {
    const open = () => openDetail(row.dataset.id);
    row.addEventListener('click', open);
    row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  });
}

function renderTrainRows() {
  const items = filteredTrainItems();
  if (cleanLayout) renderCleanHead();
  if (!items.length) {
    renderGraphSourceNotice([]);
    const noTrains = boardMode === 'arrival' ? 'Ingen ankomster funnet i valgt tidsrom.'
      : boardMode === 'departure' ? 'Ingen avganger funnet i valgt tidsrom.' : 'Ingen ankomster eller avganger funnet i valgt tidsrom.';
    $('rows').innerHTML = `<tr><td colspan="${document.querySelectorAll('#table-panel thead th').length}" class="empty">${lastTrainItems.length ? 'Ingen tog samsvarer med filteret.' : noTrains}</td></tr>`;
    $('show-more').hidden = true;
    $('next-day').classList.remove('waiting');
    updateFilterSummary();
    return;
  }
  renderGraphSourceNotice(items);
  if (cleanLayout) {
    const units = pairedRows() ? pairEvents(items) : items;
    const left = Math.max(0, units.length - visibleRowCount);
    $('show-more').hidden = !left;
    $('show-more-btn').textContent = `Vis flere tog (${left} til)`;
    $('next-day').classList.toggle('waiting', left > 0);
    $('rows').innerHTML = units.slice(0, visibleRowCount).map(unit => pairedRows() ? cleanRowF(unit) : cleanRowE(unit, trainItemKey(unit))).join('');
    bindTrainRows();
    updateFilterSummary();
    return;
  }
  const remaining = Math.max(0, items.length - visibleRowCount);
  $('show-more').hidden = !remaining;
  $('show-more-btn').textContent = `Vis flere tog (${remaining} til)`;
  $('next-day').classList.toggle('waiting', remaining > 0);
  const split = wideLayout === 'b' && boardMode === 'both';
  $('table-panel').classList.toggle('split', split);
  $('table-panel').classList.toggle('no-event', boardMode !== 'both');
  const shown = items.slice(0, visibleRowCount);
  const count = type => shown.filter(x => (x.event_type === 'arrival') === (type === 'arrival')).length;
  const splitHeads = split ? `<tr class="split-head arrival"><td>Ankomst <span>${count('arrival')}</span></td></tr><tr class="split-head departure"><td>Avgang <span>${count('departure')}</span></td></tr>` : '';
  $('rows').innerHTML = splitHeads + shown.map(x => {
    const operator=String(x.operator || '').trim();
    const platform=String(x.platform || '').trim();
    const key = trainItemKey(x);
    if (tableLayout) return tableRowD(x, key);
    return `<tr class="train-row ${rowClass(x)}${split ? ` ev-${x.event_type === 'arrival' ? 'arrival' : 'departure'}` : ''}${key === selectedTrainKey ? ' selected' : ''}" tabindex="0" data-id="${esc(key)}">
    <td class="time time-cell">${timeCell(x)}</td>
    <td class="trainno train-cell">${esc(x.train_no)}${x.line && x.line !== '-' ? `<small>${esc(x.line)}</small>` : ''}</td>
    <td class="track-cell">${platform ? `<span class="track-value"><span class="track-label">Spor </span>${esc(platform)}</span>` : ''}${x.passing ? '<span class="passing-label">Passerende</span>' : ''}</td>
    <td class="type-text type-cell">${esc(filterCategory(x))}${operator ? `<span class="mobile-operator"> · ${esc(operator)}</span>` : ''}</td>
    <td class="operator-cell">${esc(operator)}</td>
    <td class="direction route-cell">${esc(x.origin)} <span>→</span> ${esc(x.destination)}${unconfirmedNote(x)}</td>
    <td class="status-text status-cell">${statusCell(x)}</td>
    ${mobileCard(x)}
  </tr>`;
  }).join('');
  bindTrainRows();
  updateFilterSummary();
  syncSidePanel();
}

// Visning c: på brede skjermer vises togdetaljene i et fast panel til høyre.
function useSidePanel() {
  return wideLayout === 'c' && Boolean(sidePanelQuery?.matches);
}

function boardOverview() {
  const items = filteredTrainItems();
  const has = text => items.filter(x => String(x.status || '').includes(text)).length;
  const next = items.find(x => countdownLabel(x));
  const stat = (value, label, cls='') => `<div class="side-stat ${cls}"><b>${value}</b><span>${label}</span></div>`;
  return `<div class="side-empty">
    <div class="kicker">Oversikt</div>
    <h2>${esc($('location').value.trim() || 'Valgt sted')}</h2>
    <div class="side-stats">${stat(items.length, 'tog i listen')}${stat(has('Forsinket'), 'forsinket', 'warn')}${stat(has('Innstilt'), 'innstilt', 'bad')}</div>
    ${next ? `<div class="side-next"><span>Neste tog</span><strong>${esc(next.time)} · ${esc(next.origin)} → ${esc(next.destination)}</strong><small>Tog ${esc(next.train_no)}${next.platform ? ` · spor ${esc(next.platform)}` : ''} · ${esc(countdownLabel(next))}</small></div>` : ''}
    <p class="muted">Velg et tog i listen for å se hele ruten, siste registrerte punkt og spor underveis.</p>
  </div>`;
}

function syncSidePanel() {
  if (wideLayout !== 'c') return;
  const dialog = $('detail');
  const want = useSidePanel() && !$('results').hidden && !$('overview-view').hidden && !$('table-panel').hidden;
  document.documentElement.classList.toggle('side-panel', want);
  if (want && !selectedTrainKey) $('detail-content').innerHTML = boardOverview();
  if (want && !dialog.open) dialog.show();
  if (!want && dialog.open && !dialog.matches(':modal')) dialog.close();
}
// Hold «om X min» oppdatert i de brede visningene.
if (wideLayout) setInterval(() => { if (!$('results').hidden && lastTrainItems.length) renderTrainRows(); }, 60000);
sidePanelQuery?.addEventListener?.('change', () => { if (!useSidePanel()) selectedTrainKey = null; syncSidePanel(); });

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
  });
}

function resetFilters() {
  hiddenCategories.clear();
  hiddenTracks.clear();
  renderFilterOptions();
  renderTrainRows();
}

function applyTrainData(d) {
  lastDataSignature = dataSignature(d);
  $('update-notice').hidden = true;
  if (d.location_code) $('location').dataset.code = d.location_code;
  if (d.location) $('location').value = d.location;
  if (activeLocationCode && d.location_code && activeLocationCode !== d.location_code) {
    hiddenCategories.clear();
    hiddenTracks.clear();
  }
  activeLocationCode = d.location_code || activeLocationCode;
  lastTrainItems = d.items || [];
  visibleRowCount = ROW_PAGE_SIZE;
  renderDataWarning(d);
  lastOperationalNotices = d.operational_notices || [];
  renderOperationalNotices();
  $('source').textContent = 'Oppdater';
  $('updated').textContent = formatSourceTime(d.source_time);
  $('welcome').hidden = true;
  $('results').hidden = false;
  $('results').removeAttribute('aria-busy');
  $('train-loading').hidden = true;
  $('table-panel').hidden = false;
  renderTrainRows();
  updateNextDayButton();
}

async function loadRouteGraphs(requestId) {
  const locationCode=$('location').dataset.code || '';
  const locationName=$('location').value.trim() || locationCode;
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

async function loadTrains(allowModeFallback=true) {
  const requestId = ++loadRequestId;
  if (autoFromNow && $('date').value === localDate(new Date())) {
    $('from').value = localTime(new Date());
    syncPickerButtons();
  }
  const locationName = $('location').value.trim();
  $('welcome').hidden = true;
  $('results').hidden = false;
  $('results').setAttribute('aria-busy','true');
  $('train-loading-location').textContent = locationName ? `Valgt sted: ${locationName}` : 'Valgt sted';
  $('train-loading').hidden = false;
  $('table-panel').hidden = true;
  $('next-day').hidden = true;
  $('show-more').hidden = true;
  $('data-warning').hidden = true;
  $('update-notice').hidden = true;
  loadRouteGraphs(requestId);
  try {
    let d = await queryTrains(currentTrainQuery());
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
    applyTrainData(d);
  } catch (e) {
    if (requestId !== loadRequestId) return;
    $('welcome').hidden = true;
    $('results').hidden = false;
    $('results').removeAttribute('aria-busy');
    $('train-loading').hidden = true;
    $('table-panel').hidden = false;
    $('rows').innerHTML = `<tr><td colspan="7" class="empty error">${esc(e.message)}</td></tr>`;
  }
}
function routeEventTime(label, actual, expected, planned) {
  if (actual) return `${label==='ank.'?'Ank.':'Avg.'} ${esc(actual)}`;
  if (expected) return `Forventet ${label} ${esc(expected)}`;
  if (planned) return `Planlagt ${label} ${esc(planned)}`;
  return '';
}
function routeTime(stop) {
  const arrival=routeEventTime('ank.',stop.actual_arrival,stop.expected_arrival,stop.planned_arrival);
  const departure=routeEventTime('avg.',stop.actual_departure,stop.expected_departure,stop.planned_departure);
  const events=[arrival,departure].filter(Boolean);
  if(events.length) return events.join(' · ');
  if (stop.actual) return `${esc(stop.actual)}`;
  if (stop.expected) return `Forventet ${esc(stop.expected)}`;
  if (stop.planned && stop.planned_date) {
    const date=new Date(`${stop.planned_date}T12:00:00Z`);
    const label=Number.isNaN(date.getTime()) ? stop.planned_date : noticeDateFmt.format(date);
    return `Planlagt ${esc(label)} kl. ${esc(stop.planned)}`;
  }
  if (stop.passing && stop.planned) return `Planlagt passering ${esc(stop.planned)}`;
  if (stop.planned) return `Planlagt ${esc(stop.planned)}`;
  return 'Tid ikke oppgitt';
}

async function openDetail(itemKey, force=false) {
  const dialog = $('detail');
  $('detail-content').innerHTML = '<div class="detail-loading"><span class="spinner"></span> Henter togrute …</div>';
  if (useSidePanel()) {
    selectedTrainKey = itemKey;
    $('rows').querySelectorAll('.train-row').forEach(row => row.classList.toggle('selected', row.dataset.id === itemKey));
    if (!dialog.open) dialog.show();
  } else if (!dialog.open) dialog.showModal();
  try {
    const item = lastTrainItems.find(x => trainItemKey(x) === itemKey) || null;
    const journeyId = item?.journey_id || itemKey;
    const x = await trainDetail({
      journeyId,
      date: $('date').value,
      locationCode: $('location').dataset.code || '',
      locationName: $('location').value.trim(),
      today: localDate(new Date()),
      item,
      force,
    });
    if (!x) throw new Error('Toget finnes ikke lenger i datasettet');
    if (shouldApplyGraphCancellationDetail(item)) {
      Object.assign(x,markGraphCancelledDetail(x),{source_url:item.graph_url || x.source_url});
    }
    const route = (x.route || []).map(stop => {
      const cls = stop.state === 'current' ? 'current' : stop.state === 'recorded' ? 'passed' : 'upcoming';
      const code = stop.code && stop.code !== stop.name ? ` <small>(${esc(stop.code)})</small>` : '';
      return `<div class="route-stop ${cls} ${stop.selected ? 'selected' : ''}">
        <div class="route-marker"></div>
        <div><strong>${esc(stop.name)}${code}${stop.passing ? '<em class="passing-badge">Passerende</em>' : ''}</strong>
        <span>${routeTime(stop)}${stop.platform ? ` · spor ${esc(stop.platform)}` : ''}${stop.status === 'Innstilt' ? ' · innstilt' : ''}</span></div>
      </div>`;
    }).join('');
    let graphLinks=[];
    try { graphLinks=await trainGraphsForJourney($('location').dataset.code || '',$('date').value,x.route || []); } catch {}
    const sourceUrl=x.source_url || item?.graph_url;
    if(sourceUrl) {
      const sourceLine=Number(new URL(sourceUrl).searchParams.get('selectLine'));
      const known=graphLinks.find(link=>link.line===sourceLine);
      graphLinks=[{line:sourceLine,name:known?.name || dailyGraphName(sourceLine),url:sourceUrl},...graphLinks.filter(link=>link.url!==sourceUrl)];
    }
    const sourceLinks=graphLinks.length ? `<div class="detail-source-links"><span>Rutegraf hos Bane NOR</span>${graphLinks.map(link=>
      `<a class="detail-source-link" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(link.name)} <span aria-hidden="true">↗</span></a>`
    ).join('')}</div>` : '';
    $('detail-content').innerHTML = `
      <div class="detail-head"><div><div class="kicker">${esc(filterCategory(x))}</div><h2>Tog ${esc(x.train_no)}</h2>${x.origin || x.destination ? `<p>${esc(x.origin)} → ${esc(x.destination)}</p>` : ''}</div><button id="detail-refresh" class="detail-refresh" type="button">Oppdater</button></div>
      <div class="detail-grid">
        ${x.operator ? `<div><span>Operatør</span><strong>${esc(x.operator)}</strong></div>` : ''}
        <div><span>Status ved valgt punkt</span><strong>${x.passing ? 'Passerende · ' : ''}${esc(x.status)}</strong></div>
        ${x.passing ? '<div><span>Stopp ved valgt punkt</span><strong>Nei – passerer uten stopp</strong></div>' : ''}
        <div><span>Siste registrerte punkt</span><strong>${esc(x.current_location)}</strong></div>
      </div>
      ${x.limited ? '<p class="muted detail-limited">Bane NOR har ikke publisert hele ruten for dette toget. Viser det som er kjent fra valgt sted.</p>' : ''}
      ${sourceLinks}
      <h3>Rute</h3>
      <div class="route">${route || '<p class="muted">Ingen rutepunkter tilgjengelig.</p>'}</div>`;
    const refresh = $('detail-refresh');
    if (refresh) refresh.onclick = () => openDetail(itemKey, true);
  } catch (e) {
    $('detail-content').innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}
$('location').addEventListener('input', () => {
  $('location').dataset.code = '';
  $('location').dataset.kind = '';
  $('blockpost-notice').hidden = true;
  lastOperationalNotices = [];
  renderOperationalNotices();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(updateSuggestions, 120);
});

$('location').addEventListener('focus', () => {
  if ($('location').value.trim()) updateSuggestions();
});

$('location').addEventListener('keydown', e => {
  if ($('suggestions').hidden || !suggestions.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); activeSuggestion = Math.min(activeSuggestion + 1, suggestions.length - 1); drawSuggestions(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); activeSuggestion = Math.max(activeSuggestion - 1, 0); drawSuggestions(); }
  if (e.key === 'Enter' && activeSuggestion >= 0) { e.preventDefault(); chooseSuggestion(activeSuggestion); }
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
// «Neste døgn»: samme sted, neste dato, hele døgnet (00:00–23:59).
const nextDayLabelFmt = new Intl.DateTimeFormat('nb-NO',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long'});
function nextDateString(value) {
  const [y,m,d] = String(value).split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0,10);
}
function updateNextDayButton() {
  const date = $('date').value;
  if (!date || !$('location').dataset.code) { $('next-day').hidden = true; return; }
  const [y,m,d] = nextDateString(date).split('-').map(Number);
  $('next-day-label').textContent = nextDayLabelFmt.format(new Date(Date.UTC(y, m - 1, d)));
  $('next-day').hidden = false;
}
$('show-more-btn').addEventListener('click', () => {
  visibleRowCount += ROW_PAGE_SIZE;
  renderTrainRows();
});
$('next-day-btn').addEventListener('click', () => {
  $('date').value = nextDateString($('date').value);
  $('from').value = '00:00';
  $('to').value = '23:59';
  autoFromNow = false;
  syncPickerButtons();
  $('results').scrollIntoView({behavior:'smooth', block:'start'});
  loadTrains();
});

function syncPickerButtons() {
  $('date-display').textContent = formatDateButton($('date').value);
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
    cells+=`<button type="button" class="calendar-day${active}" data-date="${val}">${d}</button>`;
  }
  $('picker-title').textContent='Velg dato';
  $('picker-body').innerHTML=`<div class="calendar-nav"><button id="cal-prev" type="button">‹</button><strong>${monthNames[m]} ${y}</strong><button id="cal-next" type="button">›</button></div><div class="weekdays"><span>Ma</span><span>Ti</span><span>On</span><span>To</span><span>Fr</span><span>Lø</span><span>Sø</span></div><div class="calendar-grid">${cells}</div>`;
  $('cal-prev').onclick=()=>{calendarCursor=new Date(y,m-1,1);renderCalendar();};
  $('cal-next').onclick=()=>{calendarCursor=new Date(y,m+1,1);renderCalendar();};
  document.querySelectorAll('.calendar-day').forEach(b=>b.onclick=()=>{
    $('date').value=b.dataset.date;
    if ($('date').value===localDate(new Date())) { $('from').value=localTime(new Date()); autoFromNow=true; }
    else { $('from').value='00:00'; autoFromNow=false; }
    syncPickerButtons(); $('value-picker').close();
    if ($('location').dataset.code) loadTrains();
  });
}
$('date-display').onclick=openDatePicker;
for(const target of ['from','to']) $(target).addEventListener('change',()=>{
  if(!$(target).value) return;
  if(target==='from') autoFromNow=false;
  syncPickerButtons();
  if($('location').dataset.code) loadTrains();
});
$('picker-close').onclick=()=>$('value-picker').close();
$('value-picker').addEventListener('click',e=>{if(e.target===$('value-picker')) $('value-picker').close();});
$('date').value = localDate(new Date());
$('from').value = localTime(new Date());
$('to').value = '23:59';
syncPickerButtons();
$('close-detail').addEventListener('click', () => {
  if (useSidePanel()) { selectedTrainKey = null; $('rows').querySelectorAll('.train-row.selected').forEach(row => row.classList.remove('selected')); syncSidePanel(); return; }
  $('detail').close();
});
$('detail').addEventListener('click', e => { if (e.target === $('detail') && $('detail').matches(':modal')) $('detail').close(); });

async function useMyLocation() {
  const btn = $('locate');
  if (!navigator.geolocation) { alert('Posisjon støttes ikke i denne nettleseren.'); return; }
  if (!window.isSecureContext) { alert('Posisjon krever HTTPS.'); return; }
  btn.disabled = true;
  btn.textContent = 'Finner posisjon';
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
    } catch (e) { alert(e.message); }
    finally { btn.disabled = false; btn.textContent = 'Min posisjon'; }
  }, err => {
    const message = err.code === 1 ? 'Du må tillate posisjonstilgang for å bruke denne funksjonen.' : 'Kunne ikke hente posisjonen din.';
    alert(message);
    btn.disabled = false; btn.textContent = 'Min posisjon';
  }, {enableHighAccuracy: true, timeout: 12000, maximumAge: 60000});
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

function setMenuOpen(open) {
  siteMenuPanel.hidden = !open;
  menuToggle.setAttribute('aria-expanded', String(open));
  menuToggle.setAttribute('aria-label', open ? 'Lukk meny' : 'Åpne meny');
  if (open) $('open-train-map').focus();
}

function showTrainMap() {
  setMenuOpen(false);
  $('overview-view').hidden = true;
  $('train-map-view').hidden = false;
  if (!trainMapFrame.src) trainMapFrame.src = trainMapFrame.dataset.src;
  history.replaceState(null, '', '#togkart');
  $('close-train-map').focus();
  syncSidePanel();
}

function hideTrainMap() {
  $('train-map-view').hidden = true;
  $('overview-view').hidden = false;
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  menuToggle.focus();
  syncSidePanel();
}

menuToggle.addEventListener('click', () => setMenuOpen(siteMenuPanel.hidden));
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
    setMenuOpen(false);
    menuToggle.focus();
  }
});
if (location.hash === '#togkart') showTrainMap();

async function checkForUpdates() {
  if (updateCheckRunning || $('results').hidden || !$('location').dataset.code) return;
  if ($('date').value !== localDate(new Date()) || document.hidden) return;
  updateCheckRunning = true;
  try {
    const requestedCode = $('location').dataset.code;
    const checkFrom = autoFromNow ? localTime(new Date()) : ($('from').value || '00:00');
    const d = await queryTrains(currentTrainQuery(checkFrom));
    const signature = dataSignature(d);
    if ($('location').dataset.code !== requestedCode) return;
    if (lastDataSignature !== null && signature !== lastDataSignature) $('update-notice').hidden = false;
  } catch (_) {
    // Bakgrunnssjekk skal aldri forstyrre brukeren.
  } finally {
    updateCheckRunning = false;
  }
}


$('filter-open').addEventListener('click', () => { renderFilterOptions(); $('filter-dialog').showModal(); });
$('filter-close').addEventListener('click', () => $('filter-dialog').close());
$('filter-done').addEventListener('click', () => $('filter-dialog').close());
$('filter-reset').addEventListener('click', resetFilters);
$('filter-dialog').addEventListener('click', e => { if (e.target === $('filter-dialog')) $('filter-dialog').close(); });

function updateBoardModeControls() {
  for(const [id,mode] of [['show-arrivals','arrival'],['show-departures','departure'],['show-both','both']]) {
    const active=boardMode===mode;
    $(id).classList.toggle('active',active);
    $(id).setAttribute('aria-pressed',String(active));
  }
  if ($('time-heading')) $('time-heading').textContent = boardMode === 'arrival' ? 'Ankomst' : boardMode === 'departure' ? 'Avgang' : 'Tid';
}

function setBoardMode(mode) {
  if (!['arrival','departure','both'].includes(mode)) return;
  boardMode = mode;
  boardModeManuallySelected = true;
  updateBoardModeControls();
  if ($('location').dataset.code) loadTrains(false);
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

$('apply-update').addEventListener('click', refreshTrains);

setInterval(checkForUpdates, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdates(); });
