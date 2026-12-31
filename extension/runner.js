import {origin,safe,matchLink,formats,source,workId,delay,valid,filename,skip} from './core.mjs'
const worker = (op,data={})=>chrome.runtime.sendMessage({to:'worker',op,...data})
const db = await new Promise((resolve,reject)=>{
  const req = indexedDB.open('archive',1)
  req.onupgradeneeded = ()=>req.result.createObjectStore('queue')
  req.onsuccess = ()=>resolve(req.result)
  req.onerror = ()=>reject(req.error)
})
function store(value) {
  return new Promise((resolve,reject)=>{
    const tx = db.transaction('queue',value?'readwrite':'readonly')
    const os = tx.objectStore('queue')
    const request = value ? os.put(value,1) : os.get(1)
    tx.oncomplete = ()=>resolve(request.result)
    tx.onabort = ()=>reject(tx.error)
  })
}
const state = await store() || {jobs:[],history:{},until:0}
// Quarantine old active batches once on upgrade. Keep progress and history.
if(!state.guardVersion) {
  for(const job of state.jobs) if(job.status==='run' && !workId(job.url))
    Object.assign(job,{status:'paused',error:'UPGRADE'})
  state.guardVersion=1
  await store(state)
}
const active = ()=>state.jobs.some(j=>j.status==='run')
let writes = Promise.resolve()
function persist() {
  const snapshot = structuredClone(state)
  writes = writes.then(()=>store(snapshot)).catch(e=>{
    for (const j of state.jobs) if(j.status==='run') Object.assign(j,{status:'paused',error:'DB'})
    console.error(e)
  })
  return writes
}
function command(m) {
  if (m.op==='list') return {jobs:state.jobs,until:state.until}
  if (m.op==='add') {
    const url = source(m.url)
    const id = workId(url)
    const format=m.format || 'epub'
    if(!formats.includes(format)) throw Error('FORMAT')
    if(m.requestId && state.jobs.some(j=>j.requestId===m.requestId)) return true
    if(state.jobs.some(j=>j.url===url && (j.format||'epub')===format && j.status==='run')) return 'DUP'
    state.jobs.unshift({key:crypto.randomUUID(),requestId:m.requestId,format,url,native:m.native===true && format==='html',ratingConsent:m.native===true && m.ratingConsent===true && format==='html',mode:m.mode,naming:m.naming,all:m.all,
      snapshot:!id && m.visible?.rows?.length ? m.visible : null,next:id?'':url,pages:[],items:id?[{id,title:id,stamp:'',visible:m.visible}]:[],status:'run',error:''})
  } else {
    const j = state.jobs.find(j=>j.key===m.key)
    if (!j) return
    // A second task center can still show stale buttons between refreshes.
    // Acknowledge the message so its UI refreshes without reviving this job.
    if (j.status==='cancelled' && m.op!=='remove') return true
    if (m.op==='pause') j.status='paused'
    if (m.op==='cancel') j.status='cancelled'
    if (m.op==='remove' && j.status!=='run') state.jobs.splice(state.jobs.indexOf(j),1)
    if (m.op==='retry' || m.op==='directResume' || m.op==='resume' || m.op==='skipRating' || m.op==='manual' || m.op==='native') {
      if(state.jobs.some(other=>other!==j && other.url===j.url && (other.format||'epub')===(j.format||'epub') && other.status==='run')) return 'DUP'
      if(m.op==='directResume') {
        if(j.status!=='paused' || j.format!=='html') return false
        j.native=true
        j.ratingConsent=true
      }
      if(m.op==='manual' || m.op==='native') {
        const item=j.items.find(i=>!i.result)
        if(j.status!=='paused' || !item || item.id!==m.id || j.format!=='html' ||
           !matchLink([j.current],item.id,'html') || item.saving || Number.isInteger(item.download)) return false
        j.native=true
        if(m.op==='manual') {
          item.manual=true
          complete(j,item)
        } else item.direct=j.current
      }
      if(m.op==='skipRating') {
        const item=j.items.find(i=>!i.result)
        if(j.status!=='paused' || j.error!=='RATING' || !item || item.id!==m.id || workId(j.current)!==item.id) return false
        item.result='skip'
      }
      if (m.op==='retry') for (const i of j.items) if(i.result==='failed') {
        delete i.saving
        delete i.result
        delete i.error
      }
      Object.assign(j,{status:'run',error:'',tries:0})
    }
  }
  return persist().then(()=>worker('active',{value:active()}))
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
  if(m.to!=='runner') return
  Promise.resolve().then(()=>command(m)).then(reply,()=>reply(false))
  return true
})
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function pace(j,url) {
  j.current=url
  while(Date.now()<state.until && j.status==='run') await wait(Math.min(500,state.until-Date.now()))
  if(j.status!=='run') throw Error('STOP')
  state.until=Date.now()+5000+Math.random()*3000
}
async function readPage(j,url) {
  await pace(j,url)
  const data=await worker('page',{url,ratingConsent:!!(j.native && j.ratingConsent && j.format==='html' && workId(url))})
  if(data?.error==='429') state.until=Date.now()+300000
  if(!data || data.error) throw Error(data?.error||'TAB')
  return data
}
async function request(j,url) {
  await pace(j,url)
  const r=await fetch(url,{credentials:'include',signal:AbortSignal.timeout(60000),cache:'no-store'})
  if(r.status===429) {
    state.until=Date.now()+delay(r.headers.get('retry-after'))
    throw Error('429')
  }
  if(new URL(r.url).origin!==origin || r.status===403 || r.status===401 ||
    r.headers.get('cf-mitigated')==='challenge' || r.url.includes('/users/login')) throw Error('CHECK')
  if(!r.ok) throw Error(String(r.status))
  {
    const format=j.format||'epub'
    if(format!=='html' && r.headers.get('content-type')?.includes('text/html')) throw Error('CHECK')
    const blob=await r.blob()
    const bytes=new Uint8Array(await blob.slice(0,format==='html'?262144:128).arrayBuffer())
    if(!valid(bytes,format)) throw Error(format==='html'?'BAD_HTML':'INVALID')
    return blob
  }
}
async function save(j,i,blob,direct) {
  // Persist intent before the external side effect, even if the worker dies
  // before returning a download ID. Uncertain saves require explicit retry.
  i.saving=true
  await persist()
  if(j.status!=='run') { delete i.saving; return }
  const url=direct || URL.createObjectURL(blob)
  i.native=!!direct
  try {
    i.download=await worker(direct?'native':'save',{url,work:i.id,name:filename(i,j.naming,j.format)})
    if(!Number.isInteger(i.download)) throw Error('SAVE')
    await persist()
    await finish(j,i)
  } catch(e) {
    if(i.saving && !Number.isInteger(i.download)) throw Error('UNCERTAIN')
    throw e
  } finally { if(!direct) URL.revokeObjectURL(url) }
}
async function finish(j,i) {
  let status
  do {
    // A missing reply is not a failed download. Keep the ID for a status-only resume.
    if(j.status!=='run') return
    try {
      status=await worker('status',{id:i.download,work:i.native?i.id:null})
    } catch { throw Error('STATUS') }
    if(!status) throw Error('STATUS')
    if(status==='in_progress') {
      if(j.status!=='run') return
      await wait(750)
    }
  } while(status==='in_progress')
  delete i.download
  delete i.saving
  if(status!=='complete') throw Error(i.native?'NATIVE_INTERRUPTED':'SAVE')
  complete(j,i)
}
function complete(j,i) {
  state.history[!j.format || j.format==='epub' ? i.id : i.id+'.'+j.format]={stamp:i.stamp}
  i.result='done'
}
async function step(j,i) {
  if(!i) {
    if(!j.next) { j.status='done'; return }
    const page=j.next
    j.current=page
    const snap=j.snapshot || await readPage(j,page)
    if(source(snap.url)!==page) throw Error('REDIRECT')
    const data={items:[...new Map(snap.rows.map(w=>[w.id,w])).values()],next:snap.next?safe(snap.next,page):''}
    delete j.snapshot
    if(!data.items.length) throw Error('EMPTY')
    const known=new Set(j.items.map(w=>w.id))
    j.items.push(...data.items.filter(w=>!known.has(w.id)))
    j.pages.push(page)
    j.next=j.all && !j.pages.includes(data.next) ? data.next : ''
    return
  }
  if(Number.isInteger(i.download)) return finish(j,i)
  if(i.saving) throw Error('UNCERTAIN')
  if(j.mode==='skip' && await worker('existing',{id:i.id,format:j.format||'epub'})==='found') {
    i.result='skip'
    return
  }
  if(skip(state.history[!j.format || j.format==='epub' ? i.id : i.id+'.'+j.format],i,j.mode)) { i.result='skip'; return }
  if(j.native && j.format==='html' && matchLink([i.direct],i.id,'html')) {
    const direct=i.direct
    delete i.direct
    await pace(j,direct)
    return save(j,i,null,direct)
  }
  const url=origin+'/works/'+i.id
  let visible=i.visible
  delete i.visible
  const format=j.format||'epub'
  let direct=matchLink(visible?.links || [visible?.href],i.id,format)
  if(!direct) {
    visible=await readPage(j,url)
    direct=matchLink(visible.links,i.id,format)
    if(!direct) throw Error('FORMAT')
  }
  const meta={url:direct,title:visible.title||i.title,author:visible.author||'Anonymous'}
  i.title=meta.title
  i.author=meta.author
  if(j.native && format==='html') {
    await pace(j,meta.url)
    return save(j,i,null,meta.url)
  }
  const blob=await request(j,meta.url)
  if(j.status==='run') await save(j,i,blob)
}
async function tick() {
  const j=state.jobs.findLast(job=>job.status==='run')
  if(!j) return
  const i=j.items.find(w=>!w.result)
  j.processing=i?.id || ''
  try {
    await step(j,i)
    j.error=''
    j.tries=0
  } catch(e) {
    if(j.status!=='run') return
    const code=e instanceof TypeError || e.name==='TimeoutError' ? 'NETWORK' : e.message
    j.error=code
    j.tries=(j.tries||0)+1
    if(code==='429' || code==='NETWORK' || /^5\d\d$/.test(code)) {
      if(code!=='429') state.until=Date.now()+15000*2**(j.tries-1)
      if(j.tries>=4) j.status='paused'
    } else if(i && ['404','410','INVALID','FORMAT','SAVE','UNCERTAIN'].includes(code)) {
      Object.assign(i,{result:'failed',error:code})
      j.tries=0
    } else j.status='paused'
  } finally {
    j.processing=''
    await persist()
    if(!active()) await worker('active',{value:false})
  }
}
await worker('active',{value:active()})
for(;;) {
  if(active()) await tick()
  else await wait(500)
}
