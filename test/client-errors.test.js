import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { clientErrorCount, clientPlatform, deleteClientErrorsBefore } from '../src/client-errors.js';
import { errorReport } from '../frontend/error-report.js';

const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1';
function d1() {
  const db=new DatabaseSync(':memory:');
  const bound=(sql,values)=>{
    const named=Object.fromEntries(values.map((value,index)=>[`?${index+1}`,value]));
    const args=values.length ? [named] : [];
    return {run:async()=>db.prepare(sql).run(...args),all:async()=>({results:db.prepare(sql).all(...args)}),first:async()=>db.prepare(sql).get(...args)};
  };
  return {raw:db,prepare:sql=>({bind:(...values)=>bound(sql,values),...bound(sql,[])})};
}

test('an error is told with its place in our own script only, and never the network', () => {
  const origin='https://togoversikt.no';
  assert.deepEqual(errorReport({error:new TypeError('x is null'),filename:`${origin}/app.js?v=1`,lineno:3,colno:9},origin),{message:'TypeError: x is null',place:'/app.js:3:9'});
  const rejection=Object.assign(new TypeError('y'),{stack:`f@${origin}/app.js:1:2345\ng`});
  assert.deepEqual(errorReport({error:rejection},origin),{message:'TypeError: y',place:'/app.js:1:2345'});
  assert.equal(errorReport({message:'Script error.',filename:''},origin),null);
  assert.equal(errorReport({error:new Error('boo'),filename:'chrome-extension://abc/x.js'},origin),null);
  for(const text of ['Failed to fetch','Load failed','The operation timed out.','Datakilden svarte 503']) {
    assert.equal(errorReport({error:Object.assign(new Error(text),{stack:`f@${origin}/app.js:1:1`})},origin),null,text);
  }
});

test('the device is kept only as a kind', () => {
  assert.equal(clientPlatform(IPHONE),'iPhone · Safari 19');
  assert.equal(clientPlatform('Mozilla/5.0 (Linux; Android 16; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36'),'Android · Chrome 143');
  assert.equal(clientPlatform(''),'Annet · annen nettleser');
});

test('errors are counted per version and device, and alerted when they are common', async () => {
  const originalFetch=globalThis.fetch, alerts=[], db=d1();
  globalThis.fetch=async (url,init)=>{ alerts.push(init.body); return new Response(''); };
  const env={ARCHIVE:db,CF_VERSION_METADATA:{id:'v1'},NTFY_TOPIC_URL:'https://ntfy.example/x'};
  const send=(body,headers={})=>worker.fetch(new Request('https://togoversikt.no/api/client-error',{method:'POST',body:typeof body==='string'?body:JSON.stringify(body),
    headers:{Origin:'https://togoversikt.no','User-Agent':IPHONE,'CF-Connecting-IP':'192.0.2.1',...headers}}),env,{waitUntil(){}});
  try {
    const error={message:'TypeError: x https://togoversikt.no/?sted=OSL',place:'/app.js:1:2',station:'OSL'};
    for(let i=0;i<4;i++) assert.equal((await send(error)).status,204);
    assert.equal(alerts.length,0);
    await send(error);
    assert.equal(alerts.length,1);
    assert.match(alerts[0],/5 ganger i dag/);
    const rows=db.raw.prepare('SELECT * FROM client_errors').all();
    assert.equal(rows.length,1);
    assert.equal(rows[0].count,5);
    assert.doesNotMatch(JSON.stringify(rows),/OSL|192\.0/,'neither the search nor the address is kept');
    assert.equal(await clientErrorCount(db,rows[0].date),5);
    // Other sites, rubbish and large bodies are turned away.
    assert.equal((await send(error,{Origin:'https://example.com'})).status,403);
    assert.equal((await send('{')).status,400);
    assert.equal((await send({message:'x'.repeat(3000)})).status,413);
    assert.equal((await worker.fetch(new Request('https://togoversikt.no/api/et',{method:'POST'}),env,{})).status,405);
    // The table has room for 300 different errors a day.
    for(let i=0;i<310;i++) await send({message:`feil ${i}`,place:'/app.js:1:1'});
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM client_errors').get().n,300);
    await deleteClientErrorsBefore(db,'2100-01-01');
    assert.equal(await clientErrorCount(db,rows[0].date),0);
  } finally { globalThis.fetch=originalFetch; }
});
