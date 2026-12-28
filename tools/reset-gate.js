require('dotenv').config();
const prisma=require('../src/lib/prisma');
const {normalizeGatePath}=require('../src/lib/gate-settings');
const {validGatePath}=require('../src/config/env');

function validScryptHash(value){
  if(typeof value!=='string')return false;
  const parts=value.split(':');
  return parts.length===3&&parts[0]==='scrypt'&&parts[1].length>=16&&/^[A-Za-z0-9_-]+$/.test(parts[1])&&/^[A-Za-z0-9_-]+$/.test(parts[2])&&Buffer.from(parts[2],'base64url').length===32;
}

async function main(){
  const adminPath=normalizeGatePath(process.env.ADMIN_PATH);
  const adminHash=String(process.env.ACCESS_GATE_HASH_ADMIN||'').trim();
  const devPath=normalizeGatePath(process.env.DEV_PATH);
  const devHash=String(process.env.ACCESS_GATE_HASH_DEV||'').trim();

  if(!validGatePath(adminPath)||!validGatePath(devPath)||adminPath===devPath||!validScryptHash(adminHash)||!validScryptHash(devHash)){
    console.error('Invalid gate configuration. Check that both paths are unique valid suffixes and both hashes are valid scrypt hashes.');
    process.exit(1);
  }

  for(const entry of [
    {gate:'admin',secretPath:adminPath,passphraseHash:adminHash},
    {gate:'developer',secretPath:devPath,passphraseHash:devHash}
  ]){
    const updated=await prisma.gateSetting.upsert({
      where:{gate:entry.gate},
      update:{secretPath:entry.secretPath,passphraseHash:entry.passphraseHash,version:{increment:1},updatedBy:'cli:reset-gate'},
      create:{gate:entry.gate,secretPath:entry.secretPath,passphraseHash:entry.passphraseHash,version:1,updatedBy:'cli:reset-gate'}
    });
    await prisma.auditLog.create({
      data:{
        action:'GATE_SETTINGS_RESET_FROM_ENV',
        targetType:'GateSetting',
        targetId:updated.id,
        metadata:{gate:entry.gate,version:updated.version}
      }
    }).catch(()=>{});
    console.log(`Reset ${entry.gate} gate to environment defaults (version ${updated.version}).`);
  }
}

main()
  .catch(error=>{console.error('Could not reset gate settings:',error?.message||error);process.exitCode=1;})
  .finally(()=>prisma.$disconnect());
