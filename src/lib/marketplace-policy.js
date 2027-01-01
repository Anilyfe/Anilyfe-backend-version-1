const DEFAULT_DAILY_PRODUCT_LIMIT=5;
const DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD=100000;
const DEFAULT_PROHIBITED_PRODUCT_TERMS=[
  'weapon',
  'weapons',
  'concealed blade',
  'concealed blades',
  'disguised weapon',
  'disguised weapons',
  'dangerous product',
  'dangerous products'
];
const DEFAULT_DELIVERY_OPTIONS=['localDelivery','nationwideDelivery','pickupAvailable'];
const LEGACY_PRODUCT_CATEGORY_ALIASES={
  'figures & collectibles':'Figures',
  'clothing & apparel':'Apparel',
  cosplay:'Apparel'
};
const POLICY_SETTING_KEYS=[
  'dailyProductLimit',
  'largePayoutApprovalThreshold',
  'prohibitedProductTerms',
  'deliveryOptions'
];

function normalizeTerms(value){
  const terms=Array.isArray(value)?value:String(value||'').split(/[\n,]/);
  return [...new Set(terms.map(term=>String(term).trim().toLowerCase()).filter(Boolean))];
}

function findProhibitedProductTerms(product,terms=DEFAULT_PROHIBITED_PRODUCT_TERMS){
  const text=[product?.name,product?.brand,product?.categoryName,product?.category,product?.subcategory,product?.shortDescription,product?.description]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return normalizeTerms(terms).filter(term=>{
    const escaped=term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,'\\s+');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`,'i').test(text);
  });
}

function validDailyProductLimit(value){
  const limit=Number(value);
  return Number.isInteger(limit)&&limit>=1&&limit<=100?limit:DEFAULT_DAILY_PRODUCT_LIMIT;
}

function validLargePayoutThreshold(value){
  const threshold=Number(value);
  return Number.isFinite(threshold)&&threshold>=0?threshold:DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD;
}

function validDeliveryOptions(value){
  if(!Array.isArray(value))return DEFAULT_DELIVERY_OPTIONS;
  return [...new Set(value.filter(option=>DEFAULT_DELIVERY_OPTIONS.includes(option)))];
}

function resolveActiveCategoryName(value,categories=[]){
  const requested=String(value||'').trim();
  if(!requested)return null;
  const alias=LEGACY_PRODUCT_CATEGORY_ALIASES[requested.toLowerCase()];
  const name=alias||requested;
  return categories.find(category=>category.name.toLowerCase()===name.toLowerCase())?.name||null;
}

async function readMarketplacePolicy(db){
  const rows=await db.marketplaceSetting.findMany({where:{key:{in:POLICY_SETTING_KEYS}}});
  const settings=Object.fromEntries(rows.map(row=>[row.key,row.value]));
  const categories=await db.category.findMany({where:{active:true},orderBy:{name:'asc'},select:{id:true,name:true,slug:true}});
  return {
    dailyProductLimit:validDailyProductLimit(settings.dailyProductLimit),
    largePayoutApprovalThreshold:validLargePayoutThreshold(settings.largePayoutApprovalThreshold),
    prohibitedProductTerms:normalizeTerms(settings.prohibitedProductTerms??DEFAULT_PROHIBITED_PRODUCT_TERMS),
    deliveryOptions:validDeliveryOptions(settings.deliveryOptions),
    categories
  };
}

async function readDeliveryOptions(db){
  const setting=await db.marketplaceSetting.findUnique({where:{key:'deliveryOptions'},select:{value:true}});
  return validDeliveryOptions(setting?.value);
}

module.exports={
  DEFAULT_DAILY_PRODUCT_LIMIT,
  DEFAULT_LARGE_PAYOUT_APPROVAL_THRESHOLD,
  DEFAULT_PROHIBITED_PRODUCT_TERMS,
  DEFAULT_DELIVERY_OPTIONS,
  normalizeTerms,
  findProhibitedProductTerms,
  validDailyProductLimit,
  validLargePayoutThreshold,
  validDeliveryOptions,
  resolveActiveCategoryName,
  readDeliveryOptions,
  readMarketplacePolicy
};
