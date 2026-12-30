import {getEntitlement,requirePremium} from '../services/tier.js';
import express from 'express';
import { randomUUID, createHash } from 'node:crypto';
import { computeNextDue, isOccurrenceAllowed, normalizeEndType, nextAfterPause, validateSchedule } from '../services/recurrence.js';
import { appendDateRange } from '../services/financialCalendar.js';
import { validPaymentMethod, isLegacyDigitalAccount, isStandardPaymentMethod } from '../services/paymentMethods.js';
import { validateTransaction } from '../services/transactionValidation.js';
import { getCategoryCatalog } from '../services/categoryCatalog.js';
import { query, pool } from '../db/index.js';
import {isLegacyAllocation,legacyAllocationSql,expenseSql,investmentDirectionSql,COST_SUBCATEGORIES} from '../services/cashFlow.js';
import { uploadImage, deleteImage } from '../services/cloudinary.js';
import { authenticateToken } from '../middleware/auth.js';

const router = express.Router();

router.use(authenticateToken);

function mapTransactionRow(row) {
  if (!row) return row;
  if (isLegacyAllocation(row) && row.type === 'expense') {
    return { ...row, type: 'savings' };
  }
  return row;
}

// Get all transactions
router.get('/', async (req, res) => {
  try {
    const { month, category_id, startDate, endDate, type, search, limit, offset } = req.query;
    let sql = `SELECT t.*, c.name as category_name, a.name as account_name, a2.name as to_account_name, ${investmentDirectionSql} AS investment_direction 
               FROM transactions t 
               LEFT JOIN categories c ON t.category_id = c.id AND c.user_id=t.user_id 
               LEFT JOIN accounts a ON t.account_id = a.id AND a.user_id=t.user_id 
               LEFT JOIN accounts a2 ON t.to_account_id = a2.id AND a2.user_id=t.user_id 
               WHERE t.user_id = $1`;
    const params = [req.userId];
    sql=appendDateRange(sql,params,{month,startDate,endDate});
    let idx=params.length+1;

    if (category_id) {
      sql += ` AND t.category_id = $${idx++}`;
      params.push(category_id);
    }
    if (type) {
      if(type==='expense')sql+=` AND ${expenseSql()}`;
      else if(type==='savings')sql+=` AND ${legacyAllocationSql()}`;
      else {sql += ` AND t.type = $${idx++}`;params.push(type);}
    }
    if (search) {
      sql += ` AND t.note ILIKE $${idx}`;
      params.push(`%${search}%`);
      idx++;
    }

    sql += ' ORDER BY t.date DESC, t.created_at DESC';

    if (limit) { sql += ` LIMIT $${idx++}`; params.push(parseInt(limit)); }
    if (offset) { sql += ` OFFSET $${idx++}`; params.push(parseInt(offset)); }

    const result = await query(sql, params);
    res.json(result.rows.map(mapTransactionRow));
  } catch (err) {
    if(err instanceof RangeError)return res.status(400).json({error:err.message});
    console.error('Get transactions error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Recurring schedules, not already posted child transactions.
router.get('/recurring', async (req, res) => {
  try {
    const result = await query(
      `SELECT t.*, c.name as category_name, a.name as account_name, a2.name as to_account_name, ${investmentDirectionSql} AS investment_direction
       FROM transactions t LEFT JOIN categories c ON t.category_id = c.id AND c.user_id=t.user_id
       LEFT JOIN accounts a ON t.account_id = a.id AND a.user_id=t.user_id LEFT JOIN accounts a2 ON t.to_account_id = a2.id AND a2.user_id=t.user_id
       WHERE t.user_id = $1 AND t.is_recurring = true ORDER BY t.date DESC`, [req.userId]);
    res.json(result.rows.map(mapTransactionRow));
  } catch (err) {
    console.error('Get recurring error:', err.message);
    res.status(500).json({ error: 'Could not load recurring transactions' });
  }
});

router.patch('/:id/recurrence',(req,res,next)=>req.body.status==='active'?requirePremium('Recurring automation')(req,res,next):next(), async (req, res) => {
  try {
    const { status } = req.body;
    if (!['active', 'paused'].includes(status)) return res.status(400).json({ error: 'Invalid recurrence status' });
    const { rows } = await query('SELECT * FROM transactions WHERE id = $1 AND user_id = $2 AND is_recurring = true', [req.params.id, req.userId]);
    const t = rows[0];
    if (!t) return res.status(404).json({ error: 'Recurring transaction not found' });
    if (t.status === 'completed' || t.status === 'expired') return res.status(409).json({ error: 'This schedule has ended' });
    let nextDue = t.next_due_date;
    if (status === 'active' && t.status === 'paused') {
      try { validateSchedule(t); nextDue = nextAfterPause(t).toISOString(); }
      catch (err) { return res.status(400).json({ error: err.message }); }
      if (!isOccurrenceAllowed(t, nextDue, t.repeat_occurrences_current || 0))
        return res.status(409).json({ error: 'This schedule has ended' });
    }
    // Compare schedule state to avoid overwriting a worker update after a read.
    const result = await query(`UPDATE transactions SET status = $1, next_due_date = $2
      WHERE id = $3 AND user_id = $4 AND is_recurring = true AND status IS NOT DISTINCT FROM $5
      AND next_due_date IS NOT DISTINCT FROM $6 RETURNING *`, [status, nextDue, t.id, req.userId, t.status, t.next_due_date]);
    if (!result.rowCount) return res.status(409).json({ error: 'Schedule changed; reload and try again' });
    res.json(mapTransactionRow(result.rows[0]));
  } catch (err) { console.error('Recurrence status:', err.message); res.status(500).json({ error: 'Could not update schedule' }); }
});

// Stop future occurrences without deleting an actual posted financial entry.
router.delete('/:id/recurrence', async (req, res) => {
  try {
    const result = await query(`UPDATE transactions SET is_recurring = false, status = 'completed', next_due_date = NULL
      WHERE id = $1 AND user_id = $2 AND is_recurring = true RETURNING id`, [req.params.id, req.userId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Recurring transaction not found' });
    res.json({ message: 'Schedule stopped; posted transactions retained' });
  } catch (err) { console.error('Stop recurrence:', err.message); res.status(500).json({ error: 'Could not stop schedule' }); }
});

// Get single transaction
router.get('/:id', async (req, res) => {
  try {
    const sql = `SELECT t.*, c.name as category_name, a.name as account_name, a2.name as to_account_name, ${investmentDirectionSql} AS investment_direction 
                 FROM transactions t 
                 LEFT JOIN categories c ON t.category_id = c.id AND c.user_id=t.user_id 
                 LEFT JOIN accounts a ON t.account_id = a.id AND a.user_id=t.user_id 
                 LEFT JOIN accounts a2 ON t.to_account_id = a2.id AND a2.user_id=t.user_id 
                 WHERE t.id = $1 AND t.user_id = $2`;
    const result = await query(sql, [req.params.id, req.userId]);
    if (result.rows.length === 0) return res.status(404).json({ error: "Transaction not found" });
    res.json(mapTransactionRow(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Only fields explicitly permitted by the transaction form can be stored.
const fields = ['type','amount','category_id','subcategory_id','account_id','to_account_id',
  'title','note','date','photo','payment_method','is_recurring','repeat_frequency','repeat_interval',
  'repeat_day_of_month','next_due_date','repeat_end_type','repeat_end_date',
  'repeat_occurrences_total','auto_create','reminder_days_before','status'];

function buildTransaction(body, old = {}) {
  const t = { ...old };
  for (const key of fields) {
    if (Object.hasOwn(body, key) && key !== 'next_due_date' && key !== 'status') t[key] = body[key];
  }
  if (Object.hasOwn(body, 'subcategoryId')) t.subcategory_id = body.subcategoryId;
  if (!t.type) t.type = 'expense';
  // Existing explicit savings entries can be converted to a transfer, not created anew.
  if (t.type === 'savings' && old.type!=='savings') throw Error('Use a transfer for savings or investments');
  if(old.type==='savings' && t.type==='expense' && t.category_id===old.category_id && t.subcategory_id===old.subcategory_id)t.type='savings';
  t.is_recurring = t.is_recurring === true;
  t.auto_create = t.auto_create !== false;
  if (t.type === 'transfer') { t.category_id = null; t.subcategory_id = null; }
  else { t.to_account_id = null; }
  t.repeat_end_type = normalizeEndType(t.repeat_end_type);
  t.repeat_interval = t.repeat_interval ?? 1;
  t.payment_method=t.payment_method===''?null:t.payment_method??null;
  if(!validPaymentMethod(t.payment_method))throw Error('Invalid payment method');
  validateTransaction(t.type==='savings'?{...t,type:'expense'}:t);
  t.date = new Date(t.date).toISOString();
  if (t.is_recurring) {
    if (t.repeat_end_type === 'on_date') t.repeat_end_date = new Date(t.repeat_end_date).toISOString();
    else t.repeat_end_date = null;
    if (t.repeat_end_type !== 'after_n') t.repeat_occurrences_total = null;
    const changed = !old.is_recurring || ['date','repeat_frequency','repeat_interval','repeat_day_of_month'].some(k => String(t[k] ?? '') !== String(old[k] ?? ''));
    // Re-anchor edited schedules after the latest already-posted child; never repost old dates.
    const anchor = old.last_posted_date && new Date(old.last_posted_date) > new Date(t.date) ? old.last_posted_date : t.date;
    t.next_due_date = changed || !old.next_due_date
      ? computeNextDue(anchor, t.repeat_frequency, t.repeat_interval, t.date, t.repeat_day_of_month).toISOString()
      : old.next_due_date;
    t.status = old.is_recurring ? (old.status || 'active') : 'active';
    if (!isOccurrenceAllowed(t, t.next_due_date, old.repeat_occurrences_current || 0)) {
      t.status = 'completed'; t.next_due_date = null;
    }
  } else {
    t.next_due_date = null; t.repeat_end_date = null; t.repeat_end_type = null; t.status = 'active';
    t.repeat_frequency = null; t.repeat_interval = null; t.repeat_day_of_month = null; t.repeat_occurrences_total = null;
  }
  return t;
}
async function validateReferences(t, userId, old = {}) {
  const ids = t.type === 'transfer' ? [t.account_id, t.to_account_id] : [t.account_id];
  const accounts = await query('SELECT id,type,payment_modes,loan_details FROM accounts WHERE user_id = $1 AND id = ANY($2::text[])', [userId, ids]);
  if (accounts.rowCount !== ids.length) throw new Error('Account not found');
  if(accounts.rows.some(a=>a.loan_details))throw Error('Use Loan accounts to receive or repay a tracked loan');
  const source=accounts.rows.find(a=>a.id===t.account_id);
  const destination=accounts.rows.find(a=>a.id===t.to_account_id);
  if((isLegacyDigitalAccount(source?.type)&&old.account_id!==source.id)||
    (isLegacyDigitalAccount(destination?.type)&&old.to_account_id!==destination.id))
    throw Error('Choose the actual bank account for new entries. Existing digital-account history is preserved.');
  if(t.payment_method && !isStandardPaymentMethod(t.payment_method) && Array.isArray(source?.payment_modes) && !source.payment_modes.includes(t.payment_method) &&
    !(old.account_id===t.account_id && old.payment_method===t.payment_method))
    throw Error('Enable this payment method on the selected account first');
  if (t.type === 'transfer') return;
  if(isLegacyAllocation(t)&&!(isLegacyAllocation(old)&&old.category_id===t.category_id&&old.subcategory_id===t.subcategory_id))
    throw Error('Use Transfer to move money to your savings or investment account');
  // Ambiguous top-level built-in investment purchases need a real destination.
  if(t.type==='expense'&&t.category_id==='invest'&&!COST_SUBCATEGORIES.includes(t.subcategory_id)&&!(old.category_id==='invest'&&old.subcategory_id===t.subcategory_id))
    throw Error('Choose an expense subcategory or use Transfer for an investment');
  if(t.category_id==='invest'&&t.subcategory_id==='iv12'&&t.type==='expense')return;
  const categoryType=t.type==='savings'?'expense':t.type;
  const catalog = await getCategoryCatalog(userId);
  const local = catalog.find(c => c.id === t.category_id);
  if (local) {
    if (local.type !== categoryType) throw new Error('Invalid category for this transaction type');
    if (t.subcategory_id && !local.subs?.some(sub => sub.id === t.subcategory_id)) throw new Error('Invalid subcategory');
    return;
  }
  // Existing database-backed categories also remain supported.
  const category = await query('SELECT id, type, parent_id FROM categories WHERE user_id = $1 AND id = $2', [userId, t.category_id]);
  if (!category.rowCount || category.rows[0].type !== categoryType || category.rows[0].parent_id)
    throw new Error('Invalid category for this transaction type');
  if (t.subcategory_id) {
    const sub = await query('SELECT id FROM categories WHERE user_id = $1 AND id = $2 AND parent_id = $3', [userId, t.subcategory_id, t.category_id]);
    if (!sub.rowCount) throw new Error('Invalid subcategory');
  }
}
// Receipt breakdown: validate every line before writing, then post atomically.
// Stable IDs make a retry of the exact same reviewed receipt harmless.
router.post('/batch',requirePremium('Split receipts'),async(req,res)=>{
  const {request_id,entries}=req.body;
  if(typeof request_id!=='string'||!/^[a-zA-Z0-9-]{10,80}$/.test(request_id)||!Array.isArray(entries)||entries.length<2||entries.length>30)
    return res.status(400).json({error:'Invalid receipt batch'});
  let records;
  try{
    records=await Promise.all(entries.map(async e=>{if(!e||e.is_recurring||e.type==='transfer'||e.photo)throw Error('Only reviewed income or expense receipt lines are supported');const t=buildTransaction({...e,is_recurring:false});await validateReferences(t,req.userId);return t;}));
  }catch(err){return res.status(400).json({error:err.message});}
  const base=createHash('sha256').update(req.userId+':'+request_id).digest('hex');
  const client=await pool.connect();
  try{
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const prior=await client.query('SELECT * FROM transactions WHERE user_id=$1 AND id LIKE $2',[req.userId,base+':%']);
    if(prior.rows.length){
      if(prior.rows.length!==records.length||records.some((t,i)=>{const row=prior.rows.find(r=>r.id===base+':'+i);return !row||['type','amount','category_id','subcategory_id','account_id','date','note','payment_method'].some(k=>k==='amount'?Number(row[k])!==Number(t[k]):String(row[k]??'')!==String(t[k]??''))})){
        await client.query('ROLLBACK');return res.status(409).json({error:'This receipt was already saved or changed. Review the ledger before retrying.'});
      }
      await client.query('COMMIT');return res.json({count:prior.rows.length,duplicate:true});
    }
    for(let i=0;i<records.length;i++){
      const keys=['id','user_id',...fields],values=[base+':'+i,req.userId,...fields.map(k=>records[i][k]??null)];
      await client.query(`INSERT INTO transactions (${keys.join(',')}) VALUES (${keys.map((_,j)=>'$'+(j+1)).join(',')})`,values);
    }
    await client.query('COMMIT');res.status(201).json({count:records.length});
  }catch(err){await client.query('ROLLBACK');console.error('Receipt batch:',err.message);res.status(500).json({error:'Could not save receipt entries'});}finally{client.release();}
});

router.post('/', async (req, res) => {
  let t;
  try { t = buildTransaction(req.body); await validateReferences(t, req.userId); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  try {
    if((t.type==='transfer'||t.is_recurring||t.photo)&&!(await getEntitlement(req.userId))?.premium)return res.status(403).json({code:'PREMIUM_REQUIRED',error:'Transfers, recurring and receipts require Premium'});
    const requestId=req.body.request_id;
    if(requestId!=null&&(typeof requestId!=='string'||!/^[-_a-zA-Z0-9]{10,80}$/.test(requestId)))return res.status(400).json({error:'Invalid request ID'});
    const txId=requestId?'manual:'+createHash('sha256').update(req.userId+':'+requestId).digest('hex'):randomUUID();
    const same=(row)=>['type','amount','category_id','subcategory_id','account_id','to_account_id','date','note','payment_method','is_recurring'].every(k=>k==='amount'?Number(row[k])===Number(t[k]):String(row[k]??'')===String(t[k]??''));
    const prior=(await query('SELECT * FROM transactions WHERE id=$1 AND user_id=$2',[txId,req.userId])).rows[0];
    if(prior)return same(prior)?res.json(mapTransactionRow(prior)):res.status(409).json({error:'This draft was already saved with different details. Check your ledger.'});
    if (t.photo) t.photo = await uploadImage(t.photo);
    const keys = ['id','user_id',...fields];
    const values = [txId, req.userId, ...fields.map(k => t[k] ?? null)];
    const result = await query(`INSERT INTO transactions (${keys.join(',')})
      VALUES (${keys.map((_, i) => '$' + (i+1)).join(',')}) ON CONFLICT(id) DO NOTHING RETURNING *`, values);
    if(!result.rowCount){const replay=(await query('SELECT * FROM transactions WHERE id=$1 AND user_id=$2',[txId,req.userId])).rows[0];return replay&&same(replay)?res.json(mapTransactionRow(replay)):res.status(409).json({error:'Draft already saved; review ledger.'});}
    res.status(201).json(mapTransactionRow(result.rows[0]));
  } catch (err) { console.error('Create transaction:', err.message); res.status(500).json({ error: 'Could not save transaction' }); }
});

router.put('/:id', async (req, res) => {
  try {
    const { rows } = await query(`SELECT t.*, (SELECT MAX(c.date) FROM transactions c
      WHERE c.user_id = t.user_id AND c.repeat_group_id = t.id) AS last_posted_date
      FROM transactions t WHERE t.id = $1 AND t.user_id = $2`, [req.params.id, req.userId]);
    const old = rows[0];
    if (!old) return res.status(404).json({ error: 'Transaction not found' });
    if(old.loan_event)return res.status(409).json({error:'Loan ledger entries are managed in Loan accounts'});
    let t;
    try { t = buildTransaction(req.body, old); await validateReferences(t, req.userId, old); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    if(((t.type==='transfer'&&old.type!=='transfer')||(t.is_recurring&&!old.is_recurring)||(req.body.photo&&req.body.photo!==old.photo))&&!(await getEntitlement(req.userId))?.premium)return res.status(403).json({code:'PREMIUM_REQUIRED',error:'This change requires Premium'});
    if (req.body.photo && typeof req.body.photo === 'string' && !req.body.photo.startsWith('http')) {
      t.photo = await uploadImage(req.body.photo);
    }
    const values = fields.map(k => t[k] ?? null);
    // Compare schedule state to avoid undoing another concurrent scheduler update.
    const result = await query(`UPDATE transactions SET ${fields.map((k,i) => k + ' = $' + (i+1)).join(', ')}
      WHERE id = $${fields.length+1} AND user_id = $${fields.length+2}
      AND next_due_date IS NOT DISTINCT FROM $${fields.length+3}
      AND status IS NOT DISTINCT FROM $${fields.length+4} RETURNING *`,
      [...values, old.id, req.userId, old.next_due_date, old.status]);
    if (!result.rowCount) return res.status(409).json({ error: 'Transaction changed; reload and try again' });
    res.json(mapTransactionRow(result.rows[0]));
  } catch (err) { console.error('Update transaction:', err.message); res.status(500).json({ error: 'Could not update transaction' }); }
});

// Recover a deleted row for ten minutes. No cross-user access.
router.post('/:id/undo',async(req,res)=>{
 const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query('SELECT record FROM deleted_transactions WHERE id=$1 AND user_id=$2 AND expires_at>NOW() FOR UPDATE',[req.params.id,req.userId]);const t=rows[0]?.record;
 if(!t){await client.query('ROLLBACK');return res.status(404).json({error:'Undo period expired or entry not found'});}
 const keys=['id','user_id',...fields,'repeat_group_id','repeat_occurrences_current','created_at'];
 const accountIds=[t.account_id,t.to_account_id].filter(Boolean);if(accountIds.length){const a=await client.query('SELECT id FROM accounts WHERE user_id=$1 AND loan_details IS NULL AND id=ANY($2::text[])',[req.userId,accountIds]);if(a.rows.length!==new Set(accountIds).size){await client.query('ROLLBACK');return res.status(409).json({error:'An original account no longer exists'});}}
 if(t.is_recurring&&!(await getEntitlement(req.userId,client))?.premium)t.status='paused';
 await client.query(`INSERT INTO transactions(${keys.join(',')}) VALUES(${keys.map((_,i)=>'$'+(i+1)).join(',')})`,keys.map(k=>t[k]??null));
 await client.query('DELETE FROM deleted_transactions WHERE id=$1 AND user_id=$2',[req.params.id,req.userId]);await client.query('COMMIT');res.json({message:'Transaction restored'});
 }catch(e){await client.query('ROLLBACK');console.error('Undo failed',e.message);res.status(409).json({error:'Could not restore this transaction. Check its account and category.'});}finally{client.release();}
});
router.delete('/:id', async (req, res) => {
 const client=await pool.connect();try{await client.query('BEGIN');
 const result=await client.query('DELETE FROM transactions WHERE id=$1 AND user_id=$2 AND loan_event IS NULL RETURNING *',[req.params.id,req.userId]);
 if(!result.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'Transaction not found or managed by Loan accounts'});}
 const {rows}=await client.query("INSERT INTO deleted_transactions(id,user_id,record,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '10 minutes') ON CONFLICT(id) DO UPDATE SET record=EXCLUDED.record,expires_at=EXCLUDED.expires_at RETURNING expires_at",[req.params.id,req.userId,JSON.stringify(result.rows[0])]);
 await client.query('COMMIT');res.json({message:'Transaction deleted',undoAvailableUntil:rows[0].expires_at});
 }catch(e){await client.query('ROLLBACK');res.status(500).json({error:'Could not delete transaction'});}finally{client.release();}
});
export default router;
