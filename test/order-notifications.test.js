const test=require('node:test');
const assert=require('node:assert/strict');
const {dispatchOrderNotifications}=require('../src/lib/order-notifications');

test('order notifications do not hold checkout and failures include the request ID',async()=>{
  let releasePending;
  const pending=new Promise(resolve=>{releasePending=resolve;});
  const failures=[];
  let sent=0;
  const result=dispatchOrderNotifications(async notification=>{
    sent++;
    if(notification.type==='FAIL')throw Object.assign(new Error('notification storage unavailable'),{code:'DB_UNAVAILABLE'});
    return pending;
  },[{type:'PENDING'},{type:'FAIL'}],'checkout-request',message=>failures.push(JSON.parse(message)));

  assert.equal(result,undefined);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent,2);
  assert.deepEqual(failures,[{
    event:'ORDER_NOTIFICATION_FAILED',
    requestId:'checkout-request',
    errorCode:'DB_UNAVAILABLE',
    errorName:'Error',
    error:'notification storage unavailable'
  }]);
  releasePending();
});
