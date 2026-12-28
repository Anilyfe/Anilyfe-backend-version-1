const test=require('node:test');
const assert=require('node:assert/strict');
const {scryptHash,validPath,writeHash}=require('../tools/generate-gate-hash');
const {verifyScrypt}=require('../src/lib/gate-settings');

test('gate hash tool creates hashes accepted by the gate verifier',()=>{
  const passphrase='correct-horse-battery-staple-91!';
  const hash=scryptHash(passphrase);
  assert.equal(verifyScrypt(passphrase,hash),true);
  assert.equal(verifyScrypt('different-passphrase-that-is-not-correct',hash),false);
});

test('gate hash tool only stores valid path hashes and preserves other environment values',()=>{
  const original='ADMIN_PATH=admin-path-92\nACCESS_GATE_HASH_ADMIN=old-hash\nKEEP_VALUE=unchanged\n';
  const updated=writeHash(original,'ACCESS_GATE_HASH_ADMIN','scrypt:salt:hash');
  assert.match(updated,/^ADMIN_PATH=admin-path-92$/m);
  assert.match(updated,/^ACCESS_GATE_HASH_ADMIN=scrypt:salt:hash$/m);
  assert.match(updated,/^KEEP_VALUE=unchanged$/m);
  assert.equal(validPath('private-path-92'),true);
  assert.equal(validPath('dev'),false);
});
