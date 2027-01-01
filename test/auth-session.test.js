const test=require('node:test');
const assert=require('node:assert/strict');
const jwt=require('jsonwebtoken');

process.env.JWT_SECRET='anilyfe-session-test-secret-with-enough-entropy';
const {sign,setSession,clearSession,sessionLifetime,issueSession,requireAuth,optionalAuth}=require('../src/middleware/auth');
const prisma=require('../src/lib/prisma');

test('buyer and seller sessions last thirty days while admin and developer sessions use the admin duration',()=>{
  const admin=jwt.decode(sign({id:'admin-1',role:'ADMIN',authVersion:0}));
  const developer=jwt.decode(sign({id:'developer-1',role:'DEVELOPER',authVersion:0}));
  const buyer=jwt.decode(sign({id:'buyer-1',role:'BUYER',authVersion:0}));
  const seller=jwt.decode(sign({id:'seller-1',role:'SELLER',authVersion:0}));
  assert.equal(admin.exp-admin.iat,7*24*60*60);
  assert.equal(developer.exp-developer.iat,7*24*60*60);
  assert.equal(buyer.exp-buyer.iat,30*24*60*60);
  assert.equal(seller.exp-seller.iat,30*24*60*60);
  assert.equal(sessionLifetime({role:'SUPER_ADMIN'}),7*24*60*60);
});

test('ADMIN_SESSION_DAYS configures admin and developer session length and rejects invalid values',()=>{
  const previous=process.env.ADMIN_SESSION_DAYS;
  try{
    process.env.ADMIN_SESSION_DAYS='14';
    assert.equal(sessionLifetime({role:'ADMIN'}),14*24*60*60);
    assert.equal(sessionLifetime({role:'DEVELOPER'}),14*24*60*60);
    process.env.ADMIN_SESSION_DAYS='0';
    assert.throws(()=>sessionLifetime({role:'ADMIN'}),/ADMIN_SESSION_DAYS/);
  }finally{
    if(previous===undefined)delete process.env.ADMIN_SESSION_DAYS;
    else process.env.ADMIN_SESSION_DAYS=previous;
  }
});

test('admin session cookie persists for seven days and remains HttpOnly',()=>{
  const previous=process.env.NODE_ENV;
  process.env.NODE_ENV='production';
  const headers={};
  setSession({setHeader:(name,value)=>{headers[name]=value;}},'test-token',{role:'SUPER_ADMIN'});
  assert.match(headers['Set-Cookie'],/HttpOnly/);
  assert.match(headers['Set-Cookie'],/SameSite=Lax/);
  assert.match(headers['Set-Cookie'],/Max-Age=604800/);
  assert.match(headers['Set-Cookie'],/Secure/);
  if(previous===undefined)delete process.env.NODE_ENV; else process.env.NODE_ENV=previous;
});

test('buyer session cookie persists for thirty days and logout expires the cookie',()=>{
  const previous=process.env.NODE_ENV;
  process.env.NODE_ENV='production';
  const headers={};
  const response={setHeader:(name,value)=>{headers[name]=value;}};
  setSession(response,'test-token',{role:'BUYER'});
  assert.match(headers['Set-Cookie'],/Max-Age=2592000/);
  assert.match(headers['Set-Cookie'],/HttpOnly/);
  clearSession(response);
  assert.match(headers['Set-Cookie'],/Max-Age=0/);
  assert.match(headers['Set-Cookie'],/Expires=Thu, 01 Jan 1970/);
  assert.match(headers['Set-Cookie'],/Secure/);
  if(previous===undefined)delete process.env.NODE_ENV; else process.env.NODE_ENV=previous;
});

test('active cookie sessions renew once half their lifetime has elapsed',async()=>{
  const originalFindUnique=prisma.user.findUnique;
  const user={id:'buyer-2',role:'BUYER',authVersion:0,status:'ACTIVE'};
  prisma.user.findUnique=async()=>user;
  const token=jwt.sign({sub:user.id,role:user.role,ver:user.authVersion},process.env.JWT_SECRET,{expiresIn:'10d'});
  const headers={};
  let nextCalled=false;
  try{
    await requireAuth({headers:{cookie:`anilyfe_access=${encodeURIComponent(token)}`}},{
      setHeader:(name,value)=>{headers[name]=value;}
    },()=>{nextCalled=true;});
  }finally{prisma.user.findUnique=originalFindUnique;}
  assert.equal(nextCalled,true);
  assert.match(headers['Set-Cookie'],/Max-Age=2592000/);
});

test('staff session issuance persists a session id in the signed cookie token',async()=>{
  const originalCreate=prisma.adminSession.create;
  const user={id:'admin-session-1',role:'SUPER_ADMIN',authVersion:3};
  prisma.adminSession.create=async({data})=>({id:'session-issued-1',...data});
  const headers={};
  try{
    await issueSession({ip:'127.0.0.1',headers:{'user-agent':'test browser'}},{setHeader:(name,value)=>{headers[name]=value;}},user);
  }finally{prisma.adminSession.create=originalCreate;}
  const rawToken=decodeURIComponent(headers['Set-Cookie'].match(/anilyfe_access=([^;]+)/)[1]);
  assert.equal(jwt.decode(rawToken).sid,'session-issued-1');
  assert.equal(jwt.decode(rawToken).ver,3);
});

test('staff tokens without a tracked session id are rejected',async()=>{
  const originalFindUnique=prisma.user.findUnique;
  prisma.user.findUnique=async()=>({id:'admin-session-2',role:'ADMIN',authVersion:0,status:'ACTIVE'});
  const token=jwt.sign({sub:'admin-session-2',role:'ADMIN',ver:0},process.env.JWT_SECRET);
  const response={statusCode:0,body:null,status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};
  try{
    await requireAuth({headers:{authorization:`Bearer ${token}`}},response,()=>{throw new Error('must not pass authentication');});
  }finally{prisma.user.findUnique=originalFindUnique;}
  assert.equal(response.statusCode,401);
  assert.equal(response.body.error.code,'AUTH_INVALID');
});

test('optional authentication does not accept a revoked staff session',async()=>{
  const originalUserFindUnique=prisma.user.findUnique;
  const originalSessionFindUnique=prisma.adminSession.findUnique;
  const user={id:'admin-session-3',role:'ADMIN',authVersion:0,status:'ACTIVE'};
  prisma.user.findUnique=async()=>user;
  prisma.adminSession.findUnique=async()=>({id:'session-revoked',userId:user.id,authVersion:0,revokedAt:new Date(),expiresAt:new Date(Date.now()+60000)});
  const token=jwt.sign({sub:user.id,role:user.role,ver:user.authVersion,sid:'session-revoked'},process.env.JWT_SECRET);
  const req={headers:{authorization:`Bearer ${token}`}};
  let nextCalled=false;
  try{await optionalAuth(req,{},()=>{nextCalled=true;});}
  finally{
    prisma.user.findUnique=originalUserFindUnique;
    prisma.adminSession.findUnique=originalSessionFindUnique;
  }
  assert.equal(nextCalled,true);
  assert.equal(req.user,undefined);
});
