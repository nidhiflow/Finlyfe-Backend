import express from 'express';
import rateLimit from 'express-rate-limit';
import {createHash,randomUUID} from 'node:crypto';
import {generateRegistrationOptions,verifyRegistrationResponse,generateAuthenticationOptions,verifyAuthenticationResponse} from '@simplewebauthn/server';
import {query} from '../db/index.js';
import {authenticateToken} from '../middleware/auth.js';
const router=express.Router();
router.use(authenticateToken);
router.use(rateLimit({windowMs:5*60*1000,limit:30,keyGenerator:req=>req.userId,standardHeaders:true,legacyHeaders:false}));
const rpID=process.env.WEBAUTHN_RP_ID||'nidhiflow.in';
const allowedOrigins=(process.env.WEBAUTHN_ORIGINS||'https://nidhiflow.in,https://www.nidhiflow.in').split(',').map(s=>s.trim());
const configOrigin=(req,res,next)=>{
  const origin=req.get('origin');
  if(!origin||!allowedOrigins.includes(origin))return res.status(403).json({error:'Device unlock is available on the official Finly domain only'});
  req.passkeyOrigin=origin;res.set('Cache-Control','no-store');next();
};
router.use(configOrigin);
async function saveChallenge(req,purpose,challenge,credentialId=null){
  await query('DELETE FROM passkey_challenges WHERE expires_at<NOW()');
  const id=randomUUID();
  await query("INSERT INTO passkey_challenges(id,user_id,purpose,challenge,origin,credential_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,NOW()+INTERVAL '5 minutes')",[id,req.userId,purpose,challenge,req.passkeyOrigin,credentialId]);
  return id;
}
async function consumeChallenge(req,purpose){
  if(typeof req.body?.requestId!=='string')return null;
  const {rows}=await query('DELETE FROM passkey_challenges WHERE id=$1 AND user_id=$2 AND purpose=$3 AND origin=$4 AND expires_at>NOW() RETURNING *',[req.body.requestId,req.userId,purpose,req.passkeyOrigin]);
  return rows[0]||null;
}
router.post('/register/options',async(req,res)=>{
  try{
    const {rows}=await query('SELECT id,email,name FROM users WHERE id=$1',[req.userId]);const u=rows[0];
    if(!u)return res.status(401).json({error:'Session expired'});
    const credentials=await query('SELECT id,transports FROM passkey_credentials WHERE user_id=$1',[req.userId]);
    if(credentials.rows.length>=15)return res.status(409).json({error:'Device credential limit reached; remove an old credential first'});
    const options=await generateRegistrationOptions({rpName:'Finly',rpID,userID:new Uint8Array(createHash('sha256').update(u.id).digest()),userName:u.email,userDisplayName:u.name||u.email,attestationType:'none',
      authenticatorSelection:{authenticatorAttachment:'platform',residentKey:'preferred',userVerification:'required'},
      excludeCredentials:credentials.rows.map(c=>({id:c.id,transports:c.transports||[]})),timeout:60000});
    res.json({options,requestId:await saveChallenge(req,'register',options.challenge)});
  }catch(err){console.error('Passkey options:',err.name);res.status(500).json({error:'Device unlock setup failed'});}
});
router.post('/register/verify',async(req,res)=>{
  try{
    const pending=await consumeChallenge(req,'register');
    if(!pending)return res.status(400).json({error:'Expired or already-used device challenge'});
    const verified=await verifyRegistrationResponse({response:req.body.response,expectedChallenge:pending.challenge,expectedOrigin:pending.origin,expectedRPID:rpID,requireUserVerification:true});
    if(!verified.verified||!verified.registrationInfo?.userVerified)return res.status(400).json({error:'Device verification failed'});
    const c=verified.registrationInfo.credential;
    const result=await query('INSERT INTO passkey_credentials(id,user_id,public_key,counter,transports) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING RETURNING id',[c.id,req.userId,Buffer.from(c.publicKey).toString('base64'),c.counter,c.transports||[]]);
    if(!result.rowCount)return res.status(409).json({error:'Device credential already registered'});
    res.json({verified:true,credentialId:c.id});
  }catch(err){console.warn('Passkey registration rejected:',err.name);res.status(400).json({error:'Device verification failed'});}
});
router.post('/authenticate/options',async(req,res)=>{
  try{
    const {rows}=await query('SELECT id,transports FROM passkey_credentials WHERE id=$1 AND user_id=$2',[req.body.credentialId,req.userId]);
    if(!rows[0])return res.status(404).json({error:'Device credential not found; use MPIN or password'});
    const options=await generateAuthenticationOptions({rpID,userVerification:'required',allowCredentials:[{id:rows[0].id,transports:rows[0].transports||[]}],timeout:60000});
    res.json({options,requestId:await saveChallenge(req,'authenticate',options.challenge,rows[0].id)});
  }catch(err){res.status(500).json({error:'Device verification unavailable'});}
});
router.post('/authenticate/verify',async(req,res)=>{
  try{
    const pending=await consumeChallenge(req,'authenticate');
    if(!pending||pending.credential_id!==req.body.response?.id)return res.status(400).json({error:'Expired or invalid device challenge'});
    const {rows}=await query('SELECT * FROM passkey_credentials WHERE id=$1 AND user_id=$2',[pending.credential_id,req.userId]);const c=rows[0];
    if(!c)return res.status(404).json({error:'Device credential not found'});
    const verified=await verifyAuthenticationResponse({response:req.body.response,expectedChallenge:pending.challenge,expectedOrigin:pending.origin,expectedRPID:rpID,requireUserVerification:true,
      credential:{id:c.id,publicKey:new Uint8Array(Buffer.from(c.public_key,'base64')),counter:Number(c.counter),transports:c.transports||[]}});
    if(!verified.verified||!verified.authenticationInfo.userVerified)return res.status(400).json({error:'Device verification failed'});
    const update=await query('UPDATE passkey_credentials SET counter=$1,last_used_at=NOW() WHERE id=$2 AND user_id=$3 AND counter=$4 RETURNING id',[verified.authenticationInfo.newCounter,c.id,req.userId,c.counter]);
    if(!update.rowCount)return res.status(409).json({error:'Device credential changed; try again'});
    res.json({verified:true});
  }catch(err){console.warn('Passkey authentication rejected:',err.name);res.status(400).json({error:'Device verification failed'});}
});
router.delete('/:id',async(req,res)=>{
  try{await query('DELETE FROM passkey_credentials WHERE id=$1 AND user_id=$2',[req.params.id,req.userId]);res.json({message:'Device credential removed'});}catch(err){res.status(500).json({error:'Unable to remove credential'});}
});
export default router;
