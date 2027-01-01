const express=require('express'); const crypto=require('crypto'); const bcrypt=require('bcryptjs'); const {Resend}=require('resend'); const rateLimit=require('express-rate-limit'); const {z}=require('zod'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler,decimal}=require('../lib/http'); const {sign,setSession,requireAuth,requireRole}=require('../middleware/auth'); const {notify}=require('../lib/notifications'); const {audit}=require('../lib/audit'); const {verifyNIN}=require('../lib/nin-verification'); const {runKycCheck}=require('../lib/kyc-provider');
const {encryptSellerPii,decryptSellerPii,maskSellerPii}=require('../lib/seller-pii');
const {resolvePaystackAccount,createPaystackTransferRecipient}=require('../lib/paystack-bank');
const {normalizePayoutAccounts,publicPayoutAccounts,migrateLegacyPayoutAccounts}=require('../lib/payout-accounts');
const {matchesSellerRegisteredName}=require('../lib/seller-payout-bank');
const {foundingBenefitActive}=require('../lib/pricing');
const {eligibleProductCount,rankPayload,maybeNotifyRankChange}=require('../lib/seller-rank');
const {qualification}=require('../lib/founding-seller');
const {readDeliveryOptions}=require('../lib/marketplace-policy');
const {productImagePublicUrl}=require('../lib/product-image-policy');
const router=express.Router();
const kycLimiter=rateLimit({windowMs:60*60*1000,limit:8,standardHeaders:'draft-8',legacyHeaders:false,handler:(req,res)=>res.status(429).json({success:false,error:{code:'KYC_RATE_LIMITED',message:'Too many verification attempts. Please try again later.'}})});
const payoutAccountLimiter=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-8',legacyHeaders:false,handler:(req,res)=>res.status(429).json({success:false,error:{code:'PAYOUT_ACCOUNT_RATE_LIMITED',message:'Too many payout-account changes. Please wait before trying again.'}})});

function slugify(name){return String(name||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'')||'shop';}
function withPublicProductImages(product,userId){
  return {...product,images:(product.images||[]).map(image=>({...image,url:productImagePublicUrl(image.url,{publicUrl:process.env.R2_PUBLIC_URL,userId,sellerId:product.sellerId})}))};
}
async function uniqueSlug(tx,base,excludeId){
  let slug=slugify(base),n=0;
  for(;;){
    const existing=await tx.seller.findFirst({where:{slug,...(excludeId?{id:{not:excludeId}}:{})},select:{id:true}});
    if(!existing)return slug;
    n+=1;slug=`${slugify(base)}-${n}`;
  }
}
function shopReady(seller){
  return Boolean(String(seller.businessName||'').trim().length>=2&&String(seller.category||'').trim()&&String(seller.state||'').trim()&&String(seller.city||'').trim()&&String(seller.phone||'').trim());
}

const RULE_FLAT_KEYS=['localDelivery','nationwideDelivery','pickupAvailable','freeShippingInState','sameStateFee','outsideStateFee','processingTime','deliveryInstructions','pickupInstructions','leadTimeDays','deliveryNotes'];
function ruleNumber(value){
  if(value===undefined||value===null||value==='')return null;
  const parsed=Number(String(value).replace(/[^0-9.\-]/g,''));
  return Number.isFinite(parsed)&&parsed>=0?parsed:null;
}
function ruleText(value){
  if(value===undefined||value===null)return null;
  const text=String(value).trim();
  return text&&text!=='undefined'?text.slice(0,2000):null;
}
function ruleBoolean(value){
  if(value===undefined||value===null||value==='')return null;
  if(typeof value==='boolean')return value;
  return ['true','1','on','yes'].includes(String(value).toLowerCase());
}
/* Delivery rules arrive either nested ({deliveryRules}) or flat from the Seller Center form.
   Both are folded into one shape so pricing.js and the storefront read the same keys. */
function normalizeDeliveryRules(input){
  if(!input||typeof input!=='object')return null;
  const source={...input,...(input.deliveryRules&&typeof input.deliveryRules==='object'?input.deliveryRules:{})};
  const rules={};
  const has=Object.keys(source).some(key=>RULE_FLAT_KEYS.includes(key));
  if(!has)return null;
  for(const key of ['freeShippingInState','localDelivery','nationwideDelivery','pickupAvailable']){
    const value=ruleBoolean(source[key]);
    if(value!==null)rules[key]=value;
  }
  if(source.sameStateFee!==undefined)rules.sameStateFee=ruleNumber(source.sameStateFee);
  if(source.outsideStateFee!==undefined)rules.outsideStateFee=ruleNumber(source.outsideStateFee);
  const leadTime=source.leadTimeDays!==undefined?source.leadTimeDays:source.processingTime;
  if(leadTime!==undefined)rules.leadTimeDays=ruleNumber(leadTime);
  if(source.deliveryNotes!==undefined||source.deliveryInstructions!==undefined)rules.deliveryNotes=ruleText(source.deliveryNotes??source.deliveryInstructions);
  if(source.pickupInstructions!==undefined)rules.pickupInstructions=ruleText(source.pickupInstructions);
  return rules;
}
function publicDeliveryRules(settings,deliveryOptions){
  const rules=settings?.deliveryRules||{};
  const allowed=deliveryOptions||['localDelivery','nationwideDelivery','pickupAvailable'];
  return {
    dispatchState:settings?.dispatchState||null,
    freeShippingInState:allowed.includes('localDelivery')&&Boolean(rules.freeShippingInState),
    localDelivery:allowed.includes('localDelivery')&&(ruleBoolean(rules.localDelivery)??false),
    sameStateFee:ruleNumber(rules.sameStateFee)??0,
    outsideStateFee:ruleNumber(rules.outsideStateFee),
    leadTimeDays:ruleNumber(rules.leadTimeDays),
    deliveryNotes:ruleText(rules.deliveryNotes),
    pickupAvailable:allowed.includes('pickupAvailable')&&(ruleBoolean(rules.pickupAvailable)??false),
    pickupInstructions:ruleText(rules.pickupInstructions),
    nationwideDelivery:allowed.includes('nationwideDelivery')&&(ruleBoolean(rules.nationwideDelivery)??true)
  };
}
router.post('/me/verification/nin',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const nin=String(req.body?.nin||'');if(!/^\d{11}$/.test(nin))return fail(res,400,'INVALID_NIN','NIN must contain exactly 11 digits.');
  const names=z.object({firstName:z.string().trim().min(1).max(80),lastName:z.string().trim().min(1).max(80)}).parse(req.body||{});const d={...names,nin};
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  const result=await verifyNIN(d),verified=result.success;
  const status=verified?'VERIFIED':result.code==='NO_MATCH'?'NOT_MATCHED':'PENDING';
  const safeAudit=result.audit?{...result.audit,checkedAt:new Date().toISOString()}:null;
  let encryptedNin;
  try{encryptedNin=encryptSellerPii(d.nin);}catch(error){if(error.code==='SELLER_PII_KEY_MISSING')return fail(res,503,'SELLER_APPLICATION_STORAGE_UNAVAILABLE','Seller application storage is not configured. Contact marketplace support.');throw error;}
  await prisma.sellerVerification.upsert({where:{sellerId:seller.id},create:{sellerId:seller.id,nationalIdType:'NIN',nationalIdNumber:encryptedNin,ninVerificationStatus:status,ninVerifiedAt:verified?new Date():null,ninProvider:'IdentifyOrg',ninProviderResponse:safeAudit},update:{nationalIdType:'NIN',nationalIdNumber:encryptedNin,ninVerificationStatus:status,ninVerifiedAt:verified?new Date():null,ninProvider:'IdentifyOrg',ninProviderResponse:safeAudit}});
  return ok(res,{verified,status});
}));
router.post('/me/verify-identity',requireAuth,requireRole('SELLER'),kycLimiter,asyncHandler(async(req,res)=>{
  const d=z.object({
    firstName:z.string().trim().min(1).max(80),
    lastName:z.string().trim().min(1).max(80),
    nin:z.string().regex(/^\d{11}$/),
    selfie:z.string().regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/,'A captured selfie image is required.')
  }).parse(req.body||{});
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  let encryptedNin;
  try{encryptedNin=encryptSellerPii(d.nin);}catch(error){if(error.code==='SELLER_PII_KEY_MISSING')return fail(res,503,'SELLER_VERIFICATION_UNAVAILABLE','Seller verification storage is not configured. Contact marketplace support.');throw error;}

  const kyc=await runKycCheck(d);
  /* An outage must not reject a seller: leave the application untouched and ask them to retry. */
  if(kyc.inconclusive)return fail(res,503,'KYC_PROVIDER_UNAVAILABLE','Identity verification is temporarily unavailable. Please try again shortly.');

  const verdict={
    directorName:`${d.firstName} ${d.lastName}`.trim(),
    nationalIdType:'NIN',
    nationalIdNumber:encryptedNin,
    ninVerificationStatus:kyc.success?'VERIFIED':'NOT_MATCHED',
    ninVerifiedAt:kyc.success?new Date():null,
    ninProvider:kyc.provider,
    kycProvider:kyc.provider,
    kycStatus:kyc.success?'PASSED':'FAILED',
    kycMatchScore:kyc.matchScore,
    kycAudit:{...(kyc.audit||{}),code:kyc.code,checkedAt:new Date().toISOString()},
    selfieCapturedAt:new Date(),
    faceMatchVerifiedAt:kyc.success?new Date():null,
    status:kyc.success?'APPROVED':'REJECTED',
    rejectionReason:kyc.success?null:'Face match could not be verified against your NIN records.'
  };
  await prisma.sellerVerification.upsert({where:{sellerId:seller.id},create:{sellerId:seller.id,...verdict},update:verdict});
  await prisma.seller.update({
    where:{id:seller.id},
    data:kyc.success
      ?{verificationStatus:'APPROVED',status:'APPROVED',storeStatus:'Published',rejectionReason:null}
      :{verificationStatus:'REJECTED',rejectionReason:verdict.rejectionReason}
  });
  await audit(req,kyc.success?'SELLER_KYC_VERIFIED':'SELLER_KYC_REJECTED','Seller',seller.id,{provider:kyc.provider,code:kyc.code});
  return ok(res,{verified:kyc.success,verificationStatus:kyc.success?'APPROVED':'REJECTED',provider:kyc.provider,simulated:kyc.provider==='MOCK',message:kyc.success?'Identity verified. Your store is live.':'Your NIN and selfie did not match. Please try again in a well-lit setting.'});
}));
function profile(s){
  const storeName=s.storeName||s.businessName||'';
  return {
    ...s,
    storeName,
    description:s.description!==undefined?s.description:(s.bio||''),
    logo:s.logo||s.logoUrl||'',
    banner:s.banner||s.bannerUrl||'',
    contact:{
      phone:s.phone||'',
      email:s.businessEmail||'',
      dispatchAddress:[s.lga,s.city,s.state].filter(Boolean).join(', ')
    },
    commissionRate:decimal(s.commissionRate),
    verificationStatus:s.verificationStatus
  };
}
router.get('/',asyncHandler(async(req,res)=>{const rows=await prisma.seller.findMany({where:{status:'APPROVED'},include:{products:{where:{status:{in:['PUBLISHED','APPROVED','OUT_OF_STOCK']}},select:{id:true}}},orderBy:{createdAt:'desc'}}); return ok(res,rows.map(s=>{const {products,...seller}=s;return {...profile(seller),foundingSellerActive:Boolean(s.foundingSellerActive)}}))}));
router.post('/apply',requireAuth,asyncHandler(async(req,res)=>{
  if(['ADMIN','SUPER_ADMIN'].includes(req.user.role))return fail(res,400,'INVALID_ROLE','Admin accounts cannot apply as sellers through this endpoint.');
  const input={...(req.body||{})};
  for(const key of ['slug','bio','country','state','city','lga','phone','businessEmail','legalBusinessName','registrationType','cacRegistrationNumber','taxIdentificationNumber','nationalIdNumber','registeredAddress']){
    if(typeof input[key]==='string'&&!input[key].trim())input[key]=undefined;
  }
  if(input.startingPrice===''||input.startingPrice===null)delete input.startingPrice;
  const d=z.object({
    businessName:z.string().trim().min(2).max(180),
    slug:z.string().min(2).regex(/^[a-z0-9-]+$/).optional(),
    bio:z.string().trim().max(4000).optional(),
    category:z.string().trim().min(1).max(100),
    country:z.string().trim().min(1).max(100).optional(),
    state:z.string().trim().min(1).max(100).optional(),
    city:z.string().trim().min(1).max(100).optional(),
    lga:z.string().trim().min(1).max(100).optional(),
    phone:z.string().trim().min(5).max(40).optional(),
    businessEmail:z.string().email().optional(),
    startingPrice:z.number().nonnegative().optional(),
    hasAcceptedTerms:z.boolean().optional(),
    foundingPoliciesAccepted:z.boolean().optional(),
    legalBusinessName:z.string().trim().min(1).max(180).optional(),
    registrationType:z.string().trim().min(1).max(80).optional(),
    cacRegistrationNumber:z.string().trim().min(1).max(100).optional(),
    taxIdentificationNumber:z.string().trim().min(1).max(80).optional(),
    nationalIdNumber:z.string().regex(/^\d{11}$/).optional(),
    registeredAddress:z.string().trim().min(1).max(500).optional(),
  }).parse(input);
  if(await prisma.seller.findUnique({where:{userId:req.user.id}}))return fail(res,409,'SELLER_EXISTS','A seller application already exists for this account.');
  let nationalIdNumber;
  try{
    if(d.nationalIdNumber)nationalIdNumber=encryptSellerPii(d.nationalIdNumber);
  }catch(error){
    if(error.code==='SELLER_PII_KEY_MISSING')return fail(res,503,'SELLER_APPLICATION_STORAGE_UNAVAILABLE','Seller application storage is not configured. Contact marketplace support.');
    throw error;
  }
  const hasVerificationDetails=Boolean(d.legalBusinessName||d.registrationType||d.cacRegistrationNumber||d.taxIdentificationNumber||nationalIdNumber||d.registeredAddress);
  const result=await prisma.$transaction(async tx=>{
    const slug=await uniqueSlug(tx,d.slug||d.businessName);
    const seller=await tx.seller.create({data:{
      userId:req.user.id,businessName:d.businessName,slug,bio:d.bio,category:d.category,country:d.country||'Nigeria',
      state:d.state,city:d.city,lga:d.lga,phone:d.phone,businessEmail:d.businessEmail,
      startingPrice:d.startingPrice,hasAcceptedTerms:Boolean(d.hasAcceptedTerms),termsAcceptedAt:d.hasAcceptedTerms?new Date():null,
      foundingPoliciesAcceptedAt:d.foundingPoliciesAccepted?new Date():null,
      status:'PENDING',storeStatus:'Under Review',verificationStatus:'UNDER_REVIEW',foundingSellerActive:false,
      verification:{create:{
        legalBusinessName:d.legalBusinessName,registrationType:d.registrationType||'INDIVIDUAL',
        cacRegistrationNumber:d.cacRegistrationNumber,taxIdentificationNumber:d.taxIdentificationNumber,
        nationalIdType:nationalIdNumber?'NIN':undefined,nationalIdNumber,ninVerificationStatus:'PENDING',
        registeredAddress:d.registeredAddress,status:hasVerificationDetails?'UNDER_REVIEW':'NOT_STARTED'
      }}
    }});
    await tx.notification.create({data:{audienceRole:'ADMIN',type:'SELLER_APPLICATION',title:'New seller application',message:`${seller.businessName} submitted a seller application.`,data:{sellerId:seller.id}}});
    return {seller};
  });
  await notify({audienceRole:'ADMIN',type:'SELLER_VERIFICATION',title:'Seller verification submitted',message:`${result.seller.businessName} submitted verification documents.`,data:{sellerId:result.seller.id}});
  return ok(res,{...profile(result.seller),status:'PENDING',applicationUnderReview:true},201);
}));
router.get('/me/profile',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{const s=await prisma.seller.findUnique({where:{userId:req.user.id},include:{settings:true,verification:true}}); if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.'); const {settings,...sellerFields}=s; const listedProducts=await prisma.product.count({where:{sellerId:s.id,status:{in:['PUBLISHED','APPROVED','OUT_OF_STOCK']}}});const effectiveCommissionRate=foundingBenefitActive(s,listedProducts)?10:decimal(s.commissionRate);return ok(res,{...profile(sellerFields),effectiveCommissionRate,rank:rankPayload(listedProducts),verification:s.verification?{...s.verification,nationalIdNumber:maskSellerPii(s.verification.nationalIdNumber)}:null})}));
router.post('/buyer-feedback',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const schema=z.object({buyerId:z.string().min(1),orderId:z.string().min(1),rating:z.coerce.number().int().min(1).max(5),body:z.string().trim().max(2000).optional()});
  const parsed=schema.safeParse(req.body||{});if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Provide the buyer, order, and a 1 to 5 rating.');
  const d=parsed.data;
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  const order=await prisma.order.findUnique({where:{id:d.orderId}});
  if(!order||order.sellerId!==seller.id||order.buyerId!==d.buyerId||order.paymentStatus==='PENDING')return fail(res,403,'INVALID_BUYER_ORDER',"Buyer feedback is allowed only for the seller's paid orders.");
  const existing=await prisma.buyerReview.findUnique({where:{buyerId_sellerId_orderId:{buyerId:d.buyerId,sellerId:seller.id,orderId:d.orderId}}});
  if(existing)return fail(res,409,'BUYER_FEEDBACK_ALREADY_SUBMITTED','Feedback for this buyer and order was already submitted.');
  const review=await prisma.buyerReview.create({data:{buyerId:d.buyerId,sellerId:seller.id,orderId:d.orderId,rating:d.rating,body:d.body||null}});
  await audit(req,'SELLER_BUYER_FEEDBACK_CREATED','BuyerReview',review.id,{buyerId:d.buyerId,orderId:d.orderId,rating:d.rating});
  return ok(res,review,201);
}));
router.patch('/me/profile',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  const body=req.body||{};
  const allowed=['businessName','slug','bio','category','country','state','city','lga','phone','businessEmail','returnPolicy','refundPolicy','logoUrl','bannerUrl','profileImageUrl','featuredProductIds'];
  const aliases={storeName:'businessName',description:'bio',logo:'logoUrl',banner:'bannerUrl'};
  const data={};
  for(const key of allowed)if(body[key]!==undefined)data[key]=body[key];
  for(const [from,to] of Object.entries(aliases))if(body[from]!==undefined&&data[to]===undefined)data[to]=body[from];
  if(body.contact&&typeof body.contact==='object'){
    if(body.contact.phone!==undefined&&data.phone===undefined)data.phone=body.contact.phone;
    if(body.contact.email!==undefined&&data.businessEmail===undefined)data.businessEmail=body.contact.email;
  }
  if(!Object.keys(data).length)return fail(res,400,'NO_PROFILE_CHANGES','Provide at least one profile field to update.');
  if(data.slug!==undefined){
    const rawSlug=String(data.slug||'').trim();
    if(!rawSlug){
      delete data.slug;
    }else{
      const slug=rawSlug.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'');
      if(slug.length<3)return fail(res,400,'INVALID_STORE_SLUG','Store URL must contain at least 3 letters or numbers.');
      const taken=await prisma.seller.findFirst({where:{slug,id:{not:s.id}},select:{id:true}});
      if(taken)return fail(res,409,'STORE_SLUG_TAKEN','That store URL is already in use. Choose another.');
      data.slug=slug;
    }
  }
  const u=await prisma.seller.update({where:{id:s.id},data});
  await audit(req,'SELLER_PROFILE_UPDATED','Seller',s.id,{fields:Object.keys(data)});
  const listedProducts=await eligibleProductCount(prisma,u.id);
  const effectiveCommissionRate=foundingBenefitActive(u,listedProducts)?10:decimal(u.commissionRate);
  return ok(res,{...profile(u),effectiveCommissionRate,rank:rankPayload(listedProducts)});
}));
router.post('/me/founding-policies',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  const acceptedAt=s.foundingPoliciesAcceptedAt||new Date();
  if(!s.foundingPoliciesAcceptedAt)await prisma.seller.update({where:{id:s.id},data:{foundingPoliciesAcceptedAt:acceptedAt,hasAcceptedTerms:true}});
  await audit(req,'FOUNDING_POLICIES_ACCEPTED','Seller',s.id,{});
  const listedProducts=await eligibleProductCount(prisma,s.id);
  return ok(res,{foundingPoliciesAcceptedAt:acceptedAt,rank:rankPayload(listedProducts)});
}));
async function sellerForPayoutChange(req,res){
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id},include:{user:{select:{email:true,passwordHash,firstName:true,lastName:true}},settings:true,verification:{select:{legalBusinessName:true}}}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  if(!(await bcrypt.compare(String(req.body?.currentPassword||''),seller.user.passwordHash)))return fail(res,401,'INVALID_PASSWORD','Your current password is incorrect.');
  return seller;
}
async function sendPayoutChangeEmail(seller,subject,text){
  if(!seller.user.email||!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)throw Object.assign(new Error('Email notifications are not configured.'),{code:'EMAIL_NOT_CONFIGURED'});
  const result=await new Resend(process.env.RESEND_API_KEY).emails.send({from:process.env.EMAIL_FROM,to:seller.user.email,subject,text});
  if(result?.error)throw Object.assign(new Error('The email provider could not deliver the account-change notice.'),{code:'EMAIL_SEND_FAILED'});
}
function payoutChangeEmailError(res,error){
  if(['EMAIL_NOT_CONFIGURED','EMAIL_SEND_FAILED'].includes(error.code))return fail(res,503,error.code,'We could not send the payout account security email. No account change was made; check the verified email sender.');
  throw error;
}
router.get('/me/payout-accounts',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id},select:{id:true}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  const stored=await migrateLegacyPayoutAccounts(prisma,seller.id);
  return ok(res,publicPayoutAccounts(stored));
}));
router.post('/me/payout-accounts',requireAuth,requireRole('SELLER'),payoutAccountLimiter,asyncHandler(async(req,res)=>{
  const parsed=z.object({
    bankName:z.string().trim().min(1).max(120),
    bankCode:z.string().regex(/^\d+$/).max(20),
    accountNumber:z.string().regex(/^\d{10}$/),
    currentPassword:z.string().min(1).max(256),
    confirmed:z.literal(true),
    makeDefault:z.boolean().optional()
  }).safeParse(req.body||{});
  if(!parsed.success)return fail(res,400,'INVALID_BANK_DETAILS','Choose a detected bank, enter a valid 10-digit account number, confirm the resolved name, and enter your password.');
  const seller=await sellerForPayoutChange(req,res);
  if(!seller||res.headersSent)return;
  const details=parsed.data;
  const existing=normalizePayoutAccounts(seller.settings?.bankAccount);
  if(existing.accounts.length>=3)return fail(res,409,'PAYOUT_ACCOUNT_LIMIT','You can save up to three payout accounts. Remove an account before adding another.');
  let verified;
  try{verified=await resolvePaystackAccount(details.accountNumber,details.bankCode);}
  catch(error){
    if(error.code==='PAYSTACK_NOT_CONFIGURED')return fail(res,503,error.code,'Paystack is not configured to verify payout accounts.');
    if(error.code==='PAYOUT_ACCOUNT_UNVERIFIED')return fail(res,400,error.code,'Paystack could not verify this bank account.');
    throw error;
  }
  if(String(verified.account_number||'')!==details.accountNumber||!String(verified.account_name||'').trim())return fail(res,400,'PAYOUT_ACCOUNT_UNVERIFIED','Paystack could not verify this bank account.');
  const accountName=String(verified.account_name).trim();
  const nameMismatch=!matchesSellerRegisteredName(accountName,{
    businessName:seller.businessName,
    legalBusinessName:seller.verification?.legalBusinessName,
    firstName:seller.user.firstName,
    lastName:seller.user.lastName
  });
  try{
    await sendPayoutChangeEmail(seller,'ANILyfe payout account change requested',`A payout account change was requested for your ANILyfe seller account (${details.bankName}, ending ${details.accountNumber.slice(-4)}). Payouts will be paused for 24 hours after the change is saved. If you did not request this, contact ANILyfe support immediately.`);
  }catch(error){return payoutChangeEmailError(res,error);}
  let recipient;
  try{recipient=await createPaystackTransferRecipient(details.accountNumber,details.bankCode,accountName);}
  catch(error){
    if(error.code==='PAYSTACK_NOT_CONFIGURED')return fail(res,503,error.code,'Paystack is not configured to create payout recipients.');
    throw error;
  }
  const account={
    id:crypto.randomUUID(),
    bankName:details.bankName,
    bankCode:details.bankCode,
    accountName,
    last4:details.accountNumber.slice(-4),
    recipientCode:recipient.recipient_code,
    verified:true,
    nameReviewRequired:nameMismatch,
    createdAt:new Date().toISOString()
  };
  const payoutsPausedUntil=new Date(Date.now()+24*60*60*1000);
  const result=await prisma.$transaction(async tx=>{
    const current=await tx.sellerSetting.findUnique({where:{sellerId:seller.id}});
    const stored=normalizePayoutAccounts(current?.bankAccount);
    if(stored.accounts.length>=3)return {limit:true};
    const accounts=[...stored.accounts,account];
    const defaultAccountId=details.makeDefault||!stored.defaultAccountId?account.id:stored.defaultAccountId;
    const bankAccount={accounts,defaultAccountId,payoutsPausedUntil:payoutsPausedUntil.toISOString()};
    await tx.sellerSetting.upsert({where:{sellerId:seller.id},create:{sellerId:seller.id,bankAccount},update:{bankAccount}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'PAYOUT_ACCOUNT_ADDED',targetType:'Seller',targetId:seller.id,metadata:{bankCode:details.bankCode,last4:account.last4,isDefault:defaultAccountId===account.id,nameReviewRequired:nameMismatch,payoutsPausedUntil:payoutsPausedUntil.toISOString()},ipAddress:req.ip}});
    if(nameMismatch)await tx.auditLog.create({data:{actorUserId:req.user.id,action:'PAYOUT_ACCOUNT_NAME_REVIEW_REQUIRED',targetType:'Seller',targetId:seller.id,metadata:{bankCode:details.bankCode,last4:account.last4},ipAddress:req.ip}});
    return {bankAccount};
  },{isolationLevel:'Serializable'});
  if(result.limit)return fail(res,409,'PAYOUT_ACCOUNT_LIMIT','You can save up to three payout accounts. Remove an account before adding another.');
  return ok(res,{...publicPayoutAccounts(result.bankAccount),payoutsPausedUntil:payoutsPausedUntil.toISOString()},201);
}));
router.patch('/me/payout-accounts/:id/default',requireAuth,requireRole('SELLER'),payoutAccountLimiter,asyncHandler(async(req,res)=>{
  const seller=await sellerForPayoutChange(req,res);
  if(!seller||res.headersSent)return;
  const stored=normalizePayoutAccounts(seller.settings?.bankAccount);
  if(!stored.accounts.some(account=>account.id===req.params.id))return fail(res,404,'PAYOUT_ACCOUNT_NOT_FOUND','Payout account not found.');
  if(stored.defaultAccountId===req.params.id)return ok(res,publicPayoutAccounts(seller.settings.bankAccount));
  try{await sendPayoutChangeEmail(seller,'ANILyfe payout account change requested','The default payout account on your ANILyfe seller account was changed. Payouts will be paused for 24 hours. If you did not request this, contact ANILyfe support immediately.');}
  catch(error){return payoutChangeEmailError(res,error);}
  const payoutsPausedUntil=new Date(Date.now()+24*60*60*1000);
  const bankAccount={...stored,defaultAccountId:req.params.id,payoutsPausedUntil:payoutsPausedUntil.toISOString()};
  await prisma.sellerSetting.update({where:{sellerId:seller.id},data:{bankAccount}});
  await audit(req,'PAYOUT_ACCOUNT_DEFAULT_CHANGED','Seller',seller.id,{accountId:req.params.id,payoutsPausedUntil:payoutsPausedUntil.toISOString()});
  return ok(res,{...publicPayoutAccounts(bankAccount),payoutsPausedUntil:payoutsPausedUntil.toISOString()});
}));
router.delete('/me/payout-accounts/:id',requireAuth,requireRole('SELLER'),payoutAccountLimiter,asyncHandler(async(req,res)=>{
  const seller=await sellerForPayoutChange(req,res);
  if(!seller||res.headersSent)return;
  const stored=normalizePayoutAccounts(seller.settings?.bankAccount);
  const removed=stored.accounts.find(account=>account.id===req.params.id);
  if(!removed)return fail(res,404,'PAYOUT_ACCOUNT_NOT_FOUND','Payout account not found.');
  try{await sendPayoutChangeEmail(seller,'ANILyfe payout account change requested',`A payout account ending ${removed.last4} at ${removed.bankName} was removed from your ANILyfe seller account. Payouts will be paused for 24 hours. If you did not request this, contact ANILyfe support immediately.`);}
  catch(error){return payoutChangeEmailError(res,error);}
  const accounts=stored.accounts.filter(account=>account.id!==removed.id);
  const payoutsPausedUntil=new Date(Date.now()+24*60*60*1000);
  const bankAccount={...stored,accounts,defaultAccountId:removed.id===stored.defaultAccountId?(accounts[0]?.id||null):stored.defaultAccountId,payoutsPausedUntil:payoutsPausedUntil.toISOString()};
  await prisma.sellerSetting.update({where:{sellerId:seller.id},data:{bankAccount}});
  await audit(req,'PAYOUT_ACCOUNT_REMOVED','Seller',seller.id,{bankCode:removed.bankCode,last4:removed.last4,payoutsPausedUntil:payoutsPausedUntil.toISOString()});
  return ok(res,{...publicPayoutAccounts(bankAccount),payoutsPausedUntil:payoutsPausedUntil.toISOString()});
}));
router.get('/me/settings',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{const s=await prisma.seller.findUnique({where:{userId:req.user.id},include:{settings:true}});const settings=s?.settings;const dispatchState=settings?.dispatchState||s?.state||null;const deliveryOptions=await readDeliveryOptions(prisma);if(!settings)return ok(res,{deliveryRules:publicDeliveryRules({dispatchState},deliveryOptions),deliveryOptions,bankAccount:null,payoutAccounts:[]});const stored=await migrateLegacyPayoutAccounts(prisma,s.id);const payoutAccounts=publicPayoutAccounts(stored);return ok(res,{...settings,deliveryRules:publicDeliveryRules({...settings,dispatchState},deliveryOptions),deliveryOptions,...payoutAccounts})}));
router.patch('/me/settings',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id},include:{verification:{select:{legalBusinessName:true}},user:{select:{firstName:true,lastName:true}}}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  const d=req.body||{};
  if(Object.prototype.hasOwnProperty.call(d,'bankAccount'))return fail(res,400,'PAYOUT_ACCOUNT_ROUTE_REQUIRED','Manage payout accounts through the password-confirmed payout account screen.');
  const incoming=normalizeDeliveryRules(d);
  const deliveryOptions=await readDeliveryOptions(prisma);
  if(incoming&&['localDelivery','nationwideDelivery','pickupAvailable'].some(key=>incoming[key]===true&&!deliveryOptions.includes(key)))
    return fail(res,400,'DELIVERY_OPTION_DISABLED','One or more selected delivery options are disabled by marketplace policy.');
  const existing=await prisma.sellerSetting.findUnique({where:{sellerId:s.id}});
  const deliveryRules=incoming?{...(existing?.deliveryRules||{}),...incoming}:d.deliveryRules;
  const dispatchState=d.dispatchState!==undefined?String(d.dispatchState||'').trim()||null:undefined;
  const set=await prisma.sellerSetting.upsert({where:{sellerId:s.id},create:{sellerId:s.id,notifications:d.notifications,security:d.security,storeStatus:d.storeStatus,dispatchState:dispatchState??undefined,dispatchLocation:d.dispatchLocation,deliveryRules,payoutSchedule:d.payoutSchedule},update:{...(d.notifications!==undefined?{notifications:d.notifications}:{}),...(d.security!==undefined?{security:d.security}:{}),...(d.storeStatus!==undefined?{storeStatus:d.storeStatus}:{}),...(dispatchState!==undefined?{dispatchState}:{}),...(d.dispatchLocation!==undefined?{dispatchLocation:d.dispatchLocation}:{}),...(deliveryRules!==undefined?{deliveryRules}:{}),...(d.payoutSchedule!==undefined?{payoutSchedule:d.payoutSchedule}:{})}});
  await audit(req,'SELLER_SETTINGS_UPDATED','Seller',s.id,{fields:Object.keys(d)});
  const payoutAccounts=publicPayoutAccounts(set.bankAccount);
  return ok(res,{...set,deliveryRules:publicDeliveryRules(set,deliveryOptions),deliveryOptions,...payoutAccounts});
}));
router.get('/me/verification',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{const s=await prisma.seller.findUnique({where:{userId:req.user.id},include:{verification:true}});const verification=s?.verification||{status:'NOT_STARTED'};return ok(res,{...verification,nationalIdNumber:maskSellerPii(verification.nationalIdNumber)})}));
router.post('/me/verification',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  const d=z.object({
    legalBusinessName:z.string().max(180).optional(),registrationType:z.string().max(80).optional(),
    cacRegistrationNumber:z.string().max(100).optional(),taxIdentificationNumber:z.string().max(80).optional(),
    directorName:z.string().max(180).optional(),nationalIdType:z.string().max(40).optional(),
    nationalIdNumber:z.string().regex(/^\d{11}$/).optional(),registeredAddress:z.string().max(500).optional(),
    submittedDocuments:z.record(z.string(),z.unknown()).optional()
  }).parse(req.body||{});
  const previous=await prisma.sellerVerification.findUnique({where:{sellerId:s.id}});
  let encryptedNin;
  if(d.nationalIdNumber){
    try{encryptedNin=encryptSellerPii(d.nationalIdNumber);}catch(error){if(error.code==='SELLER_PII_KEY_MISSING')return fail(res,503,'SELLER_APPLICATION_STORAGE_UNAVAILABLE','Seller application storage is not configured. Contact marketplace support.');throw error;}
  }
  const {nationalIdNumber,...details}=d;
  const history=[...(Array.isArray(previous?.submissionHistory)?previous.submissionHistory:[]),{status:'UNDER_REVIEW',timestamp:new Date().toISOString()}];
  const data={...details,...(encryptedNin?{nationalIdNumber:encryptedNin}:{}),status:'UNDER_REVIEW',rejectionReason:null,submissionHistory:history,ninVerificationStatus:previous?.ninVerificationStatus||'PENDING'};
  const v=await prisma.sellerVerification.upsert({where:{sellerId:s.id},create:{sellerId:s.id,...data},update:data});
  await prisma.seller.update({where:{id:s.id},data:{verificationStatus:'UNDER_REVIEW'}});
  await notify({audienceRole:'ADMIN',type:'SELLER_VERIFICATION',title:'Seller verification submitted',message:`${s.businessName} submitted verification.`,data:{sellerId:s.id}});
  return ok(res,{...v,nationalIdNumber:maskSellerPii(v.nationalIdNumber)});
}));
router.get('/me/products',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller not found.');
  const page=Number(req.query.page||1),limit=Number(req.query.limit||100);
  if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(limit)||limit<1||limit>100)return fail(res,400,'INVALID_PAGINATION','Page must be a positive integer and limit must be between 1 and 100.');
  const where={sellerId:s.id};
  const [rows,total]=await Promise.all([
    prisma.product.findMany({where,include:{images:{orderBy:{sortOrder:'asc'}},variants:true},skip:(page-1)*limit,take:limit,orderBy:{createdAt:'desc'}}),
    prisma.product.count({where})
  ]);
  return ok(res,{items:rows.map(row=>withPublicProductImages(row,s.userId)),page,limit,total});
}));
router.get('/:idOrSlug',asyncHandler(async(req,res)=>{
  const key=req.params.idOrSlug,page=Number(req.query.page||1),limit=Number(req.query.limit||100);
  if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(limit)||limit<1||limit>100)return fail(res,400,'INVALID_PAGINATION','Page must be a positive integer and limit must be between 1 and 100.');
  const s=await prisma.seller.findFirst({where:{OR:[{id:key},{slug:key}]},include:{settings:true,verification:{select:{status:true,cacRegistrationNumber:true,taxIdentificationNumber:true}}}});
  if(!s||s.status!=='APPROVED')return fail(res,404,'SELLER_NOT_FOUND','Seller store not found.');
  const where={sellerId:s.id,status:{in:['PUBLISHED','APPROVED','OUT_OF_STOCK']}};
  const [productRows,total]=await Promise.all([
    prisma.product.findMany({where,include:{images:true,variants:true,seller:true},skip:(page-1)*limit,take:limit,orderBy:{createdAt:'desc'}}),
    prisma.product.count({where})
  ]);
  const products=productRows.map(product=>withPublicProductImages(product,s.userId));
  const {settings,verification,...publicSeller}=s;
  const deliveryOptions=await readDeliveryOptions(prisma);
  res.setHeader('Cache-Control','public, max-age=30, stale-while-revalidate=60');
  return ok(res,{
    profile:{...profile(publicSeller),foundingSellerActive:Boolean(s.foundingSellerActive),businessVerified:Boolean(verification?.cacRegistrationNumber&&verification?.status==='APPROVED'),delivery:publicDeliveryRules(settings,deliveryOptions)},
    products,featuredProducts:products.filter(p=>(s.featuredProductIds||[]).includes(p.id)).slice(0,3),
    productPage:{page,limit,total}
  });
}));
module.exports=router;
