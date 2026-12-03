import {createServer} from 'node:http';
import {createReadStream,readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {profile} from './profile.mjs';
const {output:out,previewPort:port,review}=profile();
const files={'/video.mp4':['LedgerLens-walkthrough.mp4','video/mp4'],'/poster.png':['LedgerLens-thumbnail.png','image/png'],'/transcript.txt':['LedgerLens-transcript.txt','text/plain; charset=utf-8']};
createServer((req,res)=>{
 if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(readFileSync(review));return;}
 const info=files[req.url];if(!info){res.writeHead(404);res.end();return;}
 const file=resolve(out,info[0]),size=statSync(file).size;
 const range=req.headers.range?.match(/bytes=(\d+)-(\d*)/);const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),size-1):size-1;
 res.writeHead(range?206:200,{'Content-Type':info[1],'Cache-Control':'no-store','Accept-Ranges':'bytes','Content-Length':end-start+1,...(range?{'Content-Range':`bytes ${start}-${end}/${size}`}:{})});createReadStream(file,{start,end}).pipe(res);
}).listen(port,'127.0.0.1',()=>console.log(`Private review: http://127.0.0.1:${port}`));
