// Turns the drawing of a daily route graph into train routes.
//
// A Bane NOR daily graph has time along the x axis and stations as horizontal
// rows. Each train is drawn as a chain of straight line pieces, one piece per
// section between two rows (a horizontal piece is a stop), and the train
// number is written along the line. The pieces of one train touch end to end.
//
// The route of a train is therefore read by first joining the pieces into
// whole lines, then giving each whole line the train number written along it,
// and only then reading where the line crosses the station rows. Reading every
// crossing on its own and asking which number is nearest mixes up trains that
// run close together.

export const TRAIN_COLORS=new Set(['#000000','#010101','#0000ff','#fed349','#ffff00','#ffa54f','#ffaa00','#ff0000']);
export const CANCELLED_TRAIN_COLORS=new Set(['#fed349','#ffff00','#ffa54f','#ffaa00']);
export const WORK_TRAIN_COLORS=new Set(['#0000ff']);
const MAX_TRAIN_LINE_WIDTH=2.5;
// How close two piece ends must be to count as one point on the line.
const NODE_TOLERANCE=0.6;
// How close a crossing must be to a station row to count as on it.
const ROW_TOLERANCE=0.3;
// A train number is written along its line, just beside it on the side the
// text faces up from. Offsets are measured from the line to the middle of the
// text baseline, along the text's up direction.
const LABEL_MIN_OFFSET=-1.5;
const LABEL_MAX_OFFSET=4;
const LABEL_MIN_ALIGNMENT=0.97;
const LABEL_MAX_OUTSIDE=8;
// Pieces of the same train drawn on two pages, or broken by a change of
// style that was not joined, are one journey if they meet within this time.
const SAME_JOURNEY_GAP_MINUTES=3;
// Trains seldom turn back under the same number; when a line could continue
// either way, prefer the way it was already going.
const REVERSAL_PENALTY=5;
const MAX_VERTICAL_LENGTH=15;

export function interpolateHour(x, hours) {
  if(hours.length<2) return null;
  let left=hours[0], right=hours.at(-1);
  for(let i=1;i<hours.length;i++) {
    if(x<=hours[i].x) { left=hours[i-1]; right=hours[i]; break; }
  }
  if(right.x===left.x) return null;
  return left.hour+(x-left.x)*(right.hour-left.hour)/(right.x-left.x);
}

export function clockFromMinute(minute) {
  if(!Number.isFinite(minute) || minute<0 || minute>=1440) return null;
  return `${String(Math.floor(minute/60)).padStart(2,'0')}:${String(minute%60).padStart(2,'0')}`;
}

function styleKey(segment) {
  return `${segment.stroke}|${segment.width}|${(segment.dash || []).join('/')}`;
}

function isHorizontal(segment) {
  return Math.abs(segment.b.y-segment.a.y)<0.05;
}

// The station names in the right margin sit slightly below their rows. Move
// each to the row the train lines actually meet, found from the line ends.
export function snapStationRows(stations, segments) {
  const counts=new Map();
  for(const segment of segments) for(const point of [segment.a,segment.b]) {
    const key=point.y.toFixed(1);
    counts.set(key,(counts.get(key) || 0)+1);
  }
  const ends=[...counts].map(([key,count])=>({y:Number(key),count}));
  const snapped=stations.map(station=>{
    let best=null;
    for(const end of ends) {
      const offset=end.y-station.y;
      if(offset<-0.5 || offset>3.5 || end.count<2) continue;
      if(!best || end.count>best.count) best=end;
    }
    return {...station,snapped_y:best?.y ?? null};
  });
  const offsets=snapped.filter(station=>station.snapped_y!=null).map(station=>station.snapped_y-station.y).sort((a,b)=>a-b);
  const typical=offsets.length ? offsets[Math.floor(offsets.length/2)] : 0;
  const rows=new Map();
  for(const station of snapped) {
    const y=station.snapped_y ?? station.y+typical;
    rows.set(`${station.code}:${y.toFixed(1)}`,{code:station.code,y,...(station.major?{major:true}:{})});
  }
  return [...rows.values()];
}

// Keeps the train-coloured pieces inside the time axis, cut to it, and turns
// every piece to run forwards in time.
export function trainSegments(segments, bounds) {
  const out=[];
  for(const raw of segments) {
    if(!TRAIN_COLORS.has(raw.stroke) || !(raw.width>0) || raw.width>MAX_TRAIN_LINE_WIDTH) continue;
    let a=raw.a, b=raw.b;
    if(b.x<a.x) [a,b]=[b,a];
    if(b.x<bounds.minX || a.x>bounds.maxX) continue;
    if(Math.max(a.y,b.y)<bounds.minY || Math.min(a.y,b.y)>bounds.maxY) continue;
    const dx=b.x-a.x;
    // Two rows close together can be passed within the same instant, but a
    // long vertical line is the frame of the graph.
    if(dx<0.05 && Math.abs(b.y-a.y)>MAX_VERTICAL_LENGTH) continue;
    if(a.x<bounds.minX && dx>0) a={x:bounds.minX,y:a.y+(bounds.minX-a.x)*(b.y-a.y)/dx};
    if(b.x>bounds.maxX && dx>0) b={x:bounds.maxX,y:a.y+(bounds.maxX-a.x)*(b.y-a.y)/(b.x-a.x)};
    if(Math.hypot(b.x-a.x,b.y-a.y)<0.01) continue;
    out.push({...raw,a,b});
  }
  return out;
}

// Joins pieces that touch end to start into whole lines. Where several pieces
// meet in one point, a piece of the same colour and style is preferred, then
// the one that turns the least.
function isVertical(segment) {
  return Math.abs(segment.b.x-segment.a.x)<0.05 && !isHorizontal(segment);
}

// A vertical piece has no direction in time; turn it so that it starts where
// another piece ends.
function orientVerticals(segments) {
  const key=point=>`${Math.round(point.x/NODE_TOLERANCE)}:${Math.round(point.y/NODE_TOLERANCE)}`;
  const ends=new Set(), starts=new Set();
  for(const segment of segments) if(!isVertical(segment)) { ends.add(key(segment.b)); starts.add(key(segment.a)); }
  return segments.map(segment=>{
    if(!isVertical(segment)) return segment;
    const flip=(ends.has(key(segment.b)) && !ends.has(key(segment.a))) || (starts.has(key(segment.a)) && !starts.has(key(segment.b)));
    return flip ? {...segment,a:segment.b,b:segment.a} : segment;
  });
}

export function joinSegments(input) {
  const segments=orientVerticals(input);
  const buckets=new Map();
  const bucketKey=(x,y)=>`${Math.round(x/NODE_TOLERANCE)}:${Math.round(y/NODE_TOLERANCE)}`;
  segments.forEach((segment,index)=>{
    const key=bucketKey(segment.a.x,segment.a.y);
    if(!buckets.has(key)) buckets.set(key,[]);
    buckets.get(key).push(index);
  });
  const candidates=[];
  segments.forEach((segment,index)=>{
    const bx=Math.round(segment.b.x/NODE_TOLERANCE), by=Math.round(segment.b.y/NODE_TOLERANCE);
    for(let ix=bx-1;ix<=bx+1;ix++) for(let iy=by-1;iy<=by+1;iy++) {
      for(const next of buckets.get(`${ix}:${iy}`) || []) {
        if(next===index) continue;
        const other=segments[next];
        if(Math.hypot(other.a.x-segment.b.x,other.a.y-segment.b.y)>NODE_TOLERANCE) continue;
        if(isHorizontal(segment) && isHorizontal(other)) continue;
        const d1x=segment.b.x-segment.a.x, d1y=segment.b.y-segment.a.y, d2x=other.b.x-other.a.x, d2y=other.b.y-other.a.y;
        const turn=1-(d1x*d2x+d1y*d2y)/(Math.hypot(d1x,d1y)*Math.hypot(d2x,d2y) || 1);
        const sameStyle=styleKey(segment)===styleKey(other);
        const sameColor=segment.stroke===other.stroke;
        candidates.push({from:index,to:next,score:(sameStyle?0:sameColor?2:4)+turn});
      }
    }
  });
  // A stop is drawn as a horizontal piece and has no direction of its own.
  // It keeps the direction of the line that arrives at it, so that a train
  // leaving the station the other way is not taken as the continuation.
  const trend=segments.map(segment=>isHorizontal(segment)?0:Math.sign(segment.b.y-segment.a.y));
  const arrival=new Map();
  for(const pair of candidates) {
    if(!isHorizontal(segments[pair.to]) || isHorizontal(segments[pair.from])) continue;
    const best=arrival.get(pair.to);
    if(!best || pair.score<best.score) arrival.set(pair.to,pair);
  }
  for(const [index,pair] of arrival) trend[index]=trend[pair.from];
  // A line that turns back in a new style is another train (typically an
  // empty train that turns into a passenger train) and is not joined.
  const pairs=candidates.flatMap(pair=>{
    const before=trend[pair.from], after=isHorizontal(segments[pair.to])?0:trend[pair.to];
    if(!before || !after || before===after) return [pair];
    if(styleKey(segments[pair.from])!==styleKey(segments[pair.to])) return [];
    return [{...pair,score:pair.score+REVERSAL_PENALTY}];
  }).sort((left,right)=>left.score-right.score);
  const next=new Array(segments.length).fill(-1), previous=new Array(segments.length).fill(-1);
  for(const pair of pairs) {
    if(next[pair.from]>=0 || previous[pair.to]>=0) continue;
    next[pair.from]=pair.to; previous[pair.to]=pair.from;
  }
  const chains=[], seen=new Set();
  const walk=start=>{
    const chain=[];
    for(let index=start;index>=0 && !seen.has(index);index=next[index]) { seen.add(index); chain.push(segments[index]); }
    return chain;
  };
  segments.forEach((_segment,index)=>{ if(previous[index]<0) chains.push(walk(index)); });
  segments.forEach((_segment,index)=>{ if(!seen.has(index)) chains.push(walk(index)); });
  return chains.map(chain=>{
    let first=0, last=chain.length-1;
    while(first<=last && isHorizontal(chain[first])) first++;
    while(last>=first && isHorizontal(chain[last])) last--;
    return chain.slice(first,last+1);
  }).filter(chain=>chain.length);
}

// Finds the line a train number is written along. Returns the piece and the
// position along it, or null.
export function placeLabel(label, segments) {
  const ux=label.vx, uy=label.vy, length=Math.hypot(ux,uy);
  const upLength=Math.hypot(label.upx,label.upy);
  if(!length || !upLength) return null;
  const dirSign=ux>=0?1:-1;
  const tx=dirSign*ux/length, ty=dirSign*uy/length;
  const upx=label.upx/upLength, upy=label.upy/upLength;
  const midX=label.x+ux/length*(label.width || 0)/2, midY=label.y+uy/length*(label.width || 0)/2;
  let best=null;
  for(const segment of segments) {
    if(isHorizontal(segment)) continue;
    const dx=segment.b.x-segment.a.x, dy=segment.b.y-segment.a.y, segmentLength=Math.hypot(dx,dy);
    if(!segmentLength) continue;
    const alignment=(dx*tx+dy*ty)/segmentLength;
    if(alignment<LABEL_MIN_ALIGNMENT) continue;
    const along=((midX-segment.a.x)*dx+(midY-segment.a.y)*dy)/segmentLength;
    const outside=Math.max(0,-along,along-segmentLength);
    if(outside>LABEL_MAX_OUTSIDE) continue;
    const t=Math.max(0,Math.min(1,along/segmentLength));
    const offset=(midX-(segment.a.x+t*dx))*upx+(midY-(segment.a.y+t*dy))*upy;
    if(offset<LABEL_MIN_OFFSET || offset>LABEL_MAX_OFFSET) continue;
    const score=Math.abs(offset-0.8)+outside+4*(1-alignment);
    if(!best || score<best.score) best={segment,t,score};
  }
  return best;
}

// Splits a whole line that carries more than one train number (a train that
// continues under a new number) between the numbers, preferring a stop or a
// change of style as the place where the number changes.
// Where a train goes on under a new number it stops, and the graph writes
// its minutes at that station (52748 Støren–Røros goes on as 52749 at Røros,
// 13:30, and only passes Glåmos before it).
const MINUTE_MARK_DISTANCE=16;
const MINUTE_LEEWAY=-0.03;
const MAJOR_STATION_PENALTY=25, TURN_BONUS=10;
// Bane NOR draws each line about 0.68 points after its time on every sheet.
const LINE_OFFSET_POINTS=0.68, SPARSE_POINTS_PER_MINUTE=1, SPARSE_MINUTE_LEEWAY=0.2;
// How near the line a written minute must stand to be the train's own.
const MINUTE_TEXT_MAX_DX=6, MINUTE_TEXT_MAX_DY=6;
// How far a line may break between two close rows and still be one train.
const BREAK_MAX_MINUTES=2, BREAK_MAX_ROW_GAP=30;
function stopsAt(segment, rowsByPage, marksByPage) {
  const point=segment.a, rows=rowsByPage.get(segment.page) || [], marks=marksByPage.get(segment.page) || [];
  const row=rows.find(item=>Math.abs(item.y-point.y)<=ROW_TOLERANCE+0.5);
  return Boolean(row && marks.some(mark=>Math.abs(mark.y-row.y)<=MINUTE_MARK_DISTANCE/2 && Math.abs(mark.x-point.x)<=MINUTE_MARK_DISTANCE));
}
function atMajorStation(segment, rowsByPage) {
  const rows=rowsByPage.get(segment.page) || [];
  return rows.some(row=>row.major && Math.abs(row.y-segment.a.y)<=ROW_TOLERANCE+0.5);
}
// Whether the line runs the other way after this node than before it,
// looking past the dwells drawn flat.
function turnsAt(chain, node) {
  const way=segment=>isHorizontal(segment)?0:Math.sign(segment.b.y-segment.a.y);
  let before=0, after=0;
  for(let i=node-1;i>=0 && !before;i--) before=way(chain[i]);
  for(let i=node;i<chain.length && !after;i++) after=way(chain[i]);
  return Boolean(before && after && before!==after);
}
function splitByLabels(chain, placed, stopNode=()=>false, majorNode=()=>false) {
  const sorted=[...placed].sort((a,b)=>a.position-b.position);
  const pieces=[];
  let start=0, current=sorted[0];
  for(let i=1;i<sorted.length;i++) {
    const label=sorted[i];
    if(label.train_no===current.train_no) { current=label; continue; }
    const from=Math.floor(current.position)+1, to=Math.max(from,Math.ceil(label.position));
    let cut=-1, bestScore=Infinity;
    for(let node=from;node<=to && node<chain.length;node++) {
      const before=chain[node-1], after=chain[node];
      // A stop drawn as a dwell or a change of line style is the surest sign;
      // a station with its minutes written next is the next best.
      const preferred=styleKey(before)!==styleKey(after) || isHorizontal(before) || isHorizontal(after);
      // A large station where the train stops comes before them all: 2106
      // ends at Lillestrøm and 1607 leaves from there, as one line with
      // minutes written at Lillestrøm and a dwell at Frogner.
      // A train that turns back gets a new number where it turns: before all
      // (53437 out to Vireak, back as 53438 to Myrdal).
      const stop=stopNode(after), major=majorNode(after)&&(preferred || stop);
      const turns=turnsAt(chain,node);
      const score=(turns?0:major?TURN_BONUS:preferred?TURN_BONUS+MAJOR_STATION_PENALTY:stop?50:100)+Math.abs(node-(current.position+label.position)/2);
      if(score<bestScore) { bestScore=score; cut=node; }
    }
    if(cut<=start) cut=Math.min(chain.length-1,start+1);
    pieces.push({train_no:current.train_no,segments:chain.slice(start,cut),blue:current.blue});
    start=cut; current=label;
  }
  pieces.push({train_no:current.train_no,segments:chain.slice(start),blue:current.blue});
  return pieces.filter(piece=>piece.segments.length);
}

function crossingsOf(segments, rows) {
  const crossings=[];
  segments.forEach((segment,index)=>{
    const low=Math.min(segment.a.y,segment.b.y)-ROW_TOLERANCE, high=Math.max(segment.a.y,segment.b.y)+ROW_TOLERANCE;
    for(const row of rows) {
      if(row.y<low || row.y>high) continue;
      if(isHorizontal(segment)) {
        if(Math.abs(segment.a.y-row.y)>ROW_TOLERANCE) continue;
        crossings.push({row,x:segment.a.x,order:index,segment});
        crossings.push({row,x:segment.b.x,order:index+0.999,segment});
        continue;
      }
      const ratio=Math.max(0,Math.min(1,(row.y-segment.a.y)/(segment.b.y-segment.a.y)));
      crossings.push({row,x:segment.a.x+ratio*(segment.b.x-segment.a.x),order:index+ratio,segment});
    }
  });
  return crossings.sort((a,b)=>a.order-b.order);
}

// Reads the stops of one train line: every station row it crosses, with the
// arrival and departure when it stays on a row.
export function routeOfSegments(segments, rows, minuteAt) {
  const stops=[];
  for(const crossing of crossingsOf(segments,rows)) {
    const minute=minuteAt(crossing.segment,crossing.x,crossing.row);
    if(!Number.isFinite(minute)) continue;
    const last=stops.at(-1);
    const cancelled=CANCELLED_TRAIN_COLORS.has(crossing.segment.stroke);
    if(last && last.row===crossing.row) {
      last.departure=minute; last.cancelled=last.cancelled && cancelled;
      continue;
    }
    stops.push({row:crossing.row,code:crossing.row.code,arrival:minute,departure:minute,cancelled});
  }
  return stops.map((stop,index)=>{
    const departure=index===stops.length-1?stop.arrival:stop.departure;
    const out={code:stop.code,time:clockFromMinute(departure),minute:departure};
    if(stop.departure-stop.arrival>=1 && index>0 && index<stops.length-1) {
      out.arrival_time=clockFromMinute(stop.arrival); out.arrival_minute=stop.arrival;
    }
    if(stop.cancelled) out.cancelled=true;
    return out;
  }).filter(stop=>stop.time);
}

// pages: [{page, segments, labels, rows, hours}] in page order. Labels are
// {train_no,x,y,vx,vy,upx,upy,width,blue}. Returns train routes.
// ownPages: the pages of a part of the graph. Pages around them are read to
// follow lines across the edge; only trains that start on its own pages are kept.
export function trainsFromGraphPages(pages, {date, line, ownPages = null}) {
  const chains=[];
  const rowsByPage=new Map(pages.map(page=>[page.page,page.rows || []]));
  const marksByPage=new Map(pages.map(page=>[page.page,page.minuteMarks || []]));
  const textsByPage=new Map(pages.map(page=>[page.page,page.minuteTexts || []]));
  const stopNode=segment=>stopsAt(segment,rowsByPage,marksByPage);
  const majorNode=segment=>atMajorStation(segment,rowsByPage);
  for(const page of pages) {
    if(!page.rows.length || page.hours.length<2) continue;
    const bounds={minX:page.hours[0].x,maxX:page.hours.at(-1).x,
      minY:Math.min(...page.rows.map(row=>row.y))-1,maxY:Math.max(...page.rows.map(row=>row.y))+1};
    const segments=trainSegments(page.segments,bounds).map(segment=>({...segment,page:page.page,hours:page.hours,bounds}));
    const pageChains=joinSegments(segments);
    const owner=new Map();
    pageChains.forEach((chain,chainIndex)=>chain.forEach((segment,index)=>owner.set(segment,{chainIndex,index})));
    const placed=pageChains.map(()=>[]);
    const all=pageChains.flat();
    for(const label of page.labels) {
      const hit=placeLabel(label,all);
      if(!hit) continue;
      const where=owner.get(hit.segment);
      placed[where.chainIndex].push({train_no:label.train_no,blue:Boolean(label.blue),position:where.index+hit.t});
    }
    pageChains.forEach((chain,index)=>chains.push({segments:chain,labels:placed[index],page:page.page,rows:page.rows}));
  }

  // A line that runs off the right edge of one page continues at the left
  // edge of the next.
  const byPage=new Map();
  for(const chain of chains) {
    if(!byPage.has(chain.page)) byPage.set(chain.page,[]);
    byPage.get(chain.page).push(chain);
  }
  const merged=new Set();
  for(const chain of chains) {
    if(merged.has(chain)) continue;
    let tail=chain;
    while(true) {
      const end=tail.segments.at(-1);
      if(end.b.x<end.bounds.maxX-0.05) break;
      const candidates=(byPage.get(tail.page+1) || []).filter(other=>!merged.has(other) && other!==chain && (() => {
        const start=other.segments[0];
        return start.a.x<=start.bounds.minX+0.05 && Math.abs(start.a.y-end.b.y)<=NODE_TOLERANCE;
      })());
      const next=candidates.sort((left,right)=>(styleKey(left.segments[0])===styleKey(end)?0:1)-(styleKey(right.segments[0])===styleKey(end)?0:1))[0];
      if(!next) break;
      const offset=chain.segments.length;
      chain.segments.push(...next.segments);
      chain.labels.push(...next.labels.map(label=>({...label,position:label.position+offset})));
      merged.add(next);
      tail=next;
    }
  }

  // A line can break where two station rows lie close (2386 from Trondheim M
  // on at Marienborg): the rest has no number of its own and would be lost.
  // A line without a number that starts just where a numbered line ends, or
  // ends just where one starts, on the same page and in the same style, is
  // joined to it when each is the other's only match.
  const heads=chains.filter(chain=>!merged.has(chain));
  const minuteWidth=chain=>{ const hours=chain.segments[0].hours; return (hours.at(-1).x-hours[0].x)/((hours.at(-1).hour-hours[0].hour)*60 || 1); };
  // The gap must run the way the line runs on each side of it: a line that
  // would turn back over the gap is another train.
  const way=segment=>isHorizontal(segment)?0:Math.sign(segment.b.y-segment.a.y);
  const near=(endSegment,startSegment,chain)=>{
    const end=endSegment.b, start=startSegment.a, dx=start.x-end.x, w=minuteWidth(chain), gap=Math.sign(start.y-end.y);
    if(!(dx>=-0.05 && dx<=BREAK_MAX_MINUTES*w && Math.abs(start.y-end.y)<=BREAK_MAX_ROW_GAP)) return false;
    return [way(endSegment),way(startSegment)].every(direction=>!direction || !gap || direction===gap);
  };
  const after=new Map(), before=new Map();
  for(const lone of heads.filter(chain=>!chain.labels.length)) {
    const first=lone.segments[0], last=lone.segments.at(-1);
    for(const other of heads) {
      if(other===lone || !other.labels.length || other.page!==lone.page) continue;
      const end=other.segments.at(-1), start=other.segments[0];
      if(styleKey(end)===styleKey(first) && near(end,first,lone)) (after.get(lone) || after.set(lone,[]).get(lone)).push(other);
      if(styleKey(start)===styleKey(last) && near(last,start,lone)) (before.get(lone) || before.set(lone,[]).get(lone)).push(other);
    }
  }
  const count=(map,chain)=>[...map.values()].filter(list=>list.includes(chain)).length;
  // Only the part in the same style: where the line turns dashed, the train
  // runs on empty (422 to Melhus skysstasjon, on to Søberg empty).
  const sameStyle=(segments,key)=>{ const end=segments.findIndex(segment=>styleKey(segment)!==key); return end<0?segments:segments.slice(0,end); };
  for(const [lone,list] of after) {
    if(list.length!==1 || before.has(lone) || count(after,list[0])!==1) continue;
    list[0].segments.push(...sameStyle(lone.segments,styleKey(list[0].segments.at(-1)))); merged.add(lone);
  }
  for(const [lone,list] of before) {
    if(merged.has(lone) || list.length!==1 || after.has(lone) || count(before,list[0])!==1) continue;
    const part=sameStyle([...lone.segments].reverse(),styleKey(list[0].segments[0])).reverse();
    const offset=part.length;
    list[0].segments.unshift(...part);
    list[0].labels=list[0].labels.map(label=>({...label,position:label.position+offset}));
    merged.add(lone);
  }

  // The graph draws each line at the second the train is there, and Bane NOR
  // gives the minute it falls in: 52748 drawn at Røros a little after 13:30
  // is 13:30, not 13:31. The lines sit a couple of seconds right of the time
  // (MINUTE_LEEWAY): against the timetable of 23 and 25 December this reads
  // 94–96 % of the times to the minute, against 80–85 % rounded.
  const minuteAt=(segment,x,row)=>{
    // On the sparse sheets (under a point to the minute: Arendal, Bergen,
    // Nordland) the fraction of a minute is too small to read, and the line's
    // drawn offset alone is near a minute. There the offset is taken in
    // points and the minute written by the line on the row is trusted, by up
    // to a minute either way. On the dense sheets the minutes written for
    // other trains stand too close for that.
    const hours=segment.hours, scale=(hours.at(-1).x-hours[0].x)/((hours.at(-1).hour-hours[0].hour)*60 || 1);
    const sparse=scale<SPARSE_POINTS_PER_MINUTE;
    const hour=interpolateHour(sparse?x-LINE_OFFSET_POINTS:x,hours);
    if(!Number.isFinite(hour)) return NaN;
    const minute=Math.floor(hour*60+(sparse?SPARSE_MINUTE_LEEWAY:MINUTE_LEEWAY));
    if(!row || !sparse) return minute;
    let best=null, bestDistance=Infinity;
    for(const text of textsByPage.get(segment.page) || []) {
      const dy=Math.abs(text.y-row.y);
      if(dy>MINUTE_TEXT_MAX_DY) continue;
      const dx=x<text.left?text.left-x:x>text.right?x-text.right:0;
      if(dx>MINUTE_TEXT_MAX_DX) continue;
      const distance=dx+dy/2;
      if(distance<bestDistance) { bestDistance=distance; best=text; }
    }
    if(!best) return minute;
    const step=((best.minute-minute)%60+90)%60-30;
    return Math.abs(step)<=1 ? minute+step : minute;
  };
  const pieces=[];
  for(const chain of chains) {
    if(merged.has(chain) || !chain.labels.length) continue;
    if(ownPages && (chain.page<ownPages.first || chain.page>ownPages.last)) continue;
    for(const piece of splitByLabels(chain.segments,chain.labels,stopNode,majorNode)) {
      const route=routeOfSegments(piece.segments,chain.rows,minuteAt);
      if(!route.length) continue;
      pieces.push({train_no:piece.train_no,route,
        work_hint:piece.blue || piece.segments.some(segment=>WORK_TRAIN_COLORS.has(segment.stroke)),
        cancelled_hint:route.filter(stop=>stop.cancelled).length/route.length>=0.6});
    }
  }

  const grouped=new Map();
  for(const piece of pieces) {
    if(!grouped.has(piece.train_no)) grouped.set(piece.train_no,[]);
    grouped.get(piece.train_no).push(piece);
  }
  const trains=[];
  for(const [trainNo,list] of grouped) {
    list.sort((a,b)=>a.route[0].minute-b.route[0].minute);
    const journeys=[];
    for(const piece of list) {
      const current=journeys.at(-1), last=current?.route.at(-1), first=piece.route[0];
      if(current && first.minute>=last.minute && first.minute-last.minute<=SAME_JOURNEY_GAP_MINUTES) {
        const joined=first.code===last.code ? [{...last,...first,
          ...(first.minute>last.minute?{arrival_time:last.time,arrival_minute:last.minute}:{})},...piece.route.slice(1)] : piece.route;
        if(first.code===last.code) current.route.pop();
        current.route.push(...joined);
        current.work_hint=current.work_hint || piece.work_hint;
        current.cancelled_hint=current.route.filter(stop=>stop.cancelled).length/current.route.length>=0.6;
      } else journeys.push({...piece,route:[...piece.route]});
    }
    journeys.forEach((journey,index)=>{
      trains.push({journey_id:`graph:${date}:${line}:${trainNo}:${journey.route[0].time}:${index+1}`,train_no:trainNo,line_number:line,
        origin_code:journey.route[0].code,destination_code:journey.route.at(-1).code,work_hint:journey.work_hint,
        cancelled_hint:journey.cancelled_hint,route:journey.route});
    });
  }
  return trains;
}
