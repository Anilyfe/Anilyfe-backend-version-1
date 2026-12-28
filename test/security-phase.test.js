const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('crypto');

process.env.JWT_SECRET='test-jwt-secret-for-security-phase';

const totp=require('../src/lib/totp');
const security=require('../src/lib/security');

test('gate and TOTP cookies are signed and expire',()=>{
  const gate=security.gateCookieToken();
  assert.equal(security.validGateCookie(gate),true);
  assert.equal(security.validGateCookie(gate+'tampered'),false);
  const pending=totp.createPendingToken('staff-1');
  assert.equal(totp.validPendingToken(pending),'staff-1');
  assert.equal(totp.validPendingToken(pending+'.bad'),null);
});

test('Super Admin sign-in skips TOTP while other staff roles still require it',()=>{
  assert.equal(totp.staffRoleRequiresTotp('SUPER_ADMIN'),false);
  assert.equal(totp.staffRoleRequiresTotp('ADMIN'),true);
  assert.equal(totp.staffRoleRequiresTotp('DEVELOPER'),true);
  assert.equal(totp.staffRoleRequiresTotp('BUYER'),false);
});

test('pending TOTP login token is set in a secure short-lived HttpOnly cookie',()=>{
  const previous=process.env.NODE_ENV;
  process.env.NODE_ENV='production';
  const headers={};
  try{
    totp.setPendingToken({setHeader:(name,value)=>{headers[name]=value;}},'staff-2');
    const cookie=headers['Set-Cookie'];
    assert.match(cookie,/^anilyfe_totp_pending=/);
    assert.match(cookie,/HttpOnly/);
    assert.match(cookie,/SameSite=Lax/);
    assert.match(cookie,/Max-Age=600/);
    assert.match(cookie,/Secure/);
    const token=decodeURIComponent(cookie.match(/^anilyfe_totp_pending=([^;]+)/)[1]);
    assert.equal(totp.validPendingToken(token),'staff-2');
  }finally{
    if(previous===undefined)delete process.env.NODE_ENV;
    else process.env.NODE_ENV=previous;
  }
});

test('TOTP secrets encrypt and decrypt at rest',()=>{
  const setup=totp.createTotpSetup();
  assert.match(setup.encrypted,/^v1:/);
  assert.equal(totp.decryptSecret(setup.encrypted),setup.secret);
  assert.equal(totp.decryptSecret('v1:not-valid'),null);
});

test('backup codes are hashed rather than stored in plaintext',()=>{
  const codes=totp.createBackupCodes(8);
  assert.equal(codes.length,8);
  for(const code of codes){
    assert.equal(totp.hashBackupCode(code).length,64);
  }
  assert.notEqual(totp.hashBackupCode(codes[0]),codes[0]);
});

test('payload sanitization removes passwords and tokens',()=>{
  const sanitized=security.sanitizePayload({email:'user@example.com',password:'real-secret',token:'bearer-secret'});
  assert.doesNotMatch(sanitized,/real-secret|bearer-secret/);
  assert.match(sanitized,/REDACTED/);
});
