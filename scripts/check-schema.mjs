/** Compare actual PostgreSQL catalogs after independent fresh-install paths.
 * Test-only: all SQL runs in two in-memory PGlite databases, never production.
 */
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const dbRoot=resolve(process.argv[2] || '../db');
process.env.NODE_ENV='test';
delete process.env.DATABASE_URL;
const {pool}=await import('../db/index.js');
const {syncSchema}=await import('../db/schema.js');

const runtime=new PGlite(), migrations=new PGlite();
const run=async(sql,params)=>{
  if(sql.includes('BEGIN;')&&sql.includes('COMMIT;')){
    await runtime.exec(sql);return {rows:[],rowCount:0};
  }
  const res=await runtime.query(sql,params);
  return {...res,rowCount:res.rows.length||res.affectedRows||0};
};
pool.connect=async()=>({query:run,release(){}});
const statement = {
  columns: `SELECT table_name,column_name,udt_name,is_nullable,column_default
    FROM information_schema.columns WHERE table_schema='public'
    ORDER BY table_name,column_name`,
  constraints: `SELECT c.relname AS table_name, t.contype, pg_get_constraintdef(t.oid) AS definition
    FROM pg_constraint t JOIN pg_class c ON c.oid=t.conrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND t.contype IN ('p','u','f','c','x')
    ORDER BY c.relname,t.contype,definition`,
  indexes: `SELECT tablename,indexname,indexdef FROM pg_indexes
    WHERE schemaname='public' ORDER BY tablename,indexname`
};
const catalog=async(db)=>Object.fromEntries(await Promise.all(Object.entries(statement).map(async([k,v])=>[k,(await db.query(v)).rows])));
try{
  await syncSchema();
  const baseline=await catalog(runtime);
  await migrations.exec(await readFile(resolve(dbRoot,'schema/001_initial_schema.sql'),'utf8'));
  const files=(await readdir(resolve(dbRoot,'migrations'))).filter(f=>f.endsWith('.sql')).sort();
  assert(files.length,'No database migrations found');
  for(const f of files)await migrations.exec(await readFile(resolve(dbRoot,'migrations',f),'utf8'));
  const fromSql=await catalog(migrations);
  for(const key of Object.keys(statement)){
    const actual=new Set(baseline[key].map(r=>JSON.stringify(r))), expected=new Set(fromSql[key].map(r=>JSON.stringify(r)));
    const missing=[...actual].filter(s=>!expected.has(s)), extra=[...expected].filter(s=>!actual.has(s));
    assert.deepEqual({missingInSql:missing,missingInRuntime:extra},{missingInSql:[],missingInRuntime:[]},`Schema drift: ${key}`);
  }
  // Verify migration replay doesn't change the schema.
  for(const f of files)await migrations.exec(await readFile(resolve(dbRoot,'migrations',f),'utf8'));
  assert.deepEqual(await catalog(migrations),fromSql,'Migration replay changed the catalog');
  console.log(`Schema parity passed: ${baseline.columns.length} columns, ${baseline.constraints.length} constraints, ${baseline.indexes.length} indexes, ${files.length} migrations; replay passed.`);
}finally{
  await runtime.close();await migrations.close();await pool.end();
}
