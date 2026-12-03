import React from 'react';
import {AbsoluteFill,Composition,Img,registerRoot,staticFile} from 'remotion';
function Thumbnail({duration='2:48',revised=false,portfolio=false,brandingAsset}){return <AbsoluteFill style={{background:'#07141b',color:'#edf6f8',fontFamily:'Segoe UI,Arial,sans-serif',backgroundImage:'radial-gradient(ellipse at 75% 45%,#235c5455,transparent 70%)'}}>
 <div style={{position:'absolute',left:65,top:56,fontSize:18,letterSpacing:3,color:'#6de2cc'}}>A PORTFOLIO PROTOTYPE BY HASEEB KHAN</div>
 <div style={{position:'absolute',left:65,top:185,fontWeight:750,fontSize:79,letterSpacing:-4}}>Ledger<span style={{color:'#6de2cc'}}>Lens</span></div>
 <div style={{position:'absolute',left:70,top:300,width:460,fontSize:34,lineHeight:1.25}}>Financial answers.<br/>Inspectable evidence.</div>
 <div style={{position:'absolute',left:70,top:420,width:440,fontSize:22,lineHeight:1.6,color:'#a4bac5'}}>Real tools, citations and traces.<br/>Honest limits, shown on screen.</div>
 <div style={{position:'absolute',left:70,top:555,display:'flex',alignItems:'center',gap:18}}><div style={{width:66,height:66,borderRadius:'50%',background:'#6de2cc',display:'flex',alignItems:'center',justifyContent:'center'}}><svg width="26" height="30" viewBox="0 0 26 30"><path d="M3 2L25 15L3 28Z" fill="#07141b"/></svg></div><span style={{fontSize:25,fontWeight:650}}>Watch the {duration} walkthrough</span></div>
 <div style={{position:'absolute',left:600,top:135,width:620,height:428,border:'1px solid #42616c',borderRadius:14,overflow:'hidden',boxShadow:'0 30px 80px #0009'}}><Img src={staticFile('stills/spending.png')} style={{width:'100%',height:'100%'}}/>{brandingAsset&&<Img src={staticFile(brandingAsset)} style={{position:'absolute',top:0,left:0,width:'40.9090909%',height:'10%'}}/>}</div>
 <div style={{position:'absolute',left:625,top:590,fontSize:18,color:'#a4bac5'}}>{portfolio?'Synthetic demo data · Recorded Claude sessions':'Synthetic demo data · Live Claude responses'}</div>
 <div style={{position:'absolute',bottom:30,left:70,fontSize:16,color:'#a4bac5'}}>Local single-user prototype · {portfolio?'Tools, citations, traces and evaluation':revised?'Fresh ingestion and full evaluation':'Historical evaluation shown separately'}</div>
 </AbsoluteFill>;}
registerRoot(()=> <Composition id="LedgerLensThumbnail" component={Thumbnail} defaultProps={{duration:'2:48',revised:false}} width={1280} height={720} fps={30} durationInFrames={1}/>);
