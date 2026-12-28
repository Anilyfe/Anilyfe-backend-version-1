function nubanCheckDigit(bankCode,accountNumber){
  const bank=String(bankCode||'').replace(/\D/g,'');
  const serial=String(accountNumber||'').replace(/\D/g,'').slice(0,9);
  if(!/^\d{3}$/.test(bank)||!/^\d{9}$/.test(serial))return null;
  const digits=(bank+serial).split('').map(Number);
  const weights=[3,7,3,3,7,3,3,7,3,3,7,3];
  const sum=digits.reduce((total,digit,index)=>total+digit*(weights[index]||0),0);
  const remainder=sum%10;
  return String(remainder===0?0:10-remainder);
}

function nubanLikelyBankCodes(bankCode,accountNumber){
  const check=nubanCheckDigit(bankCode,accountNumber);
  if(check===null)return false;
  return String(accountNumber||'').endsWith(check);
}

module.exports={nubanCheckDigit,nubanLikelyBankCodes};
