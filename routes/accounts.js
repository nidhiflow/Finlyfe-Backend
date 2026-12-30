import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query,pool } from '../db/index.js';
import { authenticateToken } from '../middleware/auth.js';
import { isLegacyDigitalAccount, validPaymentModes } from '../services/paymentMethods.js';

import {getEntitlement} from '../services/tier.js';
const router = express.Router();

router.use(authenticateToken);

// SQL predicate mirroring isSavings() from db/index.js (catId/categoryName/note containing "saving" or "invest")
const IS_SAVING_SQL = `(
  LOWER(COALESCE(t.category_id, '')) LIKE '%saving%' OR LOWER(COALESCE(t.category_id, '')) LIKE '%invest%' OR
  LOWER(COALESCE(c.name, '')) LIKE '%saving%' OR LOWER(COALESCE(c.name, '')) LIKE '%invest%' OR
  LOWER(COALESCE(t.note, '')) LIKE '%saving%' OR LOWER(COALESCE(t.note, '')) LIKE '%invest%'
)`;

// Computes each account's running balance (opening balance + income/expense/transfer deltas) in one
// grouped SQL query instead of pulling every transaction into Node and looping per account.
function buildBalancesSql(singleAccount) {
  return `
    SELECT a.*, (a.balance + COALESCE(adj.adjustment, 0)) AS balance
    FROM accounts a
    LEFT JOIN (
      SELECT account_id, SUM(delta) AS adjustment
      FROM (
        SELECT t.account_id AS account_id, t.amount AS delta
        FROM transactions t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.user_id = $1 AND t.type = 'income' AND t.account_id IS NOT NULL

        UNION ALL

        SELECT t.account_id AS account_id, -t.amount AS delta
        FROM transactions t
        LEFT JOIN categories c ON t.category_id = c.id
        WHERE t.user_id = $1 AND t.type IN ('expense','savings') AND t.account_id IS NOT NULL

        UNION ALL

        SELECT t.account_id AS account_id, -t.amount AS delta
        FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'transfer' AND t.account_id IS NOT NULL

        UNION ALL

        SELECT t.to_account_id AS account_id, t.amount AS delta
        FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'transfer' AND t.to_account_id IS NOT NULL
      ) deltas
      GROUP BY account_id
    ) adj ON adj.account_id = a.id
    WHERE a.user_id = $1${singleAccount ? ' AND a.id = $2' : ''}
    ORDER BY a.created_at ASC
  `;
}

async function getAccountWithBalance(userId, accountId) {
  const result = await query(buildBalancesSql(true), [userId, accountId]);
  if (result.rows.length === 0) return null;
  return { ...result.rows[0], balance: parseFloat(result.rows[0].balance) };
}

export async function getAccountsWithBalances(userId) {
  const result = await query(buildBalancesSql(false), [userId]);
  return result.rows.map(row => ({ ...row, balance: parseFloat(row.balance) }));
}

// Get all accounts
router.get('/', async (req, res) => {
  try {
    const accountsWithBalances = await getAccountsWithBalances(req.userId);
    res.json(accountsWithBalances);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create account
router.post('/', async (req, res) => {
  const { name, type, icon, color, bank_name, payment_modes } = req.body;
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) return res.status(400).json({ error: 'Account name is required' });
  if (typeof type !== 'string' || !type.trim()) return res.status(400).json({ error: 'Account type is required' });
  if (isLegacyDigitalAccount(type)) return res.status(400).json({ error: 'UPI is a payment method. Add a bank account and enable UPI instead.' });
  if (!validPaymentModes(payment_modes) || (bank_name != null && (typeof bank_name !== 'string' || bank_name.length > 120))) return res.status(400).json({error:'Invalid bank or payment methods'});
  const balance = Number(req.body.balance ?? 0);
  if (!Number.isFinite(balance)) return res.status(400).json({ error: 'Opening balance must be a number' });
  // UUID rather than Date.now(): ids are a global primary key, so two creates in the
  // same millisecond (double tap, two users) would collide.
  const id = uuidv4();
  const client=await pool.connect();
  try {
    await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
    const access=await getEntitlement(req.userId,client);const existing=await client.query('SELECT type FROM accounts WHERE user_id=$1',[req.userId]);
    if(!access?.premium&&existing.rows.filter(a=>!isLegacyDigitalAccount(a.type)).length>=1){await client.query('ROLLBACK');return res.status(403).json({code:'PREMIUM_REQUIRED',error:'Free includes one tracked account. Redeem your launch offer to add more.'});}
    const result = await client.query(
      `INSERT INTO accounts (id, user_id, name, type, balance, icon, color, bank_name, payment_modes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [id, req.userId, cleanName, type, balance, icon, color, bank_name?.trim()||null, payment_modes??null]
    );
    await client.query('COMMIT');res.status(201).json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[accounts] create failed for user', req.userId, '-', err.code, err.message);
    // 23503 = foreign key violation: the token is valid but its user row no longer exists.
    if (err.code === '23503') {
      return res.status(401).json({ error: 'Your session is no longer valid. Please log out and log in again.' });
    }
    res.status(500).json({ error: 'Could not save the account. Please try again.' });
  }finally{client.release();}
});

// Explicit legacy history reconciliation. Move only after the owner reviews the preview.
router.post('/reconcile',async(req,res)=>{
 const {sourceId,targetId,confirm,expected}=req.body||{};
 if(typeof sourceId!=='string'||typeof targetId!=='string'||sourceId===targetId)return res.status(400).json({error:'Select two different accounts'});
 const client=await pool.connect();try{await client.query('BEGIN');await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
 const {rows}=await client.query('SELECT * FROM accounts WHERE user_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE',[req.userId,[sourceId,targetId]]);
 const src=rows.find(a=>a.id===sourceId),dest=rows.find(a=>a.id===targetId);
 if(!src||!dest||!isLegacyDigitalAccount(src.type)||isLegacyDigitalAccount(dest.type)||dest.loan_details){await client.query('ROLLBACK');return res.status(400).json({error:'Select your legacy digital account and its actual bank account'});}
 const tx=(await client.query('SELECT id,account_id,to_account_id,type,amount FROM transactions WHERE user_id=$1 AND (account_id=$2 OR to_account_id=$2) ORDER BY id FOR UPDATE',[req.userId,sourceId])).rows;
 const linked=await client.query('SELECT id FROM savings_goals WHERE user_id=$1 AND linked_account=$2',[req.userId,sourceId]);
 if(linked.rows.length||tx.some(t=>t.type==='transfer'&&[t.account_id,t.to_account_id].includes(targetId))||Number(src.balance)!==0){await client.query('ROLLBACK');return res.status(409).json({error:'This account has a nonzero opening balance, linked goal or direct transfer to the target. Review entries individually to avoid double counting.'});}
 const closing=tx.reduce((sum,t)=>sum+(t.type==='income'&&t.account_id===sourceId||t.type==='transfer'&&t.to_account_id===sourceId?Number(t.amount):-Number(t.amount)),0);
 const preview={count:tx.length,closing:Math.round(closing*100)/100,source:src.name,target:dest.name};
 if(!confirm){await client.query('ROLLBACK');return res.json(preview);}
 if(!expected||expected.count!==preview.count||expected.closing!==preview.closing){await client.query('ROLLBACK');return res.status(409).json({error:'History changed. Review a new preview.'});}
 await client.query('UPDATE transactions SET account_id=CASE WHEN account_id=$2 THEN $3 ELSE account_id END,to_account_id=CASE WHEN to_account_id=$2 THEN $3 ELSE to_account_id END WHERE user_id=$1 AND (account_id=$2 OR to_account_id=$2)',[req.userId,sourceId,targetId]);
 await client.query('COMMIT');res.json({...preview,message:'History moved. Total recorded balance is unchanged.'});
 }catch(e){await client.query('ROLLBACK');console.error('Reconciliation failed',e.message);res.status(500).json({error:'Could not reconcile accounts'});}finally{client.release();}
});
// Update account
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const existing=(await query('SELECT * FROM accounts WHERE id=$1 AND user_id=$2',[id,req.userId])).rows[0];
    if(!existing)return res.status(404).json({error:'Account not found'});
    if(existing.loan_details)return res.status(409).json({error:'Manage this tracked loan in Loan accounts'});
    const fields=['name','type','icon','color','bank_name','payment_modes','balance'];
    const next={...existing};
    for(const key of fields)if(Object.hasOwn(req.body,key))next[key]=req.body[key];
    next.name=typeof next.name==='string'?next.name.trim():'';
    if(!next.name||typeof next.type!=='string'||!next.type.trim())return res.status(400).json({error:'Account name and type are required'});
    if(isLegacyDigitalAccount(existing.type)&&!isLegacyDigitalAccount(next.type)&&!(await getEntitlement(req.userId))?.premium){const tracked=(await query('SELECT type FROM accounts WHERE user_id=$1',[req.userId])).rows.filter(a=>!isLegacyDigitalAccount(a.type));if(tracked.length)return res.status(403).json({code:'PREMIUM_REQUIRED',error:'Free includes one tracked account. Reconcile legacy history into your existing bank instead.'});}
    if(isLegacyDigitalAccount(next.type)&&next.type!==existing.type)return res.status(400).json({error:'UPI is a payment method, not an account type'});
    if(!validPaymentModes(next.payment_modes)||(next.bank_name!=null&&(typeof next.bank_name!=='string'||next.bank_name.length>120)))return res.status(400).json({error:'Invalid bank or payment methods'});
    next.bank_name=next.bank_name?.trim()||null;
    // Older clients can omit new metadata; never overwrite fields they did not send.
    const keys=fields.filter(k=>Object.hasOwn(req.body,k)&&!(k==='balance'&&(req.body.balance==null||req.body.balance==='')));
    if(keys.includes('balance')&&!Number.isFinite(Number(next.balance)))return res.status(400).json({error:'Opening balance must be a number'});
    if(!keys.length)return res.json(await getAccountWithBalance(req.userId,id));
    if(keys.includes('type')&&next.type!==existing.type){const used=(await query('SELECT 1 FROM transactions WHERE user_id=$1 AND loan_event IS NOT NULL AND (account_id=$2 OR to_account_id=$2) LIMIT 1',[req.userId,id])).rowCount;if(used)return res.status(409).json({error:'Account type cannot be changed while it has linked loan entries'});}
    const result=await query(`UPDATE accounts SET ${keys.map((k,i)=>k+'=$'+(i+1)).join(',')} WHERE id=$${keys.length+1} AND user_id=$${keys.length+2} RETURNING *`,[...keys.map(k=>next[k]??null),id,req.userId]);
    if(!result.rows.length)return res.status(404).json({error:'Account not found'});
    const updatedWithBalance = await getAccountWithBalance(req.userId, id);
    res.json(updatedWithBalance || result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete account
router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  const { force } = req.query;
  try {
    {
      const tracked=(await query('SELECT loan_details FROM accounts WHERE user_id=$1 AND id=$2',[req.userId,id])).rows[0];
      if(tracked?.loan_details)return res.status(409).json({error:'Tracked loans cannot be deleted. Close the loan instead.'});
      const txCheck = await query('SELECT count(*) FROM transactions WHERE (account_id = $1 OR to_account_id = $1) AND user_id = $2', [id, req.userId]);
      if (parseInt(txCheck.rows[0].count) > 0) {
        return res.status(409).json({ error: "Account has linked transactions. Move or remove those entries before deleting the account." });
      }
    }
    const result = await query('DELETE FROM accounts WHERE id = $1 AND user_id = $2 RETURNING *', [id, req.userId]);
    if (result.rows.length === 0) return res.status(404).json({ error: "Account not found" });
    res.json({ message: "Success" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
