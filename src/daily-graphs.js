import { extractTextItems, getDocumentProxy, getResolvedPDFJS } from 'unpdf';
import { interpolateHour, snapStationRows, trainSegments, trainsFromGraphPages } from './graph-paths.js';

export const DAILY_GRAPH_COUNT = 25;
export const DAILY_GRAPH_URL = 'https://www.banenor.no/for-deg-i-bransjen/togselskap/kapasitetsfordeling/daglige-rutegrafer/';

export function graphUrl(date, line) {
  const url=new URL(DAILY_GRAPH_URL);
  url.searchParams.set('dateInput',date);
  url.searchParams.set('selectLine',String(line));
  return url.toString();
}

export function graphResponseVersion(headers) {
  const disposition=String(headers?.get?.('content-disposition') || '');
  const filename=disposition.match(/filename\*?=(?:UTF-8''|["']?)([^"';\r\n]+)/i)?.[1]?.trim() || '';
  const etag=String(headers?.get?.('etag') || '').trim();
  const modified=String(headers?.get?.('last-modified') || '').trim();
  const length=String(headers?.get?.('content-length') || '').trim();
  if(etag) return `etag:${etag}`;
  if(modified) return `modified:${modified}|length:${length}`;
  if(filename) return `file:${filename}|length:${length}`;
  return length ? `length:${length}` : '';
}

function graphNumbersFromItems(items) {
  return items.flat().map(item=>String(item.str || '').trim()).filter(value=>/^\d{1,6}$/.test(value));
}

async function pageTextItems(pdf, pageNumber) {
  const content=await (await pdf.getPage(pageNumber)).getTextContent();
  return content.items.filter(item=>item.str!=null).map(item=>({
    str:item.str,x:item.transform[4],y:item.transform[5],width:item.width,height:item.height,transform:Array.from(item.transform),
  }));
}

export async function extractDailyGraphNumbers(data) {
  const {items}=await extractTextItems(new Uint8Array(data));
  return graphNumbersFromItems(items);
}

function multiplyTransform(a,b) {
  return [
    a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1],
    a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3],
    a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5],
  ];
}

function clockFromHour(value) {
  if(!Number.isFinite(value) || value<0 || value>=24) return null;
  const total=Math.max(0,Math.min(1439,Math.round(value*60)));
  return `${String(Math.floor(total/60)).padStart(2,'0')}:${String(total%60).padStart(2,'0')}`;
}

function pointFromMatrix(matrix,x,y) {
  return {x:matrix[0]*x+matrix[2]*y+matrix[4],y:matrix[1]*x+matrix[3]*y+matrix[5]};
}

function graphPathSegments(operators, OPS, initialState) {
  let state={...initialState,matrix:[...initialState.matrix],dash:[]}, stack=[];
  const segments=[];
  for(let i=0;i<operators.fnArray.length;i++) {
    const fn=operators.fnArray[i], args=operators.argsArray[i];
    if(fn===OPS.save) stack.push({...state,matrix:[...state.matrix],dash:[...state.dash]});
    else if(fn===OPS.restore) state=stack.pop() || state;
    else if(fn===OPS.transform) state.matrix=multiplyTransform(state.matrix,Array.from(args));
    else if(fn===OPS.setStrokeRGBColor) state.stroke=String(args?.[0] || '').toLowerCase();
    else if(fn===OPS.setLineWidth) state.width=Number(args?.[0]);
    else if(fn===OPS.setDash) state.dash=Array.from(args?.[0] || []);
    else if(fn===OPS.constructPath) {
      const raw=Array.from(args?.[1]?.[0] || []);
      let cursor=null;
      for(let j=0;j<raw.length;) {
        const operation=raw[j++];
        if(operation===0) cursor=pointFromMatrix(state.matrix,raw[j++],raw[j++]);
        else if(operation===1) {
          const next=pointFromMatrix(state.matrix,raw[j++],raw[j++]);
          if(cursor) segments.push({a:cursor,b:next,stroke:state.stroke,width:state.width,dash:state.dash});
          cursor=next;
        } else if(operation===2) j+=6;
        else if(operation===3) j+=4;
        else if(operation!==4) break;
      }
    }
  }
  return segments;
}

export function graphPageLayout(view) {
  const width=Number(view?.[2])-Number(view?.[0]);
  const height=Number(view?.[3])-Number(view?.[1]);
  return {width,height,stationXMin:width-60,hourYMin:height-80,hourXMin:100,hourXMax:width-90};
}

async function possibleWorkTrainsFromDocument(pdf, pages, date, line, knownStationCodes=[], sectionStationCodes=[], ownPages=null) {
  const {OPS}=await getResolvedPDFJS();
  const known=new Set(knownStationCodes), sectionStations=new Set(sectionStationCodes), sectionLabels=[], graphPages=[];

  for(const {pageNumber,pageItems} of pages) {
    const page=await pdf.getPage(pageNumber);
    const layout=graphPageLayout(page.view);
    const stations=pageItems
      .map(item=>({code:String(item.str || '').trim().toUpperCase(),x:Number(item.x),y:Number(item.y)}))
      .filter(item=>item.x>=layout.stationXMin && known.has(item.code));
    const hours=pageItems
      .map(item=>({raw:String(item.str || '').trim(),x:Number(item.x),y:Number(item.y)}))
      .filter(item=>item.y>layout.hourYMin && item.x>=layout.hourXMin && item.x<=layout.hourXMax && /^\d{1,2}$/.test(item.raw))
      .map(item=>({hour:Number(item.raw),x:item.x})).sort((a,b)=>a.x-b.x);
    if(!stations.length || hours.length<2) continue;

    const operators=await page.getOperatorList();
    // Bane NOR writes the numbers of its own trains in blue.
    const blueText=new Set();
    let state={fill:'',stroke:'',matrix:[1,0,0,1,0,0]}, stack=[], text=null;
    for(let i=0;i<operators.fnArray.length;i++) {
      const fn=operators.fnArray[i], args=operators.argsArray[i];
      if(fn===OPS.save) stack.push({fill:state.fill,stroke:state.stroke,matrix:[...state.matrix]});
      else if(fn===OPS.restore) state=stack.pop() || state;
      else if(fn===OPS.setFillRGBColor) state.fill=String(args?.[0] || '').toLowerCase();
      else if(fn===OPS.setStrokeRGBColor) state.stroke=String(args?.[0] || '').toLowerCase();
      else if(fn===OPS.transform) state.matrix=multiplyTransform(state.matrix,Array.from(args));
      else if(fn===OPS.beginText) text={value:'',blue:true,matrix:[...state.matrix]};
      else if((fn===OPS.showText || fn===OPS.showSpacedText) && text) {
        text.blue=text.blue && state.fill==='#0000ff' && state.stroke==='#0000ff';
        for(const glyph of args?.[0] || []) if(glyph && typeof glyph==='object' && glyph.unicode) text.value+=glyph.unicode;
      } else if(fn===OPS.endText && text) {
        const trainNo=text.value.trim(), [,b,c,,x,y]=text.matrix;
        const rotated=Math.abs(b)>0.05 || Math.abs(c)>0.05;
        if(rotated && text.blue) blueText.add(trainNo);
        else if(!rotated && text.blue && /^\d{4,6}$/.test(trainNo)) {
          const preferred=stations.filter(item=>sectionStations.has(item.code));
          const ordered=[...(preferred.length>=2?preferred:stations)].sort((left,right)=>right.y-left.y);
          const above=ordered.filter(item=>item.y>=y).sort((left,right)=>left.y-right.y)[0];
          const below=ordered.filter(item=>item.y<=y).sort((left,right)=>right.y-left.y)[0];
          const hour=interpolateHour(x,hours), time=clockFromHour(hour);
          if(time && above && below && above.code!==below.code && Math.abs(above.y-below.y)<=70) {
            sectionLabels.push({train_no:trainNo,page:pageNumber,time,minute:Math.round(hour*60),
              section_codes:[above.code,below.code],work_hint:true});
          }
        }
        text=null;
      }
    }
    const segments=graphPathSegments(operators,OPS,{matrix:[1,0,0,1,0,0],stroke:'',width:0});
    const labels=pageItems.map(item=>{
      const [a,b,c,d]=item.transform || [];
      return {train_no:String(item.str || '').trim(),x:Number(item.x),y:Number(item.y),vx:Number(a),vy:Number(b),
        upx:Number(c),upy:Number(d),width:Number(item.width) || 0};
    }).filter(label=>/^\d{2,6}$/.test(label.train_no) && [label.vx,label.vy,label.upx,label.upy].every(Number.isFinite) &&
      (Math.abs(label.vy)>0.05 || Math.abs(label.upx)>0.05))
      .map(label=>({...label,blue:blueText.has(label.train_no)}));
    // The graph writes the names of the large stations bigger (Lillestrøm,
    // Oslo S, Grorud): where trains start and end, and a line changes number.
    const names=pageItems.filter(item=>Number(item.x)<hours[0].x-5 && /^[A-ZÆØÅ][a-zæøå]/.test(String(item.str || '').trim()) && Number(item.height)>0);
    for(const station of stations) station.name_height=Math.max(0,...names.filter(item=>Math.abs(Number(item.y)-station.y)<=3).map(item=>Number(item.height)));
    const named=stations.map(station=>station.name_height).filter(Boolean);
    const largest=Math.max(0,...named), smallest=Math.min(...named);
    for(const station of stations) station.major=largest-smallest>1 && station.name_height>=largest-0.3;
    const rows=snapStationRows(stations,trainSegments(segments,{minX:hours[0].x,maxX:hours.at(-1).x,
      minY:Math.min(...stations.map(station=>station.y))-4,maxY:Math.max(...stations.map(station=>station.y))+4}));
    // The minutes Bane NOR writes where a train stops: upright one- or
    // two-digit numbers in the graph, off the hour axis.
    const minuteMarks=pageItems.filter(item=>/^\d{1,2}$/.test(String(item.str || '').trim()) &&
      Math.abs(Number(item.transform?.[1]) || 0)<0.05 && Math.abs(Number(item.transform?.[2]) || 0)<0.05 &&
      item.y<=layout.hourYMin && item.x>=hours[0].x && item.x<=hours.at(-1).x)
      .map(item=>({x:Number(item.x)+(Number(item.width) || 0)/2,y:Number(item.y)+(Number(item.height) || 0)/2}));
    // Every minute written in the graph, also the passing times written as
    // «27)», to read the minute off the sheet where it stands by the line.
    const minuteTexts=pageItems.map(item=>({item,match:/^(\d{1,2})\)?$/.exec(String(item.str || '').trim())}))
      .filter(({item,match})=>match && Number(match[1])<60 &&
        Math.abs(Number(item.transform?.[1]) || 0)<0.05 && Math.abs(Number(item.transform?.[2]) || 0)<0.05 &&
        item.y<=layout.hourYMin && item.x>=hours[0].x-10 && item.x<=hours.at(-1).x+10)
      .map(({item,match})=>({minute:Number(match[1]),left:Number(item.x),right:Number(item.x)+(Number(item.width) || 0),
        y:Number(item.y)+(Number(item.height) || 0)/2}));
    graphPages.push({page:pageNumber,segments,labels,rows,hours,minuteMarks,minuteTexts});
  }

  const trains=trainsFromGraphPages(graphPages,{date,line,ownPages});
  return {trains,operational_markers:trains.flatMap(train=>train.route.map(stop=>({
    train_no:train.train_no,line_number:line,station_code:stop.code,time:stop.time,minute:stop.minute,
    work_hint:train.work_hint,cancelled_hint:Boolean(stop.cancelled),
  }))),operational_sections:sectionLabels.filter(item=>!ownPages || (item.page>=ownPages.first && item.page<=ownPages.last))
    .map(item=>({...item,line_number:line}))};
}

export async function extractDailyGraphData(data, date, line, knownStationCodes=[], includePossibleWorkTrains=true, part=1, parts=1, sectionStationCodes=[]) {
  const pdf=await getDocumentProxy(new Uint8Array(data));
  const first=Math.floor((part-1)*pdf.numPages/parts)+1;
  const last=Math.floor(part*pdf.numPages/parts);
  const pageNumbers=Array.from({length:Math.max(0,last-first+1)},(_,index)=>first+index);
  const pages=await Promise.all(pageNumbers.map(async pageNumber=>({pageNumber,pageItems:await pageTextItems(pdf,pageNumber)})));
  const items=pages.map(page=>page.pageItems);
  // A line runs on across the edge of a page (13715 Oslo S–Drammen: to
  // Sørumåsen on one page, on to Drammen on the next). A part reads the pages
  // on each side of its own to follow such lines whole, and keeps the trains
  // that start on its own pages: a line from the page before is the part
  // before's, which follows it onto this part's pages.
  const before=first>1 && first<=last ? [first-1] : [], after=last<pdf.numPages && first<=last ? [last+1] : [];
  const context=parts>1 && includePossibleWorkTrains
    ? await Promise.all([...before,...after].map(async pageNumber=>({pageNumber,pageItems:await pageTextItems(pdf,pageNumber)}))) : [];
  const workPages=[...context.filter(page=>page.pageNumber<first),...pages,...context.filter(page=>page.pageNumber>last)];
  const workData=includePossibleWorkTrains
    ? await possibleWorkTrainsFromDocument(pdf,workPages,date,line,knownStationCodes,sectionStationCodes,{first,last})
    : {trains:[],operational_markers:[],operational_sections:[]};
  return {
    numbers:graphNumbersFromItems(items),
    possible_work_trains:workData.trains,
    operational_markers:workData.operational_markers,
    operational_sections:workData.operational_sections,
  };
}

export function matchCandidateTrainNumbers(candidates, graphNumbers) {
  const available=new Set(graphNumbers.map(String));
  return [...new Set(candidates.map(String).filter(value=>available.has(value)))];
}
