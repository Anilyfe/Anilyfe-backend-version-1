const express=require('express');const crypto=require('crypto');const https=require('https');const rateLimit=require('express-rate-limit');const prisma=require('../lib/prisma');const {ok,fail,asyncHandler}=require('../lib/http');const {requireAuth,requireRole}=require('../middleware/auth');const {notify}=require('../lib/notifications');
const {pendingKeyFor,buildPaymentReference,claimProviderEvent,DEFAULT_ABANDONED_PAYMENT_MINUTES}=require('../lib/payment-integrity');
const {consumeReservations}=require('../lib/reservations');
const router=express.Router();
const bankLookupLimiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:'draft-8',legacyHeaders:false});
function paystack(path,method,data,token){return new Promise((resolve,reject)=>{const body=data?JSON.stringify(data):'';const r=https.request({hostname:'api.paystack.co',path,method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{let raw='';res.on('data',d=>raw+=d);res.on('end',()=>{try{const j=JSON.parse(raw);res.statusCode>=200&&res.statusCode<300?resolve(j):reject(new Error(j.message||'Paystack error'))}catch(e){reject(e)}})});r.on('error',reject);if(body)r.write(body);r.end()})}
function referenceToken(){return crypto.randomBytes(6).toString('hex').toUpperCase()}

const BANK_CACHE_TTL_MS=6*60*1000;
let bankCache=null;
/* Paystack currently returns all ~293 Nigerian banks on one page, but it has capped this
   endpoint before, and a payout dropdown missing most banks is not worth finding out about
   per request — so follow the pagination metadata and cache the result. */
async function listNigerianBanks(token){
  if(bankCache&&Date.now()<bankCache.expiresAt)return bankCache.banks;
  const banks=[],seen=new Set();
  let page=1,pages=1;
  do{
    const response=await paystack(`/bank?country=nigeria&perPage=100&page=${page}`,'GET',null,token);
    for(const bank of response.data||[])if(bank.code&&!seen.has(bank.code)){seen.add(bank.code);banks.push({name:bank.name,code:bank.code});}
    const meta=response.meta||{};
    pages=Math.max(1,Number(meta.totalPages||meta.total_pages||meta.page_count||1)||1);
    page+=1;
  }while(page<=pages&&page<=12);
  bankCache={banks,expiresAt:Date.now()+BANK_CACHE_TTL_MS};
  return banks;
}

async function consumeOrderInventory(tx,orderIds){
  const items=await tx.orderItem.findMany({where:{orderId:{in:orderIds}}});
  for(const item of items)if(item.variantId){const rows=await tx.$queryRawUnsafe('UPDATE "ProductVariant" SET "stock"="stock"-$1, "reserved"="reserved"-$1, "available"=("stock"-$1)>0, "updatedAt"=NOW() WHERE "id"=$2 AND "reserved">=$1 AND "stock">=$1 RETURNING "id"',item.quantity,item.variantId);if(!rows.length)throw Object.assign(new Error('Inventory reservation mismatch'),{code:'INVENTORY_MISMATCH'});}
  await consumeReservations(tx,orderIds);
}

async function flagDuplicateCharge(tx,{payment,orderIds=[],checkoutSessionId=null,reason}){
  const metadata={reference:payment.reference,amount:Number(payment.amount),currency:payment.currency,orderIds,checkoutSessionId,reason};
  await tx.auditLog.create({data:{action:'PAYMENT_DUPLICATE_CHARGE_DETECTED',targetType:'Payment',targetId:payment.id,metadata,ipAddress:null}});
  return metadata;
}

async function markPaid(reference,event){
  const payment=await prisma.payment.findUnique({where:{reference},include:{order:true,checkoutSession:true}});
  if(!payment)return {found:false};
  if(payment.checkoutSessionId)return markSessionPaid(payment,event);
  if(!payment.orderId||!payment.order)throw Object.assign(new Error('Payment must be associated with an order or checkout session.'),{code:'PAYMENT_ORDER_ASSOCIATION_INVALID'});
  const gatewayAmount=Number(event?.data?.amount||0);
  const gatewayCurrency=String(event?.data?.currency||'').toUpperCase();
  if(gatewayAmount!==Math.round(Number(payment.amount)*100)||gatewayCurrency!==payment.currency.toUpperCase())throw Object.assign(new Error('payment amount or currency mismatch'),{code:'AMOUNT_MISMATCH'});
  const result=await prisma.$transaction(async tx=>{
    const claimed=await tx.payment.updateMany({where:{id:payment.id,status:{in:['PENDING','FAILED']}},data:{status:'PAID',pendingKey:null,channel:event?.data?.channel||null,gatewayResponse:event?.data?.gateway_response||null,providerPayload:event||payment.providerPayload,paidAt:new Date()}});
    if(!claimed.count){const current=await tx.payment.findUnique({where:{id:payment.id},select:{status:true}});if(current?.status==='PAID')return {alreadyPaid:true};throw Object.assign(new Error('Payment is no longer pending.'),{code:'PAYMENT_NOT_PENDING'});}
    const orderClaim=await tx.order.updateMany({where:{id:payment.orderId,paymentStatus:'PENDING'},data:{paymentStatus:'PAID',orderStatus:'CONFIRMED',paidAt:new Date()}});
    if(!orderClaim.count){
      const metadata=await flagDuplicateCharge(tx,{payment,orderIds:[payment.orderId],reason:'The order was already settled by a different payment.'});
      return {alreadyPaid:false,duplicateCharge:true,metadata};
    }
    await tx.orderTimeline.create({data:{orderId:payment.orderId,status:'CONFIRMED',note:'Payment verified by Paystack.'}});
    await consumeOrderInventory(tx,[payment.orderId]);
    await tx.auditLog.create({data:{action:'PAYMENT_SETTLED',targetType:'Payment',targetId:payment.id,metadata:{orderId:payment.orderId,reference:payment.reference,amount:Number(payment.amount),currency:payment.currency}}});
    return {alreadyPaid:false};
  });
  if(result.duplicateCharge){
    await notify({audienceRole:'ADMIN',type:'PAYMENT_DUPLICATE_CHARGE',title:'Possible duplicate charge',message:`Payment ${payment.reference} settled for an order that was already paid. Manual reconciliation is required.`,data:{reference:payment.reference,orderId:payment.orderId,amount:Number(payment.amount)}});
    if(payment.order?.buyerId)await notify({userId:payment.order.buyerId,type:'PAYMENT_REVIEW',title:'Payment needs review',message:`We received an extra payment of ${payment.currency} ${Number(payment.amount).toFixed(2)} for order ${payment.order.orderNumber}. Support will review it and resolve the difference.`,data:{reference:payment.reference,orderId:payment.orderId}});
    return {found:true,...result};
  }
  if(!result.alreadyPaid)await notify({userId:payment.order.buyerId,type:'PAYMENT_SUCCESS',title:'Payment confirmed',message:`Payment for ${payment.order.orderNumber} was verified.`,data:{orderId:payment.orderId}});
  return {found:true,...result};
}

async function markSessionPaid(payment,event){
  const session=await prisma.checkoutSession.findUnique({where:{id:payment.checkoutSessionId},include:{buyer:true,orders:{include:{seller:true}}}});
  if(!session||!session.orders.length)throw Object.assign(new Error('Checkout session has no associated orders.'),{code:'CHECKOUT_ORDERS_MISSING'});
  const gatewayAmount=Number(event?.data?.amount||0);
  const gatewayCurrency=String(event?.data?.currency||'').toUpperCase();
  if(gatewayAmount!==Math.round(Number(payment.amount)*100)||gatewayCurrency!==payment.currency.toUpperCase())throw Object.assign(new Error('payment amount or currency mismatch'),{code:'AMOUNT_MISMATCH'});
  const result=await prisma.$transaction(async tx=>{
    const paidAt=new Date();
    const claimed=await tx.payment.updateMany({where:{id:payment.id,status:{in:['PENDING','FAILED']}},data:{status:'PAID',pendingKey:null,channel:event?.data?.channel||null,gatewayResponse:event?.data?.gateway_response||null,providerPayload:event||payment.providerPayload,paidAt}});
    if(!claimed.count){const current=await tx.payment.findUnique({where:{id:payment.id},select:{status:true}});if(current?.status==='PAID')return {alreadyPaid:true};throw Object.assign(new Error('Payment is no longer pending.'),{code:'PAYMENT_NOT_PENDING'});}
    const sessionClaim=await tx.checkoutSession.updateMany({where:{id:session.id,status:'PENDING_PAYMENT'},data:{status:'PAID',paidAt}});
    if(!sessionClaim.count){
      const orderIds=session.orders.map(order=>order.id);
      const metadata=await flagDuplicateCharge(tx,{payment,orderIds,checkoutSessionId:session.id,reason:'The checkout session was already settled by a different payment.'});
      return {alreadyPaid:false,duplicateCharge:true,metadata};
    }
    const orderIds=session.orders.map(order=>order.id);
    const orderClaim=await tx.order.updateMany({where:{id:{in:orderIds},paymentStatus:'PENDING'},data:{paymentStatus:'PAID',orderStatus:'CONFIRMED',paidAt}});
    if(orderClaim.count!==orderIds.length)throw Object.assign(new Error('One or more orders are no longer awaiting payment.'),{code:'ORDER_PAYMENT_STATE_CONFLICT'});
    await tx.orderTimeline.createMany({data:orderIds.map(orderId=>({orderId,status:'CONFIRMED',note:'Payment verified by Paystack.'}))});
    await consumeOrderInventory(tx,orderIds);
    await tx.auditLog.create({data:{action:'PAYMENT_SETTLED',targetType:'Payment',targetId:payment.id,metadata:{checkoutSessionId:session.id,orderIds,reference:payment.reference,amount:Number(payment.amount),currency:payment.currency}}});
    return {alreadyPaid:false};
  });
  if(result.duplicateCharge){
    await notify({audienceRole:'ADMIN',type:'PAYMENT_DUPLICATE_CHARGE',title:'Possible duplicate charge',message:`Payment ${payment.reference} settled for a checkout session that was already paid. Manual reconciliation is required.`,data:{reference:payment.reference,checkoutSessionId:session.id,amount:Number(payment.amount)}});
    if(session.buyerId)await notify({userId:session.buyerId,type:'PAYMENT_REVIEW',title:'Payment needs review',message:`We received an extra payment of ${payment.currency} ${Number(payment.amount).toFixed(2)}. Support will review it and resolve the difference.`,data:{reference:payment.reference,checkoutSessionId:session.id}});
    return {found:true,...result};
  }
  if(!result.alreadyPaid){
    await notify({userId:session.buyerId,type:'PAYMENT_SUCCESS',title:'Payment confirmed',message:`Payment for ${session.orders.length} seller orders was verified.`,data:{checkoutSessionId:session.id,orderIds:session.orders.map(order=>order.id)}});
    for(const order of session.orders)await notify({userId:order.seller.userId,type:'PAYMENT_SUCCESS',title:'Order payment confirmed',message:`Payment for order ${order.orderNumber} was verified.`,data:{orderId:order.id}});
  }
  return {found:true,...result};
}

async function markFailed(reference,event){
  const payment=await prisma.payment.findUnique({where:{reference},include:{order:true,checkoutSession:{include:{orders:true}}}});
  if(!payment)return {found:false};
  const result=await prisma.$transaction(async tx=>{
    const changed=await tx.payment.updateMany({where:{id:payment.id,status:'PENDING'},data:{status:'FAILED',pendingKey:null,gatewayResponse:event?.data?.gateway_response||event?.data?.message||'Payment failed',providerPayload:event||payment.providerPayload}});
    if(changed.count)await tx.auditLog.create({data:{action:'PAYMENT_FAILED',targetType:'Payment',targetId:payment.id,metadata:{orderId:payment.orderId,reference:payment.reference},ipAddress:null}});
    return {found:true,updated:changed.count===1};
  });
  if(result.updated)await notify({userId:payment.checkoutSession?.buyerId||payment.order?.buyerId,type:'PAYMENT_FAILED',title:'Payment was not completed',message:payment.checkoutSession?`Payment for ${payment.checkoutSession.orders.length} seller orders was not successful. You can retry checkout.`:`Payment for ${payment.order.orderNumber} was not successful. You can retry checkout.`,data:{orderId:payment.orderId,checkoutSessionId:payment.checkoutSessionId}});
  return result;
}

async function acquirePayment({orderId=null,checkoutSessionId=null,amount,currency,scope}){
  const pendingKey=pendingKeyFor({orderId,checkoutSessionId});
  if(!pendingKey)throw Object.assign(new Error('A payment must belong to an order or a checkout session.'),{code:'PAYMENT_ORDER_ASSOCIATION_INVALID'});
  const existing=await prisma.payment.findFirst({where:{pendingKey,status:'PENDING'},orderBy:{createdAt:'desc'}});
  if(existing)return {payment:existing,created:false};
  try{
    const payment=await prisma.payment.create({data:{orderId,checkoutSessionId,provider:'PAYSTACK',reference:buildPaymentReference(scope,referenceToken()),pendingKey,amount,currency,status:'PENDING'}});
    return {payment,created:true};
  }catch(error){
    if(error.code!=='P2002')throw error;
    const winner=await prisma.payment.findFirst({where:{pendingKey,status:'PENDING'},orderBy:{createdAt:'desc'}});
    if(winner)return {payment:winner,created:false};
    throw error;
  }
}

async function retireAbandonedPayment(payment,now=new Date()){
  const cutoff=new Date(now.getTime()-DEFAULT_ABANDONED_PAYMENT_MINUTES*60*1000);
  if(!payment.createdAt||new Date(payment.createdAt).getTime()>cutoff.getTime())return false;
  const changed=await prisma.payment.updateMany({where:{id:payment.id,status:'PENDING'},data:{status:'FAILED',pendingKey:null,gatewayResponse:'Payment was abandoned before it completed.'}});
  if(changed.count)await prisma.auditLog.create({data:{action:'PAYMENT_ABANDONED',targetType:'Payment',targetId:payment.id,metadata:{reference:payment.reference,orderId:payment.orderId,checkoutSessionId:payment.checkoutSessionId},ipAddress:null}});
  return changed.count>0;
}

async function initializePayment({orderId=null,checkoutSessionId=null,amount,currency,scope,email,metadata,callbackUrl}){
  let acquired=await acquirePayment({orderId,checkoutSessionId,amount,currency,scope});
  if(await retireAbandonedPayment(acquired.payment)){
    acquired=await acquirePayment({orderId,checkoutSessionId,amount,currency,scope});
  }
  const payment=acquired.payment;
  const stored=payment.providerPayload||null;
  if(stored&&stored.authorization_url)return {payment,reused:true,authorizationUrl:stored.authorization_url};
  if(!process.env.PAYSTACK_SECRET_KEY)return {payment,configurationRequired:true};
  const response=await paystack('/transaction/initialize','POST',{email,amount:Math.round(Number(amount)*100),currency,reference:payment.reference,metadata,callback_url:callbackUrl||undefined},process.env.PAYSTACK_SECRET_KEY);
  await prisma.payment.update({where:{id:payment.id},data:{providerPayload:response.data}});
  return {payment,authorizationUrl:response.data.authorization_url};
}

router.post('/initialize-session',requireAuth,requireRole('BUYER','SELLER'),asyncHandler(async(req,res)=>{
  const session=await prisma.checkoutSession.findUnique({where:{id:req.body?.checkoutSessionId},include:{buyer:true,orders:true}});
  if(!session||session.buyerId!==req.user.id)return fail(res,404,'CHECKOUT_SESSION_NOT_FOUND','Checkout session not found.');
  if(session.status==='PAID')return fail(res,409,'ALREADY_PAID','Checkout session is already paid.');
  if(session.status!=='PENDING_PAYMENT')return fail(res,409,'CHECKOUT_NOT_PAYABLE','Checkout session is not awaiting payment.');
  const result=await initializePayment({
    checkoutSessionId:session.id,amount:session.total,currency:session.currency,scope:session.reference,email:req.user.email,
    metadata:{checkoutSessionId:session.id,orderIds:session.orders.map(order=>order.id)},callbackUrl:process.env.PAYSTACK_CALLBACK_URL
  });
  if(result.configurationRequired)return ok(res,{provider:'PAYSTACK',reference:result.payment.reference,amount:Number(session.total),currency:session.currency,status:'configuration_required',message:'PAYSTACK_SECRET_KEY is not configured.'});
  return ok(res,{provider:'PAYSTACK',reference:result.payment.reference,checkoutSessionId:session.id,amount:Number(session.total),currency:session.currency,checkoutUrl:result.authorizationUrl,status:'initialized',reused:result.reused===true});
}));

router.post('/initialize',requireAuth,requireRole('BUYER','SELLER'),asyncHandler(async(req,res)=>{
  const {orderId}=req.body||{};
  const order=await prisma.order.findUnique({where:{id:orderId},include:{buyer:true}});
  if(!order||order.buyerId!==req.user.id)return fail(res,404,'ORDER_NOT_FOUND','Order not found.');
  if(order.paymentStatus==='PAID')return fail(res,409,'ALREADY_PAID','Order is already paid.');
  if(order.orderStatus!=='PENDING_PAYMENT')return fail(res,409,'ORDER_NOT_PAYABLE','Order is not awaiting payment.');
  const result=await initializePayment({
    orderId:order.id,amount:order.total,currency:order.currency,scope:order.orderNumber,email:req.user.email,
    metadata:{orderId:order.id,orderNumber:order.orderNumber},callbackUrl:process.env.PAYSTACK_CALLBACK_URL
  });
  if(result.configurationRequired)return ok(res,{provider:'PAYSTACK',reference:result.payment.reference,amount:Number(order.total),currency:order.currency,status:'configuration_required',message:'PAYSTACK_SECRET_KEY is not configured.'});
  return ok(res,{provider:'PAYSTACK',reference:result.payment.reference,amount:Number(order.total),currency:order.currency,checkoutUrl:result.authorizationUrl,status:'initialized',reused:result.reused===true});
}));

async function verifyPayment(req,res){
  const payment=await prisma.payment.findUnique({where:{reference:req.params.reference},include:{order:true,checkoutSession:true}});
  if(!payment)return fail(res,404,'PAYMENT_NOT_FOUND','Payment not found.');
  const ownerId=payment.checkoutSession?.buyerId||payment.order?.buyerId;
  if(!ownerId)return fail(res,409,'PAYMENT_ORDER_ASSOCIATION_INVALID','Payment is not linked to an order or checkout session.');
  if(ownerId!==req.user.id&&!['ADMIN','SUPER_ADMIN'].includes(req.user.role))return fail(res,403,'FORBIDDEN','You do not have access to this payment.');
  if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');
  const response=await paystack(`/transaction/verify/${encodeURIComponent(payment.reference)}`,'GET',null,process.env.PAYSTACK_SECRET_KEY);
  if(!response.data||response.data.status!=='success'){
    if(['failed','abandoned'].includes(String(response.data?.status||'').toLowerCase()))await markFailed(payment.reference,response);
    return fail(res,409,'PAYMENT_NOT_CONFIRMED','Paystack has not confirmed this payment.');
  }
  const result=await markPaid(payment.reference,response);
  return ok(res,{verified:true,...result,orderId:payment.orderId,checkoutSessionId:payment.checkoutSessionId});
}

router.post('/verify/:reference',requireAuth,asyncHandler(verifyPayment));
router.post('/verify-session/:reference',requireAuth,asyncHandler(verifyPayment));

router.post('/admin/orders/:orderId/refund',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{
  const amount=Number(req.body?.amount);
  const reason=String(req.body?.reason||'').trim();
  if(!Number.isFinite(amount)||amount<=0||reason.length<10||reason.length>2000)return fail(res,400,'INVALID_REFUND','Provide a positive refund amount and a reason between 10 and 2,000 characters.');
  if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');
  const order=await prisma.order.findUnique({where:{id:req.params.orderId},include:{payments:{where:{status:'PAID'},orderBy:{paidAt:'desc'},take:1}}});
  if(!order)return fail(res,404,'ORDER_NOT_FOUND','Order not found.');
  if(amount>Number(order.total))return fail(res,400,'REFUND_EXCEEDS_ORDER','Refund amount cannot exceed the order total.');
  const payment=order.payments[0];if(!payment)return fail(res,409,'NO_SUCCESSFUL_PAYMENT','The order has no successful provider payment.');
  const response=await paystack('/refund','POST',{transaction:payment.reference,amount:Math.round(amount*100),currency:order.currency,customer_note:reason,merchant_note:`ANILyfe refund for ${order.orderNumber}`},process.env.PAYSTACK_SECRET_KEY);
  const refundData=response.data||response;
  const refund=await prisma.$transaction(async tx=>{
    const existing=await tx.refund.findUnique({where:{orderId:order.id}});
    if(existing&&existing.status==='COMPLETED')return existing;
    const created=await tx.refund.upsert({where:{orderId:order.id},create:{orderId:order.id,amount,reason,status:'PROCESSING',provider:'PAYSTACK',providerReference:String(refundData.reference||refundData.id||payment.reference),providerPayload:refundData,processedByUserId:req.user.id},update:{amount,reason,status:'PROCESSING',provider:'PAYSTACK',providerReference:String(refundData.reference||refundData.id||payment.reference),providerPayload:refundData,processedByUserId:req.user.id}});
    await tx.order.update({where:{id:order.id},data:{orderStatus:Number(amount)>=Number(order.total)?'REFUND_PENDING':'DISPUTE_PENDING',paymentStatus:Number(amount)>=Number(order.total)?'REFUNDED':'PARTIALLY_REFUNDED'}});
    await tx.financialLedgerEntry.create({data:{sellerId:order.sellerId,userId:order.buyerId,orderId:order.id,entryType:'REFUND_REQUESTED',account:'SELLER_EARNINGS_PENDING',direction:'DEBIT',amount,reference:String(refundData.reference||payment.reference),idempotencyKey:`refund-request:${order.id}:${String(refundData.reference||payment.reference)}`,metadata:{reason,provider:'PAYSTACK',partial:Number(amount)<Number(order.total)}}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'REFUND_REQUESTED',targetType:'Refund',targetId:created.id,metadata:{orderId:order.id,paymentReference:payment.reference,amount,reason},ipAddress:req.ip}});
    return created;
  });
  return ok(res,{refund,status:'PROCESSING',provider:refundData});
}));

router.get('/banks',requireAuth,requireRole('BUYER','SELLER'),bankLookupLimiter,asyncHandler(async(req,res)=>{if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');return ok(res,await listNigerianBanks(process.env.PAYSTACK_SECRET_KEY))}));
router.get('/resolve-account',requireAuth,requireRole('BUYER','SELLER'),bankLookupLimiter,asyncHandler(async(req,res)=>{const number=String(req.query.account_number||''),bank=String(req.query.bank_code||'');if(!/^\d{10}$/.test(number)||!/^\d+$/.test(bank))return fail(res,400,'INVALID_BANK_DETAILS','A valid 10-digit account number and bank are required.');if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');const response=await paystack(`/bank/resolve?account_number=${encodeURIComponent(number)}&bank_code=${encodeURIComponent(bank)}`,'GET',null,process.env.PAYSTACK_SECRET_KEY);return ok(res,{accountName:response.data?.account_name,accountNumber:response.data?.account_number,bankCode:bank})}));

router.post('/webhook',express.raw({type:'application/json'}),asyncHandler(async(req,res)=>{
  const signature=req.headers['x-paystack-signature'];
  if(!process.env.PAYSTACK_SECRET_KEY||!signature||!Buffer.isBuffer(req.body))return res.status(400).send('invalid');
  const expected=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY).update(req.body).digest('hex');
  const expectedBytes=Buffer.from(expected),suppliedBytes=Buffer.from(String(signature));
  if(expectedBytes.length!==suppliedBytes.length||!crypto.timingSafeEqual(expectedBytes,suppliedBytes))return res.status(401).send('invalid signature');
  let event;
  try{event=JSON.parse(req.body.toString());}
  catch{return res.status(400).send('invalid event payload');}
  const providerEventId=crypto.createHash('sha256').update(req.body).digest('hex');
  const claim=await claimProviderEvent(prisma,{provider:'PAYSTACK',providerEventId,eventType:String(event.event||'unknown'),reference:event.data?.reference||null,payload:event});
  if(!claim.owned)return res.status(200).send('ok');
  const paymentEvent=claim.paymentEvent;
  try{
    if(event.event==='charge.success'){
      const reference=event.data?.reference;
      if(String(reference||'').startsWith('ADCP-')){
        const campaignId=String(event.data?.metadata?.campaignId||'');
        if(campaignId){
          await prisma.$transaction(async tx=>{
            const campaign=await tx.advertisingCampaign.findUnique({where:{id:campaignId}});
            if(!campaign)return;
            const packageDays={STARTER:campaign.type==='FEATURED_PRODUCT'?3:(campaign.type==='FEATURED_STOREFRONT'?7:(campaign.type==='HOMEPAGE_BANNER'?7:7)),GROWTH:campaign.type==='FEATURED_PRODUCT'?8:(campaign.type==='FEATURED_STOREFRONT'?14:(campaign.type==='HOMEPAGE_BANNER'?14:14)),PREMIUM:campaign.type==='FEATURED_PRODUCT'?30:(campaign.type==='FEATURED_STOREFRONT'?30:(campaign.type==='HOMEPAGE_BANNER'?30:30))}[String(campaign.packageCode||'').toUpperCase()]||30;
            const now=new Date(),end=new Date(now.getTime()+packageDays*24*60*60*1000);
            const requiresReview=['HOMEPAGE_BANNER','CATEGORY_SPONSORSHIP'].includes(campaign.type);
            await tx.advertisingCampaign.update({where:{id:campaign.id},data:{status:requiresReview?'PENDING_REVIEW':'ACTIVE',approvalStatus:requiresReview?'PENDING_REVIEW':'APPROVED',startAt:campaign.startAt||now,endAt:campaign.endAt||end}});
            await tx.advertisingLedgerEntry.create({data:{campaignId:campaign.id,sellerId:campaign.sellerId,entryType:'CAMPAIGN_PAYMENT',direction:'CREDIT',amount:Number(campaign.price),reference,idempotencyKey:`${reference}:campaign-payment`,metadata:{provider:'PAYSTACK'}}});
            await tx.auditLog.create({data:{action:'ADVERTISING_CAMPAIGN_PAID',targetType:'AdvertisingCampaign',targetId:campaign.id,metadata:{reference,requiresReview,packageCode:campaign.packageCode},ipAddress:null}});
          });
        }
      }else if(String(reference||'').startsWith('ADTOP-')){
        const metadata=event.data?.metadata||{};
        const sellerId=String(metadata.sellerId||'');
        const amount=Number(event.data?.amount||0)/100;
        if(sellerId&&amount>0){
          await prisma.$transaction(async tx=>{
            const wallet=await tx.advertisingWallet.findUnique({where:{sellerId}});
            if(!wallet)return;
            await tx.advertisingWallet.update({where:{id:wallet.id},data:{balance:{increment:amount}}});
            await tx.advertisingLedgerEntry.create({data:{walletId:wallet.id,sellerId,entryType:'TOPUP_COMPLETED',direction:'CREDIT',amount,reference,idempotencyKey:`${reference}:completed`,metadata:{provider:'PAYSTACK'}}});
            await tx.auditLog.create({data:{action:'ADVERTISING_TOPUP_COMPLETED',targetType:'AdvertisingWallet',targetId:wallet.id,metadata:{reference,amount},ipAddress:null}});
          });
        }
      }else{
        const result=await markPaid(reference,event);
        if(!result.found)throw Object.assign(new Error('Payment reference was not found.'),{code:'PAYMENT_NOT_FOUND'});
      }
    }else if(['charge.failed','charge.abandoned'].includes(event.event)){
      const result=await markFailed(event.data?.reference,event);
      if(!result.found)throw Object.assign(new Error('Payment reference was not found.'),{code:'PAYMENT_NOT_FOUND'});
    }else if(['chargeback.create','chargeback.pending','dispute.create','dispute.created'].includes(event.event)){
      const reference=event.data?.reference||event.data?.transaction?.reference;
      if(reference){
        const payment=await prisma.payment.findUnique({where:{reference},include:{order:true}});
        if(payment?.orderId){
          await prisma.$transaction(async tx=>{
            const chargeback=await tx.chargeback.upsert({where:{orderId_paymentReference:{orderId:payment.orderId,paymentReference:reference}},create:{orderId:payment.orderId,paymentReference:reference,amount:Number(event.data?.amount||payment.amount),reason:event.data?.reason||null,status:'PENDING',providerStatus:event.event,responseDeadlineAt:event.data?.due_at?new Date(event.data.due_at):null,evidence:event.data||null},update:{providerStatus:event.event,responseDeadlineAt:event.data?.due_at?new Date(event.data.due_at):null,evidence:event.data||null,status:'PENDING'}});
            await tx.order.update({where:{id:payment.orderId},data:{paymentStatus:'CHARGEBACK_PENDING',payoutHoldReason:'CHARGEBACK_PENDING'}});
            await tx.auditLog.create({data:{action:'CHARGEBACK_WEBHOOK_RECORDED',targetType:'Chargeback',targetId:chargeback.id,metadata:{reference,providerEvent:event.event},ipAddress:null}});
          });
          await notify({audienceRole:'ADMIN',type:'CHARGEBACK',title:'Urgent: chargeback received',message:`A chargeback was received for payment ${reference}. Review evidence and Paystack deadlines immediately.`,data:{reference,orderId:payment.orderId}});
        }
      }
    }else if(['chargeback.resolve','chargeback.won','chargeback.lost','dispute.resolve','dispute.resolved'].includes(event.event)){
      const reference=event.data?.reference||event.data?.transaction?.reference;
      const outcome=String(event.data?.status||event.event).toLowerCase();
      if(reference){
        const payment=await prisma.payment.findUnique({where:{reference},include:{order:true}});
        if(payment?.orderId){
          const lost=outcome.includes('lost');
          await prisma.$transaction(async tx=>{
            await tx.chargeback.updateMany({where:{orderId:payment.orderId,paymentReference:reference,status:{notIn:['WON','LOST','CANCELLED']}},data:{status:lost?'LOST':'WON',providerStatus:event.event,resolution:lost?'Chargeback lost by the provider':'Chargeback resolved in the buyer or seller dispute outcome',resolvedAt:new Date()}});
            await tx.order.update({where:{id:payment.orderId},data:{paymentStatus:lost?'CHARGEBACK_LOST':'CHARGEBACK_WON',payoutHoldReason:lost?'CHARGEBACK_LOST':null}});
            await tx.auditLog.create({data:{action:'CHARGEBACK_OUTCOME_RECORDED',targetType:'Chargeback',targetId:payment.orderId,metadata:{reference,outcome:event.event},ipAddress:null}});
          });
        }
      }
    }else if(['refund.processed','refund.failed','refund.success'].includes(event.event)){
      const providerReference=String(event.data?.reference||event.data?.id||event.data?.transaction?.reference||'');
      if(providerReference){
        const refund=await prisma.refund.findFirst({where:{OR:[{providerReference:providerReference},{providerReference:{contains:String(event.data?.id||providerReference)}}]}});
        if(refund){
          const success=!event.event.includes('failed');
          await prisma.$transaction(async tx=>{
            await tx.refund.update({where:{id:refund.id},data:{status:success?'COMPLETED':'FAILED',providerPayload:event,processedAt:new Date()}});
            await tx.order.update({where:{id:refund.orderId},data:{orderStatus:success?'REFUNDED':refund.status==='PROCESSING'?'DISPUTE_PENDING':'REFUND_PENDING',paymentStatus:success?'REFUNDED':'PAID'}});
            await tx.auditLog.create({data:{action:success?'REFUND_COMPLETED':'REFUND_FAILED',targetType:'Refund',targetId:refund.id,metadata:{providerReference,event:event.event},ipAddress:null}});
          });
        }
      }
    }
    await prisma.paymentEvent.update({where:{id:paymentEvent.id},data:{processedAt:new Date(),processingError:null}});
    return res.status(200).send('ok');
  }catch(error){
    await prisma.paymentEvent.update({where:{id:paymentEvent.id},data:{processingError:String(error.message||error).slice(0,2000)}});
    if(error.code==='AMOUNT_MISMATCH')return res.status(400).send('amount or currency mismatch');
    if(error.code==='PAYMENT_NOT_FOUND')return res.status(404).send('payment not found');
    throw error;
  }
}));

router.get('/:reference',requireAuth,asyncHandler(async(req,res)=>{
  const payment=await prisma.payment.findUnique({where:{reference:req.params.reference},include:{order:true,checkoutSession:true}});
  if(!payment)return fail(res,404,'PAYMENT_NOT_FOUND','Payment not found.');
  const buyerId=payment.checkoutSession?.buyerId||payment.order?.buyerId;
  if(!['ADMIN','SUPER_ADMIN'].includes(req.user.role)&&buyerId!==req.user.id)return fail(res,403,'FORBIDDEN','You do not have access to this payment.');
  return ok(res,payment);
}));

module.exports=router;
