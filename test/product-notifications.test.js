const test=require('node:test');
const assert=require('node:assert/strict');
const {notifyProductSubmission}=require('../src/lib/product-notifications');

test('product notification failure does not undo successful submission',async()=>{
  const originalError=console.error;
  const logs=[];
  console.error=(message)=>logs.push(JSON.parse(message));
  try{
    const sent=await notifyProductSubmission(async()=>{throw Object.assign(new Error('database unavailable'),{code:'P2022'});},{type:'PRODUCT_SUBMITTED'},'request-1');
    assert.equal(sent,false);
    assert.deepEqual(logs,[{
      event:'PRODUCT_REVIEW_NOTIFICATION_FAILED',
      requestId:'request-1',
      errorCode:'P2022',
      errorName:'Error'
    }]);
  }finally{
    console.error=originalError;
  }
});
