const express=require('express'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler}=require('../lib/http'); const {optionalAuth}=require('../middleware/auth');
const router=express.Router();
router.get('/categories',asyncHandler(async(req,res)=>{
  const categories=await prisma.category.findMany({where:{active:true},orderBy:{name:'asc'},select:{id:true,name:true,slug:true}});
  return ok(res,categories);
}));
router.get('/announcements',optionalAuth,asyncHandler(async(req,res)=>{
  const now=new Date();
  const visitorKey=String(req.query.visitorKey||'').slice(0,128)||null;
  const role=req.user?.role;
  const audience=role==='SELLER'?['ALL','SELLER']:role==='ADMIN'||role==='SUPER_ADMIN'?['ALL','ADMIN']:role?['ALL','BUYER']:['ALL','BUYER'];
  const identity=role?{userId:req.user.id}:{visitorKey:visitorKey||undefined};
  const rows=await prisma.announcement.findMany({
    where:{active:true,AND:[{OR:audience.map(segment=>({targetAudience:{equals:segment}})).concat(audience.map(segment=>({targetAudience:{contains:segment}})))},{OR:[{activeFrom:null},{activeFrom:{lte:now}}]},{OR:[{activeUntil:null},{activeUntil:{gte:now}}]}]},
    include:{
      dismissals:{where:identity,orderBy:{dismissedAt:'desc'},take:1},
      views:{where:identity,orderBy:{viewedAt:'desc'},take:1}
    },
    orderBy:{createdAt:'desc'}
  });
  const eligible=rows.filter(a=>{
    if(a.frequency==='EVERY_LOGIN') return true;
    if(a.frequency==='ONCE'&&a.dismissals.length) return false;
    if(a.frequency==='CUSTOM_INTERVAL'&&a.views.length){
      const intervalSeconds=Math.max(1,Number(a.customIntervalSeconds||Number(a.customIntervalHours||24)*3600));
      const latest=new Date(a.views[0].viewedAt).getTime();
      if(Date.now()-latest<intervalSeconds*1000) return false;
    }
    return true;
  }).map(({dismissals,views,...a})=>a);
  return ok(res,eligible);
}));
router.post('/announcements/:id/view',optionalAuth,asyncHandler(async(req,res)=>{
  const {id}=req.params; const announcement=await prisma.announcement.findUnique({where:{id}});
  if(!announcement)return fail(res,404,'ANNOUNCEMENT_NOT_FOUND','Announcement not found.');
  const visitorKey=String(req.body?.visitorKey||'').slice(0,128)||null;
  await prisma.announcementView.create({data:{announcementId:id,userId:req.user?.id||null,visitorKey}});
  return ok(res,{recorded:true});
}));
router.post('/announcements/:id/click',optionalAuth,asyncHandler(async(req,res)=>{
  const {id}=req.params; const announcement=await prisma.announcement.findUnique({where:{id}});
  if(!announcement)return fail(res,404,'ANNOUNCEMENT_NOT_FOUND','Announcement not found.');
  const visitorKey=String(req.body?.visitorKey||'').slice(0,128)||null;
  await prisma.announcementClick.create({data:{announcementId:id,userId:req.user?.id||null,visitorKey}});
  return ok(res,{recorded:true});
}));
router.post('/announcements/:id/dismiss',optionalAuth,asyncHandler(async(req,res)=>{
  const {id}=req.params; const announcement=await prisma.announcement.findUnique({where:{id}});
  if(!announcement)return fail(res,404,'ANNOUNCEMENT_NOT_FOUND','Announcement not found.');
  const visitorKey=String(req.body?.visitorKey||'').slice(0,128)||null;
  if(req.user){
    const existing=await prisma.announcementDismissal.findFirst({where:{announcementId:id,userId:req.user.id}});
    if(existing)await prisma.announcementDismissal.update({where:{id:existing.id},data:{dismissedAt:new Date()}});
    else await prisma.announcementDismissal.create({data:{announcementId:id,userId:req.user.id}});
  }else if(visitorKey){
    const existing=await prisma.announcementDismissal.findFirst({where:{announcementId:id,userId:null,visitorKey}});
    if(existing)await prisma.announcementDismissal.update({where:{id:existing.id},data:{dismissedAt:new Date()}});
    else await prisma.announcementDismissal.create({data:{announcementId:id,userId:null,visitorKey}});
  }
  return ok(res,{dismissed:true});
}));
router.get('/buyer/:id/profile',optionalAuth,asyncHandler(async(req,res)=>{
  if(!req.user||!['SELLER','ADMIN','SUPER_ADMIN'].includes(req.user.role))return fail(res,403,'FORBIDDEN','Buyer profiles are available only to approved sellers and administrators.');
  const user=await prisma.user.findUnique({where:{id:req.params.id},select:{id:true,firstName:true,lastName:true,country:true,state:true,city:true,profileImageUrl:true,favoriteAnime:true,createdAt:true}});
  if(!user)return fail(res,404,'BUYER_NOT_FOUND','Buyer not found.');
  const orderCount=await prisma.order.count({where:{buyerId:user.id,paymentStatus:'PAID'}});
  const seller= req.user.role==='SELLER'?await prisma.seller.findUnique({where:{userId:req.user.id}}):null;
  const sellerFeedback=seller?await prisma.buyerReview.findMany({where:{buyerId:user.id,sellerId:seller.id},orderBy:{createdAt:'desc'}}):[];
  const canRevealBuyerReviews=Boolean(seller&&sellerFeedback.length)||['ADMIN','SUPER_ADMIN'].includes(req.user.role);
  const reviews=canRevealBuyerReviews?await prisma.review.findMany({where:{buyerId:user.id},include:{product:{select:{id:true,name:true,imageUrl:true}}},orderBy:{createdAt:'desc'},take:20}):[];
  return ok(res,{id:user.id,name:`${user.firstName||''} ${user.lastName||''}`.trim(),country:user.country||null,state:user.state||null,city:user.city||null,favouriteAnime:user.favoriteAnime||null,profileImageUrl:user.profileImageUrl||null,totalOrders:orderCount,reviews:reviews.map(review=>({id:review.id,rating:review.rating,title:review.title,body:review.body,createdAt:review.createdAt,product:review.product})),sellerFeedback:canRevealBuyerReviews?sellerFeedback:[]});
}));
router.get('/settings',asyncHandler(async(req,res)=>{const rows=await prisma.marketplaceSetting.findMany();const obj={};rows.forEach(x=>obj[x.key]=x.value);return ok(res,obj)}));
module.exports=router;
