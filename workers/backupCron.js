import cron from 'node-cron';
import {OAuth2Client} from 'google-auth-library';
import {query} from '../db/index.js';
import {buildBackupData} from '../services/backupData.js';
import {openDriveToken,sealDriveToken,driveMultipart} from '../services/driveSecurity.js';
const CLIENT_ID=process.env.GOOGLE_DRIVE_CLIENT_ID;
const CLIENT_SECRET=process.env.GOOGLE_DRIVE_CLIENT_SECRET;
export async function getDriveAccessToken(userId,stored){
  if(!CLIENT_ID||!CLIENT_SECRET)throw Error('Drive backup is not configured');
  if(!stored){const {rows}=await query('SELECT google_drive_refresh_token FROM users WHERE id=$1',[userId]);stored=rows[0]?.google_drive_refresh_token;}
  if(!stored)throw Error('Google Drive is not connected');
  const refreshToken=openDriveToken(stored);
  const client=new OAuth2Client(CLIENT_ID,CLIENT_SECRET);
  client.setCredentials({refresh_token:refreshToken});
  const {token}=await client.getAccessToken();
  if(!token)throw Error('Google Drive connection expired; reconnect');
  if(!stored.startsWith('enc-v1:'))await query('UPDATE users SET google_drive_refresh_token=$1 WHERE id=$2 AND google_drive_refresh_token=$3',[sealDriveToken(refreshToken),userId,stored]);
  return token;
}
async function driveFetch(url,token,options={}){
  const r=await fetch(url,{...options,headers:{Authorization:'Bearer '+token,...options.headers},signal:AbortSignal.timeout(30000)});
  if(!r.ok)throw Error('Google Drive request failed ('+r.status+'); reconnect if necessary');
  return r;
}
export async function runGoogleDriveBackupForUser(userId,stored){
  const [token,backup]=await Promise.all([getDriveAccessToken(userId,stored),buildBackupData(userId)]);
  const {body,contentType}=driveMultipart(backup);
  const response=await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime',token,{method:'POST',headers:{'Content-Type':contentType},body});
  return response.json();
}
export async function listDriveBackups(userId){
  const token=await getDriveAccessToken(userId);
  const params=new URLSearchParams({q:"trashed = false and mimeType = 'application/json' and (name contains 'finly-backup-' or name contains 'finly-auto-backup-')",orderBy:'createdTime desc',pageSize:'100',fields:'nextPageToken,files(id,name,createdTime,size)'});
  const result=await driveFetch('https://www.googleapis.com/drive/v3/files?'+params,token);
  const data=await result.json();return data.files||[];
}
export async function downloadDriveBackup(userId,id){
  if(typeof id!=='string'||!/^[-_A-Za-z0-9]{5,200}$/.test(id))throw Error('Invalid backup file');
  const token=await getDriveAccessToken(userId);
  const meta=await (await driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?fields=id,name,size,mimeType,trashed',token)).json();
  if(meta.trashed||meta.mimeType!=='application/json'||!/^finly-(auto-)?backup-/.test(meta.name)||Number(meta.size)>40*1024*1024)throw Error('Invalid or oversized Finly backup');
  const data=await driveFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?alt=media',token);
  return data.json();
}
let running=false;
export async function runDailyGoogleDriveBackups(){
  if(running||!CLIENT_ID||!CLIENT_SECRET)return;
  running=true;
  try{
    const {rows}=await query("SELECT id,google_drive_refresh_token FROM users WHERE google_drive_refresh_token IS NOT NULL AND (is_admin OR (subscription_tier IN ('Pro','Premium') AND (subscription_expires_at IS NULL OR subscription_expires_at>NOW())))");
    for(const user of rows){
      try {await runGoogleDriveBackupForUser(user.id,user.google_drive_refresh_token);console.log('[drive] Daily backup completed');}
      catch(err){console.warn('[drive] Daily backup failed:',err.name);}
    }
  }catch(err){console.error('[drive] Worker failed:',err.name);}finally{running=false;}
}
export function initBackupCron(){cron.schedule('0 3 * * *',()=>void runDailyGoogleDriveBackups(),{timezone:'Asia/Kolkata'});}
