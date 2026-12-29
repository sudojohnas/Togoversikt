// Errors in visitors' browsers, counted per day and version. Nothing about
// the visitor is kept: no address, only the kind of device and browser.
const SCHEMA=`CREATE TABLE IF NOT EXISTS client_errors (
  date TEXT NOT NULL, version TEXT NOT NULL, platform TEXT NOT NULL, message TEXT NOT NULL,
  place TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (date, version, platform, message, place)) WITHOUT ROWID`;
const MAX_BYTES=2000, MAX_ROWS_PER_DAY=300;
export const CLIENT_ERROR_ALERT_AT=5;

export function clientPlatform(agent='') {
  const device=/iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android' :
    /Windows/.test(agent) ? 'Windows' : /Macintosh/.test(agent) ? 'Mac' : /Linux/.test(agent) ? 'Linux' : 'Annet';
  const browser=[['Edge',/Edg\w*\/(\d+)/],['Samsung',/SamsungBrowser\/(\d+)/],['Firefox',/(?:Firefox|FxiOS)\/(\d+)/],
    ['Chrome',/(?:Chrome|CriOS)\/(\d+)/],['Safari',/Version\/(\d+)[\d.]* .*Safari/]].find(([,pattern])=>pattern.test(agent));
  return `${device} · ${browser ? `${browser[0]} ${agent.match(browser[1])[1]}` : 'annen nettleser'}`;
}

const clean=(value,length)=>String(value ?? '').replace(/https?:\/\/[^\s)]*/g,url=>url.split(/[?#]/)[0].replace(/^https?:\/\/[^/]+/,''))
  .replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,length);

// {response, alert}: alert is set when an error has just become common.
export async function storeClientError(request, db, version, date) {
  const reply=status=>({response:new Response(null,{status,headers:{'Cache-Control':'no-store'}})});
  if(request.headers.get('Origin')!==new URL(request.url).origin) return reply(403);
  if(Number(request.headers.get('Content-Length') || 0)>MAX_BYTES) return reply(413);
  const text=await request.text();
  if(text.length>MAX_BYTES) return reply(413);
  let body;
  try { body=JSON.parse(text); } catch { return reply(400); }
  const message=clean(body?.message,200), place=clean(body?.place,100);
  if(!message) return reply(400);
  if(!db) return reply(204);
  await db.prepare(SCHEMA).run();
  const platform=clientPlatform(request.headers.get('User-Agent') || '');
  // A new row only while the day has room, so nobody can fill the table.
  await db.prepare(`INSERT INTO client_errors (date, version, platform, message, place, count)
    SELECT ?1, ?2, ?3, ?4, ?5, 1 WHERE (SELECT COUNT(*) FROM client_errors WHERE date=?1)<?6
      OR EXISTS (SELECT 1 FROM client_errors WHERE date=?1 AND version=?2 AND platform=?3 AND message=?4 AND place=?5)
    ON CONFLICT (date, version, platform, message, place) DO UPDATE SET count=count+1`)
    .bind(date,version || '',platform,message,place,MAX_ROWS_PER_DAY).run();
  const {results}=await db.prepare('SELECT platform, count FROM client_errors WHERE date=?1 AND version=?2 AND message=?3 ORDER BY count DESC')
    .bind(date,version || '',message).all();
  const total=(results || []).reduce((sum,row)=>sum+Number(row.count),0);
  return {...reply(204),...(total>=CLIENT_ERROR_ALERT_AT ? {alert:{message,place,total,platforms:results.slice(0,4).map(row=>`${row.platform}: ${row.count}`)}} : {})};
}

export async function clientErrorCount(db, date) {
  await db.prepare(SCHEMA).run();
  const row=await db.prepare('SELECT COALESCE(SUM(count),0) AS n FROM client_errors WHERE date=?1').bind(date).first();
  return Number(row?.n) || 0;
}

export async function deleteClientErrorsBefore(db, date) {
  await db.prepare(SCHEMA).run();
  await db.prepare('DELETE FROM client_errors WHERE date<?1').bind(date).run();
}
