function dispatchOrderNotifications(notify,notifications,requestId,logError=message=>console.error(message)){
  for(const notification of notifications){
    Promise.resolve().then(()=>notify(notification)).catch(error=>{
      logError(JSON.stringify({
        event:'ORDER_NOTIFICATION_FAILED',
        requestId:requestId||null,
        errorCode:error?.code||null,
        errorName:error?.name||'Error',
        error:error?.message||String(error)
      }));
    });
  }
}

module.exports={dispatchOrderNotifications};
