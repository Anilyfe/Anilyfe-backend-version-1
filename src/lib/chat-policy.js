const PUBLIC_PRODUCT_STATUSES = ['PUBLISHED', 'APPROVED', 'OUT_OF_STOCK'];

function canStartProductInquiry(role, product, seller) {
  return role === 'BUYER'
    && Boolean(product)
    && Boolean(seller)
    && seller.status === 'APPROVED'
    && product.sellerId === seller.id
    && PUBLIC_PRODUCT_STATUSES.includes(product.status);
}

function canSendChatMessage(isBuyer,isSeller) {
  return isBuyer === true || isSeller === true;
}

module.exports = { PUBLIC_PRODUCT_STATUSES, canStartProductInquiry, canSendChatMessage };
