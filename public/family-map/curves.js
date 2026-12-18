import {roundedPath} from '../view.js';
const EPS=1e-7;
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const mix=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);

export function segmentClearance(a,b,c) {
  const dx=b[0]-a[0],dy=b[1]-a[1];
  const t=Math.max(0,Math.min(1,((c.x-a[0])*dx+(c.y-a[1])*dy)/(dx*dx+dy*dy||1)));
  return Math.hypot(a[0]+t*dx-c.x,a[1]+t*dy-c.y)-c.r;
}

function hull(points) {
  const sorted=points.slice().sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  const chain=list=>{
    const side=[];
    for(const p of list){while(side.length>1&&cross(side.at(-2),side.at(-1),p)<=EPS)side.pop();side.push(p);}
    return side.slice(0,-1);
  };
  return [...chain(sorted),...chain(sorted.slice().reverse())];
}

function outside(polygon,circle) {
  const len=polygon.length,cx=circle.x,cy=circle.y,r=circle.r;
  if(len>2){
    let inside=true;
    for(let i=0;i<len;i++){
      const a=polygon[i],b=polygon[i+1===len?0:i+1];
      if((b[0]-a[0])*(cy-a[1])-(b[1]-a[1])*(cx-a[0])<-EPS){inside=false;break;}
    }
    if(inside)return false;
  }
  const limit=r-EPS;
  const limitSq=limit>0?limit*limit:0;
  for(let i=0;i<len;i++){
    const a=polygon[i],b=polygon[i+1===len?0:i+1];
    const dx=b[0]-a[0],dy=b[1]-a[1];
    const len2=dx*dx+dy*dy;
    let t=len2?((cx-a[0])*dx+(cy-a[1])*dy)/len2:0;
    if(t<0)t=0;else if(t>1)t=1;
    const px=a[0]+t*dx-cx,py=a[1]+t*dy-cy;
    if(px*px+py*py<limitSq)return false;
  }
  return true;
}

function split(controls) {
  if(controls.length===4){
    const [p0,p1,p2,p3]=controls;
    const m01=[p0[0]+(p1[0]-p0[0])*0.5,p0[1]+(p1[1]-p0[1])*0.5];
    const m12=[p1[0]+(p2[0]-p1[0])*0.5,p1[1]+(p2[1]-p1[1])*0.5];
    const m23=[p2[0]+(p3[0]-p2[0])*0.5,p2[1]+(p3[1]-p2[1])*0.5];
    const m012=[m01[0]+(m12[0]-m01[0])*0.5,m01[1]+(m12[1]-m01[1])*0.5];
    const m123=[m12[0]+(m23[0]-m12[0])*0.5,m12[1]+(m23[1]-m12[1])*0.5];
    const mid=[m012[0]+(m123[0]-m012[0])*0.5,m012[1]+(m123[1]-m012[1])*0.5];
    return [[p0,m01,m012,mid],[mid,m123,m23,p3]];
  }
  const left=[controls[0]],right=[controls.at(-1)];
  for(let row=controls;row.length>1;){row=row.slice(1).map((p,i)=>mix(row[i],p,0.5));left.push(row[0]);right.unshift(row.at(-1));}
  return [left,right];
}

function curveClear(controls,circles,depth=0,nodeIndex=null,target=null,extraCircle=null) {
  if(depth===0&&nodeIndex){
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(let i=0;i<controls.length;i++){
      const x=controls[i][0],y=controls[i][1];
      if(x<minX)minX=x;
      if(x>maxX)maxX=x;
      if(y<minY)minY=y;
      if(y>maxY)maxY=y;
    }
    const qMinX=minX-EPS,qMinY=minY-EPS,qMaxX=maxX+EPS,qMaxY=maxY+EPS;
    circles=nodeIndex.queryCircles(qMinX,qMinY,qMaxX,qMaxY,target);
    if(extraCircle&&extraCircle.x+extraCircle.r>=qMinX&&extraCircle.x-extraCircle.r<=qMaxX&&extraCircle.y+extraCircle.r>=qMinY&&extraCircle.y-extraCircle.r<=qMaxY){
      circles.push(extraCircle);
    }
    if(!circles.length)return true;
  }
  const start=controls[0],end=controls[controls.length-1];
  const sx=start[0],sy=start[1],ex=end[0],ey=end[1];
  if(controls.length===2){
    const dx=ex-sx,dy=ey-sy,len2=dx*dx+dy*dy;
    for(let i=0;i<circles.length;i++){
      const c=circles[i],limit=c.r-EPS;
      if(limit<=0)continue;
      let t=len2?((c.x-sx)*dx+(c.y-sy)*dy)/len2:0;
      if(t<0)t=0;else if(t>1)t=1;
      const px=sx+t*dx-c.x,py=sy+t*dy-c.y;
      if(px*px+py*py<limit*limit)return false;
    }
    return true;
  }
  for(let i=0;i<circles.length;i++){
    const c=circles[i],limit=c.r-EPS;
    if(limit<=0)continue;
    const limitSq=limit*limit;
    const d0x=sx-c.x,d0y=sy-c.y,d1x=ex-c.x,d1y=ey-c.y;
    if(d0x*d0x+d0y*d0y<limitSq||d1x*d1x+d1y*d1y<limitSq)return false;
  }
  const polygon=hull(controls);
  let blocked=null;
  for(let i=0;i<circles.length;i++){
    const c=circles[i];
    if(!outside(polygon,c)){
      if(!blocked)blocked=[];
      blocked.push(c);
    }
  }
  if(!blocked)return true;
  if(depth===10)return false;
  const parts=split(controls);
  return curveClear(parts[0],blocked,depth+1)&&curveClear(parts[1],blocked,depth+1);
}

function protectedCircles(nodes,incident) {
  return nodes.map(n=>({x:n.x,y:n.y,r:n.card.width/2+(incident.includes(n.id)?0:28)}));
}

export function formatCubicPath(segments) {
  return `M${segments[0][0]}`+segments.map(controls=>{
    const command=controls.length===2?'L':'C';
    return command+controls.slice(1).join(' ');
  }).join('');
}

export function clearCubicSegments(segments,nodes,target,nodeIndex=null) {
  const circles=nodeIndex?null:protectedCircles(nodes,[target]);
  return segments.every(controls=>curveClear(controls,circles,0,nodeIndex,target))?segments:null;
}

export function clearCubicPath(segments,nodes,target,nodeIndex=null) {
  const clear=clearCubicSegments(segments,nodes,target,nodeIndex);
  return clear?formatCubicPath(clear):null;
}

function corners(points,radius) {
  return points.slice(1,-1).map((p,i)=>{
    const a=points[i],b=points[i+2],incoming=distance(a,p),outgoing=distance(p,b);
    const r=Math.min(radius,incoming/2,outgoing/2);
    return [mix(p,a,r/incoming),p,mix(p,b,r/outgoing)];
  });
}

function cubicPath(points,band,isClear) {
  const start=points[0],end=points.at(-1),first=points[1],last=points.at(-2);
  const span=distance(start,end),r0=Math.hypot(...start),r1=Math.hypot(...end);
  const fractions=band?[0.5,0.65,0.8,0.35,0.2]:[0.5,0.3,0.15];
  for(const fraction of fractions){
    const radius=r0+(r1-r0)*fraction;
    const out=band?Math.abs(radius-r0):span*fraction;
    const entry=band?Math.abs(radius-r1):span*fraction;
    const a=mix(start,first,out/distance(start,first)),b=mix(end,last,entry/distance(end,last));
    if(isClear([start,a,b,end]))return `M${start}C${a} ${b} ${end}`;
  }
}

export function bezierPath(points,nodes=[],incident=[],band,nodeIndex=null) {
  const clean=points.filter((p,i)=>!i||distance(p,points[i-1])>EPS);
  if(clean.length<2)return roundedPath(clean);
  const extraCircle=band?.inner>28?{x:0,y:0,r:band.inner}:null;
  const circles=nodeIndex?null:protectedCircles(nodes,incident);
  if(!nodeIndex&&extraCircle)circles.push(extraCircle);
  const isClear=controls=>(!band||controls.every(p=>Math.hypot(...p)<=band.outer+EPS))&&curveClear(controls,circles,0,nodeIndex,incident,extraCircle);
  const cubic=cubicPath(clean,band,isClear);
  return cubic||smoothGuide(clean,isClear);
}

function smoothGuide(clean,isClear) {
  for(let radius=32;radius>=0.125;radius/=2)if(corners(clean,radius).every(isClear))return roundedPath(clean,radius);
  return clean.map((p,i)=>`${i?'L':'M'}${p}`).join('');
}
