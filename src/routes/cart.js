const express=require('express'); const prisma=require('../lib/prisma'); const {ok,fail,asyncHandler,decimal}=require('../lib/http'); const {requireAuth}=require('../middleware/auth');
const router=express.Router();
async function getCart(userId){
  const cart=await prisma.cart.findUnique({where:{userId},include:{items:{include:{product:{include:{images:true,seller:true}},variant:true}}}});
  if(!cart)return null;
  return {...cart,items:cart.items.map(item=>{
    const availableQuantity=Math.max(0,Number(item.variant?.stock||0)-Number(item.variant?.reserved||0));
    const productApproved=['PUBLISHED','APPROVED'].includes(item.product.status);
    const sellerActive=item.product.seller.status==='APPROVED';
    const inStock=availableQuantity>=item.quantity;
    return {...item,available:productApproved&&sellerActive&&inStock,availableQuantity,unavailableReason:!productApproved?'This product is no longer approved.':!sellerActive?'This seller is not currently active.':!inStock?'There is not enough stock for this quantity.':null};
  })};
}
router.get('/',requireAuth,asyncHandler(async(req,res)=>{const c=await getCart(req.user.id); return ok(res,c||{items:[],currency:'NGN'})}));
router.post('/items',requireAuth,asyncHandler(async(req,res)=>{const {productId,variantId,quantity}=req.body||{}; const q=Number(quantity||1); if(!productId||q<1)return fail(res,400,'VALIDATION_ERROR','Product and quantity are required.'); const p=await prisma.product.findUnique({where:{id:productId},include:{variants:true,seller:true}}); if(!p||!['PUBLISHED','APPROVED','OUT_OF_STOCK'].includes(p.status)||p.seller.status!=='APPROVED')return fail(res,404,'PRODUCT_NOT_AVAILABLE','Product is not available.'); const v=variantId?p.variants.find(x=>x.id===variantId):p.variants[0]; if(!v)return fail(res,400,'VARIANT_REQUIRED','A valid product variant is required.'); if(v.stock-v.reserved<q)return fail(res,409,'INSUFFICIENT_STOCK','Not enough stock available.'); const unit=Number(v.price||p.salePrice); const c=await prisma.cart.upsert({where:{userId:req.user.id},create:{userId:req.user.id},update:{}}); const item=await prisma.cartItem.upsert({where:{cartId_productId_variantId:{cartId:c.id,productId,variantId:v.id}},create:{cartId:c.id,productId,variantId:v.id,quantity:q,unitPrice:unit},update:{quantity:{increment:q},unitPrice:unit}}); return ok(res,item,201)}));
router.patch('/items/:id',requireAuth,asyncHandler(async(req,res)=>{const item=await prisma.cartItem.findUnique({where:{id:req.params.id},include:{cart:true}}); if(!item||item.cart.userId!==req.user.id)return fail(res,404,'CART_ITEM_NOT_FOUND','Cart item not found.'); const q=Number(req.body.quantity); if(q<1){await prisma.cartItem.delete({where:{id:item.id}});return ok(res,{deleted:true})} const v=item.variantId?await prisma.productVariant.findUnique({where:{id:item.variantId}}):null;if(v&&q>v.stock-v.reserved)return fail(res,409,'INSUFFICIENT_STOCK','Not enough stock available.');return ok(res,await prisma.cartItem.update({where:{id:item.id},data:{quantity:q}}))}));
router.delete('/items/:id',requireAuth,asyncHandler(async(req,res)=>{const item=await prisma.cartItem.findUnique({where:{id:req.params.id},include:{cart:true}});if(!item||item.cart.userId!==req.user.id)return fail(res,404,'CART_ITEM_NOT_FOUND','Cart item not found.');await prisma.cartItem.delete({where:{id:item.id}});return ok(res,{deleted:true})}));
router.delete('/',requireAuth,asyncHandler(async(req,res)=>{const c=await prisma.cart.findUnique({where:{userId:req.user.id}});if(c)await prisma.cartItem.deleteMany({where:{cartId:c.id}});return ok(res,{cleared:true})}));
module.exports=router;
