import {chromium} from 'playwright';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const project=resolve(import.meta.dirname,'..'),publicDir=resolve(project,'public');
const evidence=JSON.parse(readFileSync(resolve(publicDir,'capture-evidence.json'),'utf8'));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
try{
 const context=await browser.newContext({viewport:{width:1100,height:760},recordVideo:{dir:resolve(project,'captures'),size:{width:1100,height:760}},colorScheme:'dark'});
 const started=Date.now(),page=await context.newPage();
 await page.goto('http://127.0.0.1:15173/',{waitUntil:'networkidle'});
 await page.getByRole('tab',{name:'Evals',exact:true}).click();await page.getByText('By category',{exact:true}).waitFor();
 const loaded=(Date.now()-started)/1000;
 await page.waitForTimeout(4500);await page.locator('.eval-adjudication').scrollIntoViewIfNeeded();
 const adjudication=(Date.now()-started)/1000;await page.waitForTimeout(1500);
 await page.screenshot({path:resolve(publicDir,'stills/adjudication.png')});await page.waitForTimeout(4000);
 const video=page.video();await context.close();await video.saveAs(resolve(publicDir,'footage/evals.webm'));
 evidence.clips.evals={loaded,adjudication,durationSeconds:(Date.now()-started)/1000};
 writeFileSync(resolve(publicDir,'capture-evidence.json'),JSON.stringify(evidence,null,2));
 console.log('Recaptured historical evaluation detail; no model calls made.');
}finally{await browser.close();}
