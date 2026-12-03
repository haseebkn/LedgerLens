import {chromium} from 'playwright';
import {resolve} from 'node:path';
import {writeFileSync,readFileSync} from 'node:fs';
import {profile} from './profile.mjs';
const {portfolio,previewPort,output,publicDir}=profile();
const url=`http://127.0.0.1:${previewPort}/`;
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1100}});
 await page.goto(url);
 await page.getByRole('heading',{name:portfolio?'LedgerLens':'LedgerLens · Revised',exact:true}).waitFor();
 await page.waitForFunction(()=>document.querySelector('video').readyState>=2);
 const metadata=await page.locator('video').evaluate(async v=>{v.muted=true;await v.play();return {duration:v.duration,width:v.videoWidth,height:v.videoHeight};});
 await page.waitForFunction(()=>document.querySelector('video').currentTime>0.3);
 await page.locator('video').evaluate(v=>v.pause());
 const story=JSON.parse(readFileSync(resolve(publicDir,'story.json'),'utf8'));
 const expectedSeconds=story.scenes.reduce((n,s)=>n+s.durationFrames/30,0);
 if(Math.abs(metadata.duration-expectedSeconds)>0.2||metadata.width!==1920)throw new Error('Preview is serving the wrong video.');
 const poster=await page.request.get(new URL('/poster.png',url).href);if(!poster.ok())throw new Error('Poster missing.');
 await page.screenshot({path:resolve(output,'preview.png'),fullPage:true});
 writeFileSync(resolve(output,'preview-verification.json'),JSON.stringify({url,playback:true,poster:true,...metadata},null,2));
 console.log('Review page, video playback, and poster passed.');
}finally{await browser.close();}
