import {requirePremium} from '../services/tier.js';
import express from 'express';
import { validDay } from '../services/financialCalendar.js';
import { randomUUID } from 'node:crypto';
import { query,pool } from '../db/index.js';
import { authenticateToken } from '../middleware/auth.js';
import { getAccountsWithBalances } from './accounts.js';
const router=express.Router();router.use(authenticateToken);
const money=v=>v!==''&&v!==null&&typeof v!=='boolean'&&Number.isFinite(Number(v))&&Number(v)>=0&&Number(v)<=1e12&&Math.abs(Number(v)*100-Math.round(Number(v)*100))<1e-4;
const fields=['name','target_amount','current_amount','target_date','emoji','color','start_date','tracking_mode','type','linked_account','carry_forward','notes','status'];
async function validate(userId,body,old={}){
  const g={...old};
  for(const k of fields)if(Object.hasOwn(body,k))g[k]=body[k];
  g.name=typeof g.name==='string'?g.name.trim():'';
  g.current_amount=g.current_amount??0;
  g.tracking_mode=g.tracking_mode||'Manual';g.type=g.type||'one-time';g.status=g.status||'active';
  if(!g.name||g.name.length>120||!money(g.target_amount)||Number(g.target_amount)<=0||!money(g.current_amount)) throw Error('Enter a name, positive target and valid saved amount');
  if(!['Manual','Auto'].includes(g.tracking_mode)||!['one-time','recurring','long-term'].includes(g.type)||!['active','paused','completed','archived'].includes(g.status))throw Error('Invalid goal type, tracking mode or status');
  if(g.linked_account){
    const a=await query('SELECT id,name FROM accounts WHERE user_id=$1 AND id=$2',[userId,g.linked_account]);
    if(!a.rows.length){
      // Preserve an existing legacy display-only account name until explicitly edited.
      if(g.linked_account!==old.linked_account||g.tracking_mode==='Auto')throw Error('Select an existing account');
      g.linked_account=null;
    }
  }else if(g.tracking_mode==='Auto')throw Error('Automatic tracking requires a linked account');
  if(g.tracking_mode==='Auto'){
    const existing=await query("SELECT id FROM savings_goals WHERE user_id=$1 AND linked_account=$2 AND tracking_mode='Auto' AND status IN ('active','paused') AND id<>$3",[userId,g.linked_account,old.id||'']);
    if(existing.rows.length)throw Error('This account already tracks another active goal');
  }
  // Preserve an unchanged legacy value; new or revised dates must be true calendar days.
  if(g.target_date===''||g.target_date==null)g.target_date=null;
  else if(g.target_date!==old.target_date&&!validDay(g.target_date))throw Error('Select a valid target date');
  if(g.notes && (typeof g.notes!=='string'||g.notes.length>2000))throw Error('Notes are too long');
  g.carry_forward=g.carry_forward===true;
  return g;
}
router.get('/',async(req,res)=>{
  try{
    const [goals,accounts,contributions]=await Promise.all([
      query('SELECT * FROM savings_goals WHERE user_id=$1 ORDER BY created_at ASC',[req.userId]),
      getAccountsWithBalances(req.userId),
      query('SELECT id,goal_id,amount,date,note,account_name FROM goal_contributions WHERE user_id=$1 ORDER BY date DESC,id DESC',[req.userId])
    ]);
    const accountMap=new Map(accounts.map(a=>[a.id,a]));
    res.json(goals.rows.map(g=>{
      const account=accountMap.get(g.linked_account);
      const current=g.tracking_mode==='Auto'&&g.status==='active'&&account?Math.max(0,Number(account.balance)):Number(g.current_amount);
      return {...g,current_amount:current,linked_account_name:account?.name||null,
        auto_tracking_available:g.tracking_mode!=='Auto'||!!account,
        contributions:contributions.rows.filter(c=>c.goal_id===g.id).map(c=>({id:c.id,amount:Number(c.amount),date:c.date,note:c.note||'',fromAccount:c.account_name||''}))};
    }));
  }catch(err){console.error('Get goals:',err.message);res.status(500).json({error:'Unable to load goals'});}
});
router.post('/',requirePremium('savings-goals'),async(req,res)=>{
  let g;try{g=await validate(req.userId,req.body);}catch(err){return res.status(400).json({error:err.message});}
  try{
    const keys=['id','user_id',...fields];const vals=[randomUUID(),req.userId,...fields.map(k=>g[k]??null)];
    const result=await query(`INSERT INTO savings_goals(${keys.join(',')}) VALUES(${keys.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *`,vals);
    res.status(201).json(result.rows[0]);
  }catch(err){console.error('Create goal:',err.message);res.status(500).json({error:'Could not create goal'});}
});
router.put('/:id',requirePremium('savings-goals'),async(req,res)=>{
  const {rows}=await query('SELECT * FROM savings_goals WHERE id=$1 AND user_id=$2',[req.params.id,req.userId]);
  if(!rows[0])return res.status(404).json({error:'Goal not found'});
  let g;try{g=await validate(req.userId,req.body,rows[0]);}catch(err){return res.status(400).json({error:err.message});}
  try{
    if(g.tracking_mode==='Auto'&&g.status!=='active'&&rows[0].status==='active'){
      const a=(await getAccountsWithBalances(req.userId)).find(a=>a.id===g.linked_account);
      if(a)g.current_amount=Math.max(0,Number(a.balance));
    }
    const result=await query(`UPDATE savings_goals SET ${fields.map((k,i)=>k+'=$'+(i+1)).join(',')} WHERE id=$${fields.length+1} AND user_id=$${fields.length+2} AND current_amount IS NOT DISTINCT FROM $${fields.length+3} RETURNING *`,[...fields.map(k=>g[k]??null),req.params.id,req.userId,rows[0].current_amount]);
    if(!result.rowCount)return res.status(409).json({error:'Goal changed; reload and try again'});
    res.json(result.rows[0]);
  }catch(err){res.status(500).json({error:'Could not update goal'});}
});
router.post('/:id/record',requirePremium('savings-goals'),async(req,res)=>{
  const {amount,note,account_id,request_id=randomUUID()}=req.body;
  if(!money(amount)||Number(amount)<=0|| (note!==undefined&&(typeof note!=='string'||note.length>1000))||typeof request_id!=='string'||!/^[a-zA-Z0-9-]{10,80}$/.test(request_id))
    return res.status(400).json({error:'Enter a valid positive contribution'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const {rows}=await client.query('SELECT * FROM savings_goals WHERE id=$1 AND user_id=$2 FOR UPDATE',[req.params.id,req.userId]);
    const g=rows[0];
    if(!g){await client.query('ROLLBACK');return res.status(404).json({error:'Goal not found'});}
    if(g.tracking_mode==='Auto'||g.status!=='active'){await client.query('ROLLBACK');return res.status(409).json({error:'Only active manual goals accept contributions'});}
    let account=null;
    if(account_id){const a=await client.query('SELECT id,name FROM accounts WHERE id=$1 AND user_id=$2',[account_id,req.userId]);account=a.rows[0];if(!account){await client.query('ROLLBACK');return res.status(400).json({error:'Invalid contribution account'});}}
    const inserted=await client.query(`INSERT INTO goal_contributions(id,user_id,goal_id,amount,note,account_id,account_name,date)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING RETURNING id`,[req.userId+':'+request_id,req.userId,g.id,Number(amount),note||'',account?.id||null,account?.name||null,new Date().toISOString()]);
    if(!inserted.rowCount){
      const prior=(await client.query('SELECT goal_id,amount,note,account_id FROM goal_contributions WHERE id=$1 AND user_id=$2',[req.userId+':'+request_id,req.userId])).rows[0];
      if(!prior||prior.goal_id!==g.id||Number(prior.amount)!==Number(amount)||(prior.note||'')!==(note||'')||(prior.account_id||null)!==(account?.id||null)){await client.query('ROLLBACK');return res.status(409).json({error:'Contribution request already used for different details'});}
      await client.query('COMMIT');return res.json(g);
    }
    const updated=await client.query('UPDATE savings_goals SET current_amount=COALESCE(current_amount,0)+$1 WHERE id=$2 AND user_id=$3 RETURNING *',[Number(amount),g.id,req.userId]);
    await client.query('COMMIT');res.json(updated.rows[0]);
  }catch(err){await client.query('ROLLBACK');console.error('Record savings:',err.message);res.status(500).json({error:'Could not record contribution'});}finally{client.release();}
});
router.delete('/:id',async(req,res)=>{
  try{const result=await query('DELETE FROM savings_goals WHERE id=$1 AND user_id=$2 RETURNING id',[req.params.id,req.userId]);if(!result.rowCount)return res.status(404).json({error:'Goal not found'});res.json({message:'Goal deleted'});}
  catch(err){res.status(500).json({error:'Could not delete goal'});}
});
export default router;
