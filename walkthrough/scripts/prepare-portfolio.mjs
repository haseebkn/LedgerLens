import {cpSync,mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
const project=resolve(import.meta.dirname,'..'),pub=resolve(project,'portfolio-public');
if(existsSync(resolve(pub,'branding-header.png')))throw new Error('Preserve this capture; do not silently replace it.');
mkdirSync(pub,{recursive:true});
for(const folder of ['footage','stills'])cpSync(resolve(project,'revised-public',folder),resolve(pub,folder),{recursive:true});
const evidence=JSON.parse(readFileSync(resolve(project,'revised-public/capture-evidence.json'),'utf8'));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
try{
 const page=await browser.newPage({viewport:{width:1100,height:760}});
 await page.goto('http://127.0.0.1:15178/',{waitUntil:'networkidle'});
 if(await page.title()!=='LedgerLens'||await page.locator('.app-title').innerText()!=='LedgerLens')throw new Error('Current dashboard brand is incorrect.');
 await page.screenshot({path:resolve(pub,'branding-header.png'),clip:{x:0,y:0,width:450,height:76}});
 evidence.branding={capturedAt:new Date().toISOString(),applicationHeader:'LedgerLens',browserTitle:'LedgerLens',sourceUrl:'http://127.0.0.1:15178/',clip:{x:0,y:0,width:450,height:76},edit:'Only the brand area is composited over verified recorded sessions. Navigation, answers, traces, tool errors, costs and evaluation scores remain from the recorded execution.'};
 evidence.sessionReuse=true;
 writeFileSync(resolve(pub,'capture-evidence.json'),JSON.stringify(evidence,null,2));
 cpSync(resolve(project,'revised-public/provider-evidence.json'),resolve(pub,'provider-evidence.json'));
 console.log('Current LedgerLens brand captured; verified agent recordings preserved for the approved script. No model calls.');
}finally{await browser.close();}
