import {resolve} from 'node:path';
export function profile(){
 const project=resolve(import.meta.dirname,'..');
 const portfolio=process.argv.includes('--portfolio'),revised=process.argv.includes('--revised');
 const name=portfolio?'portfolio':revised?'revised':'original';
 return {project,name,portfolio,revised:portfolio||revised,
   publicDir:resolve(project,portfolio?'portfolio-public':revised?'revised-public':'public'),
   output:resolve(project,portfolio?'../output/video-portfolio':revised?'../output/video-revised':'../output/video'),
   bundleDir:resolve(project,portfolio?'bundle-portfolio':revised?'bundle-revised':'bundle'),
   review:resolve(project,portfolio?'src/review-portfolio.html':revised?'src/review-revised.html':'src/review.html'),
   previewPort:portfolio?15179:revised?15175:15174};
}
