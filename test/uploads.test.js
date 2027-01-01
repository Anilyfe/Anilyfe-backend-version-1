const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const jwt=require('jsonwebtoken');
const {S3Client}=require('@aws-sdk/client-s3');
const {errorHandler}=require('../src/middleware/error');

process.env.JWT_SECRET=process.env.JWT_SECRET||'r2-upload-test-secret-with-enough-entropy';
const previousUploadDir=process.env.UPLOAD_DIR;
const uploadDir=fs.mkdtempSync(path.join(os.tmpdir(),'anilyfe-r2-upload-'));
process.env.UPLOAD_DIR=uploadDir;
const r2Keys=['R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_URL'];

const prisma=require('../src/lib/prisma');
const originalFindUnique=prisma.user.findUnique;
prisma.user.findUnique=async()=>({id:'buyer-1',role:'BUYER',authVersion:0,status:'ACTIVE'});
const uploads=require('../src/routes/uploads');
const previousR2Values=Object.fromEntries(r2Keys.map(key=>[key,process.env[key]]));
r2Keys.forEach(key=>delete process.env[key]);

test('image uploads fail without R2 instead of falling back to local disk',async t=>{
  t.after(()=>{
    prisma.user.findUnique=originalFindUnique;
    for(const [key,value] of Object.entries(previousR2Values)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    if(previousUploadDir===undefined)delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR=previousUploadDir;
    fs.rmSync(uploadDir,{recursive:true,force:true});
  });
  const app=express();
  app.use('/api/uploads',uploads);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));

  const form=new FormData();
  form.append('file',new Blob(['fake image bytes'],{type:'image/png'}),'avatar.png');
  const token=jwt.sign({sub:'buyer-1',ver:0},process.env.JWT_SECRET);
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/image`,{
    method:'POST',
    headers:{authorization:`Bearer ${token}`},
    body:form
  });
  const body=await response.json();
  assert.equal(response.status,503);
  assert.equal(body.error.code,'UPLOAD_STORAGE_UNAVAILABLE');
  const documentResponse=await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/document/seller-2/123e4567-e89b-12d3-a456-426614174000.jpg`,{
    headers:{authorization:`Bearer ${token}`}
  });
  assert.equal(documentResponse.status,403);
  assert.deepEqual(fs.readdirSync(uploadDir),[]);
});

test('R2 image uploads use memory storage and return the saved public URL',async t=>{
  fs.mkdirSync(uploadDir,{recursive:true});
  const originalFindUnique=prisma.user.findUnique;
  const originalSend=S3Client.prototype.send;
  prisma.user.findUnique=async()=>({id:'seller-user-1',role:'SELLER',authVersion:0,status:'ACTIVE'});
  const stored=[];
  S3Client.prototype.send=async function(command){stored.push(command.input);return {};};
  process.env.R2_ACCOUNT_ID='a'.repeat(32);
  process.env.R2_ACCESS_KEY_ID='b'.repeat(32);
  process.env.R2_SECRET_ACCESS_KEY='c'.repeat(64);
  process.env.R2_BUCKET='anilyfe-test-bucket';
  process.env.R2_PUBLIC_URL='https://cdn.example.test';
  t.after(()=>{
    prisma.user.findUnique=originalFindUnique;
    S3Client.prototype.send=originalSend;
    for(const [key,value] of Object.entries(previousR2Values)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    fs.rmSync(uploadDir,{recursive:true,force:true});
  });

  const app=express();
  app.use('/api/uploads',uploads);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));

  const bytes=Buffer.from('fake image bytes');
  const form=new FormData();
  form.append('file',new Blob([bytes],{type:'image/png'}),'product.png');
  const token=jwt.sign({sub:'seller-user-1',ver:0},process.env.JWT_SECRET);
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/image`,{
    method:'POST',
    headers:{authorization:`Bearer ${token}`},
    body:form
  });
  const body=await response.json();
  assert.equal(response.status,201);
  assert.equal(body.data.persistent,true);
  assert.match(body.data.url,/^https:\/\/cdn\.example\.test\/uploads\/seller\/seller-user-1\/.+\.png$/);
  assert.equal(stored.length,1);
  assert.deepEqual(stored[0].Body,bytes);
  assert.deepEqual(fs.readdirSync(uploadDir),[]);
});

test('R2 image failures return a traceable error without exposing storage credentials',async t=>{
  fs.mkdirSync(uploadDir,{recursive:true});
  const originalFindUnique=prisma.user.findUnique;
  const originalSend=S3Client.prototype.send;
  prisma.user.findUnique=async()=>({id:'seller-user-1',role:'SELLER',authVersion:0,status:'ACTIVE'});
  S3Client.prototype.send=async()=>{throw Object.assign(new Error('private storage detail'),{name:'AccessDenied',Code:'AccessDenied'});};
  process.env.R2_ACCOUNT_ID='a'.repeat(32);
  process.env.R2_ACCESS_KEY_ID='b'.repeat(32);
  process.env.R2_SECRET_ACCESS_KEY='c'.repeat(64);
  process.env.R2_BUCKET='anilyfe-test-bucket';
  process.env.R2_PUBLIC_URL='https://cdn.example.test';
  const originalError=console.error;
  console.error=()=>{};
  t.after(()=>{
    prisma.user.findUnique=originalFindUnique;
    S3Client.prototype.send=originalSend;
    console.error=originalError;
    for(const [key,value] of Object.entries(previousR2Values)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    fs.rmSync(uploadDir,{recursive:true,force:true});
  });

  const app=express();
  app.use((req,res,next)=>{req.requestId='upload-request-3';next();});
  app.use('/api/uploads',uploads);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));

  const form=new FormData();
  form.append('file',new Blob(['fake image bytes'],{type:'image/png'}),'product.png');
  const token=jwt.sign({sub:'seller-user-1',ver:0},process.env.JWT_SECRET);
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/image`,{
    method:'POST',
    headers:{authorization:`Bearer ${token}`},
    body:form
  });
  const body=await response.json();
  assert.equal(response.status,503);
  assert.equal(body.error.code,'IMAGE_UPLOAD_FAILED');
  assert.equal(body.error.details.requestId,'upload-request-3');
  assert.equal(JSON.stringify(body).includes(process.env.R2_SECRET_ACCESS_KEY),false);
  assert.equal(JSON.stringify(body).includes('private storage detail'),false);
});

test('signed product uploads accept photos up to 5 MB and reject larger files',async t=>{
  const originalUserFindUnique=prisma.user.findUnique;
  const originalSellerFindUnique=prisma.seller.findUnique;
  prisma.user.findUnique=async()=>({id:'seller-user-1',role:'SELLER',authVersion:0,status:'ACTIVE'});
  prisma.seller.findUnique=async()=>({id:'seller-1',userId:'seller-user-1',status:'APPROVED'});
  process.env.R2_ACCOUNT_ID='a'.repeat(32);
  process.env.R2_ACCESS_KEY_ID='b'.repeat(32);
  process.env.R2_SECRET_ACCESS_KEY='c'.repeat(64);
  process.env.R2_BUCKET='anilyfe-test-bucket';
  process.env.R2_PUBLIC_URL='https://cdn.example.test';
  t.after(()=>{
    prisma.user.findUnique=originalUserFindUnique;
    prisma.seller.findUnique=originalSellerFindUnique;
    for(const [key,value] of Object.entries(previousR2Values)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
  });

  const app=express();
  app.use(express.json());
  app.use('/api/seller/uploads',uploads);
  app.use(errorHandler);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const token=jwt.sign({sub:'seller-user-1',role:'SELLER',ver:0},process.env.JWT_SECRET);
  const endpoint=`http://127.0.0.1:${server.address().port}/api/seller/uploads/presign`;
  const request=size=>fetch(endpoint,{
    method:'POST',
    headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:JSON.stringify({filename:'product.webp',contentType:'image/webp',size})
  });

  const accepted=await request(5*1024*1024);
  const acceptedBody=await accepted.json();
  assert.equal(accepted.status,200);
  assert.match(acceptedBody.data.key,/^products\/seller-1\/[0-9a-f-]+\.webp$/i);
  assert.equal(acceptedBody.data.method,'PUT');
  const rejected=await request(5*1024*1024+1);
  assert.equal(rejected.status,400);
});
