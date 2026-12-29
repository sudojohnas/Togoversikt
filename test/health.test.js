import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { enturCheck, healthProblems } from '../src/health.js';
import { reportProblems, siteProblems, TITLE } from '../scripts/check-site.mjs';

const NOW=Date.parse('2026-12-29T09:00:00Z'), ago=minutes=>new Date(NOW-minutes*60000).toISOString();
const WELL={live:{keep_ready:true,togkart_at:ago(1)},heartbeat:{at:ago(2),siri_at:ago(2),togkart_at:ago(2)},graphs:{checked_at:ago(3)},entur:{ok:true,failures:0}};

test('health names what has stopped, and nothing when all is well or not set up', () => {
  assert.deepEqual(healthProblems(WELL,NOW),[]);
  assert.deepEqual(healthProblems({live:null,heartbeat:null,graphs:null,entur:null},NOW),[]);
  // A preview sleeps when it is not in use.
  assert.deepEqual(healthProblems({...WELL,live:{keep_ready:false,togkart_at:ago(600)}},NOW),[]);
  assert.match(healthProblems({...WELL,live:{keep_ready:true,togkart_at:ago(12)}},NOW).join(),/^Togkart er ikke hentet siden 29\. desember.*09:48$/);
  assert.match(healthProblems({...WELL,live:{error:'svarte 500'}},NOW).join(),/Sanntidstjenesten svarer ikke: svarte 500/);
  assert.match(healthProblems({...WELL,heartbeat:{at:ago(2),siri_at:ago(45),togkart_at:ago(2)}},NOW).join(),/^SIRI fra Bane NOR er ikke hentet/);
  // The job has stopped: that one line, not one for everything it does.
  assert.equal(healthProblems({...WELL,heartbeat:{at:ago(60),siri_at:ago(60),togkart_at:ago(60)},graphs:{checked_at:ago(60)}},NOW).length,1);
  // One failed try of the reserve is no alarm.
  assert.equal(healthProblems({...WELL,entur:{ok:false,failures:1,error:'x'}},NOW).length,0);
  assert.equal(healthProblems({...WELL,entur:{ok:false,failures:2,error:'x'}},NOW).length,1);
});

test('/health answers 503 with the problems, and does not count as use of the live feeds', async () => {
  const asked=[], old=new Date(Date.now()-3600000).toISOString();
  const env={LIVE:{idFromName:name=>name,get:()=>({fetch:async url=>{ asked.push(new URL(url).pathname); return Response.json({keep_ready:true,togkart_at:old,et_at:null}); }})}};
  const response=await worker.fetch(new Request('https://togoversikt.no/health'),env,{});
  assert.equal(response.status,503);
  const body=await response.json();
  assert.equal(body.status,'degraded');
  assert.match(body.problems[0],/Togkart er ikke hentet siden/);
  assert.deepEqual(asked,['/status']);
});

test('the reserve counts as working only with trains and real-time data', () => {
  const train='<EstimatedVehicleJourney><ExpectedArrivalTime>x</ExpectedArrivalTime></EstimatedVehicleJourney>';
  assert.equal(enturCheck(train.repeat(6)),6);
  assert.throws(()=>enturCheck(train),/bare 1 tog/);
  assert.throws(()=>enturCheck('<EstimatedVehicleJourney>'.repeat(9)),/ingen sanntid/);
  assert.throws(()=>enturCheck(null));
});

test('the reserve is tried at ten, and again while it fails, with an alert the second time', async () => {
  const originalFetch=globalThis.fetch, values=new Map(), alerts=[];
  let enturAsked=0;
  globalThis.fetch=async (url,init)=>{
    if(String(url).includes('journey-planner')) { enturAsked++; return new Response('',{status:500}); }
    if(String(url).includes('ntfy')) { alerts.push(init.headers.Title); return new Response(''); }
    return new Response(null,{status:200,headers:{ETag:'"same"'}});
  };
  const store={get:async key=>key.startsWith('daily-graph:') ? {possible_work_trains:[],operational_sections:[],checked_at:new Date().toISOString(),remote_version:'etag:"same"'} :
      values.has(key) ? JSON.parse(values.get(key)) : null,
    put:async (key,value)=>{ values.set(key,value); },list:async()=>({keys:[],list_complete:true})};
  const run=async time=>{
    const pending=[];
    await worker.scheduled({scheduledTime:Date.parse(time)},{ROUTE_GRAPHS:store,NTFY_TOPIC_URL:'https://ntfy.example/x'},{waitUntil:promise=>pending.push(promise)});
    await Promise.all(pending);
  };
  try {
    await run('2026-12-29T07:13:00Z');
    assert.equal(enturAsked,0,'not at eight');
    await run('2026-12-29T09:13:00Z');
    assert.equal(JSON.parse(values.get('cron-status:entur-check')).failures,1);
    assert.equal(alerts.filter(title=>/reserven/.test(title)).length,0);
    await run('2026-12-29T10:13:00Z');
    assert.equal(JSON.parse(values.get('cron-status:entur-check')).failures,2);
    assert.equal(alerts.filter(title=>/reserven/.test(title)).length,1);
  } finally { globalThis.fetch=originalFetch; }
});

test('the outside check asks only the front page and /health', async () => {
  const asked=[];
  const site=(page,health)=>async url=>{ asked.push(new URL(url).pathname); return new URL(url).pathname==='/' ? page() : health(); };
  const front=()=>new Response('<input id="station-search">');
  assert.deepEqual(await siteProblems(site(front,()=>Response.json({status:'ok',problems:[]}))),[]);
  assert.deepEqual([...new Set(asked)],['/','/health']);
  assert.deepEqual(await siteProblems(site(front,()=>Response.json({problems:['Togkart er gammelt']},{status:503}))),['Togkart er gammelt']);
  assert.deepEqual(await siteProblems(site(()=>new Response('',{status:522}),()=>new Response('nede',{status:522}))),['Forsiden svarte 522','/health svarte 522']);
  assert.equal((await siteProblems(async()=>{ throw new Error('borte'); })).length,2);
});

test('one issue per outage: opened once, closed when the site is well', async () => {
  const calls=[]; let open=[];
  const fetcher=async (url,init)=>{ calls.push(`${init.method} ${new URL(url).pathname}`); return Response.json(init.method==='GET' ? open : {}); };
  const report=problems=>reportProblems(problems,{repository:'eier/repo',token:'t',fetcher});
  assert.equal(await report([]),'unchanged');
  assert.equal(await report(['nede']),'opened');
  open=[{number:7,title:TITLE}];
  assert.equal(await report(['nede']),'unchanged');
  assert.equal(await report([]),'closed');
  assert.deepEqual(calls.filter(call=>!call.startsWith('GET')),['POST /repos/eier/repo/issues','POST /repos/eier/repo/issues/7/comments','PATCH /repos/eier/repo/issues/7']);
});

test('the heartbeat keeps the last time each source answered', async () => {
  const originalFetch=globalThis.fetch, values=new Map([['cron-status:heartbeat',JSON.stringify({at:'x',siri_at:'2026-12-29T08:00:00.000Z',togkart_at:'2026-12-29T08:00:00.000Z'})]]);
  globalThis.fetch=async url=>String(url).includes('getongoing') ? Response.json({Fares:[]}) : new Response('',{status:500});
  const store={get:async key=>values.has(key) ? JSON.parse(values.get(key)) : null,put:async (key,value)=>{ values.set(key,value); },list:async()=>({keys:[],list_complete:true})};
  try {
    const pending=[];
    await worker.scheduled({scheduledTime:Date.parse('2026-12-29T09:20:00Z')},{ROUTE_GRAPHS:store},{waitUntil:promise=>pending.push(promise)});
    await Promise.all(pending);
    assert.deepEqual(JSON.parse(values.get('cron-status:heartbeat')),{at:'2026-12-29T09:20:00.000Z',siri_at:'2026-12-29T08:00:00.000Z',togkart_at:'2026-12-29T09:20:00.000Z'});
  } finally { globalThis.fetch=originalFetch; }
});
