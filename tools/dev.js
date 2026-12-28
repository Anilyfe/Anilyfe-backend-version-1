const {spawn}=require('child_process');
const path=require('path');
const root=path.resolve(__dirname,'..');

function run(command,args,cwd){
  const child=spawn(command,args,{cwd,stdio:'inherit',shell:true,env:process.env});
  child.on('exit',code=>process.exitCode=code||process.exitCode);
  return child;
}

const backend=run('npm',['run','dev:watch'],path.join(root,'backend','anilyfe_backend_build'));
const frontend=run('npx',['--yes','serve','--single','.','-l','8080'],path.join(root,'frontend'));
function stop(){backend.kill();frontend.kill();process.exit();}
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
