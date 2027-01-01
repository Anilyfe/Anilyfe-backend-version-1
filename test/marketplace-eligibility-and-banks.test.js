const test=require('node:test');
const assert=require('node:assert/strict');
const {hasNextBankPage}=require('../src/lib/bank-directory');
const {sellerCanSubmitProductForReview}=require('../src/lib/product-review');
const {matchesSellerRegisteredName}=require('../src/lib/seller-payout-bank');
const {nubanCheckDigit,nubanLikelyBankCodes}=require('../src/lib/nuban');
const {encryptSellerPii}=require('../src/lib/seller-pii');
const {normalizePayoutAccounts,publicPayoutAccounts,migrateLegacyPayoutAccounts}=require('../src/lib/payout-accounts');

test('bank pagination follows provider metadata and full pages, and stops on a short final page',()=>{
  assert.equal(hasNextBankPage({next:null},100,1,100),false);
  assert.equal(hasNextBankPage({totalPages:3},100,2,100),true);
  assert.equal(hasNextBankPage(undefined,100,1,100),true);
  assert.equal(hasNextBankPage(undefined,24,2,100),false);
});

test('legacy seller account numbers are removed from payout settings after last-four migration',async()=>{
  const previousKey=process.env.SELLER_PII_ENCRYPTION_KEY;
  process.env.SELLER_PII_ENCRYPTION_KEY='test-only-payout-encryption-key';
  const settings={bankAccount:{bankName:'Example Bank',bankCode:'058',accountName:'Ada Example',accountNumber:encryptSellerPii('0123456789'),recipientCode:'RCP_test'}};
  const auditRows=[];
  try{
    const db={$transaction:async callback=>callback({
      sellerSetting:{
        findUnique:async()=>settings,
        update:async({data})=>{settings.bankAccount=data.bankAccount;}
      },
      auditLog:{create:async({data})=>auditRows.push(data)}
    })};
    const migrated=await migrateLegacyPayoutAccounts(db,'seller-1');
    assert.equal(migrated.accounts[0].last4,'6789');
    assert.equal(Object.hasOwn(settings.bankAccount,'accountNumber'),false);
    assert.equal(auditRows[0].action,'PAYOUT_ACCOUNT_DATA_MINIMIZED');
  }finally{
    if(previousKey===undefined)delete process.env.SELLER_PII_ENCRYPTION_KEY;
    else process.env.SELLER_PII_ENCRYPTION_KEY=previousKey;
  }
});

test('only pending and approved sellers may submit products for review',()=>{
  assert.equal(sellerCanSubmitProductForReview('PENDING'),true);
  assert.equal(sellerCanSubmitProductForReview('APPROVED'),true);
  assert.equal(sellerCanSubmitProductForReview('REJECTED'),false);
  assert.equal(sellerCanSubmitProductForReview('SUSPENDED'),false);
});

test('payout account holder must match one of the seller registered names',()=>{
  const registered={businessName:'Ani Lyfe Stores',legalBusinessName:'Ani Lyfe Trading Limited',firstName:'Ada',lastName:'Okafor'};
  assert.equal(matchesSellerRegisteredName('ANI-LYFE TRADING LIMITED',registered),true);
  assert.equal(matchesSellerRegisteredName('Ada Okafor',registered),true);
  assert.equal(matchesSellerRegisteredName('Another Person',registered),false);
  assert.equal(matchesSellerRegisteredName('',registered),false);
});

test('NUBAN filtering uses the Nigerian check digit with a bank code',()=>{
  assert.equal(nubanCheckDigit('058','012345678'), '5');
  assert.equal(nubanLikelyBankCodes('058','0123456785'),true);
  assert.equal(nubanLikelyBankCodes('058','0123456788'),false);
  assert.equal(nubanCheckDigit('58','012345678'),null);
});

test('payout account views retain legacy last-four digits without returning account numbers or recipient codes',()=>{
  const previousKey=process.env.SELLER_PII_ENCRYPTION_KEY;
  process.env.SELLER_PII_ENCRYPTION_KEY='test-only-payout-encryption-key';
  try{
    const legacy={bankName:'Example Bank',bankCode:'058',accountName:'Ada Example',accountNumber:encryptSellerPii('0123456789'),recipientCode:'RCP_test'};
    const normalized=normalizePayoutAccounts(legacy);
    assert.equal(normalized.accounts[0].last4,'6789');
    const view=publicPayoutAccounts({accounts:normalized.accounts,defaultAccountId:normalized.accounts[0].id});
    assert.equal(view.bankAccount.last4,'6789');
    assert.equal(Object.hasOwn(view.bankAccount,'recipientCode'),false);
    assert.equal(Object.hasOwn(view.bankAccount,'accountNumber'),false);
  }finally{
    if(previousKey===undefined)delete process.env.SELLER_PII_ENCRYPTION_KEY;
    else process.env.SELLER_PII_ENCRYPTION_KEY=previousKey;
  }
});
