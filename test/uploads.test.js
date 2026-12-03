const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const jwt=require('jsonwebtoken');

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
