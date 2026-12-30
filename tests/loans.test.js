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
