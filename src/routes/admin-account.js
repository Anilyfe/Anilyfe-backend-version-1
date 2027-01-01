const express=require('express');
const bcrypt=require('bcryptjs');
const {z}=require('zod');
const prisma=require('../lib/prisma');
const {ok,fail,asyncHandler}=require('../lib/http');
const {requireAuth,requireRole}=require('../middleware/auth');
const totp=require('../lib/totp');

const router=express.Router();
const STAFF_ROLES=['ADMIN','SUPER_ADMIN','DEVELOPER'];
const preferencesSchema=z.object({
  theme:z.enum(['system','light','dark']).optional(),
  emailNotifications:z.boolean().optional(),
  loginAlerts:z.boolean().optional()
}).strict();

function isPrimaryOwner(req){
  return req.user.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner===true;
}

router.use(requireAuth,requireRole(...STAFF_ROLES));

router.get('/profile',asyncHandler(async(req,res)=>{
  const user=await prisma.user.findUnique({
    where:{id:req.user.id},
    select:{id:true,email:true,firstName:true,lastName:true,phone:true,profileImageUrl:true,username:true,bio:true,role:true,isPrimaryOwner:true,totpEnabled:true,adminPreferences:true,createdAt:true}
  });
  return ok(res,user);
}));

router.patch('/profile',asyncHandler(async(req,res)=>{
  const parsed=z.object({
    firstName:z.string().trim().min(1).max(80).optional(),
    lastName:z.string().trim().min(1).max(80).optional(),
    username:z.string().trim().min(3).max(30).regex(/^[A-Za-z0-9_]+$/).nullable().optional(),
    bio:z.string().trim().max(500).nullable().optional(),
    profileImageUrl:z.string().url().max(2048).nullable().optional()
  }).strict().safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_PROFILE','Provide valid profile details.');
  const data={...parsed.data};
  if(data.username!==undefined)data.username=data.username?.toLowerCase()||null;
  if(data.profileImageUrl){
    const protocol=new URL(data.profileImageUrl).protocol;
    if(!['https:','http:'].includes(protocol))return fail(res,400,'INVALID_PROFILE_IMAGE','Profile image URL must use HTTP or HTTPS.');
  }
  try{
    const user=await prisma.user.update({
      where:{id:req.user.id},
      data,
      select:{id:true,email:true,firstName:true,lastName:true,phone:true,profileImageUrl:true,username:true,bio:true,role:true,isPrimaryOwner:true,totpEnabled:true,adminPreferences:true,createdAt:true}
    });
    return ok(res,user);
  }catch(error){
    if(error?.code==='P2002'&&String(error?.meta?.target||'').includes('username'))return fail(res,409,'USERNAME_TAKEN','That username is already in use.');
    throw error;
  }
}));

router.patch('/phone',asyncHandler(async(req,res)=>{
  const parsed=z.object({phone:z.string().trim().min(7).max(30).nullable(),currentPassword:z.string().min(1)}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_PHONE','Provide a valid phone number and confirm your password.');
  if(!(await bcrypt.compare(parsed.data.currentPassword,req.user.passwordHash)))return fail(res,401,'INVALID_PASSWORD','Password confirmation failed.');
  const user=await prisma.user.update({where:{id:req.user.id},data:{phone:parsed.data.phone},select:{id:true,phone:true}});
  await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'ADMIN_PHONE_UPDATED',targetType:'User',targetId:req.user.id,metadata:{},ipAddress:req.ip}});
  return ok(res,user);
}));

router.get('/preferences',asyncHandler(async(req,res)=>{
  const user=await prisma.user.findUnique({where:{id:req.user.id},select:{adminPreferences:true}});
  return ok(res,{theme:'system',emailNotifications:true,loginAlerts:true,...(user?.adminPreferences||{})});
}));

router.patch('/preferences',asyncHandler(async(req,res)=>{
  const parsed=preferencesSchema.safeParse(req.body||{});
  if(!parsed.success||!Object.keys(parsed.data||{}).length)return fail(res,400,'INVALID_PREFERENCES','Provide at least one supported preference.');
  const current=await prisma.user.findUnique({where:{id:req.user.id},select:{adminPreferences:true}});
  const preferences={theme:'system',emailNotifications:true,loginAlerts:true,...(current?.adminPreferences||{}),...parsed.data};
  await prisma.user.update({where:{id:req.user.id},data:{adminPreferences:preferences}});
  return ok(res,preferences);
}));

router.get('/sessions',asyncHandler(async(req,res)=>{
  const sessions=await prisma.adminSession.findMany({
    where:{userId:req.user.id,authVersion:req.user.authVersion,revokedAt:null,expiresAt:{gt:new Date()}},
    select:{id:true,ipAddress:true,userAgent:true,createdAt:true,lastSeenAt:true,expiresAt:true},
    orderBy:{lastSeenAt:'desc'}
  });
  return ok(res,sessions.map(session=>({...session,current:session.id===req.adminSession.id})));
}));

router.delete('/sessions/:id',asyncHandler(async(req,res)=>{
  const result=await prisma.adminSession.updateMany({
    where:{id:req.params.id,userId:req.user.id,revokedAt:null},
    data:{revokedAt:new Date()}
  });
  if(!result.count)return fail(res,404,'SESSION_NOT_FOUND','Active session not found.');
  const current=req.params.id===req.adminSession.id;
  if(current)require('../middleware/auth').clearSession(res);
  return ok(res,{revoked:true,current});
}));

router.get('/security-activity',asyncHandler(async(req,res)=>{
  const [logins,events,actions]=await Promise.all([
    prisma.adminLoginHistory.findMany({where:{userId:req.user.id},select:{success:true,ipAddress:true,userAgent:true,createdAt:true},orderBy:{createdAt:'desc'},take:20}),
    prisma.securityEvent.findMany({where:{userId:req.user.id},select:{type:true,severity:true,ip:true,path:true,method:true,createdAt:true},orderBy:{createdAt:'desc'},take:20}),
    prisma.auditLog.findMany({where:{actorUserId:req.user.id},select:{action:true,targetType:true,createdAt:true},orderBy:{createdAt:'desc'},take:20})
  ]);
  return ok(res,{logins,events,actions});
}));

router.post('/ownership/transfer',requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  if(!isPrimaryOwner(req))return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can transfer ownership.');
  const parsed=z.object({
    targetUserId:z.string().min(1),
    currentPassword:z.string().min(1),
    totpCode:z.string().regex(/^\d{6}$/),
    confirmation:z.literal('TRANSFER PRIMARY OWNERSHIP')
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_OWNERSHIP_TRANSFER','Confirm the transfer with your password, authenticator code, and exact confirmation phrase.');
  if(!(await bcrypt.compare(parsed.data.currentPassword,req.user.passwordHash)))return fail(res,401,'INVALID_PASSWORD','Password confirmation failed.');
  const secret=totp.decryptSecret(req.user.totpSecretEncrypted);
  if(!req.user.totpEnabled||!secret||!totp.verifyTotp(secret,parsed.data.totpCode))return fail(res,401,'INVALID_TOTP_CODE','Authenticator code is invalid.');
  const target=await prisma.user.findUnique({where:{id:parsed.data.targetUserId},select:{id:true,role:true,status:true,isPrimaryOwner:true}});
  if(!target||target.role!=='SUPER_ADMIN'||target.status!=='ACTIVE'||target.isPrimaryOwner)return fail(res,400,'INVALID_OWNERSHIP_TARGET','Choose another active Super Admin.');
  await prisma.$transaction(async tx=>{
    await tx.user.update({where:{id:req.user.id},data:{isPrimaryOwner:false}});
    await tx.user.update({where:{id:target.id},data:{isPrimaryOwner:true}});
    await tx.auditLog.create({data:{
      actorUserId:req.user.id,
      action:'PRIMARY_OWNERSHIP_TRANSFERRED',
      targetType:'User',
      targetId:target.id,
      metadata:{previousOwnerId:req.user.id,newOwnerId:target.id},
      ipAddress:req.ip
    }});
  });
  return ok(res,{transferred:true,previousOwnerId:req.user.id,newOwnerId:target.id});
}));

module.exports=router;
