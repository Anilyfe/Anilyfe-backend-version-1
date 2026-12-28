const express=require('express');
const crypto=require('crypto');
const https=require('https');
const {z}=require('zod');
const prisma=require('../lib/prisma');
const {ok,fail,asyncHandler}=require('../lib/http');
const {requireAuth,requireRole}=require('../middleware/auth');
const {audit}=require('../lib/audit');

const router=express.Router();
const TYPES=['SPONSORED_PRODUCT','FEATURED_PRODUCT','FEATURED_STOREFRONT','HOMEPAGE_BANNER','CATEGORY_SPONSORSHIP'];
const PACKAGES={
  FEATURED_PRODUCT:{STARTER:{price:800,days:3},GROWTH:{price:2000,days:8},PREMIUM:{price:5000,days:30}},
  FEATURED_STOREFRONT:{STARTER:{price:2000,days:7},GROWTH:{price:3500,days:14},PREMIUM:{price:6000,days:30}},
  HOMEPAGE_BANNER:{STARTER:{price:5000,days:7},GROWTH:{price:8000,days:14},PREMIUM:{price:15000,days:30}},
  CATEGORY_SPONSORSHIP:{STARTER:{price:3000,days:7},GROWTH:{price:5000,days:14},PREMIUM:{price:9000,days:30}}
};

async function getSeller(userId){
  return prisma.seller.findUnique({where:{userId}});
}

function initializePaystackTopup({email,amount,reference,metadata}){
  return new Promise((resolve,reject)=>{
    if(!process.env.PAYSTACK_SECRET_KEY)return reject(Object.assign(new Error('Paystack is not configured.'),{code:'PAYSTACK_NOT_CONFIGURED'}));
    const body=JSON.stringify({email,amount:Math.round(amount*100),currency:'NGN',reference,metadata,callback_url:process.env.PAYSTACK_CALLBACK_URL});
    const request=https.request({hostname:'api.paystack.co',path:'/transaction/initialize',method:'POST',headers:{Authorization:`Bearer ${process.env.PAYSTACK_SECRET_KEY}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},response=>{
      let raw='';response.on('data',chunk=>raw+=chunk);response.on('end',()=>{try{const result=JSON.parse(raw);if(response.statusCode<200||response.statusCode>=300||result.status!==true)return reject(new Error(result.message||'Paystack initialization failed.'));resolve(result.data);}catch(error){reject(error);}});
    });
    request.on('error',reject);request.write(body);request.end();
  });
}

router.get('/config',asyncHandler(async(req,res)=>{
  const settings=await prisma.marketplaceSetting.findMany({where:{key:{in:['advertisingEnabled','sponsoredProductsEnabled','featuredProductsEnabled','featuredStorefrontsEnabled','homepageBannerEnabled','categorySponsorshipEnabled','advertisingCpcRate']}}});
  const config={advertisingEnabled:true, sponsoredProductsEnabled:false, featuredProductsEnabled:false, featuredStorefrontsEnabled:false, homepageBannerEnabled:false, categorySponsorshipEnabled:false, advertisingCpcRate:50};
  for(const row of settings){
    if(row.key==='advertisingCpcRate')config[row.key]=Number(row.value)||50;
    else config[row.key]=row.value==='true';
  }
  return ok(res,config);
}));

router.get('/wallet',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const seller=await getSeller(req.user.id);if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller account not found.');
  const wallet=await prisma.advertisingWallet.upsert({where:{sellerId:seller.id},create:{sellerId:seller.id},update:{},include:{ledger:{orderBy:{createdAt:'desc'},take:100}}});
  return ok(res,wallet);
}));

router.post('/wallet/topup',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const amount=Number(req.body?.amount);if(!Number.isFinite(amount)||amount<500||Math.round(amount*100)!==amount*100)return fail(res,400,'INVALID_TOPUP','Minimum advertising top-up is ₦500.');
  const seller=await getSeller(req.user.id);if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller account not found.');
  if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');
  const wallet=await prisma.advertisingWallet.upsert({where:{sellerId:seller.id},create:{sellerId:seller.id},update:{}});
  const reference=`ADTOP-${crypto.randomUUID()}`;
  const data=await initializePaystackTopup({email:req.user.email,amount,reference,metadata:{sellerId:seller.id,walletId:wallet.id,type:'ADVERTISING_TOPUP'}});
  await prisma.advertisingLedgerEntry.create({data:{walletId:wallet.id,sellerId:seller.id,entryType:'TOPUP_INITIATED',direction:'CREDIT',amount,reference:`${reference}:initiated`,idempotencyKey:`${reference}:initiated`,metadata:{status:'PENDING'}}});
  return ok(res,{provider:'PAYSTACK',reference,amount,currency:'NGN',checkoutUrl:data.authorization_url,status:'initialized'},201);
}));

router.get('/campaigns',requireAuth,requireRole('SELLER','ADMIN'),asyncHandler(async(req,res)=>{
  if(['ADMIN','SUPER_ADMIN'].includes(req.user.role))return ok(res,await prisma.advertisingCampaign.findMany({include:{seller:{include:{user:{select:{email:true,firstName:true,lastName:true}}}},events:true},orderBy:{createdAt:'desc'}}));
  const seller=await getSeller(req.user.id);if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller account not found.');
  return ok(res,await prisma.advertisingCampaign.findMany({where:{sellerId:seller.id},include:{events:true},orderBy:{createdAt:'desc'}}));
}));

router.post('/campaigns/:id/pay',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const campaign=await prisma.advertisingCampaign.findUnique({where:{id:req.params.id},include:{seller:true}});
  if(!campaign||campaign.seller.userId!==req.user.id)return fail(res,404,'CAMPAIGN_NOT_FOUND','Campaign not found.');
  if(campaign.status==='ACTIVE'||campaign.status==='SCHEDULED')return fail(res,409,'CAMPAIGN_ALREADY_ACTIVE','Campaign is already active or scheduled.');
  if(campaign.type==='SPONSORED_PRODUCT')return fail(res,400,'CPC_USES_ADVERTISING_WALLET','Sponsored product campaigns are funded from the advertising wallet.');
  const package=PACKAGES[campaign.type]?.[String(campaign.packageCode||'').toUpperCase()];
  if(!package)return fail(res,400,'INVALID_ADVERTISING_PACKAGE','The campaign has no valid package.');
  const reference=campaign.paymentReference||`ADCP-${crypto.randomUUID()}`;
  const data=await initializePaystackTopup({email:req.user.email,amount:package.price,reference,metadata:{campaignId:campaign.id,sellerId:campaign.sellerId,type:'ADVERTISING_CAMPAIGN'}});
  await prisma.advertisingCampaign.update({where:{id:campaign.id},data:{paymentReference:reference,price:package.price,status:'PENDING_PAYMENT'}});
  return ok(res,{provider:'PAYSTACK',reference,amount:package.price,currency:'NGN',checkoutUrl:data.authorization_url,status:'initialized'},201);
}));

router.post('/campaigns',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const seller=await getSeller(req.user.id);if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller account not found.');
  if(seller.status!=='APPROVED')return fail(res,403,'SELLER_NOT_APPROVED','Only approved sellers can purchase advertising.');
  const schema=z.object({
    type:z.enum(TYPES),productId:z.string().optional(),categoryId:z.string().optional(),targetUrl:z.string().url().optional(),
    creativeUrl:z.string().url().optional(),headline:z.string().trim().max(160).optional(),description:z.string().trim().max(500).optional(),
    ctaText:z.string().trim().max(80).optional(),packageCode:z.string().trim().max(40).optional(),price:z.coerce.number().min(0),
    cpcRate:z.coerce.number().min(1).optional(),dailyBudget:z.coerce.number().min(100).optional(),startAt:z.coerce.date().optional(),endAt:z.coerce.date().optional()
  });
  const parsed=schema.safeParse(req.body||{});if(!parsed.success)return fail(res,400,'VALIDATION_ERROR','Invalid campaign details.');
  const d=parsed.data;
  if(d.type!=='SPONSORED_PRODUCT'){
    const package=PACKAGES[d.type]?.[String(d.packageCode||'').toUpperCase()];
    if(!package)return fail(res,400,'INVALID_ADVERTISING_PACKAGE','Choose a valid STARTER, GROWTH or PREMIUM package.');
    d.price=package.price;
  }else{
    d.price=0;
  }
  if(d.startAt&&d.endAt&&d.endAt<=d.startAt)return fail(res,400,'VALIDATION_ERROR','Campaign end date must be after start date.');
  if(d.type==='CATEGORY_SPONSORSHIP'&&d.categoryId&&d.startAt&&d.endAt){
    const conflict=await prisma.advertisingCampaign.findFirst({where:{type:'CATEGORY_SPONSORSHIP',categoryId:d.categoryId,status:{in:['ACTIVE','SCHEDULED']},AND:[{startAt:{lte:d.endAt}},{endAt:{gte:d.startAt}}]}});
    if(conflict)return fail(res,409,'SPONSORSHIP_SLOT_CONFLICT','This category has an active sponsor for the selected period.');
  }
  const reviewTypes=['HOMEPAGE_BANNER','CATEGORY_SPONSORSHIP'];
  const approvalStatus=reviewTypes.includes(d.type)?'PENDING_REVIEW':'NOT_REQUIRED';
  const campaign=await prisma.advertisingCampaign.create({data:{sellerId:seller.id,type:d.type,status:'PENDING_PAYMENT',approvalStatus,productId:d.productId||null,categoryId:d.categoryId||null,targetUrl:d.targetUrl||null,creativeUrl:d.creativeUrl||null,headline:d.headline||null,description:d.description||null,ctaText:d.ctaText||null,packageCode:d.packageCode||null,price:d.price,cpcRate:d.cpcRate||50,dailyBudget:d.dailyBudget||0,startAt:d.startAt||null,endAt:d.endAt||null}});
  await audit(req,'ADVERTISING_CAMPAIGN_CREATED','AdvertisingCampaign',campaign.id,{type:d.type,price:d.price});
  return ok(res,campaign,201);
}));

router.patch('/campaigns/:id/status',requireAuth,asyncHandler(async(req,res)=>{
  const campaign=await prisma.advertisingCampaign.findUnique({where:{id:req.params.id},include:{seller:true}});
  if(!campaign)return fail(res,404,'CAMPAIGN_NOT_FOUND','Campaign not found.');
  const admin=['ADMIN','SUPER_ADMIN'].includes(req.user.role);
  if(!admin&&campaign.seller.userId!==req.user.id)return fail(res,403,'FORBIDDEN','You do not own this campaign.');
  const status=String(req.body?.status||'').toUpperCase();
  const allowed=admin?['ACTIVE','PAUSED','REJECTED','EXPIRED','COMPLETED','SCHEDULED']:['PAUSED','ACTIVE','CANCELLED'];
  if(!allowed.includes(status))return fail(res,400,'INVALID_STATUS','Invalid campaign status.');
  const updated=await prisma.advertisingCampaign.update({where:{id:campaign.id},data:{status,approvalStatus:status==='REJECTED'?'REJECTED':campaign.approvalStatus}});
  await audit(req,'ADVERTISING_CAMPAIGN_STATUS_UPDATED','AdvertisingCampaign',campaign.id,{status});
  return ok(res,updated);
}));

router.post('/campaigns/:id/event',requireAuth,asyncHandler(async(req,res)=>{
  const campaign=await prisma.advertisingCampaign.findUnique({where:{id:req.params.id}});
  if(!campaign)return fail(res,404,'CAMPAIGN_NOT_FOUND','Campaign not found.');
  const eventType=String(req.body?.eventType||'CLICK').toUpperCase();
  const visitorKey=String(req.body?.visitorKey||'').slice(0,128)||null;
  if(!['IMPRESSION','CLICK','VALID_CLICK','PURCHASE'].includes(eventType))return fail(res,400,'INVALID_EVENT','Invalid advertising event.');
  if(eventType==='VALID_CLICK'||eventType==='CLICK'){
    if(!visitorKey)return fail(res,400,'VISITOR_KEY_REQUIRED','A visitor key is required for click validation.');
    const existing=await prisma.advertisingEvent.findUnique({where:{campaignId_eventType_visitorKey:{campaignId:campaign.id,eventType:'VALID_CLICK',visitorKey}}});
    if(existing)return ok(res,{valid:false,reason:'DUPLICATE_CLICK',event:existing});
  }
  const billedEvent=await prisma.$transaction(async tx=>{
    if(eventType==='VALID_CLICK'){
      const wallet=await tx.advertisingWallet.findUnique({where:{sellerId:campaign.sellerId}});
      const cpc=Number(campaign.cpcRate||50);
      if(!wallet||Number(wallet.balance)<cpc||Number(campaign.balance)<cpc)return {valid:false,reason:'INSUFFICIENT_ADVERTISING_BALANCE'};
      const todayStart=new Date();todayStart.setHours(0,0,0,0);
      const todaySpend=await tx.advertisingLedgerEntry.aggregate({where:{campaignId:campaign.id,entryType:'CPC_CLICK_CHARGE',createdAt:{gte:todayStart}},_sum:{amount:true}});
      if(Number(campaign.dailyBudget)>0&&Number(todaySpend._sum.amount||0)+cpc>Number(campaign.dailyBudget))return {valid:false,reason:'DAILY_BUDGET_REACHED'};
      const reference=`ADCLICK-${crypto.randomUUID()}`;
      await tx.advertisingWallet.update({where:{id:wallet.id},data:{balance:{decrement:cpc}}});
      await tx.advertisingCampaign.update({where:{id:campaign.id},data:{balance:{decrement:cpc},totalSpent:{increment:cpc}}});
      await tx.advertisingLedgerEntry.create({data:{walletId:wallet.id,campaignId:campaign.id,sellerId:campaign.sellerId,entryType:'CPC_CLICK_CHARGE',direction:'DEBIT',amount:cpc,reference,idempotencyKey:reference,metadata:{visitorKey}}});
      const event=await tx.advertisingEvent.create({data:{campaignId:campaign.id,eventType,visitorKey,userId:req.user?.id||null,valid:true,billed:cpc,metadata:{reference}}});
      return {valid:true,event};
    }
    const event=await tx.advertisingEvent.create({data:{campaignId:campaign.id,eventType,visitorKey,userId:req.user?.id||null,valid:true}});
    return {valid:true,event};
  });
  return ok(res,billedEvent);
}));

module.exports=router;
