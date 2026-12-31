// Exercise the real runner against in-memory browser APIs. No AO3 traffic.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {origin} from './core.mjs'
const code=(await readFile(new URL('runner.js',import.meta.url),'utf8'))
  .replace("'./core.mjs'",JSON.stringify(new URL('core.mjs',import.meta.url).href))
  .split('for(;;)')[0]+'export {command,state,tick}'
let saved, seq=0, saves=0
globalThis.indexedDB={open(){
  const req={result:{transaction(){
    const tx={objectStore:()=>({
      get:()=>({result:structuredClone(saved)}),
      put:v=>{saved=structuredClone(v);return {}}
    })}
    queueMicrotask(()=>tx.oncomplete())
    return tx
  }}}
  queueMicrotask(()=>req.onsuccess())
  return req
}}
globalThis.chrome={runtime:{
  onMessage:{addListener(){}},
  sendMessage:async m=>m.op==='save'?++saves:m.op==='status'?'complete':true
}}
const boot=()=>import('data:text/javascript;base64,'+Buffer.from(code).toString('base64')+'#'+(++seq))
const add={op:'add',url:origin+'/works/17',visible:{href:origin+'/downloads/17/test.epub'},mode:'skip',naming:'id'}
function response(status) {
  globalThis.fetch=async url=>({url,status,headers:new Headers(),ok:status===200,
    blob:async()=>new Blob(['PK\x03\x04mimetypeapplication/epub+zip'])})
}
test('pause, restart, resume, complete, then deduplicate',async()=>{
  saved=null
  let r=await boot()
  await r.command(add)
  const key=r.state.jobs[0].key
  await r.command({op:'pause',key})
  r=await boot()
  assert.equal(r.state.jobs[0].status,'paused')
  await r.command({op:'resume',key})
  response(200)
  await r.tick()
  r=await boot()
  await r.tick()
  assert.equal(r.state.jobs[0].status,'done')
  await r.command(add)
  await r.tick()
  assert.equal(r.state.jobs[0].items[0].result,'skip')
  assert.equal(saves,1)
})
test('offline backoff survives restart, cancellation stops the queue',async()=>{
  saved=null
  const r=await boot()
  await r.command(add)
  globalThis.fetch=async()=>{throw TypeError('offline')}
  await r.tick()
  const after=await boot()
  const j=after.state.jobs[0]
  assert.equal(j.error,'NETWORK')
  assert.ok(after.state.until>Date.now())
  await after.command({op:'cancel',key:j.key})
  await after.tick()
  assert.equal(j.status,'cancelled')
})
test('verification pauses immediately',async()=>{
  saved=null
  const r=await boot()
  await r.command(add)
  response(403)
  await r.tick()
  assert.equal(r.state.jobs[0].status,'paused')
  assert.equal(r.state.jobs[0].error,'CHECK')
})
test('legacy EPUB history does not skip HTML for the same work',async()=>{
  saved={jobs:[],history:{17:{stamp:'old'}},until:0}
  const r=await boot()
  await r.command({...add,format:'html',visible:{links:[origin+'/downloads/17/test.html']}})
  globalThis.fetch=async url=>({url,status:200,headers:new Headers({'content-type':'text/html'}),ok:true,
    blob:async()=>new Blob(['<div id="chapters">Work</div>'])})
  await r.tick()
  assert.equal(r.state.jobs[0].items[0].result,'done')
  assert.ok(saved.history['17.html'])
  assert.equal(saved.history[17].stamp,'old')
})
test('captured filtered listing -> tab links -> HTML -> second page, without background page fetches',async t=>{
  saved=null
  const r=await boot()
  const base=origin+'/users/jiuxiao/pseuds/jiuxiao/works?fandom_id=23172234'
  const row={id:'33539260',title:'Example',stamp:'1'}
  const next=base+'&page=2'
  const original=chrome.runtime.sendMessage
  t.after(()=>{chrome.runtime.sendMessage=original})
  const calls=[]
  chrome.runtime.sendMessage=async m=>{
    if(m.op!=='page') return original(m)
    calls.push(m.url)
    if(m.url===next) return {url:next,rows:[row,{...row,id:'19'}]}
    return {links:[origin+'/downloads/33539260/work.html']}
  }
  await r.command({...add,format:'html',url:base,all:true,visible:{url:base,rows:[row,row],next}})
  const j=r.state.jobs[0]
  await r.tick()
  assert.equal(j.items.length,1)
  assert.deepEqual(calls,[])
  globalThis.fetch=async url=>{
    assert.equal(url,origin+'/downloads/33539260/work.html')
    return {url,status:200,headers:new Headers(),ok:true,blob:async()=>new Blob(['<div id="preface">test</div>'])}
  }
  const now=Date.now
  let clock=now()
  Date.now=()=>clock+=10000
  t.after(()=>{Date.now=now})
  await r.tick()
  assert.equal(j.items[0].result,'done')
  await r.tick()
  assert.deepEqual(calls,[origin+'/works/33539260',next])
  assert.equal(j.items.length,2)
  assert.equal(j.pages.length,2)
})
test('old paused job without snapshot resumes via tab and preserves verification reason',async t=>{
  saved=null
  const r=await boot()
  const original=chrome.runtime.sendMessage
  t.after(()=>{chrome.runtime.sendMessage=original})
  chrome.runtime.sendMessage=async m=>m.op==='page'?{error:'VERIFY'}:original(m)
  await r.command({...add,url:origin+'/users/a/works',visible:null})
  const j=r.state.jobs[0]
  await r.command({op:'pause',key:j.key})
  await r.command({op:'resume',key:j.key})
  await r.tick()
  assert.equal(j.status,'paused')
  assert.equal(j.error,'VERIFY')
  assert.equal(j.pages.length,0)
})
test('20 works: distinct file IDs even after a restart and repeated submission',async t=>{
  saved=null
  let r=await boot()
  const original=chrome.runtime.sendMessage, now=Date.now
  let clock=now()
  Date.now=()=>clock+=10000
  t.after(()=>{Date.now=now;chrome.runtime.sendMessage=original})
  const url=origin+'/users/a/works'
  const rows=Array.from({length:20},(_,n)=>({id:String(300+n),title:'Same',stamp:'a'}))
  const input={...add,url,visible:{url,rows},mode:'force',format:'html',requestId:'test'}
  const names=[]
  chrome.runtime.sendMessage=async m=>{
    if(m.op==='page') return {links:[origin+'/downloads/'+m.url.split('/').pop()+'/work.html']}
    if(m.op==='save') names.push(m.name)
    return original(m)
  }
  globalThis.fetch=async url=>({url,status:200,headers:new Headers(),ok:true,blob:async()=>new Blob(['<div id="preface">work</div>'])})
  await r.command(structuredClone(input))
  await r.command(structuredClone(input))
  for(let n=0;n<45;n++){
    await r.tick()
    if(n===1) r=await boot()
  }
  assert.deepEqual(names,rows.map(w=>'AO3/'+w.id+'.html'))
})
test('unconfirmed first save never replays and next work can proceed',async()=>{
  saved=null
  const r=await boot()
  await r.command(add)
  const j=r.state.jobs[0]
  j.items[0].saving=true
  j.items.push({id:'18',title:'Next',visible:{href:origin+'/downloads/18/test.epub'}})
  response(200)
  const before=saves
  await r.tick()
  assert.equal(j.items[0].error,'UNCERTAIN')
  assert.equal(saves,before)
  await r.tick()
  assert.equal(j.items[1].result,'done')
  assert.equal(saves,before+1)
})
test('different submissions for same running job are refused; skip uses browser evidence',async t=>{
  saved=null
  const r=await boot()
  await r.command(add)
  assert.equal(r.command({...add,requestId:'other'}),'DUP')
  const orig=chrome.runtime.sendMessage
  t.after(()=>chrome.runtime.sendMessage=orig)
  chrome.runtime.sendMessage=async m=>m.op==='existing'?'found':orig(m)
  await r.tick()
  assert.equal(r.state.jobs[0].items[0].result,'skip')
})
test('skip only the exact paused rating item, leave history intact',async()=>{
  saved=null
  const r=await boot()
  await r.command(add)
  const j=r.state.jobs[0]
  Object.assign(j,{error:'RATING',status:'paused',current:origin+'/works/17'})
  j.items.push({id:'18'})
  assert.equal(r.command({op:'skipRating',key:j.key,id:'18'}),false)
  await r.command({op:'skipRating',key:j.key,id:'17'})
  assert.equal(j.items[0].result,'skip')
  assert.equal(j.items[1].result,undefined)
  assert.equal(j.status,'run')
  assert.deepEqual(r.state.history,{})
})
test('resume reads already confirmed work even with a stale rating tab and another work open',async t=>{
  const url=origin+'/works/98524041'
  const confirmed=url+'?view_adult=true'
  const orig=globalThis.chrome
  t.after(()=>globalThis.chrome=orig)
  const event={addListener(){}}
  const reads=[]
  globalThis.chrome={runtime:{onStartup:event,onInstalled:event,onMessage:event},alarms:{onAlarm:event},action:{onClicked:event},
    tabs:{query:async()=>[{id:1,url,status:'complete'},{id:2,url:url+'0',status:'complete'},{id:3,url:confirmed,status:'complete'}]},
    scripting:{executeScript:async({target:{tabId}})=>{
      reads.push(tabId)
      return [{result:tabId===1?{error:'RATING'}:{url:confirmed,links:[origin+'/downloads/98524041/example.html']}}]
    }}}
  const code=(await readFile(new URL('worker.js',import.meta.url),'utf8'))
    .replaceAll("from './","from '"+new URL('.',import.meta.url).href)+'\nexport {readPage}'
  const worker=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
  assert.equal((await worker.readPage(url)).url,confirmed)
  assert.deepEqual(reads,[1,3])
})
test('manual confirmation consumes only 98524041, then browser saves 96084661 exactly once',async t=>{
  saved=null
  const r=await boot()
  const original=chrome.runtime.sendMessage
  t.after(()=>chrome.runtime.sendMessage=original)
  const first='98524041',second='96084661'
  const file=id=>origin+'/downloads/'+id+'/work.html?updated_at=1798118900'
  await r.command({...add,url:origin+'/works/'+first,format:'html',mode:'force'})
  const j=r.state.jobs[0]
  j.items.push({id:second,title:'second',visible:{links:[file(second)]}})
  Object.assign(j,{current:file(first),status:'paused',error:'CHECK'})
  const requests=[]
  chrome.runtime.sendMessage=async m=>{
    if(m.op==='native'){requests.push(m.url);return 42}
    return original(m)
  }
  assert.equal(r.command({op:'manual',key:j.key,id:second}),false)
  await r.command({op:'manual',key:j.key,id:first})
  assert.equal(r.command({op:'manual',key:j.key,id:first}),false)
  const restart=await boot()
  await restart.tick()
  assert.deepEqual(requests,[file(second)])
  assert.deepEqual(restart.state.jobs[0].items.map(i=>i.result),['done','done'])
})
test('browser interruption pauses without counting a successful download',async t=>{
  saved=null
  const r=await boot()
  const original=chrome.runtime.sendMessage
  t.after(()=>chrome.runtime.sendMessage=original)
  chrome.runtime.sendMessage=async m=>m.op==='native'?42:m.op==='status'?'interrupted':original(m)
  await r.command({...add,format:'html',native:true,visible:{links:[origin+'/downloads/17/test.html']}})
  await r.tick()
  assert.equal(r.state.jobs[0].error,'NATIVE_INTERRUPTED')
  assert.equal(r.state.jobs[0].status,'paused')
  assert.deepEqual(r.state.history,{})
})
test('one direct selection processes 20 distinct works without prompts across restart',async t=>{
  saved=null
  let r=await boot()
  const original=chrome.runtime.sendMessage, now=Date.now
  let clock=now()
  Date.now=()=>clock+=10000
  t.after(()=>{Date.now=now;chrome.runtime.sendMessage=original})
  const url=origin+'/users/jiuxiao/pseuds/jiuxiao/works?fandom_id=23172234'
  const rows=Array.from({length:20},(_,n)=>({id:String(500+n),title:'Test',stamp:'a'}))
  const ids=[]
  chrome.runtime.sendMessage=async m=>{
    if(m.op==='page') return {links:[origin+'/downloads/'+m.url.split('/').pop()+'/test.html']}
    if(m.op==='native'){ids.push(m.work);return ids.length}
    return original(m)
  }
  await r.command({...add,url,visible:{url,rows},mode:'force',format:'html',native:true})
  for(let n=0;n<22;n++){
    await r.tick()
    if(n===4) r=await boot()
  }
  assert.deepEqual(ids,rows.map(w=>w.id))
  assert.equal(r.state.jobs[0].status,'done')
})
test('rating link is followed once on the same work in a temporary tab only after consent',async t=>{
  const old=globalThis.chrome, event={addListener(){}}
  t.after(()=>globalThis.chrome=old)
  const url=origin+'/works/98524041'
  let page=url
  const actions=[]
  globalThis.chrome={runtime:{onStartup:event,onInstalled:event,onMessage:event},alarms:{onAlarm:event},action:{onClicked:event},
    tabs:{query:async()=>[],create:async()=>({id:12}),get:async()=>({status:'complete',url:page,active:false}),
      update:async(id,args)=>{actions.push([id,args.url]);page=args.url},remove:async()=>{}},
    scripting:{executeScript:async()=>[{result:page===url?{error:'RATING',proceed:url+'?view_adult=true'}:{url:page,links:[origin+'/downloads/98524041/a.html']}}]}}
  const code=(await readFile(new URL('worker.js',import.meta.url),'utf8'))
    .replaceAll("from './","from '"+new URL('.',import.meta.url).href)+'\nexport {readPage,ratingLink}'
  const worker=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'))
  assert.equal((await worker.readPage(url)).error,'RATING')
  assert.equal(actions.length,0)
  assert.equal((await worker.readPage(url,true)).url,url+'?view_adult=true')
  assert.deepEqual(actions,[[12,url+'?view_adult=true']])
  for(const proceed of [origin+'/works/7?view_adult=true','https://example.org/works/98524041?view_adult=true',url+'?view_adult=false'])
    assert.equal(worker.ratingLink({error:'RATING',proceed},url,true),null)
  assert.equal(worker.ratingLink({error:'VERIFY',proceed:url+'?view_adult=true'},url,true),null)
})
test('old direct job only enables rating consent after explicit batch action',async()=>{
  saved=null
  const r=await boot()
  await r.command({...add,format:'html',native:true})
  const job=r.state.jobs[0]
  assert.equal(job.ratingConsent,false)
  await r.command({op:'pause',key:job.key})
  await r.command({op:'directResume',key:job.key})
  const restart=await boot()
  assert.equal(restart.state.jobs[0].ratingConsent,true)
})
test('pause or cancel a pending browser download without blocking the next job',async t=>{
  const original=chrome.runtime.sendMessage
  t.after(()=>chrome.runtime.sendMessage=original)
  for(const op of ['pause','cancel']) {
    saved=null
    let r=await boot()
    await r.command({...add,format:'html',native:true,visible:{links:[origin+'/downloads/17/test.html']}})
    const job=r.state.jobs[0]
    let downloads=0, polls=0
    chrome.runtime.sendMessage=async m=>{
      if(m.op==='native') { downloads++; return 42 }
      if(m.op==='status') {
        assert.equal(m.id,42)
        if(++polls===1) {
          await r.command({op,key:job.key})
          return 'in_progress'
        }
        return 'complete'
      }
      return original(m)
    }
    await r.tick()
    assert.equal(polls,1)
    assert.equal(job.items[0].download,42)
    assert.deepEqual(r.state.history,{})
    await r.command({...add,url:origin+'/works/20',mode:'skip'})
    r.state.history['20']={stamp:''}
    await r.tick()
    assert.equal(r.state.jobs[0].items[0].result,'skip')
    if(op==='pause') {
      r=await boot()
      await r.command({op:'resume',key:job.key})
      await r.tick()
      assert.equal(r.state.jobs.find(j=>j.key===job.key).items[0].result,'done')
      assert.equal(polls,2)
    }
    assert.equal(downloads,1)
  }
})

test('missing status replies preserve the existing download ID across restart',async t=>{
  const original=chrome.runtime.sendMessage
  t.after(()=>chrome.runtime.sendMessage=original)
  saved=null
  let r=await boot(), downloads=0
  chrome.runtime.sendMessage=async m=>{
    if(m.op==='native') { downloads++; return 71 }
    if(m.op==='status') return null
    return original(m)
  }
  await r.command({...add,format:'html',native:true,visible:{links:[origin+'/downloads/17/test.html']}})
  await r.tick()
  const j=r.state.jobs[0]
  assert.equal(j.status,'paused')
  assert.equal(j.error,'STATUS')
  assert.equal(j.items[0].download,71)
  assert.deepEqual(r.state.history,{})
  r=await boot()
  chrome.runtime.sendMessage=async m=>{
    if(m.op==='status') { assert.equal(m.id,71); return 'complete' }
    if(m.op==='native') downloads++
    return original(m)
  }
  await r.command({op:'resume',key:j.key})
  await r.tick()
  assert.equal(downloads,1)
  assert.equal(r.state.jobs[0].items[0].result,'done')
})

test('stale controls cannot revive a cancelled queue, even after restart',async()=>{
  saved=null
  let r=await boot()
  const before=saves
  await r.command(add)
  const {key}=r.state.jobs[0]
  await r.command({op:'pause',key})
  await r.command({op:'cancel',key})
  for(const op of ['resume','pause','retry']) {
    await r.command({op,key})
    assert.equal(r.state.jobs[0].status,'cancelled')
  }
  r=await boot()
  await r.command({op:'resume',key})
  await r.tick()
  assert.equal(r.state.jobs[0].status,'cancelled')
  assert.equal(saves,before)
  assert.deepEqual(r.state.history,{})
  await r.command({op:'remove',key})
  assert.equal(r.state.jobs.length,0)
})
