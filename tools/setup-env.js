const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const readline=require('readline');

const backendRoot=path.resolve(__dirname,'..');
const envPath=path.join(backendRoot,'.env');
const examplePath=path.join(backendRoot,'.env.example');

function readLines(file){
  if(!fs.existsSync(file))throw new Error('.env.example is missing.');
  return fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'').split(/\r?\n/);
}

function parseExisting(text){
  const values=new Map();
  text.split(/\r?\n/).forEach(line=>{
    const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if(!match)return;
    let value=match[2];
    if(value.length>=2&&((value[0]==='"'&&value.at(-1)==='"')||(value[0]==="'"&&value.at(-1)==="'")))value=value.slice(1,-1);
    values.set(match[1],value);
  });
  return values;
}

function hiddenQuestion(prompt){
  return new Promise(resolve=>{
    process.stdout.write(prompt);
    if(!process.stdin.isTTY){resolve('');return;}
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
          process.stdout.write('\\n');
          resolve(value);
          return;
        }
        if(char.charCodeAt(0)===3){
          process.stdout.write('\\n');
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

function visibleQuestion(prompt){
  const rl=readline.createInterface({input:process.stdin,output:process.stdout});
  return new Promise(resolve=>rl.question(prompt,answer=>{rl.close();resolve(answer.trim())}));
}

function rejectSecret(value,label,paths){
  const lowered=String(value).trim().toLowerCase();
  if(value.length<20)throw new Error(`${label} must contain at least 20 characters.`);
  if(/password|admin|developer|keyboard|qwerty|asdf/.test(lowered))throw new Error(`${label} is too obvious.`);
  for(const secretPath of paths||[]){
    const suffix=String(secretPath||'').trim().toLowerCase();
    if(suffix&&lowered.includes(suffix))throw new Error(`${label} must not contain its URL suffix.`);
  }
}

function normalizeGatePath(value){
  return String(value||'').trim().replace(/^#?\/+/,'').split('?')[0].replace(/\/+$/,'');
}

function validGatePath(value,otherPath){
  const normalized=normalizeGatePath(value);
  if(normalized.length<8||normalized.length>120||!/^[A-Za-z0-9._~-]+$/.test(normalized))return false;
  if(/^(admin|dev|developer|console|login|api|dashboard|auth|seller|buyer|marketplace|checkout|orders|cart|profile|settings|health)$/i.test(normalized))return false;
  return normalized!==normalizeGatePath(otherPath);
}

function scryptHash(passphrase){
  const salt=crypto.randomBytes(16).toString('base64url');
  const hash=crypto.scryptSync(passphrase,salt,32).toString('base64url');
  return `scrypt:${salt}:${hash}`;
}

function writeEnv(values){
  const lines=readLines(examplePath);
  const names=[];
  const output=[];
  const knownNames=new Set();
  for(const line of lines){
    const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if(!match){output.push(line);continue;}
    const name=match[1];
    knownNames.add(name);
    names.push(name);
    const value=values.has(name)?values.get(name):match[2];
    output.push(`${name}=${value}`);
  }
  const extras=[...values.entries()].filter(([name])=>!knownNames.has(name));
  if(extras.length){
    output.push('');
    for(const [name,value] of extras)output.push(`${name}=${value}`);
  }
  fs.writeFileSync(envPath,output.join('\n').replace(/\n{3,}/g,'\n\n')+'\n',{encoding:'utf8',mode:0o600});
  return names;
}

(async()=>{
  if(process.argv.includes('--verify')){
    const existing=parseExisting(fs.readFileSync(envPath,'utf8'));
    const missing=[];
    for(const name of ['DEV_PATH','ADMIN_PATH','ACCESS_GATE_HASH_ADMIN','ACCESS_GATE_HASH_DEV']){
      if(!existing.get(name))missing.push(name);
    }
    if(missing.length){
      console.error('Setup verification missing names only:',missing.join(','));
      process.exit(1);
    }
    console.log('Setup verification passed.');
    return;
  }
  if(!fs.existsSync(envPath)){
    fs.copyFileSync(examplePath,envPath);
  }
  const existing=parseExisting(fs.readFileSync(envPath,'utf8'));

  if(!existing.get('SESSION_SECRET'))existing.set('SESSION_SECRET',crypto.randomBytes(48).toString('hex'));
  if(!existing.get('JWT_SECRET'))existing.set('JWT_SECRET',crypto.randomBytes(48).toString('hex'));

  const devPath=normalizeGatePath(await visibleQuestion('Developer URL suffix (not shown after entry): '));
  const adminPath=normalizeGatePath(await visibleQuestion('Admin URL suffix (not shown after entry): '));
  if(!devPath||!adminPath)throw new Error('Both URL suffixes are required.');
  if(!validGatePath(devPath,adminPath)||!validGatePath(adminPath,devPath)){
    throw new Error('Both paths must be different, non-reserved values of 8 to 120 letters, digits, dots, underscores, tildes, or hyphens.');
  }
  existing.set('DEV_PATH',devPath);
  existing.set('ADMIN_PATH',adminPath);

  const devPass=await hiddenQuestion('Developer access passphrase (20+ characters): ');
  rejectSecret(devPass,'Developer passphrase',[devPath,adminPath]);
  const adminPass=await hiddenQuestion('Admin access passphrase (20+ characters): ');
  rejectSecret(adminPass,'Admin passphrase',[devPath,adminPath]);
  existing.set('ACCESS_GATE_HASH_DEV',scryptHash(devPass));
  existing.set('ACCESS_GATE_HASH_ADMIN',scryptHash(adminPass));

  const names=writeEnv(existing);
  const secretNames=['PAYSTACK_SECRET_KEY','PAYSTACK_PUBLIC_KEY','RESEND_API_KEY','R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_URL','TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID','SELLER_PII_ENCRYPTION_KEY','BREAK_GLASS_TOKEN'];
  console.log('.env is ready.');
  console.log('Paste these external keys into .env or the Render Environment tab:');
  for(const name of secretNames)if(!existing.get(name))console.log(name);
  console.log(`Environment keys: ${names.length}`);
})();
