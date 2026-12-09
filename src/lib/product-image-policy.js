function isOwnedR2ProductImage(value,{publicUrl,userId,sellerId}={}){
  if(typeof value!=='string'||!publicUrl||!userId||!sellerId)return false;
  try{
    const base=new URL(publicUrl);
    const image=new URL(value);
    if(image.origin!==base.origin||image.search||image.hash)return false;
    const basePath=base.pathname.replace(/\/+$/,'');
    if(basePath&&!image.pathname.startsWith(`${basePath}/`))return false;
    const key=image.pathname.slice(basePath.length).replace(/^\/+/,'');
    return [`uploads/seller/${userId}/`,`products/${sellerId}/`]
      .some(prefix=>key.startsWith(prefix)&&key.length>prefix.length);
  }catch{
    return false;
  }
}

module.exports={isOwnedR2ProductImage};
