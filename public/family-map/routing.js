import {bezierPath,segmentClearance} from './curves.js';
export const CLEARANCE=28;
export class RouteUnavailable extends Error {}
const EPS=1e-7;
const length=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);


const hits=(a,b,c,padding)=>segmentClearance(a,b,c)<padding-EPS;

function createSpatialIndex(circles,padding) {
  const n=circles.length;
  if(!n){
    return {
      hitsSegment:()=>false,
      isClear:()=>true,
      collectBlockers:()=>[],
    };
  }
  const items=new Array(n);
  let maxR=0,minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
  for(let i=0;i<n;i++){
    const c=circles[i],R=c.r+padding;
    const x0=c.x-R,x1=c.x+R,y0=c.y-R,y1=c.y+R;
    items[i]={c,minX:x0,maxX:x1,minY:y0,maxY:y1};
    if(R>maxR)maxR=R;
    if(x0<minX)minX=x0;
    if(x1>maxX)maxX=x1;
    if(y0<minY)minY=y0;
    if(y1>maxY)maxY=y1;
  }
  const cellSize=Math.max(64,maxR*2);
  const invCell=1/cellSize;
  const originX=Math.floor(minX*invCell),originY=Math.floor(minY*invCell);
  const cols=Math.floor(maxX*invCell)-originX+1;
  const rows=Math.floor(maxY*invCell)-originY+1;
  const useGrid=n>12;
  const dense=useGrid&&cols*rows<=16384;
  const grid=useGrid?(dense?new Array(cols*rows):new Map()):null;

  if(useGrid){
    for(let i=0;i<n;i++){
      const it=items[i];
      const cx0=Math.floor(it.minX*invCell)-originX;
      const cx1=Math.floor(it.maxX*invCell)-originX;
      const cy0=Math.floor(it.minY*invCell)-originY;
      const cy1=Math.floor(it.maxY*invCell)-originY;
      for(let cy=cy0;cy<=cy1;cy++){
        for(let cx=cx0;cx<=cx1;cx++){
          const key=dense?cy*cols+cx:cx*1048576+cy;
          let bucket=dense?grid[key]:grid.get(key);
          if(!bucket){
            bucket=[];
            if(dense)grid[key]=bucket;
            else grid.set(key,bucket);
          }
          bucket.push(i);
        }
      }
    }
  }

  const seen=useGrid?new Int32Array(n):null;
  let stamp=0;
  const segA=[0,0],segB=[0,0];

  function nextStamp() {
    if(++stamp===0x7fffffff){seen.fill(0);stamp=1;}
    return stamp;
  }

  function hitsSegment(ax,ay,bx,by,pad,exclude1,exclude2) {
    const sMinX=ax<bx?ax:bx,sMaxX=ax<bx?bx:ax;
    const sMinY=ay<by?ay:by,sMaxY=ay<by?by:ay;
    if(sMaxX<minX||sMinX>maxX||sMaxY<minY||sMinY>maxY)return false;
    segA[0]=ax;segA[1]=ay;segB[0]=bx;segB[1]=by;
    if(!useGrid){
      for(let i=0;i<n;i++){
        const it=items[i];
        if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
        const c=it.c;
        if(exclude1!==undefined&&(c.id===exclude1||c.id===exclude2))continue;
        if(hits(segA,segB,c,pad))return true;
      }
      return false;
    }
    let cx0=Math.floor(sMinX*invCell)-originX;
    let cx1=Math.floor(sMaxX*invCell)-originX;
    let cy0=Math.floor(sMinY*invCell)-originY;
    let cy1=Math.floor(sMaxY*invCell)-originY;
    if(dense){
      if(cx0<0)cx0=0;
      if(cx1>=cols)cx1=cols-1;
      if(cy0<0)cy0=0;
      if(cy1>=rows)cy1=rows-1;
    }
    const mark=nextStamp();
    for(let cy=cy0;cy<=cy1;cy++){
      const rowOffset=dense?cy*cols:0;
      for(let cx=cx0;cx<=cx1;cx++){
        const bucket=dense?grid[rowOffset+cx]:grid.get(cx*1048576+cy);
        if(!bucket)continue;
        for(let k=0;k<bucket.length;k++){
          const idx=bucket[k];
          if(seen[idx]===mark)continue;
          seen[idx]=mark;
          const it=items[idx];
          if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
          const c=it.c;
          if(exclude1!==undefined&&(c.id===exclude1||c.id===exclude2))continue;
          if(hits(segA,segB,c,pad))return true;
        }
      }
    }
    return false;
  }

  function isClear(points,pad,exclude1,exclude2) {
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      if(hitsSegment(a[0],a[1],b[0],b[1],pad,exclude1,exclude2))return false;
    }
    return true;
  }

  function collectBlockers(points,pad,blockersSet) {
    const added=[];
    const mark=useGrid?nextStamp():0;
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      const ax=a[0],ay=a[1],bx=b[0],by=b[1];
      const sMinX=ax<bx?ax:bx,sMaxX=ax<bx?bx:ax;
      const sMinY=ay<by?ay:by,sMaxY=ay<by?by:ay;
      if(sMaxX<minX||sMinX>maxX||sMaxY<minY||sMinY>maxY)continue;
      segA[0]=ax;segA[1]=ay;segB[0]=bx;segB[1]=by;
      if(!useGrid){
        for(let idx=0;idx<n;idx++){
          const it=items[idx];
          if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
          const c=it.c;
          if(blockersSet.has(c)||added.includes(c))continue;
          if(hits(segA,segB,c,pad))added.push(c);
        }
        continue;
      }
      let cx0=Math.floor(sMinX*invCell)-originX;
      let cx1=Math.floor(sMaxX*invCell)-originX;
      let cy0=Math.floor(sMinY*invCell)-originY;
      let cy1=Math.floor(sMaxY*invCell)-originY;
      if(dense){
        if(cx0<0)cx0=0;
        if(cx1>=cols)cx1=cols-1;
        if(cy0<0)cy0=0;
        if(cy1>=rows)cy1=rows-1;
      }
      for(let cy=cy0;cy<=cy1;cy++){
        const rowOffset=dense?cy*cols:0;
        for(let cx=cx0;cx<=cx1;cx++){
          const bucket=dense?grid[rowOffset+cx]:grid.get(cx*1048576+cy);
          if(!bucket)continue;
          for(let k=0;k<bucket.length;k++){
            const idx=bucket[k];
            if(seen[idx]===mark)continue;
            const it=items[idx];
            if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
            const c=it.c;
            if(blockersSet.has(c)){seen[idx]=mark;continue;}
            if(hits(segA,segB,c,pad)){seen[idx]=mark;added.push(c);}
          }
        }
      }
    }
    return added;
  }

  return {hitsSegment,isClear,collectBlockers};
}

function coordinates(start,end,circles,padding,axis) {
  const key=axis?'y':'x';
  return [...new Set([start[axis],end[axis],...circles.flatMap(c=>[c[key]-c.r-padding,c[key]+c.r+padding])])].sort((a,b)=>a-b);
}

function heapPush(heap,entry) {
  let i=heap.length;
  heap.push(entry);
  while(i>0){
    const parent=(i-1)>>1;
    if(heap[parent].score<=entry.score)break;
    heap[i]=heap[parent];
    i=parent;
  }
  heap[i]=entry;
}

function heapPop(heap) {
  const top=heap[0];
  const last=heap.pop();
  const len=heap.length;
  if(len>0){
    let i=0;
    while(true){
      const left=(i<<1)+1;
      if(left>=len)break;
      let smallest=left;
      const right=left+1;
      if(right<len&&heap[right].score<heap[left].score)smallest=right;
      if(last.score<=heap[smallest].score)break;
      heap[i]=heap[smallest];
      i=smallest;
    }
    heap[i]=last;
  }
  return top;
}

function visit(current,ax,ay,next,bx,by,axis,blockerIndex,padding,endX,endY,heap,best,previous,direction,maxCost) {
  if(current.initial&&axis===1&&(by-ay)*direction<-EPS)return;
  const span=axis===0?Math.abs(bx-ax):Math.abs(by-ay);
  const cost=current.cost+span+(axis===current.axis?0:12);
  const score=cost+Math.abs(bx-endX)+Math.abs(by-endY);
  if(score>=maxCost)return;
  const key=next*2+axis;
  if(cost>=(best.get(key)??Infinity))return;
  if(blockerIndex.hitsSegment(ax,ay,bx,by,padding))return;
  best.set(key,cost);previous.set(key,current.key);
  heapPush(heap,{id:next,key,axis,cost,score});
}

function gridRoute(start,end,circles,blockerIndex,padding,direction,maxCost=Infinity) {
  const xs=coordinates(start,end,circles,padding,0),ys=coordinates(start,end,circles,padding,1);
  const nx=xs.length,ny=ys.length;
  const first=ys.indexOf(start[1])*nx+xs.indexOf(start[0]),last=ys.indexOf(end[1])*nx+xs.indexOf(end[0]);
  const endX=end[0],endY=end[1];
  const axis=direction?1:0,key=first*2+axis;
  const heap=[{id:first,key,axis,cost:0,score:0,initial:true}],best=new Map([[key,0]]),previous=new Map();
  while(heap.length){
    const current=heapPop(heap);
    if(current.score>=maxCost)return null;
    if(current.cost!==best.get(current.key))continue;
    if(current.id===last){
      const route=[];
      for(let k=current.key;k!==undefined;k=previous.get(k)){
        const id=Math.floor(k/2);
        route.push([xs[id%nx],ys[Math.floor(id/nx)]]);
      }
      route.reverse();
      return route;
    }
    const id=current.id,ix=id%nx,iy=Math.floor(id/nx);
    const ax=xs[ix],ay=ys[iy];
    if(ix>0)visit(current,ax,ay,id-1,xs[ix-1],ay,0,blockerIndex,padding,endX,endY,heap,best,previous,direction,maxCost);
    if(ix<nx-1)visit(current,ax,ay,id+1,xs[ix+1],ay,0,blockerIndex,padding,endX,endY,heap,best,previous,direction,maxCost);
    if(iy>0)visit(current,ax,ay,id-nx,ax,ys[iy-1],1,blockerIndex,padding,endX,endY,heap,best,previous,direction,maxCost);
    if(iy<ny-1)visit(current,ax,ay,id+nx,ax,ys[iy+1],1,blockerIndex,padding,endX,endY,heap,best,previous,direction,maxCost);
  }
  return null;
}

function simplify(points) {
  const result=[];
  for(const p of points){
    if(result.length&&length(result.at(-1),p)<EPS)continue;
    while(result.length>1){
      const a=result.at(-2),b=result.at(-1);
      if(Math.abs((b[0]-a[0])*(p[1]-b[1])-(b[1]-a[1])*(p[0]-b[0]))>EPS)break;
      result.pop();
    }
    result.push(p);
  }
  return result;
}

function route(start,end,index,padding,direction=0,maxCost=Infinity) {
  const corner=direction&&(end[1]-start[1])*direction>=0?[start[0],end[1]]:[end[0],start[1]];
  let points=[start,corner,end];
  const blockers=new Set();
  const blockerList=[];
  for(;;){
    const added=index.collectBlockers(points,padding,blockers);
    if(!added.length)return simplify(points);
    for(const c of added){blockers.add(c);blockerList.push(c);}
    const blockerIndex=createSpatialIndex(blockerList,padding);
    points=gridRoute(start,end,blockerList,blockerIndex,padding,direction,maxCost);
    if(!points)return null;
  }
}

function frame(origin,normal) {
  const tangent=[normal[1],-normal[0]];
  return {
    local:([x,y])=>[(x-origin[0])*tangent[0]+(y-origin[1])*tangent[1],(x-origin[0])*normal[0]+(y-origin[1])*normal[1]],
    world:([x,y])=>[origin[0]+x*tangent[0]+y*normal[0],origin[1]+x*tangent[1]+y*normal[1]],
  };
}

const circlesIn=(nodes,basis)=>nodes.map(n=>{const [x,y]=basis.local([n.x,n.y]);return {x,y,r:n.card.width/2,id:n.id};});

function departureScore(p) {
  const points=simplify([[0,0],...p]);
  let sum=points.length*24;
  for(let i=1;i<points.length;i++)sum+=length(points[i-1],points[i]);
  return sum;
}

function bestDeparture(stem,target,entries,index,padding,direction) {
  const stemDist=Math.hypot(stem[0],stem[1]);
  const approachOffset=target.r+padding+16;
  const tailLen=padding+16;
  const plans=[];
  for(let i=0;i<entries.length;i++){
    const entry=entries[i];
    const port=[target.x+entry[0]*target.r,target.y+entry[1]*target.r];
    const approach=[target.x+entry[0]*approachOffset,target.y+entry[1]*approachOffset];
    if(!index.isClear([approach,port],padding,target.id))continue;
    const minPoints=Math.abs(stem[0]*port[1]-stem[1]*port[0])>EPS?3:2;
    const minScore=stemDist+Math.abs(approach[0]-stem[0])+Math.abs(approach[1]-stem[1])+tailLen+minPoints*24;
    plans.push({port,approach,minScore});
  }
  plans.sort((a,b)=>a.minScore-b.minScore);
  let best=undefined,bestScore=Infinity;
  for(let i=0;i<plans.length;i++){
    const plan=plans[i];
    if(plan.minScore>=bestScore)break;
    const maxCost=bestScore===Infinity?Infinity:bestScore-stemDist-tailLen-48;
    const body=route(stem,plan.approach,index,padding,direction,maxCost);
    if(!body)continue;
    const candidate=simplify([...body,plan.port]);
    if(Math.abs(candidate[1][0]-stem[0])<EPS&&(candidate[1][1]-stem[1])*direction<-EPS)continue;
    const s=departureScore(candidate);
    if(s<bestScore){bestScore=s;best=candidate;}
  }
  return best;
}

function aroundStartingCouple(target,entries,circles,index,padding) {
  const center=circles.filter(c=>Math.abs(c.y)<EPS&&c.id!==target.id);
  const side=target.x<0?-1:1;
  const below=Math.max(64,...center.map(c=>c.r+padding+16));
  const outside=Math.max(64,...center.map(c=>side*c.x+c.r+padding+16));
  const exit=[[0,0],[0,below],[side*outside,below]];
  if(!index.isClear(exit,padding))return null;
  const rest=bestDeparture(exit.at(-1),target,entries,index,padding,0);
  return rest&&[...exit.slice(0,-1),...rest];
}

function perpendicularRoute(target,entries,index,padding,sign) {
  for(const distance of [64,40])for(const direction of [sign,-sign]){
    const stem=[0,direction*distance];
    if(!index.isClear([[0,0],stem],padding))continue;
    const candidate=bestDeparture(stem,target,entries,index,padding,direction);
    if(candidate)return [[0,0],...candidate];
  }
}

export function routeChild(junction,normal,child,nodes,padding=CLEARANCE,forward=false) {
  const origin=[junction.x,junction.y],basis=frame(origin,normal),circles=circlesIn(nodes,basis);
  const index=createSpatialIndex(circles,padding);
  const target=circles.find(c=>c.id===child.id),sign=forward||target.y>=0?1:-1;
  const entries=[[0,-sign],[target.x>=0?-1:1,0],[0,sign],[target.x>=0?1:-1,0]];
  const around=forward&&target.y<0&&aroundStartingCouple(target,entries,circles,index,padding);
  if(around)return around.map(basis.world);
  const candidate=perpendicularRoute(target,entries,index,padding,sign);
  if(candidate)return candidate.map(basis.world);
  throw new RouteUnavailable(`No clear perpendicular departure for ${child.id}`);
}


function pairPorts(center,radius,id,index,padding,directions) {
  return directions.map(direction=>{
    const port=center.map((value,i)=>value+direction[i]*radius);
    const stub=port.map((value,i)=>value+direction[i]*(padding+16));
    return {port,stub};
  }).filter(({port,stub})=>index.isClear([port,stub],padding,id));
}

function alternatePair(a,b,last,index,padding) {
  const exits=pairPorts([0,0],a.card.width/2,a.id,index,padding,[[1,0],[0,-1],[0,1],[-1,0]]);
  const entries=pairPorts(last,b.card.width/2,b.id,index,padding,[[-1,0],[0,-1],[0,1],[1,0]]);
  for(const from of exits)for(const to of entries){
    const body=route(from.stub,to.stub,index,padding);
    if(body)return simplify([from.port,...body,to.port]);
  }
}

export function routePair(a,b,nodes,padding=CLEARANCE) {
  const dx=b.x-a.x,dy=b.y-a.y,distance=Math.hypot(dx,dy),normal=[-dy/distance,dx/distance];
  const basis=frame([a.x,a.y],normal),circles=circlesIn(nodes,basis),last=basis.local([b.x,b.y]);
  const index=createSpatialIndex(circles,padding);
  const start=[a.card.width/2,0],end=[last[0]-b.card.width/2,0];
  if(index.isClear([start,end],padding,a.id,b.id))return [start,end].map(basis.world);
  const first=[start[0]+padding+16,0],final=[end[0]-padding-16,0];
  const body=route(first,final,index,padding);
  if(body)return simplify([start,...body,end]).map(basis.world);
  const alternate=alternatePair(a,b,last,index,padding);
  if(alternate)return alternate.map(basis.world);
  throw new RouteUnavailable(`No clear parent connector for ${a.id} and ${b.id}`);
}

export function splitConnector(points,nodes=[],parents=[]) {
  let remaining=points.slice(1).reduce((sum,p,i)=>sum+length(points[i],p),0)/2;
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],span=length(a,b);
    if(span<EPS)continue;
    if(remaining>span+EPS){remaining-=span;continue;}
    const x=a[0]+(b[0]-a[0])*remaining/span,y=a[1]+(b[1]-a[1])*remaining/span;
    return {junction:{x,y,normal:[-(b[1]-a[1])/span,(b[0]-a[0])/span]},paths:[bezierPath([...points.slice(0,i),[x,y]],nodes,parents.slice(0,1)),bezierPath([...points.slice(i).reverse(),[x,y]],nodes,parents.slice(1,2))]};
  }
  throw new Error('A parent connector must have positive length');
}
