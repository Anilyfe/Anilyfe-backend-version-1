const prisma=require('./prisma');
const {fail}=require('./http');

const DEFAULT_PERMISSIONS=[
  {key:'dashboard.view',description:'View admin overview dashboard'},
  {key:'users.view',description:'View user accounts'},
  {key:'users.manage',description:'Suspend, reactivate, and annotate users'},
  {key:'sellers.moderate',description:'Approve, reject, suspend, and review sellers'},
  {key:'products.moderate',description:'Approve, reject, and request changes on products'},
  {key:'orders.view',description:'View marketplace orders'},
  {key:'support.manage',description:'View and respond to support tickets and recovery requests'},
  {key:'disputes.manage',description:'Review and resolve buyer/seller disputes'},
  {key:'finance.view',description:'View financial dashboards, reconciliation, and analytics'},
  {key:'payouts.manage',description:'Manage seller payouts, holds, commissions, and withdrawals'},
  {key:'refunds.manage',description:'Issue and review customer refunds'},
  {key:'advertising.manage',description:'Manage advertising campaigns and placements'},
  {key:'developer.monitoring',description:'View and manage developer monitoring tools'},
  {key:'announcements.manage',description:'Create and manage marketplace announcements'},
  {key:'settings.manage',description:'Manage marketplace settings and search aliases'},
  {key:'audit.view',description:'View audit logs'}
];

let seeded=false;
async function ensureDefaultRbac(){
  if(seeded)return;
  try{
    for(const p of DEFAULT_PERMISSIONS){
      await prisma.permission.upsert({where:{key:p.key},update:{description:p.description},create:p});
    }
    seeded=true;
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not seed default RBAC:',error?.message||error);
  }
}

async function resolveUserPermissions(user){
  if(!user)return [];
  if(user.role==='SUPER_ADMIN')return ['*'];
  if(user.role!=='ADMIN')return [];
  return Array.isArray(user.adminPermissions)?user.adminPermissions:[];
}

function hasPermission(permissions,requiredKey){
  if(!Array.isArray(permissions))return false;
  return permissions.includes('*')||permissions.includes(requiredKey);
}

function requirePermission(...keys){
  return async(req,res,next)=>{
    if(!req.user)return fail(res,401,'AUTH_REQUIRED','Authentication required.');
    if(req.user.role==='SUPER_ADMIN')return next();
    if(req.user.role!=='ADMIN')return fail(res,403,'FORBIDDEN','You do not have permission to perform this action.');
    const perms=req.userPermissions||await resolveUserPermissions(req.user);
    req.userPermissions=perms;
    const allowed=keys.some(k=>hasPermission(perms,k));
    return allowed?next():fail(res,403,'FORBIDDEN','Your administrator permissions do not allow this action.');
  };
}

function adminRoutePermissions(req){
  const base=req.baseUrl||'';
  const path=req.path||'/';
  const method=String(req.method||'GET').toUpperCase();
  if(base==='/api/admin'){
    if(path==='/dashboard')return ['dashboard.view'];
    if(path==='/users')return ['users.view','users.manage'];
    if(path.startsWith('/users/')&&path.endsWith('/notes'))return ['users.manage','support.manage'];
    if(path.startsWith('/users/'))return ['users.manage'];
    if(path==='/sellers'||path.startsWith('/sellers/')&&!path.endsWith('/commission'))return ['sellers.moderate'];
    if(path.endsWith('/commission'))return ['payouts.manage'];
    if(path==='/products'||path.startsWith('/products/'))return ['products.moderate'];
    if(path==='/orders'&&method==='GET')return ['orders.view'];
    if(path.includes('/payout-hold'))return ['payouts.manage'];
    if(path==='/support')return ['support.manage'];
    if(path==='/audit-logs')return ['audit.view'];
    if(path.startsWith('/financial/chargebacks'))return ['disputes.manage'];
    if(path.startsWith('/financial/'))return ['payouts.manage'];
    if(path.startsWith('/search-aliases'))return ['settings.manage'];
    if(path.startsWith('/settings'))return ['settings.manage'];
    if(path.startsWith('/announcements'))return ['announcements.manage'];
    if(path.startsWith('/reconciliation'))return ['finance.view'];
    return [];
  }
  if(base==='/api/developer')return ['developer.monitoring'];
  if(base==='/api/admin/reconciliation')return ['finance.view'];
  if(base==='/api/orders'&&method==='GET')return ['orders.view'];
  if(base==='/api/support')return ['support.manage'];
  if(base==='/api/chat')return ['support.manage'];
  if(base==='/api/analytics')return ['finance.view'];
  if(base==='/api/advertising')return ['advertising.manage'];
  if(base==='/api/products'&&method==='GET'&&path!=='/')return ['products.moderate'];
  if(base==='/api/uploads'&&path==='/image')return ['announcements.manage'];
  if(base==='/api/uploads'&&path.startsWith('/document/'))return ['sellers.moderate'];
  if(base==='/api/payouts'&&path.startsWith('/admin'))return ['payouts.manage'];
  if(base==='/api/withdrawals'&&path.startsWith('/admin')){
    return path.startsWith('/admin/disputes')?['disputes.manage']:['payouts.manage'];
  }
  if(base==='/api/payments'&&path.startsWith('/admin'))return ['refunds.manage'];
  if(base==='/api/payments'&&path.startsWith('/verify'))return ['finance.view'];
  if(base==='/api'&&path.startsWith('/buyer/'))return ['users.view'];
  return null;
}

module.exports={DEFAULT_PERMISSIONS,ensureDefaultRbac,resolveUserPermissions,hasPermission,requirePermission,adminRoutePermissions};
