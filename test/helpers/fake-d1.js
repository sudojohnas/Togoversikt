// A D1 database for tests, on Node's own SQLite: the same SQL engine as D1.
import { DatabaseSync } from 'node:sqlite';

export function fakeD1() {
  const db=new DatabaseSync(':memory:');
  const log=[];
  const statement=(sql,params=[])=>({
    sql,params,
    bind:(...values)=>statement(sql,values),
    run() { return execute(sql,params); },
    all() { return execute(sql,params); },
    async first() { return (await execute(sql,params)).results[0] ?? null; },
  });
  function executeSync(sql,params) {
    log.push(sql.trim().split(/\s+/).slice(0,3).join(' '));
    const prepared=db.prepare(sql);
    if(/^\s*(SELECT|WITH)/i.test(sql)) return {results:prepared.all(...params),meta:{changes:0}};
    const info=prepared.run(...params);
    return {results:[],meta:{changes:Number(info.changes)}};
  }
  async function execute(sql,params) { return executeSync(sql,params); }
  return {
    log,
    sqlite:db,
    prepare:sql=>statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results=statements.map(item=>executeSync(item.sql,item.params));
        db.exec('COMMIT');
        return results;
      } catch(error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
