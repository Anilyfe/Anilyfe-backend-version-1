const express=require('express');
const {z}=require('zod');
const prisma=require('../lib/prisma');
const {ok,fail,asyncHandler}=require('../lib/http');
const {requireAuth,requireRole}=require('../middleware/auth');
const {audit}=require('../lib/audit');
const {recordSecurityEvent}=require('../lib/security');
const {updateGateSetting}=require('../lib/gate-settings');
const {gateSetting,seedGateSettings}=require('./gate');

const router=express.Router();
router.use(requireAuth,requireRole('DEVELOPER'));

router.get('/gate-settings',asyncHandler(async(req,res)=>{
  await seedGateSettings();
  const [adminGate,devGate]=await Promise.all([gateSetting('admin'),gateSetting('developer')]);
  return ok(res,{
    admin:{gate:'admin',secretPath:adminGate.secretPath,version:adminGate.version,source:adminGate.source},
    developer:{gate:'developer',secretPath:devGate.secretPath,version:devGate.version,source:devGate.source}
  });
}));

router.patch('/gate-settings',asyncHandler(async(req,res)=>{
  const parsed=z.object({
    gate:z.enum(['admin','developer']),
    secretPath:z.string().trim().min(8).max(120),
    passphrase:z.string().min(20),
    currentPassword:z.string().min(1),
    totpCode:z.string().optional()
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_GATE_SETTING','Provide valid gate settings and password confirmation.');
  const result=await updateGateSetting(req,parsed.data);
  if(result.error)return fail(res,result.error.status,result.error.code,result.error.message);
  const secure=process.env.NODE_ENV==='production';
  const cookieName=parsed.data.gate==='admin'?'anilyfe_gate_admin':'anilyfe_gate_dev';
  res.setHeader('Set-Cookie',`${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`);
  return ok(res,result.data);
}));

router.get('/overview',asyncHandler(async(req,res)=>{
  const [events,blocked,users,orders,pendingPayments]=await Promise.all([
    prisma.securityEvent.count(),
    prisma.blockedIp.count({where:{OR:[{permanent:true},{expiresAt:{gt:new Date()}}]}}),
    prisma.user.count(),
    prisma.order.count(),
    prisma.payment.count({where:{status:'PENDING'}}).catch(()=>0)
  ]);
  return ok(res,{security:{events,blockedIps:blocked},users,orders,pendingPayments,maintenance:await prisma.marketplaceSetting.findUnique({where:{key:'maintenance'}})});
}));

router.get('/security-events',asyncHandler(async(req,res)=>{
  const limit=Math.min(200,Math.max(1,Number(req.query.limit)||100));
  const severity=req.query.severity?String(req.query.severity).toUpperCase():null;
  const ip=req.query.ip?String(req.query.ip).slice(0,100):null;
  const rows=await prisma.securityEvent.findMany({
    where:{...(severity?{severity}:{}),...(ip?{ip}:{})},
    orderBy:{createdAt:'desc'},
    take:limit
  });
  return ok(res,rows);
}));

router.patch('/security-events/:id/handled',asyncHandler(async(req,res)=>{
  const parsed=z.object({handled:z.boolean()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_SECURITY_EVENT','Provide a handled boolean.');
  const row=await prisma.securityEvent.update({where:{id:req.params.id},data:{handled:parsed.data.handled}});
  await audit(req,'SECURITY_EVENT_HANDLED','SecurityEvent',row.id,{handled:row.handled});
  return ok(res,row);
}));

router.post('/blocked-ips',asyncHandler(async(req,res)=>{
  const parsed=z.object({ip:z.string().trim().min(3).max(100),reason:z.string().trim().min(3).max(500),permanent:z.boolean().optional(),minutes:z.number().int().min(1).max(525600).optional(),allowlisted:z.boolean().optional()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_BLOCK_REQUEST','Provide a valid IP, reason, and optional expiry.');
  const d=parsed.data;
  const row=await prisma.blockedIp.upsert({
    where:{ip:d.ip},
    update:{reason:d.reason,permanent:d.permanent||false,allowlisted:d.allowlisted||false,expiresAt:d.permanent?null:new Date(Date.now()+((d.minutes||15)*60*1000)),repeatCount:{increment:1}},
    create:{ip:d.ip,reason:d.reason,permanent:d.permanent||false,allowlisted:d.allowlisted||false,expiresAt:d.permanent?null:new Date(Date.now()+((d.minutes||15)*60*1000)),repeatCount:1}
  });
  await recordSecurityEvent(req,'IP_BLOCK_MANAGED','MEDIUM',{ip:d.ip,permanent:d.permanent||false});
  await audit(req,'IP_BLOCK_UPDATED','BlockedIp',row.id,{ip:d.ip,permanent:d.permanent||false,allowlisted:d.allowlisted||false});
  return ok(res,row);
}));

router.delete('/blocked-ips/:ip',asyncHandler(async(req,res)=>{
  const ip=String(req.params.ip||'').trim();
  await prisma.blockedIp.deleteMany({where:{ip}});
  await audit(req,'IP_BLOCK_REMOVED','BlockedIp',ip,{ip});
  return ok(res,{unblocked:true,ip});
}));

router.patch('/maintenance',asyncHandler(async(req,res)=>{
  const parsed=z.object({enabled:z.boolean(),message:z.string().trim().max(500).optional(),expectedAt:z.string().datetime().optional()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_MAINTENANCE_REQUEST','Provide a valid maintenance state.');
  const value={enabled:parsed.data.enabled,message:parsed.data.message||'',expectedAt:parsed.data.expectedAt||null};
  const row=await prisma.marketplaceSetting.upsert({where:{key:'maintenance'},update:{value},create:{key:'maintenance',value}});
  await audit(req,'MAINTENANCE_MODE_UPDATED','MarketplaceSetting',row.id,value);
  return ok(res,value);
}));

module.exports=router;
