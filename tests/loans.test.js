import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loanDetails,loanProjection,dayInstant} from '../services/loanTracking.js';
test('simple daily reducing-principal interest is a separate estimate',()=>{
  const details=loanDetails({principal:300000,mode:'new',annualRate:10,startDate:'2025-01-01',dueDate:'2026-01-01',fundingId:'bank'},'2026-01-01');
  const account={id:'loan',loan_details:details};
  const base={loan_account_id:'loan',date:dayInstant('2025-07-01'),created_at:'2025-07-01T00:00:00Z'};
  const events=[{...base,id:'loan:a:principal',loan_event:'principal',amount:100000},{...base,id:'loan:a:interest',loan_event:'interest',amount:5000}];
  const result=loanProjection(account,events,'2026-01-01');
  assert.equal(result.outstanding,200000);assert.equal(result.interestPaid,5000);
  assert.equal(result.estimatedInterest,19958.90); // 181 days at 300k, 184 at 200k, less actual interest paid
  assert.equal(result.status,'due_soon');
  assert.equal(loanProjection(account,[],'2026-01-01').estimatedInterest,30000);
});
test('invalid rate, dates, amount and reference cannot become loan metadata',()=>{
  const base={principal:500000,mode:'new',annualRate:9.7,startDate:'2025-01-01',fundingId:'bank',reference:'8008'};
  for(const override of [{principal:-1},{principal:0},{annualRate:-1},{annualRate:101},{reference:'1234567890'},{startDate:'2025-02-30'},{dueDate:'2024-01-01'}])assert.throws(()=>loanDetails({...base,...override},'2026-01-01'));
});
test('already-recorded loans preserve their original received date without accruing before tracking begins',()=>{
  const base={principal:500000,opening:400000,mode:'existing',annualRate:9.7,receivedDate:'2025-01-01',startDate:'2026-01-01',dueDate:'2025-12-31'};
  const d=loanDetails(base,'2026-01-01');
  assert.equal(d.receivedDate,'2025-01-01');
  const result=loanProjection({id:'loan',loan_details:d},[],'2026-01-01');
  assert.equal(result.outstanding,400000);assert.equal(result.estimatedInterest,0);assert.equal(result.status,'overdue');
  assert.throws(()=>loanDetails({...base,receivedDate:'2026-01-02'},'2026-01-01'));
  assert.throws(()=>loanDetails({...base,mode:'new'},'2026-01-01'));
  assert.throws(()=>loanDetails({...base,dueDate:'2024-12-31'},'2026-01-01'));
});
test('year boundaries and maturity never reset open principal or accrued interest',()=>{
  const d=loanDetails({principal:300000,mode:'new',annualRate:10,startDate:'2025-01-01',dueDate:'2026-01-01',fundingId:'bank'},'2026-01-01');
  const account={id:'loan',name:'Gold Loan',loan_details:d};
  const events=[{id:'repay:principal',loan_account_id:'loan',loan_event:'principal',amount:100000,date:dayInstant('2025-07-01')}];
  const december=loanProjection(account,events,'2025-12-31');
  const january=loanProjection(account,events,'2026-01-01');
  const nextYear=loanProjection(account,events,'2027-01-01');
  for(const l of [december,january,nextYear]){assert.equal(l.outstanding,200000);assert.notEqual(l.status,'closed');}
  assert.ok(january.estimatedInterest>december.estimatedInterest);
  assert.equal(Math.round((nextYear.estimatedInterest-january.estimatedInterest)*100),2000000);
  assert.equal(nextYear.status,'overdue');
  const settledEvents=[...events,{id:'final:principal',loan_account_id:'loan',loan_event:'principal',amount:200000,date:dayInstant('2026-01-01')}];
  const pending=loanProjection(account,settledEvents,'2027-01-01');
  assert.equal(pending.outstanding,0);assert.equal(pending.status,'settlement_due');assert.ok(pending.estimatedInterest>0);
  const closed=loanProjection({...account,loan_details:{...d,closedAt:'2026-01-01'}},settledEvents,'2027-01-01');
  assert.equal(closed.status,'closed');assert.equal(closed.estimatedInterest,null);
});
