const express=require('express'); const {z}=require('zod'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler,decimal}=require('../lib/http'); const {requireAuth,requireRole}=require('../middleware/auth'); const {audit}=require('../lib/audit'); const {notify}=require('../lib/notifications');
const {minimumPrice,validatePrice}=require('../lib/product-rules');
const {isOwnedR2ProductImage}=require('../lib/product-image-policy');
const router=express.Router();
function publicWhere(){return {status:{in:['PUBLISHED','APPROVED','OUT_OF_STOCK']},seller:{status:'APPROVED'}}}
function dto(p){const variants=(p.variants||[]).map(v=>({...v,price:v.price==null?null:decimal(v.price),stock:Number(v.stock||0),reserved:Number(v.reserved||0)}));const stock=variants.reduce((n,v)=>n+v.stock,0);return {...p,price:decimal(p.price),discount:decimal(p.discount),salePrice:decimal(p.salePrice),rating:decimal(p.rating),images:p.images||[],variants,stock,category:p.categoryName||p.category||'',approvalStatus:p.status}}
function productImagesError(res,images,seller,userId){
  if(!Array.isArray(images))return null;
  if(!process.env.R2_PUBLIC_URL)return fail(res,503,'UPLOAD_STORAGE_UNAVAILABLE','Cloudflare R2 image storage is not configured.');
  if(images.some(image=>!isOwnedR2ProductImage(image,{publicUrl:process.env.R2_PUBLIC_URL,userId,sellerId:seller.id}))){
    return fail(res,400,'PRODUCT_IMAGES_MUST_USE_R2','Upload product photos through the seller image uploader. Only images saved to your own R2 storage can be used.');
  }
  return null;
}
router.get('/',asyncHandler(async(req,res)=>{const {search,category,status,sellerId,location,page=1,limit=30}=req.query; const where=req.user?.role==='ADMIN'&&status?{}:publicWhere(); if(sellerId)where.sellerId=String(sellerId); if(category&&category!=='All')where.categoryName=String(category); if(search){where.OR=[{name:{contains:String(search),mode:'insensitive'}},{sku:{contains:String(search),mode:'insensitive'}},{categoryName:{contains:String(search),mode:'insensitive'}}]}; if(req.user?.role==='SELLER'){const s=await prisma.seller.findUnique({where:{userId:req.user.id}}); if(s)where.sellerId=s.id} const skip=(Number(page)-1)*Number(limit); const [rows,total]=await Promise.all([prisma.product.findMany({where,include:{images:{orderBy:{sortOrder:'asc'}},variants:true,seller:true},skip,take:Number(limit),orderBy:{createdAt:'desc'}}),prisma.product.count({where})]); return ok(res,{items:rows.map(dto),page:Number(page),limit:Number(limit),total})}));
router.get('/:idOrSlug',asyncHandler(async(req,res)=>{const key=req.params.idOrSlug; const p=await prisma.product.findFirst({where:{OR:[{id:key},{slug:key}]},include:{images:{orderBy:{sortOrder:'asc'}},variants:true,seller:true}}); if(!p)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.'); const isPublic=['PUBLISHED','APPROVED','OUT_OF_STOCK'].includes(p.status)&&p.seller.status==='APPROVED'; if(!isPublic&&req.user?.role!=='ADMIN'){const s=req.user?.role==='SELLER'?await prisma.seller.findUnique({where:{userId:req.user.id}}):null;if(!s||s.id!==p.sellerId)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.')} return ok(res,dto(p))}));
const productInput=z.object({name:z.string().min(1),productType:z.enum(['PHYSICAL','DIGITAL']).default('PHYSICAL'),brand:z.string().optional(),category:z.string().optional(),subcategory:z.string().optional(),price:z.number().positive(),discount:z.number().min(0).max(100).optional(),shortDescription:z.string().optional(),description:z.string().optional(),images:z.array(z.string()).optional(),colors:z.array(z.string()).optional(),sizes:z.array(z.string()).optional(),variants:z.array(z.object({id:z.string().optional(),color:z.string().optional(),size:z.string().optional(),sku:z.string().min(1),price:z.number().positive().optional(),stock:z.number().int().min(0)})).optional(),dimensions:z.any().optional(),sku:z.string().min(1),shipping:z.object({weightKg:z.number().nonnegative().optional(),fragile:z.boolean().optional(),leadTimeDays:z.number().int().min(0).max(365).optional(),shippingFee:z.number().int().min(0).max(10000000).optional()}).optional(),lowStockThreshold:z.number().int().min(0).optional(),submitForApproval:z.boolean().optional()});
router.post('/',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const d=productInput.parse(req.body);
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!s)return fail(res,404,'SELLER_NOT_FOUND','Seller profile not found.');
  if(!validatePrice(d.productType,d.price,d.discount,d.variants))
    return fail(res,400,'MINIMUM_PRICE_NOT_MET',`Product and variant prices must be at least ₦${minimumPrice(d.productType)} after discounts.`);
  const imageError=productImagesError(res,d.images,s,req.user.id);
  if(imageError)return imageError;
  if(s.status!=='APPROVED'&&d.submitForApproval)
    return fail(res,403,'SELLER_NOT_APPROVED','Your seller account must be approved before submitting products for review. You can save product drafts while your application is pending.');
  if(d.submitForApproval&&(!d.category?.trim()||!d.shortDescription?.trim()))
    return fail(res,400,'PRODUCT_DETAILS_REQUIRED','Add a category and short description before submitting for approval.');

  const slug=(d.name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'')||'product')+'-'+Date.now().toString(36);
  const discount=d.discount||0;
  const salePrice=Math.round(d.price*(1-discount/100));
  const variants=d.variants?.length?d.variants:[{sku:d.sku,price:d.price,stock:0,color:d.colors?.[0]||'Standard',size:d.sizes?.[0]||'Standard'}];
  const stock=variants.reduce((n,v)=>n+v.stock,0);
  if(d.submitForApproval&&(!d.images||!d.images.length))
    return fail(res,400,'IMAGES_REQUIRED','Add at least one product photo before submitting for approval.');
  if(d.submitForApproval&&stock<1)
    return fail(res,400,'STOCK_REQUIRED','Set at least one unit of stock on a product variant before submitting for approval.');

  const p=await prisma.product.create({
    data:{
      sellerId:s.id,name:d.name,slug,productType:d.productType,brand:d.brand,
      categoryName:d.category,subcategory:d.subcategory,price:d.price,discount,salePrice,
      shortDescription:d.shortDescription,description:d.description,dimensions:d.dimensions,
      sku:d.sku,shipping:d.shipping,status:d.submitForApproval?'PENDING_APPROVAL':'DRAFT',
      images:{create:(d.images||[]).map((url,i)=>({url,sortOrder:i}))},
      variants:{create:variants.map(v=>({sku:v.sku,color:v.color,size:v.size,price:v.price,stock:v.stock,available:v.stock>0}))}
    },
    include:{images:true,variants:true,seller:true}
  });
  if(d.submitForApproval){
    await notify({audienceRole:'ADMIN',type:'PRODUCT_SUBMITTED',title:'Product submitted for approval',message:`${p.name} was submitted by ${s.businessName}.`,data:{productId:p.id,sellerId:s.id}});
    await audit(req,'PRODUCT_SUBMITTED','Product',p.id,{sellerId:s.id});
  }
  return ok(res,dto(p),201);
}));
router.patch('/:id',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const id=req.params.id;
  const p=await prisma.product.findUnique({where:{id},include:{variants:true,images:true}});
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  if(!p||!s||p.sellerId!==s.id)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.');
  const d=req.body||{};
  const imageError=productImagesError(res,d.images,s,req.user.id);
  if(imageError)return imageError;
  const sensitive=['name','price','discount','description','images','variants','sku','shipping','dimensions','categoryName','category','subcategory','brand','productType'];
  const changed=sensitive.some(key=>Object.prototype.hasOwnProperty.call(d,key));
  let status=p.status;
  if(changed&&['PUBLISHED','APPROVED','OUT_OF_STOCK'].includes(p.status))status='PENDING_APPROVAL';
  const price=d.price===undefined?Number(p.price):Number(d.price);
  const discount=d.discount===undefined?Number(p.discount):Number(d.discount);
  const variants=d.variants||p.variants;
  const productType=d.productType??p.productType;
  if(!['PHYSICAL','DIGITAL'].includes(productType))
    return fail(res,400,'INVALID_PRODUCT_TYPE','Product type must be PHYSICAL or DIGITAL.');
  if(!validatePrice(productType,price,discount,variants))
    return fail(res,400,'MINIMUM_PRICE_NOT_MET',`Product and variant prices must be at least ₦${minimumPrice(productType)} after discounts.`);

  const data={
    name:d.name??p.name,productType,brand:d.brand??p.brand,
    categoryName:d.category??d.categoryName??p.categoryName,subcategory:d.subcategory??p.subcategory,
    price,discount,salePrice:Math.round(price*(1-discount/100)),
    shortDescription:d.shortDescription??p.shortDescription,description:d.description??p.description,
    dimensions:d.dimensions??p.dimensions,sku:d.sku??p.sku,shipping:d.shipping??p.shipping,status,
    rejectionReason:status==='PENDING_APPROVAL'?null:p.rejectionReason,
    publishedAt:status==='PENDING_APPROVAL'?null:p.publishedAt
  };
  const updated=await prisma.$transaction(async tx=>{
    await tx.productVariant.deleteMany({where:{productId:id}});
    if(Array.isArray(d.images)){
      await tx.productImage.deleteMany({where:{productId:id}});
      await tx.productImage.createMany({data:d.images.map((url,i)=>({productId:id,url,sortOrder:i}))});
    }
    await tx.productVariant.createMany({data:variants.map(v=>({sku:v.sku,color:v.color,size:v.size,price:v.price,stock:Number(v.stock||0),available:Number(v.stock||0)>0}))});
    return tx.product.update({where:{id},data,include:{images:true,variants:true,seller:true}});
  });
  await audit(req,'PRODUCT_UPDATED','Product',id,{approvalReset:status==='PENDING_APPROVAL'});
  return ok(res,dto(updated));
}));
router.post('/:id/submit',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{
  const s=await prisma.seller.findUnique({where:{userId:req.user.id}});
  const p=await prisma.product.findUnique({where:{id:req.params.id},include:{images:true,variants:true}});
  if(!p||!s||p.sellerId!==s.id)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.');
  if(s.status!=='APPROVED')return fail(res,403,'SELLER_NOT_APPROVED','Your seller account must be approved before submitting products.');
  if(!p.images.length)return fail(res,400,'IMAGES_REQUIRED','Add at least one product photo before submitting for approval.');
  const imageError=productImagesError(res,p.images.map(image=>image.url),s,req.user.id);
  if(imageError)return imageError;
  if(!p.categoryName||!p.shortDescription)return fail(res,400,'PRODUCT_DETAILS_REQUIRED','Add a category and short description before submitting for approval.');
  if(!p.variants.some(variant=>variant.stock>0))return fail(res,400,'STOCK_REQUIRED','Set at least one unit of stock on a product variant before submitting for approval.');
  const u=await prisma.product.update({where:{id:p.id},data:{status:'PENDING_APPROVAL',rejectionReason:null,rejectedAt:null,publishedAt:null},include:{images:true,variants:true,seller:true}});
  await notify({audienceRole:'ADMIN',type:'PRODUCT_SUBMITTED',title:'Product resubmitted',message:`${p.name} is awaiting approval.`,data:{productId:p.id}});
  await audit(req,'PRODUCT_RESUBMITTED','Product',p.id,{});
  return ok(res,dto(u));
}));
router.post('/:id/archive',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{const s=await prisma.seller.findUnique({where:{userId:req.user.id}}); const p=await prisma.product.findUnique({where:{id:req.params.id}}); if(!p||!s||p.sellerId!==s.id)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.'); return ok(res,dto(await prisma.product.update({where:{id:p.id},data:{status:'ARCHIVED'}}))) }));
router.delete('/:id',requireAuth,requireRole('SELLER'),asyncHandler(async(req,res)=>{const s=await prisma.seller.findUnique({where:{userId:req.user.id}}); const p=await prisma.product.findUnique({where:{id:req.params.id}}); if(!p||!s||p.sellerId!==s.id)return fail(res,404,'PRODUCT_NOT_FOUND','Product not found.'); await prisma.product.delete({where:{id:p.id}}); return ok(res,{deleted:true})}));
module.exports=router;
