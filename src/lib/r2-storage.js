const {S3Client,HeadObjectCommand}=require('@aws-sdk/client-s3');

function r2Config(env=process.env){
  const {R2_ACCOUNT_ID,R2_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY,R2_BUCKET,R2_PUBLIC_URL}=env;
  if(!R2_ACCOUNT_ID||!R2_ACCESS_KEY_ID||!R2_SECRET_ACCESS_KEY||!R2_BUCKET||!R2_PUBLIC_URL)return null;
  return {
    R2_ACCOUNT_ID,R2_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY,R2_BUCKET,
    R2_PUBLIC_URL:R2_PUBLIC_URL.replace(/\/$/,'')
  };
}

function r2Client(config){
  return new S3Client({
    region:'auto',
    endpoint:`https://${config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials:{accessKeyId:config.R2_ACCESS_KEY_ID,secretAccessKey:config.R2_SECRET_ACCESS_KEY}
  });
}

async function r2ObjectExists(config,key,client){
  const ownsClient=!client;
  const activeClient=client||r2Client(config);
  try{
    await activeClient.send(new HeadObjectCommand({Bucket:config.R2_BUCKET,Key:key}));
    return true;
  }catch(error){
    if(error.name==='NotFound'||error.$metadata?.httpStatusCode===404)return false;
    throw error;
  }finally{
    if(ownsClient)activeClient.destroy();
  }
}

module.exports={r2Config,r2Client,r2ObjectExists};
