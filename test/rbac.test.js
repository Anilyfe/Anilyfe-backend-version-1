const test=require('node:test');
const assert=require('node:assert/strict');
const {DEFAULT_PERMISSIONS,hasPermission,adminRoutePermissions,resolveUserPermissions,requirePermission}=require('../src/lib/rbac');

test('permission catalog contains unique, individually assignable keys',()=>{
  const keys=DEFAULT_PERMISSIONS.map(permission=>permission.key);
  assert.equal(new Set(keys).size,keys.length);
  assert.ok(keys.includes('developer.monitoring'));
  assert.ok(keys.includes('payouts.manage'));
});

test('hasPermission honors wildcard and exact permission keys',()=>{
  assert.equal(hasPermission(['*'],'products.moderate'),true);
  assert.equal(hasPermission(['products.moderate'],'products.moderate'),true);
  assert.equal(hasPermission(['support.manage'],'products.moderate'),false);
  assert.equal(hasPermission([], 'products.moderate'),false);
});

test('Super Admin receives wildcard permissions and bypasses individual permission checks',async()=>{
  assert.deepEqual(await resolveUserPermissions({role:'SUPER_ADMIN',adminPermissions:[]}),['*']);
  let passed=false;
  await requirePermission('payouts.manage')({user:{role:'SUPER_ADMIN'},userPermissions:[]},{},()=>{passed=true;});
  assert.equal(passed,true);
});

test('admin route permissions protect developer monitoring and reject unmapped admin endpoints',()=>{
  assert.deepEqual(adminRoutePermissions({baseUrl:'/api/developer',path:'/security-events',method:'GET'}),['developer.monitoring']);
  assert.deepEqual(adminRoutePermissions({baseUrl:'/api/admin',path:'/products/abc/approval',method:'PATCH'}),['products.moderate']);
  assert.deepEqual(adminRoutePermissions({baseUrl:'/api/admin',path:'/announcements',method:'POST'}),['announcements.manage']);
  assert.deepEqual(adminRoutePermissions({baseUrl:'/api/admin',path:'/management',method:'GET'}),[]);
});

test('only admins with announcement permission and super admins pass the announcement guard',async()=>{
  const guard=requirePermission('announcements.manage');
  let allowed=false;
  const response={status(){return this;},json(){}};
  await guard({user:{role:'ADMIN',adminPermissions:[]},userPermissions:[]},response,()=>{allowed=true;});
  assert.equal(allowed,false);
  await guard({user:{role:'ADMIN',adminPermissions:['announcements.manage']},userPermissions:['announcements.manage']},response,()=>{allowed=true;});
  assert.equal(allowed,true);
  allowed=false;
  await guard({user:{role:'SUPER_ADMIN'},userPermissions:[]},response,()=>{allowed=true;});
  assert.equal(allowed,true);
});
