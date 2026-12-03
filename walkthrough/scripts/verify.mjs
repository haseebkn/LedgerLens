import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {createReadStream,statSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {profile} from './profile.mjs';
const {revised,portfolio,project,output,publicDir}=profile();
const port=15324;
const file=resolve(output,'LedgerLens-walkthrough.mp4');const size=statSync(file).size;
const metadata=JSON.parse(execFileSync('ffprobe',['-v','error','-show_format','-show_streams','-of','json',file],{encoding:'utf8'}));
const video=metadata.streams.find(s=>s.codec_type==='video'),audio=metadata.streams.find(s=>s.codec_type==='audio');
if(!video||!audio||video.codec_name!=='h264'||audio.codec_name!=='aac'||video.width!==1920||video.height!==1080||video.r_frame_rate!=='30/1'||Number(metadata.format.duration)<120||Number(metadata.format.duration)>180)throw new Error('Invalid media format or duration');
const expectedStory=JSON.parse(readFileSync(resolve(publicDir,'story.json'),'utf8'));
if(Math.abs(Number(metadata.format.duration)-expectedStory.scenes.reduce((n,s)=>n+s.durationFrames/30,0))>0.2)throw new Error('Video duration differs from the revised composition.');
const server=createServer((req,res)=>{
 if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<html style="margin:0;background:#07141b"><body style="margin:0"><video controls preload="auto" style="width:100vw;height:100vh" src="/video.mp4"></video></body></html>');return;}
 if(req.url!=='/video.mp4'){res.writeHead(404);res.end();return;}
 const range=req.headers.range?.match(/bytes=(\d+)-(\d*)/);const start=range?Number(range[1]):0;const end=range&&range[2]?Math.min(Number(range[2]),size-1):size-1;
 res.writeHead(range?206:200,{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1,...(range?{'Content-Range':`bytes ${start}-${end}/${size}`}:{})});createReadStream(file,{start,end}).pipe(res);
});
await new Promise(r=>server.listen(port,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'});
const checks={metadata:{duration:metadata.format.duration,bytes:size,video:video.codec_name,audio:audio.codec_name,width:video.width,height:video.height},scenes:[]};
if(revised){
 const root=resolve(project,'..');
 const provenance=JSON.parse(readFileSync(resolve(root,'.demo/fresh-walkthrough/eval-provenance.json'),'utf8'));
 const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
 if(hash(resolve(root,'financial_engine.db'))!==provenance.warehouseSha256)throw new Error('Warehouse differs from evaluated snapshot.');
 if(hash(resolve(root,'agent/evals/golden.jsonl'))!==provenance.goldenFileSha256)throw new Error('Golden set differs from evaluated suite.');
 if(hash(provenance.reportPath)!==provenance.reportSha256)throw new Error('Raw report was changed.');
 if(provenance.totalCases!==34||provenance.metadata.judgeN!==3||provenance.metadata.scope!=='full')throw new Error('Unexpected evaluation scope.');
 const capture=JSON.parse(readFileSync(resolve(publicDir,'capture-evidence.json'),'utf8'));
 if(capture.evaluation.reportSha256!==provenance.reportSha256||capture.metrics.turns!==3)throw new Error('Capture provenance mismatch.');
 checks.sourceEvidence={model:provenance.model,cases:34,judgeN:3,reportSha256:provenance.reportSha256,warehouseSha256:provenance.warehouseSha256,goldenFileSha256:provenance.goldenFileSha256,rawScoresPreserved:true,syntheticRecordedTurns:3,privateCaseDetailsNotRecorded:true};
 if(portfolio){
  if(capture.branding?.applicationHeader!=='LedgerLens'||!expectedStory.approvedScript)throw new Error('Approved script or current branding is missing.');
  if(/August|revised|revision/i.test(JSON.stringify(expectedStory.scenes)))throw new Error('Excluded framing appears in the film.');
  checks.sourceEvidence.branding=capture.branding;
  checks.sourceEvidence.recordedSessionsReused=capture.sessionReuse;
  checks.sourceEvidence.approvedScript=true;
 }
}
try{
 const page=await browser.newPage({viewport:{width:1920,height:1080}});await page.goto(`http://127.0.0.1:${port}`);
 await page.waitForFunction(()=>document.querySelector('video').readyState>=2);
 await page.locator('video').evaluate(async v=>{v.muted=true;await v.play();});
 await page.waitForFunction(()=>document.querySelector('video').currentTime>0.3);checks.playback=true;
 await page.locator('video').evaluate(v=>{v.pause();v.controls=false;});
 const story=JSON.parse(readFileSync(resolve(publicDir,'story.json'),'utf8'));let cursor=0;
 mkdirSync(resolve(output,'qa'),{recursive:true});
 for(const scene of story.scenes){
   const at=cursor+Math.min(scene.durationFrames/30-0.5,scene.clip?scene.clip.frames/30+1.5:3);
   await page.locator('video').evaluate((v,t)=>{v.currentTime=t;},at);
   await page.waitForFunction(t=>{const v=document.querySelector('video');return !v.seeking&&v.readyState>=2&&Math.abs(v.currentTime-t)<0.1;},at);
   await page.screenshot({path:resolve(output,`qa/${scene.id}.png`)});
   checks.scenes.push({id:scene.id,at,decoded:true});cursor+=scene.durationFrames/30;
 }
 checks.sha256=createHash('sha256').update(readFileSync(file)).digest('hex');
 writeFileSync(resolve(output,'verification.json'),JSON.stringify(checks,null,2));console.log(JSON.stringify(checks,null,2));
}finally{await browser.close();await new Promise(r=>server.close(r));}
