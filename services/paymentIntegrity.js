import crypto from 'node:crypto';
import {pool} from '../db/index.js';
export function validSignature(secret,data,signature){
  if(!secret||typeof signature!=='string'||!/^\w{64}$/.test(signature)||!/^[0-9a-f]{64}$/i.test(signature))return false;
  const expected=crypto.createHmac('sha256',secret).update(data).digest();
  return crypto.timingSafeEqual(expected,Buffer.from(signature,'hex'));
}
export function verifyCapturedPayment(row,p,{qr=false}={}){
  if(!p||typeof p.id!=='string'||p.status!=='captured'||p.currency!=='INR'||Number(p.amount)!==Number(row.amount))
    throw Error('Payment is not captured for the expected amount and currency');
  if(!qr&&p.order_id!==row.order_id)throw Error('Payment does not match the requested order');
  return p.id;
}
export function extendPlanExpiry(base,cycle){
  if(!['monthly','yearly'].includes(cycle))throw Error('Invalid billing cycle');
  const d=new Date(base),day=d.getUTCDate();
  d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+(cycle==='yearly'?12:1));
  d.setUTCDate(Math.min(day,new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()));
  return d;
}
export async function markPaymentPaid(paymentRow,razorpayPaymentId){
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const {rows}=await client.query('SELECT * FROM payments WHERE id=$1 FOR UPDATE',[paymentRow.id]);
    const row=rows[0];if(!row)throw Error('Payment not found');
    if(row.status==='paid'){
      if(row.razorpay_payment_id&&row.razorpay_payment_id!==razorpayPaymentId)throw Error('Payment already matched another capture');
      await client.query('COMMIT');return;
    }
    const user=await client.query('SELECT subscription_tier,subscription_expires_at FROM users WHERE id=$1 FOR UPDATE',[row.user_id]);if(!user.rows[0])throw Error('User not found');
    const u=user.rows[0];
    const duplicate=await client.query('SELECT id FROM payments WHERE razorpay_payment_id=$1 AND id<>$2 AND status=\'paid\'',[razorpayPaymentId,row.id]);
    if(duplicate.rows.length)throw Error('Capture already redeemed');
    const now=new Date(),prior=u.subscription_expires_at?new Date(u.subscription_expires_at):null;
    // Admin-assigned perpetual/Pro plans must not be downgraded by a purchase.
    if(u.subscription_tier!=='Pro'&&!(u.subscription_tier===row.plan&&!prior)){
      const base=u.subscription_tier===row.plan&&prior&&prior>now?prior:now;
      const expiry=extendPlanExpiry(base,row.billing_cycle);
      await client.query("UPDATE users SET subscription_tier=$1,subscription_expires_at=$2,subscription_source='paid' WHERE id=$3",[row.plan,expiry.toISOString(),row.user_id]);
    }
    await client.query("UPDATE payments SET status='paid',razorpay_payment_id=$1,updated_at=NOW() WHERE id=$2",[razorpayPaymentId,row.id]);
    await client.query('COMMIT');
  }catch(err){await client.query('ROLLBACK');throw err;}finally{client.release();}
}
