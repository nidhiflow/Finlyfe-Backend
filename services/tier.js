import {query} from '../db/index.js';
export const FREE_ACCOUNT_LIMIT=1;
export const FREE_FEATURES=['One new tracked account','Manual income and expenses','Ledger history and corrections','Basic monthly dashboard'];
export const PREMIUM_FEATURES=['Additional accounts','Transfers','Recurring automation','Budgets','Savings goals','Advanced reports and calendar','Finly Score and insights','AI assistant','Receipt scanning and split receipts','Time Machine','Carry-forward preferences','Automatic cloud backups'];
export function effectiveTier(user,now=new Date()) {
  if(user?.is_admin)return 'Premium';
  if(!user||!['Pro','Premium'].includes(user.subscription_tier))return 'Free';
  if(user.subscription_expires_at&&!(new Date(user.subscription_expires_at)>now))return 'Free';
  return user.subscription_tier;
}
export function shownTier(tier,expiry=null,isAdmin=false){return effectiveTier({subscription_tier:tier,subscription_expires_at:expiry,is_admin:isAdmin});}
export async function getEntitlement(userId,client={query}){
  const {rows}=await client.query(`SELECT id,is_admin,subscription_tier,subscription_expires_at,subscription_source,
    EXISTS(SELECT 1 FROM coupon_redemptions WHERE user_id=users.id) AS promo_redeemed
    FROM users WHERE id=$1`,[userId]);
  const u=rows[0];if(!u)return null;
  const tier=effectiveTier(u);
  return {tier,premium:tier!=='Free',expiresAt:u.subscription_expires_at??null,source:u.is_admin?'admin':u.subscription_source??(u.promo_redeemed?'promo':tier==='Free'?'free':'legacy'),promoRedeemed:u.promo_redeemed,freeAccountLimit:FREE_ACCOUNT_LIMIT};
}
export function requirePremium(feature){
  return async(req,res,next)=>{
    try{const access=await getEntitlement(req.userId);if(!access)return res.status(401).json({error:'Session is no longer valid'});
      if(!access.premium)return res.status(403).json({error:feature+' requires Premium. Redeem your launch code or upgrade when checkout opens.',code:'PREMIUM_REQUIRED',feature});
      req.entitlement=access;next();
    }catch(err){console.error('Entitlement check failed',err.message);res.status(503).json({error:'Could not verify access. Try again.'});}
  };
}
export function addMonthsClamped(base,months){
  const d=new Date(base),day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+months);
  d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));return d;
}
export const publicUser=u=>({id:u.id,name:u.name,email:u.email,phone:u.phone??null,photo:u.photo??null,created_at:u.created_at,email_verified:!!u.email_verified,isAdmin:!!u.is_admin,subscription_tier:effectiveTier(u),subscription_expires_at:u.subscription_expires_at??null,subscription_source:u.subscription_source??null});
