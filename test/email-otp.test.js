const test=require('node:test');
const assert=require('node:assert/strict');
const {hashEmailOtp,sendEmailOtp,isEmailOtpValid,isPendingEmailTargetMatch}=require('../src/lib/email-otp');

test('email OTP accepts the correct code only before expiry',()=>{
  const secret='test-secret';
  const storedHash=hashEmailOtp('123456',secret);
  const expiresAt=new Date('2030-01-01T00:10:00Z');
  const now=new Date('2030-01-01T00:00:00Z').getTime();
  assert.equal(isEmailOtpValid({storedHash,code:'123456',secret,expiresAt,now}),true);
  assert.equal(isEmailOtpValid({storedHash,code:'654321',secret,expiresAt,now}),false);
  assert.equal(isEmailOtpValid({storedHash,code:'123456',secret,expiresAt,now:expiresAt.getTime()}),false);
  assert.equal(isEmailOtpValid({storedHash:null,code:'123456',secret,expiresAt,now}),false);
});

test('email change OTP is bound to the requested address',()=>{
  assert.equal(isPendingEmailTargetMatch('new@example.com','new@example.com'),true);
  assert.equal(isPendingEmailTargetMatch('New@Example.com','new@example.com'),true);
  assert.equal(isPendingEmailTargetMatch('new@example.com','other@example.com'),false);
  assert.equal(isPendingEmailTargetMatch(null,'new@example.com'),false);
});

test('verification codes are sent through the configured email client',async()=>{
  const sent=[];
  await sendEmailOtp({
    client:{emails:{send:async payload=>{sent.push(payload);return {data:{id:'email-id'}};}}},
    from:'ANILyfe <no-reply@example.com>',
    to:'buyer@example.com',
    subject:'Verify your email',
    text:'Your code is 123456.'
  });
  assert.deepEqual(sent,[{
    from:'ANILyfe <no-reply@example.com>',
    to:'buyer@example.com',
    subject:'Verify your email',
    text:'Your code is 123456.'
  }]);
});

test('verification delivery surfaces missing configuration and provider rejection',async()=>{
  await assert.rejects(sendEmailOtp({client:null,from:'',to:'buyer@example.com',subject:'Verify',text:'Code'}),/not configured/);
  const client={emails:{send:async()=>({error:{message:'unverified sender'}})}};
  await assert.rejects(sendEmailOtp({client,from:'ANILyfe <no-reply@example.com>',to:'buyer@example.com',subject:'Verify',text:'Code'}),/rejected/);
});
