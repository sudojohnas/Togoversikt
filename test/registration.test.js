import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { REGISTRATION_KEY, countRegistrations, seldomRegistered, updateRegistration } from '../src/registration.js';
import { SELDOM_REGISTERED } from '../src/seldom-registered.js';

const stop=(city,ata,extra={})=>({city,ata,cancel:'N',...extra});

test('a place counts against registration only when the train was seen further on', () => {
  assert.deepEqual(countRegistrations([
    {stops:[stop('A',1),stop('B',null),stop('C',2),stop('D',null)]},
    {stops:[stop('A',1),stop('B',1),stop('C',2)]},
    {stops:[stop('A',1),stop('B',null,{cancel:'Y'}),stop('C',2)]},
    {stops:[stop('A',null),stop('B',null)]},{},
  ]),{A:[3,0],B:[1,1]});
});

test('the list keeps what it had where too few trains ran', () => {
  assert.deepEqual(seldomRegistered([{A:[10,2],B:[40,1],C:[3,0]},{A:[10,2],B:[40,1]}],['B','C','D']),['A','C','D']);
});

test('one day is counted at a time, a day without Togkart is left out, and a strange list is refused', async () => {
  const values=new Map(), store={get:async key=>values.has(key)?JSON.parse(values.get(key)):null,put:async (key,value)=>{ values.set(key,value); }};
  const dates=Array.from({length:7},(_,index)=>`2026-12-${28-index}`);
  // Every train passes 40 places: the first 35 never register it.
  const codes=Array.from({length:40},(_,index)=>`P${index}`);
  const day={Fares:Array.from({length:400},(_,n)=>({stops:[...codes.map((code,index)=>stop(code,index<35 && n%8===0 ? null : 1)),stop('END',1)]}))};
  const asked=[];
  const load=async date=>{ asked.push(date); return date==='2026-12-27' ? {Fares:[]} : day; };
  for(let round=0;round<7;round++) await updateRegistration(store,load,dates);
  assert.deepEqual(asked,dates);
  assert.equal(await updateRegistration(store,load,dates),null,'nothing left to count');
  const list=JSON.parse(values.get(REGISTRATION_KEY));
  assert.equal(list.days,6);
  assert.ok(list.codes.includes('P0') && !list.codes.includes('P39'));
  assert.ok(list.codes.includes(SELDOM_REGISTERED[0]),'places without trains keep the first list');
  const strange={Fares:Array.from({length:400},()=>({stops:[...Array.from({length:300},(_,i)=>stop(`X${i}`,null)),...Array.from({length:900},(_,i)=>stop(`Y${i}`,1)),stop('END',1)]}))};
  const fresh=new Map(), other={get:async key=>fresh.has(key)?JSON.parse(fresh.get(key)):null,put:async (key,value)=>{ fresh.set(key,value); }};
  for(let round=0;round<3;round++) await updateRegistration(other,async()=>strange,dates);
  await assert.rejects(updateRegistration(other,async()=>strange,dates),/beholder forrige liste/);
  assert.equal(fresh.has(REGISTRATION_KEY),false);
});

test('the page gets the list, or null for its own', async () => {
  const ask=async env=>(await worker.fetch(new Request('https://togoversikt.no/api/seldom-registered'),env,{})).json();
  assert.deepEqual(await ask({}),{codes:null,through:null});
  assert.deepEqual(await ask({ROUTE_GRAPHS:{get:async()=>({codes:['BLE'],through:'2026-12-28',days:7})}}),{codes:['BLE'],through:'2026-12-28'});
});
