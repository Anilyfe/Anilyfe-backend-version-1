const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { QUESTIONS, SAFE_DEFAULTS, appendMissingLines, parseEnv, questionsForMode, validateAnswer } = require('../tools/setup-keys');

test('setup key questions validate Paystack mode shapes and R2 value lengths', () => {
  const secret = QUESTIONS.find(question => question.name === 'PAYSTACK_SECRET_KEY');
  const publicKey = QUESTIONS.find(question => question.name === 'PAYSTACK_PUBLIC_KEY');
  const accountId = QUESTIONS.find(question => question.name === 'R2_ACCOUNT_ID');
  const accessId = QUESTIONS.find(question => question.name === 'R2_ACCESS_KEY_ID');
  const r2Secret = QUESTIONS.find(question => question.name === 'R2_SECRET_ACCESS_KEY');

  assert.equal(validateAnswer(secret, `sk_test_${'a'.repeat(40)}`), null);
  assert.match(validateAnswer(secret, `pk_test_${'a'.repeat(40)}`), /Paystack secret key/);
  assert.equal(validateAnswer(publicKey, `pk_live_${'a'.repeat(40)}`), null);
  assert.match(validateAnswer(accountId, 'abc'), /3 characters.*32 hexadecimal/);
  assert.match(validateAnswer(accessId, 'abc'), /3 characters.*32 letters/);
  assert.match(validateAnswer(r2Secret, 'abc'), /3 characters.*64 letters/);
});

test('setup key writer preserves existing lines and only appends missing defaults', () => {
  const envExample = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
  const exampleNames = new Set(envExample.split(/\r?\n/).map(line => line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1]).filter(Boolean));
  for (const question of QUESTIONS) assert.ok(exampleNames.has(question.name), `${question.name} must be documented in .env.example`);
  for (const name of SAFE_DEFAULTS.keys()) assert.ok(exampleNames.has(name), `${name} must be documented in .env.example`);

  const original = '# Keep this comment\nDATABASE_URL=postgres://local\nINVITE_EXPIRY_HOURS=72\n';
  const output = appendMissingLines(original, new Map([
    ['MAX_WRONG_TRIES', '3'],
    ['INVITE_EXPIRY_HOURS', '48']
  ]));
  assert.match(output, /# Keep this comment/);
  assert.match(output, /DATABASE_URL=postgres:\/\/local/);
  assert.match(output, /INVITE_EXPIRY_HOURS=72/);
  assert.match(output, /MAX_WRONG_TRIES=3/);
  assert.equal(parseEnv(output).get('INVITE_EXPIRY_HOURS'), '72');
});

test('R2-only terminal setup selects only R2 fields and masks the access key identifier', () => {
  const questions = questionsForMode(true);
  assert.deepEqual(questions.map(question => question.name), [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
    'R2_PUBLIC_URL'
  ]);
  assert.equal(questions.find(question => question.name === 'R2_ACCESS_KEY_ID').secret, true);
  assert.equal(questionsForMode(false).length, QUESTIONS.length);
});
