import React from 'react';
import {registerRoot,Composition,AbsoluteFill,Sequence,Audio,Img,OffthreadVideo,staticFile,useCurrentFrame,interpolate} from 'remotion';
import story from '../public/story.json';

const colors={bg:'#07141b',panel:'#10242e',ink:'#edf6f8',muted:'#a4bac5',cyan:'#6de2cc',gold:'#efd099'};
const grid={backgroundImage:'linear-gradient(#14313b66 1px,transparent 1px),linear-gradient(90deg,#14313b66 1px,transparent 1px)',backgroundSize:'72px 72px'};
const Label=({children})=><div style={{fontSize:18,letterSpacing:3,textTransform:'uppercase',color:colors.cyan,fontWeight:650}}>{children}</div>;
function Frame({scene,index,sceneCount}) {
  const f=useCurrentFrame();
  const opacity=interpolate(f,[0,12],[0,1],{extrapolateRight:'clamp'});
  const total=scene.durationFrames;
  const caption=scene.captions.find(c=>f>=c.from&&f<c.to)?.text;
  const hero=scene.kind==='hero';
  const compact=scene.compact===true;
  return <AbsoluteFill style={{background:colors.bg,color:colors.ink,fontFamily:'Segoe UI, Arial, sans-serif',...grid}}>
    <AbsoluteFill style={{background:'radial-gradient(ellipse at 75% 40%,#1c514d44,transparent 65%)'}}/>
    <div style={{position:'absolute',top:36,left:72,right:72,display:'flex',justifyContent:'space-between',fontSize:18,letterSpacing:1,color:colors.muted}}>
      <span style={{color:colors.ink,fontWeight:700}}>LEDGER<span style={{color:colors.cyan}}>LENS</span> <span style={{fontWeight:400,color:colors.muted}}> / Engineering walkthrough</span></span>
      <span>{scene.badge}</span>
    </div>
    <AbsoluteFill style={{opacity}}>
      {hero ? <div style={{position:'absolute',left:100,top:230,right:100}}>
        <Label>{scene.eyebrow}</Label>
        <h1 style={{fontSize:100,lineHeight:1.05,letterSpacing:-4,maxWidth:1500,margin:'32px 0'}}>{scene.title}</h1>
        <p style={{fontSize:32,lineHeight:1.5,color:colors.muted,maxWidth:1340}}>{scene.description}</p>
        <div style={{display:'flex',gap:20,marginTop:50}}>{scene.points.map((p,i)=><div key={p} style={{border:'1px solid #33545d',borderRadius:14,padding:'22px 26px',fontSize:23,color:i===0?colors.cyan:colors.ink,background:'#10242e'}}>{p}</div>)}</div>
      </div> : scene.kind==='architecture' ? <div style={{position:'absolute',top:165,left:100,right:100}}>
        <Label>{scene.eyebrow}</Label><h1 style={{fontSize:62,margin:'20px 0 52px'}}>{scene.title}</h1>
        <div style={{display:'flex',gap:24}}>{scene.points.map((p,i)=><React.Fragment key={p}><div style={{flex:1,border:'1px solid #31525e',borderRadius:20,padding:28,background:colors.panel,minHeight:235}}><div style={{color:colors.cyan,fontSize:19,marginBottom:35}}>0{i+1}</div><div style={{fontSize:30,fontWeight:650,lineHeight:1.4}}>{p.split('|')[0]}</div><div style={{fontSize:23,color:colors.muted,marginTop:25,lineHeight:1.5}}>{p.split('|')[1]}</div></div>{i<scene.points.length-1&&<div style={{alignSelf:'center',fontSize:38,color:colors.cyan}}>→</div>}</React.Fragment>)}</div>
        <p style={{fontSize:28,color:colors.muted,marginTop:55}}>{scene.description}</p>
      </div> : <>
        <div style={{position:'absolute',left:72,top:compact?160:175,width:compact?500:485}}>
          <Label>{scene.eyebrow}</Label><h1 style={{fontSize:compact?48:54,lineHeight:1.12,letterSpacing:-1.5,margin:compact?'22px 0':'28px 0'}}>{scene.title}</h1>
          <p style={{fontSize:compact?22:26,lineHeight:compact?1.4:1.5,color:colors.muted}}>{scene.description}</p>
          {scene.points.map((p,i)=><div key={p} style={{borderTop:'1px solid #29444e',padding:compact?'16px 0':'21px 0',fontSize:compact?20:23,lineHeight:1.45,color:i===0?colors.cyan:colors.ink}}>{p}</div>)}
          <div style={{fontSize:compact?16:18,lineHeight:1.55,color:colors.gold,marginTop:compact?16:22}}>{scene.note}</div>
        </div>
        <div style={{position:'absolute',left:630,top:140,width:1210,height:836,border:'1px solid #38535d',borderRadius:14,overflow:'hidden',background:'#0e1018',boxShadow:'0 24px 100px #0009'}}>
          {scene.clip&&<Sequence durationInFrames={Math.min(scene.clip.frames,total)}><OffthreadVideo src={staticFile(`footage/${scene.clip.name}.webm`)} trimBefore={scene.clip.start} style={{width:'100%',height:'100%'}} muted/></Sequence>}
          <Sequence from={scene.clip?Math.min(scene.clip.frames,total):0}><Img src={staticFile(`stills/${scene.still}.png`)} style={{width:'100%',height:'100%',objectFit:'contain'}}/></Sequence>
          {scene.headerAsset&&<Img src={staticFile(scene.headerAsset)} style={{position:'absolute',top:0,left:0,width:'40.9090909%',height:'10%',zIndex:3}}/>}
        </div>
      </>}
    </AbsoluteFill>
    <div style={{position:'absolute',bottom:36,left:72,right:72,display:'flex',alignItems:'center',gap:30}}>
      <span style={{fontSize:18,color:colors.muted,minWidth:65}}>{String(index+1).padStart(2,'0')} / {sceneCount}</span>
      <div style={{flex:1,height:3,background:'#29404a'}}><div style={{width:`${100*f/total}%`,height:3,background:colors.cyan}}/></div>
      <span style={{fontSize:18,color:colors.muted}}>Recorded application · edited for pacing</span>
    </div>
    {caption&&<div style={{position:'absolute',bottom:82,left:150,right:150,textAlign:'center',fontSize:24,lineHeight:1.35}}><span style={{background:'#02080eee',padding:'8px 16px',boxDecorationBreak:'clone',borderRadius:6}}>{caption}</span></div>}
    <Audio src={staticFile(`audio/${scene.id}.wav`)}/>
  </AbsoluteFill>;
}
function Film({story}){let offset=0;return <AbsoluteFill>{story.scenes.map((scene,index)=>{const from=offset;offset+=scene.durationFrames;return <Sequence key={scene.id} from={from} durationInFrames={scene.durationFrames}><Frame scene={scene} index={index} sceneCount={story.scenes.length}/></Sequence>;})}</AbsoluteFill>;}
function Root(){return <Composition id="LedgerLens" component={Film} defaultProps={{story}} calculateMetadata={({props})=>({durationInFrames:props.story.scenes.reduce((n,s)=>n+s.durationFrames,0)})} width={1920} height={1080} fps={30} durationInFrames={story.scenes.reduce((n,s)=>n+s.durationFrames,0)}/>;}
registerRoot(Root);
