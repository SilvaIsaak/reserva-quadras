import fs from 'node:fs';

function verify(boot) {
  let passed=0;
  const assert=(ok,msg)=>{if(!ok)throw Error(msg);passed++;};
  const i=boot.indexOf('function refreshStaffAfterPause');
  if(i<0)throw Error('agendador de retomada ausente');
  const s=boot.slice(i,boot.indexOf("window.addEventListener('keydown'",i));
  const setup=`
    let currentUser=opts.user, hasLoadedOnce=opts.loaded;
    const navigator={onLine:opts.online}, windows={}, docs={}, calls=[], callbacks=[];
    const window={addEventListener:(event,cb)=>windows[event]=cb};
    const document={hidden:opts.hidden,addEventListener:(event,cb)=>docs[event]=cb};
    const setInterval=(cb,ms)=>callbacks.push({cb,ms});
    const setConnectionState=online=>calls.push(['indicator',online]);
    const loadPublicState=()=>calls.push(['public']);
    const requestSync=(parts,opts)=>calls.push(['sync',parts,opts.delay]);
  `;
  const end=`
    calls.length=0;
    if(opts.event==='poll') callbacks[0].cb();
    if(opts.event==='online') windows.online();
    if(opts.event==='visible') docs.visibilitychange();
    if(opts.event==='offline') windows.offline();
    return calls;
  `;
  const run=new Function('opts',setup+s+end);
  const base={user:'esportes',loaded:true,online:true,hidden:false};
  const test=(event,extra,want)=>assert(JSON.stringify(run({...base,event,...extra}))===JSON.stringify(want),event+JSON.stringify(extra));
  test('poll',{},[['sync','sessions',0]]);
  test('poll',{loaded:false},[['sync','full',0]]);
  test('poll',{online:false},[]);
  test('poll',{hidden:true},[]);
  test('poll',{user:null},[]);
  test('poll',{user:'publico'},[]);
  test('online',{},[['sync',['courts','settings'],0]]);
  test('online',{loaded:false},[['sync','full',0]]);
  test('online',{user:'publico'},[['public']]);
  test('visible',{},[['sync',['courts','settings'],0]]);
  test('visible',{hidden:true},[]);
  test('offline',{},[['indicator',false]]);
  return passed;
}
console.log('[staff-resync] ' + verify(fs.readFileSync(new URL('../../../js/boot.js', import.meta.url),'utf8')) + ' verificações passaram');
