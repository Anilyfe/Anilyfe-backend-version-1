require('dotenv').config();
const prisma=require('../src/lib/prisma');
const {normalizeGatePath}=require('../src/lib/gate-settings');

async function main(){
  const adminPath=normalizeGatePath(process.env.ADMIN_PATH);
  const adminHash=String(process.env.ACCESS_GATE_HASH_ADMIN||'').trim();
  const devPath=normalizeGatePath(process.env.DEV_PATH);
  const devHash=String(process.env.ACCESS_GATE_HASH_DEV||'').trim();

  if(!adminPath||!adminHash||!devPath||!devHash){
    console.error('Missing required environment variables: ADMIN_PATH, ACCESS_GATE_HASH_ADMIN, DEV_PATH, ACCESS_GATE_HASH_DEV.');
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
