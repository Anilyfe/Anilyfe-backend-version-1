const express=require('express'); const bcrypt=require('bcryptjs'); const crypto=require('crypto'); const jwt=require('jsonwebtoken'); const {Resend}=require('resend'); const rateLimit=require('express-rate-limit'); const {z}=require('zod'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler}=require('../lib/http'); const {sign,setSession,clearSession,issueSession,requireAuth}=require('../middleware/auth'); const {notify}=require('../lib/notifications'); const {hashEmailOtp,sendEmailOtp,isEmailOtpValid,isPendingEmailTargetMatch}=require('../lib/email-otp');
const router=express.Router();
const {recordSecurityEvent,loginLockStatus,recordWrongLogin,clearLoginLock}=require('../lib/security');
const totp=require('../lib/totp');
const {resolveUserPermissions}=require('../lib/rbac');
const resetLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:'draft-8',legacyHeaders:false});
const loginLimiter=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-8',legacyHeaders:false,handler:(req,res)=>fail(res,429,'LOGIN_RATE_LIMITED','Too many sign-in attempts. Please wait before trying again.')});
const strongStaffPassword=z.string().min(14).max(128).regex(/[a-z]/).regex(/[A-Z]/).regex(/[0-9]/).regex(/[^A-Za-z0-9]/);

const register=z.object({email:z.string().email(),password:z.string().min(8),firstName:z.string().min(1),lastName:z.string().min(1),phone:z.string().optional(),country:z.string().default('Nigeria'),state:z.string().optional(),city:z.string().optional(),lga:z.string().optional(),accountType:z.enum(['BUYER','SELLER']).default('BUYER'),businessName:z.string().trim().min(2).optional(),category:z.string().trim().optional()});
const otpLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:'draft-8',legacyHeaders:false});
router.post('/register',otpLimiter,asyncHandler(async(req,res)=>{
  const d=register.parse(req.body),email=d.email.toLowerCase();
  if(d.accountType==='SELLER')return fail(res,400,'SELLER_APPLICATION_REQUIRED','Create a buyer account, accept the seller policy, then submit a seller application.');
  const authHeader=String(req.headers.authorization||'');const cookieToken=String(req.headers.cookie||'').match(/(?:^|;\s*)anilyfe_access=([^;]+)/)?.[1];
  const sessionToken=authHeader.startsWith('Bearer ')?authHeader.slice(7):cookieToken?decodeURIComponent(cookieToken):'';
  if(sessionToken){try{jwt.verify(sessionToken,process.env.JWT_SECRET);return fail(res,409,'ALREADY_AUTHENTICATED','Log out before creating another account. Use Become a Seller to upgrade your current account.');}catch{}}
  if(d.accountType==='SELLER'&&!d.businessName)return fail(res,400,'BUSINESS_NAME_REQUIRED','A store name is required to create a seller account.');
  if(await prisma.user.findUnique({where:{email}}))return fail(res,409,'EMAIL_EXISTS','An account with this email already exists.');
  const passwordHash=await bcrypt.hash(d.password,12);
  const verificationEnabled=String(process.env.SIGNUP_EMAIL_VERIFICATION||'false').toLowerCase()==='true';
  let code=null,codeHash=null,codeExpiresAt=null;
  if(verificationEnabled){
    if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'EMAIL_VERIFICATION_UNAVAILABLE','Email verification is temporarily unavailable.');
    code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
    codeHash=hashEmailOtp(code,process.env.JWT_SECRET);
    codeExpiresAt=new Date(Date.now()+10*60*1000);
    try{
      await sendEmailOtp({client:new Resend(process.env.RESEND_API_KEY),from:process.env.EMAIL_FROM,to:email,subject:'Verify your ANILyfe email',text:`Your ANILyfe verification code is ${code}. It expires in 10 minutes.`});
    }catch{
      return fail(res,503,'EMAIL_SEND_FAILED','We could not send a verification email. Check the Resend API key and verified sender address.');
    }
  }
  const account=await prisma.$transaction(async tx=>{
    const created=await tx.user.create({data:{email,passwordHash,firstName:d.firstName,lastName:d.lastName,phone:d.phone,country:d.country,state:d.state,city:d.city,lga:d.lga,role:d.accountType,emailVerifiedAt:verificationEnabled?null:new Date(),emailVerificationCodeHash:codeHash,emailVerificationExpiresAt:codeExpiresAt}});
    await tx.cart.create({data:{userId:created.id}});
    return {user:created,seller:null};
  });
  if(verificationEnabled)return ok(res,{verificationRequired:true,email:account.user.email},201);
  await issueSession(req,res,account.user);
  return ok(res,{verificationRequired:false,user:{id:account.user.id,email:account.user.email,firstName:account.user.firstName,lastName:account.user.lastName,role:account.user.role}},201);
}));
router.post('/verify-email',otpLimiter,asyncHandler(async(req,res)=>{const d=z.object({email:z.string().email(),code:z.string().regex(/^\d{6}$/)}).parse(req.body||{});const user=await prisma.user.findUnique({where:{email:d.email.toLowerCase()}});if(!user)return fail(res,400,'INVALID_VERIFICATION_CODE','The code is invalid or expired.');if(user.emailVerifiedAt)return fail(res,409,'EMAIL_ALREADY_VERIFIED','This email is already verified.');if(!isEmailOtpValid({storedHash:user.emailVerificationCodeHash,code:d.code,secret:process.env.JWT_SECRET,expiresAt:user.emailVerificationExpiresAt}))return fail(res,400,'INVALID_VERIFICATION_CODE','The code is invalid or expired.');const u=await prisma.user.update({where:{id:user.id},data:{emailVerifiedAt:new Date(),emailVerificationCodeHash:null,emailVerificationExpiresAt:null,pendingEmailChange:null}});if(u.status==='PENDING')return ok(res,{verified:true,pendingApproval:true});await issueSession(req,res,u);return ok(res,{user:{id:u.id,email:u.email,firstName:u.firstName,lastName:u.lastName,role:u.role}})}));
router.post('/resend-verification',otpLimiter,asyncHandler(async(req,res)=>{const email=String(req.body?.email||'').trim().toLowerCase();if(!z.string().email().safeParse(email).success)return fail(res,400,'VALIDATION_ERROR','Enter a valid email address.');const user=await prisma.user.findUnique({where:{email}});if(user&&!user.emailVerifiedAt){if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'EMAIL_VERIFICATION_UNAVAILABLE','Email verification is temporarily unavailable.');const code=String(crypto.randomInt(0,1000000)).padStart(6,'0'),hash=hashEmailOtp(code,process.env.JWT_SECRET);await prisma.user.update({where:{id:user.id},data:{emailVerificationCodeHash:hash,emailVerificationExpiresAt:new Date(Date.now()+10*60*1000),pendingEmailChange:null}});try{await sendEmailOtp({client:new Resend(process.env.RESEND_API_KEY),from:process.env.EMAIL_FROM,to:email,subject:'Your ANILyfe verification code',text:`Your ANILyfe verification code is ${code}. It expires in 10 minutes.`});}catch{await prisma.user.update({where:{id:user.id},data:{emailVerificationCodeHash:null,emailVerificationExpiresAt:null,pendingEmailChange:null}});return fail(res,503,'EMAIL_SEND_FAILED','We could not send a verification email. Please try again later.');}}return ok(res,{message:'If the account needs verification, a new code has been sent.'})}));
const adminApplication=z.object({email:z.string().email(),password:z.string().min(12),firstName:z.string().trim().min(1),lastName:z.string().trim().min(1)});
router.post('/admin-application',otpLimiter,asyncHandler(async(req,res)=>{
  return fail(res,410,'ADMIN_INVITATION_REQUIRED','Administrator access is available by invitation only.');
  const d=adminApplication.parse(req.body);
  const email=d.email.toLowerCase();
  if(await prisma.user.findUnique({where:{email}}))return fail(res,409,'EMAIL_EXISTS','An account with this email already exists.');
  if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'EMAIL_VERIFICATION_UNAVAILABLE','Email verification is temporarily unavailable.');
  const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  const emailVerificationCodeHash=hashEmailOtp(code,process.env.JWT_SECRET);
  const emailVerificationExpiresAt=new Date(Date.now()+10*60*1000);
  try{
    await sendEmailOtp({client:new Resend(process.env.RESEND_API_KEY),from:process.env.EMAIL_FROM,to:email,subject:'Verify your ANILyfe administrator application',text:`Your ANILyfe verification code is ${code}. It expires in 10 minutes.`});
  }catch{
    return fail(res,503,'EMAIL_SEND_FAILED','We could not send a verification email. Check the Resend API key and verified sender address.');
  }
  const passwordHash=await bcrypt.hash(d.password,12);
  const application=await prisma.$transaction(async tx=>{
    const user=await tx.user.create({data:{email,passwordHash,firstName:d.firstName,lastName:d.lastName,role:'BUYER',status:'PENDING',emailVerifiedAt:null,emailVerificationCodeHash,emailVerificationExpiresAt}});
    const record=await tx.adminApplication.create({data:{userId:user.id}});
    await tx.notification.create({data:{audienceRole:'SUPER_ADMIN',type:'ADMIN_APPLICATION',title:'Admin application received',message:`${user.firstName} ${user.lastName} submitted an admin application.`,data:{applicationId:record.id}}});
    return record;
  });
  return ok(res,{application:{id:application.id,status:application.status},verificationRequired:true,email},201);
}));
router.post('/login',loginLimiter,asyncHandler(async(req,res)=>{
  const {email,password}=req.body||{};
  const normalizedEmail=String(email||'').trim().toLowerCase();
  const u=await prisma.user.findUnique({where:{email:normalizedEmail}});
  const isStaff=Boolean(u&&['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(u.role));
  const loginKey=isStaff?`staff:${u.id}:${req.ip||'unknown'}`:null;
  if(loginKey){
    const lock=await loginLockStatus(loginKey);
    if(lock.locked)return fail(res,429,'LOGIN_TEMPORARILY_LOCKED','Sign-in is temporarily locked. Try again later.');
  }
  if(!u||!(await bcrypt.compare(String(password||''),u.passwordHash))){
    if(isStaff){
      await prisma.adminLoginHistory.create({data:{userId:u.id,ipAddress:req.ip||null,userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,success:false}}).catch(()=>{});
      await recordWrongLogin(loginKey);
      await recordSecurityEvent(req,'ADMIN_LOGIN_FAILED','HIGH',{userId:u.id});
    }
    return fail(res,401,'INVALID_CREDENTIALS','Email or password is incorrect.');
  }
  if(!u.emailVerifiedAt)return fail(res,403,'EMAIL_NOT_VERIFIED','Verify your email address before signing in.');
  if(u.status==='PENDING')return fail(res,403,'ADMIN_APPLICATION_PENDING','Your administrator application is awaiting super-admin approval.');
  if(u.status!=='ACTIVE')return fail(res,403,'ACCOUNT_INACTIVE','This account is not active.');
  if(totp.staffRoleRequiresTotp(u.role)){
    totp.setPendingToken(res,u.id);
    return ok(res,{totpRequired:true,totpSetupRequired:!u.totpEnabled});
  }
  if(isStaff){
    const previousLogin=await prisma.adminLoginHistory.findFirst({
      where:{userId:u.id,success:true},
      orderBy:{createdAt:'desc'}
    });
    if(previousLogin?.ipAddress&&req.ip&&previousLogin.ipAddress!==req.ip){
      await recordSecurityEvent(req,'ADMIN_LOGIN_NEW_IP','HIGH',{userId:u.id,previousIp:previousLogin.ipAddress,currentIp:req.ip});
    }
    await clearLoginLock(loginKey);
    await prisma.adminLoginHistory.create({data:{userId:u.id,ipAddress:req.ip||null,userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,success:true}}).catch(()=>{});
  }
  const permissions=isStaff?await resolveUserPermissions(u):[];
  await issueSession(req,res,u);
  return ok(res,{user:{id:u.id,email:u.email,firstName:u.firstName,lastName:u.lastName,role:u.role,adminRoleId:u.adminRoleId||null,mustChangePassword:Boolean(u.mustChangePassword),permissions}});
}));
router.post('/admin/activate',otpLimiter,asyncHandler(async(req,res)=>{
  const parsed=z.object({
    token:z.string().min(32).max(128),
    firstName:z.string().trim().min(1).max(80),
    lastName:z.string().trim().min(1).max(80),
    password:strongStaffPassword
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_ADMIN_ACTIVATION','Enter your name and a password with at least 14 characters, including uppercase, lowercase, a number, and a symbol.');
  const tokenHash=crypto.createHash('sha256').update(parsed.data.token).digest('hex');
  const now=new Date();
  const result=await prisma.$transaction(async tx=>{
    const invitation=await tx.adminInvitation.findUnique({where:{tokenHash}});
    if(!invitation||invitation.status!=='PENDING'||invitation.expiresAt<=now)return {error:{status:410,code:'INVITATION_EXPIRED',message:'This invitation is invalid or has expired. Ask the administrator to send a new one.'}};
    const existing=await tx.user.findUnique({where:{email:invitation.email}});
    if(existing&&(existing.role!=='BUYER'||existing.status!=='ACTIVE'))return {error:{status:409,code:'ACCOUNT_EXISTS',message:'This email is already associated with an account that cannot be activated as an administrator.'}};
    const claimed=await tx.adminInvitation.updateMany({
      where:{id:invitation.id,status:'PENDING',expiresAt:{gt:now}},
      data:{status:'ACCEPTED',acceptedAt:now}
    });
    if(claimed.count!==1)return {error:{status:409,code:'INVITATION_USED',message:'This invitation has already been used. Ask the administrator to send a new one.'}};
    const passwordHash=await bcrypt.hash(parsed.data.password,12);
    if(existing){
      const user=await tx.user.update({
        where:{id:existing.id},
        data:{firstName:parsed.data.firstName,lastName:parsed.data.lastName,passwordHash,role:invitation.role,status:'ACTIVE',emailVerifiedAt:existing.emailVerifiedAt||now,adminPermissions:invitation.role==='ADMIN'?invitation.permissionKeys:[],adminRoleId:null,mustChangePassword:false,authVersion:{increment:1}}
      });
      await tx.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_INVITATION_ACCEPTED',targetType:'AdminInvitation',targetId:invitation.id,metadata:{role:invitation.role},ipAddress:req.ip}});
      return {user};
    }
    const user=await tx.user.create({
      data:{email:invitation.email,firstName:parsed.data.firstName,lastName:parsed.data.lastName,passwordHash,role:invitation.role,status:'ACTIVE',emailVerifiedAt:now,adminPermissions:invitation.role==='ADMIN'?invitation.permissionKeys:[],mustChangePassword:false}
    });
    await tx.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_INVITATION_ACCEPTED',targetType:'AdminInvitation',targetId:invitation.id,metadata:{role:invitation.role},ipAddress:req.ip}});
    return {user};
  });
  if(result.error)return fail(res,result.error.status,result.error.code,result.error.message);
  await recordSecurityEvent(req,'ADMIN_INVITATION_ACCEPTED','MEDIUM',{userId:result.user.id});
  return ok(res,{activated:true,email:result.user.email});
}));
router.post('/admin/totp/setup',otpLimiter,asyncHandler(async(req,res)=>{
  const pendingUserId=totp.validPendingToken(totp.pendingTokenFromReq(req));
  if(!pendingUserId)return fail(res,401,'TOTP_SESSION_EXPIRED','Start sign-in again.');
  const user=await prisma.user.findUnique({where:{id:pendingUserId}});
  if(!user||!['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(user.role)||user.status!=='ACTIVE')return fail(res,403,'FORBIDDEN','Staff access is required.');
  if(user.totpEnabled)return fail(res,409,'TOTP_ALREADY_ENABLED','Two-factor authentication is already enabled.');
  const setup=totp.createTotpSetup();
  await prisma.user.update({where:{id:user.id},data:{totpSecretEncrypted:setup.encrypted}});
  return ok(res,{otpauthUrl:setup.otpauthUrl,issuer:'ANILyfe'});
}));
router.post('/admin/totp/verify',otpLimiter,asyncHandler(async(req,res)=>{
  const pendingUserId=totp.validPendingToken(totp.pendingTokenFromReq(req));
  if(!pendingUserId)return fail(res,401,'TOTP_SESSION_EXPIRED','Start sign-in again.');
  const user=await prisma.user.findUnique({where:{id:pendingUserId}});
  if(!user||!['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(user.role)||user.status!=='ACTIVE')return fail(res,403,'FORBIDDEN','Staff access is required.');
  const code=String(req.body?.code||'').trim();
  const secret=totp.decryptSecret(user.totpSecretEncrypted);
  if(!secret||!totp.verifyTotp(secret,code))return fail(res,400,'INVALID_TOTP_CODE','The verification code is invalid or expired.');
  const backupCodes=totp.createBackupCodes(8);
  await prisma.user.update({where:{id:user.id},data:{totpEnabled:true,totpBackupCodes:backupCodes.map(code=>totp.hashBackupCode(code)),mustChangePassword:false}});
  await clearLoginLock(`staff:${user.id}:${req.ip||'unknown'}`);
  await prisma.adminLoginHistory.create({data:{userId:user.id,ipAddress:req.ip||null,userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,success:true}}).catch(()=>{});
  await recordSecurityEvent(req,'TOTP_ENABLED','MEDIUM',{});
  const secure=process.env.NODE_ENV==='production';
  res.setHeader('Set-Cookie',`anilyfe_totp_pending=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`);
  await issueSession(req,res,user);
  return ok(res,{enabled:true,backupCodes,user:{id:user.id,email:user.email,firstName:user.firstName,lastName:user.lastName,role:user.role}});
}));
router.post('/admin/totp/login',otpLimiter,asyncHandler(async(req,res)=>{
  const pendingUserId=totp.validPendingToken(totp.pendingTokenFromReq(req));
  if(!pendingUserId)return fail(res,401,'TOTP_SESSION_EXPIRED','Start sign-in again.');
  const user=await prisma.user.findUnique({where:{id:pendingUserId}});
  if(!user||!user.totpEnabled||!['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(user.role)||user.status!=='ACTIVE')return fail(res,401,'AUTH_INVALID','Invalid staff account.');
  const code=String(req.body?.code||'').trim();
  const secret=totp.decryptSecret(user.totpSecretEncrypted);
  let accepted=Boolean(secret&&totp.verifyTotp(secret,code));
  let remainingCodes=Array.isArray(user.totpBackupCodes)?[...user.totpBackupCodes]:[];
  if(!accepted&&code){
    const hash=totp.hashBackupCode(code);
    const index=remainingCodes.indexOf(hash);
    if(index>=0){
      accepted=true;
      remainingCodes.splice(index,1);
      await prisma.user.update({where:{id:user.id},data:{totpBackupCodes:remainingCodes}});
    }
  }
  if(!accepted){
    await recordSecurityEvent(req,'TOTP_LOGIN_FAILED','HIGH',{});
    return fail(res,401,'INVALID_TOTP_CODE','The verification code is invalid or expired.');
  }
  const previousLogin=await prisma.adminLoginHistory.findFirst({
    where:{userId:user.id,success:true},
    orderBy:{createdAt:'desc'}
  });
  if(previousLogin?.ipAddress&&req.ip&&previousLogin.ipAddress!==req.ip){
    await recordSecurityEvent(req,'ADMIN_LOGIN_NEW_IP','HIGH',{userId:user.id,previousIp:previousLogin.ipAddress,currentIp:req.ip});
  }
  await clearLoginLock(`staff:${user.id}:${req.ip||'unknown'}`);
  await prisma.adminLoginHistory.create({data:{userId:user.id,ipAddress:req.ip||null,userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,success:true}}).catch(()=>{});
  const secure=process.env.NODE_ENV==='production';
  res.setHeader('Set-Cookie',`anilyfe_totp_pending=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`);
  await issueSession(req,res,user);
  return ok(res,{user:{id:user.id,email:user.email,firstName:user.firstName,lastName:user.lastName,role:user.role}});
}));
router.post('/logout',requireAuth,asyncHandler(async(req,res)=>{if(req.adminSession){await prisma.adminSession.updateMany({where:{id:req.adminSession.id,userId:req.user.id,revokedAt:null},data:{revokedAt:new Date()}})}else await prisma.user.update({where:{id:req.user.id},data:{authVersion:{increment:1}}});clearSession(res);return ok(res,{loggedOut:true})}));
router.delete('/me/account',requireAuth,asyncHandler(async(req,res)=>{
  const confirmation=String(req.body?.confirmation||'');
  if(confirmation!=='DELETE')return fail(res,400,'DELETE_CONFIRMATION_REQUIRED','Send confirmation DELETE to remove this account.');
  await prisma.user.update({where:{id:req.user.id},data:{status:'SUSPENDED',authVersion:{increment:1},phone:null,state:null,city:null,lga:null,profileImageUrl:null,favoriteAnime:null,favoriteCharacter:null}});
  clearSession(res);
  await recordSecurityEvent(req,'ACCOUNT_DELETED','MEDIUM',{});
  return ok(res,{deleted:true});
}));
router.get('/me',requireAuth,asyncHandler(async(req,res)=>{
  const isStaff=['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(req.user.role);
  const permissions=isStaff?await resolveUserPermissions(req.user):[];
  return ok(res,{id:req.user.id,email:req.user.email,firstName:req.user.firstName,lastName:req.user.lastName,phone:req.user.phone,profileImageUrl:req.user.profileImageUrl,username:req.user.username||null,bio:isStaff?req.user.bio||null:undefined,favoriteAnime:req.user.favoriteAnime,favoriteCharacter:req.user.favoriteCharacter,role:req.user.role,adminRoleId:req.user.adminRoleId||null,isPrimaryOwner:isStaff&&req.user.isPrimaryOwner===true,mustChangePassword:Boolean(req.user.mustChangePassword),totpEnabled:isStaff&&req.user.totpEnabled===true,createdAt:req.user.createdAt,status:req.user.status,permissions,emailVerified:Boolean(req.user.emailVerifiedAt),state:req.user.state,city:req.user.city,lga:req.user.lga,seller:await prisma.seller.findUnique({where:{userId:req.user.id}})});
}));

router.patch('/me',requireAuth,asyncHandler(async(req,res)=>{
  const body=req.body||{};
  const optional=['phone','state','city','lga','profileImageUrl','favoriteAnime','favoriteCharacter'];
  const required=['firstName','lastName'];
  const data={};
  for(const key of [...required,...optional]){
    if(body[key]===undefined)continue;
    const value=body[key]===null?'':String(body[key]).trim();
    if(!value){if(required.includes(key))continue;data[key]=null;continue;}
    data[key]=value.slice(0,key==='profileImageUrl'?2000:200);
  }
  if(!Object.keys(data).length)return fail(res,400,'NO_PROFILE_CHANGES','Provide at least one profile field to update.');
  const u=await prisma.user.update({where:{id:req.user.id},data});return ok(res,{id:u.id,email:u.email,firstName:u.firstName,lastName:u.lastName,phone:u.phone,profileImageUrl:u.profileImageUrl,favoriteAnime:u.favoriteAnime,favoriteCharacter:u.favoriteCharacter,state:u.state,city:u.city,lga:u.lga,role:u.role})}));
const addressInput=z.object({recipientName:z.string().trim().min(1).max(120),recipientPhone:z.string().trim().min(5).max(40),state:z.string().trim().min(1).max(100),city:z.string().trim().min(1).max(120),lga:z.string().trim().max(120).optional(),addressLine:z.string().trim().min(4).max(500),isDefault:z.boolean().optional()});
router.get('/me/addresses',requireAuth,asyncHandler(async(req,res)=>ok(res,await prisma.deliveryAddress.findMany({where:{userId:req.user.id},orderBy:[{isDefault:'desc'},{createdAt:'desc'}]}))));
router.post('/me/addresses',requireAuth,asyncHandler(async(req,res)=>{const d=addressInput.parse(req.body||{});const row=await prisma.$transaction(async tx=>{if(d.isDefault)await tx.deliveryAddress.updateMany({where:{userId:req.user.id},data:{isDefault:false}});const count=await tx.deliveryAddress.count({where:{userId:req.user.id}});return tx.deliveryAddress.create({data:{...d,userId:req.user.id,isDefault:d.isDefault||count===0}})});return ok(res,row,201)}));
router.patch('/me/addresses/:id',requireAuth,asyncHandler(async(req,res)=>{const d=addressInput.partial().parse(req.body||{});const current=await prisma.deliveryAddress.findFirst({where:{id:req.params.id,userId:req.user.id}});if(!current)return fail(res,404,'ADDRESS_NOT_FOUND','Delivery address not found.');const row=await prisma.$transaction(async tx=>{if(d.isDefault)await tx.deliveryAddress.updateMany({where:{userId:req.user.id},data:{isDefault:false}});const updated=await tx.deliveryAddress.update({where:{id:current.id},data:d});if(updated.isDefault===false&&current.isDefault){const first=await tx.deliveryAddress.findFirst({where:{userId:req.user.id,id:{not:current.id}},orderBy:{createdAt:'asc'}});if(first)await tx.deliveryAddress.update({where:{id:first.id},data:{isDefault:true}})}return updated});return ok(res,row)}));
router.delete('/me/addresses/:id',requireAuth,asyncHandler(async(req,res)=>{const current=await prisma.deliveryAddress.findFirst({where:{id:req.params.id,userId:req.user.id}});if(!current)return fail(res,404,'ADDRESS_NOT_FOUND','Delivery address not found.');await prisma.deliveryAddress.delete({where:{id:current.id}});if(current.isDefault){const first=await prisma.deliveryAddress.findFirst({where:{userId:req.user.id},orderBy:{createdAt:'asc'}});if(first)await prisma.deliveryAddress.update({where:{id:first.id},data:{isDefault:true}})}return ok(res,{deleted:true})}));
router.post('/change-password',requireAuth,asyncHandler(async(req,res)=>{
  const {currentPassword,newPassword}=req.body||{};
  const signOutOtherSessions=req.body?.signOutOtherSessions!==false;
  const isStaff=['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(req.user.role);
  if(isStaff?!strongStaffPassword.safeParse(newPassword).success:!newPassword||String(newPassword).length<8)return fail(res,400,'VALIDATION_ERROR',isStaff?'Use at least 14 characters with uppercase, lowercase, a number, and a symbol.':'New password must be at least 8 characters.');
  if(!(await bcrypt.compare(String(currentPassword||''),req.user.passwordHash)))return fail(res,401,'INVALID_PASSWORD','Current password is incorrect.');
  const hash=await bcrypt.hash(newPassword,12);
  const updated=await prisma.user.update({where:{id:req.user.id},data:{passwordHash:hash,mustChangePassword:false,...(signOutOtherSessions?{authVersion:{increment:1}}:{})}});
  if(isStaff){
    const now=new Date();
    if(signOutOtherSessions)await prisma.adminSession.updateMany({where:{userId:req.user.id,id:{not:req.adminSession.id},revokedAt:null},data:{revokedAt:now}});
    await prisma.adminSession.update({where:{id:req.adminSession.id},data:{authVersion:updated.authVersion,lastSeenAt:now}});
  }
  const accessToken=sign(updated,req.adminSession?.id);
  setSession(res,accessToken,updated);
  await notify({userId:req.user.id,type:'SECURITY',title:'Password changed',message:'Your ANILyfe password was changed.'});
  return ok(res,{changed:true,otherSessionsRevoked:signOutOtherSessions});
}));
router.post('/me/email-change/request',requireAuth,otpLimiter,asyncHandler(async(req,res)=>{const email=z.string().email().parse(String(req.body?.email||'').trim().toLowerCase());if(email===req.user.email.toLowerCase())return fail(res,409,'EMAIL_UNCHANGED','That is already your current email address.');if(await prisma.user.findUnique({where:{email}}))return fail(res,409,'EMAIL_EXISTS','That email address is already in use.');if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'EMAIL_VERIFICATION_UNAVAILABLE','Email verification is temporarily unavailable.');const code=String(crypto.randomInt(0,1000000)).padStart(6,'0'),hash=crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:${code}`).digest('hex');await prisma.user.update({where:{id:req.user.id},data:{emailVerificationCodeHash:hash,emailVerificationExpiresAt:new Date(Date.now()+10*60*1000),pendingEmailChange:email}});try{const sent=await new Resend(process.env.RESEND_API_KEY).emails.send({from:process.env.EMAIL_FROM,to:email,subject:'Confirm your ANILyfe email change',text:`Your ANILyfe email change code is ${code}. It expires in 10 minutes.`});if(sent?.error)throw new Error('Email provider rejected the verification email.');}catch{await prisma.user.update({where:{id:req.user.id},data:{emailVerificationCodeHash:null,emailVerificationExpiresAt:null,pendingEmailChange:null}});return fail(res,503,'EMAIL_SEND_FAILED','We could not send an email confirmation code. Please try again later.');}return ok(res,{sent:true,email})}));
router.post('/me/email-change/confirm',requireAuth,otpLimiter,asyncHandler(async(req,res)=>{const d=z.object({email:z.string().email(),code:z.string().regex(/^\d{6}$/)}).parse(req.body||{});const email=d.email.toLowerCase();const user=await prisma.user.findUnique({where:{id:req.user.id}});if(!isPendingEmailTargetMatch(user.pendingEmailChange,email))return fail(res,400,'EMAIL_CHANGE_TARGET_MISMATCH','Request a new code for this email address.');if(await prisma.user.findUnique({where:{email}}))return fail(res,409,'EMAIL_EXISTS','That email address is already in use.');if(!isEmailOtpValid({storedHash:user.emailVerificationCodeHash,code:d.code,secret:process.env.JWT_SECRET,expiresAt:user.emailVerificationExpiresAt}))return fail(res,400,'INVALID_VERIFICATION_CODE','The code is invalid or expired.');const updated=await prisma.user.update({where:{id:user.id},data:{email,pendingEmailChange:null,emailVerificationCodeHash:null,emailVerificationExpiresAt:null}});return ok(res,{changed:true,email:updated.email})}));
router.post('/forgot-password',resetLimiter,asyncHandler(async(req,res)=>{
  const email=String(req.body?.email||'').trim().toLowerCase();
  if(!z.string().email().safeParse(email).success)return fail(res,400,'VALIDATION_ERROR','Enter a valid email address.');
  const user=await prisma.user.findUnique({where:{email}});
  if(user&&process.env.RESEND_API_KEY&&process.env.EMAIL_FROM){
    const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
    const codeHash=crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:${code}`).digest('hex');
    await prisma.user.update({where:{id:user.id},data:{passwordResetCodeHash:codeHash,passwordResetCodeExpiresAt:new Date(Date.now()+10*60*1000),passwordResetAttempts:0,passwordResetTokenHash:null,passwordResetExpiresAt:null}});
    const sent=await new Resend(process.env.RESEND_API_KEY).emails.send({from:process.env.EMAIL_FROM,to:user.email,subject:'Reset your ANILyfe password',text:`Your ANILyfe password reset code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`});
    if(sent?.error)throw new Error('Email provider rejected the password reset code.');
  }
  return ok(res,{message:'If an account exists for that email, password reset instructions will be sent.'});
}));
router.post('/reset-password',resetLimiter,asyncHandler(async(req,res)=>{
  const d=z.object({email:z.string().email(),code:z.string().regex(/^\d{6}$/),newPassword:z.string().min(8)}).parse(req.body||{});
  const email=d.email.toLowerCase();
  const user=await prisma.user.findUnique({where:{email}});
  if(!user||!user.passwordResetCodeHash||!user.passwordResetCodeExpiresAt||user.passwordResetCodeExpiresAt<=new Date())return fail(res,400,'RESET_CODE_INVALID','This password reset code is invalid or expired.');
  if((user.passwordResetAttempts||0)>=5){
    await prisma.user.update({where:{id:user.id},data:{passwordResetCodeHash:null,passwordResetCodeExpiresAt:null,passwordResetAttempts:0}});
    return fail(res,429,'RESET_ATTEMPTS_EXCEEDED','Too many incorrect reset attempts. Request a new code.');
  }
  const codeHash=crypto.createHash('sha256').update(`${process.env.JWT_SECRET}:${d.code}`).digest('hex');
  if(!crypto.timingSafeEqual(Buffer.from(codeHash),Buffer.from(user.passwordResetCodeHash))){
    const attempts=(user.passwordResetAttempts||0)+1;
    await prisma.user.update({where:{id:user.id},data:{passwordResetAttempts:attempts,...(attempts>=5?{passwordResetCodeHash:null,passwordResetCodeExpiresAt:null,passwordResetAttempts:0}:{})}});
    return fail(res,400,'RESET_CODE_INVALID','This password reset code is invalid or expired.');
  }
  const passwordHash=await bcrypt.hash(d.newPassword,12);
  await prisma.user.update({where:{id:user.id},data:{passwordHash,passwordResetTokenHash:null,passwordResetExpiresAt:null,passwordResetCodeHash:null,passwordResetCodeExpiresAt:null,passwordResetAttempts:0,authVersion:{increment:1}}});
  await notify({userId:user.id,type:'SECURITY',title:'Password reset',message:'Your ANILyfe password was reset.'});
  if(process.env.RESEND_API_KEY&&process.env.EMAIL_FROM){
    await new Resend(process.env.RESEND_API_KEY).emails.send({from:process.env.EMAIL_FROM,to:user.email,subject:'Your ANILyfe password was changed',text:'Your ANILyfe password was changed. If you did not make this change, contact support immediately.'}).catch(()=>{});
  }
  return ok(res,{reset:true});
}));
module.exports=router;
