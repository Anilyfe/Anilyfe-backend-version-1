const crypto=require('crypto');
const prisma=require('./prisma');

const SQLI_PATTERNS=[
  /\bunion\s+(all\s+)?select\b/i,
  /\bor\s+[0-9"'`]+\s*=\s*[0-9"'`]+\b/i,
  /['"`]\s*(or|and)\s+['"`]?[0-9]+['"`]?\s*=/i,
  /\b(?:drop|alter|truncate)\s+(?:table|database)\b/i,
  /\b(?:sleep|benchmark|pg_sleep)\s*\(/i,
  /\binformation_schema\b/i
];
const XSS_PATTERNS=[
  /<\s*script\b/i,
  /\bon(?:error|load|click|focus|pointerover)\s*=/i,
  /javascript\s*:/i,
  /<\s*(?:iframe|object|embed)\b/i
];

function clientIp(req){
  const forwarded=(req.headers['x-forwarded-for']||'').split(',')[0].trim();
  return forwarded||req.ip||req.socket?.remoteAddress||'unknown';
}

function isLocalRequest(req){
  const ip=clientIp(req).replace(/^::ffff:/,'');
  return ip==='127.0.0.1'||ip==='::1'||ip==='localhost'||ip.startsWith('192.168.')||ip.startsWith('10.')||ip.startsWith('172.');
}

function sanitizePayload(value){
  if(value===undefined||value===null)return null;
  let text=typeof value==='string'?value:JSON.stringify(value);
  text=text.replace(/("(?:password|passwordHash|token|code|secret|authorization)"\s*:\s*)"?[^,}"\]]*"?/gi,'$1"[REDACTED]');
  text=text.replace(/(password|token|secret|authorization|code)\s*[:=]\s*[^\s,&]+/gi,'$1=[REDACTED]');
  return text.slice(0,500);
}

function inspectText(value){
  const text=typeof value==='string'?value:JSON.stringify(value||{});
  if(SQLI_PATTERNS.some(pattern=>pattern.test(text)))return 'SQL_INJECTION';
  if(XSS_PATTERNS.some(pattern=>pattern.test(text)))return 'XSS_PATTERN';
  return null;
}

async function recordSecurityEvent(req,type,severity,payload){
  const data={
    type,
    severity:String(severity).toUpperCase(),
    ip:clientIp(req),
    userId:req.user?.id||null,
    role:req.user?.role||null,
    path:String(req.originalUrl||req.url||'').slice(0,500),
    method:String(req.method||'').toUpperCase(),
    userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,
    payloadSnippet:sanitizePayload(payload)
  };
  try{
    await prisma.securityEvent.create({data});
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not record security event:',error?.message||error);
  }
  return data;
}

async function isBlocked(req){
  const ip=clientIp(req);
  try{
    const row=await prisma.blockedIp.findUnique({where:{ip}});
    if(!row||row.allowlisted)return false;
    if(row.permanent)return true;
    if(row.expiresAt&&row.expiresAt>new Date())return true;
    if(row.expiresAt&&row.expiresAt<=new Date()){
      await prisma.blockedIp.delete({where:{ip}}).catch(()=>{});
    }
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not inspect blocked IP:',error?.message||error);
  }
  return false;
}

async function blockIp(req,reason,options={}){
  const ip=clientIp(req);
  try{
    const existing=await prisma.blockedIp.findUnique({where:{ip}});
    if(existing?.allowlisted)return false;
    const repeatCount=(existing?.repeatCount||0)+1;
    await prisma.blockedIp.upsert({
      where:{ip},
      update:{
        reason,
        permanent:Boolean(options.permanent),
        expiresAt:options.permanent?null:new Date(Date.now()+(options.minutes||15)*60*1000),
        repeatCount
      },
      create:{
        ip,
        reason,
        permanent:Boolean(options.permanent),
        expiresAt:options.permanent?null:new Date(Date.now()+((options.minutes||15)*60*1000)),
        repeatCount
      }
    });
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not block IP:',error?.message||error);
  }
  return true;
}

function constantTimeEqual(a,b){
  const left=Buffer.from(String(a||''));
  const right=Buffer.from(String(b||''));
  return left.length===right.length&&crypto.timingSafeEqual(left,right);
}

function gateCookieToken(portal='admin',version=1){
  const secret=process.env.SESSION_SECRET||process.env.JWT_SECRET;
  if(!secret)return null;
  const expires=Math.floor(Date.now()/1000)+15*60;
  const payload=Buffer.from(JSON.stringify({exp:expires,scope:'anilyfe-admin-gate',portal:String(portal),ver:Number(version)||1})).toString('base64url');
  const signature=crypto.createHmac('sha256',secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function validGateCookie(raw,portal='admin',expectedVersion=null){
  const secret=process.env.SESSION_SECRET||process.env.JWT_SECRET;
  if(!secret||!raw)return false;
  const parts=String(raw).split('.');
  if(parts.length!==2)return false;
  const signature=crypto.createHmac('sha256',secret).update(parts[0]).digest('base64url');
  if(!constantTimeEqual(parts[1],signature))return false;
  try{
    const payload=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
    if(payload.scope!=='anilyfe-admin-gate'||payload.portal!==String(portal)||Number(payload.exp)<=Math.floor(Date.now()/1000))return false;
    if(expectedVersion!==null&&expectedVersion!==undefined&&Number(payload.ver||1)!==Number(expectedVersion))return false;
    return true;
  }catch{
    return false;
  }
}

function gateCookieFromReq(req,portal='admin'){
  const cookieName=portal==='developer'? 'anilyfe_gate_dev':'anilyfe_gate_admin';
  const raw=(req.headers.cookie||'').match(new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`))?.[1];
  return raw?decodeURIComponent(raw):null;
}

function lockSettings(){
  const max=Math.max(1,Math.min(20,Number(process.env.MAX_WRONG_TRIES||3)||3));
  const minutes=Math.max(1,Math.min(1440,Number(process.env.LOCKOUT_MINUTES||15)||15));
  return {max,minutes};
}

async function loginLockStatus(key){
  try{
    const row=await prisma.loginLock.findUnique({where:{lockKey:String(key).slice(0,200)}});
    if(!row)return {locked:false,attempts:0};
    if(row.expiresAt&&row.expiresAt>new Date())return {locked:true,attempts:row.attempts,expiresAt:row.expiresAt};
    if(row.expiresAt&&row.expiresAt<=new Date())await prisma.loginLock.delete({where:{lockKey:String(key).slice(0,200)}}).catch(()=>{});
    return {locked:false,attempts:0};
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not inspect login lock:',error?.message||error);
    return {locked:false,attempts:0};
  }
}

async function recordWrongLogin(key){
  const {max,minutes}=lockSettings();
  const lockKey=String(key).slice(0,200);
  try{
    const row=await prisma.loginLock.upsert({
      where:{lockKey},
      update:{attempts:{increment:1}},
      create:{lockKey,attempts:1}
    });
    if(row.attempts>=max){
      await prisma.loginLock.update({where:{lockKey},data:{expiresAt:new Date(Date.now()+minutes*60*1000)}});
      return {locked:true,attempts:row.attempts};
    }
    return {locked:false,attempts:row.attempts};
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not record login lock:',error?.message||error);
    return {locked:false,attempts:0};
  }
}

async function clearLoginLock(key){
  try{await prisma.loginLock.delete({where:{lockKey:String(key).slice(0,200)}}).catch(()=>{});}catch{}
}

async function securityMiddleware(req,res,next){
  if(req.originalUrl?.startsWith('/api/payments/webhook')||req.originalUrl?.startsWith('/api/withdrawals/webhook'))return next();
  if(isLocalRequest(req)||process.env.NODE_ENV!=='production')return next();
  if(await isBlocked(req)){
    await recordSecurityEvent(req,'IP_BLOCKED','HIGH',{reason:'blocked-ip'});
    return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
  }
  const sources=[req.query,req.params,req.body,req.headers['user-agent'],req.headers['referer']];
  for(const source of sources){
    const detected=inspectText(source);
    if(detected){
      await recordSecurityEvent(req,detected,'HIGH',source);
      await blockIp(req,detected,{minutes:15});
      return res.status(400).json({success:false,error:{code:'REQUEST_REJECTED',message:'The request was rejected.'}});
    }
  }
  const honeypots=['/admin','/dev','/console','/.env','/phpmyadmin','/wp-admin','/wp-login','/database','/server-status'];
  if(honeypots.some(path=>req.path.toLowerCase().startsWith(path))){
    await recordSecurityEvent(req,'HONEYPOT_ROUTE','HIGH',{path:req.path});
    await blockIp(req,'HONEYPOT_ROUTE',{minutes:15});
    return res.status(404).json({success:false,error:{code:'NOT_FOUND',message:'Not found.'}});
  }
  next();
}

module.exports={
  securityMiddleware,
  recordSecurityEvent,
  blockIp,
  isBlocked,
  clientIp,
  constantTimeEqual,
  gateCookieToken,
  validGateCookie,
  gateCookieFromReq,
  sanitizePayload,
  loginLockStatus,
  recordWrongLogin,
  clearLoginLock
};
