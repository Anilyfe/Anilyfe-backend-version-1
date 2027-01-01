const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const jwt=require('jsonwebtoken');
const prisma=require('../src/lib/prisma');
const products=require('../src/routes/products');
const {errorHandler}=require('../src/middleware/error');

const previousJwtSecret=process.env.JWT_SECRET;
process.env.JWT_SECRET='product-listing-route-test-secret-with-enough-entropy';

test('seller product creation succeeds and returns the daily limit without a server error',async t=>{
  let listingCount=0;
  let createdProducts=0;
  const seller={id:'seller-1',userId:'seller-user-1',businessName:'Test Seller',status:'APPROVED'};
  const originals={
    userFindUnique:prisma.user.findUnique,
    sellerFindUnique:prisma.seller.findUnique,
    settingFindMany:prisma.marketplaceSetting.findMany,
    categoryFindMany:prisma.category.findMany,
    transaction:prisma.$transaction
  };
  prisma.user.findUnique=async()=>({id:seller.userId,role:'SELLER',status:'ACTIVE',authVersion:0});
  prisma.seller.findUnique=async()=>seller;
  prisma.marketplaceSetting.findMany=async()=>[];
  prisma.category.findMany=async()=>[{id:'category-1',name:'Figures',slug:'figures'}];
  prisma.$transaction=async callback=>callback({
    sellerListingEvent:{
      count:async()=>listingCount,
      create:async()=>({id:'listing-event-1',sellerId:seller.id})
    },
    product:{
      create:async({data})=>{
        createdProducts++;
        return {
          ...data,
          id:'product-1',
          rating:0,
          images:data.images.create.map((image,index)=>({id:`image-${index+1}`,...image})),
          variants:data.variants.create.map((variant,index)=>({id:`variant-${index+1}`,reserved:0,...variant})),
          seller
        };
      }
    }
  });
  t.after(()=>{
    prisma.user.findUnique=originals.userFindUnique;
    prisma.seller.findUnique=originals.sellerFindUnique;
    prisma.marketplaceSetting.findMany=originals.settingFindMany;
    prisma.category.findMany=originals.categoryFindMany;
    prisma.$transaction=originals.transaction;
    if(previousJwtSecret===undefined)delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET=previousJwtSecret;
  });

  const app=express();
  app.use(express.json());
  app.use('/api/products',products);
  app.use(errorHandler);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const token=jwt.sign({sub:seller.userId,role:'SELLER',ver:0},process.env.JWT_SECRET);
  const createProduct=()=>fetch(`http://127.0.0.1:${server.address().port}/api/products`,{
    method:'POST',
    headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:JSON.stringify({name:'Test Figure',category:'Figures',price:2500,sku:'TEST-FIGURE'})
  });

  const created=await createProduct();
  assert.equal(created.status,201);
  assert.equal((await created.json()).data.id,'product-1');

  listingCount=5;
  const limited=await createProduct();
  const body=await limited.json();
  assert.equal(limited.status,429);
  assert.equal(body.error.code,'DAILY_PRODUCT_LIMIT_REACHED');
  assert.equal(createdProducts,1);
});
