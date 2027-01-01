const express=require('express'); const crypto=require('crypto'); const bcrypt=require('bcryptjs'); const {Resend}=require('resend'); const {z}=require('zod'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler}=require('../lib/http'); const {requireAuth,requireRole}=require('../middleware/auth'); const {DEFAULT_PERMISSIONS,ensureDefaultRbac,requirePermission}=require('../lib/rbac'); const {notify}=require('../lib/notifications'); const {audit}=require('../lib/audit'); const {commissionRate}=require('../lib/pricing'); const {decryptSellerPii}=require('../lib/seller-pii'); const {DEFAULT_WITHDRAWAL_FEES,validateWithdrawalFeeSchedule}=require('../lib/withdrawal-fees'); const {DEFAULT_PAYOUT_RELEASE_HOURS,validatePayoutReleaseHours}=require('../lib/withdrawal-balance');const {DEFAULT_RESERVATION_TTL_MINUTES,validateReservationTtlMinutes}=require('../lib/reservations');const {ELIGIBLE_PRODUCT_STATUSES,FOUNDING_PRODUCT_REQUIREMENT}=require('../lib/seller-rank');const {DEFAULT_CHECKOUT_FEES,validateCheckoutFeeSchedule}=require('../lib/checkout-fee');
const {sellerCanSubmitProductForReview}=require('../lib/product-review');
const {isOwnedR2ProductImage,productImageKey,productImagePublicUrl}=require('../lib/product-image-policy');
const {r2Config,r2Client,r2ObjectExists}=require('../lib/r2-storage');
const {publicPayoutAccounts}=require('../lib/payout-accounts');
const {DEFAULT_DELIVERY_OPTIONS,DEFAULT_DAILY_PRODUCT_LIMIT,DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD,DEFAULT_PROHIBITED_PRODUCT_TERMS,normalizeTerms,readMarketplacePolicy}=require('../lib/marketplace-policy');
const router=express.Router();
const ADMIN_USER_SELECT={id:true,email:true,firstName:true,lastName:true,phone:true,profileImageUrl:true,role:true,status:true,state:true,city:true,lga:true,createdAt:true,adminNotes:true};
const ADMIN_USER_SELECT_BASE={...ADMIN_USER_SELECT}; delete ADMIN_USER_SELECT_BASE.adminNotes;
router.get('/search-aliases',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>ok(res,await prisma.searchAlias.findMany({where:{active:true},orderBy:[{term:'asc'},{alias:'asc'}]}))));
router.post('/search-aliases',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const d=z.object({term:z.string().trim().min(1).max(100),alias:z.string().trim().min(1).max(100)}).parse(req.body||{});
  const row=await prisma.searchAlias.upsert({where:{term_alias:{term:d.term.toLowerCase(),alias:d.alias.toLowerCase()}},update:{active:true},create:{term:d.term.toLowerCase(),alias:d.alias.toLowerCase(),active:true}});
  await audit(req,'SEARCH_ALIAS_CREATED','SearchAlias',row.id,{term:row.term,alias:row.alias});
  return ok(res,row,201);
}));
router.delete('/search-aliases/:id',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  await prisma.searchAlias.update({where:{id:req.params.id},data:{active:false}});
  await audit(req,'SEARCH_ALIAS_DISABLED','SearchAlias',req.params.id,{});
  return ok(res,{deleted:true});
}));
router.get('/dashboard',requireAuth,requireRole('ADMIN'),requirePermission('dashboard.view'),asyncHandler(async(req,res)=>{const [users,sellers,products,orders,pendingSellers,pendingProducts]=await Promise.all([prisma.user.count(),prisma.seller.count(),prisma.product.count(),prisma.order.count(),prisma.seller.count({where:{status:'PENDING'}}),prisma.product.count({where:{status:'PENDING_APPROVAL'}})]);const paid=await prisma.order.findMany({where:{paymentStatus:'PAID'},select:{total:true,commissionAmount:true,sellerEarnings:true}});return ok(res,{stats:{users,sellers,products,orders,pendingSellers,pendingProducts,grossSales:paid.reduce((n,o)=>n+Number(o.total),0),commission:paid.reduce((n,o)=>n+Number(o.commissionAmount),0),sellerEarnings:paid.reduce((n,o)=>n+Number(o.sellerEarnings),0)}})}));
router.get('/users',requireAuth,requireRole('ADMIN'),requirePermission('users.view','users.manage'),asyncHandler(async(req,res)=>{
  try{
    return ok(res,await prisma.user.findMany({select:ADMIN_USER_SELECT,orderBy:{createdAt:'desc'}}));
  }catch(error){
    const missingOptionalColumn=error?.code==='P2022'||/adminNotes/i.test(String(error?.message||''));
    if(!missingOptionalColumn)throw error;
    const users=await prisma.user.findMany({select:ADMIN_USER_SELECT_BASE,orderBy:{createdAt:'desc'}});
    return ok(res,users.map(user=>({...user,adminNotes:null})));
  }
}));
router.patch('/users/:id/notes',requireAuth,requireRole('ADMIN'),requirePermission('users.manage','support.manage'),asyncHandler(async(req,res)=>{const notes=z.string().max(4000).parse(String(req.body?.notes||''));const user=await prisma.user.update({where:{id:req.params.id},data:{adminNotes:notes}});await audit(req,'USER_ADMIN_NOTES_UPDATED','User',user.id,{});return ok(res,{id:user.id,adminNotes:user.adminNotes})}));
router.get('/sellers',requireAuth,requireRole('ADMIN'),requirePermission('sellers.moderate'),asyncHandler(async(req,res)=>{const sellers=await prisma.seller.findMany({include:{user:{select:{id:true,email:true,firstName:true,lastName:true}},verification:true,settings:true},orderBy:{createdAt:'desc'}});return ok(res,sellers.map(s=>{const payoutAccounts=publicPayoutAccounts(s.settings?.bankAccount);return {...s,verification:s.verification?{...s.verification,nationalIdNumber:decryptSellerPii(s.verification.nationalIdNumber)}:null,settings:s.settings?{...s.settings,bankAccount:payoutAccounts.bankAccount,payoutAccounts:payoutAccounts.accounts}:null}}))}));
router.get('/products',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const page=Number(req.query.page||1),limit=Number(req.query.limit||100);
  if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(limit)||limit<1||limit>100)return fail(res,400,'INVALID_PAGINATION','Page must be a positive integer and limit must be between 1 and 100.');
  const [rows,total]=await Promise.all([
    prisma.product.findMany({include:{seller:true,images:true,variants:true},skip:(page-1)*limit,take:limit,orderBy:{createdAt:'desc'}}),
    prisma.product.count()
  ]);
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('X-Total-Count',String(total));
  res.setHeader('X-Page',String(page));
  return ok(res,rows.map(product=>({...product,images:(product.images||[]).map(image=>({...image,url:productImagePublicUrl(image.url,{publicUrl:process.env.R2_PUBLIC_URL,userId:product.seller?.userId,sellerId:product.sellerId})}))})));
}));
router.patch('/users/:id/status',requireAuth,requireRole('ADMIN'),requirePermission('users.manage'),asyncHandler(async(req,res)=>{
  const {status}=req.body||{};
  if(!['ACTIVE','SUSPENDED'].includes(status))return fail(res,400,'INVALID_USER_STATUS','Invalid user status.');
  const target=await prisma.user.findUnique({where:{id:req.params.id},select:{id:true,role:true,isPrimaryOwner:true}});
  if(!target)return fail(res,404,'USER_NOT_FOUND','User not found.');
  if(['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(target.role))return fail(res,409,'STAFF_MANAGEMENT_REQUIRED','Use administrator management to change staff accounts.');
  if(target.isPrimaryOwner)return fail(res,409,'PRIMARY_OWNER_PROTECTED','The primary owner cannot be suspended or changed through user management.');
  if(target.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can change a Super Admin account.');
  const u=await prisma.user.update({where:{id:req.params.id},data:{status,...(status==='SUSPENDED'?{authVersion:{increment:1}}:{})}});
  await audit(req,'USER_STATUS_UPDATED','User',u.id,{status});
  return ok(res,u);
}));
router.patch('/sellers/:id/approval',requireAuth,requireRole('ADMIN'),requirePermission('sellers.moderate'),asyncHandler(async(req,res)=>{
  const {status,rejectionReason,override,overrideReason}=req.body||{};
  if(!['APPROVED','REJECTED','SUSPENDED'].includes(status))return fail(res,400,'INVALID_SELLER_STATUS','Invalid seller approval status.');
  if(override!==undefined&&typeof override!=='boolean')return fail(res,400,'INVALID_OVERRIDE','Override must be a boolean.');
  if(override&&req.user.role!=='SUPER_ADMIN')return fail(res,403,'SUPER_ADMIN_REQUIRED','Only a Super Admin can override a seller moderation decision.');
  if(override&&(String(overrideReason||'').trim().length<10||String(overrideReason||'').trim().length>2000))return fail(res,400,'OVERRIDE_REASON_REQUIRED','Provide an override reason between 10 and 2,000 characters.');
  if(status==='REJECTED'&&(String(rejectionReason||'').trim().length<10||String(rejectionReason||'').trim().length>2000))return fail(res,400,'REJECTION_REASON_REQUIRED','Provide a seller rejection reason between 10 and 2,000 characters.');
  const result=await prisma.$transaction(async tx=>{
    const current=await tx.seller.findUnique({where:{id:req.params.id},include:{verification:true}});
    if(!current)return {notFound:true};
    if(current.status!=='PENDING'&&current.status!==status&&!override)return {reviewFinal:true};
    if(status==='APPROVED'&&(!current.hasAcceptedTerms||!current.verification))throw Object.assign(new Error('This seller application is missing accepted terms or verification details.'),{code:'SELLER_APPLICATION_INCOMPLETE'});
    const updated=await tx.seller.update({where:{id:current.id},data:{
      status,rejectionReason:status==='REJECTED'?String(rejectionReason||''):null,
      storeStatus:status==='APPROVED'?'Published':'Under Review',
      verificationStatus:status==='APPROVED'?'APPROVED':status==='REJECTED'?'REJECTED':'UNDER_REVIEW',
      ...(status==='REJECTED'?{foundingSellerActive:false}:{})
    }});
    if(current.verification&&status!=='SUSPENDED')await tx.sellerVerification.update({where:{sellerId:updated.id},data:{
      status:status==='APPROVED'?'APPROVED':status==='REJECTED'?'REJECTED':'UNDER_REVIEW',
      rejectionReason:status==='REJECTED'?String(rejectionReason||''):null,
      reviewedByAdminId:req.user.id,reviewedAt:new Date()
    }});
    await tx.user.update({where:{id:updated.userId},data:{
      role:status==='APPROVED'?'SELLER':status==='REJECTED'?'BUYER':'SELLER',
      status:status==='SUSPENDED'?'SUSPENDED':'ACTIVE'
    }});
    return {seller:await tx.seller.findUnique({where:{id:updated.id}})};
  });
  if(result.notFound)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  if(result.reviewFinal)return fail(res,409,'SELLER_REVIEW_FINAL','A Super Admin override with a reason is required to change a completed seller review.');
  const s=result.seller;
  await notify({userId:s.userId,type:'SELLER_APPROVAL',title:`Seller application ${status.toLowerCase()}`,message:status==='APPROVED'?'Your seller account has been approved.':status==='REJECTED'?`Your seller application was not approved: ${rejectionReason}`:'Your seller account has been suspended.',data:{sellerId:s.id,status,rejectionReason,foundingSellerNumber:s.foundingSellerNumber}});
  await audit(req,override?'SELLER_APPROVAL_OVERRIDDEN':'SELLER_APPROVAL','Seller',s.id,{status,rejectionReason,overrideReason:override?String(overrideReason).trim():undefined,foundingSellerNumber:s.foundingSellerNumber});
  return ok(res,s);
}));

router.patch('/sellers/:id/commission',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{const rate=Number(req.body?.commissionRate);if(!Number.isFinite(rate)||rate<0||rate>100)return fail(res,400,'INVALID_COMMISSION_RATE','Commission must be between 0 and 100.');const seller=await prisma.seller.update({where:{id:req.params.id},data:{commissionRate:rate}});await audit(req,'SELLER_COMMISSION_UPDATED','Seller',seller.id,{commissionRate:rate});return ok(res,seller)}));
router.patch('/sellers/:id/founding-status',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const parsed=z.object({active:z.boolean()}).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_FOUNDING_STATUS','Provide a boolean founding-seller status.');
  const {active}=parsed.data;
  const seller=await prisma.seller.findUnique({where:{id:req.params.id},include:{verification:true}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  if(active&&(seller.status!=='APPROVED'||seller.verification?.status!=='APPROVED'))return fail(res,409,'VERIFICATION_REQUIRED','Only an approved and verified seller can receive Founding Seller status.');
  if(active&&await prisma.product.count({where:{sellerId:seller.id,status:ELIGIBLE_PRODUCT_STATUSES}})<FOUNDING_PRODUCT_REQUIREMENT)return fail(res,409,'FOUNDING_PRODUCT_REQUIREMENT',`A seller must have at least ${FOUNDING_PRODUCT_REQUIREMENT} listed products before receiving Founding Seller status.`);
  let foundingCommissionStartsAt=seller.foundingCommissionStartsAt;
  let foundingCommissionExpiresAt=seller.foundingCommissionExpiresAt;
  const configuredLaunchDate=process.env.OFFICIAL_LAUNCH_DATE?new Date(process.env.OFFICIAL_LAUNCH_DATE):null;
  const officialLaunchDate=configuredLaunchDate&&Number.isFinite(configuredLaunchDate.getTime())?configuredLaunchDate:null;
  if(active&&!foundingCommissionStartsAt){
    foundingCommissionStartsAt=officialLaunchDate?new Date(officialLaunchDate):new Date();
    foundingCommissionExpiresAt=new Date(foundingCommissionStartsAt);
    foundingCommissionExpiresAt.setFullYear(foundingCommissionExpiresAt.getFullYear()+1);
  }
  const updated=await prisma.$transaction(async tx=>{
    let number=seller.foundingSellerNumber;
    if(active&&!number){
      const configuredLimit=Number(process.env.FOUNDING_SELLER_LIMIT||50);
      const limit=Number.isFinite(configuredLimit)?Math.min(50,Math.max(0,Math.floor(configuredLimit))):50;
      const used=await tx.seller.findMany({where:{foundingSellerNumber:{not:null}},select:{foundingSellerNumber:true}});
      const assigned=new Set(used.map(row=>row.foundingSellerNumber));
      for(let candidate=1;candidate<=limit;candidate++)if(!assigned.has(candidate)){number=candidate;break;}
      if(!number)throw Object.assign(new Error('All Founding Seller numbers have been assigned.'),{code:'FOUNDING_SELLER_LIMIT_REACHED'});
    }
    // Removing the status frees the number and resets the whole founder journey, so the seller re-accepts the programme policy and completes the checklist again.
    if(!active)return tx.seller.update({where:{id:seller.id},data:{foundingSellerActive:false,foundingSellerNumber:null,foundingPayoutBenefit:false,foundingCommissionStartsAt:null,foundingCommissionExpiresAt:null,foundingPoliciesAcceptedAt:null}});
    return tx.seller.update({where:{id:seller.id},data:{foundingSellerActive:true,foundingPayoutBenefit:true,foundingSellerNumber:number,foundingCommissionStartsAt,foundingCommissionExpiresAt}});
  });
  await audit(req,'FOUNDING_SELLER_STATUS_UPDATED','Seller',seller.id,{active,foundingSellerNumber:updated.foundingSellerNumber});
  return ok(res,updated);
}));

router.get('/permissions',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  await ensureDefaultRbac();
  return ok(res,DEFAULT_PERMISSIONS);
}));
router.get('/login-history',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const rows=await prisma.adminLoginHistory.findMany({orderBy:{createdAt:'desc'},take:200});
  const userIds=[...new Set(rows.map(r=>r.userId).filter(Boolean))];
  const users=userIds.length?await prisma.user.findMany({where:{id:{in:userIds}},select:{id:true,email:true,firstName:true,lastName:true,role:true}}):[];
  const byId=new Map(users.map(u=>[u.id,u]));
  return ok(res,rows.map(r=>({...r,user:byId.get(r.userId)||null})));
}));
router.get('/management',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const admins=await prisma.user.findMany({
    where:{role:{in:['ADMIN','SUPER_ADMIN']}},
    select:{id:true,email:true,firstName:true,lastName:true,role:true,adminPermissions:true,status:true,mustChangePassword:true,totpEnabled:true,isPrimaryOwner:true,createdAt:true},
    orderBy:{createdAt:'asc'}
  });
  return ok(res,admins);
}));
router.get('/management/invitations',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const invitations=await prisma.adminInvitation.findMany({
    where:{status:'PENDING'},
    select:{id:true,email:true,role:true,permissionKeys:true,status:true,expiresAt:true,createdAt:true,invitedBy:{select:{email:true}}},
    orderBy:{createdAt:'desc'}
  });
  return ok(res,invitations);
}));
router.post('/management',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  await ensureDefaultRbac();
  const parsed=z.object({
    email:z.string().trim().email().max(254),
    role:z.enum(['ADMIN','SUPER_ADMIN']).default('ADMIN'),
    permissions:z.array(z.string().min(1)).max(DEFAULT_PERMISSIONS.length)
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_ADMIN_INPUT','Provide a valid email address and permission list.');
  const email=parsed.data.email.toLowerCase();
  if(parsed.data.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can invite another Super Admin.');
  const allowedPermissions=new Set(DEFAULT_PERMISSIONS.map(permission=>permission.key));
  const permissionKeys=parsed.data.role==='ADMIN'?[...new Set(parsed.data.permissions)]:[];
  if(permissionKeys.some(key=>!allowedPermissions.has(key)))return fail(res,400,'INVALID_PERMISSIONS','One or more selected permissions are not available.');
  const existing=await prisma.user.findUnique({where:{email},select:{id:true}});
  if(existing)return fail(res,409,'ACCOUNT_EXISTS','An account already uses this email. Use a new email address for the invitation.');
  if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'INVITATION_EMAIL_UNAVAILABLE','Administrator invitations cannot be sent right now.');
  const frontendUrl=String(process.env.FRONTEND_URL||'').trim();
  let inviteUrl;
  const rawToken=crypto.randomBytes(32).toString('base64url');
  try{
    const url=new URL(frontendUrl);
    if(!['https:','http:'].includes(url.protocol))throw new Error('Unsupported frontend URL protocol.');
    url.pathname='/';
    url.search='';
    url.hash=`/admin/activate?token=${rawToken}`;
    inviteUrl=url.toString();
  }catch{
    return fail(res,503,'INVITATION_URL_UNAVAILABLE','The administrator invitation URL is not configured correctly.');
  }
  const tokenHash=crypto.createHash('sha256').update(rawToken).digest('hex');
  const inviteExpiryHours=Math.max(1,Math.min(168,Number(process.env.INVITE_EXPIRY_HOURS||48)||48));
  const expiresAt=new Date(Date.now()+inviteExpiryHours*60*60*1000);
  const invitation=await prisma.$transaction(async tx=>{
    await tx.adminInvitation.updateMany({where:{email,status:'PENDING'},data:{status:'REVOKED',revokedAt:new Date()}});
    return tx.adminInvitation.create({
      data:{email,role:parsed.data.role,tokenHash,permissionKeys,status:'PENDING',invitedByUserId:req.user.id,expiresAt}
    });
  });
  try{
    const sent=await new Resend(process.env.RESEND_API_KEY).emails.send({
      from:process.env.EMAIL_FROM,
      to:email,
      subject:'Your ANILyfe administrator invitation',
      text:`You have been invited to administer ANILyfe. Create your own password and activate your account using this link: ${inviteUrl}\n\nThis invitation expires in ${inviteExpiryHours} hours. If you did not expect this invitation, you can ignore this email.`
    });
    if(sent?.error)throw new Error('Invitation email provider returned an error.');
  }catch{
    await audit(req,'ADMIN_INVITATION_EMAIL_FAILED','AdminInvitation',invitation.id,{email,inviteUrlAvailable:true});
    return ok(res,{sent:false,email,expiresAt,inviteUrl,copyLinkOnce:true},202);
  }
  await audit(req,'ADMIN_INVITATION_CREATED','AdminInvitation',invitation.id,{email,permissionKeys});
  return ok(res,{sent:true,email,expiresAt,inviteUrl,copyLinkOnce:true},201);
}));
router.patch('/management/:id',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  if(req.params.id===req.user.id)return fail(res,409,'CANNOT_MODIFY_SELF','You cannot change your own role or suspend yourself.');
  const target=await prisma.user.findUnique({where:{id:req.params.id}});
  if(!target||!['ADMIN','SUPER_ADMIN'].includes(target.role))return fail(res,404,'ADMIN_NOT_FOUND','Administrator not found.');
  if(target.isPrimaryOwner)return fail(res,409,'PRIMARY_OWNER_PROTECTED','The primary owner cannot be modified through administrator management.');
  const parsed=z.object({
    role:z.enum(['ADMIN','SUPER_ADMIN']).optional(),
    permissions:z.array(z.string().min(1)).max(DEFAULT_PERMISSIONS.length).optional(),
    status:z.enum(['ACTIVE','SUSPENDED']).optional(),
    forceLogout:z.boolean().optional()
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_ADMIN_UPDATE','Provide valid administrator update fields.');
  const d=parsed.data;
  if(target.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true&&(d.status!==undefined||d.forceLogout||d.role!==undefined))return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can change another Super Admin account.');
  const allowedPermissions=new Set(DEFAULT_PERMISSIONS.map(permission=>permission.key));
  const role=d.role||target.role;
  const permissionKeys=d.permissions===undefined?undefined:[...new Set(d.permissions)];
  if(permissionKeys?.some(key=>!allowedPermissions.has(key)))return fail(res,400,'INVALID_PERMISSIONS','One or more selected permissions are not available.');
  const data={};
  const roleChanged=role!==target.role;
  if(roleChanged&&(target.role==='SUPER_ADMIN'||role==='SUPER_ADMIN')){
    if(req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can appoint or demote a Super Admin.');
    const superAdminCount=await prisma.user.count({where:{role:'SUPER_ADMIN'}});
    if(target.role==='SUPER_ADMIN'&&role!=='SUPER_ADMIN'&&superAdminCount<=1)return fail(res,409,'LAST_SUPER_ADMIN','The last super administrator cannot be demoted.');
    data.role=role;
    data.adminPermissions=role==='ADMIN'?(permissionKeys||[]):[];
    data.adminRoleId=null;
  }else if(permissionKeys!==undefined)data.adminPermissions=permissionKeys;
  const statusChanged=d.status!==undefined&&d.status!==target.status;
  if(statusChanged&&target.role==='SUPER_ADMIN'&&d.status==='SUSPENDED'){
    const activeSuperAdmins=await prisma.user.count({where:{role:'SUPER_ADMIN',status:'ACTIVE'}});
    if(activeSuperAdmins<=1)return fail(res,409,'LAST_SUPER_ADMIN','The last active super administrator cannot be suspended.');
  }
  if(d.status!==undefined)data.status=d.status;
  if(statusChanged||d.forceLogout||roleChanged)data.authVersion={increment:1};
  const updated=await prisma.user.update({
    where:{id:target.id},
    data,
    select:{id:true,email:true,firstName:true,lastName:true,role:true,adminPermissions:true,status:true,totpEnabled:true}
  });
  await audit(req,'ADMIN_ACCOUNT_UPDATED','User',target.id,{role,permissions:permissionKeys,status:d.status,forceLogout:Boolean(d.forceLogout)});
  return ok(res,updated);
}));
router.delete('/management/:id',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  if(!await bcrypt.compare(String(req.body?.currentPassword||''),req.user.passwordHash))return fail(res,401,'INVALID_PASSWORD','Password confirmation failed.');
  if(req.params.id===req.user.id)return fail(res,409,'CANNOT_REMOVE_SELF','You cannot remove your own administrator access.');
  const user=await prisma.user.findUnique({where:{id:req.params.id}});
  if(!user||!['ADMIN','SUPER_ADMIN'].includes(user.role))return fail(res,404,'ADMIN_NOT_FOUND','Administrator not found.');
  if(user.isPrimaryOwner)return fail(res,409,'PRIMARY_OWNER_PROTECTED','The primary owner cannot be removed.');
  if(user.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can remove a Super Admin.');
  if(user.role==='SUPER_ADMIN'&&await prisma.user.count({where:{role:'SUPER_ADMIN'}})<=1)return fail(res,409,'LAST_SUPER_ADMIN','The last super administrator cannot be removed.');
  await prisma.user.update({where:{id:user.id},data:{role:'BUYER',adminRoleId:null,adminPermissions:[],authVersion:{increment:1}}});
  await audit(req,'ADMIN_ROLE_REMOVED','User',user.id,{previousRole:user.role});
  return ok(res,{removed:true});
}));
router.post('/management/invitations/:id/resend',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const invitation=await prisma.adminInvitation.findFirst({where:{id:req.params.id,status:'PENDING'}});
  if(!invitation)return fail(res,404,'INVITATION_NOT_FOUND','Active invitation not found.');
  if(invitation.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can resend a Super Admin invitation.');
  if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return fail(res,503,'INVITATION_EMAIL_UNAVAILABLE','Administrator invitations cannot be sent right now.');
  const rawToken=crypto.randomBytes(32).toString('base64url');
  const frontendUrl=String(process.env.FRONTEND_URL||'').trim();
  let inviteUrl;
  try{
    const url=new URL(frontendUrl);
    if(!['https:','http:'].includes(url.protocol))throw new Error('Unsupported frontend URL protocol.');
    url.pathname='/';
    url.search='';
    url.hash=`/admin/activate?token=${rawToken}`;
    inviteUrl=url.toString();
  }catch{
    return fail(res,503,'INVITATION_URL_UNAVAILABLE','The administrator invitation URL is not configured correctly.');
  }
  const expiryHours=Math.max(1,Math.min(168,Number(process.env.INVITE_EXPIRY_HOURS||48)||48));
  const expiresAt=new Date(Date.now()+expiryHours*60*60*1000);
  const updated=await prisma.adminInvitation.update({
    where:{id:invitation.id},
    data:{tokenHash:crypto.createHash('sha256').update(rawToken).digest('hex'),expiresAt}
  });
  try{
    const sent=await new Resend(process.env.RESEND_API_KEY).emails.send({
      from:process.env.EMAIL_FROM,
      to:updated.email,
      subject:'Your ANILyfe administrator invitation',
      text:`You have been invited to administer ANILyfe. Create your own password and activate your account using this link: ${inviteUrl}\n\nThis invitation expires in ${expiryHours} hours. If you did not expect this invitation, ignore this email.`
    });
    if(sent?.error)throw new Error('Invitation email provider returned an error.');
  }catch{
    await audit(req,'ADMIN_INVITATION_RESEND_EMAIL_FAILED','AdminInvitation',updated.id,{email:updated.email,inviteUrlAvailable:true});
    return ok(res,{sent:false,email:updated.email,expiresAt,inviteUrl,copyLinkOnce:true},202);
  }
  await audit(req,'ADMIN_INVITATION_RESENT','AdminInvitation',updated.id,{email:updated.email,role:updated.role});
  return ok(res,{sent:true,email:updated.email,expiresAt,inviteUrl,copyLinkOnce:true},200);
}));
router.patch('/management/invitations/:id/revoke',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const invitation=await prisma.adminInvitation.findFirst({where:{id:req.params.id,status:'PENDING'}});
  if(!invitation)return fail(res,404,'INVITATION_NOT_FOUND','Active invitation not found.');
  if(invitation.role==='SUPER_ADMIN'&&req.user.isPrimaryOwner!==true)return fail(res,403,'PRIMARY_OWNER_REQUIRED','Only the primary owner can revoke a Super Admin invitation.');
  const updated=await prisma.adminInvitation.update({where:{id:invitation.id},data:{status:'REVOKED',revokedAt:new Date()}});
  await audit(req,'ADMIN_INVITATION_REVOKED','AdminInvitation',updated.id,{email:updated.email});
  return ok(res,{revoked:true});
}));
router.patch('/products/:id/approval',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const {status,rejectionReason,override,overrideReason}=req.body||{};
  if(!['APPROVED','PUBLISHED','REJECTED','CHANGES_REQUESTED'].includes(status))return fail(res,400,'INVALID_PRODUCT_STATUS','Invalid product approval status.');
  if(override!==undefined&&typeof override!=='boolean')return fail(res,400,'INVALID_OVERRIDE','Override must be a boolean.');
  if(override&&req.user.role!=='SUPER_ADMIN')return fail(res,403,'SUPER_ADMIN_REQUIRED','Only a Super Admin can override a product moderation decision.');
  if(override&&(String(overrideReason||'').trim().length<10||String(overrideReason||'').trim().length>2000))return fail(res,400,'OVERRIDE_REASON_REQUIRED','Provide an override reason between 10 and 2,000 characters.');
  const p=await prisma.product.findUnique({where:{id:req.params.id},include:{seller:true,images:true,variants:true}});
  if(!p)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.');
  if(!sellerCanSubmitProductForReview(p.seller.status))return fail(res,409,'SELLER_NOT_ELIGIBLE','Only pending or approved sellers can have products approved. Listings remain hidden until the seller is approved.');
  const isApprove=status==='APPROVED'||status==='PUBLISHED';
  if(isApprove&&p.status!=='PENDING_APPROVAL'&&!override)return fail(res,409,'PRODUCT_NOT_PENDING','Only products submitted for approval can be published. A Super Admin override is required to change a completed review.');
  const moderationFlags=Array.isArray(p.moderationFlags)?p.moderationFlags:[];
  if(isApprove&&moderationFlags.length&&(!override||req.user.role!=='SUPER_ADMIN'))return fail(res,403,'MODERATION_OVERRIDE_REQUIRED','This listing contains prohibited-item terms and requires a Super Admin override with a reason.');
  if(isApprove&&moderationFlags.length&&(String(overrideReason||'').trim().length<10||String(overrideReason||'').trim().length>2000))return fail(res,400,'OVERRIDE_REASON_REQUIRED','Provide an override reason between 10 and 2,000 characters for publishing a flagged listing.');
  if(isApprove&&(!p.categoryName||!p.shortDescription||!p.images.length))
    return fail(res,400,'PRODUCT_DETAILS_REQUIRED','The product must have a category, short description, and at least one photo before it can be published.');
  if(isApprove&&!p.variants.some(variant=>variant.stock>0))
    return fail(res,400,'STOCK_REQUIRED','The product must have at least one unit of stock before it can be published.');
  if(isApprove){
    const config=r2Config();
    if(!config)return fail(res,503,'UPLOAD_STORAGE_UNAVAILABLE','Cloudflare R2 image storage is not configured.');
    if(p.images.some(image=>!isOwnedR2ProductImage(image.url,{publicUrl:config.R2_PUBLIC_URL,userId:p.seller.userId,sellerId:p.sellerId})))
      return fail(res,400,'PRODUCT_IMAGES_MUST_USE_R2','This listing includes photos that are not stored in the seller-owned R2 folder.');
    const client=r2Client(config);
    try{
      for(const image of p.images){
        const key=productImageKey(image.url,{publicUrl:config.R2_PUBLIC_URL,userId:p.seller.userId,sellerId:p.sellerId});
        if(!key||!await r2ObjectExists(config,key,client))return fail(res,400,'PRODUCT_IMAGE_NOT_UPLOADED','Every approved product photo must still exist in seller-owned R2 storage.');
      }
    }finally{
      client.destroy();
    }
  }
  if((status==='REJECTED'||status==='CHANGES_REQUESTED')&&!String(rejectionReason||'').trim())
    return fail(res,400,'REJECTION_REASON_REQUIRED','A reason or requested changes note is required.');
  const nextStatus=status==='CHANGES_REQUESTED'?'DRAFT':status;
  const u=await prisma.product.update({
    where:{id:p.id},
    data:{
      status:nextStatus,
      ...(isApprove?{moderationFlags:[]}:{}),
      rejectionReason:(status==='REJECTED'||status==='CHANGES_REQUESTED')?String(rejectionReason).trim():null,
      rejectedAt:status==='REJECTED'?new Date():null,
      publishedAt:isApprove?new Date():null
    }
  });
  await notify({
    userId:p.seller.userId,
    type:status==='REJECTED'?'PRODUCT_REJECTED':status==='CHANGES_REQUESTED'?'PRODUCT_CHANGES_REQUESTED':'PRODUCT_APPROVED',
    title:status==='CHANGES_REQUESTED'?'Changes requested on your product':`Product ${status.toLowerCase()}`,
    message:status==='REJECTED'?`${p.name} was rejected: ${rejectionReason}`:status==='CHANGES_REQUESTED'?`Changes requested for ${p.name}: ${rejectionReason}`:`${p.name} has been approved.`,
    data:{productId:p.id,status:nextStatus,moderationAction:status,rejectionReason}
  });
  await audit(req,override?'PRODUCT_APPROVAL_OVERRIDDEN':'PRODUCT_APPROVAL','Product',p.id,{status,nextStatus,rejectionReason,moderationFlags,overrideReason:override?String(overrideReason).trim():undefined});
  return ok(res,u);
}));
router.get('/orders',requireAuth,requireRole('ADMIN'),requirePermission('orders.view'),asyncHandler(async(req,res)=>ok(res,await prisma.order.findMany({include:{buyer:{select:{id:true,email:true,firstName:true,lastName:true}},seller:true,items:true,payments:true,timeline:true},orderBy:{createdAt:'desc'}}))));
router.patch('/orders/:id/payout-hold',requireAuth,requireRole('ADMIN'),requirePermission('payouts.manage'),asyncHandler(async(req,res)=>{
  const parsed=z.object({held:z.boolean(),reason:z.string().trim().max(1000).optional()}).safeParse(req.body||{});
  if(!parsed.success||parsed.data.held&&(!parsed.data.reason||parsed.data.reason.length<10))return fail(res,400,'INVALID_PAYOUT_HOLD','Provide held=true with a 10-1,000 character reason, or held=false to remove an existing admin hold.');
  const order=await prisma.order.findUnique({where:{id:req.params.id},include:{seller:{select:{userId:true}}}});
  if(!order)return fail(res,404,'ORDER_NOT_FOUND','Order not found.');
  if(order.paymentStatus!=='PAID'||order.payoutReleasedAt)return fail(res,409,'PAYOUT_HOLD_NOT_ALLOWED','Only paid orders that have not been released can have an administrative payout hold.');
  if(!parsed.data.held&&!order.adminPayoutHoldReason)return fail(res,409,'PAYOUT_HOLD_NOT_ACTIVE','This order has no administrative payout hold.');
  const payoutInProgress=await prisma.withdrawalRequest.findFirst({where:{sellerId:order.sellerId,status:'PROCESSING'},select:{id:true}});
  if(payoutInProgress)return fail(res,409,'PAYOUT_ALREADY_PROCESSING','A seller payout is already being executed and cannot be held retroactively.');
  const reason=parsed.data.held?parsed.data.reason.trim():null;
  const changed=await prisma.order.updateMany({where:{id:order.id,paymentStatus:'PAID',payoutReleasedAt:null},data:{adminPayoutHoldReason:reason}});
  if(!changed.count)return fail(res,409,'ORDER_PAYOUT_STATE_CHANGED','The order payout state changed; refresh and retry.');
  await audit(req,parsed.data.held?'ORDER_PAYOUT_HELD':'ORDER_PAYOUT_HOLD_REMOVED','Order',order.id,{reason});
  await notify({userId:order.seller.userId,type:'PAYOUT_HOLD',title:parsed.data.held?'Payout placed on hold':'Payout hold removed',message:parsed.data.held?"An administrator placed this order's earnings on hold. Contact support if you need details.":"The administrative hold on this order's earnings was removed.",data:{orderId:order.id,held:parsed.data.held}});
  return ok(res,{orderId:order.id,adminPayoutHoldReason:reason});
}));
router.get('/support',requireAuth,requireRole('ADMIN'),requirePermission('support.manage'),asyncHandler(async(req,res)=>ok(res,await prisma.supportTicket.findMany({include:{messages:true},orderBy:{createdAt:'desc'}}))));
router.get('/audit-logs',requireAuth,requireRole('ADMIN'),requirePermission('audit.view'),asyncHandler(async(req,res)=>ok(res,await prisma.auditLog.findMany({orderBy:{createdAt:'desc'},take:500}))));
router.get('/settings',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{const rows=await prisma.marketplaceSetting.findMany();const obj={};rows.forEach(x=>obj[x.key]=x.value);if(obj.commissionRate===undefined)obj.commissionRate=await commissionRate();if(obj.withdrawalFees===undefined)obj.withdrawalFees=DEFAULT_WITHDRAWAL_FEES;if(obj.payoutReleaseHours===undefined)obj.payoutReleaseHours=DEFAULT_PAYOUT_RELEASE_HOURS;if(obj.reservationTtlMinutes===undefined)obj.reservationTtlMinutes=DEFAULT_RESERVATION_TTL_MINUTES;if(obj.checkoutFees===undefined)obj.checkoutFees=DEFAULT_CHECKOUT_FEES;if(obj.dailyProductLimit===undefined)obj.dailyProductLimit=DEFAULT_DAILY_PRODUCT_LIMIT;if(obj.largePayoutApprovalThreshold===undefined)obj.largePayoutApprovalThreshold=DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD;if(obj.prohibitedProductTerms===undefined)obj.prohibitedProductTerms=DEFAULT_PROHIBITED_PRODUCT_TERMS;if(obj.deliveryOptions===undefined)obj.deliveryOptions=DEFAULT_DELIVERY_OPTIONS;return ok(res,obj)}));
router.patch('/settings',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const settings=req.body||{};
  const superAdminOnlyKeys=['commissionRate','dailyProductLimit','largePayoutApprovalThreshold','prohibitedProductTerms','deliveryOptions'];
  if(req.user.role!=='SUPER_ADMIN'&&superAdminOnlyKeys.some(key=>Object.prototype.hasOwnProperty.call(settings,key)))return fail(res,403,'SUPER_ADMIN_REQUIRED','Only a Super Admin can change marketplace policy and commission settings.');
  if(Object.prototype.hasOwnProperty.call(settings,'withdrawalFees')&&!validateWithdrawalFeeSchedule(settings.withdrawalFees))return fail(res,400,'INVALID_WITHDRAWAL_FEE_SCHEDULE','Buyer and seller schedules must each contain five valid, ascending tiers with a final open-ended tier.');
  if(Object.prototype.hasOwnProperty.call(settings,'payoutReleaseHours')&&!validatePayoutReleaseHours(settings.payoutReleaseHours))return fail(res,400,'INVALID_PAYOUT_RELEASE_HOURS','Founding and standard payout holds must be whole hours between 1 and 8,760.');
  if(Object.prototype.hasOwnProperty.call(settings,'reservationTtlMinutes')&&!validateReservationTtlMinutes(Number(settings.reservationTtlMinutes)))return fail(res,400,'INVALID_RESERVATION_TTL','The stock reservation lifetime must be a whole number of minutes between 5 and 10,080.');
  if(Object.prototype.hasOwnProperty.call(settings,'checkoutFees')&&!validateCheckoutFeeSchedule(settings.checkoutFees))return fail(res,400,'INVALID_CHECKOUT_FEE_SCHEDULE','Checkout fee tiers must be an array whose first tier starts at zero, with ascending thresholds and non-negative fees.');
  for(const [key,value] of Object.entries(settings))await prisma.marketplaceSetting.upsert({where:{key},create:{key,value},update:{value}});
  await audit(req,'MARKETPLACE_SETTINGS_UPDATED','MarketplaceSetting',null,{keys:Object.keys(settings),withdrawalFees:settings.withdrawalFees||undefined,payoutReleaseHours:settings.payoutReleaseHours||undefined,reservationTtlMinutes:settings.reservationTtlMinutes,checkoutFees:settings.checkoutFees||undefined});
  return ok(res,settings);
}));
router.get('/marketplace-policy',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>ok(res,await readMarketplacePolicy(prisma))));
router.patch('/marketplace-policy',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const parsed=z.object({
    categories:z.array(z.string().trim().min(2).max(80)).min(1).max(100).optional(),
    deliveryOptions:z.array(z.enum(DEFAULT_DELIVERY_OPTIONS)).optional(),
    dailyProductLimit:z.number().int().min(1).max(100).optional(),
    largePayoutApprovalThreshold:z.number().finite().min(0).max(100000000000).optional(),
    prohibitedProductTerms:z.array(z.string().trim().min(2).max(80)).max(100).optional()
  }).strict().safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_MARKETPLACE_POLICY','Provide valid categories, delivery options, listing limit, payout threshold, and prohibited-item terms.');
  const policy=parsed.data;
  if(policy.categories){
    const names=[...new Set(policy.categories.map(name=>name.trim()))];
    if(names.length!==policy.categories.length||new Set(names.map(name=>name.toLowerCase())).size!==names.length)return fail(res,400,'DUPLICATE_CATEGORY','Category names must be unique.');
    const existing=await prisma.category.findMany();
    const byName=new Map(existing.map(category=>[category.name.toLowerCase(),category]));
    const slugify=value=>value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'')||'category';
    await prisma.$transaction(async tx=>{
      for(const name of names){
        const found=byName.get(name.toLowerCase());
        if(found){await tx.category.update({where:{id:found.id},data:{active:true}});continue;}
        const base=slugify(name);
        let slug=base,suffix=1;
        while(await tx.category.findUnique({where:{slug}})){suffix+=1;slug=`${base}-${suffix}`;}
        await tx.category.create({data:{name,slug,active:true}});
      }
      await tx.category.updateMany({where:{name:{notIn:names}},data:{active:false}});
    });
  }
  const settings={
    ...(policy.deliveryOptions?{deliveryOptions:[...new Set(policy.deliveryOptions)]}:{}),
    ...(policy.dailyProductLimit!==undefined?{dailyProductLimit:policy.dailyProductLimit}:{}),
    ...(policy.largePayoutApprovalThreshold!==undefined?{largePayoutApprovalThreshold:policy.largePayoutApprovalThreshold}:{}),
    ...(policy.prohibitedProductTerms?{prohibitedProductTerms:normalizeTerms(policy.prohibitedProductTerms)}:{})
  };
  await Promise.all(Object.entries(settings).map(([key,value])=>prisma.marketplaceSetting.upsert({where:{key},create:{key,value},update:{value}})));
  await audit(req,'MARKETPLACE_POLICY_UPDATED','MarketplacePolicy',null,{keys:[...Object.keys(settings),...(policy.categories?['categories']:[])]});
  return ok(res,await readMarketplacePolicy(prisma));
}));
router.post('/announcements',requireAuth,requireRole('ADMIN'),requirePermission('announcements.manage'),asyncHandler(async(req,res)=>{
  const schema=z.object({
    title:z.string().trim().max(160).optional(),text:z.string().trim().min(1).max(5000),
    category:z.enum(['WELCOME','PROMOTION','PLATFORM_UPDATE','IMPORTANT_NOTICE']).default('IMPORTANT_NOTICE'),
    targetAudience:z.union([z.literal('ALL'),z.array(z.enum(['BUYER','SELLER','ADMIN'])).min(1).max(3)]).default('ALL'),
    frequency:z.enum(['ONCE','EVERY_LOGIN','CUSTOM_INTERVAL']).default('ONCE'),
    customIntervalSeconds:z.coerce.number().int().min(1).max(31536000).optional(),
    imageUrl:z.string().url().or(z.literal('')).optional(),
    imageAspectRatio:z.coerce.number().min(0.25).max(4).default(1),
    frameHeight:z.coerce.number().int().min(120).max(900).default(400),
    linkUrl:z.string().url().or(z.literal('')),
    ctaText:z.string().trim().min(1).max(80),
    activeFrom:z.coerce.date().optional(),activeUntil:z.coerce.date().optional(),active:z.boolean().default(true)
  });
  const parsed=schema.safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Invalid announcement settings.');
  const d=parsed.data;
  if(d.frequency==='CUSTOM_INTERVAL'&&!d.customIntervalSeconds)return fail(res,400,'VALIDATION_ERROR','Custom interval requires customIntervalSeconds.');
  if(!d.linkUrl)return fail(res,400,'VALIDATION_ERROR','A CTA destination URL is required.');
  if(d.activeFrom&&d.activeUntil&&d.activeUntil<d.activeFrom)return fail(res,400,'VALIDATION_ERROR','Active until must not be before active from.');
  const targetAudience=Array.isArray(d.targetAudience)?[...new Set(d.targetAudience)].join(','):d.targetAudience;
  const a=await prisma.announcement.create({data:{title:d.title||null,text:d.text,category:d.category,targetAudience,frequency:d.frequency,customIntervalHours:null,customIntervalSeconds:d.frequency==='CUSTOM_INTERVAL'?d.customIntervalSeconds:null,imageUrl:d.imageUrl||null,imageAspectRatio:d.imageAspectRatio,frameHeight:d.frameHeight,linkUrl:d.linkUrl,ctaText:d.ctaText,activeFrom:d.activeFrom||null,activeUntil:d.activeUntil||null,active:d.active,createdByAdminId:req.user.id}});
  await audit(req,'ANNOUNCEMENT_CREATED','Announcement',a.id,{targetAudience:a.targetAudience,frequency:a.frequency,category:a.category});
  return ok(res,a,201);
}));
router.get('/announcements',requireAuth,requireRole('ADMIN'),requirePermission('announcements.manage'),asyncHandler(async(req,res)=>{
  const rows=await prisma.announcement.findMany({include:{_count:{select:{views:true,clicks:true,dismissals:true}}},orderBy:{createdAt:'desc'}});
  return ok(res,rows.map(a=>({...a,viewCount:a._count.views,clickCount:a._count.clicks,dismissalCount:a._count.dismissals,_count:undefined})));
}));
router.patch('/announcements/:id',requireAuth,requireRole('ADMIN'),requirePermission('announcements.manage'),asyncHandler(async(req,res)=>{
  const current=await prisma.announcement.findUnique({where:{id:req.params.id}});
  if(!current)return fail(res,404,'ANNOUNCEMENT_NOT_FOUND','Announcement not found.');
  const allowed=['title','text','category','targetAudience','frequency','customIntervalHours','customIntervalSeconds','imageUrl','imageAspectRatio','frameHeight','linkUrl','ctaText','activeFrom','activeUntil','active'];
  const data={};
  for(const key of allowed)if(Object.prototype.hasOwnProperty.call(req.body||{},key))data[key]=req.body[key];
  if(data.frequency&&!['ONCE','EVERY_LOGIN','CUSTOM_INTERVAL'].includes(data.frequency))return fail(res,400,'VALIDATION_ERROR','Invalid display frequency.');
  if(data.targetAudience!==undefined){
    if(Array.isArray(data.targetAudience)){
      if(!data.targetAudience.length||data.targetAudience.some(value=>!['BUYER','SELLER','ADMIN'].includes(value)))return fail(res,400,'VALIDATION_ERROR','Invalid target audience.');
      data.targetAudience=[...new Set(data.targetAudience)].join(',');
    }else if(!['ALL','BUYER','SELLER','ADMIN'].includes(data.targetAudience))return fail(res,400,'VALIDATION_ERROR','Invalid target audience.');
  }
  if(data.category&&!['WELCOME','PROMOTION','PLATFORM_UPDATE','IMPORTANT_NOTICE'].includes(data.category))return fail(res,400,'VALIDATION_ERROR','Invalid announcement category.');
  if(data.text!==undefined&&(!String(data.text).trim()||String(data.text).length>5000))return fail(res,400,'VALIDATION_ERROR','Announcement text is required.');
  if(data.ctaText!==undefined&&!String(data.ctaText).trim())return fail(res,400,'VALIDATION_ERROR','CTA text is required.');
  if(data.linkUrl!==undefined&&!String(data.linkUrl).trim())return fail(res,400,'VALIDATION_ERROR','CTA destination URL is required.');
  if(data.customIntervalSeconds!==undefined&&(!Number.isInteger(Number(data.customIntervalSeconds))||Number(data.customIntervalSeconds)<1||Number(data.customIntervalSeconds)>31536000))return fail(res,400,'VALIDATION_ERROR','Custom interval must be between 1 and 31,536,000 seconds.');
  if(data.imageAspectRatio!==undefined&&(!Number.isFinite(Number(data.imageAspectRatio))||Number(data.imageAspectRatio)<0.25||Number(data.imageAspectRatio)>4))return fail(res,400,'VALIDATION_ERROR','Image aspect ratio must be between 0.25 and 4.');
  if(data.frameHeight!==undefined&&(!Number.isInteger(Number(data.frameHeight))||Number(data.frameHeight)<120||Number(data.frameHeight)>900))return fail(res,400,'VALIDATION_ERROR','Image frame height must be between 120 and 900 pixels.');
  if(data.activeFrom!==undefined)data.activeFrom=data.activeFrom?new Date(data.activeFrom):null;
  if(data.activeUntil!==undefined)data.activeUntil=data.activeUntil?new Date(data.activeUntil):null;
  if(data.customIntervalHours!==undefined)data.customIntervalHours=data.customIntervalHours?Number(data.customIntervalHours):null;
  if(data.customIntervalSeconds!==undefined)data.customIntervalSeconds=data.customIntervalSeconds?Number(data.customIntervalSeconds):null;
  if(data.imageAspectRatio!==undefined)data.imageAspectRatio=Number(data.imageAspectRatio);
  if(data.frameHeight!==undefined)data.frameHeight=Number(data.frameHeight);
  if(data.title!==undefined)data.title=data.title||null;
  if(data.imageUrl!==undefined)data.imageUrl=data.imageUrl||null;
  if(data.linkUrl!==undefined)data.linkUrl=data.linkUrl||null;
  if(data.ctaText!==undefined)data.ctaText=data.ctaText||null;
  const updated=await prisma.announcement.update({where:{id:req.params.id},data});
  await audit(req,'ANNOUNCEMENT_UPDATED','Announcement',updated.id,{keys:Object.keys(data)});
  return ok(res,updated);
}));
router.delete('/announcements/:id',requireAuth,requireRole('ADMIN'),requirePermission('announcements.manage'),asyncHandler(async(req,res)=>{
  const current=await prisma.announcement.findUnique({where:{id:req.params.id}});
  if(!current)return fail(res,404,'ANNOUNCEMENT_NOT_FOUND','Announcement not found.');
  await prisma.announcement.delete({where:{id:req.params.id}});
  await audit(req,'ANNOUNCEMENT_DELETED','Announcement',req.params.id,{title:current.title,text:current.text});
  return ok(res,{deleted:true});
}));
router.get('/financial/reserves',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  return ok(res,await prisma.sellerPaymentReserve.findMany({include:{seller:{select:{id:true,businessName:true,userId:true}}},orderBy:{createdAt:'desc'}}));
}));
router.post('/financial/reserves',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const schema=z.object({sellerId:z.string().min(1),percentage:z.coerce.number().min(0).max(100),holdingDays:z.coerce.number().int().min(1).max(365),amount:z.coerce.number().min(0).optional(),orderId:z.string().optional(),reason:z.string().trim().min(10).max(2000),adminNote:z.string().trim().max(4000).optional()});
  const parsed=schema.safeParse(req.body||{});if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Provide seller, reserve percentage, holding period and a reason.');
  const d=parsed.data;
  const seller=await prisma.seller.findUnique({where:{id:d.sellerId}});if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  let amount=d.amount||0;
  if(!d.amount&&d.orderId){
    const order=await prisma.order.findUnique({where:{id:d.orderId},select:{sellerEarnings:true}});
    amount=order?Number(order.sellerEarnings||0)*d.percentage/100:0;
  }
  const reserve=await prisma.$transaction(async tx=>{
    const created=await tx.sellerPaymentReserve.create({data:{sellerId:d.sellerId,orderId:d.orderId||null,percentage:d.percentage,amount,holdingDays:d.holdingDays,releaseAt:new Date(Date.now()+d.holdingDays*24*60*60*1000),reason:d.reason,adminNote:d.adminNote||null,createdByAdminId:req.user.id}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'SELLER_RESERVE_CREATED',targetType:'SellerPaymentReserve',targetId:created.id,metadata:{sellerId:d.sellerId,orderId:d.orderId||null,percentage:d.percentage,amount,holdingDays:d.holdingDays,reason:d.reason},ipAddress:req.ip}});
    return created;
  });
  return ok(res,reserve,201);
}));
router.patch('/financial/reserves/:id',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const action=String(req.body?.action||'');
  if(!['RELEASE','EXTEND','REMOVE'].includes(action))return fail(res,400,'INVALID_RESERVE_ACTION','Use RELEASE, EXTEND or REMOVE.');
  const reason=String(req.body?.reason||'').trim();if(reason.length<10||reason.length>2000)return fail(res,400,'INVALID_RESERVE_REASON','Provide a justification between 10 and 2,000 characters.');
  const reserve=await prisma.sellerPaymentReserve.findUnique({where:{id:req.params.id}});
  if(!reserve)return fail(res,404,'RESERVE_NOT_FOUND','Reserve not found.');
  const data={adminNote:reason};
  if(action==='RELEASE'||action==='REMOVE'){data.status='RELEASED';data.releasedByAdminId=req.user.id;data.releasedAt=new Date();}
  if(action==='EXTEND'){
    const releaseAt=req.body?.releaseAt?new Date(req.body.releaseAt):new Date(reserve.releaseAt.getTime()+30*24*60*60*1000);
    if(Number.isNaN(releaseAt.getTime()))return fail(res,400,'INVALID_RELEASE_DATE','Provide a valid release date.');
    data.releaseAt=releaseAt;
  }
  const updated=await prisma.sellerPaymentReserve.update({where:{id:reserve.id},data});
  await audit(req,`SELLER_RESERVE_${action}`,'SellerPaymentReserve',reserve.id,{reason,releaseAt:data.releaseAt||null});
  return ok(res,updated);
}));
router.get('/financial/chargebacks',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>ok(res,await prisma.chargeback.findMany({orderBy:{createdAt:'desc'}}))));
router.post('/financial/chargebacks',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const schema=z.object({orderId:z.string().min(1),paymentReference:z.string().min(1),amount:z.coerce.number().positive(),reason:z.string().trim().max(2000).optional(),providerStatus:z.string().trim().max(100).optional(),responseDeadlineAt:z.coerce.date().optional(),evidence:z.record(z.string(),z.any()).optional()});
  const parsed=schema.safeParse(req.body||{});if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Provide order, payment reference and chargeback amount.');
  const d=parsed.data;
  const chargeback=await prisma.$transaction(async tx=>{
    const created=await tx.chargeback.upsert({where:{orderId_paymentReference:{orderId:d.orderId,paymentReference:d.paymentReference}},create:{orderId:d.orderId,paymentReference:d.paymentReference,amount:d.amount,reason:d.reason||null,providerStatus:d.providerStatus||null,responseDeadlineAt:d.responseDeadlineAt||null,evidence:d.evidence||null},update:{amount:d.amount,reason:d.reason||null,providerStatus:d.providerStatus||null,responseDeadlineAt:d.responseDeadlineAt||null,evidence:d.evidence||null,status:'PENDING'}});
    await tx.order.update({where:{id:d.orderId},data:{payoutHoldReason:'CHARGEBACK_PENDING'}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'CHARGEBACK_RECORDED','targetType':'Chargeback',targetId:created.id,metadata:{orderId:d.orderId,paymentReference:d.paymentReference,amount:d.amount,responseDeadlineAt:d.responseDeadlineAt||null},ipAddress:req.ip}});
    return created;
  });
  return ok(res,chargeback,201);
}));
router.patch('/financial/chargebacks/:id',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const schema=z.object({status:z.enum(['PENDING','WON','LOST','CANCELLED']),resolution:z.string().trim().min(10).max(4000),sellerResponsible:z.boolean().default(false)});
  const parsed=schema.safeParse(req.body||{});if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Provide a final status and resolution.');
  const d=parsed.data;
  const updated=await prisma.$transaction(async tx=>{
    const current=await tx.chargeback.findUnique({where:{id:req.params.id}});if(!current)throw Object.assign(new Error('Chargeback not found.'),{code:'CHARGEBACK_NOT_FOUND'});
    const chargeback=await tx.chargeback.update({where:{id:current.id},data:{status:d.status,resolution:d.resolution,resolvedAt:new Date()}});
    await tx.order.update({where:{id:current.orderId},data:{payoutHoldReason:d.status==='LOST'?'CHARGEBACK_LOST':d.status==='WON'?null:'CHARGEBACK_PENDING'}});
    if(d.status==='LOST'&&d.sellerResponsible){
      await tx.sellerNegativeBalance.create({data:{sellerId:(await tx.order.findUnique({where:{id:current.orderId},select:{sellerId:true}})).sellerId,orderId:current.orderId,chargebackId:current.id,amount:Number(current.amount),reason:`Lost chargeback for payment ${current.paymentReference}: ${d.resolution}`}});
    }
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'CHARGEBACK_RESOLVED',targetType:'Chargeback',targetId:current.id,metadata:{status:d.status,resolution:d.resolution,sellerResponsible:d.sellerResponsible},ipAddress:req.ip}});
    return chargeback;
  });
  return ok(res,updated);
}));
router.get('/financial/negative-balances',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>ok(res,await prisma.sellerNegativeBalance.findMany({include:{seller:{select:{id:true,businessName:true,userId:true}}},orderBy:{createdAt:'desc'}}))));
router.get('/applications',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{const applications=await prisma.adminApplication.findMany({include:{user:{select:{id:true,email:true,firstName:true,lastName:true,createdAt:true}}},orderBy:[{status:'asc'},{createdAt:'asc'}]});return ok(res,applications)}));
router.patch('/applications/:id/review',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const {decision,role,reviewNote}=req.body||{};
  if(!['APPROVE','REJECT'].includes(decision))return fail(res,400,'INVALID_DECISION','decision must be APPROVE or REJECT.');
  if(decision==='APPROVE'&&role!=='ADMIN')return fail(res,400,'INVALID_ROLE','Only an administrator account may be approved through this legacy application flow.');
  if(decision==='REJECT'&&role!==undefined)return fail(res,400,'INVALID_ROLE','A rejected application cannot be assigned an administrator role.');
  if(reviewNote!==undefined&&(typeof reviewNote!=='string'||reviewNote.length>1000))return fail(res,400,'INVALID_REVIEW_NOTE','reviewNote must be text of at most 1000 characters.');
  const application=await prisma.$transaction(async tx=>{
    const current=await tx.adminApplication.findUnique({where:{id:req.params.id},include:{user:true}});
    if(!current)throw Object.assign(new Error('Admin application not found.'),{code:'P2025'});
    if(current.status!=='PENDING')throw Object.assign(new Error('This admin application has already been reviewed.'),{code:'APPLICATION_ALREADY_REVIEWED'});
    const assignedRole=decision==='APPROVE'?role:null;
    const changed=await tx.adminApplication.updateMany({where:{id:current.id,status:'PENDING'},data:{status:decision==='APPROVE'?'APPROVED':'REJECTED',assignedRole,reviewedByUserId:req.user.id,reviewNote:reviewNote?.trim()||null,reviewedAt:new Date()}});
    if(changed.count!==1)throw Object.assign(new Error('This admin application has already been reviewed.'),{code:'APPLICATION_ALREADY_REVIEWED'});
    const updated=await tx.adminApplication.findUnique({where:{id:current.id}});
    await tx.user.update({where:{id:current.userId},data:{role:assignedRole||'BUYER',adminPermissions:[],status:'ACTIVE'}});
    await tx.notification.create({data:{userId:current.userId,type:'ADMIN_APPLICATION_REVIEW',title:decision==='APPROVE'?'Admin application approved':'Admin application declined',message:decision==='APPROVE'?`Your application was approved. Assigned role: ${role}.`:'Your administrator application was not approved.',data:{applicationId:current.id,status:updated.status,assignedRole}}});
    return updated;
  });
  await audit(req,decision==='APPROVE'?'ADMIN_APPLICATION_APPROVED':'ADMIN_APPLICATION_REJECTED','AdminApplication',application.id,{assignedRole:application.assignedRole});
  return ok(res,application);
}));
module.exports=router;
