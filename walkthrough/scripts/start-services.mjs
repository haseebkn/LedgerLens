import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {writeFileSync} from 'node:fs';
const root=resolve(import.meta.dirname,'../..');
const revised=process.argv.includes('--revised');
const demo=resolve(root,revised?'.demo/walkthrough-revised':'.demo/walkthrough');
const token=randomBytes(24).toString('hex');
const children=[];
function start(label,executable,args,cwd,extra={}) {
  const child=spawn(executable,args,{cwd,env:{...process.env,...extra},windowsHide:true,stdio:['ignore','pipe','pipe']});
  children.push(child);
  for (const stream of [child.stdout,child.stderr]) stream.on('data',data=>process.stdout.write(`[${label}] ${data}`));
  child.on('exit',code=>console.log(`${label} exited ${code}`));
  return child.pid;
}
const retrieval=start('retrieval',resolve(root,'.demo/walkthrough/runtime/Scripts/python.exe'),['-u','-m','uvicorn','vector_prep.retrieval_service:app','--host','127.0.0.1','--port','18100'],demo,{
  PYTHONPATH:root,ANONYMIZED_TELEMETRY:'False',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',TOKENIZERS_PARALLELISM:'false',OMP_NUM_THREADS:'2',RETRIEVAL_SERVICE_TOKEN:token,
});
const agent=start('agent',process.execPath,['--env-file-if-exists=.env','dist/index.js'],resolve(root,'agent'),{
  HOST:'127.0.0.1',PORT:'18787',DUCKDB_PATH:resolve(demo,'financial_engine.db'),RAW_DATA_ROOT:resolve(demo,'raw'),
  RETRIEVAL_SERVICE_URL:'http://127.0.0.1:18100',RETRIEVAL_SERVICE_TOKEN:token,MAX_TOOL_ITERATIONS:'6',TASK_BUDGET_TOKENS:'24000',USER_TIME_ZONE:'America/St_Johns',
});
const web=start('web',process.execPath,['--input-type=module','-e',`import {createServer} from 'vite';const s=await createServer({server:{host:'127.0.0.1',port:15173,strictPort:true,proxy:{'/api':{target:'http://127.0.0.1:18787',changeOrigin:true}}}});await s.listen();s.printUrls();`],resolve(root,'web'));
writeFileSync(resolve(demo,'service-pids.json'),JSON.stringify({parent:process.pid,retrieval,agent,web}));
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{for(const child of children)child.kill();process.exit();});
console.log('Walkthrough services: http://127.0.0.1:15173 (synthetic data; live model path).');
