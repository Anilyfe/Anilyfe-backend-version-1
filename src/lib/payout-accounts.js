const { decryptSellerPii } = require('./seller-pii');

function legacyLast4(account) {
  if (account.last4 && /^\d{4}$/.test(String(account.last4))) return String(account.last4);
  const stored = String(account.accountNumber || '');
  if (/^\D*\d{4}$/.test(stored)) return stored.slice(-4);
  const plain = decryptSellerPii(stored);
  return /^\d{10}$/.test(plain) ? plain.slice(-4) : '';
}

function normalizePayoutAccounts(value) {
  if (!value || typeof value !== 'object') return { accounts: [], defaultAccountId: null, payoutsPausedUntil: null };
  const rawAccounts = Array.isArray(value.accounts)
    ? value.accounts
    : value.bankCode || value.recipientCode
      ? [{ ...value, id: value.id || 'legacy-default', last4: legacyLast4(value) }]
      : [];
  const accounts = rawAccounts.filter(account => account && typeof account === 'object').map(account => ({
    id: String(account.id || ''),
    bankName: String(account.bankName || ''),
    bankCode: String(account.bankCode || ''),
    accountName: String(account.accountName || ''),
    last4: /^\d{4}$/.test(String(account.last4 || '')) ? String(account.last4) : legacyLast4(account),
    recipientCode: String(account.recipientCode || ''),
    verified: account.verified === true,
    nameReviewRequired: account.nameReviewRequired === true,
    createdAt: account.createdAt || null
  })).filter(account => account.id && account.bankCode && account.recipientCode);
  const selectedDefault = accounts.find(account => account.id === value.defaultAccountId);
  return {
    accounts,
    defaultAccountId: selectedDefault?.id || accounts[0]?.id || null,
    payoutsPausedUntil: value.payoutsPausedUntil || null
  };
}

function publicPayoutAccounts(value) {
  const normalized = normalizePayoutAccounts(value);
  const accounts = normalized.accounts.map(({ recipientCode, ...account }) => ({
    ...account,
    isDefault: account.id === normalized.defaultAccountId
  }));
  return {
    accounts,
    bankAccount: accounts.find(account => account.isDefault) || null,
    payoutsPausedUntil: normalized.payoutsPausedUntil
  };
}

async function migrateLegacyPayoutAccounts(db,sellerId) {
  return db.$transaction(async tx=>{
    const settings=await tx.sellerSetting.findUnique({where:{sellerId},select:{bankAccount:true}});
    if(!settings?.bankAccount||Array.isArray(settings.bankAccount.accounts))return normalizePayoutAccounts(settings?.bankAccount);
    const normalized=normalizePayoutAccounts(settings.bankAccount);
    await tx.sellerSetting.update({where:{sellerId},data:{bankAccount:normalized}});
    await tx.auditLog.create({data:{action:'PAYOUT_ACCOUNT_DATA_MINIMIZED',targetType:'Seller',targetId:sellerId,metadata:{accountCount:normalized.accounts.length}}});
    return normalized;
  },{isolationLevel:'Serializable'});
}

module.exports = { normalizePayoutAccounts, publicPayoutAccounts, migrateLegacyPayoutAccounts };
