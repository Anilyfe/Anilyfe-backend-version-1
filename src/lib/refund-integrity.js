async function claimRefundRequest(db,{orderId,amount,reason,processedByUserId}){
  return db.$transaction(async tx=>{
    const existing=await tx.refund.findUnique({where:{orderId}});
    const data={
      amount,
      reason,
      status:'PROCESSING',
      provider:'PAYSTACK',
      providerReference:null,
      providerPayload:null,
      processedAt:null,
      processedByUserId
    };

    if(!existing){
      const refund=await tx.refund.create({data:{orderId,...data}});
      return {claimed:true,refund};
    }

    if(existing.status!=='FAILED'||existing.providerReference)return {claimed:false,refund:existing};

    const result=await tx.refund.updateMany({
      where:{id:existing.id,status:'FAILED',providerReference:null},
      data
    });
    if(!result.count)return {claimed:false,refund:existing};

    const refund=await tx.refund.findUnique({where:{id:existing.id}});
    return {claimed:true,refund};
  });
}

module.exports={claimRefundRequest};
