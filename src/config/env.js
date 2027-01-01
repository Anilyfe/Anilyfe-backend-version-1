function missingRequired(env){
  const missing=[];
  const requireList=[
    'NODE_ENV','PORT','DATABASE_URL','DIRECT_URL','SESSION_SECRET','JWT_SECRET',
    'FRONTEND_URL','ADMIN_SESSION_DAYS','DEV_PATH','ADMIN_PATH',
    'ACCESS_GATE_HASH_ADMIN','ACCESS_GATE_HASH_DEV','SELLER_PII_ENCRYPTION_KEY'
  ];
  for(const name of requireList){
    if(!String(env[name]||'').trim())missing.push(name);
  }
  if(String(env.NODE_ENV||'').toLowerCase()==='production'){
    for(const name of ['PAYSTACK_SECRET_KEY','PAYSTACK_PUBLIC_KEY','R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_URL','RESEND_API_KEY','EMAIL_FROM']){
      if(!String(env[name]||'').trim())missing.push(name);
    }
  }
  return [...new Set(missing)];
}

function validScryptHash(value){
  if(typeof value!=='string')return false;
  const parts=value.split(':');
  return parts.length===3&&parts[0]==='scrypt'&&parts[1].length>=16&&/^[A-Za-z0-9_-]+$/.test(parts[1])&&/^[A-Za-z0-9_-]+$/.test(parts[2])&&Buffer.from(parts[2],'base64url').length===32;
}

function normalizeGatePath(value){
  return String(value||'').trim().replace(/^#?\/+/,'').split('?')[0].replace(/\/+$/,'');
}

function validGatePath(value){
  const normalized=normalizeGatePath(value);
  if(normalized.length<8||normalized.length>120||!/^[A-Za-z0-9._~-]+$/.test(normalized))return false;
  return !/^(admin|dev|developer|console|login|api|dashboard|auth|seller|buyer|marketplace|checkout|orders|cart|profile|settings|health)$/i.test(normalized);
}

function validateEnvironment(env=process.env){
  const missing=missingRequired(env);
  const malformed=[];
  for(const name of ['DEV_PATH','ADMIN_PATH']){
    if(env[name]&&!validGatePath(env[name]))malformed.push(name);
  }
  if(env.DEV_PATH&&env.ADMIN_PATH&&normalizeGatePath(env.DEV_PATH)===normalizeGatePath(env.ADMIN_PATH)){
    malformed.push('DEV_PATH','ADMIN_PATH');
  }
  for(const name of ['ACCESS_GATE_HASH_ADMIN','ACCESS_GATE_HASH_DEV']){
    if(env[name]&&!validScryptHash(env[name]))malformed.push(name);
  }
  if(missing.length||malformed.length){
    const details=[];
    if(missing.length)details.push(`missing: ${missing.join(', ')}`);
    if(malformed.length)details.push(`malformed: ${malformed.join(', ')}`);
    throw new Error(`Environment validation failed (${details.join('; ')})`);
  }
  return true;
}

module.exports={validateEnvironment,missingRequired,validScryptHash,normalizeGatePath,validGatePath};
