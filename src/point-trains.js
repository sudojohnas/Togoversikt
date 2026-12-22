// Work trains without fixed times along the way. The daily graphs draw them
// in pieces: the train number at a station with a time (55219: Røros 08:34,
// Tynset 09:35), or a short line where the time is fixed and a point where it
// ends (53129: Voss 05:15 to Bulken 05:28, then Arna 09:15). Nothing is said
// about when the train is anywhere in between.
//
// The pieces of one train in one graph are put together, in time order, and
// the stations between two pieces are filled in, without times, from the
// other trains that run there in the same graph. Only when it is safe:
//  - it is a work train, and every piece of it is in this one graph,
//  - the pieces follow each other in time, each one after the one before,
//  - between two pieces at different stations, other trains in the graph run
//    between the two, so the stations in between are known.
// A work train that holds a stretch of line (54722 Berg–Ingedal, drawn as
// occupying it) does not run from one end to the other: it is not shown as a
// train, only in the OBS notice. Otherwise the train cannot be read and is
// not shown either: one point alone
// (54679 Fredrikstad 04:30), a point at the station where the piece before
// it ended (53344 Myrdal 07:00 and 15:13: a work train that holds the line
// there, which the OBS notice tells of), or no known way between two pieces.
// Pieces close to midnight are left as they are: they can be part of a train
// in the graph of the day before or after.

export const POINT_TRAIN_EDGE_MINUTES = 60;
export const POINT_TRAIN_MAX_PIECES = 4;
// Pieces of one train drawn twice (where graph pages or graphs meet).
const SAME_MINUTES = 2;
// The longest a train stands at a station between two drawn lines, as when
// the pieces are followed (GRAPH_TRAIN_SAME_STATION_GAP).
const SAME_STATION_GAP = 120;

const minuteOf = stop => Number(stop?.minute);
const sameStop = (a, b) => a.code === b.code && Math.abs(minuteOf(a) - minuteOf(b)) <= SAME_MINUTES;

// The stations between two others, as the other trains in the graph run
// there: the sequence most of them have, and the longest of those if more
// than one is as common. Null when no train runs between the two.
export function stationsBetween(trains, from, to, trainNo) {
  const counts = new Map();
  for (const train of trains) {
    if (String(train.train_no) === String(trainNo)) continue;
    const codes = (train.route || []).map(stop => stop.code);
    const a = codes.indexOf(from), b = codes.indexOf(to);
    if (a < 0 || b < 0 || a === b) continue;
    // A train that passes one of the two twice does not tell the way between.
    if (codes.lastIndexOf(from) !== a || codes.lastIndexOf(to) !== b) continue;
    const between = a < b ? codes.slice(a + 1, b) : codes.slice(b + 1, a).reverse();
    const key = between.join(',');
    counts.set(key, {between, count: (counts.get(key)?.count || 0) + 1});
  }
  if (!counts.size) return null;
  return [...counts.values()].sort((x, y) => y.count - x.count || y.between.length - x.between.length)[0].between;
}

// The pieces of one train number in one graph, each once: a piece drawn
// twice (graph parts that overlap) is kept in its longest form.
export function ownPieces(trains, trainNo) {
  const pieces = [];
  const own = trains.filter(train => String(train.train_no) === String(trainNo) && train.route?.length)
    .sort((a, b) => b.route.length - a.route.length);
  for (const train of own) {
    if (pieces.some(piece => train.route.every(stop => piece.route.some(other => sameStop(stop, other))))) continue;
    pieces.push(train);
  }
  return pieces.sort((a, b) => minuteOf(a.route[0]) - minuteOf(b.route[0]));
}

// Reads one train number in one graph (one line, one day: every part of it).
// Null when there is nothing to read: one drawn line, or not a work train;
// it is then followed as usual. {edge: true} near midnight, also left as it
// is. {safe: true, train} with the route put together, the stations filled
// in without times marked untimed, or {safe: false, reason}.
export function readWorkTrainPieces(trains, trainNo, sections = []) {
  const pieces = ownPieces(trains, trainNo);
  if (!pieces.length || (pieces.length === 1 && pieces[0].route.length > 1)) return null;
  if (!pieces.every(piece => piece.work_hint)) return null;
  if (sections.some(section => String(section.train_no) === String(trainNo))) return {safe: false, reason: 'holds-line'};
  const stops = pieces.flatMap(piece => piece.route);
  if (stops.some(stop => !Number.isFinite(minuteOf(stop)) || minuteOf(stop) < POINT_TRAIN_EDGE_MINUTES ||
    minuteOf(stop) > 24 * 60 - POINT_TRAIN_EDGE_MINUTES)) return {edge: true};
  if (pieces.length === 1) return {safe: false, reason: 'one-point'};
  if (pieces.length > POINT_TRAIN_MAX_PIECES) return {safe: false, reason: 'more-pieces'};
  const cancelled = pieces.every(piece => piece.cancelled_hint || piece.route.every(stop => stop.cancelled));
  const drawn = stop => ({code: stop.code, time: stop.time, minute: minuteOf(stop),
    ...(stop.arrival_time ? {arrival_time: stop.arrival_time, arrival_minute: Number(stop.arrival_minute)} : {})});
  const route = pieces[0].route.map(drawn);
  let filled = false;
  for (const piece of pieces.slice(1)) {
    const last = route.at(-1), first = piece.route[0];
    const gap = minuteOf(first) - minuteOf(last);
    if (gap < 0) return {safe: false, reason: 'overlap'};
    if (last.code === first.code) {
      // A point where the line before it ended says nothing of its own:
      // whether the train stands there, holds the line or goes on is not drawn.
      if (piece.route.length === 1 || route.length === 1 || gap > SAME_STATION_GAP) return {safe: false, reason: 'same-station'};
      route[route.length - 1] = {...drawn(first), arrival_time: last.time, arrival_minute: minuteOf(last)};
      route.push(...piece.route.slice(1).map(drawn));
      continue;
    }
    if (gap === 0) return {safe: false, reason: 'time-order'};
    const between = stationsBetween(trains, last.code, first.code, trainNo);
    if (!between) return {safe: false, reason: 'no-way-between'};
    // The way between must not run through a station the train is drawn at:
    // where it is there, the graph tells, and it is not on that way.
    if (between.some(code => stops.some(stop => stop.code === code))) {
      return {safe: false, reason: 'way-back'};
    }
    route.push(...between.map(code => ({code, time: null, minute: null, untimed: true})), ...piece.route.map(drawn));
    filled = true;
  }
  if (!filled) return null;
  const start = route[0], end = route.at(-1);
  return {safe: true, train: {
    journey_id: `${pieces[0].journey_id || `graph:${pieces[0].line_number}:${trainNo}:${start.time}`}:pieces`,
    train_no: String(trainNo), line_number: pieces[0].line_number,
    origin_code: start.code, destination_code: end.code,
    work_hint: true, cancelled_hint: cancelled, pieces_read: true,
    route: route.map(stop => cancelled ? {...stop, cancelled: true} : stop),
  }};
}

// The times around a station a read train passes without a time: the last
// time before it and the first after it. Null when the train has a time
// there, or does not pass it.
export function untimedWindow(route, code) {
  const index = (route || []).findIndex(stop => stop.code === code && stop.untimed);
  if (index < 0) return null;
  const from = route.slice(0, index).reverse().find(stop => stop.time);
  const to = route.slice(index + 1).find(stop => stop.time);
  return from && to ? {from, to} : null;
}

// The work trains in one graph (one line, one day: every part of it) that
// pass a station without a time there, read safely (55219 Røros–Tynset
// passes Os and Tolga). Each once, with the read route.
export function workTrainsPassing(trains, code, sections = []) {
  const numbers = [...new Set(trains.filter(train => train.work_hint).map(train => String(train.train_no)))];
  return numbers.flatMap(trainNo => {
    if (trains.some(train => String(train.train_no) === trainNo && (train.route || []).some(stop => stop.code === code))) return [];
    const read = readWorkTrainPieces(trains, trainNo, sections);
    return read?.safe && untimedWindow(read.train.route, code) ? [read.train] : [];
  });
}
