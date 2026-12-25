// Runs in an isolated world. Only return list metadata or the download controls.
export function capture() {
  if(location.origin!=='https://archiveofourown.org') return {error:'URL'}
  if(location.pathname.includes('/users/login')) return {error:'LOGIN'}
  if(document.querySelector('#challenge-form,#challenge-running,#challenge-stage') ||
     /just a moment|attention required/i.test(document.title)) return {error:'VERIFY'}
  if(location.pathname.match(/works\/\d+/) && document.querySelector('a[href*="view_adult=true"]') && !document.querySelector('a[href*="/downloads/"]')) {
    const proceed=[...document.querySelectorAll('a[href*="view_adult=true"]')].find(a=>
      a.origin===location.origin && a.pathname===location.pathname &&
      new URL(a.href).searchParams.get('view_adult')==='true')
    return {error:'RATING',proceed:proceed?.href}
  }
  if(/retry later|too many requests/i.test(document.body?.innerText.slice(0,150))) return {error:'429'}
  const rows=[]
  for(const entry of document.querySelectorAll('li.blurb')) {
    const link=entry.querySelector('h4.heading a[href*="/works/"]')
    if(!link || link.origin!==location.origin) continue
    const id=link.pathname.match(/\/works\/(\d+)(?:\/|$)/)?.[1]
    if(!id) continue
    const text=s=>entry.querySelector(s)?.textContent.trim()||''
    const date=text('.datetime')
    rows.push({id,title:link.textContent.trim(),stamp:date?[date,text('dd.chapters'),text('dd.words')].join('|'):''})
  }
  return {
    url:location.href, rows,
    next:document.querySelector('ol.pagination li.next a,ol.pagination a[rel~="next"]')?.href,
    links:[...document.querySelectorAll('li.download a[href*="/downloads/"],a[href*="/downloads/"]')].map(a=>a.href),
    title:document.querySelector('h2.title')?.textContent.trim(),
    author:document.querySelector('h3.byline a[rel="author"]')?.textContent.trim()
  }
}
