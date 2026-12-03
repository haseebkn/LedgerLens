import {chromium} from 'playwright';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const root=resolve(import.meta.dirname,'../..'),project=resolve(root,'walkthrough'),pub=resolve(project,'revised-public');
const run=JSON.parse(readFileSync(resolve(root,'.demo/fresh-walkthrough/eval-provenance.json'),'utf8'));
const report=JSON.parse(readFileSync(run.reportPath,'utf8'));
const evidence=JSON.parse(readFileSync(resolve(pub,'capture-evidence.json'),'utf8'));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
try{
 const context=await browser.newContext({viewport:{width:1100,height:760},recordVideo:{dir:resolve(project,'captures'),size:{width:1100,height:760}},colorScheme:'dark',timezoneId:'America/St_Johns'});
 // Redact details before any Evals content paints. Real API responses are untouched.
 await context.addInitScript(()=>{const style=document.createElement('style');style.textContent='.panel-section:has(.eval-failures){visibility:hidden!important}';const insert=()=>{if(document.documentElement)document.documentElement.append(style);else requestAnimationFrame(insert);};insert();});
 const started=Date.now(),page=await context.newPage();
 await page.goto('http://127.0.0.1:15173/',{waitUntil:'networkidle'});
 const actual=await(await page.request.get('http://127.0.0.1:15173/api/evals/latest')).json();
 if(actual.runAt!==report.runAt||actual.model!==run.model||actual.totalCases!==34||actual.aggregate.meanJudgeScore!==run.aggregate.meanJudgeScore)throw new Error('UI is not serving the fresh report.');
 await page.getByRole('tab',{name:'Evals',exact:true}).click();
 await page.getByText('By category',{exact:true}).waitFor();
 await page.waitForTimeout(1000);const loaded=(Date.now()-started)/1000;
 await page.screenshot({path:resolve(pub,'stills/evals.png')});
 await page.waitForTimeout(10500);
 const video=page.video();await context.close();await video.saveAs(resolve(pub,'footage/evals.webm'));
 evidence.clips.evals={loaded,durationSeconds:(Date.now()-started)/1000};
 evidence.evaluation={runAt:report.runAt,reportSha256:run.reportSha256,model:run.model,cases:34,judgeN:3,aggregateOnly:true,privacyRedaction:'Detailed case section hidden before paint; no API mocking. Raw flagged case count is disclosed in the film.'};
 writeFileSync(resolve(pub,'capture-evidence.json'),JSON.stringify(evidence,null,2));
 console.log('Fresh Evals UI recorded and report identity checked; detailed personal case material redacted. No model calls made.');
}finally{await browser.close();}
