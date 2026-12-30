import express from 'express';
import rateLimit from 'express-rate-limit';
import {randomUUID} from 'node:crypto';
import {pool} from '../db/index.js';
import {authenticateToken} from '../middleware/auth.js';
import {getEntitlement,addMonthsClamped,publicUser,FREE_FEATURES,PREMIUM_FEATURES} from '../services/tier.js';
const router=express.Router();router.use(authenticateToken);
const launchCode=(process.env.FINLY_LAUNCH_CODE||'PG1011').trim().toUpperCase().replace(/\s+/g,'');
router.get('/status',async(req,res)=>{
  try{const entitlement=await getEntitlement(req.userId);if(!entitlement)return res.status(404).json({error:'Account not found'});
    res.set('Cache-Control','no-store').json({...entitlement,launchMonths:6,launchCodeHint:launchCode,freeFeatures:FREE_FEATURES,premiumFeatures:PREMIUM_FEATURES});
  }catch(err){res.status(503).json({error:'Could not load access status'});}
});
router.post('/redeem',rateLimit({windowMs:15*60*1000,limit:10,keyGenerator:req=>req.userId,standardHeaders:true,legacyHeaders:false}),async(req,res)=>{
  const code=typeof req.body.code==='string'?req.body.code.trim().toUpperCase().replace(/\s+/g,''):'';
  if(code!==launchCode)return res.status(400).json({error:'Invalid promo code'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');const {rows}=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);const u=rows[0];
    if(!u){await client.query('ROLLBACK');return res.status(404).json({error:'Account not found'});}
    const prior=await client.query("SELECT id FROM coupon_redemptions WHERE user_id=$1",[req.userId]);
    if(prior.rows.length){await client.query('ROLLBACK');return res.status(409).json({error:'Your six-month launch offer was already redeemed'});}
    // Do not shorten or replace a valid prior paid/perpetual grant. The trial is once per account.
    if((u.subscription_tier==='Premium'||u.subscription_tier==='Pro')&&(!u.subscription_expires_at||new Date(u.subscription_expires_at)>new Date())){
      await client.query('ROLLBACK');return res.status(409).json({error:'You already have active full access. Your existing plan is unchanged.'});
    }
    const expiry=addMonthsClamped(new Date(),6);
    const updated=await client.query("UPDATE users SET subscription_tier='Premium',subscription_expires_at=$1,subscription_source='promo' WHERE id=$2 RETURNING *",[expiry.toISOString(),req.userId]);
    await client.query('INSERT INTO coupon_redemptions(id,user_id,code,expires_at) VALUES($1,$2,$3,$4)',[randomUUID(),req.userId,code,expiry.toISOString()]);
    await client.query('COMMIT');res.json({message:'Six months of full access activated. No payment or auto-renewal.',user:publicUser(updated.rows[0])});
  }catch(err){await client.query('ROLLBACK');console.error('Promo redemption failed',err.message);res.status(500).json({error:'Could not redeem promo code'});}finally{client.release();}
});
export default router;
