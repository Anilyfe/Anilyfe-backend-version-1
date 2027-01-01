const test=require('node:test');
const assert=require('node:assert/strict');
const {
  DEFAULT_DAILY_PRODUCT_LIMIT,
  DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD,
  DEFAULT_PROHIBITED_PRODUCT_TERMS,
  findProhibitedProductTerms,
  normalizeTerms,
  resolveActiveCategoryName,
  validDailyProductLimit,
  validLargePayoutThreshold
}=require('../src/lib/marketplace-policy');

test('marketplace policy defaults enforce the agreed listing and payout thresholds',()=>{
  assert.equal(DEFAULT_DAILY_PRODUCT_LIMIT,5);
  assert.equal(DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD,100000);
});

test('prohibited terms match product copy case-insensitively without matching substrings',()=>{
  assert.deepEqual(findProhibitedProductTerms({name:'Safe toy weapon display'},['weapon']),['weapon']);
  assert.deepEqual(findProhibitedProductTerms({name:'A dangerous   products listing'},['dangerous products']),['dangerous products']);
  assert.deepEqual(findProhibitedProductTerms({name:'A weaponsmith tool'},['weapon']),[]);
});

test('prohibited terms default to the marketplace policy and normalize duplicates',()=>{
  assert.deepEqual(normalizeTerms(undefined),[]);
  assert.deepEqual(findProhibitedProductTerms({description:'Concealed blades'},DEFAULT_PROHIBITED_PRODUCT_TERMS),['concealed blades']);
  assert.deepEqual(findProhibitedProductTerms({subcategory:'A toy weapon'},DEFAULT_PROHIBITED_PRODUCT_TERMS),['weapon']);
  assert.deepEqual(findProhibitedProductTerms({name:'Dangerous product'},DEFAULT_PROHIBITED_PRODUCT_TERMS),['dangerous product']);
  assert.deepEqual(normalizeTerms([' Weapons ','weapons','']),['weapons']);
});

test('numeric policy validators reject invalid settings to safe defaults',()=>{
  assert.equal(validDailyProductLimit(10),10);
  assert.equal(validDailyProductLimit(0),DEFAULT_DAILY_PRODUCT_LIMIT);
  assert.equal(validLargePayoutThreshold(250000),250000);
  assert.equal(validLargePayoutThreshold(-1),DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD);
});

test('legacy seller categories resolve to active marketplace categories',()=>{
  const categories=[{name:'Figures'},{name:'Apparel'}];
  assert.equal(resolveActiveCategoryName('Figures & Collectibles',categories),'Figures');
  assert.equal(resolveActiveCategoryName('Cosplay',categories),'Apparel');
  assert.equal(resolveActiveCategoryName('Removed category',categories),null);
});
