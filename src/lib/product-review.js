function sellerCanSubmitProductForReview(status){
  return status==='PENDING'||status==='APPROVED';
}

module.exports={sellerCanSubmitProductForReview};
