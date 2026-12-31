import {createHash} from 'node:crypto';
import {pool,query} from '../db/index.js';
import {getEntitlement} from '../services/tier.js';
import {validDay,appendDateRange} from '../services/financialCalendar.js';
import {validPaymentMethod,isStandardPaymentMethod} from '../services/paymentMethods.js';
import {loanDetails,loanProjection,amount,roundMoney,financialDay,dayInstant,fundingAccount,lastRepayment,isExpenseLinkId,expenseLinkKey,repaymentRequest} from '../services/loanTracking.js';
import {getCategoryCatalog} from '../services/categoryCatalog.js';
import {allocationKind} from '../services/cashFlow.js';
import express from 'express';
import {authenticateToken} from '../middleware/auth.js';
const router=express.Router();
router.use(authenticateToken);
const fail=(msg,status=400)=>Object.assign(Error(msg),{status});
const key=(u,id)=>{if(typeof id!=='string'||!/^[-_a-zA-Z0-9]{10,80}$/.test(id))throw fail('Invalid request ID');return createHash('sha256').update(u+':'+id).digest('hex');};
async function getLoan(client,u,id){
  const a=(await client.query('SELECT * FROM accounts WHERE id=$1 AND user_id=$2 AND loan_details IS NOT NULL',[id,u])).rows[0];
  if(!a)throw fail('Loan not found',404);
  const events=(await client.query('SELECT * FROM transactions WHERE user_id=$1 AND loan_account_id=$2',[u,id])).rows;
  return {a,events,projection:loanProjection(a,events)};
}
async function selectFunding(client,u,id,method){
  const a=(await client.query('SELECT * FROM accounts WHERE user_id=$1 AND id=$2 FOR UPDATE',[u,id])).rows[0];
  if(!fundingAccount(a))throw fail('Select an actual bank or cash account');
  if(!validPaymentMethod(method)||(method&&!isStandardPaymentMethod(method)&&Array.isArray(a.payment_modes)&&!a.payment_modes.includes(method)))throw fail('Payment method is not enabled for this account');
  return a;
}
async function post(client,{id,u,loanId,event,from,to=null,amount,date,method=null,instant=null,note=null,categoryId=null,subcategoryId=null}){
  const category=categoryId??(event==='interest'?(await client.query("SELECT id FROM categories WHERE user_id=$1 AND type='expense' AND LOWER(name)='debt and loan' AND parent_id IS NULL ORDER BY id LIMIT 1",[u])).rows[0]?.id??null:null);
  const label={disbursement:'Loan proceeds',principal:'Loan principal repayment',interest:'Loan interest'}[event];
  await client.query(`INSERT INTO transactions(id,user_id,type,amount,account_id,to_account_id,date,note,title,payment_method,loan_account_id,loan_event,category_id,subcategory_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$13,$9,$10,$11,$12,$14)`,[id,u,event==='interest'?'expense':'transfer',amount,from,to,instant??dayInstant(date),note??label,method,loanId,event,category,label,subcategoryId]);
}
function respond(res,e){if(e.status)return res.status(e.status).json({error:e.message});console.error('Loan operation failed',e.message);return res.status(500).json({error:'Could not complete loan operation. No partial entry was saved.'});}
router.get('/',async(req,res)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const a=(await client.query('SELECT * FROM accounts WHERE user_id=$1 AND loan_details IS NOT NULL ORDER BY created_at DESC',[req.userId])).rows;
    const events=(await client.query('SELECT * FROM transactions WHERE user_id=$1 AND loan_account_id IS NOT NULL',[req.userId])).rows;
    const rows=a.map(row=>loanProjection(row,events));await client.query('COMMIT');res.json(rows);
  }catch(e){await client.query('ROLLBACK');respond(res,e);}finally{client.release();}
});
router.get('/cash-flow',async(req,res)=>{
  try{
    const params=[req.userId];
    const sql=appendDateRange(`SELECT COALESCE(SUM(amount) FILTER(WHERE loan_event='disbursement'),0) AS proceeds,
      COALESCE(SUM(amount) FILTER(WHERE loan_event='principal'),0) AS principal,
      COALESCE(SUM(amount) FILTER(WHERE loan_event='interest'),0) AS interest FROM transactions t WHERE user_id=$1 AND loan_account_id IS NOT NULL`,params,req.query);
    const r=(await query(sql,params)).rows[0];res.json({proceeds:Number(r.proceeds),principal:Number(r.principal),interest:Number(r.interest)});
  }catch(e){if(e instanceof RangeError)return res.status(400).json({error:e.message});respond(res,e);}
});
router.post('/',async(req,res)=>{
  let d,loanId,name,bank;
  try{
    d=loanDetails(req.body);loanId='loan:'+key(req.userId,req.body.request_id);
    name=typeof req.body.name==='string'?req.body.name.trim():'';
    bank=typeof req.body.bankName==='string'?req.body.bankName.trim():'';
    if(!name||name.length>120||!bank||bank.length>120)throw fail('Enter the account name and lender');
  }catch(e){return res.status(400).json({error:e.message});}
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const existing=(await client.query('SELECT * FROM accounts WHERE id=$1 AND user_id=$2',[loanId,req.userId])).rows[0];
    if(existing){
      for(const k of Object.keys(d))if(k!=='closedAt'&&(k==='receivedDate'?(existing.loan_details[k]??existing.loan_details.startDate):existing.loan_details[k])!==d[k])throw fail('This request was already used for another loan',409);
      if(existing.name!==name||existing.bank_name!==bank)throw fail('This request was already used for another loan',409);
      const {projection}=await getLoan(client,req.userId,loanId);await client.query('COMMIT');return res.json(projection);
    }
    if(!(await getEntitlement(req.userId,client))?.premium)throw fail('Loan tracking requires Premium',403);
    if(d.mode==='new')await selectFunding(client,req.userId,d.fundingId,null);
    await client.query(`INSERT INTO accounts(id,user_id,name,bank_name,type,balance,icon,color,created_at,loan_details)
      VALUES($1,$2,$3,$4,'loan',$5,'🏦','#845EC2',$6,$7)`,[loanId,req.userId,name,bank,d.mode==='existing'?-d.opening:0,dayInstant(d.startDate),JSON.stringify(d)]);
    if(d.mode==='new')await post(client,{id:loanId+':disbursement',u:req.userId,loanId,event:'disbursement',from:loanId,to:d.fundingId,amount:d.principal,date:d.startDate});
    const {projection}=await getLoan(client,req.userId,loanId);await client.query('COMMIT');res.status(201).json(projection);
  }catch(e){await client.query('ROLLBACK');respond(res,e);}finally{client.release();}
});
router.post('/:id/repay',async(req,res)=>{
  let principal,interest,requestKey;
  const {date,fundingId,settled,payment_method=null,transaction_date=null,note=null,category_id=null,subcategory_id=null}=req.body||{};
  try{principal=amount(req.body.principal??0,true);interest=amount(req.body.interest??0,true);requestKey=key(req.userId,req.body.request_id);
    if(!validDay(date)||date>financialDay())throw Error('Select a valid payment date');
    if(transaction_date!==null&&(typeof transaction_date!=='string'||!Number.isFinite(Date.parse(transaction_date))||financialDay(new Date(transaction_date))!==date))throw Error('Select a valid transaction time');
    if(note!==null&&(typeof note!=='string'||note.length>5000))throw Error('Invalid note');
    if(category_id!==null&&(typeof category_id!=='string'||!category_id||category_id.length>200||allocationKind({type:'expense',category_id,subcategory_id})))throw Error('Select a valid expense category');
    if(subcategory_id!==null&&(!category_id||typeof subcategory_id!=='string'||subcategory_id.length>200))throw Error('Select a valid subcategory');
    if(!principal&&!interest&&settled!==true)throw Error('Enter a repayment amount');
  }catch(e){return res.status(400).json({error:e.message});}
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const {a,events,projection:p}=await getLoan(client,req.userId,req.params.id);
    if(a.loan_details.corrections?.some(c=>c.request===requestKey))throw fail('This repayment was corrected; start a new entry',409);
    const prefix='loan:'+requestKey+':';
    const previous=events.filter(e=>e.id.startsWith(prefix));
    if(previous.length||a.loan_details.settlementRequest===requestKey){
      if(previous.reduce((s,e)=>s+(e.loan_event==='principal'?Number(e.amount):0),0)!==principal||
         previous.reduce((s,e)=>s+(e.loan_event==='interest'?Number(e.amount):0),0)!==interest||
         previous.some(e=>e.account_id!==fundingId||e.payment_method!==payment_method||financialDay(new Date(e.date))!==date||(transaction_date!==null&&+new Date(e.date)!==+new Date(transaction_date))||(category_id!==null&&(e.category_id!==category_id||e.subcategory_id!==subcategory_id)))||
         (a.loan_details.settlementRequest===requestKey)!==(settled===true))throw fail('This repayment request already exists with different details',409);
      await client.query('COMMIT');return res.json(p);
    }
    if(p.status==='closed')throw fail('This loan is closed',409);
    if(date<a.loan_details.startDate)throw fail('Payment precedes the loan start');
    if(principal>p.outstanding)throw fail('Principal repayment exceeds the outstanding principal');
    if(settled===true&&roundMoney(p.outstanding-principal)!==0)throw fail('The principal must be fully repaid before closing the loan');
    if(category_id){
      const local=(await getCategoryCatalog(req.userId)).find(c=>c.id===category_id);
      if(local){if(local.type!=='expense'||subcategory_id&&!local.subs?.some(s=>s.id===subcategory_id))throw fail('Select a valid expense category and subcategory');}
      else{
        const parent=(await client.query("SELECT id FROM categories WHERE id=$1 AND user_id=$2 AND type='expense' AND parent_id IS NULL",[category_id,req.userId])).rows[0];
        if(!parent||subcategory_id&&!(await client.query('SELECT id FROM categories WHERE id=$1 AND user_id=$2 AND parent_id=$3',[subcategory_id,req.userId,category_id])).rows[0])throw fail('Select a valid expense category and subcategory');
      }
    }
    if(principal||interest)await selectFunding(client,req.userId,fundingId,payment_method);
    if(principal)await post(client,{id:prefix+'principal',u:req.userId,loanId:a.id,event:'principal',from:fundingId,to:a.id,amount:principal,date,method:payment_method,instant:transaction_date,note,categoryId:category_id,subcategoryId:subcategory_id});
    if(interest)await post(client,{id:prefix+'interest',u:req.userId,loanId:a.id,event:'interest',from:fundingId,amount:interest,date,method:payment_method,instant:transaction_date,note:principal?null:note,categoryId:category_id,subcategoryId:subcategory_id});
    if(settled===true){
      if(events.some(e=>financialDay(new Date(e.date))>date))throw fail('Closure date must be on or after the last payment');
      await client.query('UPDATE accounts SET loan_details=$1 WHERE id=$2 AND user_id=$3',[JSON.stringify({...a.loan_details,closedAt:date,settlementRequest:requestKey}),a.id,req.userId]);
    }
    const {projection}=await getLoan(client,req.userId,a.id);await client.query('COMMIT');res.status(201).json(projection);
  }catch(e){await client.query('ROLLBACK');respond(res,e);}finally{client.release();}
});
// Convert a saved expense in place; its bank debit and original identity are retained.
router.post('/:id/link-expense',async(req,res)=>{
  let principal,interest;
  const {transactionId,expected}=req.body||{};
  try{
    principal=amount(req.body.principal??0,true);interest=amount(req.body.interest??0,true);
    if(!isExpenseLinkId(transactionId)||!expected||typeof expected!=='object'||!principal&&!interest)throw Error('Select an existing expense and repayment amount');
  }catch(e){return res.status(400).json({error:e.message});}
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const {a,events,projection:p}=await getLoan(client,req.userId,req.params.id);
    const source=(await client.query('SELECT * FROM transactions WHERE id=$1 AND user_id=$2 FOR UPDATE',[transactionId,req.userId])).rows[0];
    if(!source)throw fail('Expense not found',404);
    const request=expenseLinkKey(source.id);
    if(source.loan_event){
      const group=events.filter(e=>repaymentRequest(e)===request);
      if(source.loan_account_id!==a.id||roundMoney(group.filter(e=>e.loan_event==='principal').reduce((n,e)=>n+Number(e.amount),0))!==principal||roundMoney(group.filter(e=>e.loan_event==='interest').reduce((n,e)=>n+Number(e.amount),0))!==interest)throw fail('This expense is already linked to a loan',409);
      await client.query('COMMIT');return res.json(p);
    }
    if(source.type!=='expense'||source.to_account_id||source.is_recurring||source.repeat_group_id||allocationKind(source))throw fail('Only a regular non-recurring expense can be linked to a loan');
    if(Number(source.amount)!==Number(expected.amount)||['account_id','date','payment_method','category_id','subcategory_id','note'].some(k=>String(source[k]??'')!==String(expected[k]??'')))throw fail('The expense has changed. Reload and review it before linking.',409);
    if(roundMoney(principal+interest)!==Number(source.amount))throw fail('Principal and interest must equal the existing expense');
    if(p.status==='closed')throw fail('This loan is closed',409);
    const date=financialDay(new Date(source.date));
    if(date<a.loan_details.startDate||date>financialDay())throw fail('Payment date must be within the loan tracking period');
    if(principal>p.outstanding)throw fail('Principal repayment exceeds the outstanding principal');
    await selectFunding(client,req.userId,source.account_id,null);
    // Preserve historical method, note, receipt, category, date and bookmark.
    await client.query("UPDATE transactions SET type=$1,amount=$2,to_account_id=$3,loan_account_id=$4,loan_event=$5,created_at=NOW() WHERE id=$6 AND user_id=$7",[principal?'transfer':'expense',principal||interest,principal?a.id:null,a.id,principal?'principal':'interest',source.id,req.userId]);
    if(principal&&interest)await post(client,{id:'loan:'+request+':interest',u:req.userId,loanId:a.id,event:'interest',from:source.account_id,amount:interest,date,method:source.payment_method,instant:source.date,categoryId:source.category_id,subcategoryId:source.subcategory_id});
    const {projection}=await getLoan(client,req.userId,a.id);await client.query('COMMIT');res.json(projection);
  }catch(e){await client.query('ROLLBACK');respond(res,e);}finally{client.release();}
});
// Remove both sides of the latest *mistaken* repayment together, not a bank reversal.
router.post('/:id/correct-last',async(req,res)=>{
  if(req.body?.confirm!==true||typeof req.body?.request!=='string')return res.status(400).json({error:'Confirm the repayment correction'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const {a,events,projection}=await getLoan(client,req.userId,req.params.id);
    if(a.loan_details.corrections?.some(c=>c.request===req.body.request)){await client.query('COMMIT');return res.json(projection);}
    const last=lastRepayment(events);
    if(!last||last.request!==req.body.request)throw fail('The loan history changed. Reload and review the latest repayment.',409);
    const group=events.filter(e=>['principal','interest'].includes(e.loan_event)&&repaymentRequest(e)===last.request).map(e=>e.id);
    await client.query("DELETE FROM transactions WHERE user_id=$1 AND loan_account_id=$2 AND id=ANY($3::text[]) AND loan_event IN ('principal','interest')",[req.userId,a.id,group]);
    const corrections=[...(a.loan_details.corrections||[]),{...last,correctedAt:financialDay()}];
    const updated={...a.loan_details,closedAt:null,settlementRequest:null,corrections};
    await client.query('UPDATE accounts SET loan_details=$1 WHERE id=$2 AND user_id=$3',[JSON.stringify(updated),a.id,req.userId]);
    const next=await getLoan(client,req.userId,a.id);await client.query('COMMIT');res.json(next.projection);
  }catch(e){await client.query('ROLLBACK');respond(res,e);}finally{client.release();}
});
export default router;
