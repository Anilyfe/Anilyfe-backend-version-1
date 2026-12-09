const prisma=require('./prisma');
const {releaseExpiredReservations}=require('./reservations');
const {notify}=require('./notifications');

async function runReservationExpiry(now=new Date()){
  const result=await releaseExpiredReservations(prisma,now);
  for(const order of result.cancelledOrders){
    await notify({userId:order.buyerId,type:'ORDER_CANCELLED',title:'Checkout expired',message:`Order ${order.orderNumber} was cancelled because payment was not completed before the stock reservation expired.`,data:{orderId:order.id}});
  }
  if(result.mismatches.length)await notify({audienceRole:'ADMIN',type:'RESERVATION_RELEASE_MISMATCH',title:'Reservation release mismatch',message:`${result.mismatches.length} expired reservation(s) could not release the reserved stock counter. Reconcile the variant stock levels.`,data:{count:result.mismatches.length}});
  return result;
}

async function runReserveMaturity(now=new Date()){
  const reserves=await prisma.sellerPaymentReserve.findMany({where:{status:'ACTIVE',releaseAt:{lte:now}},include:{seller:{include:{orders:{where:{paymentStatus:'PAID'},include:{disputes:true}}}}}});
  let released=0;
  for(const reserve of reserves){
    const sellerOrders=reserve.seller?.orders||[];
    const hasDispute=sellerOrders.some(order=>order.disputes.some(dispute=>!['RESOLVED','CLOSED','DISMISSED'].includes(dispute.status)));
    const hasChargeback=await prisma.chargeback.findFirst({where:{orderId:{in:sellerOrders.map(order=>order.id)},status:{in:['PENDING','LOST']}}});
    if(hasDispute||hasChargeback)continue;
    const changed=await prisma.sellerPaymentReserve.updateMany({where:{id:reserve.id,status:'ACTIVE',releaseAt:{lte:now}},data:{status:'RELEASED',releasedAt:new Date(),releasedByAdminId:null,adminNote:'Automatically released after the configured holding period with no active dispute or chargeback.'}});
    if(changed.count){
      released++;
      await prisma.financialLedgerEntry.create({data:{sellerId:reserve.sellerId,entryType:'SELLER_RESERVE_RELEASED',account:'SELLER_RESERVED',direction:'CREDIT',amount:reserve.amount,reference:`reserve:${reserve.id}`,idempotencyKey:`reserve-release:${reserve.id}`,metadata:{reserveId:reserve.id,holdingDays:reserve.holdingDays}}});
    }
  }
  return {released};
}

function startMaintenanceJobs({intervalMinutes=10,logger=console}={}){
  const timer=setInterval(()=>{
    runReservationExpiry().catch(error=>logger.error('maintenance job failed',error));
    runReserveMaturity().catch(error=>logger.error('reserve maturity job failed',error));
  },Math.max(1,Number(intervalMinutes)||10)*60*1000);
  if(typeof timer.unref==='function')timer.unref();
  return timer;
}

module.exports={runReservationExpiry,runReserveMaturity,startMaintenanceJobs};
