const test=require('node:test');
const assert=require('node:assert/strict');
const {normalizeGatePath,scryptHash,verifyScrypt,validGatePath,isObviousPassphrase}=require('../src/lib/gate-settings');

test('normalizeGatePath strips hash, leading slashes, query, and trailing slashes',()=>{
  assert.equal(normalizeGatePath('#/console-alpha123/'), 'console-alpha123');
  assert.equal(normalizeGatePath('/console-alpha123?x=1'), 'console-alpha123');
});

test('validGatePath enforces length, non-reserved names, and uniqueness against the other gate',()=>{
  assert.equal(validGatePath('admin','other-gate-123'),false);
  assert.equal(validGatePath('short','other-gate-123'),false);
  assert.equal(validGatePath('same-path-123','same-path-123'),false);
  assert.equal(validGatePath('portal-9x7k2m4p','portal-1a2b3c4d'),true);
});

test('isObviousPassphrase rejects short, common, or path-containing passphrases',()=>{
  assert.equal(isObviousPassphrase('too-short','portal-9x7k2m4p'),true);
  assert.equal(isObviousPassphrase('this-contains-password-somewhere','portal-9x7k2m4p'),true);
  assert.equal(isObviousPassphrase('my-secret-portal-9x7k2m4p-phrase','portal-9x7k2m4p'),true);
  assert.equal(isObviousPassphrase('correct-horse-battery-staple-91!','portal-9x7k2m4p'),false);
});

test('scryptHash and verifyScrypt round-trip passphrases securely',()=>{
  const hash=scryptHash('correct-horse-battery-staple-91!');
  assert.ok(hash.startsWith('scrypt:'));
  assert.equal(verifyScrypt('correct-horse-battery-staple-91!',hash),true);
  assert.equal(verifyScrypt('wrong-passphrase-that-does-not-match',hash),false);
});
