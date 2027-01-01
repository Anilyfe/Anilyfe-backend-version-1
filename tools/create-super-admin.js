require('dotenv').config();
const readline=require('readline');
const bcrypt=require('bcryptjs');
const prisma=require('../src/lib/prisma');

function visibleQuestion(prompt){
  const rl=readline.createInterface({input:process.stdin,output:process.stdout});
  return new Promise(resolve=>rl.question(prompt,answer=>{rl.close();resolve(answer.trim());}));
}

function hiddenQuestion(prompt){
  return new Promise(resolve=>{
    process.stdout.write(prompt);
    if(!process.stdin.isTTY||typeof process.stdin.setRawMode!=='function'){
      throw new Error('Run this command in an interactive terminal so the password can be entered without echo.');
    }
    let value='';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData=chunk=>{
      for(const char of chunk){
        if(char.charCodeAt(0)===13||char.charCodeAt(0)===10){
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data',onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if(char.charCodeAt(0)===3){
          process.stdout.write('\n');
          process.exit(130);
        }
        if(char.charCodeAt(0)===127||char.charCodeAt(0)===8){
          value=value.slice(0,-1);
        }else if(char.charCodeAt(0)>=32){
          value+=char;
        }
      }
    };
    process.stdin.on('data',onData);
  });
}

(async()=>{
  const email=(await visibleQuestion('Super Admin email: ')).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new Error('A valid email address is required.');
  const existing=await prisma.user.findUnique({where:{email}});
  if(existing&&!['ADMIN','SUPER_ADMIN'].includes(existing.role))throw new Error('That email belongs to a non-administrator account. Use a dedicated administrator email.');
  const primaryOwners=await prisma.user.findMany({where:{isPrimaryOwner:true},select:{id:true},take:2});
  if(primaryOwners.length>1)throw new Error('Multiple primary owners exist. Resolve ownership before using this bootstrap command.');
  const designatePrimaryOwner=primaryOwners.length===0||primaryOwners[0].id===existing?.id;
  const firstName=(await visibleQuestion('First name (blank keeps existing or defaults to ANILyfe): '))||existing?.firstName||'ANILyfe';
  const lastName=(await visibleQuestion('Last name (blank keeps existing or defaults to SuperAdmin): '))||existing?.lastName||'SuperAdmin';
  const password=await hiddenQuestion('Password (min 14 characters, mixed case, number and symbol; hidden): ');
  if(password.length<14||!/[a-z]/.test(password)||!/[A-Z]/.test(password)||!/[0-9]/.test(password)||!/[^\w]/.test(password)){
    throw new Error('Password must be at least 14 characters and include uppercase, lowercase, a number, and a symbol.');
  }
  const confirm=await hiddenQuestion('Confirm password (hidden): ');
  if(password!==confirm)throw new Error('Passwords do not match.');
  const passwordHash=await bcrypt.hash(password,12);
  if(existing){
    await prisma.user.update({
      where:{id:existing.id},
      data:{passwordHash,firstName,lastName,role:'SUPER_ADMIN',status:'ACTIVE',isPrimaryOwner:designatePrimaryOwner,emailVerifiedAt:existing.emailVerifiedAt||new Date(),mustChangePassword:false,authVersion:{increment:1}}
    });
    console.log(`Super Admin account updated: ${email}`);
  }else{
    await prisma.user.create({
      data:{email,passwordHash,firstName,lastName,role:'SUPER_ADMIN',status:'ACTIVE',isPrimaryOwner:designatePrimaryOwner,emailVerifiedAt:new Date(),mustChangePassword:false}
    });
    console.log(`Super Admin account created: ${email}`);
  }
})().catch(error=>{console.error(error?.message||error);process.exitCode=1;}).finally(()=>prisma.$disconnect());
