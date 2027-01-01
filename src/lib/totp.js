const crypto=require('crypto');
const {authenticator}=require('otplib');

function encryptionKey(){
  const secret=process.env.JWT_SECRET;
  if(!secret)return null;
  return crypto.createHash('sha256').update(`anilyfe-totp:${secret}`).digest();
}

function encryptSecret(secret){
  const key=encryptionKey();
  if(!key)throw new Error('JWT_SECRET is required for TOTP encryption.');
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const encrypted=Buffer.concat([cipher.update(String(secret),'utf8'),cipher.final()]);
  return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptSecret(value){
  const key=encryptionKey();
  if(!key||typeof value!=='string'||!value.startsWith('v1:'))return null;
  const parts=value.split(':');
  if(parts.length!==4)return null;
  try{
    const iv=Buffer.from(parts[1],'base64url');
    const tag=Buffer.from(parts[2],'base64url');
    const encrypted=Buffer.from(parts[3],'base64url');
    const decipher=crypto.createDecipheriv('aes-256-gcm',key,iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted),decipher.final()]).toString('utf8');
  }catch{
    return null;
  }
}

function createTotpSetup(){
  const secret=authenticator.generateSecret();
  return {secret,encrypted:encryptSecret(secret),otpauthUrl:authenticator.keyuri('ANILyfe Staff','ANILyfe',secret)};
}

function verifyTotp(secret,code){
  if(!secret||!code)return false;
  return authenticator.check(String(code).replace(/\s/g,''),secret);
}

function staffRoleRequiresTotp(role){
  return role==='ADMIN'||role==='SUPER_ADMIN'||role==='DEVELOPER';
}

function createBackupCodes(count=8){
  return Array.from({length:count},()=>crypto.randomBytes(5).toString('hex').toLowerCase());
}

function hashBackupCode(code){
  return crypto.createHash('sha256').update(String(code).trim().toLowerCase()).digest('hex');
}

function createPendingToken(userId){
  const secret=process.env.JWT_SECRET;
  if(!secret)throw new Error('JWT_SECRET is required.');
  const payload=Buffer.from(JSON.stringify({sub:String(userId),exp:Math.floor(Date.now()/1000)+600,scope:'anilyfe-totp-pending'})).toString('base64url');
  const signature=crypto.createHmac('sha256',secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function setPendingToken(res,userId){
  const secure=process.env.NODE_ENV==='production';
  const token=createPendingToken(userId);
  res.setHeader('Set-Cookie',`anilyfe_totp_pending=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure?'; Secure':''}`);
}

function pendingTokenFromReq(req){
  const raw=(req.headers.cookie||'').match(/(?:^|;\s*)anilyfe_totp_pending=([^;]+)/)?.[1];
  return raw?decodeURIComponent(raw):null;
}

function validPendingToken(raw){
  const secret=process.env.JWT_SECRET;
  if(!secret||!raw)return null;
  const parts=String(raw).split('.');
  if(parts.length!==2)return null;
  const signature=crypto.createHmac('sha256',secret).update(parts[0]).digest('base64url');
  const actual=Buffer.from(signature);const expected=Buffer.from(parts[1]);
  if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))return null;
  try{
    const payload=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
    if(payload.scope!=='anilyfe-totp-pending'||Number(payload.exp)<=Math.floor(Date.now()/1000))return null;
    return String(payload.sub);
  }catch{return null;}
}

module.exports={createTotpSetup,decryptSecret,encryptSecret,verifyTotp,staffRoleRequiresTotp,createBackupCodes,hashBackupCode,createPendingToken,setPendingToken,pendingTokenFromReq,validPendingToken};
