import fs from 'node:fs';

async function verify(crud, persistence, utils) {
  let total = 0;
  const assert = (ok, msg) => { if (!ok) throw Error(msg); total++; };
  const pt = persistence.slice(persistence.indexOf('function ptBrDateToISO('), persistence.indexOf('function getCourtId('));
  const cases = new Function('input', pt + crud.split('let currentBookingMode')[0] + `
    const state = { bookings: input.court.slice(), waitlist: input.wait.slice(), history: [], withdrawals: [] };
    const currentUser = input.user, hasLoadedOnce = input.loaded, _timeSynced = input.synced;
    const getAccurateNow = () => new Date(input.clock || '2026-12-04T03:02:00Z'), getTodayDate = () => '04/12/2026';
    const getVerifiedAutomationNow = () => input.synced ? getAccurateNow() : null;
    const parseDate = () => null, getPeriodoStr = () => '', saveLocal = () => {}, render = () => {}, showToast = () => {};
    const storage = { get: () => '01/12/2026', set(){ } };
    let lastClosingDate = '04/12/2026';
    const writes = [];
    _persistClosing = items => writes.push(...items);
    if (input.force) closeAllActivities({force:true,dateStr:input.force,snapshot:state});
    else if (input.live) { lastClosingDate = ''; closeAllActivities(); }
    else closeStaleActivities();
    return {writes,state,lastClosingDate};
  `);
  const row = (id, createdAt, data = {}) => ({id, createdAt, updatedAt:createdAt, startTime:'08:00', players:[], ...data});
  const old = row('old','2026-12-04T02:30:00Z',{registrationDate:'03/12/2026'});
  const court = [old, row('today','2026-12-04T03:01:00Z'),row('future','2026-12-05T14:00:00Z'),
    row('unknown','2026-12-02T14:00:00Z',{updatedAt:null}),row('ambiguous','2026-12-04T02:30:00Z',{registrationDate:'04/12/2026'})];
  const wait = [row('queue','2026-12-02T12:00:00Z')];
  const run = (extra={}) => cases({court,wait,user:'esportes',loaded:true,synced:true,...extra});
  const result = run();
  assert(result.writes.length===2 && result.writes.find(x=>x.id==='old')?.row.history_date==='2026-12-03','virada em São Paulo');
  assert(result.writes.find(x=>x.id==='queue')?.row.withdrawn_date==='2026-12-02','datas anteriores independentes');
  assert(result.state.bookings.length===4 && result.state.bookings[0].id==='today','mantém a sessão recente e demais inelegíveis');
  assert(result.writes.every(x=>x.expectCreatedAt && x.expectUpdatedAt),'exige carimbos do servidor');
  assert(result.lastClosingDate==='04/12/2026','não altera o marcador do fechamento normal');
  for(const extra of [{loaded:false},{synced:false},{user:'publico'},{force:'04/12/2026'},{force:'01/12/2026'}])
    assert(run(extra).writes.length===0,'nenhuma escrita fora de condição: '+JSON.stringify(extra));
  assert(run({force:'03/12/2026'}).writes.map(x=>x.id).join()==='old','forçado limita pelo dia real');
  assert(run({live:true,clock:'2026-12-05T00:59:59Z'}).writes.length===0,'21h59 no clube ainda não fecha');
  const daily=run({live:true,clock:'2026-12-05T01:00:00Z',court:[court[1]],wait:[]});
  assert(daily.writes.length===1 && daily.writes[0].row.history_date==='2026-12-04','22h fecha no dia de São Paulo');
  assert(run({live:true,synced:false,clock:'2026-12-05T01:03:00Z'}).writes.length===0,'hora sem sincronização não autoriza fechamento');
  const close = persistence.slice(persistence.indexOf('async function dbCloseSessionsConditional('),persistence.indexOf('// Ação destrutiva e explícita'));
  const execute = new Function('shared','items',close + `
    let _sessionGen = 1;
    const _writeTracker = {begin(){},end(){}};
    const isSessionCurrent = ()=>true, _afterConfirmedRow = ()=>{}, _withTimeout = x=>x, _classifyRowsResponse = x=>x;
    const _serializeRow = (id,fn)=>fn();
    const supabaseClient = {from(){return {update(changes){
      const filters=[];
      return {eq(k,v){filters.push([k,v]);return this;},select(){
        if(filters.some(([k,v])=>shared.row[k]!==v)) return {conflict:true};
        Object.assign(shared.row,changes,{updated_at:'2026-12-04T03:03:00Z'});
        shared.applied++;
        return {ok:true,row:shared.row};
      }};
    }};}};
    return dbCloseSessionsConditional(items);
  `);
  const items = result.writes.filter(x=>x.id==='old');
  const db = version => ({applied:0,row:{id:'old',status:'court',created_at:old.createdAt,updated_at:version}});
  for(const clients of [2,5,10]){
    const shared = db(old.updatedAt);
    const attempts = await Promise.all(Array.from({length:clients},()=>execute(shared,items)));
    assert(shared.applied===1 && attempts.flatMap(x=>x.skipped).length===clients-1,clients+' clientes simulados');
  }
  const changed=db('2026-12-04T03:01:30Z');
  assert((await execute(changed,items)).skipped.length===1 && changed.applied===0,'não sobrescreve versão atualizada');
  const chunk=utils.slice(utils.indexOf('let _timeOffset'),utils.indexOf('// Sincronizar imediatamente'));
  const utc = new Function('response',chunk + `
    fetchWithTimeout = async url => ({ok:url.endsWith('timeZone=UTC'),json:async()=>response});
    return TIME_SOURCES[1].fetch();
  `);
  assert(await utc({timeZone:'UTC',dateTime:'2026-12-04T12:10:30.1234567'})===Date.parse('2026-12-04T12:10:30.123Z'),'hora UTC não depende do fuso local');
  let rejected=false;
  try { await utc({timeZone:'America/Sao_Paulo',dateTime:'2026-12-04T09:10:30'}); } catch { rejected=true; }
  assert(rejected,'rejeita fuso inesperado');
  const anchored = new Function('performance', chunk + `
    _anchorVerifiedAutomationClock(Date.parse('2026-12-04T12:10:30Z'), 10);
    return getVerifiedAutomationNow();
  `);
  assert(anchored({now:()=>1010}).toISOString()==='2026-12-04T12:10:31.000Z','relógio operacional usa tempo monotônico');
  assert(anchored({now:()=>900010})===null,'sincronização vencida não permite fechamento');
  return total;
}

const repo = new URL('../../../', import.meta.url);
const read = name => fs.readFileSync(new URL(name, repo), 'utf8');
console.log('[retroactive-closing] ' + await verify(read('js/bookings/crud.js'), read('js/supabase/persistence.js'), read('js/utils.js')) + ' verificações passaram');
