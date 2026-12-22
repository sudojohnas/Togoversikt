// Where the archives of what actually happened are kept.
//
// In D1 (when the ARCHIVE binding is there) each journey is one row, so a
// round of the scheduled job writes only the journeys that changed, and a
// board or a train reads only its own journeys. Before, each round rewrote
// the whole day (several megabytes) in one KV value, and every reader got
// the whole day.
//
// KV is still read for a date D1 does not have: the days before the switch,
// and the first round of a day, which starts from what KV holds.

export const ARCHIVE_SOURCES=['togkart','siri'];

const SCHEMA=[
  `CREATE TABLE IF NOT EXISTS archive_fares (
    date TEXT NOT NULL, source TEXT NOT NULL, fare_key TEXT NOT NULL,
    train_no TEXT NOT NULL, codes TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (date, source, fare_key)) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS archive_fares_train ON archive_fares (date, train_no)',
  `CREATE TABLE IF NOT EXISTS archive_days (
    date TEXT NOT NULL, source TEXT NOT NULL, archived_at TEXT, complete INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (date, source)) WITHOUT ROWID`,
];
// Many rows go in one statement as one JSON parameter: a D1 statement takes
// at most 100 parameters, and every statement counts against the queries a
// Worker may make. A parameter may be up to 2 MB.
const ROWS_PER_STATEMENT_BYTES=900*1024;
const UPSERT=`INSERT INTO archive_fares (date, source, fare_key, train_no, codes, data)
  SELECT ?1, ?2, json_extract(value,'$.k'), json_extract(value,'$.n'), json_extract(value,'$.c'), json_extract(value,'$.d')
  FROM json_each(?3) WHERE true
  ON CONFLICT (date, source, fare_key) DO UPDATE SET train_no=excluded.train_no, codes=excluded.codes, data=excluded.data`;

export function fareKey(fare) {
  return String(fare?.train_id || `${fare?.train_no}:${fare?.origin_time || ''}`);
}
function fareCodes(fare) {
  return `,${[...new Set((fare?.stops || []).map(stop=>stop?.city).filter(Boolean))].join(',')},`;
}
export function fareTouches(fare, locationCode) {
  return (fare?.stops || []).some(stop=>stop?.city===locationCode);
}

const schemaReady=new WeakMap();
function ensureSchema(db) {
  if(!schemaReady.has(db)) {
    const ready=db.batch(SCHEMA.map(sql=>db.prepare(sql))).catch(error=>{ schemaReady.delete(db); throw error; });
    schemaReady.set(db,ready);
  }
  return schemaReady.get(db);
}

function d1Archive(db) {
  return {
    async load(source, date) {
      await ensureSchema(db);
      const [day,rows]=await db.batch([
        db.prepare('SELECT archived_at, complete FROM archive_days WHERE date=?1 AND source=?2').bind(date,source),
        db.prepare('SELECT data FROM archive_fares WHERE date=?1 AND source=?2').bind(date,source),
      ]);
      const meta=day.results?.[0];
      if(!meta) return null;
      return {date,Fares:(rows.results || []).map(row=>JSON.parse(row.data)),archived_at:meta.archived_at,complete:Boolean(meta.complete)};
    },
    // Writes the journeys that differ from what D1 has (all of them when D1
    // has nothing for the date), and the day's time stamp.
    async save(source, date, archive, stored) {
      await ensureSchema(db);
      const before=new Map((stored?.Fares || []).map(fare=>[fareKey(fare),JSON.stringify(fare)]));
      const chunks=[];
      let chunk=[], size=0;
      for(const fare of archive.Fares || []) {
        const key=fareKey(fare), data=JSON.stringify(fare);
        if(before.get(key)===data) continue;
        const row=JSON.stringify({k:key,n:String(fare.train_no ?? ''),c:fareCodes(fare),d:data});
        if(chunk.length && size+row.length>ROWS_PER_STATEMENT_BYTES) { chunks.push(chunk); chunk=[]; size=0; }
        chunk.push(row);
        size+=row.length+1;
      }
      if(chunk.length) chunks.push(chunk);
      const statements=chunks.map(rows=>db.prepare(UPSERT).bind(date,source,`[${rows.join(',')}]`));
      statements.push(db.prepare(`INSERT INTO archive_days (date, source, archived_at, complete) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT (date, source) DO UPDATE SET archived_at=excluded.archived_at, complete=excluded.complete`)
        .bind(date,source,archive.archived_at || null,archive.complete?1:0));
      await db.batch(statements);
      return chunks.reduce((count,rows)=>count+rows.length,0);
    },
    // Both archives of a date, only the journeys asked for. Null when D1
    // has nothing for the date.
    async read(date, {trains=null, location=''}={}) {
      await ensureSchema(db);
      const select=trains ?
        db.prepare('SELECT source, data FROM archive_fares WHERE date=?1 AND train_no IN (SELECT value FROM json_each(?2))').bind(date,JSON.stringify([...trains])) :
        location ?
          // Every journey of a train that calls here, so the two archives
          // are combined as for the whole day.
          db.prepare(`SELECT source, data FROM archive_fares WHERE date=?1 AND train_no IN
            (SELECT train_no FROM archive_fares WHERE date=?1 AND instr(codes, ?2)>0)`).bind(date,`,${location},`) :
          db.prepare('SELECT source, data FROM archive_fares WHERE date=?1').bind(date);
      const [days,rows,counts]=await db.batch([
        db.prepare('SELECT source, archived_at, complete FROM archive_days WHERE date=?1').bind(date),
        select,
        db.prepare('SELECT source, COUNT(*) AS n FROM archive_fares WHERE date=?1 GROUP BY source').bind(date),
      ]);
      if(!days.results?.length) return null;
      const parts={};
      for(const day of days.results) parts[day.source]={date,Fares:[],archived_at:day.archived_at,complete:Boolean(day.complete)};
      for(const row of rows.results || []) parts[row.source]?.Fares.push(JSON.parse(row.data));
      const fareCount=Math.max(0,...(counts.results || []).map(row=>Number(row.n) || 0));
      return {togkart:parts.togkart || null,siri:parts.siri || null,fareCount};
    },
    async dates() {
      await ensureSchema(db);
      const {results}=await db.prepare('SELECT DISTINCT date FROM archive_days').all();
      return (results || []).map(row=>row.date);
    },
    async deleteBefore(date) {
      await ensureSchema(db);
      const [fares]=await db.batch([
        db.prepare('DELETE FROM archive_fares WHERE date<?1').bind(date),
        db.prepare('DELETE FROM archive_days WHERE date<?1').bind(date),
      ]);
      return fares.meta?.changes || 0;
    },
  };
}

// kvKey: per source, the KV key of a date. kvExpiration: when a date's KV
// value expires.
export function archiveStore({kv=null, db=null, kvKey, kvExpiration}) {
  const d1=db ? d1Archive(db) : null;
  const kvLoad=(source,date)=>kv ? kv.get(kvKey[source](date),'json') : null;
  return {
    d1:Boolean(d1),
    // The archive to build on, and what D1 already holds (null: nothing yet,
    // so the whole archive is written).
    async load(source, date) {
      if(d1) {
        const stored=await d1.load(source,date);
        if(stored) return {archive:stored,stored};
      }
      return {archive:await kvLoad(source,date),stored:null};
    },
    async save(source, date, archive, stored) {
      if(d1) return d1.save(source,date,archive,stored);
      await kv.put(kvKey[source](date),JSON.stringify(archive),{expiration:kvExpiration(date)});
      return archive.Fares?.length || 0;
    },
    async read(date, filter={}) {
      if(d1) {
        try {
          const parts=await d1.read(date,filter);
          if(parts) return parts;
        } catch(error) {
          console.warn(JSON.stringify({event:'archive_d1_read_failed',date,error:error instanceof Error?error.message:String(error)}));
        }
      }
      if(!kv) return {togkart:null,siri:null,fareCount:null};
      const [togkart,siri]=await Promise.all(ARCHIVE_SOURCES.map(source=>kvLoad(source,date)));
      return {togkart,siri,fareCount:null};
    },
    async dates() {
      return d1 ? d1.dates() : [];
    },
    async deleteBefore(date) {
      return d1 ? d1.deleteBefore(date) : 0;
    },
  };
}
