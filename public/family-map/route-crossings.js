import {clearCubicSegments,formatCubicPath} from './curves.js';
import {pathCrossing,traceLink} from './path-crossings.js';
import {createNodeIndex,createTraceIndex} from './spatial-index.js';

function score(trace,traceIndex,nodes,nodeIndex,limit=Infinity) {
  let count=0;
  for(const other of traceIndex.query(trace.bounds)){
    if(other.id===trace.id)continue;
    if(pathCrossing(trace,other,nodes,true,nodeIndex)){
      count+=trace.family===other.family?1:3;
      if(count>=limit)return count;
    }
  }
  return count;
}

function* alternateCurves(link,target,nodes,nodeIndex) {
  const start=link.junction;
  const angle=Math.atan2(start[1]-target.y,start[0]-target.x);
  const radius=target.card.width/2;
  for(const offset of [0,30,-30,60,-60,90,-90,120,-120]){
    const bearing=angle+offset*Math.PI/180;
    const arrival=[Math.cos(bearing),Math.sin(bearing)];
    const end=[target.x+arrival[0]*radius,target.y+arrival[1]*radius];
    const span=Math.hypot(end[0]-start[0],end[1]-start[1]);
    for(const scale of [0.3,0.5,-0.3,-0.5]){
      const a=start.map((value,i)=>value+link.normal[i]*span*scale);
      const b=end.map((value,i)=>value+arrival[i]*span*Math.abs(scale));
      const segments=clearCubicSegments([[start,a,b,end]],nodes,target.id,nodeIndex);
      if(segments)yield segments;
    }
  }
}

function* detours(link,target,nodes,nodeIndex) {
  const start=link.junction,dx=target.x-start[0],dy=target.y-start[1],length=Math.hypot(dx,dy);
  const along=[dx/length,dy/length],across=[-along[1],along[0]];
  const shift=(point,direction,amount)=>point.map((value,i)=>value+direction[i]*amount);
  for(const offset of [-280,280,-140,140]){
    const middle=shift(shift(start,along,length/2),across,offset);
    const ray=[middle[0]-target.x,middle[1]-target.y],span=Math.hypot(...ray);
    const arrival=ray.map(v=>v/span);
    const end=shift([target.x,target.y],arrival,target.card.width/2);
    for(const direction of [1,-1]){
      const handle=Math.min(210,length/4);
      const a=shift(start,link.normal,handle*direction);
      const b=shift(end,arrival,handle);
      const segments=clearCubicSegments([
        [start,a,shift(middle,along,-handle),middle],
        [middle,shift(middle,along,handle),b,end]
      ],nodes,target.id,nodeIndex);
      if(segments)yield segments;
    }
  }
}

function* options(link,target,nodes,nodeIndex) {
  yield* alternateCurves(link,target,nodes,nodeIndex);
  yield* detours(link,target,nodes,nodeIndex);
}

function improveLink(link,traceIndex,nodes,target,nodeIndex) {
  let best=link,bestSegments=null,bestScore=score(link,traceIndex,nodes,nodeIndex);
  if(bestScore===0)return link;
  for(const segments of options(link,target,nodes,nodeIndex)){
    const candidate=traceLink(link,16,segments);
    const cost=score(candidate,traceIndex,nodes,nodeIndex,bestScore);
    if(cost>=bestScore)continue;
    best=candidate;
    bestSegments=segments;
    bestScore=cost;
    if(cost===0)break;
  }
  if(bestSegments)best.d=formatCubicPath(bestSegments);
  return best;
}

export function reduceCrossings(links,nodes,positions,nodeIndex=null) {
  if(!nodes.some(p=>p.free))return;
  const index=nodeIndex||createNodeIndex(nodes);
  const traces=links.map(link=>traceLink(link,16));
  const traceIndex=createTraceIndex(traces);
  for(let round=0;round<2;round++)for(let i=0;i<links.length;i++){
    const link=links[i],target=positions.get(link.target);
    if(!link.junction)continue;
    const best=improveLink(traces[i],traceIndex,nodes,target,index);
    if(best!==traces[i]){
      traces[i]=best;
      traceIndex.update(i,best);
      link.d=best.d;
    }
  }
}
