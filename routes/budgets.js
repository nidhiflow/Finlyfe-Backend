import express from 'express';
import { randomUUID } from 'node:crypto';
import { query, pool } from '../db/index.js';
import { authenticateToken } from '../middleware/auth.js';
import { getCategoryCatalog } from '../services/categoryCatalog.js';
const router = express.Router();
router.use(authenticateToken);
const validMonth = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const validAmount = value => value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value)) && Number(value)>0 && Number(value)<=1e12 && Math.abs(Number(value)*100-Math.round(Number(value)*100))<1e-4;
async function validateCategory(userId,id) {
  if (typeof id !== 'string' || !id) return false;
  if ((await getCategoryCatalog(userId)).some(x=>x.id===id && x.type==='expense')) return true;
  const {rows}=await query("SELECT id FROM categories WHERE user_id=$1 AND id=$2 AND type='expense' AND parent_id IS NULL",[userId,id]);
  return rows.length>0;
}
router.get('/', async (req,res)=>{
  const {month,startDate,endDate}=req.query;
  if(month && !validMonth(month)) return res.status(400).json({error:'Invalid month'});
  try {
    // Prefer month-specific limits over old generic monthly limits; show only the
    // latest definition for each category and period without deleting legacy rows.
    const {rows}=await query(`SELECT DISTINCT ON (category_id,${month?'user_id':'period'})
      id,category_id,amount,period,created_at FROM budgets WHERE user_id=$1
      AND ($2::text IS NULL OR period=$2 OR period='monthly' OR period IS NULL)
      ORDER BY category_id,${month?'user_id':'period'},(period=$2) DESC NULLS LAST,created_at DESC NULLS LAST,id DESC`,[req.userId,month||null]);
    let spend=new Map();
    if(month) {
      const first=new Date(month+'-01T00:00:00.000Z');
      const next=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,1));
      const from=startDate?new Date(startDate):first,to=endDate?new Date(endDate):next;
      if(!Number.isFinite(+from)||!Number.isFinite(+to)||to<=from||to-from>32*86400000||
        Math.abs(from-first)>86400000||Math.abs(to-next)>86400000) return res.status(400).json({error:'Invalid month date range'});
      const s=await query(`SELECT category_id,SUM(amount) AS spent FROM transactions
        WHERE user_id=$1 AND type IN ('expense','savings') AND date::timestamptz >= $2::timestamptz
        AND date::timestamptz < $3::timestamptz GROUP BY category_id`,[req.userId,from.toISOString(),to.toISOString()]);
      spend=new Map(s.rows.map(x=>[x.category_id,Number(x.spent)]));
    }
    res.json({categories:rows.map(r=>({...r,spent:spend.get(r.category_id)||0}))});
  } catch(err){console.error('Get budgets:',err.message);res.status(500).json({error:'Could not load budgets'});}
});
router.post('/',async(req,res)=>{
  const data=Array.isArray(req.body)?req.body:[req.body];
  if(!data.length||data.length>100)return res.status(400).json({error:'Invalid budget list'});
  for(const b of data) if(!b||!validMonth(b.month)||!validAmount(b.amount)||!(await validateCategory(req.userId,b.category_id)))
    return res.status(400).json({error:'Select an expense category, valid month and positive amount'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    for(const b of data){
      const {rows}=await client.query('SELECT id FROM budgets WHERE user_id=$1 AND category_id=$2 AND period=$3 ORDER BY created_at DESC NULLS LAST,id DESC LIMIT 1',[req.userId,b.category_id,b.month]);
      if(rows[0]) await client.query('UPDATE budgets SET amount=$1 WHERE id=$2 AND user_id=$3',[Number(b.amount),rows[0].id,req.userId]);
      else await client.query('INSERT INTO budgets(id,user_id,category_id,amount,period) VALUES($1,$2,$3,$4,$5)',[randomUUID(),req.userId,b.category_id,Number(b.amount),b.month]);
    }
    await client.query('COMMIT');res.json({message:'Budgets updated successfully'});
  }catch(err){await client.query('ROLLBACK');console.error('Save budgets:',err.message);res.status(500).json({error:'Could not save budgets'});}
  finally{client.release();}
});
router.put('/:id',async(req,res)=>{
  const {amount,category_id,month}=req.body;
  if(!validAmount(amount)|| (category_id!==undefined&&!(await validateCategory(req.userId,category_id))) || (month!==undefined&&!validMonth(month)))
    return res.status(400).json({error:'Invalid budget'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN'); await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const {rows}=await client.query('SELECT * FROM budgets WHERE id=$1 AND user_id=$2',[req.params.id,req.userId]);
    if(!rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Budget not found'});}
    const old=rows[0],category=category_id||old.category_id,period=month||old.period;
    const lookup=await client.query('SELECT id FROM budgets WHERE user_id=$1 AND category_id=$2 AND period=$3 AND id<>$4',[req.userId,category,period,old.id]);
    // Legacy duplicate configurations can still be edited without disappearing.
    if(lookup.rows.length&&(category!==old.category_id||period!==old.period)){await client.query('ROLLBACK');return res.status(409).json({error:'A budget already exists for this category and month'});}
    const result=await client.query('UPDATE budgets SET amount=$1,category_id=$2,period=$3 WHERE id=$4 AND user_id=$5 RETURNING *',[Number(amount),category,period,old.id,req.userId]);
    await client.query('COMMIT');res.json(result.rows[0]);
  }catch(err){await client.query('ROLLBACK');res.status(500).json({error:'Could not update budget'});}finally{client.release();}
});
router.delete('/:id',async(req,res)=>{
  try{
    const result=await query(`DELETE FROM budgets b USING budgets selected WHERE selected.id=$1 AND selected.user_id=$2
      AND b.user_id=selected.user_id AND b.category_id IS NOT DISTINCT FROM selected.category_id AND b.period IS NOT DISTINCT FROM selected.period RETURNING b.id`,[req.params.id,req.userId]);
    if(!result.rowCount)return res.status(404).json({error:'Budget not found'});
    res.json({message:'Budget deleted'});
  }catch(err){res.status(500).json({error:'Could not delete budget'});}
});
export default router;
