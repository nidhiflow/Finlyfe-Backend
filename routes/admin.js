import express from 'express';
import {randomUUID,randomInt} from 'node:crypto';
import {query,pool} from '../db/index.js';
import {authenticateToken} from '../middleware/auth.js';
import {sendOTP} from '../services/email.js';
import {effectiveTier,addMonthsClamped} from '../services/tier.js';
const router=express.Router();router.use(authenticateToken);
const wrap=fn=>async(req,res)=>{try{await fn(req,res);}catch(e){console.error('Admin/support:',e.message);res.status(500).json({error:'Request failed. Please retry.'});}};
const audit=(client,admin,target,action,details=null)=>client.query('INSERT INTO admin_audit_log(id,admin_id,target_user_id,action,details) VALUES($1,$2,$3,$4,$5)',[randomUUID(),admin,target,action,details]);
router.post('/track',wrap(async(req,res)=>{
  await query("UPDATE users SET last_active_at=NOW() WHERE id=$1 AND (last_active_at IS NULL OR last_active_at<NOW()-INTERVAL '1 minute')",[req.userId]);res.json({ok:true});
}));
router.get('/support',wrap(async(req,res)=>res.json((await query('SELECT id,category,message,status,reply,created_at,updated_at FROM support_tickets WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[req.userId])).rows)));
router.post('/support',wrap(async(req,res)=>{
  const {category,message}=req.body;
  if(!['password','login','billing','bug','other'].includes(category)||typeof message!=='string'||message.trim().length<5||message.length>2000)return res.status(400).json({error:'Select a topic and enter 5–2000 characters.'});
  const {rows}=await query("SELECT COUNT(*) AS n FROM support_tickets WHERE user_id=$1 AND created_at>NOW()-INTERVAL '1 hour'",[req.userId]);
  if(Number(rows[0].n)>=5)return res.status(429).json({error:'Please wait before opening another ticket.'});
  res.status(201).json((await query('INSERT INTO support_tickets(id,user_id,category,message) VALUES($1,$2,$3,$4) RETURNING id,category,message,status,created_at',[randomUUID(),req.userId,category,message.trim()])).rows[0]);
}));
router.use(async(req,res,next)=>{try{const {rows}=await query('SELECT is_admin FROM users WHERE id=$1',[req.userId]);if(!rows[0]?.is_admin)return res.status(403).json({error:'Admin access only'});res.set('Cache-Control','no-store');next();}catch{res.status(503).json({error:'Could not verify administrator'});}});
const active="(is_admin OR (subscription_tier IN ('Pro','Premium') AND (subscription_expires_at IS NULL OR subscription_expires_at>NOW())))";
const captured="status='paid' AND razorpay_payment_id IS NOT NULL";
const summary=wrap(async(req,res)=>{
  const [u,p,c,s,l]=await Promise.all([
    query(`SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE last_active_at>NOW()-INTERVAL '5 minutes') AS recent,
      COUNT(*) FILTER(WHERE last_active_at>NOW()-INTERVAL '1 day') AS dau,COUNT(*) FILTER(WHERE last_active_at>NOW()-INTERVAL '7 days') AS wau,
      COUNT(*) FILTER(WHERE last_active_at>NOW()-INTERVAL '30 days') AS mau,COUNT(*) FILTER(WHERE created_at>NOW()-INTERVAL '30 days') AS signups,
      COUNT(*) FILTER(WHERE ${active}) AS premium,COUNT(*) FILTER(WHERE ${active} AND subscription_source='promo') AS active_promo,
      COUNT(*) FILTER(WHERE ${active} AND subscription_source='paid') AS active_paid,
      COUNT(*) FILTER(WHERE last_login_method='google') AS google,COUNT(*) FILTER(WHERE last_login_method IN ('email_password','email_otp','email_signup')) AS email,
      COUNT(*) FILTER(WHERE last_login_method IS NULL) AS unknown FROM users`),
    query(`SELECT COUNT(*) FILTER(WHERE ${captured}) AS paid_orders,COUNT(DISTINCT user_id) FILTER(WHERE ${captured}) AS paid_users,
      COALESCE(SUM(amount) FILTER(WHERE ${captured}),0) AS gross_paise,
      COUNT(*) FILTER(WHERE ${captured} AND billing_cycle='monthly') AS monthly,COUNT(*) FILTER(WHERE ${captured} AND billing_cycle='yearly') AS yearly FROM payments`),
    query("SELECT COUNT(DISTINCT user_id) AS redeemed,COUNT(DISTINCT user_id) FILTER(WHERE expires_at<=NOW()) AS expired FROM coupon_redemptions"),
    query("SELECT COUNT(*) FILTER(WHERE status IN ('open','in_progress')) AS open FROM support_tickets"),
    query("SELECT method,COUNT(*) AS count FROM login_events WHERE occurred_at>NOW()-INTERVAL '30 days' GROUP BY method")
  ]);
  const numeric=o=>Object.fromEntries(Object.entries(o).map(([k,v])=>[k,Number(v)]));
  const users=numeric(u.rows[0]);res.json({users:{...users,free:users.total-users.premium},payments:numeric(p.rows[0]),promo:numeric(c.rows[0]),support:numeric(s.rows[0]),loginEvents:l.rows.map(x=>({method:x.method,count:Number(x.count)}))});
});
router.get('/stats',summary);router.get('/analytics',summary);router.get('/dashboard',summary);
const page=(req)=>Math.max(0,Math.min(100000,Number.parseInt(req.query.page)||0));
router.get('/users',wrap(async(req,res)=>{
  const search=String(req.query.search||'').slice(0,120),offset=page(req)*50;
  const {rows}=await query(`SELECT id,name,email,email_verified,is_admin,created_at,subscription_tier,subscription_expires_at,subscription_source,
    last_login_at,last_login_method,last_active_at,(google_id IS NOT NULL) AS google_linked,(password IS NOT NULL) AS password_set,
    (SELECT MAX(last_seen) FROM login_devices WHERE user_id=users.id) AS legacy_last_seen
    FROM users WHERE name ILIKE $1 OR email ILIKE $1 ORDER BY created_at DESC,id LIMIT 51 OFFSET $2`,['%'+search+'%',offset]);
  res.json({items:rows.slice(0,50).map(u=>({...u,effective_tier:effectiveTier(u)})),hasMore:rows.length>50});
}));
router.get('/payments',wrap(async(req,res)=>res.json({items:(await query("SELECT p.id,p.plan,p.billing_cycle,p.amount,p.status,p.created_at,p.updated_at,(p.status='paid' AND p.razorpay_payment_id IS NOT NULL) AS verified,u.name,u.email FROM payments p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 100")).rows})));
router.get('/support/all',wrap(async(req,res)=>res.json({items:(await query('SELECT t.*,u.name,u.email FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT 100')).rows})));
router.get('/audit',wrap(async(req,res)=>res.json({items:(await query('SELECT a.id,a.action,a.details,a.occurred_at,ad.email AS admin_email,u.email AS target_email FROM admin_audit_log a LEFT JOIN users ad ON ad.id=a.admin_id LEFT JOIN users u ON u.id=a.target_user_id ORDER BY a.occurred_at DESC LIMIT 100')).rows})));
router.patch('/support/:id',wrap(async(req,res)=>{
 const {status,reply}=req.body;if(!['open','in_progress','resolved'].includes(status)||typeof reply!=='string'||reply.length>2000)return res.status(400).json({error:'Invalid ticket response'});
 const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query('UPDATE support_tickets SET status=$1,reply=$2,updated_at=NOW() WHERE id=$3 RETURNING id,user_id',[status,reply,req.params.id]);if(!rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Ticket not found'});}await audit(client,req.userId,rows[0].user_id,'support_status',status);await client.query('COMMIT');res.json({ok:true});}catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.post('/users/:id/reset',wrap(async(req,res)=>{
  if(req.body.confirm!==true)return res.status(400).json({error:'Confirm that the user requested password assistance.'});
  const client=await pool.connect();try{await client.query('BEGIN');
    const {rows}=await client.query('SELECT id,email,email_verified,is_admin FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);const u=rows[0];
    if(!u||!u.email_verified||u.is_admin){await client.query('ROLLBACK');return res.status(400).json({error:'Only verified non-admin accounts can receive assisted reset.'});}
    const recent=await client.query("SELECT id FROM otp_codes WHERE email=$1 AND type='reset' AND expires_at>NOW()",[u.email]);
    if(recent.rows.length){await client.query('ROLLBACK');return res.status(429).json({error:'A reset code is already active; wait five minutes.'});}
    const code=String(randomInt(100000,1000000));await client.query("INSERT INTO otp_codes(id,email,code,type,expires_at) VALUES($1,$2,$3,'reset',NOW()+INTERVAL '5 minutes')",[randomUUID(),u.email,code]);
    await sendOTP(u.email,code,'reset');await audit(client,req.userId,u.id,'password_reset_email');await client.query('COMMIT');res.json({message:'Reset code sent directly to the verified email.'});
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
router.put('/users/:id/tier',wrap(async(req,res)=>{
 const {tier,reason,months=6}=req.body;
 if(!['Free','Premium'].includes(tier)||typeof reason!=='string'||reason.trim().length<5||reason.length>200||!Number.isInteger(months)||months<1||months>12)return res.status(400).json({error:'Provide a reason and a 1–12 month grant.'});
 const client=await pool.connect();try{await client.query('BEGIN');const {rows}=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);const u=rows[0];
 if(!u||u.is_admin||(tier==='Free'&&u.subscription_source!=='admin')||(tier==='Premium'&&effectiveTier(u)!=='Free')){await client.query('ROLLBACK');return res.status(409).json({error:'Cannot overwrite existing paid/promo/admin access.'});}
 await client.query('UPDATE users SET subscription_tier=$1,subscription_expires_at=$2,subscription_source=$3 WHERE id=$4',[tier,tier==='Premium'?addMonthsClamped(new Date(),months):null,tier==='Premium'?'admin':'free',u.id]);await audit(client,req.userId,u.id,'plan_'+tier.toLowerCase(),reason.trim());await client.query('COMMIT');res.json({ok:true});
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
}));
export default router;
