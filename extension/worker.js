import {capture} from './capture.mjs'
import {source,workId,matchLink,formats} from './core.mjs'

let creating
async function start() {
  if ((await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length) return
  creating ??= chrome.offscreen.createDocument({
    url:'runner.html', reasons:['DOM_PARSER','BLOBS'],
    justification:'Parse AO3 pages and validate EPUB blobs before saving'
  }).finally(()=>creating=null)
  await creating
}
chrome.action.onClicked.addListener(async tab=>{
  let hash = ''
  try { hash = encodeURIComponent(source(tab.url)) } catch {}
  if (hash) {
    await chrome.storage.session.remove(hash)
    try {
      const result=await readTab(tab.id)
      if(result?.url && source(result.url)===decodeURIComponent(hash))
        await chrome.storage.session.set({[hash]:result})
    } catch { /* A fresh tab can still read the page. */ }
  }
  chrome.tabs.create({url:chrome.runtime.getURL('index.html')+'#'+hash})
})
async function readTab(tabId) {
  const [frame]=await chrome.scripting.executeScript({target:{tabId},func:capture})
  return frame.result
}
// Never navigate or close the user's original tab. Only close the temporary
// tab after successful extraction, if it is still inactive on the requested URL.
function ratingLink(page,url,consent) {
  if(consent!==true || page?.error!=='RATING' || !page.proceed || !workId(url)) return null
  try {
    const link=new URL(page.proceed)
    if(source(link.href)!==url || link.pathname!==new URL(url).pathname ||
       link.searchParams.get('view_adult')!=='true') return null
    return link.href
  } catch { return null }
}
async function readPage(url,consent=false) {
  if(source(url)!==url) return {error:'URL'}
  const id=workId(url)
  let destination=url
  if(id) {
    // A rating confirmation can be local to a specific tab URL. Do not
    // navigate, close, or change the user's tabs or acknowledge notices.
    const tabs=await chrome.tabs.query({url:url+'*'})
    let notice
    for(const candidate of tabs) {
      try {
        if(candidate.discarded || candidate.status!=='complete' || source(candidate.url)!==url) continue
        const page=await readTab(candidate.id)
        if(page?.error==='RATING') { notice=page; continue }
        if(page?.url && source(page.url)===url &&
           formats.some(f=>matchLink(page.links,id,f))) return page
      } catch { /* A matching tab may have closed or navigated. */ }
    }
    if(notice) {
      destination=ratingLink(notice,url,consent)
      if(!destination) return notice
    }
  }
  const tab=await chrome.tabs.create({url:destination,active:false})
  let followed=destination!==url
  try {
    for(let n=0;n<80;n++) {
      await new Promise(resolve=>setTimeout(resolve,500))
      const current=await chrome.tabs.get(tab.id)
      if(current.status!=='complete' || !current.url || current.url==='about:blank') continue
      const data=await readTab(tab.id)
      const proceed=ratingLink(data,url,consent)
      if(proceed && !followed && !current.active && current.url===url) {
        followed=true
        await chrome.tabs.update(tab.id,{url:proceed})
        continue
      }
      if(data?.error) return data
      if(!data?.url || source(data.url)!==url) return {error:'REDIRECT'}
      if(workId(url) ? !data.links.length : !data.rows.length)
        return {error:workId(url)?'NO_LINK':'EMPTY'}
      const latest=await chrome.tabs.get(tab.id)
      if(!latest.active && latest.url===data.url) await chrome.tabs.remove(tab.id).catch(()=>{})
      return data
    }
  } catch { return {error:'TAB'} }
  return {error:'TAB'}
}
async function wake() {
  if ((await chrome.storage.local.get('active')).active) {
    await chrome.alarms.create('resume',{periodInMinutes:1})
    await start()
  }
}
chrome.runtime.onStartup.addListener(wake)
chrome.runtime.onInstalled.addListener(wake)
chrome.alarms.onAlarm.addListener(()=>start())
async function handle(m) {
  switch(m.op) {
    case 'page': return readPage(m.url,m.ratingConsent)
    case 'open': await start(); return true
    case 'active':
      await chrome.storage.local.set({active:m.value})
      if (m.value) await chrome.alarms.create('resume',{periodInMinutes:1})
      else await chrome.alarms.clear('resume')
      return true
    case 'existing': {
      if(!/^\d+$/.test(m.id) || !['html','pdf','epub','mobi','azw3'].includes(m.format)) return null
      const suffix='(\\['+m.id+'\\]|[/\\\\]'+m.id+')( \\(\\d+\\))?\\.'+m.format+'$'
      const matches=await chrome.downloads.search({state:'complete',filenameRegex:suffix,limit:50})
      return matches.some(d=>d.exists && d.byExtensionId===chrome.runtime.id) ? 'found' : 'missing'
    }
    case 'native':
      if(!/^\d+$/.test(m.work) || matchLink([m.url],m.work,'html')!==m.url) throw Error('URL')
      return chrome.downloads.download({url:m.url,filename:m.name,conflictAction:'uniquify',saveAs:false})
    case 'save':
      if (!m.url.startsWith('blob:'+chrome.runtime.getURL(''))) throw Error('BLOB')
      return chrome.downloads.download({url:m.url,filename:m.name,conflictAction:'uniquify',saveAs:false})
    case 'status': {
      const [file]=await chrome.downloads.search({id:m.id})
      if(m.work && file?.state==='complete' &&
        (!matchLink([file.finalUrl||file.url],m.work,'html') || !file.exists || file.fileSize===0))
        return 'unconfirmed'
      return file?.state || 'interrupted'
    }
  }
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
  if (m.to!=='worker') return
  handle(m).then(reply,()=>reply(null))
  return true
})
