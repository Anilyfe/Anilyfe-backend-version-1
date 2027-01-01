const test=require('node:test');
const assert=require('node:assert/strict');
const {claimRefundRequest}=require('../src/lib/refund-integrity');

function createRefundDb(initialRefund=null){
  let refund=initialRefund?{...initialRefund}:null;
  return {
    get refund(){return refund;},
    $transaction:callback=>callback({
      refund:{
        findUnique:async()=>refund?{...refund}:null,
        create:async({data})=>{
          refund={id:'refund-1',...data};
          return {...refund};
        },
        updateMany:async({where,data})=>{
          if(!refund||refund.id!==where.id||refund.status!==where.status||refund.providerReference!==where.providerReference)return {count:0};
          refund={...refund,...data};
          return {count:1};
        }
      }
    })
  };
}

test('a refund request is reserved before provider processing',async()=>{
  const db=createRefundDb();
  const result=await claimRefundRequest(db,{orderId:'order-1',amount:25,reason:'Valid refund reason',processedByUserId:'admin-1'});

  assert.equal(result.claimed,true);
  assert.equal(result.refund.status,'PROCESSING');
  assert.equal(db.refund.orderId,'order-1');
  assert.equal(db.refund.providerReference,null);
});

test('a pending or completed refund cannot be requested again',async()=>{
  for(const status of ['PROCESSING','COMPLETED']){
    const db=createRefundDb({id:'refund-1',orderId:'order-1',status,providerReference:'provider-ref'});
    const result=await claimRefundRequest(db,{orderId:'order-1',amount:25,reason:'Valid refund reason',processedByUserId:'admin-1'});

    assert.equal(result.claimed,false);
    assert.equal(db.refund.status,status);
  }
});

test('only a definitively failed refund without a provider reference can be retried',async()=>{
  const db=createRefundDb({id:'refund-1',orderId:'order-1',status:'FAILED',providerReference:null});
  const result=await claimRefundRequest(db,{orderId:'order-1',amount:30,reason:'Retry refund request',processedByUserId:'admin-1'});

  assert.equal(result.claimed,true);
  assert.equal(db.refund.amount,30);
  assert.equal(db.refund.status,'PROCESSING');

  const providerAttempt=db.refund;
  providerAttempt.providerReference='provider-ref';
  providerAttempt.status='FAILED';
  const laterRetry=await claimRefundRequest(db,{orderId:'order-1',amount:30,reason:'Retry refund request',processedByUserId:'admin-1'});
  assert.equal(laterRetry.claimed,false);
});
