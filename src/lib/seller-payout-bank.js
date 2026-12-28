function normalizeAccountName(value){
  return String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'');
}

function matchesSellerRegisteredName(accountName,{businessName,legalBusinessName,firstName,lastName}={}){
  const normalized=normalizeAccountName(accountName);
  if(!normalized)return false;
  const registeredNames=[businessName,legalBusinessName,`${firstName||''} ${lastName||''}`]
    .map(normalizeAccountName)
    .filter(Boolean);
  return registeredNames.includes(normalized);
}

module.exports={matchesSellerRegisteredName};
