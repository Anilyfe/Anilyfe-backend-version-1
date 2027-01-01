const crypto=require('crypto');
const fs=require('fs');
const path=require('path');

const envPath=path.resolve(__dirname,'..','.env');

function scryptHash(passphrase){
  const salt=crypto.randomBytes(16).toString('base64url');
  const hash=crypto.scryptSync(passphrase,salt,32).toString('base64url');
  return `scrypt:${salt}:${hash}`;
}

function hiddenQuestion(prompt){
  return new Promise(resolve=>{
    process.stdout.write(prompt);
    if(!process.stdin.isTTY||typeof process.stdin.setRawMode!=='function'){
      console.error('This command requires an interactive terminal so the passphrase is not echoed.');
      process.exit(1);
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
        if(char.charCodeAt(0)===127||char.charCodeAt(0)===8)value=value.slice(0,-1);
        else if(char.charCodeAt(0)>=32)value+=char;
      }
    };
    process.stdin.on('data',onData);
  });
}

function envValue(text,name){
  const line=text.split(/\r?\n/).find(entry=>entry.startsWith(`${name}=`));
  if(!line)return '';
  const value=line.slice(name.length+1).trim();
  return value.length>=2&&((value[0]==='"'&&value.at(-1)==='"')||(value[0]==="'"&&value.at(-1)==="'"))
    ?value.slice(1,-1)
    :value;
}

function normalizePath(value){
  return String(value||'').trim().replace(/^#?\/+/,'').split('?')[0].replace(/\/+$/,'');
}

function validPath(value){
  const pathValue=normalizePath(value);
  return pathValue.length>=8&&pathValue.length<=120&&/^[A-Za-z0-9._~-]+$/.test(pathValue)&&
    !/^(admin|dev|developer|console|login|api|dashboard|auth|seller|buyer|marketplace|checkout|orders|cart|profile|settings|health)$/i.test(pathValue);
}

function writeHash(envText,name,hash){
  const expression=new RegExp(`^${name}=.*$`,'m');
  if(expression.test(envText))return envText.replace(expression,`${name}=${hash}`);
  return `${envText.replace(/\s*$/,'')}\n${name}=${hash}\n`;
}

async function main(){
  const portal=String(process.argv[2]||'').toLowerCase();
  if(!['admin','developer'].includes(portal)){
    throw new Error('Choose a gate: npm run security:gate-hash -- admin|developer');
  }
  if(!fs.existsSync(envPath))throw new Error('The backend .env file does not exist. Run npm run env:setup first.');
  const envText=fs.readFileSync(envPath,'utf8');
  const pathName=portal==='admin'?'ADMIN_PATH':'DEV_PATH';
  const secretPath=normalizePath(envValue(envText,pathName));
  if(!validPath(secretPath))throw new Error(`${pathName} must be a non-reserved path of 8 to 120 letters, digits, dots, underscores, tildes, or hyphens. Run npm run env:setup to set both paths.`);
  const otherPath=normalizePath(envValue(envText,portal==='admin'?'DEV_PATH':'ADMIN_PATH'));
  if(secretPath===otherPath)throw new Error('Admin and developer paths must be different.');

  const passphrase=await hiddenQuestion('New access passphrase (20+ characters): ');
  const confirmation=await hiddenQuestion('Confirm access passphrase: ');
  const normalized=passphrase.trim().toLowerCase();
  if(passphrase.length<20||passphrase!==confirmation)throw new Error('Passphrases must match and contain at least 20 characters.');
  if(/password|admin|developer|keyboard|qwerty|asdf|12345678|letmein|welcome|anilyfe123/i.test(normalized)||normalized.includes(secretPath.toLowerCase())){
    throw new Error('Choose a less obvious passphrase that does not contain the gate path.');
  }

  const hashName=portal==='admin'?'ACCESS_GATE_HASH_ADMIN':'ACCESS_GATE_HASH_DEV';
  fs.writeFileSync(envPath,writeHash(envText,hashName,scryptHash(passphrase)),{encoding:'utf8',mode:0o600});
  console.log(`${hashName} updated in .env. The passphrase itself was not stored.`);
}

if(require.main===module){
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}

module.exports={scryptHash,validPath,writeHash,normalizePath};
