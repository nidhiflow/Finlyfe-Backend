// Raw snapshot is needed: account API exposes computed balances, not opening balances.
import { pool } from '../db/index.js';
const tables = {
  categories: ['id','name','type','icon','color','parent_id'],
  accounts: ['id','name','type','balance','icon','color','parent_id','created_at'],
  transactions: ['id','type','amount','category_id','subcategory_id','account_id','to_account_id','date','note','photo','repeat_group_id','repeat_end_date','is_recurring','repeat_frequency','title','repeat_interval','repeat_day_of_month','next_due_date','repeat_end_type','repeat_occurrences_total','repeat_occurrences_current','auto_create','reminder_days_before','status','created_at'],
  budgets: ['id','category_id','amount','period','created_at'],
  goals: ['id','name','target_amount','current_amount','month','category_id','account_id','target_date','emoji','color','start_date','tracking_mode','type','linked_account','carry_forward','notes','status','created_at'],
};
const tableName = key => key === 'goals' ? 'savings_goals' : key;
export async function buildBackupData(userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const data = {version:'2.0.0', timestamp:new Date().toISOString(), owner_id:userId};
    for (const key of Object.keys(tables)) {
      const {rows} = await client.query('SELECT * FROM '+tableName(key)+' WHERE user_id = $1',[userId]);
      data[key] = rows;
    }
    const {rows} = await client.query("SELECT key,value FROM settings WHERE user_id = $1 AND key IN ('category_prefs_v1','startDayOfWeek')",[userId]);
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
export function validateBackup(data,userId) {
  assert(data?.version === '2.0.0','Legacy or invalid backup; restore disabled because original opening balances and schedules may be incomplete. Export a new backup or contact support for recovery.');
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
  for(const row of data.transactions) {
    assert(['income','expense','savings','transfer'].includes(row.type) && Number.isFinite(Number(row.amount)) && Number(row.amount)>0 && Number.isFinite(new Date(row.date).getTime()),'Invalid transaction in backup');
    assert((!row.account_id || accountIds.has(row.account_id)) && (!row.to_account_id || accountIds.has(row.to_account_id)),'Invalid transaction account in backup');
  }
  for(const row of data.accounts) assert(row.name && row.type && row.balance != null && Number.isFinite(Number(row.balance)),'Invalid account in backup');
  for(const row of data.goals) assert((!row.account_id || accountIds.has(row.account_id)) && (!row.category_id || categoryIds.has(row.category_id)),'Invalid goal reference in backup');
  assert(data.settings.every(r=>r && ['category_prefs_v1','startDayOfWeek'].includes(r.key) && typeof r.value==='string'),'Invalid settings in backup');
  parentFirst(data.accounts); parentFirst(data.categories);
}
export async function restoreBackupData(data,userId) {
  validateBackup(data,userId);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    for(const key of ['transactions','budgets','goals','categories','accounts'])
      await client.query('DELETE FROM '+tableName(key)+' WHERE user_id = $1',[userId]);
    for(const key of Object.keys(tables)) {
      const rows = ['accounts','categories'].includes(key) ? parentFirst(data[key]) : data[key];
      for(const row of rows) {
        const cols = tables[key].filter(k=>Object.hasOwn(row,k));
        await client.query('INSERT INTO '+tableName(key)+' (user_id,'+cols.join(',')+') VALUES ('+['$1',...cols.map((_,i)=>'$'+(i+2))].join(',')+')',[userId,...cols.map(k=>row[k])]);
      }
    }
    await client.query("DELETE FROM settings WHERE user_id = $1 AND key IN ('category_prefs_v1','startDayOfWeek')",[userId]);
    for(const row of data.settings) {
      // Mark restored category preferences newer than stale local copies.
      let value=row.value;
      if(row.key==='category_prefs_v1') { const parsed=JSON.parse(value); value=JSON.stringify({...parsed,updatedAt:Date.now()}); }
      await client.query('INSERT INTO settings(user_id,key,value) VALUES ($1,$2,$3)',[userId,row.key,value]);
    }
    await client.query('COMMIT');
  } catch(err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
