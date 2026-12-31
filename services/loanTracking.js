import {createHash} from 'node:crypto';
import {validDay,FINANCIAL_TIME_ZONE} from './financialCalendar.js';
export const roundMoney=n=>Math.round(n*100)/100;
export const financialDay=(date=new Date())=>new Intl.DateTimeFormat('en-CA',{timeZone:FINANCIAL_TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
export const daysBetween=(a,b)=>Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/86400000);
export const dayInstant=d=>new Date(d+'T00:00:00+05:30').toISOString();
export function amount(value,allowZero=false){
  if(!['string','number'].includes(typeof value)||String(value).trim()===''||!/^\d+(\.\d{1,2})?$/.test(String(value)))throw Error('Enter a valid rupee amount (up to two decimal places)');
  const n=Number(value);
  if(!Number.isFinite(n)||n>1e10||n<0||(!allowZero&&n===0))throw Error('Invalid rupee amount');
  return n;
}
export const fundingAccount=a=>a&&!a.loan_details&&!['loan','liability','credit','wallet','upi','digital','upi/wallet','upi / wallet','upi / digital'].includes(String(a.type).toLowerCase());
export function loanDetails(input,today=financialDay()){
  if(!input||typeof input!=='object')throw Error('Loan details are required');
  const principal=amount(input.principal);
  const mode=input.mode;
  if(!['new','existing'].includes(mode))throw Error('Choose whether the loan has already been received');
  const opening=mode==='new'?principal:amount(input.opening,true);
  if(opening>principal)throw Error('Opening principal cannot exceed the original loan');
  const annualRate=input.annualRate==null||input.annualRate===''?null:amount(input.annualRate,true);
  if(annualRate!==null&&annualRate>100)throw Error('Annual interest rate must be between 0 and 100%');
  const {startDate,dueDate}=input;
  const receivedDate=input.receivedDate??startDate;
  if(!validDay(startDate)||startDate>today)throw Error('Select today or an earlier loan tracking date');
  if(!validDay(receivedDate)||receivedDate>startDate||(mode==='new'&&receivedDate!==startDate))throw Error('Loan received date must be on or before tracking start');
  if(dueDate!=null&&dueDate!==''&&(!validDay(dueDate)||dueDate<receivedDate))throw Error('Maturity must be on or after the received date');
  const reference=String(input.reference??'').trim();
  if(reference&&!/^[A-Za-z0-9]{1,4}$/.test(reference))throw Error('Enter only the last four characters of the loan reference');
  const kind=input.kind??'Other';
  if(!['Gold','Home','Car','Personal','Education','Business','Other'].includes(kind))throw Error('Select a loan type');
  return {principal,opening,mode,annualRate,receivedDate,startDate,dueDate:dueDate||null,reference,kind,closedAt:null,fundingId:mode==='new'?input.fundingId:null};
}
// A linked legacy expense retains its original transaction ID (and bookmarks).
export const isExpenseLinkId=id=>typeof id==='string'&&/^(?:manual:[a-f0-9]{64}|[a-f0-9]{64}:\d+|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(id);
export const expenseLinkKey=id=>createHash('sha256').update('expense-link:'+id).digest('hex');
export const repaymentRequest=e=>e.id.startsWith('loan:')?e.id.split(':')[1]:expenseLinkKey(e.id);
export function lastRepayment(events){
  const candidates=events.filter(e=>['principal','interest'].includes(e.loan_event)).sort((a,b)=>+new Date(b.created_at)-+new Date(a.created_at)||b.id.localeCompare(a.id));
  const first=candidates[0];if(!first)return null;
  const request=repaymentRequest(first),group=candidates.filter(e=>repaymentRequest(e)===request);
  return {request,date:financialDay(new Date(first.date)),principal:group.reduce((s,e)=>s+(e.loan_event==='principal'?Number(e.amount):0),0),interest:group.reduce((s,e)=>s+(e.loan_event==='interest'?Number(e.amount):0),0)};
}
export function loanProjection(account,events,today=financialDay()){
  const d=account.loan_details;
  let outstanding=d.opening, principalPaid=roundMoney(d.principal-d.opening), interestPaid=0, accrued=0,last=d.startDate;
  const relevant=events.filter(e=>e.loan_account_id===account.id).sort((a,b)=>String(a.date).localeCompare(String(b.date))||a.id.localeCompare(b.id));
  for(const e of relevant){
    if(e.loan_event==='disbursement')continue;
    const day=financialDay(new Date(e.date));
    if(day>today)continue;
    if(day<last)throw Error('Loan ledger contains an invalid date');
    if(d.annualRate!==null)accrued+=outstanding*d.annualRate/100*daysBetween(last,day)/365;
    last=day;
    if(e.loan_event==='principal'){outstanding=roundMoney(outstanding-Number(e.amount));principalPaid=roundMoney(principalPaid+Number(e.amount));}
    else if(e.loan_event==='interest')interestPaid=roundMoney(interestPaid+Number(e.amount));
    if(outstanding<0)throw Error('Loan principal exceeds outstanding amount');
  }
  if(d.annualRate!==null)accrued+=outstanding*d.annualRate/100*Math.max(0,daysBetween(last,today))/365;
  const closed=Boolean(d.closedAt&&outstanding===0);
  return {id:account.id,name:account.name,bankName:account.bank_name, ...d,principalPaid,outstanding,interestPaid,
    estimatedInterest:d.annualRate===null||closed?null:roundMoney(Math.max(0,accrued-interestPaid)),
    status:closed?'closed':outstanding===0?'settlement_due':d.dueDate&&d.dueDate<today?'overdue':d.dueDate&&daysBetween(today,d.dueDate)<=30?'due_soon':'active',
    lastRepayment:lastRepayment(relevant),history:relevant.map(e=>({id:e.id,date:e.date,event:e.loan_event,amount:Number(e.amount),accountId:e.account_id,toAccountId:e.to_account_id,paymentMethod:e.payment_method}))};
}
// Backup imports must preserve the same loan invariants as the online API.
export function validateLoanSnapshot(accounts,transactions){
  const byId=new Map(accounts.map(a=>[a.id,a]));
  const managed=accounts.filter(a=>a.loan_details!=null);
  for(const a of managed){
    if(a.type!=='loan')throw Error('Invalid tracked loan account');
    const d=loanDetails(a.loan_details);
    const details=a.loan_details;
    if(details.corrections!=null&&(!Array.isArray(details.corrections)||details.corrections.some(c=>!c||typeof c.request!=='string'||!/^([a-f0-9]{64})$/.test(c.request)||!validDay(c.correctedAt))))throw Error('Invalid loan correction history');
    for(const key of Object.keys(d))if(key!=='closedAt'&&!(key==='receivedDate'&&details[key]==null)&&details[key]!==d[key])throw Error('Invalid loan details in backup');
    if(Number(a.balance)!==(d.mode==='existing'?-d.opening:0))throw Error('Loan opening balance does not match details');
    const events=transactions.filter(t=>t.loan_account_id===a.id);
    const disb=events.filter(t=>t.loan_event==='disbursement');
    if(d.mode==='new'?(disb.length!==1||Number(disb[0].amount)!==d.principal||disb[0].to_account_id!==d.fundingId||financialDay(new Date(disb[0].date))!==d.startDate):disb.length!==0)throw Error('Loan funding is incomplete');
    const projected=loanProjection(a,events);
    if(details.closedAt!=null&&(!validDay(details.closedAt)||details.closedAt<d.startDate||details.closedAt>financialDay()||projected.outstanding!==0))throw Error('Loan closure is inconsistent');
  }
  for(const t of transactions){
    const from=byId.get(t.account_id),to=byId.get(t.to_account_id),loan=byId.get(t.loan_account_id);
    if(t.loan_event!=null||t.loan_account_id!=null){
      if(!loan?.loan_details||!['disbursement','principal','interest'].includes(t.loan_event)||t.is_recurring||(!t.id.startsWith('loan:')&&!(t.loan_event!=='disbursement'&&isExpenseLinkId(t.id)))||financialDay(new Date(t.date))<loan.loan_details.startDate||financialDay(new Date(t.date))>financialDay())throw Error('Invalid loan transaction');
      const valid=t.loan_event==='disbursement'?t.type==='transfer'&&t.account_id===loan.id&&fundingAccount(to):
        t.loan_event==='principal'?t.type==='transfer'&&t.to_account_id===loan.id&&fundingAccount(from):
        t.type==='expense'&&fundingAccount(from)&&!t.to_account_id;
      if(!valid)throw Error('Invalid loan ledger entry');
    }else if(from?.loan_details||to?.loan_details)throw Error('Unmanaged transaction references a tracked loan');
  }
}
