const express=require('express');
const bcrypt=require('bcryptjs');
const prisma=require('../lib/prisma');
const {ok,fail,asyncHandler,decimal}=require('../lib/http');
const {requireAuth,requireRole}=require('../middleware/auth');
const {decryptSellerPii}=require('../lib/seller-pii');
const {sellerWithdrawalBalance}=require('../lib/withdrawal-balance');
const {publicPayoutAccounts,migrateLegacyPayoutAccounts}=require('../lib/payout-accounts');
const {notify}=require('../lib/notifications');

const router=express.Router();

async function balance(sellerId,db=prisma,now=new Date()){
  return sellerWithdrawalBalance(sellerId,db,now);
}

router.get('/',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const seller=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!seller)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  const [sellerBalance,history,withdrawals,settings,paidOrders]=await Promise.all([
    balance(seller.id),
    prisma.payout.findMany({where:{sellerId:seller.id},orderBy:{createdAt:'desc'}}),
    prisma.withdrawalRequest.findMany({where:{sellerId:seller.id},orderBy:{createdAt:'desc'}}),
    prisma.sellerSetting.findUnique({where:{sellerId:seller.id}}),
    prisma.order.findMany({where:{sellerId:seller.id,paymentStatus:'PAID',orderStatus:{notIn:['CANCELLED','REFUNDED']}},select:{id:true,orderNumber:true,subtotal:true,shipping:true,commissionAmount:true,sellerEarnings:true,paidAt:true,orderStatus:true}})
  ]);
  const storedPayoutAccounts=await migrateLegacyPayoutAccounts(prisma,seller.id);
  const payoutAccounts=publicPayoutAccounts(storedPayoutAccounts);
  const bankAccount=payoutAccounts.bankAccount;
  const legacyHistory=history.map(payout=>{
    const account=payout.bankSnapshot||{};
    const number=account.accountNumber?decryptSellerPii(account.accountNumber):'';
    return {...payout,bank:`${account.bankName||'Bank'}${number?` (••••${number.slice(-4)})`:''}`,reference:payout.id,requestedAt:payout.createdAt};
  });
  const withdrawalHistory=withdrawals.map(withdrawal=>({id:withdrawal.id,amount:decimal(withdrawal.requestedAmount),feeAmount:decimal(withdrawal.feeAmount),netAmount:decimal(withdrawal.netAmount),status:withdrawal.status,bank:`${withdrawal.bankSnapshot?.bankName||'Bank'}${withdrawal.bankSnapshot?.accountNumber?` (••••${decryptSellerPii(withdrawal.bankSnapshot.accountNumber).slice(-4)})`:''}`,reference:withdrawal.transferReference,requestedAt:withdrawal.createdAt,processedAt:withdrawal.processedAt}));
  const payoutHistory=[...legacyHistory,...withdrawalHistory].sort((a,b)=>new Date(b.requestedAt)-new Date(a.requestedAt));
  const transactions=paidOrders.map(order=>({id:order.orderNumber,gross:decimal(order.subtotal),discount:null,shipping:decimal(order.shipping),commission:decimal(order.commissionAmount),adjustment:null,earnings:decimal(order.sellerEarnings),date:order.paidAt?new Date(order.paidAt).toLocaleDateString('en-NG'):'—',status:order.orderStatus}));
  return ok(res,{balance:sellerBalance,history:payoutHistory,bankAccount,payoutAccounts:payoutAccounts.accounts,payoutsPausedUntil:payoutAccounts.payoutsPausedUntil,transactions,schedule:settings?.payoutSchedule||null,totalMarketplaceFees:paidOrders.reduce((sum,order)=>sum+decimal(order.commissionAmount),0)});
}));

router.post('/request',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>fail(res,410,'WITHDRAWAL_ENDPOINT_MOVED','Use POST /api/withdrawals to preview and submit a withdrawal with the applicable fee.')));

router.post('/legacy-request-disabled',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>fail(res,410,'WITHDRAWAL_ENDPOINT_MOVED','Use POST /api/withdrawals to preview and submit a withdrawal with the applicable fee.')));

function maskedAccountNumber(value){
  if(!value)return null;
  const number=decryptSellerPii(value);
  return `••••${String(number).slice(-4)}`;
}
function safeBankSnapshot(snapshot){
  if(!snapshot)return null;
  const accountNumber=snapshot.last4?`••••${snapshot.last4}`:maskedAccountNumber(snapshot.accountNumber);
  return {bankName:snapshot.bankName,bankCode:snapshot.bankCode,accountName:snapshot.accountName,accountNumber,last4:snapshot.last4||String(accountNumber||'').slice(-4)};
}
router.get('/admin',requireAuth,requireRole('ADMIN'),asyncHandler(async(req,res)=>{const payouts=await prisma.payout.findMany({include:{seller:true},orderBy:{createdAt:'desc'}});return ok(res,payouts.map(payout=>({...payout,bankSnapshot:safeBankSnapshot(payout.bankSnapshot)})))}));

router.patch('/admin/:id',requireAuth,requireRole('SUPER_ADMIN'),asyncHandler(async(req,res)=>{
  const {status,adminNote}=req.body||{};
  if(status==='PAID'||status==='PROCESSING')return fail(res,410,'WITHDRAWAL_ENDPOINT_REQUIRED','Legacy payouts cannot initiate or record transfers. Use the withdrawal approval workflow.');
  if(!await bcrypt.compare(String(req.body?.currentPassword||''),req.user.passwordHash))return fail(res,401,'INVALID_PASSWORD','Password confirmation failed.');
  const allowed={PENDING:['PROCESSING','FAILED','CANCELLED'],PROCESSING:['PAID','FAILED','CANCELLED']};
  if(!Object.hasOwn(allowed,status))return fail(res,400,'INVALID_PAYOUT_STATUS','Invalid payout status.');
  const changed=await prisma.$transaction(async tx=>{
    const existing=await tx.payout.findUnique({where:{id:req.params.id}});
    if(!existing)return null;
    if(!allowed[existing.status]?.includes(status))return {conflict:true,current:existing.status};
    const result=await tx.payout.updateMany({where:{id:existing.id,status:existing.status},data:{status,adminNote:adminNote===undefined?existing.adminNote:String(adminNote).slice(0,2000),processedAt:['PAID','FAILED','CANCELLED'].includes(status)?new Date():null}});
    if(!result.count)return {conflict:true,current:existing.status};
    const updated=await tx.payout.findUnique({where:{id:existing.id}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'PAYOUT_STATUS_UPDATED',targetType:'Payout',targetId:updated.id,metadata:{status,amount:decimal(updated.amount)},ipAddress:req.ip}});
    return {payout:updated};
  },{isolationLevel:'Serializable'});
  if(!changed)return fail(res,404,'PAYOUT_NOT_FOUND','Payout not found.');
  if(changed.conflict)return fail(res,409,'INVALID_PAYOUT_TRANSITION',`A payout cannot move from ${changed.current} to ${status}.`);
  const payout=changed.payout;
  const seller=await prisma.seller.findUnique({where:{id:payout.sellerId}});
  await notify({userId:seller.userId,type:'PAYOUT_STATUS',title:'Payout updated',message:`Your payout is ${status.toLowerCase()}.`,data:{payoutId:payout.id,status}});
  return ok(res,{...payout,bankSnapshot:safeBankSnapshot(payout.bankSnapshot)});
}));

module.exports=router;
