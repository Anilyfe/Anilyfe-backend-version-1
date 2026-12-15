const crypto=require('crypto');
const readline=require('readline');

function prompt(question){
  const rl=readline.createInterface({input:process.stdin,output:process.stdout});
  return new Promise(resolve=>rl.question(question,answer=>{rl.close();resolve(answer);}));
}

(async()=>{
  const password=await prompt('Enter the 20+ character access password: ');
  if(password.length<20){
    console.error('Access password must contain at least 20 characters.');
    process.exit(1);
  }
  const salt=crypto.randomBytes(16).toString('base64url');
  const hash=crypto.pbkdf2Sync(password,salt,120000,32,'sha256').toString('base64url');
  console.log(`${salt}:${hash}`);
})();
