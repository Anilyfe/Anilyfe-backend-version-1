const crypto=require('crypto');

function hashEmailOtp(code,secret){
  return crypto.createHash('sha256').update(`${secret}:${code}`).digest('hex');
}

async function sendEmailOtp({client,from,to,subject,text}){
  if(!client?.emails?.send||!from||!to||!subject||!text)throw new Error('Email verification is not configured.');
  const result=await client.emails.send({from,to,subject,text});
  if(result?.error)throw new Error('Email provider rejected the verification email.');
  return result;
}

function isEmailOtpValid({storedHash,code,secret,expiresAt,now=Date.now()}){
  if(!storedHash||!expiresAt||new Date(expiresAt).getTime()<=now)return false;
  const expected=Buffer.from(storedHash),actual=Buffer.from(hashEmailOtp(code,secret));
  return expected.length===actual.length&&crypto.timingSafeEqual(expected,actual);
}

function isPendingEmailTargetMatch(pendingEmail,email){
  return typeof pendingEmail==='string'&&typeof email==='string'&&pendingEmail.toLowerCase()===email.trim().toLowerCase();
}

module.exports={hashEmailOtp,sendEmailOtp,isEmailOtpValid,isPendingEmailTargetMatch};
