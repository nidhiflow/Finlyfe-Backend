import {getEntitlement} from './tier.js';
// Raw snapshot is needed: account API exposes computed balances, not opening balances.
import { pool } from '../db/index.js';
import { validPaymentMethod, validPaymentModes, isLegacyDigitalAccount } from './paymentMethods.js';
import { validMonthlyBalanceSetting } from './monthlyBalance.js';
import { validateSchedule } from './recurrence.js';
import {validateLoanSnapshot} from './loanTracking.js';
const tables = {
  categories: ['id','name','type','icon','color','parent_id'],
  accounts: ['id','name','type','balance','icon','color','parent_id','created_at','bank_name','payment_modes','loan_details'],
  transactions: ['id','type','amount','category_id','subcategory_id','account_id','to_account_id','date','note','photo','repeat_group_id','repeat_end_date','is_recurring','repeat_frequency','title','repeat_interval','repeat_day_of_month','next_due_date','repeat_end_type','repeat_occurrences_total','repeat_occurrences_current','auto_create','reminder_days_before','status','created_at','payment_method','loan_account_id','loan_event'],
  budgets: ['id','category_id','amount','period','created_at'],
  goals: ['id','name','target_amount','current_amount','month','category_id','account_id','target_date','emoji','color','start_date','tracking_mode','type','linked_account','carry_forward','notes','status','created_at'],
  goal_contributions: ['id','goal_id','amount','note','account_id','account_name','date'],
};
const tableName = key => key === 'goals' ? 'savings_goals' : key;
export async function buildBackupData(userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const data = {version:'3.0.0', timestamp:new Date().toISOString(), owner_id:userId,monthly_balance_preferences:true};
    for (const key of Object.keys(tables)) {
      const {rows} = await client.query('SELECT * FROM '+tableName(key)+' WHERE user_id = $1',[userId]);
      data[key] = rows;
    }
    const {rows} = await client.query("SELECT key,value FROM settings WHERE user_id = $1 AND (key IN ('category_prefs_v1','startDayOfWeek') OR key ~ '^month_balance(_auto)?:')",[userId]);
    data.settings = rows;
    await client.query('COMMIT');
    return data;
  } catch(err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
function assert(condition,message) { if(!condition) throw new Error(message); }
function parentFirst(rows) {
  const pending = [...rows], ordered = [], done = new Set();
  while(pending.length) {
    const i = pending.findIndex(r=>!r.parent_id || done.has(r.parent_id));
    assert(i >= 0,'Backup includes invalid parent references');
    const [row] = pending.splice(i,1); ordered.push(row); done.add(row.id);
  }
  return ordered;
}
// v2 used raw opening balances; v1 manual exports used the *calculated* account
// balance. Recovery is explicit and previewed rather than guessing a balance mode.
export function prepareBackup(input,userId,legacyMode){
  if(!input||typeof input!=='object')throw Error('Invalid Finly backup');
  const warnings=[];
  let data=structuredClone(input);
  delete data.preserveExistingSettings;
  // An older backup did not capture carry-forward settings. Do not reset them.
  data.monthly_balance_preferences=data.monthly_balance_preferences===true;
  if(data.version==='2.0.0'){
    data.version='3.0.0';data.goal_contributions=[];
    warnings.push('Version 2 does not include savings contribution history.');
  } else if(data.version==='1.0.0'){
    assert(['opening','computed'].includes(legacyMode),'Legacy backup: choose opening balances (automatic export) or calculated balances (manual export) before preview.');
    assert(['accounts','transactions','categories','goals'].every(k=>Array.isArray(data[k])),'Legacy backup is missing required records');
    const ownerRows=[...data.accounts,...data.transactions,...data.categories,...data.goals];
    assert(ownerRows.length>0&&ownerRows.every(r=>r?.user_id===userId),'Cannot verify ownership of this legacy backup');
    const rawBudgets=Array.isArray(data.budgets)?data.budgets:data.budgets?.categories;
    assert(Array.isArray(rawBudgets),'Legacy budget data is incomplete');
    data.budgets=rawBudgets.map(b=>({...b,user_id:b.user_id||userId,created_at:b.created_at||data.timestamp||new Date().toISOString()}));
    if(legacyMode==='computed'){
      // The original account API omitted savings/investment outflows. Reverse
      // that legacy calculation; review the recovered opening-balance totals.
      const delta=new Map();const add=(id,v)=>{if(id)delta.set(id,(delta.get(id)||0)+v);};
      for(const t of data.transactions){
        const amount=Number(t.amount);assert(Number.isFinite(amount)&&amount>0,'Invalid legacy transaction amount');
        if(t.type==='income')add(t.account_id,amount);
        else if(t.type==='expense')add(t.account_id,-amount);
        else if(t.type==='transfer'){add(t.account_id,-amount);add(t.to_account_id,amount);}
      }
      data.accounts=data.accounts.map(a=>({...a,balance:Math.round((Number(a.balance)-(delta.get(a.id)||0))*100)/100}));
      warnings.push('Recovered opening balances by reversing the old calculated-balance algorithm. Verify these totals against your original records.');
    }
    let paused=0;
    for(const t of data.transactions){
      if(t.is_recurring){
        try{validateSchedule(t);if(!t.next_due_date||!Number.isFinite(+new Date(t.next_due_date)))throw Error('Missing due date');}
        catch{t.status='paused';t.next_due_date=null;paused++;}
      }
    }
    if(paused)warnings.push(paused+' incomplete recurring schedules will be paused for review.');
    data.owner_id=userId;data.version='3.0.0';data.goal_contributions=[];data.settings=[];
    data.preserveExistingSettings=true;
    warnings.push('Legacy backups did not include synced category preferences or goal contribution history. Existing preferences are preserved.');
  }
  assert(data.version==='3.0.0','Unsupported backup version');
  validateBackup(data,userId);
  return {data,warnings,summary:{version:input.version,accounts:data.accounts.length,transactions:data.transactions.length,categories:data.categories.length,budgets:data.budgets.length,goals:data.goals.length,contributions:data.goal_contributions.length,openingBalanceTotal:data.accounts.reduce((sum,a)=>sum+Number(a.balance),0)}};
}

export function validateBackup(data,userId) {
  assert(data?.version === '3.0.0','Invalid backup version');
  assert(data.owner_id === userId,'Backup belongs to a different account');
  for (const key of Object.keys(tables)) {
    assert(Array.isArray(data[key]),'Backup missing '+key);
    const ids = new Set();
    for(const row of data[key]) {
      assert(row && typeof row.id==='string' && row.id && !ids.has(row.id) && row.user_id===userId,'Invalid or duplicate '+key+' record');
      ids.add(row.id);
    }
  }
  assert(Array.isArray(data.settings),'Backup missing settings');
  const accountIds = new Set(data.accounts.map(x=>x.id));
  const categoryIds = new Set(data.categories.map(x=>x.id));
  const goalIds=new Set(data.goals.map(x=>x.id));
  for(const row of data.transactions) {
    assert(['income','expense','savings','transfer'].includes(row.type) && Number.isFinite(Number(row.amount)) && Number(row.amount)>0 && Number.isFinite(new Date(row.date).getTime()),'Invalid transaction in backup');
    assert(validPaymentMethod(row.payment_method),'Invalid payment method in backup');
    assert((!row.account_id || accountIds.has(row.account_id)) && (!row.to_account_id || accountIds.has(row.to_account_id)),'Invalid transaction account in backup');
  }
  for(const row of data.accounts) assert(row.name && row.type && row.balance != null && Number.isFinite(Number(row.balance)) && validPaymentModes(row.payment_modes) && (row.bank_name==null || (typeof row.bank_name==='string'&&row.bank_name.length<=120)),'Invalid account in backup');
  for(const row of data.goals) assert((!row.account_id || accountIds.has(row.account_id)) && (!row.category_id || categoryIds.has(row.category_id)),'Invalid goal reference in backup');
  for(const row of data.goal_contributions)assert(goalIds.has(row.goal_id)&&(!row.account_id||accountIds.has(row.account_id))&&Number(row.amount)>0&&Number.isFinite(Number(row.amount))&&Number.isFinite(+new Date(row.date)),'Invalid goal contribution');
  validateLoanSnapshot(data.accounts,data.transactions);
  assert(data.settings.every(r=>r&&typeof r.value==='string'&&(['category_prefs_v1','startDayOfWeek'].includes(r.key)||validMonthlyBalanceSetting(r.key,r.value))),'Invalid settings in backup');
  assert(new Set(data.settings.map(r=>r.key)).size===data.settings.length,'Duplicate settings in backup');
  parentFirst(data.accounts); parentFirst(data.categories);
}
export async function restoreBackupData(data,userId) {
  validateBackup(data,userId);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
    const entitlement=await getEntitlement(userId,client);
    if(!entitlement?.premium){
      const current=(await client.query('SELECT id,type FROM accounts WHERE user_id=$1',[userId])).rows.filter(a=>!isLegacyDigitalAccount(a.type));
      const incoming=data.accounts.filter(a=>!isLegacyDigitalAccount(a.type));
      if(incoming.length>1&&incoming.some(a=>!current.some(c=>c.id===a.id)))throw Object.assign(Error('Restoring new additional accounts requires Premium; existing historical accounts are retained.'),{code:'PREMIUM_REQUIRED'});
    }
    for(const key of ['goal_contributions','transactions','budgets','goals','categories','accounts'])
      await client.query('DELETE FROM '+tableName(key)+' WHERE user_id = $1',[userId]);
    for(const key of Object.keys(tables)) {
      const rows = ['accounts','categories'].includes(key) ? parentFirst(data[key]) : data[key];
      for(const row of rows) {
        const cols = tables[key].filter(k=>Object.hasOwn(row,k));
        await client.query('INSERT INTO '+tableName(key)+' (user_id,'+cols.join(',')+') VALUES ('+['$1',...cols.map((_,i)=>'$'+(i+2))].join(',')+')',[userId,...cols.map(k=>row[k])]);
      }
    }
    if(!data.preserveExistingSettings) await client.query("DELETE FROM settings WHERE user_id = $1 AND key IN ('category_prefs_v1','startDayOfWeek')",[userId]);
    if(data.monthly_balance_preferences)await client.query("DELETE FROM settings WHERE user_id=$1 AND (key ~ '^month_balance(_auto)?:')",[userId]);
    for(const row of data.settings) {
      // Mark restored category preferences newer than stale local copies.
      let value=row.value;
      if(row.key==='category_prefs_v1') { const parsed=JSON.parse(value); value=JSON.stringify({...parsed,updatedAt:Date.now()}); }
      await client.query('INSERT INTO settings(user_id,key,value) VALUES ($1,$2,$3) ON CONFLICT(user_id,key) DO UPDATE SET value=EXCLUDED.value',[userId,row.key,value]);
    }
    await client.query('COMMIT');
  } catch(err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
