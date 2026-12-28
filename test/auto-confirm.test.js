const test=require('node:test');
const assert=require('node:assert/strict');
const {DEFAULT_AUTO_CONFIRM_DAYS,getAutoConfirmDays}=require('../src/lib/auto-confirm');

test('auto-confirm defaults to five days and accepts a valid environment override',async()=>{
  assert.equal(DEFAULT_AUTO_CONFIRM_DAYS,5);
  const previous=process.env.AUTO_CONFIRM_DAYS;
  try{
    delete process.env.AUTO_CONFIRM_DAYS;
    const db={marketplaceSetting:{findUnique:async()=>null}};
    assert.equal(await getAutoConfirmDays(db),5);
    process.env.AUTO_CONFIRM_DAYS='10';
    assert.equal(await getAutoConfirmDays(db),10);
    process.env.AUTO_CONFIRM_DAYS='0';
    await assert.rejects(()=>getAutoConfirmDays(db),{code:'AUTO_CONFIRM_DAYS_INVALID'});
  }finally{
    if(previous===undefined)delete process.env.AUTO_CONFIRM_DAYS;
    else process.env.AUTO_CONFIRM_DAYS=previous;
  }
});

test('the admin-configured auto-confirm period takes precedence over the environment default',async()=>{
  const previous=process.env.AUTO_CONFIRM_DAYS;
  try{
    process.env.AUTO_CONFIRM_DAYS='10';
    const db={marketplaceSetting:{findUnique:async()=>({value:3})}};
    assert.equal(await getAutoConfirmDays(db),3);
  }finally{
    if(previous===undefined)delete process.env.AUTO_CONFIRM_DAYS;
    else process.env.AUTO_CONFIRM_DAYS=previous;
  }
});
