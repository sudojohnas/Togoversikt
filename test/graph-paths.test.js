import test from 'node:test';
import assert from 'node:assert/strict';
import { joinSegments, placeLabel, routeOfSegments, snapStationRows, trainsFromGraphPages } from '../src/graph-paths.js';

// A small graph in the layout of the Bane NOR sheets: 03:00 at x=140 and
// 06:00 at x=720 (about 3.2 points a minute), stations as rows with the
// northern stations at the top (larger y).
const hours=[{hour:3,x:140},{hour:4,x:333.3},{hour:5,x:526.7},{hour:6,x:720}];
const rows=[{code:'LBG',y:793.2},{code:'LLS',y:714.8},{code:'STN',y:648.8},{code:'GRO',y:551.7}];
// Like Bane NOR's graphs, a line is drawn a few seconds after its minute.
const xAt=(hour,minute)=>140+((hour-3)*60+minute+0.05)*580/180;
const piece=(from,to,style={})=>({a:from,b:to,stroke:'#010101',width:1,dash:[],...style});
const blueDashed={stroke:'#0000ff',width:2,dash:[8,4]};
const yellow={stroke:'#fed349'};
// Train numbers are written along the line, just to the side the text faces.
function labelAlong(trainNo, from, to, blue=false) {
  const dx=to.x-from.x, dy=to.y-from.y, length=Math.hypot(dx,dy);
  const ux=dx/length, uy=dy/length;
  const up=uy<0?{x:-uy,y:ux}:{x:-uy,y:ux};
  const width=20, midX=(from.x+to.x)/2, midY=(from.y+to.y)/2;
  return {train_no:trainNo,x:midX-ux*width/2+up.x*0.8,y:midY-uy*width/2+up.y*0.8,vx:ux*6.7,vy:uy*6.7,upx:up.x*6.7,upy:up.y*6.7,width,blue};
}

function lindebergGraph() {
  // 5264 is cancelled (yellow) and runs south from Lindeberg through
  // Lillestrøm. 17411 is a Bane NOR train (blue, dashed) that waits at
  // Lillestrøm and then runs south close beside it.
  const yellowLbg={x:xAt(5,19),y:793.2}, yellowLls={x:xAt(5,29),y:714.8}, yellowStn={x:xAt(5,33),y:648.8};
  const blueLlsIn={x:xAt(5,22),y:714.8}, blueLlsOut={x:xAt(5,24),y:714.8}, blueStn={x:xAt(5,27),y:648.8}, blueGro={x:xAt(5,33),y:551.7};
  const segments=[
    piece(yellowLbg,yellowLls,yellow),piece(yellowLls,yellowStn,yellow),
    piece({x:blueLlsIn.x-3,y:718.5},blueLlsIn,blueDashed),piece(blueLlsIn,blueLlsOut,blueDashed),
    piece(blueLlsOut,blueStn,blueDashed),piece(blueStn,blueGro,blueDashed),
  ];
  const labels=[labelAlong('17411',blueLlsOut,blueStn,true),labelAlong('5264',yellowLls,yellowStn)];
  return {page:2,segments,labels,rows,hours};
}

test('reads each train number along its own line, including dashed lines', () => {
  const trains=trainsFromGraphPages([lindebergGraph()],{date:'2026-12-04',line:7});
  const byNumber=Object.fromEntries(trains.map(train=>[train.train_no,train]));
  assert.deepEqual(byNumber['17411'].route.map(stop=>`${stop.code} ${stop.time}`),['LLS 05:24','STN 05:27','GRO 05:33']);
  assert.equal(byNumber['17411'].work_hint,true);
  assert.equal(byNumber['17411'].cancelled_hint,false);
  assert.deepEqual(byNumber['5264'].route.map(stop=>`${stop.code} ${stop.time}`),['LBG 05:19','LLS 05:29','STN 05:33']);
  assert.equal(byNumber['5264'].cancelled_hint,true);
  assert.equal(byNumber['5264'].work_hint,false);
  assert.ok(!byNumber['17411'].route.some(stop=>stop.code==='LBG'));
});

test('records arrival and departure when a train waits at a station', () => {
  const a={x:xAt(4,0),y:793.2}, b={x:xAt(4,8),y:714.8}, c={x:xAt(4,12),y:714.8}, d={x:xAt(4,20),y:648.8};
  const trains=trainsFromGraphPages([{page:1,segments:[piece(a,b),piece(b,c),piece(c,d)],labels:[labelAlong('2105',a,b)],rows,hours}],
    {date:'2026-12-04',line:7});
  assert.deepEqual(trains[0].route,[
    {code:'LBG',time:'04:00',minute:240},
    {code:'LLS',time:'04:12',minute:252,arrival_time:'04:08',arrival_minute:248},
    {code:'STN',time:'04:20',minute:260},
  ]);
});

test('does not continue a stopped train into a train leaving the other way', () => {
  // Train 1 comes south and waits at LLS. At the moment it leaves, another
  // train starts north from the same point.
  const north={x:xAt(4,0),y:793.2}, arrive={x:xAt(4,8),y:714.8}, leave={x:xAt(4,12),y:714.8};
  const segments=[piece(north,arrive),piece(arrive,leave),
    piece(leave,{x:xAt(4,20),y:793.2}),piece(leave,{x:xAt(4,18),y:648.8})];
  const chains=joinSegments(segments);
  const first=chains.find(chain=>chain[0].a===north);
  assert.equal(first.at(-1).b.y,648.8);
});

test('does not join an empty train to the train it turns into', () => {
  // A dashed empty train runs south from LLS to STN and turns back north
  // there as a solid passenger train.
  const lls={x:xAt(5,0),y:714.8}, stn={x:xAt(5,5),y:648.8}, back={x:xAt(5,10),y:714.8};
  const chains=joinSegments([piece(lls,stn,{dash:[4,2]}),piece(stn,back)]);
  assert.equal(chains.length,2);
});

test('a label only belongs to a line running the same way', () => {
  const south=piece({x:200,y:800},{x:202,y:840});
  const label={train_no:'1',x:200,y:800,vx:1,vy:-20,upx:20,upy:1,width:10};
  assert.equal(placeLabel(label,[south]),null);
});

test('splits a line that changes train number at a station', () => {
  const a={x:xAt(4,0),y:793.2}, b={x:xAt(4,8),y:714.8}, c={x:xAt(4,12),y:714.8}, d={x:xAt(4,20),y:648.8};
  const trains=trainsFromGraphPages([{page:1,segments:[piece(a,b),piece(b,c),piece(c,d)],
    labels:[labelAlong('101',a,b),labelAlong('202',c,d)],rows,hours}],{date:'2026-12-04',line:7});
  const routes=Object.fromEntries(trains.map(train=>[train.train_no,train.route.map(stop=>stop.code)]));
  assert.deepEqual(routes['101'],['LBG','LLS']);
  assert.deepEqual(routes['202'],['LLS','STN']);
});

test('a line that changes number without a dwell changes it where the minutes are written (52748 into 52749 at Røros)', () => {
  // A straight line Lindeberg–Grorud: 101 is written before Lillestrøm, 202
  // after Strømmen. The minutes stand at Strømmen, where the number changes.
  const a={x:xAt(4,0),y:793.2}, b={x:xAt(4,8),y:714.8}, c={x:xAt(4,14),y:648.8}, d={x:xAt(4,22),y:551.7};
  const graph=minuteMarks=>({page:1,segments:[piece(a,b),piece(b,c),piece(c,d)],
    labels:[labelAlong('101',a,b),labelAlong('202',c,d)],rows,hours,minuteMarks});
  const routes=pages=>Object.fromEntries(trainsFromGraphPages(pages,{date:'2026-12-25',line:11}).map(train=>[train.train_no,train.route.map(stop=>stop.code)]));
  const marked=routes([graph([{x:c.x-8,y:c.y+3},{x:c.x+9,y:c.y-3}])]);
  assert.deepEqual(marked['101'],['LBG','LLS','STN']);
  assert.deepEqual(marked['202'],['STN','GRO']);
  // Minutes written at a station far off in time do not count.
  const far=routes([graph([{x:c.x+80,y:c.y+3}])]);
  assert.deepEqual(far['101'],['LBG','LLS']);
});

test('a line that changes number at a large station changes it there, not at a smaller stop further on (2106 into 1607 at Lillestrøm)', () => {
  // Lindeberg–Grorud with the rows top down: 101 runs up from Grorud and
  // ends at Lillestrøm, 202 leaves from there on up. No dwell at Lillestrøm,
  // its minutes written; a dwell at Lindeberg.
  const g={x:xAt(4,0),y:551.7}, s={x:xAt(4,6),y:648.8}, l={x:xAt(4,12),y:714.8}, b1={x:xAt(4,20),y:793.2}, b2={x:xAt(4,22),y:793.2}, top={x:xAt(4,24),y:810};
  const largeRows=rows.map(row=>row.code==='LLS'?{...row,major:true}:row);
  const page={page:1,segments:[piece(g,s),piece(s,l),piece(l,b1),piece(b1,b2),piece(b2,top)],
    labels:[labelAlong('101',g,s),labelAlong('202',b2,top)],rows:largeRows,hours,minuteMarks:[{x:l.x-8,y:l.y+3},{x:l.x+9,y:l.y-3}]};
  const routes=Object.fromEntries(trainsFromGraphPages([page],{date:'2026-12-22',line:7}).map(train=>[train.train_no,train.route.map(stop=>stop.code)]));
  assert.deepEqual(routes['101'],['GRO','STN','LLS']);
  assert.deepEqual(routes['202'],['LLS','LBG']);
});

test('a line that breaks between two close rows goes on without a number of its own (2386 from Trondheim M on at Marienborg)', () => {
  // 101 runs Lindeberg–Lillestrøm; the line breaks there and goes on a
  // minute later a little lower, through Strømmen to Grorud, with no number.
  const a={x:xAt(4,0),y:793.2}, b={x:xAt(4,8),y:714.8}, c={x:xAt(4,9),y:708}, d={x:xAt(4,14),y:648.8}, e={x:xAt(4,22),y:551.7};
  const lone=[piece(c,d),piece(d,e)];
  const trains=segments=>trainsFromGraphPages([{page:1,segments,labels:[labelAlong('101',a,b)],rows,hours}],{date:'2026-12-22',line:9});
  assert.deepEqual(trains([piece(a,b),...lone]).map(train=>train.route.map(stop=>stop.code)),[['LBG','LLS','STN','GRO']]);
  // Where the line turns dashed the train runs on empty: not part of it.
  const dashed=[piece(c,d),piece(d,e,{dash:[4,2]})];
  assert.deepEqual(trains([piece(a,b),...dashed]).map(train=>train.route.map(stop=>stop.code)),[['LBG','LLS','STN']]);
  // A line that turns back over the gap is another train.
  const back=[piece({x:xAt(4,9),y:720},{x:xAt(4,16),y:793.2})];
  assert.deepEqual(trains([piece(a,b),...back]).map(train=>train.route.map(stop=>stop.code)),[['LBG','LLS']]);
});

test('on a sparse sheet the line\'s offset is taken in points and the minute written by the line is trusted (52748 at Støren)', () => {
  // 0.67 points to the minute, like the Arendal and Bergen sheets. The lines
  // are drawn 0.68 points after their time, near a whole minute here.
  const sparseHours=[{hour:10,x:100},{hour:13,x:100+180*0.67}];
  const at=(hour,minute)=>100+((hour-10)*60+minute)*0.67+0.68;
  const a={x:at(11,0),y:793.2}, b={x:at(11,15),y:714.8}, c={x:at(11,25),y:648.8};
  const graph=minuteTexts=>[{page:1,segments:[piece(a,b),piece(b,c)],labels:[labelAlong('52748',a,b)],rows,hours:sparseHours,minuteTexts}];
  const times=pages=>trainsFromGraphPages(pages,{date:'2026-12-25',line:11})[0].route.map(stop=>`${stop.code} ${stop.time}`);
  assert.deepEqual(times(graph([])),['LBG 11:00','LLS 11:15','STN 11:25']);
  // A written minute one off from the drawing wins; one further off, or far
  // from the line, does not.
  const written=(minute,point,dx=2)=>({minute,left:point.x+dx,right:point.x+dx+5,y:point.y+2});
  assert.deepEqual(times(graph([written(1,a),written(14,b),written(40,c)])),['LBG 11:01','LLS 11:14','STN 11:25']);
  assert.deepEqual(times(graph([written(1,a,20)])),['LBG 11:00','LLS 11:15','STN 11:25']);
});

test('continues a line across the page break', () => {
  const end={x:720,y:700}, start={x:140,y:700};
  const pages=[
    {page:1,segments:[piece({x:700,y:714.8},end)],labels:[labelAlong('3001',{x:700,y:714.8},end)],rows,hours},
    {page:2,segments:[piece(start,{x:150,y:648.8})],labels:[],rows,
      hours:[{hour:6,x:140},{hour:7,x:333.3},{hour:8,x:526.7},{hour:9,x:720}]},
  ];
  const trains=trainsFromGraphPages(pages,{date:'2026-12-04',line:7});
  assert.deepEqual(trains[0].route.map(stop=>stop.code),['LLS','STN']);
});

test('a part of a graph follows its lines onto the page after it, and leaves lines from the page before to the part before (13715 to Drammen)', () => {
  const end={x:720,y:700}, start={x:140,y:700};
  const pages=[
    {page:1,segments:[piece({x:700,y:714.8},end)],labels:[labelAlong('13715',{x:700,y:714.8},end)],rows,hours},
    {page:2,segments:[piece(start,{x:150,y:648.8})],labels:[],rows,
      hours:[{hour:6,x:140},{hour:7,x:333.3},{hour:8,x:526.7},{hour:9,x:720}]},
  ];
  // The part of page 1 reads page 2 as well: the whole train.
  const first=trainsFromGraphPages(pages,{date:'2026-12-28',line:6,ownPages:{first:1,last:1}});
  assert.deepEqual(first.map(train=>[train.train_no,train.route.map(stop=>stop.code)]),[['13715',['LLS','STN']]]);
  // The part of page 2 reads page 1 too, and leaves the train to that part.
  assert.deepEqual(trainsFromGraphPages(pages,{date:'2026-12-28',line:6,ownPages:{first:2,last:2}}),[]);
});

test('reads crossings at stations close together within the same minute', () => {
  const route=routeOfSegments([piece({x:300,y:700},{x:300,y:690}),piece({x:300,y:690},{x:310,y:650})],
    [{code:'A',y:700},{code:'B',y:690},{code:'C',y:650}],(_segment,x)=>Math.round(x));
  assert.deepEqual(route.map(stop=>stop.code),['A','B','C']);
});

test('moves station names to the row the train lines meet', () => {
  const segments=[piece({x:0,y:714.8},{x:5,y:700}),piece({x:10,y:714.8},{x:15,y:700}),piece({x:3,y:500},{x:9,y:714.8})];
  assert.deepEqual(snapStationRows([{code:'LLS',y:712.93},{code:'XX',y:400}],segments),[
    {code:'LLS',y:714.8},{code:'XX',y:400+714.8-712.93},
  ]);
});
