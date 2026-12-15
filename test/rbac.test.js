const test=require('node:test');
const assert=require('node:assert/strict');
const {DEFAULT_ROLES,DEFAULT_PERMISSIONS,hasPermission}=require('../src/lib/rbac');

test('default RBAC defines support, moderator, and finance roles with valid permissions',()=>{
  const names=DEFAULT_ROLES.map(r=>r.name);
  assert.deepEqual(names,['support','moderator','finance']);
  const validKeys=new Set(DEFAULT_PERMISSIONS.map(p=>p.key));
  for(const role of DEFAULT_ROLES){
    assert.ok(role.permissions.length>0,`${role.name} should have permissions`);
    for(const p of role.permissions){
      assert.ok(validKeys.has(p),`${role.name} references unknown permission ${p}`);
    }
  }
});

test('hasPermission honors wildcard and exact permission keys',()=>{
  assert.equal(hasPermission(['*'],'products.moderate'),true);
  assert.equal(hasPermission(['products.moderate'],'products.moderate'),true);
  assert.equal(hasPermission(['support.manage'],'products.moderate'),false);
  assert.equal(hasPermission([], 'products.moderate'),false);
});
