import {bezierPath,segmentClearance} from './curves.js';
export const CLEARANCE=28;
export class RouteUnavailable extends Error {}
const EPS=1e-7;
const length=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);


function hitsRaw(ax,ay,bx,by,c,padding) {
  const dx=bx-ax,dy=by-ay;
  const len2=dx*dx+dy*dy;
  let t=len2?((c.x-ax)*dx+(c.y-ay)*dy)/len2:0;
  if(t<0)t=0;else if(t>1)t=1;
  const px=ax+t*dx-c.x,py=ay+t*dy-c.y;
  const limit=c.r+padding-EPS;
  return px*px+py*py<limit*limit;
}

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

  function nextStamp() {
    if(++stamp===0x7fffffff){seen.fill(0);stamp=1;}
    return stamp;
  }

  function hitsSegment(ax,ay,bx,by,pad,exclude1,exclude2) {
    const sMinX=ax<bx?ax:bx,sMaxX=ax<bx?bx:ax;
    const sMinY=ay<by?ay:by,sMaxY=ay<by?by:ay;
    if(sMaxX<minX||sMinX>maxX||sMaxY<minY||sMinY>maxY)return false;
    if(!useGrid){
      for(let i=0;i<n;i++){
        const it=items[i];
        if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
        const c=it.c;
        if(exclude1!==undefined&&(c.id===exclude1||c.id===exclude2))continue;
        if(hitsRaw(ax,ay,bx,by,c,pad))return true;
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
          if(hitsRaw(ax,ay,bx,by,c,pad))return true;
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

  function collectWorldBlockers(points,basis,pad,blockersSet,blockerList) {
    let added=0;
    const ox=basis.ox,oy=basis.oy,tx=basis.tx,ty=basis.ty,nx=basis.nx,ny=basis.ny;
    const mark=useGrid?nextStamp():0;
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      const wax=ox+a[0]*tx+a[1]*nx,way=oy+a[0]*ty+a[1]*ny;
      const wbx=ox+b[0]*tx+b[1]*nx,wby=oy+b[0]*ty+b[1]*ny;
      const sMinX=wax<wbx?wax:wbx,sMaxX=wax<wbx?wbx:wax;
      const sMinY=way<wby?way:wby,sMaxY=way<wby?wby:way;
      if(sMaxX<minX||sMinX>maxX||sMaxY<minY||sMinY>maxY)continue;
      if(!useGrid){
        for(let idx=0;idx<n;idx++){
          const it=items[idx];
          if(sMaxX<it.minX||sMinX>it.maxX||sMaxY<it.minY||sMinY>it.maxY)continue;
          const c=it.c;
          if(blockersSet.has(c))continue;
          if(hitsRaw(wax,way,wbx,wby,c,pad)){
            blockersSet.add(c);
            blockerList.push({x:(c.x-ox)*tx+(c.y-oy)*ty,y:(c.x-ox)*nx+(c.y-oy)*ny,r:c.r,id:c.id});
            added++;
          }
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
            if(hitsRaw(wax,way,wbx,wby,c,pad)){
              seen[idx]=mark;
              blockersSet.add(c);
              blockerList.push({x:(c.x-ox)*tx+(c.y-oy)*ty,y:(c.x-ox)*nx+(c.y-oy)*ny,r:c.r,id:c.id});
              added++;
            }
          }
        }
      }
    }
    return added;
  }

  return {padding,hitsSegment,isClear,collectWorldBlockers};
}

export function createRoutingIndex(nodes,padding=CLEARANCE) {
  const circles=new Array(nodes.length);
  for(let i=0;i<nodes.length;i++){
    const n=nodes[i];
    circles[i]={x:n.x,y:n.y,r:n.card.width/2,id:n.id};
  }
  return createSpatialIndex(circles,padding);
}

function createLocalIndexView(worldIndex,basis) {
  const ox=basis.ox,oy=basis.oy,tx=basis.tx,ty=basis.ty,nx=basis.nx,ny=basis.ny;
  return {
    isClear(points,pad,exclude1,exclude2) {
      for(let i=1;i<points.length;i++){
        const a=points[i-1],b=points[i];
        const wax=ox+a[0]*tx+a[1]*nx,way=oy+a[0]*ty+a[1]*ny;
        const wbx=ox+b[0]*tx+b[1]*nx,wby=oy+b[0]*ty+b[1]*ny;
        if(worldIndex.hitsSegment(wax,way,wbx,wby,pad,exclude1,exclude2))return false;
      }
      return true;
    },
    collectBlockers(points,pad,blockersSet,blockerList) {
      return worldIndex.collectWorldBlockers(points,basis,pad,blockersSet,blockerList);
    },
  };
}

function coordinates(start,end,circles,padding,axis) {
  const key=axis?'y':'x';
  return [...new Set([start[axis],end[axis],...circles.flatMap(c=>[c[key]-c.r-padding,c[key]+c.r+padding])])].sort((a,b)=>a-b);
}

let astarBest=new Float64Array(4096);
let astarPrev=new Int32Array(4096);
let astarSeen=new Int32Array(4096);
let astarStamp=0;
let astarHeapKey=new Int32Array(4096);
let astarHeapCost=new Float64Array(4096);
let astarHeapScore=new Float64Array(4096);

function ensureAstarState(totalStates) {
  if(astarBest.length<totalStates){
    let cap=astarBest.length;
    while(cap<totalStates)cap<<=1;
    astarBest=new Float64Array(cap);
    astarPrev=new Int32Array(cap);
    astarSeen=new Int32Array(cap);
    astarStamp=0;
  }
}

function growAstarHeap() {
  const nextCap=astarHeapKey.length<<1;
  const nk=new Int32Array(nextCap);nk.set(astarHeapKey);astarHeapKey=nk;
  const nc=new Float64Array(nextCap);nc.set(astarHeapCost);astarHeapCost=nc;
  const ns=new Float64Array(nextCap);ns.set(astarHeapScore);astarHeapScore=ns;
}

function buildChords(coords,circles,padding,horizontal) {
  const n=coords.length,m=circles.length;
  const chords=new Array(n);
  for(let i=0;i<n;i++){
    const v=coords[i];
    let list=null;
    for(let j=0;j<m;j++){
      const c=circles[j];
      const limit=c.r+padding-EPS;
      const d=v-(horizontal?c.y:c.x);
      if(d>=limit||d<=-limit)continue;
      const half=Math.sqrt(limit*limit-d*d);
      const center=horizontal?c.x:c.y;
      if(!list)list=[];
      list.push(center-half,center+half);
    }
    chords[i]=list;
  }
  return chords;
}

function hitsChord(chords,lo,hi) {
  if(!chords)return false;
  for(let i=0;i<chords.length;i+=2){
    if(lo<chords[i+1]&&hi>chords[i])return true;
  }
  return false;
}

function gridRoute(start,end,circles,padding,direction,maxCost=Infinity) {
  const xs=coordinates(start,end,circles,padding,0),ys=coordinates(start,end,circles,padding,1);
  const nx=xs.length,ny=ys.length;
  const first=ys.indexOf(start[1])*nx+xs.indexOf(start[0]),last=ys.indexOf(end[1])*nx+xs.indexOf(end[0]);
  const endX=end[0],endY=end[1];
  const startAxis=direction?1:0,startKey=(first<<1)|startAxis;
  const totalStates=nx*ny*2;
  ensureAstarState(totalStates);
  if(++astarStamp===0x7fffffff){astarSeen.fill(0);astarStamp=1;}
  const stamp=astarStamp;
  const best=astarBest,previous=astarPrev,seen=astarSeen;
  const rowChords=buildChords(ys,circles,padding,true);
  const colChords=buildChords(xs,circles,padding,false);
  let heapKey=astarHeapKey,heapCost=astarHeapCost,heapScore=astarHeapScore;
  let heapSize=1;
  heapKey[0]=startKey;
  heapCost[0]=0;
  heapScore[0]=0;
  seen[startKey]=stamp;
  best[startKey]=0;
  previous[startKey]=-1;

  let isInitial=true;
  while(heapSize>0){
    const curKey=heapKey[0];
    const curCost=heapCost[0];
    const curScore=heapScore[0];
    heapSize--;
    if(heapSize>0){
      const lastKey=heapKey[heapSize];
      const lastCost=heapCost[heapSize];
      const lastScore=heapScore[heapSize];
      let i=0;
      while(true){
        const left=(i<<1)+1;
        if(left>=heapSize)break;
        let smallest=left;
        const right=left+1;
        if(right<heapSize&&heapScore[right]<heapScore[left])smallest=right;
        if(lastScore<=heapScore[smallest])break;
        heapKey[i]=heapKey[smallest];
        heapCost[i]=heapCost[smallest];
        heapScore[i]=heapScore[smallest];
        i=smallest;
      }
      heapKey[i]=lastKey;
      heapCost[i]=lastCost;
      heapScore[i]=lastScore;
    }
    const initial=isInitial;
    isInitial=false;
    if(curScore>=maxCost)return null;
    if(curCost!==best[curKey])continue;
    const id=curKey>>1;
    if(id===last){
      const route=[];
      for(let k=curKey;k!==-1;k=previous[k]){
        const cell=k>>1;
        route.push([xs[cell%nx],ys[(cell/nx)|0]]);
      }
      route.reverse();
      return route;
    }
    const curAxis=curKey&1;
    const ix=id%nx,iy=(id/nx)|0;
    const ax=xs[ix],ay=ys[iy];
    const turnH=curAxis===0?0:12;
    const turnV=curAxis===1?0:12;
    const dyEnd=Math.abs(ay-endY);
    const dxEnd=Math.abs(ax-endX);
    const rChords=rowChords[iy];
    const cChords=colChords[ix];

    if(ix>0){
      const bx=xs[ix-1];
      const cost=curCost+(ax-bx)+turnH;
      const score=cost+Math.abs(bx-endX)+dyEnd;
      const key=((id-1)<<1);
      if(score<maxCost&&(seen[key]!==stamp||cost<best[key])&&!hitsChord(rChords,bx,ax)){
        seen[key]=stamp;best[key]=cost;previous[key]=curKey;
        if(heapSize===heapKey.length){growAstarHeap();heapKey=astarHeapKey;heapCost=astarHeapCost;heapScore=astarHeapScore;}
        let i=heapSize++;
        while(i>0){const p=(i-1)>>1;if(heapScore[p]<=score)break;heapKey[i]=heapKey[p];heapCost[i]=heapCost[p];heapScore[i]=heapScore[p];i=p;}
        heapKey[i]=key;heapCost[i]=cost;heapScore[i]=score;
      }
    }
    if(ix<nx-1){
      const bx=xs[ix+1];
      const cost=curCost+(bx-ax)+turnH;
      const score=cost+Math.abs(bx-endX)+dyEnd;
      const key=((id+1)<<1);
      if(score<maxCost&&(seen[key]!==stamp||cost<best[key])&&!hitsChord(rChords,ax,bx)){
        seen[key]=stamp;best[key]=cost;previous[key]=curKey;
        if(heapSize===heapKey.length){growAstarHeap();heapKey=astarHeapKey;heapCost=astarHeapCost;heapScore=astarHeapScore;}
        let i=heapSize++;
        while(i>0){const p=(i-1)>>1;if(heapScore[p]<=score)break;heapKey[i]=heapKey[p];heapCost[i]=heapCost[p];heapScore[i]=heapScore[p];i=p;}
        heapKey[i]=key;heapCost[i]=cost;heapScore[i]=score;
      }
    }
    if(iy>0){
      const by=ys[iy-1];
      if(!initial||(by-ay)*direction>=-EPS){
        const cost=curCost+(ay-by)+turnV;
        const score=cost+dxEnd+Math.abs(by-endY);
        const key=((id-nx)<<1)|1;
        if(score<maxCost&&(seen[key]!==stamp||cost<best[key])&&!hitsChord(cChords,by,ay)){
          seen[key]=stamp;best[key]=cost;previous[key]=curKey;
          if(heapSize===heapKey.length){growAstarHeap();heapKey=astarHeapKey;heapCost=astarHeapCost;heapScore=astarHeapScore;}
          let i=heapSize++;
          while(i>0){const p=(i-1)>>1;if(heapScore[p]<=score)break;heapKey[i]=heapKey[p];heapCost[i]=heapCost[p];heapScore[i]=heapScore[p];i=p;}
          heapKey[i]=key;heapCost[i]=cost;heapScore[i]=score;
        }
      }
    }
    if(iy<ny-1){
      const by=ys[iy+1];
      if(!initial||(by-ay)*direction>=-EPS){
        const cost=curCost+(by-ay)+turnV;
        const score=cost+dxEnd+Math.abs(by-endY);
        const key=((id+nx)<<1)|1;
        if(score<maxCost&&(seen[key]!==stamp||cost<best[key])&&!hitsChord(cChords,ay,by)){
          seen[key]=stamp;best[key]=cost;previous[key]=curKey;
          if(heapSize===heapKey.length){growAstarHeap();heapKey=astarHeapKey;heapCost=astarHeapCost;heapScore=astarHeapScore;}
          let i=heapSize++;
          while(i>0){const p=(i-1)>>1;if(heapScore[p]<=score)break;heapKey[i]=heapKey[p];heapCost[i]=heapCost[p];heapScore[i]=heapScore[p];i=p;}
          heapKey[i]=key;heapCost[i]=cost;heapScore[i]=score;
        }
      }
    }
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
    const added=index.collectBlockers(points,padding,blockers,blockerList);
    if(!added)return simplify(points);
    points=gridRoute(start,end,blockerList,padding,direction,maxCost);
    if(!points)return null;
  }
}

function frame(origin,normal) {
  const ox=origin[0],oy=origin[1];
  const nx=normal[0],ny=normal[1];
  const tx=ny,ty=-nx;
  return {
    ox,oy,nx,ny,tx,ty,
    local:([x,y])=>[(x-ox)*tx+(y-oy)*ty,(x-ox)*nx+(y-oy)*ny],
    world:([x,y])=>[ox+x*tx+y*nx,oy+x*ty+y*ny],
  };
}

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

function aroundStartingCouple(target,entries,nodes,basis,index,padding) {
  const ox=basis.ox,oy=basis.oy,tx=basis.tx,ty=basis.ty,nx=basis.nx,ny=basis.ny;
  const side=target.x<0?-1:1;
  let below=64,outside=64;
  for(let i=0;i<nodes.length;i++){
    const n=nodes[i];
    if(n.id===target.id)continue;
    const ly=(n.x-ox)*nx+(n.y-oy)*ny;
    if(Math.abs(ly)>=EPS)continue;
    const lx=(n.x-ox)*tx+(n.y-oy)*ty;
    const r=n.card.width/2;
    const b=r+padding+16;
    const o=side*lx+r+padding+16;
    if(b>below)below=b;
    if(o>outside)outside=o;
  }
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

export function routeChild(junction,normal,child,nodes,padding=CLEARANCE,forward=false,routingIndex=null) {
  const origin=[junction.x,junction.y],basis=frame(origin,normal);
  const worldIndex=routingIndex&&padding<=routingIndex.padding?routingIndex:createRoutingIndex(nodes,padding);
  const index=createLocalIndexView(worldIndex,basis);
  const [tx,ty]=basis.local([child.x,child.y]);
  const target={x:tx,y:ty,r:child.card.width/2,id:child.id},sign=forward||target.y>=0?1:-1;
  const entries=[[0,-sign],[target.x>=0?-1:1,0],[0,sign],[target.x>=0?1:-1,0]];
  const around=forward&&target.y<0&&aroundStartingCouple(target,entries,nodes,basis,index,padding);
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

export function routePair(a,b,nodes,padding=CLEARANCE,routingIndex=null) {
  const dx=b.x-a.x,dy=b.y-a.y,distance=Math.hypot(dx,dy),normal=[-dy/distance,dx/distance];
  const basis=frame([a.x,a.y],normal),last=basis.local([b.x,b.y]);
  const worldIndex=routingIndex&&padding<=routingIndex.padding?routingIndex:createRoutingIndex(nodes,padding);
  const index=createLocalIndexView(worldIndex,basis);
  const start=[a.card.width/2,0],end=[last[0]-b.card.width/2,0];
  if(index.isClear([start,end],padding,a.id,b.id))return [start,end].map(basis.world);
  const first=[start[0]+padding+16,0],final=[end[0]-padding-16,0];
  const body=route(first,final,index,padding);
  if(body)return simplify([start,...body,end]).map(basis.world);
  const alternate=alternatePair(a,b,last,index,padding);
  if(alternate)return alternate.map(basis.world);
  throw new RouteUnavailable(`No clear parent connector for ${a.id} and ${b.id}`);
}

export function splitConnector(points,nodes=[],parents=[],nodeIndex=null) {
  let remaining=points.slice(1).reduce((sum,p,i)=>sum+length(points[i],p),0)/2;
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],span=length(a,b);
    if(span<EPS)continue;
    if(remaining>span+EPS){remaining-=span;continue;}
    const x=a[0]+(b[0]-a[0])*remaining/span,y=a[1]+(b[1]-a[1])*remaining/span;
    return {junction:{x,y,normal:[-(b[1]-a[1])/span,(b[0]-a[0])/span]},paths:[bezierPath([...points.slice(0,i),[x,y]],nodes,parents.slice(0,1),undefined,nodeIndex),bezierPath([...points.slice(i).reverse(),[x,y]],nodes,parents.slice(1,2),undefined,nodeIndex)]};
  }
  throw new Error('A parent connector must have positive length');
}
