function isOwnedR2ProductImage(value,{publicUrl,userId,sellerId}={}){
  return Boolean(productImageKey(value,{publicUrl,userId,sellerId}));
}

function productImageKey(value,{publicUrl,userId,sellerId}={}){
  if(typeof value!=='string'||!value||!sellerId)return null;
  const prefixes=[`products/${sellerId}/`];
  if(userId)prefixes.push(`uploads/seller/${userId}/`);
  let key=value;
  if(/^https?:\/\//i.test(value)){
    if(!publicUrl)return null;
    try{
      const base=new URL(publicUrl);
      const image=new URL(value);
      if(image.origin!==base.origin||image.search||image.hash)return null;
      const basePath=base.pathname.replace(/\/+$/,'');
      if(basePath&&!image.pathname.startsWith(`${basePath}/`))return null;
      key=image.pathname.slice(basePath.length).replace(/^\/+/, '');
      key=decodeURIComponent(key);
    }catch{
      return null;
    }
  }
  if(key.includes('\\')||key.includes('..')||key.startsWith('/'))return null;
  return prefixes.some(prefix=>key.startsWith(prefix)&&key.length>prefix.length)?key:null;
}

function productImagePublicUrl(value,{publicUrl,userId,sellerId}={}){
  const key=productImageKey(value,{publicUrl,userId,sellerId});
  return key&&publicUrl?`${String(publicUrl).replace(/\/$/,'')}/${key}`:value;
}

module.exports={isOwnedR2ProductImage,productImageKey,productImagePublicUrl};
