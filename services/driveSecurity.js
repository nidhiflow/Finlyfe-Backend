import crypto from 'node:crypto';
const PREFIX='enc-v1:';
function key(){
  const secret=process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY||process.env.JWT_SECRET;
  if(!secret)throw Error('Drive encryption is not configured');
  return Buffer.from(crypto.hkdfSync('sha256',secret,'finly-drive-credentials','refresh-token-v1',32));
}
export function sealDriveToken(token){
  if(!token||typeof token!=='string')throw Error('Missing Drive refresh token');
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key(),iv);
  const encrypted=Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
  return PREFIX+[iv,cipher.getAuthTag(),encrypted].map(x=>x.toString('base64url')).join('.');
}
export function openDriveToken(value){
  if(typeof value!=='string'||!value)throw Error('Drive not connected');
  if(!value.startsWith(PREFIX))return value; // legacy plaintext token; upgraded after a successful refresh
  const parts=value.slice(PREFIX.length).split('.').map(x=>Buffer.from(x,'base64url'));
  if(parts.length!==3||parts[0].length!==12||parts[1].length!==16)throw Error('Invalid Drive credential');
  const d=crypto.createDecipheriv('aes-256-gcm',key(),parts[0]);d.setAuthTag(parts[1]);return Buffer.concat([d.update(parts[2]),d.final()]).toString('utf8');
}
export function driveMultipart(data){
  const boundary='finly_'+crypto.randomBytes(18).toString('hex');
  const metadata={name:'finly-backup-'+new Date().toISOString().slice(0,19).replace(/[:T]/g,'-')+'.json',mimeType:'application/json',appProperties:{finlyBackup:'true'}};
  const body=Buffer.from('--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(metadata)+'\r\n--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify(data)+'\r\n--'+boundary+'--\r\n','utf8');
  return {body,contentType:'multipart/related; boundary='+boundary};
}
