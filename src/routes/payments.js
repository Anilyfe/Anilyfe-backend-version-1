const express=require('express');const crypto=require('crypto');const https=require('https');const rateLimit=require('express-rate-limit');const prisma=require('../lib/prisma');const {ok,fail,asyncHandler}=require('../lib/http');const {requireAuth,requireRole}=require('../middleware/auth');const {notify}=require('../lib/notifications');
const {pendingKeyFor,buildPaymentReference,verifyPaystackSignature,claimProviderEvent,DEFAULT_ABANDONED_PAYMENT_MINUTES}=require('../lib/payment-integrity');
const {consumeReservations}=require('../lib/reservations');
const {MAX_BANK_DIRECTORY_PAGES,hasNextBankPage}=require('../lib/bank-directory');
const {resolvePaystackAccount}=require('../lib/paystack-bank');
const {nubanLikelyBankCodes}=require('../lib/nuban');
const {claimRefundRequest}=require('../lib/refund-integrity');
const router=express.Router();
const bankLookupLimiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:'draft-8',legacyHeaders:false});
const bankDetectLimiter=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-8',legacyHeaders:false});
const paymentWebhookLimiter=rateLimit({windowMs:60*1000,limit:120,standardHeaders:'draft-8',legacyHeaders:false});
function paystack(path,method,data,token){return new Promise((resolve,reject)=>{const body=data?JSON.stringify(data):'';const r=https.request({hostname:'api.paystack.co',path,method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{let raw='';res.on('data',d=>raw+=d);res.on('end',()=>{try{const j=JSON.parse(raw);const rejected=res.statusCode<200||res.statusCode>=300||j.status===false;if(rejected){const definitive=j.status===false||(res.statusCode>=400&&res.statusCode<500&&![408,409].includes(res.statusCode));return reject(Object.assign(new Error(j.message||'Paystack error'),{code:'PAYSTACK_REQUEST_REJECTED',statusCode:res.statusCode,definitive}))}resolve(j)}catch(e){reject(e)}})});r.on('error',reject);if(body)r.write(body);r.end()})}
function referenceToken(){return crypto.randomBytes(6).toString('hex').toUpperCase()}
function paymentCallbackUrl(frontendUrl=process.env.FRONTEND_URL){
  if(!frontendUrl)return undefined;
  const url=new URL(frontendUrl);
  if(!['http:','https:'].includes(url.protocol))throw new Error('FRONTEND_URL must use HTTP or HTTPS.');
  return `${url.origin}/`;
}

const BANK_CACHE_TTL_MS=24*60*60*1000;
let bankCache=null;
async function listNigerianBanks(token){
  if(bankCache&&Date.now()<bankCache.expiresAt)return bankCache.banks;
  const banks=[],seen=new Set();
  const perPage=100;
  let page=1,hasMore=true;
  while(hasMore&&page<=MAX_BANK_DIRECTORY_PAGES){
    const response=await paystack(`/bank?country=nigeria&perPage=${perPage}&page=${page}`,'GET',null,token);
    const rows=Array.isArray(response.data)?response.data:[];
    for(const bank of rows)if(bank.code&&!seen.has(bank.code)){seen.add(bank.code);banks.push({name:bank.name,code:bank.code});}
    hasMore=hasNextBankPage(response.meta,rows.length,page,perPage);
    page+=1;
  }
  if(hasMore)throw new Error('Paystack returned more bank directory pages than the safe request limit.');
  if(!banks.length)throw new Error('Paystack returned no Nigerian banks.');
  banks.sort((a,b)=>a.name.localeCompare(b.name,'en'));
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
    metadata:{checkoutSessionId:session.id,orderIds:session.orders.map(order=>order.id)},callbackUrl:paymentCallbackUrl()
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
    metadata:{orderId:order.id,orderNumber:order.orderNumber},callbackUrl:paymentCallbackUrl()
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
  return ok(res,{verified:payment.status==='PAID',status:payment.status,orderId:payment.orderId,checkoutSessionId:payment.checkoutSessionId});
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
  if(['REFUNDED','PARTIALLY_REFUNDED'].includes(order.paymentStatus))return fail(res,409,'REFUND_ALREADY_REQUESTED','This order already has a refund recorded.');
  const payment=order.payments[0];if(!payment)return fail(res,409,'NO_SUCCESSFUL_PAYMENT','The order has no successful provider payment.');
  let reservation;
  try{
    reservation=await claimRefundRequest(prisma,{orderId:order.id,amount,reason,processedByUserId:req.user.id});
  }catch(error){
    if(error.code==='P2002')return fail(res,409,'REFUND_ALREADY_REQUESTED','A refund request for this order is already being processed.');
    throw error;
  }
  if(!reservation.claimed)return fail(res,409,'REFUND_ALREADY_REQUESTED','This order already has a refund request that must be reconciled before another attempt.');
  let response;
  try{
    response=await paystack('/refund','POST',{transaction:payment.reference,amount:Math.round(amount*100),currency:order.currency,customer_note:reason,merchant_note:`ANILyfe refund for ${order.orderNumber}`},process.env.PAYSTACK_SECRET_KEY);
  }catch(error){
    if(error.code==='PAYSTACK_REQUEST_REJECTED'&&error.definitive){
      await prisma.refund.updateMany({where:{id:reservation.refund.id,status:'PROCESSING',providerReference:null},data:{status:'FAILED'}});
    }
    throw error;
  }
  const refundData=response.data||response;
  const refund=await prisma.$transaction(async tx=>{
    const providerReference=String(refundData.reference||refundData.id||payment.reference);
    const updated=await tx.refund.updateMany({where:{id:reservation.refund.id,status:'PROCESSING',providerReference:null},data:{providerReference,providerPayload:refundData}});
    if(!updated.count)throw new Error('Refund reservation changed before the Paystack response was saved.');
    const created=await tx.refund.findUnique({where:{id:reservation.refund.id}});
    await tx.order.update({where:{id:order.id},data:{orderStatus:Number(amount)>=Number(order.total)?'REFUND_PENDING':'DISPUTE_PENDING',paymentStatus:Number(amount)>=Number(order.total)?'REFUNDED':'PARTIALLY_REFUNDED'}});
    await tx.financialLedgerEntry.create({data:{sellerId:order.sellerId,userId:order.buyerId,orderId:order.id,entryType:'REFUND_REQUESTED',account:'SELLER_EARNINGS_PENDING',direction:'DEBIT',amount,reference:providerReference,idempotencyKey:`refund-request:${order.id}:${providerReference}`,metadata:{reason,provider:'PAYSTACK',partial:Number(amount)<Number(order.total)}}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'REFUND_REQUESTED',targetType:'Refund',targetId:created.id,metadata:{orderId:order.id,paymentReference:payment.reference,amount,reason},ipAddress:req.ip}});
    return created;
  });
  return ok(res,{refund,status:'PROCESSING',provider:refundData});
}));

router.get('/banks',requireAuth,requireRole('BUYER','SELLER'),bankLookupLimiter,asyncHandler(async(req,res)=>{if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');return ok(res,await listNigerianBanks(process.env.PAYSTACK_SECRET_KEY))}));
router.post('/detect-account',requireAuth,requireRole('BUYER','SELLER'),bankDetectLimiter,asyncHandler(async(req,res)=>{
  const number=String(req.body?.accountNumber||req.query.account_number||'');
  if(!/^\d{10}$/.test(number))return fail(res,400,'INVALID_ACCOUNT_NUMBER','Enter a valid 10-digit Nigerian account number.');
  if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,'PAYSTACK_NOT_CONFIGURED','Paystack is not configured.');
  const banks=await listNigerianBanks(process.env.PAYSTACK_SECRET_KEY);
  const likely=banks.filter(bank=>nubanLikelyBankCodes(bank.code,number));
  const candidates=[];
  const probableBanks=likely;
  for(let offset=0;offset<probableBanks.length;offset+=4){
    const batch=probableBanks.slice(offset,offset+4);
    const resolvedBatch=await Promise.allSettled(batch.map(bank=>resolvePaystackAccount(number,bank.code)));
    for(let index=0;index<resolvedBatch.length;index++){
      const result=resolvedBatch[index];
      if(result.status==='rejected'){
        if(result.reason?.code==='PAYOUT_ACCOUNT_UNVERIFIED')continue;
        throw result.reason;
      }
      const resolved=result.value;
      if(String(resolved.account_number||'')===number&&String(resolved.account_name||'').trim()){
        const bank=batch[index];
        candidates.push({bankName:bank.name,bankCode:bank.code,accountName:resolved.account_name,accountNumber:number});
      }
    }
  }
  return ok(res,{accountNumber:number,candidates,requiresManualSelection:candidates.length===0});
}));
router.get('/resolve-account',requireAuth,requireRole('BUYER','SELLER'),bankLookupLimiter,asyncHandler(async(req,res)=>{
  const number=String(req.query.account_number||''),bank=String(req.query.bank_code||'');
  if(!/^\d{10}$/.test(number)||!/^\d+$/.test(bank))return fail(res,400,'INVALID_BANK_DETAILS','A valid 10-digit account number and bank are required.');
  let response;
  try{response=await resolvePaystackAccount(number,bank);}
  catch(error){
    if(error.code==='PAYSTACK_NOT_CONFIGURED')return fail(res,503,error.code,'Paystack is not configured.');
    if(error.code==='PAYOUT_ACCOUNT_UNVERIFIED')return fail(res,400,error.code,error.message);
    throw error;
  }
  if(String(response.account_number||'')!==number||!String(response.account_name||'').trim())return fail(res,400,'PAYOUT_ACCOUNT_UNVERIFIED','Paystack could not verify this bank account.');
  return ok(res,{accountName:response.account_name,accountNumber:response.account_number,bankCode:bank});
}));

async function processPaymentWebhookEvent(event,rawBody){
  const providerEventId=crypto.createHash('sha256').update(rawBody).digest('hex');
  const claim=await claimProviderEvent(prisma,{provider:'PAYSTACK',providerEventId,eventType:String(event.event||'unknown'),reference:event.data?.reference||null,payload:event});
  if(!claim.owned)return;
  const paymentEvent=claim.paymentEvent;
  try{
    if(event.event==='charge.success'){
      const verified=await paystack(`/transaction/verify/${encodeURIComponent(String(event.data?.reference||''))}`,'GET',null,process.env.PAYSTACK_SECRET_KEY);
      if(!verified.data||verified.data.status!=='success'||String(verified.data.reference||'')!==String(event.data?.reference||'')){
        throw Object.assign(new Error('Paystack transaction verification did not confirm the webhook charge.'),{code:'PAYMENT_NOT_VERIFIED'});
      }
      const verifiedEvent={...event,data:verified.data};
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
        const result=await markPaid(reference,verifiedEvent);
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
    return;
  }catch(error){
    await prisma.paymentEvent.update({where:{id:paymentEvent.id},data:{processingError:String(error.message||error).slice(0,2000)}});
    if(error.code==='AMOUNT_MISMATCH'){
      const payment=await prisma.payment.findUnique({where:{reference:String(event.data?.reference||'')},select:{id:true,orderId:true,checkoutSessionId:true}});
      await prisma.auditLog.create({data:{action:'PAYMENT_AMOUNT_MISMATCH',targetType:'Payment',targetId:payment?.id||null,metadata:{reference:event.data?.reference||null,eventAmount:event.data?.amount||null,eventCurrency:event.data?.currency||null,highSeverity:true},ipAddress:null}});
      await notify({audienceRole:'ADMIN',type:'PAYMENT_AMOUNT_MISMATCH',title:'Payment requires manual review',message:`Paystack reported an amount or currency mismatch for reference ${event.data?.reference||'unknown'}. The order was not marked paid.`,data:{reference:event.data?.reference||null,orderId:payment?.orderId||null,checkoutSessionId:payment?.checkoutSessionId||null,severity:'high'}});
      return;
    }
    console.error('Paystack webhook processing failed:',error.code||'PROCESSING_ERROR');
  }
}

router.post('/webhook',paymentWebhookLimiter,express.raw({type:'application/json'}),(req,res)=>{
  const signatureHeaders=[req.get('x-paystack-signature'),req.get('paystack-signature')];
  if(!process.env.PAYSTACK_SECRET_KEY||!Buffer.isBuffer(req.body))return res.status(400).send('invalid');
  if(!verifyPaystackSignature(req.body,signatureHeaders,process.env.PAYSTACK_SECRET_KEY))return res.status(401).send('invalid signature');
  const rawBody=req.body;
  res.status(200).send('ok');
  setImmediate(()=>{
    let event;
    try{event=JSON.parse(rawBody.toString());}
    catch{console.error('Paystack webhook processing failed: INVALID_EVENT_PAYLOAD');return;}
    processPaymentWebhookEvent(event,rawBody).catch(error=>{
      console.error('Paystack webhook processing failed:',error.code||'PROCESSING_ERROR');
    });
  });
});

router.get('/status',requireAuth,asyncHandler(async(req,res)=>{
  const reference=String(req.query.reference||'');
  if(!reference)return fail(res,400,'REFERENCE_REQUIRED','A payment reference is required.');
  const payment=await prisma.payment.findUnique({where:{reference},include:{order:true,checkoutSession:{include:{orders:true}}}});
  if(!payment)return fail(res,404,'PAYMENT_NOT_FOUND','Payment not found.');
  const buyerId=payment.checkoutSession?.buyerId||payment.order?.buyerId;
  if(!['ADMIN','SUPER_ADMIN'].includes(req.user.role)&&buyerId!==req.user.id)return fail(res,403,'FORBIDDEN','You do not have access to this payment.');
  return ok(res,{
    status:payment.status,
    orderId:payment.orderId,
    checkoutSessionId:payment.checkoutSessionId,
    orderIds:payment.checkoutSession?.orders.map(order=>order.id)||(payment.orderId?[payment.orderId]:[]),
    orderStatus:payment.order?.orderStatus||null,
    paidAt:payment.paidAt
  });
}));

router.get('/:reference',requireAuth,asyncHandler(async(req,res)=>{
  const payment=await prisma.payment.findUnique({where:{reference:req.params.reference},include:{order:true,checkoutSession:true}});
  if(!payment)return fail(res,404,'PAYMENT_NOT_FOUND','Payment not found.');
  const buyerId=payment.checkoutSession?.buyerId||payment.order?.buyerId;
  if(!['ADMIN','SUPER_ADMIN'].includes(req.user.role)&&buyerId!==req.user.id)return fail(res,403,'FORBIDDEN','You do not have access to this payment.');
  return ok(res,payment);
}));

module.exports=router;
