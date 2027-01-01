const https=require('https');
const resolutionCache=new Map();
const RESOLUTION_CACHE_TTL_MS=5*60*1000;

function resolvePaystackAccount(accountNumber,bankCode){
  const token=process.env.PAYSTACK_SECRET_KEY;
  if(!token)throw Object.assign(new Error('Paystack is not configured.'),{code:'PAYSTACK_NOT_CONFIGURED'});
  const cacheKey=`${token.slice(3,7)}:${bankCode}:${accountNumber}`;
  const cached=resolutionCache.get(cacheKey);
  if(cached&&cached.expiresAt>Date.now())return Promise.resolve(cached.account);
  if(cached)resolutionCache.delete(cacheKey);
  return new Promise((resolve,reject)=>{
    const request=https.get({
      hostname:'api.paystack.co',
      path:`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      headers:{Authorization:`Bearer ${token}`}
    },response=>{
      let body='';
      response.setEncoding('utf8');
      response.on('data',chunk=>body+=chunk);
      response.on('end',()=>{
        let result;
        try{result=JSON.parse(body);}
        catch{return reject(Object.assign(new Error('Paystack returned an invalid account lookup response.'),{code:'PAYOUT_ACCOUNT_UNVERIFIED'}));}
        if(response.statusCode<200||response.statusCode>=300||result.status!==true||!result.data){
          return reject(Object.assign(new Error('Paystack could not verify this bank account.'),{code:'PAYOUT_ACCOUNT_UNVERIFIED'}));
        }
        resolutionCache.set(cacheKey,{account:result.data,expiresAt:Date.now()+RESOLUTION_CACHE_TTL_MS});
        if(resolutionCache.size>500)resolutionCache.delete(resolutionCache.keys().next().value);
        resolve(result.data);
      });
    });
    request.on('error',reject);
    request.setTimeout(10000,()=>request.destroy(Object.assign(new Error('Paystack account verification timed out.'),{code:'PAYSTACK_TIMEOUT'})));
  });
}

function createPaystackTransferRecipient(accountNumber,bankCode,accountName){
  const token=process.env.PAYSTACK_SECRET_KEY;
  if(!token)return Promise.reject(Object.assign(new Error('Paystack is not configured.'),{code:'PAYSTACK_NOT_CONFIGURED'}));
  return new Promise((resolve,reject)=>{
    const body=JSON.stringify({type:'nuban',name:accountName,account_number:accountNumber,bank_code:bankCode,currency:'NGN'});
    const request=https.request({
      hostname:'api.paystack.co',path:'/transferrecipient',method:'POST',
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}
    },response=>{
      let raw='';response.setEncoding('utf8');response.on('data',chunk=>raw+=chunk);response.on('end',()=>{
        let result;try{result=JSON.parse(raw);}catch{return reject(Object.assign(new Error('Paystack returned an invalid recipient response.'),{code:'PAYOUT_RECIPIENT_FAILED'}));}
        if(response.statusCode<200||response.statusCode>=300||result.status!==true||!result.data?.recipient_code)return reject(Object.assign(new Error(result.message||'Could not create the Paystack transfer recipient.'),{code:'PAYOUT_RECIPIENT_FAILED'}));
        resolve(result.data);
      });
    });
    request.on('error',reject);request.setTimeout(10000,()=>request.destroy(Object.assign(new Error('Paystack recipient setup timed out.'),{code:'PAYOUT_RECIPIENT_FAILED'})));request.write(body);request.end();
  });
}

module.exports={resolvePaystackAccount,createPaystackTransferRecipient};
