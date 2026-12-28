const crypto=require('crypto');
const bcrypt=require('bcryptjs');
const prisma=require('./prisma');
const {audit}=require('./audit');
const {recordSecurityEvent}=require('./security');
const totp=require('./totp');

function normalizeGatePath(value){
  return String(value||'').trim().replace(/^#?\/+/,'').split('?')[0].replace(/\/+$/,'');
}

function scryptHash(passphrase){
  const salt=crypto.randomBytes(16).toString('base64url');
  const hash=crypto.scryptSync(String(passphrase),salt,32).toString('base64url');
  return `scrypt:${salt}:${hash}`;
}

function verifyScrypt(passphrase,stored){
  if(!stored||typeof stored!=='string')return false;
  const parts=stored.split(':');
  if(parts.length!==3||parts[0]!=='scrypt')return false;
  const expected=Buffer.from(parts[2],'base64url');
  if(expected.length!==32)return false;
  const actual=crypto.scryptSync(String(passphrase),parts[1],32);
  return crypto.timingSafeEqual(actual,expected);
}

function isObviousPassphrase(passphrase,secretPath){
  const lower=String(passphrase||'').trim().toLowerCase();
  if(lower.length<20)return true;
  if(/password|admin|developer|keyboard|qwerty|asdf|12345678|letmein|welcome|anilyfe123/i.test(lower))return true;
  const normalizedPath=normalizeGatePath(secretPath).toLowerCase();
  if(normalizedPath&&normalizedPath.length>=6&&lower.includes(normalizedPath))return true;
  return false;
}

function validGatePath(path,otherPath){
  const value=normalizeGatePath(path);
  if(value.length<8||value.length>120)return false;
  if(!/^[A-Za-z0-9._~-]+$/.test(value))return false;
  if(/^(admin|dev|developer|console|login|api|dashboard|auth|seller|buyer|marketplace|checkout|orders|cart|profile|settings|health)$/i.test(value))return false;
  const alnumCount=(value.match(/[A-Za-z0-9]/g)||[]).length;
  if(alnumCount<8)return false;
  if(value===normalizeGatePath(otherPath))return false;
  return true;
}

async function updateGateSetting(req,{gate,secretPath,passphrase,currentPassword,totpCode}){
  if(!await bcrypt.compare(String(currentPassword||''),req.user.passwordHash)){
    return {error:{status:401,code:'INVALID_PASSWORD',message:'Password confirmation failed.'}};
  }
  if(String(process.env.STAFF_2FA_REQUIRED||'false').toLowerCase()==='true'){
    const secret=totp.decryptSecret(req.user.totpSecretEncrypted);
    if(!secret||!totp.verifyTotp(secret,String(totpCode||''))){
      return {error:{status:401,code:'INVALID_TOTP_CODE',message:'A valid two-factor code is required.'}};
    }
  }
  const normalizedPath=normalizeGatePath(secretPath);
  const otherGate=gate==='admin'?'developer':'admin';
  const other=await prisma.gateSetting.findUnique({where:{gate:otherGate}});
  const envOther=otherGate==='admin'?process.env.ADMIN_PATH:process.env.DEV_PATH;
  if(!validGatePath(normalizedPath,other?.secretPath||envOther)){
    return {error:{status:400,code:'INVALID_GATE_PATH',message:'Use a random-looking path of at least 8 letters/digits, not a reserved word, and different from the other gate.'}};
  }
  if(isObviousPassphrase(passphrase,normalizedPath)){
    return {error:{status:400,code:'WEAK_PASSPHRASE',message:'Use a passphrase of at least 20 characters that is not obvious and does not contain the URL path.'}};
  }
  const current=await prisma.gateSetting.findUnique({where:{gate}});
  if(current&&verifyScrypt(passphrase,current.passphraseHash)){
    return {error:{status:400,code:'PASS_PHRASE_REUSED',message:'The new passphrase must differ from the old one.'}};
  }
  const passphraseHash=scryptHash(passphrase);
  const updated=await prisma.gateSetting.upsert({
    where:{gate},
    update:{secretPath:normalizedPath,passphraseHash,version:{increment:1},updatedBy:req.user.id},
    create:{gate,secretPath:normalizedPath,passphraseHash,version:1,updatedBy:req.user.id}
  });
  await prisma.blockedIp.updateMany({where:{reason:{contains:'GATE'}},data:{expiresAt:new Date()}}).catch(()=>{});
  await recordSecurityEvent(req,'GATE_SETTING_CHANGED','HIGH',{gate,version:updated.version});
  await audit(req,'GATE_SETTING_CHANGED','GateSetting',updated.id,{gate,version:updated.version});
  return {data:{gate,secretPath:updated.secretPath,version:updated.version}};
}

module.exports={normalizeGatePath,scryptHash,verifyScrypt,validGatePath,isObviousPassphrase,updateGateSetting};
