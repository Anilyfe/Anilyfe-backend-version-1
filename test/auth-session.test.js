const test=require('node:test');
const assert=require('node:assert/strict');
const jwt=require('jsonwebtoken');

process.env.JWT_SECRET='anilyfe-session-test-secret-with-enough-entropy';
const {sign,setSession,clearSession,sessionLifetime,requireAuth}=require('../src/middleware/auth');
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
