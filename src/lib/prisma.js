const { PrismaClient } = require('@prisma/client');
function pooledDatabaseUrl(value){
  const parsed=new URL(value);
  if(parsed.hostname.endsWith('.neon.tech')&&parsed.hostname.includes('-pooler.')){
    parsed.searchParams.set('connection_limit','5');
  }
  return parsed.toString();
}
const databaseUrl=process.env.DATABASE_URL;
const prisma=new PrismaClient(databaseUrl?{datasources:{db:{url:pooledDatabaseUrl(databaseUrl)}}}:{});
module.exports = prisma;
