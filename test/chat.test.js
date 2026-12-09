const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const jwt=require('jsonwebtoken');

process.env.JWT_SECRET=process.env.JWT_SECRET||'product-enquiry-test-secret-with-enough-entropy';
const prisma=require('../src/lib/prisma');
const chat=require('../src/routes/chat');

test('buyers can start product enquiries and sellers can reply but not start conversations',async t=>{
  const conversation={id:'conversation-1',buyerId:'buyer-1',sellerId:'store-1',sellerUserId:'seller-1',buyerUnread:0,sellerUnread:0};
  const product={id:'product-1',name:'Anime figure',slug:'anime-figure',status:'PUBLISHED',sellerId:'store-1',seller:{id:'store-1',slug:'anime-store',userId:'seller-1',businessName:'Anime Store',status:'APPROVED'}};
  const users={
    'buyer-1':{id:'buyer-1',role:'BUYER',authVersion:0,status:'ACTIVE'},
    'seller-1':{id:'seller-1',role:'SELLER',authVersion:0,status:'ACTIVE'}
  };
  const messages=[];
  const updates=[];
  const notifications=[];
  let enquirySelector;
  const originals=[
    [prisma.user,'findUnique',prisma.user.findUnique],
    [prisma.product,'findFirst',prisma.product.findFirst],
    [prisma.conversation,'upsert',prisma.conversation.upsert],
    [prisma.conversation,'findUnique',prisma.conversation.findUnique],
    [prisma.conversation,'update',prisma.conversation.update],
    [prisma.chatMessage,'create',prisma.chatMessage.create],
    [prisma.notification,'create',prisma.notification.create],
    [prisma,'$transaction',prisma.$transaction]
  ];
  t.after(()=>{
    for(const [object,key,value] of originals)object[key]=value;
  });

  prisma.user.findUnique=async({where})=>users[where.id]||null;
  prisma.product.findFirst=async()=>product;
  prisma.conversation.upsert=async input=>{enquirySelector=input.where;return conversation;};
  prisma.conversation.findUnique=async()=>conversation;
  prisma.conversation.update=async({data})=>{updates.push(data);return conversation;};
  prisma.chatMessage.create=async({data})=>{messages.push(data);return {id:`message-${messages.length}`,...data};};
  prisma.notification.create=async({data})=>{notifications.push(data);return {id:`notification-${notifications.length}`};};
  prisma.$transaction=async callback=>callback(prisma);

  const app=express();
  app.use(express.json());
  app.use('/api/chat',chat);
  const server=app.listen(0);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await new Promise(resolve=>server.once('listening',resolve));
  const baseUrl=`http://127.0.0.1:${server.address().port}/api/chat`;
  const tokenFor=id=>jwt.sign({sub:id,ver:0},process.env.JWT_SECRET);

  const enquiry=await fetch(baseUrl,{
    method:'POST',
    headers:{authorization:`Bearer ${tokenFor('buyer-1')}`,'content-type':'application/json'},
    body:JSON.stringify({productId:product.id,body:'Is this figure still available?'})
  });
  const enquiryBody=await enquiry.json();
  assert.equal(enquiry.status,201);
  const selector=enquirySelector.buyerId_sellerId_productId;
  assert.equal(selector.buyerId,'buyer-1');
  assert.equal(selector.sellerId,'store-1');
  assert.equal(selector.productId,'product-1');
  assert.equal(messages[0].senderType,'BUYER');

  const sellerEnquiry=await fetch(baseUrl,{
    method:'POST',
    headers:{authorization:`Bearer ${tokenFor('seller-1')}`,'content-type':'application/json'},
    body:JSON.stringify({productId:product.id,body:'Can I ask about this listing?'})
  });
  assert.equal(sellerEnquiry.status,403);
  assert.equal(messages.length,1);

  const sellerReply=await fetch(`${baseUrl}/threads/${conversation.id}/messages`,{
    method:'POST',
    headers:{authorization:`Bearer ${tokenFor('seller-1')}`,'content-type':'application/json'},
    body:JSON.stringify({body:'Thanks for your enquiry.'})
  });
  const replyBody=await sellerReply.json();
  assert.equal(sellerReply.status,201);
  assert.equal(messages.length,2);
  assert.equal(messages[1].senderType,'SELLER');
  assert.deepEqual(updates[1].buyerUnread,{increment:1});
  assert.equal(notifications[1].userId,'buyer-1');
  assert.equal(enquiryBody.data.conversationId,conversation.id);
  assert.equal(replyBody.data.message.senderType,'SELLER');
});
