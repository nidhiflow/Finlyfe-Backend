import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import {encodeCBOR} from '@levischuck/tiny-cbor';
import { PGlite } from '@electric-sql/pglite';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-test-secret-only';
delete process.env.DATABASE_URL;
delete process.env.GROQ_API_KEY;delete process.env.GEMINI_API_KEY;
delete process.env.RAZORPAY_KEY_ID;delete process.env.RAZORPAY_KEY_SECRET;
process.env.GOOGLE_DRIVE_CLIENT_ID='test-client';process.env.GOOGLE_DRIVE_CLIENT_SECRET='test-secret';
process.env.WEBAUTHN_ORIGINS='https://nidhiflow.in';process.env.WEBAUTHN_RP_ID='nidhiflow.in';
const {pool} = await import('../db/index.js');
const {syncSchema} = await import('../db/schema.js');
const {default:transactions} = await import('../routes/transactions.js');
const {default:accounts} = await import('../routes/accounts.js');
const {default:loans} = await import('../routes/loans.js');
const {default:settings} = await import('../routes/settings.js');
const {default:stats} = await import('../routes/stats.js');
const {default:budgets}=await import('../routes/budgets.js');
const {default:goals}=await import('../routes/savings-goals.js');
const {default:passkeys}=await import('../routes/passkeys.js');
const {default:ai}=await import('../routes/ai.js');
process.env.GROQ_API_KEY='synthetic-test-provider-key';
const {default:mockAI}=await import('../routes/ai.js?mock-provider');
delete process.env.GROQ_API_KEY;
const {default:backup}=await import('../routes/backup.js');
const {default:payments}=await import('../routes/payments.js');
const {default:admin}=await import('../routes/admin.js');
const {default:coupons}=await import('../routes/coupons.js');
const {default:auth}=await import('../routes/auth.js');
const {markPaymentPaid,verifyCapturedPayment}=await import('../services/paymentIntegrity.js');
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
  await run("UPDATE users SET subscription_tier='Premium' WHERE id='u'");
  await run("INSERT INTO accounts(id,user_id,name,type,balance) VALUES ('a','u','Primary','bank',0),('b','u','Secondary','bank',0),('v','v','Private','bank',0)");
  const app=express(); app.use(express.json());
  app.use('/transactions',transactions); app.use('/accounts',accounts); app.use('/loans',loans); app.use('/stats',stats); app.use('/settings',settings);app.use('/budgets',budgets);app.use('/goals',goals);app.use('/passkeys',passkeys);app.use('/ai',ai);app.use('/mock-ai',mockAI);app.use('/backup',backup);app.use('/payments',payments);app.use('/admin',admin);app.use('/coupons',coupons);app.use('/auth',auth);
  const server=app.listen(0,'127.0.0.1'); await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{ await new Promise(resolve=>server.close(resolve)); await db.close(); await pool.end(); });
  const url='http://127.0.0.1:'+server.address().port;
  const token=jwt.sign({id:'u'},process.env.JWT_SECRET,{expiresIn:'1h'});
  const call=async(path,method='GET',body,authenticated=true,extraHeaders={})=>{
    const response=await fetch(url+path,{method,headers:{'Content-Type':'application/json',...(authenticated?{Authorization:'Bearer '+token}:{}),...extraHeaders},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,body:await response.json()};
  };
  await t.test('managed loans: funding, principal, interest, reminders, ownership, idempotency, backups and closure',async()=>{
    const {financialDay}=await import('../services/loanTracking.js');
    const today=financialDay(),start='2025-01-01';
    await run("INSERT INTO users(id,name,email,password,subscription_tier) VALUES('loan-owner','Loan Test','loan@example.invalid','x','Premium')");
    await run("INSERT INTO accounts(id,user_id,name,type,balance,payment_modes) VALUES('bank-loan-test','loan-owner','Bank','savings',10000,ARRAY['upi','netbanking'])");
    const headers={Authorization:'Bearer '+jwt.sign({id:'loan-owner'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    const create={request_id:'new-loan-test-001',name:'SBI Gold Loan',bankName:'SBI',kind:'Gold',reference:'1234',mode:'new',principal:300000,annualRate:10,startDate:start,dueDate:'2026-01-01',fundingId:'bank-loan-test'};
    const first=await c('/loans','POST',create);assert.equal(first.status,201,JSON.stringify(first.body));const id=first.body.id;
    assert.equal(first.body.outstanding,300000);assert.equal(first.body.status,'overdue');
    assert.equal((await c('/loans','POST',create)).status,200);
    assert.equal((await c('/loans','POST',{...create,principal:1})).status,409);
    const bank=()=>c('/accounts').then(r=>r.body.find(a=>a.id==='bank-loan-test').balance);
    const debt=()=>c('/accounts').then(r=>r.body.find(a=>a.id===id).balance);
    assert.equal(await bank(),310000);assert.equal(await debt(),-300000);
    assert.equal((await call('/loans')).body.length,0);
    assert.equal((await call('/loans/'+encodeURIComponent(id)+'/repay','POST',{request_id:'other-owner-001',date:today,principal:1,fundingId:'a'})).status,404);
    const payment={request_id:'loan-payment-test-001',date:'2025-07-01',principal:100000,interest:5000,fundingId:'bank-loan-test',payment_method:'upi'};
    const paid=await c('/loans/'+encodeURIComponent(id)+'/repay','POST',payment);assert.equal(paid.status,201,JSON.stringify(paid.body));assert.equal(paid.body.outstanding,200000);assert.equal(paid.body.principalPaid,100000);assert.equal(paid.body.interestPaid,5000);
    assert.equal(await bank(),205000);assert.equal(await debt(),-200000);
    assert.equal((await c('/loans/'+encodeURIComponent(id)+'/repay','POST',payment)).status,200);assert.equal(await bank(),205000);
    assert.equal((await c('/loans/'+encodeURIComponent(id)+'/repay','POST',{...payment,request_id:'overpay-test-001',principal:200001})).status,400);
    assert.equal((await c('/loans/'+encodeURIComponent(id)+'/repay','POST',{...payment,request_id:'close-test-001',settled:true})).status,400);
    assert.equal((await c('/loans/cash-flow?startDate=2025-01-01&endDate=2025-12-31')).body.proceeds,300000);
    assert.deepEqual((await c('/stats/summary?startDate=2025-01-01&endDate=2025-12-31')).body,{income:0,expense:5000,savings:0,invested:0,withdrawn:0,directInvested:0,transferredInvested:0,totalOutflow:5000,legacyAllocated:0,balance:-5000,cashFlow:{income:300000,expense:105000,investment:0,balance:195000,loans:{proceeds:300000,principal:100000,interest:5000}}});
    const january=(await c('/stats/monthly-balance?month=2025-01')).body;
    assert.deepEqual(january.cashFlow,{income:300000,expense:0,investment:0,balance:300000,loans:{proceeds:300000,principal:0,interest:0}});
    assert.equal(january.displayBalance,300000);
    const july=(await c('/stats/monthly-balance?month=2025-07')).body;
    assert.deepEqual(july.cashFlow,{income:0,expense:105000,investment:0,balance:-105000,loans:{proceeds:0,principal:100000,interest:5000}});
    assert.equal(july.displayBalance,-105000);
    const loanBreakdown=(await c('/stats/category-breakdown?month=2025-07')).body;
    assert.equal(loanBreakdown.find(x=>x.category_id==='loans-out').total,5000);
    assert.equal(loanBreakdown.find(x=>x.category_id==='loans-out').subcategories[0].name,'Loan interest');
    // Carry-forward only controls monthly display, never the loan ledger.
    const loanBefore=(await c('/loans')).body.find(l=>l.id===id);
    for(const month of ['2025-12','2026-01','2027-01']){
      for(const enabled of [true,false]){
        const response=await c('/stats/monthly-balance','PUT',{month,enabled});
        assert.equal(response.status,200,JSON.stringify(response.body));
        const m=response.body;
        assert.equal(m.enabled,enabled);
        assert.equal(m.liquidOpening,205000);assert.equal(m.displayBalance,enabled?205000:0);
        const loanAccount=m.accounts.find(a=>a.id===id);
        assert.equal(loanAccount.opening,-200000);assert.equal(loanAccount.closing,-200000);
        assert.deepEqual(m.cashFlow,{income:0,expense:0,investment:0,balance:0,loans:{proceeds:0,principal:0,interest:0}});
        const current=(await c('/loans')).body.find(l=>l.id===id);
        assert.deepEqual(current,loanBefore);
        assert.equal(await bank(),205000);assert.equal(await debt(),-200000);
      }
    }
    const txs=(await c('/transactions')).body;assert.equal(txs.length,3);
    assert.equal((await c('/transactions/'+encodeURIComponent(txs[0].id),'DELETE')).status,409);
    assert.equal((await c('/transactions/'+encodeURIComponent(txs[0].id),'PUT',{amount:100})).status,409);
    assert.equal((await c('/accounts/'+encodeURIComponent(id),'PUT',{balance:0})).status,409);
    assert.equal((await c('/accounts/'+encodeURIComponent(id),'DELETE')).status,409);
    assert.equal((await c('/transactions','POST',{type:'transfer',amount:100,date:dayInstantForTest(today),account_id:'bank-loan-test',to_account_id:id})).status,400);
    const snapshot=(await c('/settings/backup')).body;assert.equal(snapshot.accounts.find(a=>a.id===id).loan_details.principal,300000);
    assert.equal((await c('/settings/restore/preview','POST',{backup:snapshot})).status,200);
    const broken=structuredClone(snapshot);broken.transactions=broken.transactions.filter(t=>t.loan_event!=='disbursement');
    assert.equal((await c('/settings/restore/preview','POST',{backup:broken})).status,400);
    const close=await c('/loans/'+encodeURIComponent(id)+'/repay','POST',{request_id:'loan-final-pay-001',date:today,principal:200000,interest:5000,fundingId:'bank-loan-test',payment_method:'upi',settled:true});
    assert.equal(close.status,201,JSON.stringify(close.body));assert.equal(close.body.status,'closed');assert.equal(close.body.outstanding,0);assert.equal(await bank(),0);assert.equal(await debt(),0);
    const correct=await c('/loans/'+encodeURIComponent(id)+'/correct-last','POST',{confirm:true,request:close.body.lastRepayment.request});
    assert.equal(correct.status,200,JSON.stringify(correct.body));assert.equal(correct.body.outstanding,200000);assert.equal(await bank(),205000);assert.equal(await debt(),-200000);
    assert.equal((await c('/loans/'+encodeURIComponent(id)+'/correct-last','POST',{confirm:true,request:close.body.lastRepayment.request})).status,200);
    assert.equal((await c('/loans/'+encodeURIComponent(id)+'/repay','POST',{request_id:'loan-final-pay-001',date:today,principal:200000,interest:5000,fundingId:'bank-loan-test',payment_method:'upi',settled:true})).status,409);
    const closedAgain=await c('/loans/'+encodeURIComponent(id)+'/repay','POST',{request_id:'loan-final-pay-002',date:today,principal:200000,interest:5000,fundingId:'bank-loan-test',payment_method:'upi',settled:true});
    assert.equal(closedAgain.status,201);assert.equal(closedAgain.body.status,'closed');assert.equal(await bank(),0);
    const existing=await c('/loans','POST',{...create,request_id:'existing-loan-test-001',name:'Canara Gold Loan',bankName:'Canara',mode:'existing',principal:500000,opening:250000,startDate:today,dueDate:null,annualRate:9.7});
    assert.equal(existing.status,201,JSON.stringify(existing.body));assert.equal(existing.body.outstanding,250000);assert.equal(existing.body.principalPaid,250000);assert.equal(await bank(),0);
    assert.equal((await c('/settings/restore','POST',{backup:snapshot})).status,200);assert.equal(await bank(),205000);assert.equal(await debt(),-200000);
  });
  await t.test('expense-to-loan linking: exact ₹2 lakh prepayment, unchanged cash, idempotency and split',async()=>{
    const {financialDay}=await import('../services/loanTracking.js');
    const today=financialDay(),date=dayInstantForTest(today),month=today.slice(0,7);
    await run("INSERT INTO users(id,name,email,password,subscription_tier) VALUES('expense-loan','Expense Test','expense-loan@example.invalid','x','Premium')");
    await run("INSERT INTO accounts(id,user_id,name,type,balance) VALUES('salary-expense','expense-loan','Axis Salary','salary',0),('sbi-expense','expense-loan','SBI Savings','savings',0),('canara-expense','expense-loan','Canara Savings','savings',0)");
    const c=(path,method='GET',body)=>call(path,method,body,true,{Authorization:'Bearer '+jwt.sign({id:'expense-loan'},process.env.JWT_SECRET,{expiresIn:'1h'})});
    const add=async(data)=>{const r=await c('/transactions','POST',{date,...data});assert.equal(r.status,201,JSON.stringify(r.body));return r.body;};
    await add({type:'income',amount:90000,category_id:'i-salary',subcategoryId:'is1',account_id:'salary-expense'});
    const loan=async data=>{const r=await c('/loans','POST',{mode:'new',startDate:today,annualRate:null,...data});assert.equal(r.status,201,JSON.stringify(r.body));return r.body;};
    const gold=await loan({request_id:'expense-link-gold-01',name:'Canara Gold Loan',bankName:'Canara',kind:'Gold',principal:125000,fundingId:'canara-expense'});
    const home=await loan({request_id:'expense-link-home-01',name:'HDFC Housing Loan',bankName:'HDFC',kind:'Home',principal:600000,fundingId:'sbi-expense'});
    await add({type:'transfer',amount:75000,account_id:'salary-expense',to_account_id:'sbi-expense'});
    await add({type:'transfer',amount:125000,account_id:'canara-expense',to_account_id:'sbi-expense'});
    const original=await add({type:'expense',amount:200000,category_id:'loans-out',subcategoryId:'lo6',account_id:'sbi-expense',payment_method:'upi',note:'Home loan prepayment',request_id:'old-expense-link-01'});
    await run("INSERT INTO bookmarks(id,user_id,transaction_id) VALUES('link-bookmark','expense-loan',$1)",[original.id]);
    const balance=async()=> (await c('/accounts')).body.find(a=>a.id==='sbi-expense').balance;
    const summary=async()=> (await c('/stats/summary?month='+month)).body.cashFlow;
    assert.equal(await balance(),600000);
    assert.deepEqual(await summary(),{income:815000,expense:200000,investment:0,balance:615000,loans:{proceeds:725000,principal:0,interest:0}});
    const payload={transactionId:original.id,expected:original,principal:200000,interest:0};
    const endpoint='/loans/'+encodeURIComponent(home.id)+'/link-expense';
    assert.equal((await c(endpoint,'POST',{...payload,principal:200001})).status,400);
    assert.equal((await c(endpoint,'POST',{...payload,expected:{...original,amount:1}})).status,409);
    assert.equal((await call(endpoint,'POST',payload)).status,404);
    const linked=await c(endpoint,'POST',payload);assert.equal(linked.status,200,JSON.stringify(linked.body));
    assert.equal(linked.body.outstanding,400000);assert.equal(linked.body.principalPaid,200000);
    assert.equal((await c('/loans')).body.find(l=>l.id===gold.id).outstanding,125000);
    assert.equal(await balance(),600000);
    assert.deepEqual(await summary(),{income:815000,expense:200000,investment:0,balance:615000,loans:{proceeds:725000,principal:200000,interest:0}});
    const saved=(await c('/transactions/'+encodeURIComponent(original.id))).body;
    assert.equal(saved.id,original.id);assert.equal(saved.note,original.note);assert.equal(saved.loan_event,'principal');assert.equal(saved.payment_method,'upi');
    assert.equal((await run("SELECT transaction_id FROM bookmarks WHERE id='link-bookmark'")).rows[0].transaction_id,original.id);
    assert.equal((await c(endpoint,'POST',payload)).status,200);
    assert.equal((await c('/loans/'+encodeURIComponent(gold.id)+'/link-expense','POST',payload)).status,409);
    assert.equal((await c('/transactions/'+encodeURIComponent(original.id),'PUT',{amount:1})).status,409);
    assert.equal((await c('/transactions','POST',{type:'expense',amount:200000,date,category_id:'loans-out',subcategoryId:'lo6',account_id:'sbi-expense',payment_method:'upi',note:'Home loan prepayment',request_id:'old-expense-link-01'})).status,409);
    assert.equal((await c('/transactions?type=expense')).body.filter(x=>x.id===original.id).length,1);
    const snapshot=(await c('/settings/backup')).body;
    assert.equal((await c('/settings/restore/preview','POST',{backup:snapshot})).status,200);
    const second=await add({type:'expense',amount:10000,category_id:'loans-out',subcategoryId:'lo6',account_id:'sbi-expense',payment_method:'upi',note:'EMI'});
    const split=await c(endpoint,'POST',{transactionId:second.id,expected:second,principal:9000,interest:1000});
    assert.equal(split.status,200,JSON.stringify(split.body));assert.equal(split.body.outstanding,391000);assert.equal(split.body.interestPaid,1000);
    assert.equal(await balance(),590000);assert.equal((await summary()).expense,210000);
    const correct=await c('/loans/'+encodeURIComponent(home.id)+'/correct-last','POST',{confirm:true,request:split.body.lastRepayment.request});
    assert.equal(correct.status,200,JSON.stringify(correct.body));assert.equal(correct.body.outstanding,400000);assert.equal(await balance(),600000);
    const direct=await c('/loans/'+encodeURIComponent(home.id)+'/repay','POST',{request_id:'new-expense-link-01',principal:2000,interest:200,transaction_date:date,fundingId:'sbi-expense',payment_method:'upi',note:'New linked payment',category_id:'loans-out',subcategory_id:'lo6',date:today});
    assert.equal(direct.status,201,JSON.stringify(direct.body));assert.equal(direct.body.outstanding,398000);assert.equal(await balance(),597800);assert.equal((await summary()).expense,202200);
  });
  await t.test('account deletion requires a fresh code; password change revokes old session',async()=>{
    const bcrypt=(await import('bcryptjs')).default;
    const password=bcrypt.hashSync('test-old-password',10);
    await run("INSERT INTO users(id,name,email,password,email_verified) VALUES('security-test','Synthetic','security@example.invalid',$1,true)",[password]);
    const headers={Authorization:'Bearer '+jwt.sign({id:'security-test'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    assert.equal((await c('/auth/account','DELETE')).status,400);
    assert.equal((await c('/auth/account','DELETE',{code:'111111'})).status,400);
    assert.equal((await c('/auth/password','PUT',{currentPassword:'test-old-password',newPassword:'test-new-password'})).status,200);
    assert.equal((await c('/auth/me')).status,401);
    const fresh={Authorization:'Bearer '+jwt.sign({id:'security-test',ver:1},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const digest=crypto.createHmac('sha256',process.env.JWT_SECRET).update('delete-account:security-test:1:123456').digest('hex');
    await run("INSERT INTO otp_codes(id,email,code,type,expires_at) VALUES('delete-otp1','security@example.invalid',$1,'account-delete',NOW()+INTERVAL '5 minutes')",[digest]);
    assert.equal((await call('/auth/account','DELETE',{code:'654321'},true,fresh)).status,400);
    assert.equal((await call('/auth/account','DELETE',{code:'123456'},true,fresh)).status,400);
    await run("INSERT INTO otp_codes(id,email,code,type,expires_at) VALUES('delete-otp2','security@example.invalid',$1,'account-delete',NOW()+INTERVAL '5 minutes')",[digest]);
    assert.equal((await call('/auth/account','DELETE',{code:'123456'},true,fresh)).status,200);
    assert.equal((await call('/auth/me','GET',null,true,fresh)).status,401);
  });
  function dayInstantForTest(day){return new Date(day+'T00:00:00+05:30').toISOString();}
  const date='2026-02-28T18:00:00Z';
  const base={date,account_id:'a',type:'expense',category_id:'food',subcategory_id:'fd1',amount:200};
  await t.test('monthly carry-forward reconciles each account without creating money or altering reports',async()=>{
    const {currentFinancialMonth,shiftMonth}=await import('../services/financialCalendar.js');
    await run("INSERT INTO users(id,name,email,password) VALUES('carry','Carry Test','carry@example.invalid','x')");
    await run("UPDATE users SET subscription_tier='Premium' WHERE id='carry'");
    await run("INSERT INTO accounts(id,user_id,name,type,balance,created_at) VALUES ('carry-a','carry','Bank A','bank',40000,'2025-12-10'),('carry-b','carry','Bank B','bank',30000,'2025-12-10'),('carry-credit','carry','Credit','credit',-1000,'2025-12-10'),('carry-c','carry','New account','cash',500,'2026-02-15'),('carry-future','carry','Later account','bank',2000,'2026-04-01')");
    const headers={Authorization:'Bearer '+jwt.sign({id:'carry'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    const add=async(type,amount,date,account_id='carry-a',extra={})=>{let r=await c('/transactions','POST',{type,amount,date,account_id,category_id:type==='income'?'i-salary':'food',subcategory_id:type==='income'?null:'fd1',...extra});assert.equal(r.status,201,JSON.stringify(r.body));return r.body;};
    await add('income',10000,'2026-01-15T12:00:00Z');
    await add('expense',5000,'2026-01-31T18:29:59Z'); // still Jan in India
    await add('transfer',4000,'2026-01-25T12:00:00Z','carry-a',{to_account_id:'carry-b'});
    await add('income',20000,'2026-01-31T18:30:00Z'); // Feb 1, 00:00 IST
    await add('expense',10000,'2026-02-12T12:00:00Z','carry-b');
    await run("INSERT INTO transactions(id,user_id,type,amount,date,account_id,category_id,subcategory_id) VALUES('carry-old-invest','carry','expense',2000,'2026-02-15T12:00:00Z','carry-a','invest','iv1')");
    await add('transfer',1000,'2026-02-22T12:00:00Z','carry-a',{to_account_id:'carry-b'});
    await add('expense',250,'2026-02-20T10:00:00Z','carry-c');
    await add('income',900,'2026-03-01T00:00:00Z');
    const jan=await c('/stats/monthly-balance?month=2026-01');assert.equal(jan.status,200,JSON.stringify(jan.body));
    assert.equal(jan.body.closing,74000);assert.equal(jan.body.balance,5000);assert.equal(jan.body.enabled,false);
    const feb=await c('/stats/monthly-balance?month=2026-02');assert.equal(feb.status,200,JSON.stringify(feb.body));
    assert.equal(feb.body.opening,74000);assert.equal(feb.body.newOpening,500);assert.equal(feb.body.balance,7750);
    assert.equal(feb.body.closing,82250);assert.equal(feb.body.displayBalance,7750);
    assert.equal(feb.body.unallocatedDifference,0);assert.equal(feb.body.liquidOpening,feb.body.accounts.filter(a=>["bank","cash"].includes(a.type)).reduce((sum,a)=>sum+a.opening,0));
    assert.deepEqual(feb.body.accounts.map(a=>[a.name,a.opening,a.newOpening,a.closing]),[['Bank A',41000,0,58000],['Bank B',34000,0,25000],['Credit',-1000,0,-1000],['New account',0,500,250]]);
    const summary=(await c('/stats/summary?month=2026-02')).body;
    assert.deepEqual(summary,{income:20000,expense:10250,savings:0,invested:2000,withdrawn:0,directInvested:2000,transferredInvested:0,totalOutflow:12250,legacyAllocated:2000,balance:7750,cashFlow:{income:20000,expense:10250,investment:2000,balance:7750,loans:{proceeds:0,principal:0,interest:0}}});
    assert.deepEqual((await c('/stats/summary?startDate=2026-02-01&endDate=2026-02-28')).body,summary);
    const txs=(await c('/transactions?month=2026-02')).body;
    assert.equal(txs.length,5);assert.equal(txs.some(x=>Number(x.amount)===5000),false);
    const balances=(await c('/accounts')).body.map(x=>[x.id,x.balance]);
    const txCount=(await c('/transactions')).body.length;
    const enable=await c('/stats/monthly-balance','PUT',{month:'2026-02',enabled:true});assert.equal(enable.status,200,JSON.stringify(enable.body));assert.equal(enable.body.displayBalance,82750);assert.equal(enable.body.liquidClosing,83250);
    for(let i=0;i<2;i++){const repeat=await c('/stats/monthly-balance','PUT',{month:'2026-02',enabled:true});assert.equal(repeat.body.displayBalance,82750);}
    assert.equal((await c('/stats/monthly-balance?month=2026-01')).body.enabled,false);
    assert.equal((await c('/stats/monthly-balance?month=2026-03')).body.opening,82250);
    assert.deepEqual((await c('/accounts')).body.map(x=>[x.id,x.balance]),balances);
    assert.equal((await c('/transactions')).body.length,txCount);
    assert.deepEqual((await c('/stats/summary?month=2026-02')).body,summary);
    assert.equal((await c('/stats/monthly-balance','PUT',{month:'2026-02',enabled:false})).body.displayBalance,7750);
    const adjustment=await add('expense',100,'2026-01-10T00:00:00Z');
    assert.equal((await c('/stats/monthly-balance?month=2026-02')).body.opening,73900);
    assert.equal((await c('/stats/monthly-balance?month=2026-02')).body.closing,82150);
    await c('/transactions/'+adjustment.id,'DELETE');
    assert.equal((await c('/stats/monthly-balance?month=2026-02')).body.opening,74000);
    const now=currentFinancialMonth(),next=shiftMonth(now,1),previous=shiftMonth(now,-1);
    assert.equal((await c('/stats/monthly-balance','PUT',{month:previous,enabled:true,scope:'future'})).status,400);
    const pref=await c('/stats/monthly-balance','PUT',{month:now,enabled:true,scope:'future'});assert.equal(pref.status,200,JSON.stringify(pref.body));assert.equal(pref.body.automatic,true);
    assert.equal((await c('/stats/monthly-balance?month='+next)).body.enabled,true);
    assert.equal((await c('/stats/monthly-balance?month='+previous)).body.enabled,false);
    assert.equal((await c('/stats/monthly-balance','PUT',{month:next,enabled:false})).body.enabled,false);
    assert.equal((await c('/stats/monthly-balance?month='+shiftMonth(next,1))).body.enabled,true);
    assert.equal((await c('/stats/monthly-balance','PUT',{month:'2026-02',enabled:'true'})).status,400);
    assert.equal((await c('/stats/monthly-balance?month=2026-13')).status,400);
    assert.equal((await call('/stats/monthly-balance?month=2026-02','GET',null,false)).status,401);
    assert.equal((await call('/stats/monthly-balance?month=2026-02')).body.opening,0);
    const snap=await c('/settings/backup');assert.equal(snap.status,200);
    assert.ok(snap.body.settings.some(x=>x.key==='month_balance_auto:'+next&&x.value==='true'));
    await c('/stats/monthly-balance','PUT',{month:now,enabled:false,scope:'future'});
    const restore=await c('/settings/restore','POST',snap.body);assert.equal(restore.status,200,JSON.stringify(restore.body));
    assert.equal((await c('/stats/monthly-balance?month='+now)).body.automatic,true);
    const oldBackup={...snap.body,settings:[]};delete oldBackup.monthly_balance_preferences;
    assert.equal((await c('/settings/restore','POST',oldBackup)).status,200);
    assert.equal((await c('/stats/monthly-balance?month='+now)).body.automatic,true);
  });
  await t.test('real bank accounts retain payment methods, legacy history, date-only goals and balances',async()=>{
    await run("INSERT INTO users(id,name,email,password) VALUES('method','Method Test','method@example.invalid','x')");
    await run("UPDATE users SET subscription_tier='Premium' WHERE id='method'");
    const headers={Authorization:'Bearer '+jwt.sign({id:'method'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const m=(path,method='GET',body)=>call(path,method,body,true,headers);
    const bank=await m('/accounts','POST',{name:'Axis Salary',type:'salary',bank_name:'Axis Bank',balance:48000,payment_modes:['upi','netbanking']});
    assert.equal(bank.status,201,JSON.stringify(bank.body));
    const a=bank.body.id;
    const dest=await m('/accounts','POST',{name:'HDFC Savings',type:'savings',bank_name:'HDFC Bank',balance:0,payment_modes:['upi','netbanking']});
    assert.equal(dest.status,201);const d=dest.body.id;
    assert.equal((await m('/accounts','POST',{name:'UPI / Wallet',type:'wallet'})).status,400);
    assert.equal((await m('/accounts','POST',{name:'Invalid',type:'salary',payment_modes:['invalid']})).status,400);
    await run("INSERT INTO accounts(id,user_id,name,type,balance) VALUES('legacy-wallet','method','UPI / Wallet','wallet',0)");
    await run("INSERT INTO transactions(id,user_id,type,amount,account_id,category_id,subcategory_id,date) VALUES('legacy-expense','method','expense',3500,'legacy-wallet','food','fd1','2026-02-10T00:00:00Z')");
    const entry={type:'expense',amount:1000,category_id:'food',subcategory_id:'fd1',date:'2026-02-12T10:00:00Z',account_id:a,payment_method:'upi'};
    const tx=await m('/transactions','POST',entry);assert.equal(tx.status,201,JSON.stringify(tx.body));assert.equal(tx.body.payment_method,'upi');
    const transfer=await m('/transactions','POST',{type:'transfer',amount:2000,date:entry.date,account_id:a,to_account_id:d,payment_method:'netbanking'});
    assert.equal(transfer.status,201,JSON.stringify(transfer.body));assert.equal(transfer.body.payment_method,'netbanking');
    const accounts=(await m('/accounts')).body;
    assert.equal(accounts.find(x=>x.id===a).balance,45000);
    assert.equal(accounts.find(x=>x.id===d).balance,2000);
    assert.equal(accounts.find(x=>x.id==='legacy-wallet').balance,-3500);
    assert.equal(accounts.find(x=>x.id===a).bank_name,'Axis Bank');
    assert.deepEqual(accounts.find(x=>x.id===a).payment_modes,['upi','netbanking']);
    assert.equal((await m('/transactions','POST',{...entry,account_id:'legacy-wallet'})).status,400);
    assert.equal((await m('/transactions','POST',{...entry,payment_method:'fake'})).status,400);
    assert.equal((await m('/transactions','POST',{...entry,payment_method:'card'})).status,400);
    assert.equal((await m('/transactions','POST',{...entry,account_id:'v'})).status,400);
    assert.equal((await m('/accounts/'+a,'PUT',{name:'Axis Salary II',type:'salary'})).body.balance,45000);
    assert.deepEqual((await m('/accounts')).body.find(x=>x.id===a).payment_modes,['upi','netbanking']);
    assert.equal((await m('/accounts/'+a,'PUT',{type:'wallet'})).status,400);
    assert.equal((await m('/accounts/'+a,'PUT',{payment_modes:['netbanking']})).status,200);
    // Old transactions remain editable even when a payment method is no longer enabled.
    assert.equal((await m('/transactions/'+tx.body.id,'PUT',{note:'Renamed'})).body.payment_method,'upi');
    assert.equal((await m('/transactions/'+tx.body.id,'PUT',{payment_method:'netbanking'})).body.payment_method,'netbanking');
    assert.equal((await m('/transactions/legacy-expense','PUT',{note:'Old record'})).status,200);
    const moved=await m('/transactions/legacy-expense','PUT',{account_id:a,payment_method:'netbanking'});
    assert.equal(moved.status,200,JSON.stringify(moved.body));
    assert.equal((await m('/accounts')).body.find(x=>x.id==='legacy-wallet').balance,0);
    assert.equal((await m('/accounts')).body.find(x=>x.id===a).balance,41500);
    assert.equal((await m('/stats/summary?month=2026-02')).body.expense,4500);
    // All four new-entry methods work across income, expense and transfer,
    // even for an account whose old preferences allowed only net banking.
    for(const method of ['upi','netbanking','cheque','cash']){
      for(const type of ['income','expense','transfer']){
        const payload=type==='transfer'?{type,amount:1,date:entry.date,account_id:a,to_account_id:d,payment_method:method}:
          {...entry,type,amount:1,payment_method:method,...(type==='income'?{category_id:'i-salary',subcategory_id:null}:{})};
        const created=await m('/transactions','POST',payload);
        assert.equal(created.status,201,JSON.stringify(created.body));
        assert.equal(created.body.payment_method,method);
        assert.equal((await m('/transactions/'+created.body.id,'DELETE')).status,200);
      }
    }
    const goal=await m('/goals','POST',{name:'Trip',target_amount:10000,target_date:'2028-02-29'});assert.equal(goal.status,201,JSON.stringify(goal.body));assert.equal(goal.body.target_date,'2028-02-29');
    for(const invalid of ['2027-02-29','2026-02-31','31/12/2027','2027-12-31T00:00:00Z'])assert.equal((await m('/goals','POST',{name:'Invalid',target_amount:10000,target_date:invalid})).status,400);
    assert.equal((await m('/goals/'+goal.body.id,'PUT',{target_date:''})).body.target_date,null);
    const batch={request_id:'payment-batch-method-001',entries:[{...entry,amount:100,payment_method:'netbanking'},{...entry,amount:200,payment_method:'netbanking'}]};
    assert.equal((await m('/transactions/batch','POST',batch)).status,201);
    assert.equal((await m('/transactions/batch','POST',batch)).status,200);
    const recurring=await m('/transactions','POST',{...entry,date:'2026-01-05T00:00:00Z',amount:50,payment_method:'netbanking',is_recurring:true,repeat_frequency:'monthly',repeat_end_type:'after_n',repeat_occurrences_total:2});
    assert.equal(recurring.status,201,JSON.stringify(recurring.body));
    await processRecurringTransactions();await processRecurringTransactions();
    const list=(await m('/transactions')).body;
    assert.equal(list.filter(x=>x.repeat_group_id===recurring.body.id).length,1);
    assert.equal(list.find(x=>x.repeat_group_id===recurring.body.id).payment_method,'netbanking');
    const snapshot=await m('/settings/backup');assert.equal(snapshot.status,200);
    assert.deepEqual(snapshot.body.accounts.find(x=>x.id===a).payment_modes,['netbanking']);
    assert.equal(snapshot.body.transactions.find(x=>x.id===tx.body.id).payment_method,'netbanking');
    const restore=await m('/settings/restore','POST',snapshot.body);assert.equal(restore.status,200,JSON.stringify(restore.body));
    assert.deepEqual((await m('/accounts')).body.find(x=>x.id===a).payment_modes,['netbanking']);
    assert.equal((await m('/transactions/'+tx.body.id)).body.payment_method,'netbanking');
    assert.equal((await m('/accounts')).body.find(x=>x.id===a).balance,41100);
  });
  await t.test('authorization, validation and ownership',async()=>{
    assert.equal((await call('/transactions','GET',null,false)).status,401);
    assert.equal((await call('/accounts','GET',null,false)).status,401);
    for(const entry of [{...base,amount:-1},{...base,account_id:'v'},{...base,subcategory_id:'iv1'},{...base,type:'transfer',to_account_id:'a'}]) assert.equal((await call('/transactions','POST',entry)).status,400);
    assert.equal((await call('/accounts/v','DELETE')).status,404);
  });
  await t.test('cashflow and category totals reconcile including savings and transfers',async()=>{
    for(const entry of [{...base,type:'income',category_id:'i-salary',subcategory_id:null,amount:1000},base,{...base,type:'transfer',to_account_id:'b',amount:300}]) {
      const r=await call('/transactions','POST',entry); assert.equal(r.status,201,JSON.stringify(r.body));
    }
    await run("INSERT INTO transactions(id,user_id,type,amount,date,account_id,category_id,subcategory_id) VALUES('old-invest','u','expense',100,$1,'a','invest','iv1')",[date]);
    const a=await call('/accounts'); assert.equal(a.status,200); assert.deepEqual(a.body.map(x=>[x.id,x.balance]),[['a',400],['b',300]]);
    const s=await call('/stats/summary?startDate=2026-02-01&endDate=2026-02-28');
    assert.deepEqual(s.body,{income:1000,expense:200,savings:0,invested:100,withdrawn:0,directInvested:100,transferredInvested:0,totalOutflow:300,legacyAllocated:100,balance:700,cashFlow:{income:1000,expense:200,investment:100,balance:700,loans:{proceeds:0,principal:0,interest:0}}});
    const c=await call('/stats/category-breakdown?month=2026-02'); assert.equal(c.status,200,JSON.stringify(c.body));
    assert.equal(c.body.find(x=>x.category_id==='food').subcategories[0].name,'Breakfast');
    assert.equal((await call('/accounts/b','DELETE')).status,409);
  });

  await t.test('investments transfer without double-counting; savings, reports, budgets and withdrawals reconcile',async()=>{
    await run("INSERT INTO users(id,name,email,password,subscription_tier) VALUES('invest-test','Investment Test','invest@example.invalid','x','Premium')");
    await run("INSERT INTO accounts(id,user_id,name,type,balance,created_at) VALUES ('inv-bank','invest-test','Salary','salary',0,'2025-12-01'),('inv-mf','invest-test','Mutual Fund','investment',0,'2025-12-01'),('inv-fd','invest-test','Fixed Deposit','investment',0,'2025-12-01'),('inv-other','invest-test','Savings','savings',0,'2025-12-01')");
    const headers={Authorization:'Bearer '+jwt.sign({id:'invest-test'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    const add=(type,amount,extra={})=>c('/transactions','POST',{type,amount,date:'2026-02-10T10:00:00Z',account_id:'inv-bank',...extra});
    assert.equal((await add('income',100000,{category_id:'i-salary'})).status,201);
    assert.equal((await add('expense',40000,{category_id:'food',subcategory_id:'fd1',note:'Investment-related lunch'})).status,201);
    assert.equal((await add('transfer',15000,{to_account_id:'inv-mf'})).status,201);
    assert.equal((await add('transfer',10000,{to_account_id:'inv-fd'})).status,201);
    const check=async expected=>{
      for(const path of ['/stats/summary?month=2026-02','/stats/summary?startDate=2026-02-01&endDate=2026-02-28']) assert.deepEqual((await c(path)).body,expected);
      const month=await c('/stats/monthly-balance?month=2026-02');assert.equal(month.status,200,JSON.stringify(month.body));for(const k of Object.keys(expected))assert.deepEqual(month.body[k],expected[k]);
      return month.body;
    };
    const simple={income:100000,expense:40000,savings:0,invested:25000,withdrawn:0,directInvested:0,transferredInvested:25000,totalOutflow:65000,legacyAllocated:0,balance:35000,cashFlow:{income:100000,expense:40000,investment:25000,balance:35000,loans:{proceeds:0,principal:0,interest:0}}};
    const m=await check(simple); assert.equal(m.liquidClosing,35000);assert.equal(m.closing,60000);assert.equal(m.unallocatedDifference,0);
    const bank=(await c('/accounts')).body;assert.equal(bank.find(a=>a.id==='inv-bank').balance,35000);assert.equal(bank.find(a=>a.id==='inv-mf').balance,15000);
    assert.equal((await add('expense',100,{category_id:'invest',subcategory_id:'iv1'})).status,201);
    assert.equal((await add('expense',100,{category_id:'savings',subcategory_id:'sv1'})).status,201);
    assert.equal((await add('savings',100,{category_id:'food'})).status,400);
    // Insurance charges remain expenses even though the old catalog nests them in Investments.
    assert.equal((await add('expense',1000,{category_id:'invest',subcategory_id:'iv4'})).status,201);
    assert.equal((await add('transfer',500,{account_id:'inv-mf',to_account_id:'inv-fd'})).status,201);
    assert.equal((await add('transfer',600,{account_id:'inv-mf',to_account_id:'inv-bank'})).status,201);
    assert.equal((await add('transfer',700,{to_account_id:'inv-other'})).status,201);
    await run("INSERT INTO transactions(id,user_id,type,amount,date,account_id,category_id,subcategory_id) VALUES('legacy-inv','invest-test','expense',200,'2026-02-10T12:00:00Z','inv-bank','invest','iv7')");
    await check({income:100000,expense:41000,savings:100,invested:25300,withdrawn:600,directInvested:300,transferredInvested:25000,totalOutflow:66400,legacyAllocated:400,balance:34200,cashFlow:{income:100000,expense:41000,investment:24800,balance:34200,loans:{proceeds:0,principal:0,interest:0}}});
    const list=(await c('/transactions')).body;
    assert.equal(list.filter(x=>x.investment_direction==='in').length,2);assert.equal(list.filter(x=>x.investment_direction==='out').length,1);
    assert.equal((await c('/transactions?type=savings')).body.length,1);
    assert.equal((await c('/transactions?type=expense')).body.length,5);
    const daily=(await c('/stats/daily-expenses?month=2026-02')).body;assert.equal(daily.reduce((sum,r)=>sum+r.total,0),41000);
    const cat=(await c('/stats/category-breakdown?month=2026-02')).body;assert.equal(cat.filter(x=>x.type==='expense').reduce((sum,x)=>sum+x.total,0),41000);
    assert.equal((await c('/budgets','POST',{category_id:'invest',month:'2026-02',amount:2000})).status,200);
    assert.equal((await c('/budgets?month=2026-02')).body.categories.find(x=>x.category_id==='invest').spent,1000);
    assert.equal((await c('/transactions/legacy-inv','PUT',{type:'transfer',to_account_id:'inv-mf'})).status,200);
    await check({income:100000,expense:41000,savings:100,invested:25300,withdrawn:600,directInvested:100,transferredInvested:25200,totalOutflow:66400,legacyAllocated:200,balance:34200,cashFlow:{income:100000,expense:41000,investment:24800,balance:34200,loans:{proceeds:0,principal:0,interest:0}}});
  });
  await t.test('100k income minus 20k transport, 20k savings and 40k gold leaves 20k',async()=>{
    await run("INSERT INTO users(id,name,email,password,subscription_tier) VALUES('allocation-test','Allocation Test','allocation@example.invalid','x','Premium')");
    await run("INSERT INTO accounts(id,user_id,name,type,balance,created_at) VALUES ('allocation-bank','allocation-test','Salary','salary',0,'2025-12-01')");
    const headers={Authorization:'Bearer '+jwt.sign({id:'allocation-test'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    for(const [type,amount,category_id,subcategory_id] of [['income',100000,'i-salary',null],['expense',20000,'vehicle',null],['expense',20000,'savings','sv1'],['expense',40000,'invest','iv9']]){
      const r=await c('/transactions','POST',{type,amount,category_id,subcategory_id,date:'2026-02-10T10:00:00Z',account_id:'allocation-bank'});
      assert.equal(r.status,201,JSON.stringify(r.body));
    }
    const expected={income:100000,expense:20000,savings:20000,invested:40000,withdrawn:0,directInvested:40000,transferredInvested:0,totalOutflow:80000,legacyAllocated:60000,balance:20000,cashFlow:{income:100000,expense:20000,investment:60000,balance:20000,loans:{proceeds:0,principal:0,interest:0}}};
    assert.deepEqual((await c('/stats/summary?month=2026-02')).body,expected);
    const m=(await c('/stats/monthly-balance?month=2026-02')).body;
    for(const k of Object.keys(expected))assert.deepEqual(m[k],expected[k]);
    assert.equal(m.liquidClosing,20000);assert.equal(m.unallocatedDifference,0);
    assert.equal((await c('/accounts')).body[0].balance,20000);
    const ledger=(await c('/transactions')).body;
    assert.equal(ledger.filter(t=>t.allocation_kind==='savings').length,1);
    assert.equal(ledger.filter(t=>t.allocation_kind==='investment').length,1);
    const loan=await c('/loans','POST',{request_id:'allocation-loan-test-01',name:'Gold Loan',bankName:'SBI',kind:'Gold',reference:'test',mode:'new',principal:300000,annualRate:10,startDate:'2026-02-10',dueDate:'2027-02-10',fundingId:'allocation-bank'});
    assert.equal(loan.status,201,JSON.stringify(loan.body));
    const repayment=await c('/loans/'+encodeURIComponent(loan.body.id)+'/repay','POST',{request_id:'allocation-repay-test-01',date:'2026-02-11',principal:25000,interest:1000,fundingId:'allocation-bank'});
    assert.equal(repayment.status,201,JSON.stringify(repayment.body));
    const after=(await c('/stats/summary?month=2026-02')).body;
    assert.equal(after.income,100000);assert.equal(after.expense,21000);
    assert.deepEqual(after.cashFlow,{income:400000,expense:46000,investment:60000,balance:294000,loans:{proceeds:300000,principal:25000,interest:1000}});
    const afterMonth=(await c('/stats/monthly-balance?month=2026-02')).body;
    assert.deepEqual(afterMonth.cashFlow,after.cashFlow);
    assert.equal(afterMonth.liquidClosing,294000);
    assert.equal(afterMonth.unallocatedDifference,0);

  });
  await t.test('year-end card settlement is not double-spending; cash-flow display and liquidity stay distinct',async()=>{
    await run("INSERT INTO users(id,name,email,password,subscription_tier) VALUES('card-carry','Card Carry','card-carry@example.invalid','x','Premium')");
    await run("INSERT INTO accounts(id,user_id,name,type,balance,created_at) VALUES ('card-bank','card-carry','Bank','bank',10000,'2026-12-01'),('card-debt','card-carry','Credit','credit',0,'2026-12-01')");
    const headers={Authorization:'Bearer '+jwt.sign({id:'card-carry'},process.env.JWT_SECRET,{expiresIn:'1h'})};
    const c=(path,method='GET',body)=>call(path,method,body,true,headers);
    const purchase=await c('/transactions','POST',{type:'expense',amount:2000.35,date:'2026-12-31T18:29:59Z',account_id:'card-debt',category_id:'food',subcategory_id:'fd1'});
    assert.equal(purchase.status,201,JSON.stringify(purchase.body));
    const settlement=await c('/transactions','POST',{type:'transfer',amount:2000.35,date:'2026-12-31T18:30:01Z',account_id:'card-bank',to_account_id:'card-debt'});
    assert.equal(settlement.status,201,JSON.stringify(settlement.body));
    const december=(await c('/stats/monthly-balance?month=2026-12')).body;
    assert.equal(december.cashFlow.expense,2000.35);
    const jan=(await c('/stats/monthly-balance?month=2027-01')).body;
    assert.equal(jan.cashFlow.expense,0);assert.equal(jan.displayBalance,0);
    const enabled=(await c('/stats/monthly-balance','PUT',{month:'2027-01',enabled:true})).body;
    assert.equal(enabled.liquidOpening,10000);assert.equal(enabled.liquidClosing,7999.65);
    assert.equal(enabled.displayBalance,10000);assert.equal(enabled.cashFlow.balance,0);
    assert.equal((await c('/transactions')).body.length,2);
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
    assert.equal(b.body.version,'3.0.0'); assert.equal(Number(b.body.accounts.find(x=>x.id==='a').balance),0);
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

  await t.test('budgets enforce one limit per category and month, reconcile expense',async()=>{
    const body={category_id:'food',month:'2026-02',amount:1000};
    assert.equal((await call('/budgets','POST',body)).status,200);
    assert.equal((await call('/budgets','POST',{...body,amount:800})).status,200);
    const result=await call('/budgets?month=2026-02'); assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.categories.length,1);assert.equal(Number(result.body.categories[0].amount),800);assert.equal(result.body.categories[0].spent,200);
    assert.equal((await call('/budgets','POST',{...body,amount:-1})).status,400);
    assert.equal((await call('/budgets','POST',{...body,category_id:'i-salary'})).status,400);
    assert.equal((await call('/budgets?month=2026-13')).status,400);
    assert.equal((await call('/budgets/other','DELETE')).status,404);
  });
  await t.test('goal progress uses real accounts, records history once, survives restore',async()=>{
    const create=await call('/goals','POST',{name:'Emergency fund',target_amount:1000,current_amount:100,tracking_mode:'Manual',linked_account:'a',type:'one-time',status:'active'});
    assert.equal(create.status,201,JSON.stringify(create.body));const id=create.body.id;
    const record={amount:50,account_id:'a',note:'Test contribution',request_id:'contribution-test-1'};
    assert.equal((await call('/goals/'+id+'/record','POST',{...record,account_id:'v'})).status,400);
    assert.equal((await call('/goals/'+id+'/record','POST',record)).status,200);
    assert.equal((await call('/goals/'+id+'/record','POST',record)).status,200);
    let list=await call('/goals');let g=list.body.find(x=>x.id===id);
    assert.equal(g.current_amount,150);assert.equal(g.contributions.length,1);assert.equal(g.contributions[0].fromAccount,'Primary');
    const auto=await call('/goals','POST',{name:'Linked goal',target_amount:1000,tracking_mode:'Auto',linked_account:'b',type:'one-time'});
    assert.equal(auto.status,201,JSON.stringify(auto.body));
    list=await call('/goals');assert.equal(list.body.find(x=>x.id===auto.body.id).current_amount,300);
    assert.equal((await call('/goals','POST',{name:'Duplicate',target_amount:1000,tracking_mode:'Auto',linked_account:'b'})).status,400);
    assert.equal((await call('/goals/'+id,'PUT',{status:'paused'})).status,200);
    assert.equal((await call('/goals/'+id+'/record','POST',{...record,request_id:'contribution-test-2'})).status,409);
    const b=await call('/settings/backup');assert.equal(b.status,200);assert.equal(b.body.goal_contributions.length,1);
    const preview=await call('/settings/restore/preview','POST',b.body);assert.equal(preview.status,200,JSON.stringify(preview.body));
    const restored=await call('/settings/restore','POST',b.body);assert.equal(restored.status,200,JSON.stringify(restored.body));
    g=(await call('/goals')).body.find(x=>x.id===id);assert.equal(g.current_amount,150);assert.equal(g.contributions.length,1);
  });
  await t.test('legacy backup compatibility requires ownership and explicit balance mode',async()=>{
    const {body:current}=await call('/settings/backup');
    const old={...current,version:'2.0.0'};delete old.goal_contributions;
    const preview=await call('/settings/restore/preview','POST',old);
    assert.equal(preview.status,200);assert.ok(preview.body.warnings.length);
    const legacy={...old,version:'1.0.0'};delete legacy.owner_id;
    assert.equal((await call('/settings/restore/preview','POST',legacy)).status,400);
    assert.equal((await call('/settings/restore/preview','POST',{backup:legacy,legacyMode:'opening'})).status,200);
    assert.equal((await call('/settings/restore/preview','POST',{backup:{...legacy,accounts:[{...legacy.accounts[0],user_id:'v'},...legacy.accounts.slice(1)]},legacyMode:'opening'})).status,400);
    // Manual legacy export had computed balances, not opening balances.
    const delta=new Map();const add=(id,v)=>delta.set(id,(delta.get(id)||0)+v);
    for(const t of legacy.transactions){const a=Number(t.amount);if(t.type==='income')add(t.account_id,a);else if(t.type==='expense')add(t.account_id,-a);else if(t.type==='transfer'){add(t.account_id,-a);add(t.to_account_id,a);}}
    const computed={...legacy,accounts:legacy.accounts.map(a=>({...a,balance:Number(a.balance)+(delta.get(a.id)||0)}))};
    const r=await call('/settings/restore/preview','POST',{backup:computed,legacyMode:'computed'});
    assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.summary.openingBalanceTotal,current.accounts.reduce((sum,a)=>sum+Number(a.balance),0));
  });
  await t.test('split receipt batch is atomic, validates ownership and cannot double post',async()=>{
    const entries=[{...base,amount:150,note:'receipt line A'},{...base,amount:200,note:'receipt line B'}];
    const request_id='receipt-batch-test-1';
    const count=(await call('/transactions')).body.length;
    assert.equal((await call('/transactions/batch','POST',{request_id,entries:[entries[0],{...entries[1],account_id:'v'}]})).status,400);
    assert.equal((await call('/transactions')).body.length,count);
    const result=await call('/transactions/batch','POST',{request_id,entries});assert.equal(result.status,201,JSON.stringify(result.body));
    assert.equal((await call('/transactions/batch','POST',{request_id,entries})).body.duplicate,true);
    assert.equal((await call('/transactions/batch','POST',{request_id,entries:[entries[0],{...entries[1],amount:500}]})).status,409);
    assert.equal((await call('/transactions')).body.length,count+2);
  });
  await t.test('AI endpoint fails closed without keys and calculates real prior spending',async()=>{
    assert.equal((await call('/ai/scan-receipt','POST',{image:'data:image/png;base64,YQ=='})).status,503);
    assert.equal((await call('/ai/chat','POST',{message:'What is my balance?'})).status,503);
    const result=await call('/ai/budget-suggestions?month=2026-03');assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.source,'calculated');assert.equal(result.body.suggestions.find(s=>s.categoryId==='food').suggestedAmount,210);
  });
  await t.test('mocked AI provider returns reviewed receipt drafts and rejects fabricated totals',async()=>{
    const realFetch=globalThis.fetch;
    const data={currency:'INR',amount:300,date:'2026-12-30',entries:[{amount:100,category_suggestion:'Food'},{amount:200,category_suggestion:'Groceries'}]};
    let response=data;let status=200;let count=0;
    globalThis.fetch=async(input,options)=>{
      if(String(input).startsWith('https://api.groq.com/')){count++;return new Response(JSON.stringify({choices:[{message:{content:typeof response==='string'?response:JSON.stringify(response)}}]}),{status,headers:{'Content-Type':'application/json'}});}
      return realFetch(input,options);
    };
    try{
      const receipt={image:'data:image/png;base64,YQ=='};
      assert.equal((await call('/mock-ai/scan-receipt','POST',receipt)).status,200);
      response={...data,amount:301};assert.equal((await call('/mock-ai/scan-receipt','POST',receipt)).status,422);
      response={...data,currency:'USD'};assert.equal((await call('/mock-ai/scan-receipt','POST',receipt)).status,422);
      const before=count;assert.equal((await call('/mock-ai/scan-receipt','POST',{image:'data:text/html;base64,YQ=='})).status,400);assert.equal(count,before);
      response='Review this draft.\n```json\n'+JSON.stringify({action:'add_transaction',prefill:{type:'expense',account_id:'a',category_id:'food',date:'2026-12-30',amount:30,note:'Coffee'}})+'\n```';
      const draft=await call('/mock-ai/chat','POST',{message:'Coffee 30'});assert.equal(draft.status,200,JSON.stringify(draft.body));assert.equal(draft.body.addTransactionPrefill.amount,30);
      const history=await call('/mock-ai/chat-history');assert.equal(history.status,200);
      assert.equal((await call('/mock-ai/clear-chat','POST',{})).status,200);
      status=401;const unavailable=await call('/mock-ai/chat','POST',{message:'Test error'});assert.equal(unavailable.status,502);
    }finally{globalThis.fetch=realFetch;}
  });
  await t.test('payments remain disabled without configured provider',async()=>{
    assert.equal((await call('/payments/status')).body.enabled,false);
    assert.equal((await call('/payments/create-order','POST',{plan:'Premium',billingCycle:'monthly'})).status,503);
  });
  await t.test('secure device unlock verifies signed WebAuthn responses and rejects replay',async()=>{
    const headers={Origin:'https://nidhiflow.in'};
    const request=(path,body={},h=headers)=>call('/passkeys/'+path,'POST',body,true,h);
    assert.equal((await request('register/options',{}, {Origin:'https://evil.invalid'})).status,403);
    const options=await request('register/options');assert.equal(options.status,200,JSON.stringify(options.body));
    const {privateKey,publicKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});const jwk=publicKey.export({format:'jwk'});
    const pub=encodeCBOR(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(jwk.x,'base64url')],[-3,Buffer.from(jwk.y,'base64url')]]));
    const credential=crypto.randomBytes(32),id=credential.toString('base64url'),rp=crypto.createHash('sha256').update('nidhiflow.in').digest();
    const len=Buffer.alloc(2);len.writeUInt16BE(credential.length);
    const authData=Buffer.concat([rp,Buffer.from([0x45]),Buffer.alloc(4),Buffer.alloc(16),len,credential,pub]);
    const clientData=(type,challenge)=>Buffer.from(JSON.stringify({type,challenge,origin:headers.Origin,crossOrigin:false}));
    const att=encodeCBOR(new Map([['fmt','none'],['authData',authData],['attStmt',new Map()]]));
    const registration={requestId:options.body.requestId,response:{id,rawId:id,type:'public-key',response:{clientDataJSON:clientData('webauthn.create',options.body.options.challenge).toString('base64url'),attestationObject:Buffer.from(att).toString('base64url'),transports:['internal']},clientExtensionResults:{}}};
    const registered=await request('register/verify',registration);assert.equal(registered.status,200,JSON.stringify(registered.body));
    assert.equal((await request('register/verify',registration)).status,400);
    const other=jwt.sign({id:'v'},process.env.JWT_SECRET,{expiresIn:'1h'});
    assert.equal((await request('authenticate/options',{credentialId:id},{...headers,Authorization:'Bearer '+other})).status,404);
    const auth=await request('authenticate/options',{credentialId:id});assert.equal(auth.status,200,JSON.stringify(auth.body));
    const cd=clientData('webauthn.get',auth.body.options.challenge);
    const ad=Buffer.concat([rp,Buffer.from([0x05,0,0,0,1])]);
    const sig=crypto.sign('sha256',Buffer.concat([ad,crypto.createHash('sha256').update(cd).digest()]),privateKey);
    const assertion={requestId:auth.body.requestId,response:{id,rawId:id,type:'public-key',response:{clientDataJSON:cd.toString('base64url'),authenticatorData:ad.toString('base64url'),signature:sig.toString('base64url')},clientExtensionResults:{}}};
    assert.equal((await request('authenticate/verify',assertion)).status,200);
    assert.equal((await request('authenticate/verify',assertion)).status,400);
  });
  await t.test('Google OAuth requires authorization, uses PKCE, rejects old connect and state replay',async()=>{
    assert.equal((await call('/backup/google/connect')).status,405);
    assert.equal((await call('/backup/google/connect','POST',{},false)).status,401);
    const connect=await call('/backup/google/connect','POST',{});assert.equal(connect.status,200,JSON.stringify(connect.body));
    const redirect=new URL(connect.body.url);assert.equal(redirect.hostname,'accounts.google.com');assert.equal(redirect.searchParams.get('code_challenge_method'),'S256');
    const state=redirect.searchParams.get('state');assert.ok(state);
    const row=await run('SELECT user_id,verifier FROM drive_oauth_states WHERE state=$1',[state]);assert.equal(row.rows[0].user_id,'u');assert.ok(row.rows[0].verifier.length>=43);
    const r=await fetch(url+'/backup/google/callback?error=access_denied&state='+state,{redirect:'manual'});assert.equal(r.status,302);
    assert.equal((await run('SELECT * FROM drive_oauth_states WHERE state=$1',[state])).rows.length,0);
  });
  await t.test('admin-only routes reject normal sessions and allow authorized isolated account',async()=>{
    assert.equal((await call('/admin/stats')).status,403);
    assert.equal((await call('/admin/analytics')).status,403);
    await run("UPDATE users SET is_admin=true WHERE id='u'");
    try{assert.equal((await call('/admin/stats')).status,200);assert.equal((await call('/admin/analytics')).status,200);}
    finally{await run("UPDATE users SET is_admin=false WHERE id='u'");}
  });
  await t.test('Free access, promo expiry, privacy and support ownership',async()=>{
    const vToken=jwt.sign({id:'v'},process.env.JWT_SECRET),vh={Authorization:'Bearer '+vToken};
    const access=await call('/coupons/status','GET',null,true,vh);assert.equal(access.status,200);assert.equal(access.body.tier,'Free');assert.equal(access.body.freeFeatures.length,4);assert.equal(access.body.premiumFeatures.length,12);
    assert.equal((await call('/accounts','POST',{name:'Second',type:'salary'},true,vh)).status,403);
    assert.equal((await call('/stats/finly-score','GET',null,true,vh)).status,403);
    assert.equal((await call('/admin/dashboard','GET',null,true,vh)).status,403);
    const ticket=await call('/admin/support','POST',{category:'bug',message:'Example support issue'},true,vh);assert.equal(ticket.status,201);
    assert.equal((await call('/admin/support')).body.length,0);
    const coupon=await call('/coupons/redeem','POST',{code:'PG 1011'},true,vh);assert.equal(coupon.status,200,JSON.stringify(coupon.body));assert.equal(coupon.body.user.subscription_tier,'Premium');
    assert.equal((await call('/coupons/redeem','POST',{code:'PG1011'},true,vh)).status,409);
    await run("UPDATE users SET subscription_expires_at=NOW()-INTERVAL '1 day' WHERE id='v'");
    const expired=await call('/coupons/status','GET',null,true,vh);assert.equal(expired.body.tier,'Free');assert.equal(expired.body.promoRedeemed,true);
    assert.equal((await call('/accounts','POST',{name:'Extra',type:'salary'},true,vh)).status,403);
    const profile=await call('/auth/me','GET',null,true,vh);assert.equal(profile.body.subscription_tier,'Free');assert.equal('password' in profile.body,false);assert.equal('google_drive_refresh_token' in profile.body,false);
    await run("UPDATE users SET is_admin=true WHERE id='u'");
    try{const d=await call('/admin/dashboard');assert.equal(d.status,200);assert.equal('totalTransactionVolume' in d.body,false);const users=await call('/admin/users');assert.equal(users.status,200);assert.equal(users.body.items.some(u=>'password' in u||'google_id' in u),false);assert.equal((await call('/admin/support/all')).body.items.length,1);}finally{await run("UPDATE users SET is_admin=false WHERE id='u'");}
  });
  await t.test('manual draft idempotency and undo deletion',async()=>{
    const payload={...base,request_id:'stable-request-for-test'};
    const created=await call('/transactions','POST',payload);assert.equal(created.status,201,JSON.stringify(created.body));
    const replay=await call('/transactions','POST',payload);assert.equal(replay.status,200);assert.equal(replay.body.id,created.body.id);
    assert.equal((await call('/transactions','POST',{...payload,amount:555})).status,409);
    assert.equal((await call('/transactions/'+created.body.id,'DELETE')).status,200);
    assert.equal((await call('/transactions/'+created.body.id+'/undo','POST',{},true,{Authorization:'Bearer '+jwt.sign({id:'v'},process.env.JWT_SECRET)})).status,404);
    assert.equal((await call('/transactions/'+created.body.id+'/undo','POST',{})).status,200);
    assert.equal((await call('/transactions/'+created.body.id)).status,200);
  });
  await t.test('captured payments grant subscriptions once and reject inconsistent captures',async()=>{
    await run("INSERT INTO payments(id,order_id,user_id,plan,billing_cycle,amount) VALUES('pay','order-1','u','Premium','monthly',9900)");
    const row=(await run("SELECT * FROM payments WHERE id='pay'")).rows[0];
    const captured={id:'capture-1',status:'captured',currency:'INR',amount:9900,order_id:'order-1'};
    for(const invalid of [{...captured,amount:1},{...captured,currency:'USD'},{...captured,status:'authorized'},{...captured,order_id:'wrong'}])assert.throws(()=>verifyCapturedPayment(row,invalid));
    assert.equal(verifyCapturedPayment(row,captured),'capture-1');
    await markPaymentPaid(row,'capture-1');const first=(await run("SELECT subscription_tier,subscription_expires_at FROM users WHERE id='u'")).rows[0];assert.equal(first.subscription_tier,'Premium');
    await markPaymentPaid(row,'capture-1');assert.deepEqual((await run("SELECT subscription_tier,subscription_expires_at FROM users WHERE id='u'")).rows[0],first);
    await assert.rejects(()=>markPaymentPaid(row,'capture-2'));
  });

});
