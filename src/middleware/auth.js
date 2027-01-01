const jwt=require('jsonwebtoken');
const prisma=require('../lib/prisma');
const {fail}=require('../lib/http');
const {adminRoutePermissions,hasPermission,resolveUserPermissions}=require('../lib/rbac');
const STAFF_ROLES=['ADMIN','SUPER_ADMIN','DEVELOPER'];
function cookieToken(req){ const raw=req.headers.cookie||''; const m=raw.match(/(?:^|;\s*)anilyfe_access=([^;]+)/); return m?decodeURIComponent(m[1]):null; }
function adminSessionDays(){
  const raw=process.env.ADMIN_SESSION_DAYS;
  if(raw===undefined||String(raw).trim()==='')return 7;
  const days=Number(raw);
  if(!Number.isSafeInteger(days)||days<1)throw new Error('ADMIN_SESSION_DAYS must be a positive whole number.');
  return days;
}
function sessionLifetime(user){return ['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(user?.role)?adminSessionDays()*24*60*60:30*24*60*60}
function sign(user,sessionId){return jwt.sign({sub:user.id,role:user.role,ver:user.authVersion||0,...(sessionId?{sid:sessionId}:{})},process.env.JWT_SECRET,{expiresIn:sessionLifetime(user)})}
function setSession(res,token,user){ const secure=process.env.NODE_ENV==='production'; res.setHeader('Set-Cookie',`anilyfe_access=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetime(user)}${secure?'; Secure':''}`); }
function clearSession(res){const secure=process.env.NODE_ENV==='production';res.setHeader('Set-Cookie',`anilyfe_access=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`)}
function refreshSession(res,user,payload){
  if(!payload.exp||payload.exp-Math.floor(Date.now()/1000)>sessionLifetime(user)/2)return;
  const token=sign(user,payload.sid);
  setSession(res,token,user);
}
async function issueSession(req,res,user){
  let sessionId;
  if(STAFF_ROLES.includes(user.role)){
    const session=await prisma.adminSession.create({data:{
      userId:user.id,
      authVersion:user.authVersion||0,
      ipAddress:req.ip||null,
      userAgent:String(req.headers['user-agent']||'').slice(0,500)||null,
      expiresAt:new Date(Date.now()+sessionLifetime(user)*1000)
    }});
    sessionId=session.id;
  }
  const token=sign(user,sessionId);
  setSession(res,token,user);
  return token;
}
async function requireAuth(req,res,next){
  const h=req.headers.authorization||''; const usingBearer=h.startsWith('Bearer '); const token=usingBearer?h.slice(7):cookieToken(req); if(!token) return fail(res,401,'AUTH_REQUIRED','Authentication required.');
  try{
    const p=jwt.verify(token,process.env.JWT_SECRET);
    const u=await prisma.user.findUnique({where:{id:p.sub}});
    if(!u||u.status!=='ACTIVE'||(p.ver??0)!==(u.authVersion||0))return fail(res,401,'AUTH_INVALID','Invalid or inactive account.');
    if(STAFF_ROLES.includes(u.role)){
      if(!p.sid)return fail(res,401,'AUTH_INVALID','Administrator session is no longer valid. Sign in again.');
      const session=await prisma.adminSession.findUnique({where:{id:p.sid}});
      if(!session||session.userId!==u.id||session.authVersion!==u.authVersion||session.revokedAt||session.expiresAt<=new Date())return fail(res,401,'AUTH_INVALID','Administrator session is no longer valid. Sign in again.');
      req.adminSession=session;
      if(session.lastSeenAt<Date.now()-5*60*1000){
        const now=new Date();
        await prisma.adminSession.updateMany({where:{id:session.id,lastSeenAt:{lt:new Date(now.getTime()-5*60*1000)}},data:{lastSeenAt:now}});
      }
    }
    if(u.role==='ADMIN'){
      const required=adminRoutePermissions(req);
      if(required){
        const permissions=await resolveUserPermissions(u);
        req.userPermissions=permissions;
        if(!required.some(key=>hasPermission(permissions,key)))return fail(res,403,'FORBIDDEN','Your administrator permissions do not allow this action.');
      }
    }
    if(!usingBearer)refreshSession(res,u,p);
    req.user=u;
    next();
  }
  catch(e){return fail(res,401,'AUTH_INVALID','Invalid or expired access token.');}
}
function requireRole(...roles){return (req,res,next)=>{const role=req.user?.role;const allowed=roles.includes(role)||(role==='SUPER_ADMIN'&&roles.includes('ADMIN'));return allowed?next():fail(res,403,'FORBIDDEN','You do not have permission to perform this action.')}}
async function optionalAuth(req,res,next){
  const h=req.headers.authorization||''; const token=h.startsWith('Bearer ')?h.slice(7):cookieToken(req);
  if(!token) return next();
  try{
    const p=jwt.verify(token,process.env.JWT_SECRET);
    const u=await prisma.user.findUnique({where:{id:p.sub}});
    let session=null;
    let sessionValid=true;
    if(u&&STAFF_ROLES.includes(u.role)){
      if(!p.sid)sessionValid=false;
      else{
        session=await prisma.adminSession.findUnique({where:{id:p.sid}});
        sessionValid=Boolean(session&&session.userId===u.id&&session.authVersion===u.authVersion&&!session.revokedAt&&session.expiresAt>new Date());
      }
    }
    if(u&&u.status==='ACTIVE'&&(p.ver??0)===(u.authVersion||0)&&sessionValid){
      const required=u.role==='ADMIN'?adminRoutePermissions(req):null;
      const permissions=required?await resolveUserPermissions(u):null;
      if(!required||required.some(key=>hasPermission(permissions,key))){
        if(!h.startsWith('Bearer '))refreshSession(res,u,p);
        req.user=u;
        if(session)req.adminSession=session;
        if(permissions)req.userPermissions=permissions;
      }
    }
  }catch{}
  next();
}
module.exports={sign,setSession,clearSession,sessionLifetime,issueSession,requireAuth,requireRole,optionalAuth}
