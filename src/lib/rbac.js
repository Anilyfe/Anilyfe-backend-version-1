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
  {key:'announcements.manage',description:'Create and manage marketplace announcements'},
  {key:'settings.manage',description:'Manage marketplace settings and search aliases'},
  {key:'audit.view',description:'View audit logs'}
];

const DEFAULT_ROLES=[
  {
    name:'support',
    description:'Customer and seller support, tickets, user lookup, and password recovery assistance',
    permissions:['dashboard.view','users.view','orders.view','support.manage','disputes.manage']
  },
  {
    name:'moderator',
    description:'Product and seller moderation, announcements, and marketplace safety',
    permissions:['dashboard.view','users.view','sellers.moderate','products.moderate','announcements.manage']
  },
  {
    name:'finance',
    description:'Payouts, withdrawals, commissions, reconciliation, and financial analytics',
    permissions:['dashboard.view','orders.view','finance.view','payouts.manage']
  }
];

let seeded=false;
async function ensureDefaultRbac(){
  if(seeded)return;
  try{
    for(const p of DEFAULT_PERMISSIONS){
      await prisma.permission.upsert({where:{key:p.key},update:{description:p.description},create:p});
    }
    const allPerms=await prisma.permission.findMany();
    const permByKey=new Map(allPerms.map(p=>[p.key,p.id]));
    for(const r of DEFAULT_ROLES){
      const existing=await prisma.adminRole.findUnique({where:{name:r.name},include:{permissions:true}});
      const role=existing||await prisma.adminRole.create({data:{name:r.name,description:r.description}});
      if(!existing){
        const links=r.permissions.map(k=>permByKey.get(k)).filter(Boolean).map(permissionId=>({roleId:role.id,permissionId}));
        if(links.length)await prisma.rolePermission.createMany({data:links,skipDuplicates:true});
      }
    }
    seeded=true;
  }catch(error){
    if(!['P2021','P2022'].includes(error?.code))console.warn('Could not seed default RBAC:',error?.message||error);
  }
}

async function resolveUserPermissions(user){
  if(!user)return [];
  if(['DEVELOPER','SUPER_ADMIN'].includes(user.role))return ['*'];
  if(user.role!=='ADMIN')return [];
  await ensureDefaultRbac();
  if(!user.adminRoleId)return [];
  const role=await prisma.adminRole.findUnique({
    where:{id:user.adminRoleId},
    include:{permissions:{include:{permission:true}}}
  });
  return (role?.permissions||[]).map(rp=>rp.permission.key);
}

function hasPermission(permissions,requiredKey){
  if(!Array.isArray(permissions))return false;
  return permissions.includes('*')||permissions.includes(requiredKey);
}

function requirePermission(...keys){
  return async(req,res,next)=>{
    if(!req.user)return fail(res,401,'AUTH_REQUIRED','Authentication required.');
    if(['DEVELOPER','SUPER_ADMIN'].includes(req.user.role))return next();
    if(req.user.role!=='ADMIN')return fail(res,403,'FORBIDDEN','You do not have permission to perform this action.');
    const perms=req.userPermissions||await resolveUserPermissions(req.user);
    req.userPermissions=perms;
    const allowed=keys.some(k=>hasPermission(perms,k));
    return allowed?next():fail(res,403,'FORBIDDEN','Your administrator role does not have permission for this action.');
  };
}

module.exports={DEFAULT_PERMISSIONS,DEFAULT_ROLES,ensureDefaultRbac,resolveUserPermissions,hasPermission,requirePermission};
