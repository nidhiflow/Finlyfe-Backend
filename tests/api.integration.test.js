import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { PGlite } from '@electric-sql/pglite';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-test-secret-only';
delete process.env.DATABASE_URL;
const {pool} = await import('../db/index.js');
const {syncSchema} = await import('../db/schema.js');
const {default:transactions} = await import('../routes/transactions.js');
const {default:accounts} = await import('../routes/accounts.js');
const {default:settings} = await import('../routes/settings.js');
const {default:stats} = await import('../routes/stats.js');
const {processRecurringTransactions} = await import('../workers/recurrenceCron.js');
test('isolated PostgreSQL: transaction, account, report and recurrence workflows', async (t) => {
  const db = new PGlite();
  const run = async (sql,params) => {
    if (sql.includes('BEGIN;') && sql.includes('COMMIT;')) { await db.exec(sql); return {rows:[],rowCount:0}; }
    const r=await db.query(sql,params); return {...r,rowCount:r.rows.length || r.affectedRows || 0};
  };
  pool.query=run;
  pool.connect=async()=>({query:run,release(){}});
  await syncSchema();
  await run("INSERT INTO users(id,name,email,password) VALUES ('u','Test','u@example.invalid','x'),('v','Other','v@example.invalid','x')");
  await run("INSERT INTO accounts(id,user_id,name,type,balance) VALUES ('a','u','Primary','bank',0),('b','u','Secondary','bank',0),('v','v','Private','bank',0)");
  const app=express(); app.use(express.json());
  app.use('/transactions',transactions); app.use('/accounts',accounts); app.use('/stats',stats); app.use('/settings',settings);
  const server=app.listen(0,'127.0.0.1'); await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{ await new Promise(resolve=>server.close(resolve)); await db.close(); await pool.end(); });
  const url='http://127.0.0.1:'+server.address().port;
  const token=jwt.sign({id:'u'},process.env.JWT_SECRET,{expiresIn:'1h'});
  const call=async(path,method='GET',body,authenticated=true)=>{
    const response=await fetch(url+path,{method,headers:{'Content-Type':'application/json',...(authenticated?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,body:await response.json()};
  };
  const date='2026-02-28T18:00:00Z';
  const base={date,account_id:'a',type:'expense',category_id:'food',subcategory_id:'fd1',amount:200};
  await t.test('authorization, validation and ownership',async()=>{
    assert.equal((await call('/transactions','GET',null,false)).status,401);
    assert.equal((await call('/accounts','GET',null,false)).status,401);
    for(const entry of [{...base,amount:-1},{...base,account_id:'v'},{...base,subcategory_id:'iv1'},{...base,type:'transfer',to_account_id:'a'}]) assert.equal((await call('/transactions','POST',entry)).status,400);
    assert.equal((await call('/accounts/v','DELETE')).status,404);
  });
  await t.test('cashflow and category totals reconcile including savings and transfers',async()=>{
    for(const entry of [{...base,type:'income',category_id:'i-salary',subcategory_id:null,amount:1000},base,{...base,category_id:'invest',subcategory_id:'iv1',amount:100},{...base,type:'transfer',to_account_id:'b',amount:300}]) {
      const r=await call('/transactions','POST',entry); assert.equal(r.status,201,JSON.stringify(r.body));
    }
    const a=await call('/accounts'); assert.equal(a.status,200); assert.deepEqual(a.body.map(x=>[x.id,x.balance]),[['a',400],['b',300]]);
    const s=await call('/stats/summary?startDate=2026-02-01&endDate=2026-02-28');
    assert.deepEqual(s.body,{income:1000,expense:200,balance:700,savings:100});
    const c=await call('/stats/category-breakdown?month=2026-02'); assert.equal(c.status,200,JSON.stringify(c.body));
    assert.equal(c.body.find(x=>x.category_id==='food').subcategories[0].name,'Breakfast');
    assert.equal((await call('/accounts/b','DELETE')).status,409);
  });
  await t.test('worker catches up once and preserves history on stop',async()=>{
    const past=new Date(Date.now()-3*86400000).toISOString();
    const r=await call('/transactions','POST',{...base,date:past,amount:25,is_recurring:true,repeat_frequency:'daily',repeat_end_type:'after_n',repeat_occurrences_total:3});
    assert.equal(r.status,201,JSON.stringify(r.body)); const id=r.body.id;
    await processRecurringTransactions(); await processRecurringTransactions();
    const children=await run('SELECT * FROM transactions WHERE repeat_group_id=$1',[id]); assert.equal(children.rows.length,2);
    const list=await call('/transactions/recurring'); assert.equal(list.body.length,1); assert.equal(list.body[0].status,'completed');
    assert.equal((await call('/transactions/'+id+'/recurrence','DELETE')).status,200);
    assert.equal((await call('/transactions/'+id)).status,200);
    assert.equal((await call('/transactions/recurring')).body.length,0);
  });
  await t.test('pause and resume persist with a future due date',async()=>{
    const future=new Date(Date.now()+86400000).toISOString();
    const r=await call('/transactions','POST',{...base,date:future,is_recurring:true,repeat_frequency:'monthly',repeat_end_type:'never'});
    assert.equal(r.status,201,JSON.stringify(r.body)); const path='/transactions/'+r.body.id+'/recurrence';
    assert.equal((await call(path,'PATCH',{status:'paused'})).body.status,'paused');
    assert.equal((await call(path,'PATCH',{status:'active'})).body.status,'active');
  });
  await t.test('backup preserves opening balance, schedule metadata and blocks malformed restore',async()=>{
    const b=await call('/settings/backup'); assert.equal(b.status,200,JSON.stringify(b.body));
    assert.equal(b.body.version,'2.0.0'); assert.equal(Number(b.body.accounts.find(x=>x.id==='a').balance),0);
    const count=(await call('/transactions')).body.length;
    assert.equal((await call('/settings/restore','POST',{version:'2.0.0',owner_id:'u'})).status,400);
    assert.equal((await call('/transactions')).body.length,count);
    const balanceBefore=(await call('/accounts')).body;
    const restored=await call('/settings/restore','POST',b.body);
    assert.equal(restored.status,200,JSON.stringify(restored.body));
    const balanceAfter=(await call('/accounts')).body;
    assert.deepEqual(balanceAfter.map(x=>x.balance),balanceBefore.map(x=>x.balance));
    assert.equal((await call('/transactions')).body.length,count);
    assert.equal((await call('/transactions/recurring')).body[0].repeat_frequency,'monthly');
  });

});
