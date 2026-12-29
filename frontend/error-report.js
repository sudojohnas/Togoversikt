// Tells the server about errors in the page, so a change that breaks something
// on one kind of phone is seen (src/client-errors.js). Nothing about the
// visitor or what they looked up is sent.
const MAX_REPORTS=3;
// A network that is gone, or a request given up, is not an error in the page.
const NETWORK=/failed to fetch|load failed|networkerror|network connection|abort|timed? ?out|datakilden svarte/i;
const inPage=(text,origin)=>String(text || '').split('\n').map(line=>{
  const at=line.indexOf(`${origin}/`);
  return at<0 ? '' : line.slice(at+origin.length).match(/^\/[^\s?#)]*?\.js[^\s)]*?:\d+(?::\d+)?/)?.[0] || '';
}).find(Boolean) || '';

// Null for what is not worth telling: other sites' scripts, extensions, network.
export function errorReport({error, message, filename, lineno, colno}, origin) {
  const text=String(error?.message || message || (typeof error==='string' ? error : '')).trim();
  if(!text || NETWORK.test(text) || /^(?:abort|timeout)error$/i.test(error?.name || '')) return null;
  const place=String(filename || '').startsWith(`${origin}/`) ? `${new URL(filename).pathname}:${lineno || 0}:${colno || 0}` : inPage(error?.stack,origin);
  if(!place) return null;
  return {message:`${error?.name && !text.startsWith(error.name) ? `${error.name}: ` : ''}${text}`.slice(0,200),place:place.slice(0,100)};
}

export function watchErrors(target=window) {
  const sent=new Set();
  const send=details=>{
    try {
      const report=errorReport(details,target.location.origin), key=report && `${report.message}|${report.place}`;
      if(!report || sent.has(key) || sent.size>=MAX_REPORTS) return;
      sent.add(key);
      target.fetch('/api/client-error',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify(report)}).catch(()=>{});
    } catch {}
  };
  target.addEventListener('error',event=>send(event));
  target.addEventListener('unhandledrejection',event=>send({error:event.reason}));
}
