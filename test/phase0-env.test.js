const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('crypto');
const {validateEnvironment,missingRequired,validScryptHash,validGatePath}=require('../src/config/env');

test('environment validator reports missing names only',()=>{
  const missing=missingRequired({NODE_ENV:'development'});
  assert.ok(missing.includes('DATABASE_URL'));
  assert.ok(missing.includes('SESSION_SECRET'));
  assert.ok(missing.includes('ACCESS_GATE_HASH_ADMIN'));
  assert.doesNotMatch(missing.join(','),/password=/i);
});

test('environment validator accepts the scrypt hash format',()=>{
  const salt=crypto.randomBytes(16).toString('base64url');
  const hash=crypto.scryptSync('separate random passphrase',salt,32).toString('base64url');
  assert.equal(validScryptHash(`scrypt:${salt}:${hash}`),true);
  assert.equal(validScryptHash(`$scrypt$${salt}$${hash}`),false);
  assert.equal(validScryptHash(`scrypt:${salt}:not-a-32-byte-value`),false);
});

test('environment validator rejects malformed gate hashes',()=>{
  const env={
    NODE_ENV:'development',PORT:'4000',DATABASE_URL:'postgres://db',DIRECT_URL:'postgres://db',
    SESSION_SECRET:'a'.repeat(64),JWT_SECRET:'b'.repeat(64),FRONTEND_URL:'https://example.com',
    ADMIN_SESSION_DAYS:'7',DEV_PATH:'developer-secret',ADMIN_PATH:'admin-secret',
    ACCESS_GATE_HASH_ADMIN:'not-valid',ACCESS_GATE_HASH_DEV:'not-valid',
    SELLER_PII_ENCRYPTION_KEY:'c'.repeat(64)
  };
  assert.throws(()=>validateEnvironment(env),/malformed:/);
});

test('gate paths must be distinct, non-reserved, and at least eight characters',()=>{
  assert.equal(validGatePath('private-gate-92'),true);
  assert.equal(validGatePath('short7'),false);
  assert.equal(validGatePath('dev'),false);
  assert.equal(validGatePath('private gate'),false);
  assert.equal(validGatePath('private-gate-92?view=1'),true);

  const hash=`scrypt:${'a'.repeat(22)}:${'a'.repeat(43)}`;
  assert.throws(()=>validateEnvironment({
    NODE_ENV:'development',PORT:'4000',DATABASE_URL:'postgres://db',DIRECT_URL:'postgres://db',
    SESSION_SECRET:'a'.repeat(64),JWT_SECRET:'b'.repeat(64),FRONTEND_URL:'https://example.com',
    ADMIN_SESSION_DAYS:'7',DEV_PATH:'same-path-123',ADMIN_PATH:'same-path-123',
    ACCESS_GATE_HASH_ADMIN:hash,ACCESS_GATE_HASH_DEV:hash,SELLER_PII_ENCRYPTION_KEY:'c'.repeat(64)
  }),/malformed:.*DEV_PATH.*ADMIN_PATH/);
});
