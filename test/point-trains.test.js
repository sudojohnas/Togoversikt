import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkTrainPieces, stationsBetween, ownPieces, untimedWindow, workTrainsPassing } from '../src/point-trains.js';

// Arbeidstog fra rutegrafene 22. og 23. desember 2026, slik parseren leser
// dem: hvert stykke av toget med tidene som står i grafen, og andre tog i
// samme graf som viser hvilke stasjoner som ligger imellom.
const minute=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
let id=0;
const train=(trainNo,stops,{work=true,line=11,cancelled=false}={})=>({
  journey_id:`graph:2026-12-22:${line}:${trainNo}:${stops[0][1]}:${++id}`,train_no:String(trainNo),line_number:line,
  origin_code:stops[0][0],destination_code:stops.at(-1)[0],work_hint:work,cancelled_hint:cancelled,
  route:stops.map(([code,time])=>({code,time,minute:minute(time)})),
});
const through=(trainNo,codes,start,line)=>train(trainNo,codes.map((code,i)=>[code,
  `${String(Math.floor((minute(start)+i*6)/60)).padStart(2,'0')}:${String((minute(start)+i*6)%60).padStart(2,'0')}`]),{work:false,line});
const codesOf=read=>read.train.route.map(stop=>stop.code);
const timesOf=read=>read.train.route.map(stop=>stop.time);

// Rørosbanen, graf 11: persontog Hamar–Trondheim gjennom Tynset, Tolga, Os og Røros.
const rorosbanen=[
  through(2384,['TYN','TOL','OS','ROS','GOS','REI'],'06:10',11),
  through(2381,['REI','GOS','ROS','OS','TOL','TYN'],'07:02',11),
  through(2386,['TYN','TOL','OS','ROS'],'13:20',11),
];

test('55219 og 55220 Røros–Tynset: start og slutt med tid, Os og Tolga imellom uten tid', () => {
  const graph=[...rorosbanen,train(55219,[['ROS','08:34']]),train(55219,[['TYN','09:35']]),
    train(55220,[['TYN','09:35']]),train(55220,[['ROS','12:11']])];
  const out=readWorkTrainPieces(graph,'55219');
  assert.equal(out.safe,true);
  assert.deepEqual(codesOf(out),['ROS','OS','TOL','TYN']);
  assert.deepEqual(timesOf(out),['08:34',null,null,'09:35']);
  assert.deepEqual(out.train.route.map(stop=>Boolean(stop.untimed)),[false,true,true,false]);
  assert.equal(out.train.origin_code,'ROS');
  assert.equal(out.train.destination_code,'TYN');
  const back=readWorkTrainPieces(graph,'55220');
  assert.deepEqual(codesOf(back),['TYN','TOL','OS','ROS']);
  assert.deepEqual(timesOf(back),['09:35',null,null,'12:11']);
});

test('54823 Narvik–Bjørnfjell (Ofotbanen): ni stasjoner imellom fra malmtogene', () => {
  const ofotbanen=['NK','DJU','SMS','ORN','ROM','HOR','KAT','FGL','SØS','BJF'];
  const graph=[through(9901,ofotbanen,'05:00',14),through(9902,[...ofotbanen].reverse(),'06:00',14),
    train(54823,[['NK','08:07']],{line:14}),train(54823,[['BJF','08:44']],{line:14})];
  const out=readWorkTrainPieces(graph,'54823');
  assert.deepEqual(codesOf(out),ofotbanen);
  assert.deepEqual(timesOf(out),['08:07',...Array(8).fill(null),'08:44']);
});

test('53129 Voss–Arna (Bergensbanen): en kort strekning med tider, så et punkt i Arna', () => {
  const vossebanen=['VOS','BUL','SGR','EVG','BOL','DL','STH','VAD','TRD','ARN'];
  const graph=[through(612,vossebanen,'06:00',5),through(613,[...vossebanen].reverse(),'07:00',5),
    train(53129,[['VOS','05:15'],['BUL','05:28']],{line:5}),train(53129,[['ARN','09:15']],{line:5})];
  const out=readWorkTrainPieces(graph,'53129');
  assert.equal(out.safe,true);
  assert.deepEqual(codesOf(out),vossebanen);
  assert.deepEqual(timesOf(out),['05:15','05:28',...Array(7).fill(null),'09:15']);
});

test('51863 Kristiansand–Audnedal (Sørlandsbanen): et punkt først, så strekningen inn mot Audnedal', () => {
  const sorlandsbanen=['KRS','NDL','BRL','HØY','MDL','LVL','AUD'];
  const graph=[through(721,sorlandsbanen,'06:00',17),
    train(51863,[['KRS','07:45']],{line:17}),train(51863,[['LVL','10:48'],['AUD','11:00']],{line:17})];
  const out=readWorkTrainPieces(graph,'51863');
  assert.deepEqual(codesOf(out),sorlandsbanen);
  assert.deepEqual(timesOf(out),['07:45',null,null,null,null,'10:48','11:00']);
});

test('53713 Oppdal–Garli (Dovrebanen): flest tog bestemmer stasjonene imellom', () => {
  const dovrebanen=['OPD','FGH','UBG','BÅK','GAL'];
  const graph=[through(41,dovrebanen,'06:00',9),through(43,dovrebanen,'10:00',9),
    // Et tog tegnet uten Ulsberg teller ikke mer enn de to andre.
    through(45,['OPD','FGH','BÅK','GAL'],'14:00',9),
    train(53713,[['OPD','07:46']],{line:9}),train(53713,[['GAL','09:00']],{line:9})];
  assert.deepEqual(stationsBetween(graph,'OPD','GAL','53713'),['FGH','UBG','BÅK']);
  assert.deepEqual(codesOf(readWorkTrainPieces(graph,'53713')),dovrebanen);
});

test('et stykke tegnet to ganger, der to deler av en graf møtes, regnes én gang', () => {
  const graph=[...rorosbanen,train(55219,[['ROS','08:34']]),train(55219,[['ROS','08:35']]),train(55219,[['TYN','09:35']])];
  assert.equal(ownPieces(graph,'55219').length,2);
  assert.deepEqual(codesOf(readWorkTrainPieces(graph,'55219')),['ROS','OS','TOL','TYN']);
});

test('innstilt arbeidstog: hele ruta er innstilt', () => {
  const graph=[...rorosbanen,train(55219,[['ROS','08:34']],{cancelled:true}),train(55219,[['TYN','09:35']],{cancelled:true})];
  const out=readWorkTrainPieces(graph,'55219');
  assert.equal(out.train.cancelled_hint,true);
  assert.ok(out.train.route.every(stop=>stop.cancelled));
});

test('tolkes ikke: ett punkt alene (1552 og 54679 Fredrikstad)', () => {
  const graph=[...rorosbanen,train(54679,[['ROS','10:30']])];
  assert.deepEqual(readWorkTrainPieces(graph,'54679'),{safe:false,reason:'one-point'});
});

test('tolkes ikke: arbeidstog som holder en strekning (53344 Hallingskeid–Myrdal, 54722 Berg–Ingedal)', () => {
  const graph=[through(61,['MYR','HAL','FGN','FIN'],'06:00',5),
    train(53344,[['MYR','07:00']],{line:5}),train(53344,[['HAL','15:13']],{line:5})];
  const sections=[{train_no:'53344',line_number:5,section_codes:['HAL','MYR'],time:'09:02'}];
  assert.deepEqual(readWorkTrainPieces(graph,'53344',sections),{safe:false,reason:'holds-line'});
  // Uten OBS-markering ville det sett ut som et tog Myrdal–Hallingskeid.
  assert.equal(readWorkTrainPieces(graph,'53344').safe,true);
});

test('tolkes ikke: et punkt på stasjonen der toget allerede er (55100 Gyland, 55020 Fagerhaug)', () => {
  const graph=[through(721,['SIR','GYL','SVT'],'06:00',17),
    train(55100,[['SIR','12:00'],['GYL','12:20']],{line:17}),train(55100,[['GYL','14:00']],{line:17})];
  assert.deepEqual(readWorkTrainPieces(graph,'55100'),{safe:false,reason:'same-station'});
  const points=[...rorosbanen,train(55020,[['ROS','08:05']]),train(55020,[['ROS','11:05']])];
  assert.deepEqual(readWorkTrainPieces(points,'55020'),{safe:false,reason:'same-station'});
});

test('tolkes ikke: ingen andre tog kjører mellom punktene (54650 Ski–Sarpsborg)', () => {
  const graph=[through(1,['SKI','SKD','LAN'],'06:00',24),train(54650,[['SKI','09:00']],{line:24}),train(54650,[['SBO','11:01']],{line:24})];
  assert.deepEqual(readWorkTrainPieces(graph,'54650'),{safe:false,reason:'no-way-between'});
});

test('tolkes ikke: punktene står i feil rekkefølge eller samtidig', () => {
  const same=[...rorosbanen,train(55219,[['ROS','08:34']]),train(55219,[['TYN','08:34']])];
  assert.deepEqual(readWorkTrainPieces(same,'55219'),{safe:false,reason:'time-order'});
  const overlap=[...rorosbanen,train(55219,[['ROS','08:34'],['OS','09:00']]),train(55219,[['TYN','08:50']])];
  assert.deepEqual(readWorkTrainPieces(overlap,'55219'),{safe:false,reason:'overlap'});
});

test('tolkes ikke: veien imellom går gjennom en stasjon toget er tegnet på', () => {
  // Røros 08:34, Tynset 09:35, Os 10:30: veien Tynset–Os går tilbake gjennom Tolga, men toget er ikke tegnet der.
  const graph=[...rorosbanen,train(55219,[['ROS','08:34'],['OS','08:50']]),train(55219,[['TYN','09:35']]),train(55219,[['TOL','10:30']])];
  assert.deepEqual(readWorkTrainPieces(graph,'55219'),{safe:false,reason:'way-back'});
});

test('tolkes ikke: for mange stykker', () => {
  const graph=[...rorosbanen,...['06:00','07:00','08:00','09:00','10:00'].map((time,i)=>train(55219,[[i%2?'TYN':'ROS',time]]))];
  assert.deepEqual(readWorkTrainPieces(graph,'55219'),{safe:false,reason:'more-pieces'});
});

test('følges som vanlig: tog som ikke er arbeidstog, tog med én tegnet strekning, og punkter nær midnatt', () => {
  // 2105: et persontog som bare står som et punkt i denne grafen, og fortsetter i en annen.
  const regular=[...rorosbanen,train(2105,[['ROS','08:34']],{work:false}),train(2105,[['TYN','09:35']],{work:false})];
  assert.equal(readWorkTrainPieces(regular,'2105'),null);
  // 54547 Lillestrøm–Eidsvoll: én strekning med tider hele veien.
  const line=[...rorosbanen,train(54547,[['ROS','08:03'],['OS','08:20'],['TOL','08:40']])];
  assert.equal(readWorkTrainPieces(line,'54547'),null);
  // 54216 Lillestrøm 01:00 og 54730 Moss 23:12: kan høre til gårsdagens eller morgendagens graf.
  assert.deepEqual(readWorkTrainPieces([...rorosbanen,train(54216,[['ROS','00:30']]),train(54216,[['TYN','02:00']])],'54216'),{edge:true});
  assert.deepEqual(readWorkTrainPieces([...rorosbanen,train(54730,[['ROS','22:00']]),train(54730,[['TYN','23:12']])],'54730'),{edge:true});
  // Et tognummer som ikke finnes i grafen.
  assert.equal(readWorkTrainPieces(rorosbanen,'99999'),null);
});

test('stykker på samme stasjon uten et punkt alene settes sammen med opphold (53134 Tunga–Finse–Ål)', () => {
  const bergensbanen=['FIN','TUN','HAU','UST','GEI','HOL','ÅL'];
  const graph=[through(61,bergensbanen,'06:00',5),
    train(53134,[['TUN','13:20'],['FIN','13:30']],{line:5}),train(53134,[['FIN','13:40'],['TUN','13:50']],{line:5}),train(53134,[['ÅL','15:00']],{line:5})];
  const out=readWorkTrainPieces(graph,'53134');
  assert.equal(out.safe,true);
  assert.deepEqual(codesOf(out),['TUN','FIN','TUN','HAU','UST','GEI','HOL','ÅL']);
  const finse=out.train.route[1];
  assert.deepEqual([finse.arrival_time,finse.time],['13:30','13:40']);
});

test('tog som passerer en stasjon uten tid: 55219 og 55220 på Os og Tolga, med tidene før og etter', () => {
  const graph=[...rorosbanen,train(55219,[['ROS','08:34']]),train(55219,[['TYN','09:35']]),
    train(55220,[['TYN','09:35']]),train(55220,[['ROS','12:11']]),
    // Ikke tolket: ett punkt alene, og et arbeidstog som holder en strekning.
    train(54679,[['TOL','10:30']]),train(53344,[['ROS','07:00']]),train(53344,[['TYN','15:13']])];
  const sections=[{train_no:'53344',section_codes:['ROS','TYN']}];
  const at=code=>workTrainsPassing(graph,code,sections).map(read=>{
    const {from,to}=untimedWindow(read.route,code);
    return `${read.train_no} ${from.time}–${to.time}`;
  });
  assert.deepEqual(at('OS'),['55219 08:34–09:35','55220 09:35–12:11']);
  assert.deepEqual(at('TOL'),['55219 08:34–09:35','55220 09:35–12:11']);
  // På Røros og Tynset har togene tid, og står på tavla som før.
  assert.deepEqual(at('ROS'),[]);
  assert.deepEqual(at('TYN'),[]);
  // Et tog som ikke er arbeidstog, regnes ikke med.
  assert.deepEqual(workTrainsPassing([...rorosbanen,train(2105,[['ROS','08:34']],{work:false}),train(2105,[['TYN','09:35']],{work:false})],'OS'),[]);
});

test('tidsrommet ved en stasjon uten tid: tiden før og etter, også etter en strekning med tider (53129 Dale)', () => {
  const route=[{code:'VOS',time:'05:15'},{code:'BUL',time:'05:28'},{code:'DL',time:null,untimed:true},{code:'ARN',time:'09:15'}];
  assert.deepEqual(Object.values(untimedWindow(route,'DL')).map(stop=>stop.code),['BUL','ARN']);
  assert.equal(untimedWindow(route,'BUL'),null);
  assert.equal(untimedWindow(route,'OSL'),null);
});
