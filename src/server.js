require('dotenv').config();
const {validateEnvironment}=require('./config/env');
validateEnvironment(process.env);
const app=require('./app');const prisma=require('./lib/prisma');const port=Number(process.env.PORT||4000);
const {startMaintenanceJobs}=require('./lib/maintenance');
const server=app.listen(port,()=>console.log(`ANILyfe API listening on http://localhost:${port}`));
const memoryWarningBytes=Math.max(128,Number(process.env.MEMORY_WARNING_MB)||512)*1024*1024;
const memoryMonitor=setInterval(()=>{
  const memory=process.memoryUsage();
  if(memory.rss>=memoryWarningBytes)console.warn(JSON.stringify({event:'HIGH_MEMORY_USAGE',rssMiB:Math.round(memory.rss/1024/1024),heapUsedMiB:Math.round(memory.heapUsed/1024/1024),requestId:null}));
},60*1000);
memoryMonitor.unref();
process.on('unhandledRejection',reason=>{
  console.error(JSON.stringify({event:'UNHANDLED_REJECTION',error:reason?.stack||String(reason)}));
});
process.on('uncaughtException',error=>{
  console.error(JSON.stringify({event:'UNCAUGHT_EXCEPTION',error:error?.stack||String(error)}));
  process.exitCode=1;
  clearInterval(memoryMonitor);
  server.close(()=>prisma.$disconnect().finally(()=>process.exit(1)));
  const shutdownTimeout=setTimeout(()=>process.exit(1),10*1000);
  shutdownTimeout.unref();
});
if(process.env.MAINTENANCE_JOBS_ENABLED==='true'){
  startMaintenanceJobs({intervalMinutes:Number(process.env.MAINTENANCE_JOB_INTERVAL_MINUTES||10)});
  console.log('Maintenance jobs enabled.');
}
async function shutdown(){clearInterval(memoryMonitor);await prisma.$disconnect();server.close(()=>process.exit(0))}process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
