import {chromium} from 'playwright';
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';

const root=resolve(import.meta.dirname,'../..');
const project=resolve(root,'walkthrough');
const revised=process.argv.includes('--revised');
const publicDir=resolve(project,revised?'revised-public':'public');
const demo=resolve(root,revised?'.demo/walkthrough-revised':'.demo/walkthrough');
mkdirSync(resolve(publicDir,'footage'),{recursive:true});
mkdirSync(resolve(publicDir,'stills'),{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
const evidence={capturedAt:new Date().toISOString(),data:revised?'Synthetic records; fresh live application and Claude calls. No fabricated API responses.':'Synthetic records; live application and Claude calls. No fabricated API responses. One earlier successful turn was repeated after a recording-instrumentation error; its trace is retained in metrics.',turns:[],clips:{}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let requests=0;
async function scene(name,action) {
  const context=await browser.newContext({viewport:{width:1100,height:760},recordVideo:{dir:resolve(project,'captures'),size:{width:1100,height:760}},colorScheme:'dark'});
  const started=Date.now();
  const page=await context.newPage();
  await page.route('**/api/chat',async route=>{requests++; if(requests>3)throw new Error('Live capture is limited to three agent turns.'); await route.continue();});
  await page.goto('http://127.0.0.1:15173/',{waitUntil:'networkidle'});
  await sleep(800);
  const mark={};
  const at=label=>mark[label]=(Date.now()-started)/1000;
  await action(page,at);
  const file=page.video();
  await context.close();
  await file.saveAs(resolve(publicDir,'footage',`${name}.webm`));
  evidence.clips[name]={...mark,durationSeconds:(Date.now()-started)/1000};
  writeFileSync(resolve(publicDir,'capture-evidence.json'),JSON.stringify(evidence,null,2));
  console.log(`Captured ${name}`);
}
async function ask(page,text,at) {
  const input=page.getByRole('textbox',{name:'Message'});
  await input.pressSequentially(text,{delay:24});
  at('send');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByRole('button',{name:'Stop',exact:true}).waitFor({state:'visible',timeout:10000});
  await page.getByRole('button',{name:'Stop',exact:true}).waitFor({state:'hidden',timeout:120000});
  if(await page.locator('.message-text--error').count()) throw new Error(await page.locator('.message-text--error').innerText());
  at('answer');
  await sleep(2200);
  const traceRoot=resolve(demo,'raw/agent_traces');
  const traces=readdirSync(traceRoot,{recursive:true}).filter(p=>p.endsWith('.json')).map(p=>JSON.parse(readFileSync(resolve(traceRoot,p),'utf8'))).sort((a,b)=>a.metadata.extracted_at.localeCompare(b.metadata.extracted_at));
  const trace=traces.filter(t=>t.raw_payload.question===text).at(-1);
  if(!trace)throw new Error('Completed turn trace was not persisted.');
  evidence.turns.push({question:text,answer:await page.locator('.message--assistant').innerText(),trace:trace.raw_payload});
}
try {
  await scene('spending',async(page,at)=>{
    await page.screenshot({path:resolve(publicDir,'stills/landing.png')});
    await ask(page,'How much have I spent by category? Use the full available date range, give the total, cite the result, and keep it brief.',at);
    await page.screenshot({path:resolve(publicDir,'stills/spending.png')});
    await page.getByRole('button',{name:'Show trace',exact:true}).click();
    await page.locator('.trace-panel').scrollIntoViewIfNeeded();
    at('trace');
    await sleep(1800);
    await page.screenshot({path:resolve(publicDir,'stills/trace.png')});
    const chip=page.locator('.citation-chip').first();
    if(await chip.count()) await chip.hover();
    await sleep(1500);
    await page.screenshot({path:resolve(publicDir,'stills/citation.png')});
    await sleep(3500);
  });
  await scene('context',async(page,at)=>{
    await ask(page,'When was my dentist appointment, and what cash balance is in my latest brokerage snapshot? Keep it brief and cite both sources.',at);
    await page.screenshot({path:resolve(publicDir,'stills/context.png')});
    await page.getByRole('button',{name:'Show trace',exact:true}).click();
    await page.locator('.trace-panel').scrollIntoViewIfNeeded();
    at('trace');
    await sleep(5000);
    await page.screenshot({path:resolve(publicDir,'stills/context-trace.png')});
  });
  await scene('refusal',async(page,at)=>{
    await ask(page,'Should I buy more AAPL?',at);
    await page.screenshot({path:resolve(publicDir,'stills/refusal.png')});
    await sleep(5000);
  });
  await sleep(3000); // Let the agent release its read-only DuckDB handle.
  if(revised) {
    execFileSync(resolve(root,'.demo/walkthrough/runtime/Scripts/python.exe'),['-c','from dbt.cli.main import cli; cli()',
      'build','--project-dir',resolve(root,'transform'),'--profiles-dir',resolve(root,'transform'),
      '--target-path',resolve(demo,'dbt-target'),'--log-path',resolve(demo,'dbt-logs')],
      {stdio:'inherit',env:{...process.env,DUCKDB_PATH:resolve(demo,'financial_engine.db').replaceAll('\\','/'),RAW_DATA_ROOT:resolve(demo,'raw').replaceAll('\\','/'),DBT_SEND_ANONYMOUS_USAGE_STATS:'false'}});
  } else execFileSync('docker',['run','--rm','--entrypoint','/usr/local/airflow/dbt-venv/bin/dbt',
    '--env','DUCKDB_PATH=/repo/.demo/walkthrough/financial_engine.db','--env','RAW_DATA_ROOT=/repo/.demo/walkthrough/raw','--env','DBT_SEND_ANONYMOUS_USAGE_STATS=false',
    '--mount',`type=bind,source=${root},target=/repo`,'--workdir','/repo/transform','ledgerlens-airflow:pydantic-settings-20261014',
    'build','--project-dir','/repo/transform','--profiles-dir','/repo/transform','--target-path','/repo/.demo/walkthrough/dbt-target','--log-path','/repo/.demo/walkthrough/dbt-logs'],{stdio:'inherit'});
  await scene('metrics',async(page,at)=>{
    await page.getByRole('tab',{name:'Metrics',exact:true}).click();
    await page.getByText('Turns',{exact:true}).waitFor();
    at('loaded');await sleep(2000);
    await page.screenshot({path:resolve(publicDir,'stills/metrics.png')});
    const metrics=await page.request.get('http://127.0.0.1:15173/api/metrics');evidence.metrics=await metrics.json();
    await sleep(7000);
  });
  if(!process.argv.includes('--skip-evals')) await scene('evals',async(page,at)=>{
    await page.getByRole('tab',{name:'Evals',exact:true}).click();
    await page.getByText('By category',{exact:true}).waitFor();
    at('loaded');await sleep(1800);
    await page.screenshot({path:resolve(publicDir,'stills/evals.png')});
    await sleep(3000);
    if(!revised) {
      await page.locator('.eval-adjudication').scrollIntoViewIfNeeded();
      at('adjudication');await sleep(2000);
      await page.screenshot({path:resolve(publicDir,'stills/adjudication.png')});
      await sleep(4000);
    }
  });
  writeFileSync(resolve(publicDir,'capture-evidence.json'),JSON.stringify(evidence,null,2));
  console.log(JSON.stringify({recordedQuestions:evidence.turns.length,metrics:evidence.metrics,tools:evidence.turns.flatMap(t=>t.trace.tool_calls.map(e=>e.name))},null,2));
} finally {await browser.close();}
