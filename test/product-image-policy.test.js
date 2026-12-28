const test=require('node:test');
const assert=require('node:assert/strict');
const {isOwnedR2ProductImage}=require('../src/lib/product-image-policy');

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
