import {bundle} from '@remotion/bundler';
import {selectComposition,renderStill} from '@remotion/renderer';
import {readFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {profile} from './profile.mjs';
const {project,publicDir:pub,output:baseOutput,bundleDir}=profile();
const output=resolve(baseOutput,'design-qa');
mkdirSync(output,{recursive:true});
const story=JSON.parse(readFileSync(resolve(pub,'story.json'),'utf8')),inputProps={story};
const serveUrl=await bundle({entryPoint:resolve(project,'src/index.jsx'),publicDir:pub,outDir:bundleDir});
const browserExecutable='C:/Users/hasee/AppData/Local/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe',port=15326;
const composition=await selectComposition({serveUrl,id:'LedgerLens',browserExecutable,port,inputProps});
let cursor=0;
for(const scene of story.scenes){
 await renderStill({serveUrl,composition,browserExecutable,port,inputProps,output:resolve(output,`${scene.id}.png`),frame:cursor+Math.min(scene.durationFrames-15,scene.clip?scene.clip.frames+45:90),imageFormat:'png'});
 cursor+=scene.durationFrames;
 console.log(`Layout checked: ${scene.id}`);
}
