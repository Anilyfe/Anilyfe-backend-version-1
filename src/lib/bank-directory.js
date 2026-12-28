const MAX_BANK_DIRECTORY_PAGES=50;

function hasNextBankPage(meta,receivedCount,page,perPage){
  if(meta&&Object.prototype.hasOwnProperty.call(meta,'next'))return Boolean(meta.next);
  const totalPages=Number(meta?.totalPages||meta?.total_pages||meta?.page_count);
  if(Number.isInteger(totalPages)&&totalPages>0)return page<totalPages;
  const total=Number(meta?.total);
  if(Number.isFinite(total)&&total>0)return page*perPage<total;
  return receivedCount>=perPage;
}

module.exports={MAX_BANK_DIRECTORY_PAGES,hasNextBankPage};
