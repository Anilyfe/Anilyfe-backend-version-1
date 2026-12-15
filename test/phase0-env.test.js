const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('crypto');
const {validateEnvironment,missingRequired,validScryptHash}=require('../src/config/env');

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
