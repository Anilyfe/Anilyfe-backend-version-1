async function notifyProductSubmission(notify,notification,requestId){
  try{
    await notify(notification);
    return true;
  }catch(error){
    console.error(JSON.stringify({
      event:'PRODUCT_REVIEW_NOTIFICATION_FAILED',
      requestId:requestId||null,
      errorCode:error?.code||null,
      errorName:error?.name||'Error'
    }));
    return false;
  }
}

module.exports={notifyProductSubmission};
