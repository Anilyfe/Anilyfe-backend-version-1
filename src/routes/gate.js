const express=require('express');
const rateLimit=require('express-rate-limit');
const crypto=require('crypto');
const {ok,fail,asyncHandler}=require('../lib/http');
const {recordSecurityEvent,blockIp,gateCookieToken,gateCookieFromReq,validGateCookie,constantTimeEqual,clientIp,loginLockStatus,recordWrongLogin,clearLoginLock}=require('../lib/security');
const prisma=require('../lib/prisma');
const {requireAuth,requireRole}=require('../middleware/auth');

const router=express.Router();
const gateLimiter=rateLimit({
  windowMs:15*60*1000,
  limit:30,
  standardHeaders:'draft-8',
  legacyHeaders:false,
  handler:async(req,res)=>{
    await recordSecurityEvent(req,'GATE_RATE_LIMITED','HIGH',{reason:'five gate attempts'});
    await blockIp(req,'GATE_RATE_LIMITED',{minutes:15});
    return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
  }
});

router.post('/honeypot',asyncHandler(async(req,res)=>{
  const route=String(req.body?.route||'').slice(0,160);
  await recordSecurityEvent(req,'LEGACY_STAFF_ROUTE_HIT','HIGH',{route});
  return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
}));

function normalizeGatePath(value){
  return String(value||'').trim().replace(/^#?\/+/,'').split('?')[0].replace(/\/+$/,'');
}

async function gateSetting(portal){
  try{
    const row=await prisma.gateSetting.findUnique({where:{gate:portal}});
    if(row)return {secretPath:normalizeGatePath(row.secretPath),passphraseHash:row.passphraseHash,version:row.version||1,source:'database'};
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not read gate setting:',error?.message||error);
  }
  return portal==='admin'
    ?{secretPath:normalizeGatePath(process.env.ADMIN_PATH),passphraseHash:String(process.env.ACCESS_GATE_HASH_ADMIN||''),version:1,source:'environment'}
    :{secretPath:normalizeGatePath(process.env.DEV_PATH),passphraseHash:String(process.env.ACCESS_GATE_HASH_DEV||''),version:1,source:'environment'};
}

async function seedGateSettings(){
  for(const portal of ['admin','developer']){
    const setting=await gateSetting(portal);
    if(setting.source==='database'||!setting.secretPath||!setting.passphraseHash)continue;
    await prisma.gateSetting.create({data:{gate:portal,secretPath:setting.secretPath,passphraseHash:setting.passphraseHash,version:1}}).catch(()=>{});
  }
}

function verifyGatePassword(password,storedHash){
  if(!storedHash||typeof storedHash!=='string')return false;
  const parts=storedHash.split(':');
  if(parts.length!==3||parts[0]!=='scrypt')return false;
  const salt=parts[1];
  const expected=Buffer.from(parts[2],'base64url');
  if(expected.length!==32)return false;
  const actual=crypto.scryptSync(String(password),salt,32);
  return crypto.timingSafeEqual(actual,expected);
}

router.get('/resolve',asyncHandler(async(req,res)=>{
  const route=normalizeGatePath(req.query.route);
  if(!route)return fail(res,400,'ROUTE_REQUIRED','A route is required.');
  await seedGateSettings();
  const devSetting=await gateSetting('developer');
  const adminSetting=await gateSetting('admin');
  const devPath=devSetting.secretPath;
  const adminPath=adminSetting.secretPath;
  if(!devPath&&!adminPath)return fail(res,503,'GATE_NOT_CONFIGURED','The access gate is not configured.');
  if(route===devPath){
    const passed=validGateCookie(gateCookieFromReq(req,'developer'),'developer',devSetting.version);
    return ok(res,{portal:'developer',requiresGate:true,passed});
  }
  if(route===adminPath){
    const passed=validGateCookie(gateCookieFromReq(req,'admin'),'admin',adminSetting.version);
    return ok(res,{portal:'admin',requiresGate:true,passed});
  }
  return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
}));

router.post('/verify',gateLimiter,asyncHandler(async(req,res)=>{
  const password=String(req.body?.password||'');
  const portal=String(req.body?.portal||'');
  if(!['admin','developer'].includes(portal))return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
  await seedGateSettings();
  const setting=await gateSetting(portal);
  if(!setting.passphraseHash)return fail(res,503,'GATE_NOT_CONFIGURED','The access gate is not configured.');
  const lockKey=`gate:${portal}:${clientIp(req)}`;
  const lockStatus=await loginLockStatus(lockKey);
  if(lockStatus.locked){
    return res.status(429).json({success:false,error:{code:'GATE_LOCKED',message:'Too many failed attempts. Please try again later.'}});
  }
  if(!password||!verifyGatePassword(password,setting.passphraseHash)){
    const lockResult=await recordWrongLogin(lockKey);
    await recordSecurityEvent(req,lockResult.locked?'GATE_LOCKOUT':'GATE_PASSWORD_FAILED','HIGH',{portal,attempts:lockResult.attempts});
    if(lockResult.locked){
      return res.status(429).json({success:false,error:{code:'GATE_LOCKED',message:'Too many failed attempts. Please try again later.'}});
    }
    return res.status(401).json({success:false,error:{code:'GATE_INVALID',message:'Access could not be verified.'}});
  }
  await clearLoginLock(lockKey);
  const token=gateCookieToken(portal,setting.version);
  if(!token)return fail(res,503,'GATE_NOT_CONFIGURED','The access gate is not configured.');
  const secure=process.env.NODE_ENV==='production';
  const cookieName=portal==='admin'?'anilyfe_gate_admin':'anilyfe_gate_dev';
  res.setHeader('Set-Cookie',`${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900${secure?'; Secure':''}`);
  return ok(res,{passed:true,expiresInSeconds:900});
}));

router.post('/logout',asyncHandler(async(req,res)=>{
  const secure=process.env.NODE_ENV==='production';
  res.setHeader('Set-Cookie',[
    `anilyfe_gate_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`,
    `anilyfe_gate_dev=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`
  ]);
  return ok(res,{passed:false});
}));

async function requireGatePass(req,res,next){
  const portal=req.originalUrl.startsWith('/api/developer')?'developer':'admin';
  await seedGateSettings();
  const setting=await gateSetting(portal);
  if(!setting.secretPath||!validGateCookie(gateCookieFromReq(req,portal),portal,setting.version))return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
  const roles=portal==='developer'?['DEVELOPER']:['ADMIN','SUPER_ADMIN'];
  return requireAuth(req,res,()=>requireRole(...roles)(req,res,next));
}

module.exports=router;
module.exports.requireGatePass=requireGatePass;
module.exports.gateSetting=gateSetting;
module.exports.seedGateSettings=seedGateSettings;
