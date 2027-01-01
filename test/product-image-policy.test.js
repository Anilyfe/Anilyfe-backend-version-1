const test=require('node:test');
const assert=require('node:assert/strict');
const {isOwnedR2ProductImage,productImageKey,productImagePublicUrl}=require('../src/lib/product-image-policy');

const owner={publicUrl:'https://images.example.com',userId:'user-1',sellerId:'seller-1'};

test('product images must use this seller-owned R2 object paths',()=>{
  assert.equal(isOwnedR2ProductImage('https://images.example.com/uploads/seller/user-1/photo.jpg',owner),true);
  assert.equal(isOwnedR2ProductImage('https://images.example.com/products/seller-1/photo.webp',owner),true);
  assert.equal(isOwnedR2ProductImage('https://images.example.com/uploads/seller/user-2/photo.jpg',owner),false);
  assert.equal(isOwnedR2ProductImage('https://images.example.com/products/seller-2/photo.jpg',owner),false);
  assert.equal(isOwnedR2ProductImage('https://other.example.com/uploads/seller/user-1/photo.jpg',owner),false);
  assert.equal(isOwnedR2ProductImage('https://images.example.com/uploads/seller/user-1/photo.jpg?download=1',owner),false);
  assert.equal(isOwnedR2ProductImage('https://images.example.com/uploads/seller/user-1/photo.jpg',{...owner,publicUrl:''}),false);
});

test('owned image URLs are persisted as R2 keys and can be safely displayed again',()=>{
  const key='products/seller-1/photo.webp';
  const url=`${owner.publicUrl}/${key}`;
  assert.equal(productImageKey(url,owner),key);
  assert.equal(productImageKey(key,owner),key);
  assert.equal(productImagePublicUrl(key,owner),url);
  assert.equal(productImageKey('products/seller-2/photo.webp',owner),null);
});
