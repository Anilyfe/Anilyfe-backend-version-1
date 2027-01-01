const {fail}=require('../lib/http');
function notFound(req,res){fail(res,404,'NOT_FOUND','API route not found.',{method:req.method,path:req.originalUrl||req.path})}
function errorHandler(err,req,res,next){
  /* Headers already flushed by a streaming/partial response: hand back to Express so it can close
     the connection instead of writing a second status onto an outgoing reply. */
  if(res.headersSent) return next(err);
  /* A blocked origin is a client or configuration condition with its own diagnostic logged where the
     decision is made, not a server fault, so it gets no stack trace per request. */
  if(err.message!=='CORS origin not allowed') console.error(JSON.stringify({requestId:req.requestId||null,error:err.message,stack:process.env.NODE_ENV==='production'?undefined:err.stack}));
  if(err.code==='P2002') return fail(res,409,'DUPLICATE','A record with the same unique value already exists.');
  if(err.code==='P2025') return fail(res,404,'NOT_FOUND','Requested record was not found.');
  if(err.code==='P2003') return fail(res,409,'REFERENCE_CONFLICT','This record cannot be changed because it is still in use.');
  /* A table or column the code expects is absent: the pending migration has not been applied. Say so
     instead of a bare 500, which reads as a crash to whoever is testing the feature. */
  if(err.code==='P2022') return fail(res,503,'SCHEMA_NOT_MIGRATED',process.env.NODE_ENV==='production'?'This feature needs a database change that has not been applied yet.':'Database schema is behind the code: '+(Array.isArray(err.meta&&err.meta.target)?(err.meta.target||[]).join(', '):String(err.meta&&err.meta.target||'unknown')));
  if(err.code==='APPLICATION_ALREADY_REVIEWED') return fail(res,409,err.code,err.message);
  if(err.code==='PAYMENT_NOT_PENDING'||err.code==='ORDER_PAYMENT_STATE_CONFLICT') return fail(res,409,err.code,err.message);
  if(err.code==='SELLER_PII_KEY_MISSING') return fail(res,503,'SELLER_APPLICATION_STORAGE_UNAVAILABLE','Seller application storage is not configured. Contact marketplace support.');
  if(err.code==='SELLER_APPLICATION_INCOMPLETE'||err.code==='FOUNDING_SELLER_LIMIT_REACHED') return fail(res,409,err.code,err.message);
  if(err.code==='AMOUNT_MISMATCH') return fail(res,400,'AMOUNT_MISMATCH','Payment amount could not be verified.');
  if(err.code==='SHIPPING_UNAVAILABLE') return fail(res,400,'SHIPPING_UNAVAILABLE',err.message);
  if(err.name==='ZodError') return fail(res,400,'VALIDATION_ERROR','Request validation failed.',err.issues);
  /* A query the generated client cannot compile (unknown argument, bad select) is a request-shape
     fault, not a server fault: return it loudly instead of a 500 the SPA renders as a hang. */
  if(err.name==='PrismaClientValidationError') return fail(res,400,'VALIDATION_ERROR',process.env.NODE_ENV==='production'?'The request did not match the data model.':'Prisma request rejected: '+String(err.message||'').split('\n')[0]);
  if(err.name==='MulterError') return fail(res,400,'UPLOAD_ERROR',err.code==='LIMIT_FILE_SIZE'?'The uploaded file is too large.':'The uploaded file could not be processed.');
  if(err.message==='CORS origin not allowed') return fail(res,403,'CORS_BLOCKED','This origin is not allowed to access the API.');
  if(err instanceof SyntaxError && 'body' in err) return fail(res,400,'INVALID_JSON','Request body must contain valid JSON.');
  if(process.env.NODE_ENV==='production')return fail(res,500,'SERVER_ERROR','An internal server error occurred. We have logged this request.',{requestId:req.requestId||null});
  return fail(res,500,'SERVER_ERROR',err&&err.message||'An internal server error occurred.',{requestId:req.requestId||null});
}
module.exports={notFound,errorHandler}
