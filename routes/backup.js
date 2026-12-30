import {requirePremium} from '../services/tier.js';
import express from 'express';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import {OAuth2Client} from 'google-auth-library';
import {query} from '../db/index.js';
import {authenticateToken} from '../middleware/auth.js';
import {runGoogleDriveBackupForUser,listDriveBackups,downloadDriveBackup} from '../workers/backupCron.js';
import {sealDriveToken,openDriveToken} from '../services/driveSecurity.js';
const router=express.Router();
const CLIENT_ID=process.env.GOOGLE_DRIVE_CLIENT_ID,CLIENT_SECRET=process.env.GOOGLE_DRIVE_CLIENT_SECRET;
const configured=!!CLIENT_ID&&!!CLIENT_SECRET;
const FRONTEND_URL=(process.env.FRONTEND_URL||'https://nidhiflow.in').split(',')[0].replace(/\/$/,'');
const REDIRECT_URI=process.env.GOOGLE_REDIRECT_URI||'https://api.nidhiflow.in/api/backup/google/callback';
const scope='https://www.googleapis.com/auth/drive.file';
const oauthClient=()=>new OAuth2Client(CLIENT_ID,CLIENT_SECRET,REDIRECT_URI);
const redirect=(res,status)=>res.redirect(FRONTEND_URL+'/dashboard/settings?gdrive='+status);
router.get('/google/callback',async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    const {code,state,error}=req.query;
    if(typeof state!=='string'||state.length>100)return redirect(res,'error');
    const found=await query('DELETE FROM drive_oauth_states WHERE state=$1 AND expires_at>NOW() RETURNING *',[state]);const pending=found.rows[0];
    if(!pending||error||typeof code!=='string'||!configured)return redirect(res,'error');
    const {tokens}=await oauthClient().getToken({code,codeVerifier:pending.verifier});
    if(!tokens.refresh_token)return redirect(res,'error');
    const updated=await query('UPDATE users SET google_drive_refresh_token=$1 WHERE id=$2 RETURNING id',[sealDriveToken(tokens.refresh_token),pending.user_id]);
    return redirect(res,updated.rowCount?'connected':'error');
  }catch(err){console.warn('[drive] OAuth callback failed:',err.name);return redirect(res,'error');}
});
// Old token-in-URL route is deliberately disabled; access tokens must never appear in URL/logs.
router.get('/google/connect',(req,res)=>res.status(405).json({error:'Open Settings to connect Google Drive securely'}));
router.use(authenticateToken);
router.use(rateLimit({windowMs:5*60*1000,limit:30,keyGenerator:req=>req.userId,standardHeaders:true,legacyHeaders:false}));
router.get('/google/status',async(req,res)=>{
  try{const {rows}=await query('SELECT google_drive_refresh_token FROM users WHERE id=$1',[req.userId]);res.json({configured,connected:configured&&!!rows[0]?.google_drive_refresh_token});}
  catch(err){res.status(500).json({error:'Unable to load Drive status'});}
});
router.post('/google/connect',requirePremium('backup'),async(req,res)=>{
  if(!configured)return res.status(503).json({error:'Google Drive backup is not configured'});
  try{
    const client=oauthClient(),{codeVerifier,codeChallenge}=await client.generateCodeVerifierAsync();
    const state=crypto.randomBytes(32).toString('base64url');
    await query('DELETE FROM drive_oauth_states WHERE expires_at<NOW() OR user_id=$1',[req.userId]);
    await query("INSERT INTO drive_oauth_states(state,user_id,verifier,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '10 minutes')",[state,req.userId,codeVerifier]);
    const url=client.generateAuthUrl({access_type:'offline',prompt:'consent',scope:[scope],state,code_challenge:codeChallenge,code_challenge_method:'S256'});
    res.set('Cache-Control','no-store').json({url});
  }catch(err){res.status(500).json({error:'Could not start Google Drive authorization'});}
});
router.post('/google/disconnect',async(req,res)=>{
  try{
    const {rows}=await query('SELECT google_drive_refresh_token FROM users WHERE id=$1',[req.userId]);
    await query('UPDATE users SET google_drive_refresh_token=NULL WHERE id=$1',[req.userId]);
    await query('DELETE FROM drive_oauth_states WHERE user_id=$1',[req.userId]);
    if(rows[0]?.google_drive_refresh_token&&configured){try{await oauthClient().revokeToken(openDriveToken(rows[0].google_drive_refresh_token));}catch{}}
    res.json({message:'Google Drive disconnected'});
  }catch{res.status(500).json({error:'Could not disconnect Google Drive'});}
});
router.post('/google/run-now',requirePremium('backup'),async(req,res)=>{
  try{const result=await runGoogleDriveBackupForUser(req.userId);res.json({message:'Backup uploaded to Google Drive',file:result});}
  catch(err){console.warn('[drive] Backup failed:',err.name);res.status(503).json({error:'Backup failed. Connect or reconnect Google Drive and try again.'});}
});
router.get('/google/files',async(req,res)=>{
  try{res.json({files:await listDriveBackups(req.userId)});}catch{res.status(503).json({error:'Could not list backups; reconnect Google Drive'});}
});
router.get('/google/files/:id',async(req,res)=>{
  try{const data=await downloadDriveBackup(req.userId,req.params.id);res.set('Cache-Control','no-store').json(data);}
  catch{res.status(400).json({error:'Could not download a valid Finly backup'});}
});
export default router;
