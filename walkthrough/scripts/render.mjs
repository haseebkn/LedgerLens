import {bundle} from '@remotion/bundler';
import {selectComposition,renderMedia,renderStill} from '@remotion/renderer';
import {resolve} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {profile} from './profile.mjs';
const {project,publicDir,output,bundleDir}=profile();
const story=JSON.parse(readFileSync(resolve(publicDir,'story.json'),'utf8'));
const inputProps={story};
mkdirSync(output,{recursive:true});
const browserExecutable='C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe';
const serveUrl=await bundle({entryPoint:resolve(project,'src/index.jsx'),publicDir,outDir:bundleDir});
const port=15320; // Avoid other projects' simultaneous Remotion servers.
const composition=await selectComposition({serveUrl,id:'LedgerLens',browserExecutable,port,inputProps});
let last=-1;
await renderStill({serveUrl,composition,browserExecutable,port,inputProps,output:resolve(output,'LedgerLens-thumbnail.png'),frame:100,imageFormat:'png'});
await renderMedia({serveUrl,composition,browserExecutable,port,inputProps,outputLocation:resolve(output,'LedgerLens-walkthrough.mp4'),codec:'h264',crf:22,pixelFormat:'yuv420p',audioCodec:'aac',audioBitrate:'160k',concurrency:2,timeoutInMilliseconds:120000,onProgress:({progress})=>{const n=Math.floor(progress*100/5)*5;if(n>last){last=n;console.log(`Render ${n}%`);}}});
let t=0;const transcript=[];for(const s of story.scenes){transcript.push(`${Math.floor(t/30/60)}:${String(Math.floor(t/30)%60).padStart(2,'0')} — ${s.title}\n${s.narration}`);t+=s.durationFrames;}
writeFileSync(resolve(output,'LedgerLens-transcript.txt'),transcript.join('\n\n'));
const stamp=frames=>{const ms=Math.round(frames*1000/30);return `${String(Math.floor(ms/3600000)).padStart(2,'0')}:${String(Math.floor(ms/60000)%60).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}`;};
let offset=0;const cues=[];
for(const scene of story.scenes){for(const caption of scene.captions)cues.push(`${stamp(offset+caption.from)} --> ${stamp(offset+caption.to)}\n${caption.text}`);offset+=scene.durationFrames;}
writeFileSync(resolve(output,'LedgerLens-captions.vtt'),'WEBVTT\n\n'+cues.join('\n\n')+'\n');
console.log(JSON.stringify({output,durationSeconds:composition.durationInFrames/30}));
