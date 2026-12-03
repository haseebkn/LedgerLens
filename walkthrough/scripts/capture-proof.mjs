// Sanitized execution evidence, visibly distinct from the product interface.
import {createServer} from 'node:http';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {chromium} from 'playwright';
const root=resolve(import.meta.dirname,'../..'),publicDir=resolve(root,'walkthrough/revised-public');
const ingestion=JSON.parse(readFileSync(resolve(root,'.demo/fresh-walkthrough/ingestion-evidence.json'),'utf8'));
const date=new Intl.DateTimeFormat('en-CA',{timeZone:'America/St_Johns',dateStyle:'medium',timeStyle:'short'}).format(new Date(ingestion.completedAt));
const cards=[['Google Calendar','Read-only API · fresh success',`${ingestion.resources['google_calendar/events'].records} events fetched`],['Plaid Sandbox','Sandbox API · fresh success',`${ingestion.resources['plaid/transactions'].records} transactions · ${ingestion.resources['plaid/accounts'].records} accounts`],['Alpaca Paper','Paper API · fresh success','Account fetched · no orders or positions']];
const html=`<!doctype html><html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;background:#0e1720;color:#ecf5f8;font:20px/1.5 system-ui;padding:42px}small{color:#72deca;font-size:15px;text-transform:uppercase;letter-spacing:2px}h1{font-size:38px;margin:12px 0}p{color:#adbfca}article{border:1px solid #354b57;background:#142530;padding:20px 24px;border-radius:10px;margin:18px 0;display:flex;justify-content:space-between;align-items:center}h2{font-size:24px;margin:0}b{color:#72deca}footer{color:#efd099;font-size:17px;border-top:1px solid #354b57;padding-top:18px}</style><small>Execution evidence viewer — not a product dashboard</small><h1>Reconnected, then ingested afresh</h1><p>${date} · America/St_Johns<br>Source: local ingestion log, raw-file manifest and dbt results.</p>${cards.map(([title,status,count])=>`<article><div><h2>${title}</h2><div>${status}</div></div><b>${count}</b></article>`).join('')}<p><b>${ingestion.dbtModels} dbt models · ${ingestion.dbtTests} data checks passed · ${ingestion.vectors} vectors</b></p><footer>Manual local run. No real-bank or live-trading claim.<br>Scheduling and AWS deployment are not demonstrated.</footer></html>`;
mkdirSync(resolve(publicDir,'stills'),{recursive:true});mkdirSync(resolve(publicDir,'footage'),{recursive:true});
const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(html);});
await new Promise(r=>server.listen(15177,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
try{
 const context=await browser.newContext({viewport:{width:1100,height:760},recordVideo:{dir:resolve(root,'walkthrough/captures'),size:{width:1100,height:760}}});
 const page=await context.newPage();await page.goto('http://127.0.0.1:15177');
 await page.getByRole('heading',{name:'Reconnected, then ingested afresh'}).waitFor();
 await page.screenshot({path:resolve(publicDir,'stills/providers.png')});
 await page.waitForTimeout(9000);
 const video=page.video();await context.close();await video.saveAs(resolve(publicDir,'footage/providers.webm'));
 writeFileSync(resolve(publicDir,'provider-evidence.json'),JSON.stringify({type:'sanitized execution evidence viewer',ingestion,displayTimeZone:'America/St_Johns'},null,2));
 console.log('Fresh sanitized provider evidence recorded; no private event or transaction details displayed.');
}finally{await browser.close();await new Promise(r=>server.close(r));}
