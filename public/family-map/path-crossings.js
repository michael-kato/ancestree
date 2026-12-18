import {pathParts,pairs,bezierSamples} from './path-geometry.js';
export function pathPoints(path,curveSteps=64){
 const result=[];let start;
 for(const {kind,values} of pathParts(path)){
  const end=values.slice(-2);
  if(kind==='M'){result.push(end);start=end;continue;}
  if(kind==='L')result.push(end);
  else if(kind==='A'){
   const a=Math.atan2(start[0],-start[1]),b=Math.atan2(end[0],-end[1]);
   const span=values[4]?(b-a+2*Math.PI)%(2*Math.PI):-((a-b+2*Math.PI)%(2*Math.PI));
   const count=Math.max(8,Math.ceil(Math.abs(span)*values[0]/10));
   for(let i=1;i<=count;i++){const t=a+span*i/count;result.push([Math.sin(t)*values[0],-Math.cos(t)*values[0]]);}
  }else result.push(...bezierSamples([start,...pairs(values)],curveSteps).slice(1));
  start=end;
 }
 return result;
}
function intersection(a,b,c,d,ignoreShared){
 const ux=b[0]-a[0],uy=b[1]-a[1],vx=d[0]-c[0],vy=d[1]-c[1],wx=c[0]-a[0],wy=c[1]-a[1],den=ux*vy-uy*vx;
 if(Math.abs(den)<1e-8){
  if(ignoreShared)return null;
  const length=Math.hypot(ux,uy);
  if(length<1e-8||Math.abs(wx*uy-wy*ux)/length>1e-7)return null;
  const pc=((c[0]-a[0])*ux+(c[1]-a[1])*uy)/length;
  const pd=((d[0]-a[0])*ux+(d[1]-a[1])*uy)/length;
  const lo=Math.max(0,pc<pd?pc:pd),hi=Math.min(length,pc>pd?pc:pd);
  if(hi-lo<=1)return null;
  const t=(lo+hi)/(2*length);
  return [a[0]+t*ux,a[1]+t*uy];
 }
 const t=(wx*vy-wy*vx)/den,s=(wx*uy-wy*ux)/den;
 return t>=-1e-8&&t<=1+1e-8&&s>=-1e-8&&s<=1+1e-8?[a[0]+t*ux,a[1]+t*uy]:null;
}
export function segmentPoints(curveSegments,curveSteps=64){
 const result=[curveSegments[0][0]];
 for(const controls of curveSegments){
  if(controls.length===2)result.push(controls[1]);
  else result.push(...bezierSamples(controls,curveSteps).slice(1));
 }
 return result;
}
function bounds(points) {
 let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
 for(let i=0;i<points.length;i++){
  const x=points[i][0],y=points[i][1];
  if(x<minX)minX=x;
  if(x>maxX)maxX=x;
  if(y<minY)minY=y;
  if(y>maxY)maxY=y;
 }
 return [minX,minY,maxX,maxY];
}

function intersects(a,b) {
 return a[0]<=b[2]+1e-8&&a[2]>=b[0]-1e-8&&a[1]<=b[3]+1e-8&&a[3]>=b[1]-1e-8;
}

function sharedDeparture(a,b,point) {
 const [x,y]=point;
 const near=p=>Math.hypot(x-p[0],y-p[1]);
 if(near(a.junction)<=66)return true;
 const first=a.samples[1],second=b.samples[1];
 return Math.hypot(first[0]-second[0],first[1]-second[1])<1e-6&&near(first)<1e-6;
}

export function traceLink(link,curveSteps,curveSegments=null){
 const curves=curveSegments||link.curveSegments;
 const samples=curves?segmentPoints(curves,curveSteps):pathPoints(link.d,curveSteps);
 const segments=new Array(Math.max(0,samples.length-1));
 for(let i=0;i<segments.length;i++){
  const start=samples[i],end=samples[i+1];
  segments[i]={
   start,
   end,
   bounds:[
    start[0]<end[0]?start[0]:end[0],
    start[1]<end[1]?start[1]:end[1],
    start[0]>end[0]?start[0]:end[0],
    start[1]>end[1]?start[1]:end[1]
   ]
  };
 }
 return {...link,family:link.family||`u:${link.parents.slice().sort().join('+')}`,samples,segments,bounds:bounds(samples)};
}

function visibleCrossing(a,b,nodes,siblings,point,nodeIndex) {
 if(!point||siblings&&sharedDeparture(a,b,point))return false;
 if(nodeIndex)return !nodeIndex.coversPoint(point[0],point[1]);
 return !nodes.some(n=>Math.hypot(n.x-point[0],n.y-point[1])<=n.card.width/2+1);
}

export function pathCrossing(a,b,nodes,includeSiblingCrossings,nodeIndex=null){
 const siblings=a.family===b.family;
 if(siblings&&(!includeSiblingCrossings||!a.junction||!b.junction))return null;
 const ab=a.bounds,bb=b.bounds;
 if(ab[0]>bb[2]+1e-8||ab[2]<bb[0]-1e-8||ab[1]>bb[3]+1e-8||ab[3]<bb[1]-1e-8)return null;
 const bMinX=bb[0]-1e-8,bMinY=bb[1]-1e-8,bMaxX=bb[2]+1e-8,bMaxY=bb[3]+1e-8;
 const aSegs=a.segments,bSegs=b.segments,aLen=aSegs.length,bLen=bSegs.length;
 for(let i=0;i<aLen;i++){
  const p=aSegs[i],pb=p.bounds;
  if(pb[0]>bMaxX||pb[2]<bMinX||pb[1]>bMaxY||pb[3]<bMinY)continue;
  const pMinX=pb[0]-1e-8,pMinY=pb[1]-1e-8,pMaxX=pb[2]+1e-8,pMaxY=pb[3]+1e-8;
  for(let j=0;j<bLen;j++){
   const q=bSegs[j],qb=q.bounds;
   if(qb[0]>pMaxX||qb[2]<pMinX||qb[1]>pMaxY||qb[3]<pMinY)continue;
   const point=intersection(p.start,p.end,q.start,q.end,siblings);
   if(visibleCrossing(a,b,nodes,siblings,point,nodeIndex))return point;
  }
 }
 return null;
}

export function crossingPairs(chart,{includeSiblingCrossings=false}={}){
 const links=chart.links.map(link=>traceLink(link));
 const crossings=[];
 for(let i=0;i<links.length;i++)for(let j=i+1;j<links.length;j++){
  const a=links[i],b=links[j],point=pathCrossing(a,b,chart.nodes,includeSiblingCrossings);
  if(point)crossings.push({a:a.id,b:b.id,point});
 }
 return crossings;
}
