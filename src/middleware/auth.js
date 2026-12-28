const jwt=require('jsonwebtoken');
const prisma=require('../lib/prisma');
const {fail}=require('../lib/http');
const {adminRoutePermissions,hasPermission,resolveUserPermissions}=require('../lib/rbac');
function cookieToken(req){ const raw=req.headers.cookie||''; const m=raw.match(/(?:^|;\s*)anilyfe_access=([^;]+)/); return m?decodeURIComponent(m[1]):null; }
function adminSessionDays(){
  const raw=process.env.ADMIN_SESSION_DAYS;
  if(raw===undefined||String(raw).trim()==='')return 7;
  const days=Number(raw);
  if(!Number.isSafeInteger(days)||days<1)throw new Error('ADMIN_SESSION_DAYS must be a positive whole number.');
  return days;
}
function sessionLifetime(user){return ['ADMIN','SUPER_ADMIN','DEVELOPER'].includes(user?.role)?adminSessionDays()*24*60*60:30*24*60*60}
function sign(user){return jwt.sign({sub:user.id,role:user.role,ver:user.authVersion||0},process.env.JWT_SECRET,{expiresIn:sessionLifetime(user)})}
function setSession(res,token,user){ const secure=process.env.NODE_ENV==='production'; res.setHeader('Set-Cookie',`anilyfe_access=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetime(user)}${secure?'; Secure':''}`); }
function clearSession(res){const secure=process.env.NODE_ENV==='production';res.setHeader('Set-Cookie',`anilyfe_access=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure?'; Secure':''}`)}
function refreshSession(res,user,payload){
  if(!payload.exp||payload.exp-Math.floor(Date.now()/1000)>sessionLifetime(user)/2)return;
  const token=sign(user);
  setSession(res,token,user);
}
async function requireAuth(req,res,next){
  const h=req.headers.authorization||''; const usingBearer=h.startsWith('Bearer '); const token=usingBearer?h.slice(7):cookieToken(req); if(!token) return fail(res,401,'AUTH_REQUIRED','Authentication required.');
  try{
    const p=jwt.verify(token,process.env.JWT_SECRET);
    const u=await prisma.user.findUnique({where:{id:p.sub}});
    if(!u||u.status!=='ACTIVE'||(p.ver??0)!==(u.authVersion||0))return fail(res,401,'AUTH_INVALID','Invalid or inactive account.');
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
    if(u&&u.status==='ACTIVE'&&(p.ver??0)===(u.authVersion||0)){
      const required=u.role==='ADMIN'?adminRoutePermissions(req):null;
      const permissions=required?await resolveUserPermissions(u):null;
      if(!required||required.some(key=>hasPermission(permissions,key))){
        if(!h.startsWith('Bearer '))refreshSession(res,u,p);
        req.user=u;
        if(permissions)req.userPermissions=permissions;
      }
    }
  }catch{}
  next();
}
module.exports={sign,setSession,clearSession,sessionLifetime,requireAuth,requireRole,optionalAuth}
