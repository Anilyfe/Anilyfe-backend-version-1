require('dotenv').config();
const crypto=require('crypto');
const bcrypt=require('bcryptjs');
const prisma=require('../src/lib/prisma');

(async()=>{
  const email=String(process.argv[2]||'').trim().toLowerCase();
  const token=String(process.argv[3]||process.env.BREAK_GLASS_TOKEN||'');
  if(!email||!token||token.length<32)throw new Error('Usage: node tools/reset-super-admin.js super-admin@example.com <break-glass-token>');
  const expected=String(process.env.BREAK_GLASS_TOKEN||'');
  if(!expected||token.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(token),Buffer.from(expected)))throw new Error('Break-glass token is invalid.');
  const user=await prisma.user.findUnique({where:{email}});
  if(!user||user.role!=='SUPER_ADMIN')throw new Error('Super administrator account not found.');
  const password=crypto.randomBytes(18).toString('base64url');
  const passwordHash=await bcrypt.hash(password,12);
  await prisma.user.update({where:{id:user.id},data:{passwordHash,status:'ACTIVE',totpEnabled:false,totpSecretEncrypted:null,totpBackupCodes:null,mustChangePassword:true,authVersion:{increment:1}}});
  console.log('Super administrator password reset. The temporary password is:');
  console.log(password);
  console.log('It will not be shown again. Sign in, set TOTP, and change this password immediately.');
})().catch(error=>{console.error(error.message||error);process.exitCode=1}).finally(()=>prisma.$disconnect());
