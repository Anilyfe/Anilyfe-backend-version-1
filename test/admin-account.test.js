const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const jwt=require('jsonwebtoken');

process.env.JWT_SECRET='admin-account-test-secret-with-enough-entropy';
const prisma=require('../src/lib/prisma');
const router=require('../src/routes/admin-account');

async function withAuthenticatedServer(user,session,run){
  const originalUserFindUnique=prisma.user.findUnique;
  const originalSessionFindUnique=prisma.adminSession.findUnique;
  prisma.user.findUnique=async()=>user;
  prisma.adminSession.findUnique=async()=>session;
  const app=express();
  app.use(express.json());
  app.use('/api/admin/account',router);
  const server=app.listen(0,'127.0.0.1');
  try{
    await new Promise(resolve=>server.once('listening',resolve));
    const address=server.address();
    const token=jwt.sign({sub:user.id,role:user.role,ver:user.authVersion,sid:session.id},process.env.JWT_SECRET);
    await run(`http://127.0.0.1:${address.port}/api/admin/account`,token);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    prisma.user.findUnique=originalUserFindUnique;
    prisma.adminSession.findUnique=originalSessionFindUnique;
  }
}

test('only the primary owner can transfer ownership',async()=>{
  const user={id:'admin-1',role:'SUPER_ADMIN',isPrimaryOwner:false,status:'ACTIVE',authVersion:0};
  const session={id:'session-1',userId:user.id,authVersion:0,revokedAt:null,expiresAt:new Date(Date.now()+60000),lastSeenAt:new Date()};
  await withAuthenticatedServer(user,session,async(baseUrl,token)=>{
    const response=await fetch(`${baseUrl}/ownership/transfer`,{
      method:'POST',
      headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
      body:JSON.stringify({targetUserId:'admin-2',currentPassword:'password',totpCode:'123456',confirmation:'TRANSFER PRIMARY OWNERSHIP'})
    });
    const body=await response.json();
    assert.equal(response.status,403);
    assert.equal(body.error.code,'PRIMARY_OWNER_REQUIRED');
  });
});

test('session inventory is limited to the caller active auth version',async()=>{
  const user={id:'admin-3',role:'ADMIN',isPrimaryOwner:false,status:'ACTIVE',authVersion:4};
  const session={id:'session-3',userId:user.id,authVersion:4,revokedAt:null,expiresAt:new Date(Date.now()+60000),lastSeenAt:new Date()};
  const originalFindMany=prisma.adminSession.findMany;
  let where;
  prisma.adminSession.findMany=async(args)=>{where=args.where;return [{id:session.id,lastSeenAt:session.lastSeenAt}];};
  try{
    await withAuthenticatedServer(user,session,async(baseUrl,token)=>{
      const response=await fetch(`${baseUrl}/sessions`,{headers:{authorization:`Bearer ${token}`}});
      const sessions=await response.json();
      assert.equal(response.status,200);
      assert.equal(sessions.data[0].current,true);
      assert.equal(where.userId,user.id);
      assert.equal(where.authVersion,user.authVersion);
    });
  }finally{
    prisma.adminSession.findMany=originalFindMany;
  }
});
