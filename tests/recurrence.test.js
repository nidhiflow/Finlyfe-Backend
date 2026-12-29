import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNextDue, isOccurrenceAllowed, nextAfterPause, validateSchedule } from '../services/recurrence.js';
import { validateTransaction } from '../services/transactionValidation.js';
const iso = (d) => d.toISOString().slice(0,10);
test('monthly recurrence clamps to February and returns to original day', () => {
  const start = '2026-01-31T10:00:00Z';
  const feb = computeNextDue(start, 'monthly');
  assert.equal(iso(feb), '2026-02-28');
  assert.equal(iso(computeNextDue(feb, 'monthly', 1, start)), '2026-03-31');
});
test('all supported frequencies advance their expected dates', () => {
  const start = '2026-01-30T10:00:00Z';
  const expected = {daily:'2026-01-31',weekdays:'2026-02-02',weekend:'2026-01-31',weekly:'2026-02-06',biweekly:'2026-02-13',four_weeks:'2026-02-27',monthly:'2026-02-28',end_of_month:'2026-02-28',bimonthly:'2026-03-30',quarterly:'2026-04-30',four_months:'2026-05-30',six_months:'2026-07-30',yearly:'2027-01-30'};
  for (const [frequency,date] of Object.entries(expected)) assert.equal(iso(computeNextDue(start,frequency)),date,frequency);
});
test('leap year schedule and custom interval', () => {
  assert.equal(iso(computeNextDue('2024-02-29T10:00:00Z','yearly')),'2025-02-28');
  assert.equal(iso(computeNextDue('2026-01-31T10:00:00Z','monthly',2)),'2026-03-31');
  assert.throws(()=>computeNextDue('2026-01-31','nope'));
  assert.throws(()=>computeNextDue('2026-01-31','monthly',0));
});
test('end date inclusive, count includes original', () => {
  assert.equal(isOccurrenceAllowed({repeat_end_type:'date',repeat_end_date:'2026-03-31T10:00:00Z'},'2026-03-31T10:00:00Z'),true);
  assert.equal(isOccurrenceAllowed({repeat_end_type:'on_date',repeat_end_date:'2026-03-31'},'2026-04-01'),false);
  assert.equal(isOccurrenceAllowed({repeat_end_type:'after_n',repeat_occurrences_total:3},'2026-04-01',1),true);
  assert.equal(isOccurrenceAllowed({repeat_end_type:'after_n',repeat_occurrences_total:3},'2026-04-01',2),false);
  assert.throws(()=>validateSchedule({is_recurring:true,date:'2026-01-31',repeat_frequency:'monthly',repeat_end_type:'on_date'}));
});
test('resume skips missed dates and preserves day anchor', () => {
  assert.equal(iso(nextAfterPause({date:'2026-01-31',next_due_date:'2026-02-28',repeat_frequency:'monthly'},new Date('2026-04-01'))),'2026-04-30');
});
test('reject invalid financial entry amounts, missing accounts, same-account transfer', () => {
  const expense={type:'expense',amount:12.35,date:'2026-01-01',account_id:'a',category_id:'food'};
  assert.doesNotThrow(()=>validateTransaction(expense));
  for(const amount of [-1,0,NaN,Infinity,1.001]) assert.throws(()=>validateTransaction({...expense,amount}));
  assert.throws(()=>validateTransaction({...expense,account_id:null}));
  assert.throws(()=>validateTransaction({...expense,type:'transfer',to_account_id:'a'}));
});
