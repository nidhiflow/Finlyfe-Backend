import {query, pool} from '../db/index.js';
import {currentFinancialMonth,shiftMonth,monthBounds,validMonth,FINANCIAL_TIME_ZONE} from './financialCalendar.js';

export const MONTH_BALANCE_KEY='month_balance:';
export const MONTH_AUTO_KEY='month_balance_auto:';
export function isMonthlyBalanceKey(key) {
  return typeof key==='string'&&(key.startsWith(MONTH_BALANCE_KEY)||key.startsWith(MONTH_AUTO_KEY));
}
export function validMonthlyBalanceSetting(key,value) {
  if(!isMonthlyBalanceKey(key))return false;
  const prefix=key.startsWith(MONTH_AUTO_KEY)?MONTH_AUTO_KEY:MONTH_BALANCE_KEY;
  return validMonth(key.slice(prefix.length))&&(value==='true'||value==='false');
}
const money = n => Math.round((Number(n)||0)*100)/100;
export function resolveCarryForward(rows,month) {
  const override=rows.find(r=>r.key===MONTH_BALANCE_KEY+month&&validMonthlyBalanceSetting(r.key,r.value));
  if(override)return {enabled:override.value==='true',source:'month'};
  const rule=rows.filter(r=>r.key.startsWith(MONTH_AUTO_KEY)&&validMonthlyBalanceSetting(r.key,r.value)&&r.key.slice(MONTH_AUTO_KEY.length)<=month)
    .sort((a,b)=>b.key.localeCompare(a.key))[0];
  return {enabled:rule?.value==='true',source:rule?'automatic':'default'};
}
export async function saveMonthlyBalanceChoice(userId,{month,enabled,scope='month'}) {
  if(!validMonth(month)||typeof enabled!=='boolean'||!['month','future'].includes(scope))throw new RangeError('Invalid carry-forward choice');
  const current=currentFinancialMonth();
  if(scope==='future'&&month!==current)throw new RangeError('Automatic carry-forward can be set from the current month only');
  const key=scope==='future'?MONTH_AUTO_KEY+shiftMonth(current,1):MONTH_BALANCE_KEY+month;
  await query(`INSERT INTO settings(user_id,key,value) VALUES($1,$2,$3)
     ON CONFLICT(user_id,key) DO UPDATE SET value=EXCLUDED.value`,[userId,key,String(enabled)]);
}
export async function getMonthlyBalance(userId,month) {
  const {start,end}=monthBounds(month);
  const current=currentFinancialMonth(),next=shiftMonth(current,1);
  const client=await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const prefs=await client.query("SELECT key,value FROM settings WHERE user_id=$1 AND (key ~ '^month_balance(_auto)?:')",[userId]);
    const choice=resolveCarryForward(prefs.rows,month);
    // Automatic preference deliberately ignores an explicit future month override.
    const automatic=resolveCarryForward(prefs.rows.filter(r=>r.key.startsWith(MONTH_AUTO_KEY)),next).enabled;
    const totals=(await client.query(`SELECT
      COALESCE(SUM(t.amount) FILTER(WHERE t.type='income'),0) AS income,
      COALESCE(SUM(t.amount) FILTER(WHERE t.type='expense' AND NOT (
        LOWER(COALESCE(t.category_id,'')) LIKE '%saving%' OR LOWER(COALESCE(t.category_id,'')) LIKE '%invest%' OR
        LOWER(COALESCE(c.name,'')) LIKE '%saving%' OR LOWER(COALESCE(c.name,'')) LIKE '%invest%' OR
        LOWER(COALESCE(t.note,'')) LIKE '%saving%' OR LOWER(COALESCE(t.note,'')) LIKE '%invest%')),0) AS expense,
      COALESCE(SUM(t.amount) FILTER(WHERE t.type='savings' OR (t.type='expense' AND (
        LOWER(COALESCE(t.category_id,'')) LIKE '%saving%' OR LOWER(COALESCE(t.category_id,'')) LIKE '%invest%' OR
        LOWER(COALESCE(c.name,'')) LIKE '%saving%' OR LOWER(COALESCE(c.name,'')) LIKE '%invest%' OR
        LOWER(COALESCE(t.note,'')) LIKE '%saving%' OR LOWER(COALESCE(t.note,'')) LIKE '%invest%'))),0) AS savings
      FROM transactions t LEFT JOIN categories c ON c.id=t.category_id AND c.user_id=t.user_id
      WHERE t.user_id=$1 AND t.date::timestamptz>=$2::timestamptz AND t.date::timestamptz<$3::timestamptz`,[userId,start,end])).rows[0];
    const rows=(await client.query(`WITH tx AS (
       SELECT t.account_id,t.to_account_id,t.type,t.amount,t.date::timestamptz AS at
       FROM transactions t WHERE t.user_id=$1 AND t.date::timestamptz<$3::timestamptz
    ), movements AS (
       SELECT account_id,at,CASE WHEN type='income' THEN amount ELSE -amount END AS delta
       FROM tx WHERE account_id IS NOT NULL AND type IN ('income','expense','savings','transfer')
       UNION ALL SELECT to_account_id,at,amount FROM tx WHERE type='transfer' AND to_account_id IS NOT NULL
    ), changes AS (
       SELECT account_id,MIN(at) AS first_activity,
       COALESCE(SUM(delta) FILTER(WHERE at<$2::timestamptz),0) AS before_month,
       COALESCE(SUM(delta) FILTER(WHERE at>=$2::timestamptz),0) AS during_month
       FROM movements GROUP BY account_id
    ), account_dates AS (
       SELECT a.id,a.name,a.type,COALESCE(a.balance,0) AS seed,
       COALESCE(LEAST(a.created_at AT TIME ZONE 'UTC',c.first_activity),'-infinity'::timestamptz) AS effective_at,
       COALESCE(c.before_month,0) AS prior_delta,COALESCE(c.during_month,0) AS month_delta
       FROM accounts a LEFT JOIN changes c ON c.account_id=a.id WHERE a.user_id=$1
    )
    SELECT id,name,type,
       CASE WHEN effective_at<$2::timestamptz THEN seed+prior_delta ELSE prior_delta END AS opening,
       CASE WHEN effective_at>=$2::timestamptz THEN seed ELSE 0 END AS new_opening,
       month_delta AS movement,
       seed+prior_delta+month_delta AS closing
    FROM account_dates WHERE effective_at<$3::timestamptz ORDER BY name,id`,[userId,start,end])).rows;
    const accounts=rows.map(a=>{
      const opening=money(a.opening),newOpening=money(a.new_opening),closing=money(a.closing);
      return {id:a.id,name:a.name,type:a.type,opening,newOpening,movement:money(closing-opening-newOpening),closing};
    });
    const sum=key=>accounts.reduce((s,a)=>s+Math.round(a[key]*100),0)/100;
    const income=money(totals.income),expense=money(totals.expense),savings=money(totals.savings),net=money(income-expense-savings);
    const opening=sum('opening'),newOpening=sum('newOpening'),movement=sum('movement'),closing=sum('closing');
    await client.query('COMMIT');
    return {month,calendar:FINANCIAL_TIME_ZONE,...choice,canSetAutomatic:month===current,automatic,nextMonth:next,
      income,expense,savings,balance:net,opening,newOpening,movement,closing,
      unallocatedDifference:money(net-movement),displayBalance:choice.enabled?closing:net,accounts};
  }catch(err){await client.query('ROLLBACK');throw err;}finally{client.release();}
}
