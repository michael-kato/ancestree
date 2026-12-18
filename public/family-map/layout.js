import {isLive,relationshipDistances,displayName,familyGraph,partnerBlocks} from '../tree.js';
import {sectorLayout,polar} from './sectors.js';
import {familyRoute,fanCurve,localFanCurve,circlePort} from './family-routes.js';
import {packFamilies} from './family-packing.js';
import {reduceCrossings} from './route-crossings.js';
import {bezierPath,clearCubicPath} from './curves.js';
import {routeChild,routePair,splitConnector,createRoutingIndex,CLEARANCE,RouteUnavailable} from './routing.js';
import {createNodeIndex} from './spatial-index.js';

export const fullName=d=>d.nickname&&d.given?`${d.given} “${d.nickname}” ${d.surname||''}`.trim():displayName(d)||'Unknown';

const endpoints=e=>e.kind==='parent'?[e.data.parent,e.data.child]:[e.data.a,e.data.b];
const role=(e,from)=>e.kind==='partner'?1:e.data.child===from?0:2;
const familyKey=(e,parents)=>e.kind==='partner'?`pair:${[e.data.a,e.data.b].sort().join('+')}`:`parents:${parents.get(e.data.child).slice().sort().join('+')}`;

function orderedRelatives(id,list,people,family) {
  return list.sort((a,b)=>role(a.edge,id)-role(b.edge,id)||family(a.edge).localeCompare(family(b.edge))||(people.get(a.id).data.birth||'9999').localeCompare(people.get(b.id).data.birth||'9999')||a.id.localeCompare(b.id));
}

function relationIndex(state) {
  const people=new Map([...state.entities].filter(([,p])=>isLive(p)&&p.kind==='person'));
  const adj=new Map([...people.keys()].map(id=>[id,[]]));
  const parents=new Map();
  const edges=[...state.entities.values()].filter(e=>isLive(e)&&e.kind!=='person');
  const edgesById=new Map();
  for(const e of edges){
    edgesById.set(e.id,e);
    const [a,b]=endpoints(e);
    if(!adj.has(a)||!adj.has(b))throw new Error(`Missing person in relationship ${e.id}`);
    adj.get(a).push({id:b,edge:e});adj.get(b).push({id:a,edge:e});
    if(e.kind==='parent'){if(!parents.has(b))parents.set(b,[]);parents.get(b).push(a);}
  }
  const family=e=>familyKey(e,parents);
  for(const [id,list] of adj)orderedRelatives(id,list,people,family);
  const unions=familyGraph(state).unions;
  const unionByChild=new Map();
  const unionsByChild=new Map();
  const unionsByPair=new Map();
  const edgesByUnion=new Map();
  for(const u of unions){
    edgesByUnion.set(u.id,[]);
    for(const c of u.children){
      if(!unionByChild.has(c))unionByChild.set(c,u);
      let list=unionsByChild.get(c);
      if(!list){list=[];unionsByChild.set(c,list);}
      list.push(u);
    }
    if(u.parents.length===2){
      const [p0,p1]=u.parents;
      const key=p0<p1?`${p0}+${p1}`:`${p1}+${p0}`;
      let list=unionsByPair.get(key);
      if(!list){list=[];unionsByPair.set(key,list);}
      list.push(u);
    }
  }
  for(const e of edges){
    if(e.kind==='parent'){
      const list=unionsByChild.get(e.data.child);
      if(!list)continue;
      for(let i=0;i<list.length;i++){
        const u=list[i];
        if(u.parents.includes(e.data.parent))edgesByUnion.get(u.id).push(e);
      }
    }else{
      const a=e.data.a,b=e.data.b;
      const key=a<b?`${a}+${b}`:`${b}+${a}`;
      const list=unionsByPair.get(key);
      if(!list)continue;
      for(let i=0;i<list.length;i++)edgesByUnion.get(list[i].id).push(e);
    }
  }
  return {people,adj,edges,edgesById,family,unions,unionByChild,edgesByUnion};
}

function breadthTree(index,start,maxDepth) {
  const root={id:start,depth:0,children:[],branch:start,family:''};
  const seen=new Set([start]),queue=[root];
  for(const node of queue){
    if(node.depth>=maxDepth)continue;
    for(const relative of index.adj.get(node.id)){
      if(seen.has(relative.id))continue;
      seen.add(relative.id);
      const child={id:relative.id,depth:node.depth+1,children:[],branch:node.depth?node.branch:relative.id,parent:node.id,ref:relative.edge.id,family:index.family(relative.edge)};
      node.children.push(child);queue.push(child);
    }
  }
  return root;
}

export {polar};

function arc(radius,start,end) {
  const p=polar(end,radius);
  return `A${radius},${radius} 0 ${Math.abs(end-start)>Math.PI?1:0},${end>start?1:0} ${p}`;
}

function orderedPartners(state,ids,people) {
  const blocks=partnerBlocks(state,ids.map(id=>people.get(id)));
  return blocks.flatMap(block=>ids.indexOf(block[0])>ids.indexOf(block.at(-1))?block.reverse():block);
}

function familyBlocks(index,start,state) {
  const owner=new Map([...index.people.keys()].map(id=>[id,id]));
  const find=id=>{while(owner.get(id)!==id)id=owner.get(id);return id;};
  for(const union of index.unions){
    const members=union.parents;
    for(const id of members.slice(1))owner.set(find(id),find(members[0]));
  }
  const blocks=new Map();
  for(const id of owner.keys()){
    const key=find(id);
    if(!blocks.has(key))blocks.set(key,[]);
    blocks.get(key).push(id);
  }
  for(const [key,ids] of blocks)if(ids.length>2){
    blocks.set(key,orderedPartners(state,ids,index.people));
  }
  const adj=new Map([...blocks.keys()].map(id=>[id,[]]));
  for(const [id,list] of index.adj)for(const relative of list){
    const a=find(id),b=find(relative.id);
    if(a!==b)adj.get(a).push({...relative,id:b});
  }
  return {blocks,adj,family:index.family,start:find(start)};
}

function connectorLane(parents,nodes,radiusIndex) {
  const ordered=parents.slice().sort((a,b)=>a.angle-b.angle);
  const first=ordered[0],last=ordered.at(-1);
  const band=radiusIndex?(radiusIndex.byRadius.get(first.radius)||[]):nodes.filter(n=>n.radius===first.radius);
  const blocked=band.some(n=>!parents.includes(n)&&n.angle>first.angle&&n.angle<last.angle);
  const maxHalf=radiusIndex?(radiusIndex.maxHalfWidth.get(first.radius)??-Infinity):Math.max(...band.map(n=>n.card.width/2));
  const clearance=maxHalf+40;
  const radius=parents.length>2||blocked?first.radius+clearance:first.radius;
  return {radius,angle:(first.angle+last.angle)/2};
}

function packedParentLane(parents,nodes,nodeIndex) {
  const a=parents[0],b=parents.at(-1),span=Math.hypot(b.x-a.x,b.y-a.y);
  const outward=[(a.y-b.y)/span,(b.x-a.x)/span];
  const clearance=Math.max(...parents.map(p=>p.card.width/2))+40;
  for(const sign of [1,-1]){
    const normal=outward.map(value=>value*sign);
    const shift=(p,amount)=>[p.x+normal[0]*amount,p.y+normal[1]*amount];
    const [x,y]=shift({x:(a.x+b.x)/2,y:(a.y+b.y)/2},clearance);
    const paths=parents.map(p=>{
      const start=shift(p,p.card.width/2),corner=shift(p,clearance);
      return clearCubicPath([[start,corner],[corner,[x,y]]],nodes,p.id,nodeIndex);
    });
    if(paths.every(Boolean))return {paths,junction:{x,y,normal,depth:a.depth}};
  }
  throw new RouteUnavailable('No clear connector for the packed parent group');
}

function familyConnector(parents,nodes,nodeIndex,routingIndex,radiusIndex) {
  const [first,second]=parents;
  if(first.free&&parents.length>2)return packedParentLane(parents,nodes,nodeIndex);
  if(!first.depth||first.free){
    const connector=splitConnector(routePair(first,second,nodes,CLEARANCE,routingIndex),nodes,parents.map(p=>p.id),nodeIndex);
    connector.junction.depth=first.depth;
    return connector;
  }
  const {radius,angle}=connectorLane(parents,nodes,radiusIndex);
  const [x,y]=polar(angle,radius);
  const junction={x,y,angle,radius,depth:first.depth,card:{width:0}};
  const paths=parents.map(p=>{
    if(radius!==first.radius)return `M${circlePort(p,polar(p.angle,radius))}L${polar(p.angle,radius)}${arc(radius,p.angle,angle)}`;
    const direction=angle>p.angle?1:-1,port=p.angle+direction*2*Math.asin(p.card.width/(4*radius));
    return `M${polar(port,radius)}${arc(radius,port,angle)}`;
  });
  return {junction,paths};
}

function directLinks(records,positions,parents,nodes,nodeIndex,routingIndex) {
  return records.map(e=>{
    const [a,b]=endpoints(e),A=positions.get(a),B=positions.get(b),points=routePair(A,B,nodes,CLEARANCE,routingIndex);
    return {id:e.id,source:a,target:b,refs:[e.id],parents,kind:e.kind,type:e.data.type,points,d:bezierPath(points,nodes,[a,b],undefined,nodeIndex)};
  });
}

const parentType=edges=>edges.filter(e=>e.kind==='parent').map(e=>e.data.type).find(type=>type!=='birth');

function familyRecords(union,positions,index) {
  const unionEdges=index.edgesByUnion.get(union.id);
  if(!unionEdges)return [];
  return unionEdges.filter(e=>e.kind!=='parent'||positions.has(e.data.child));
}

function childRoute(junction,child,parents,step,track,nodes,nodeIndex,routingIndex) {
  if(!parents[0].free&&!child.free)return familyRoute(junction,child,step,track,nodes,nodeIndex,routingIndex);
  const normal=junction.normal||polar(junction.angle,1);
  const dot=normal[0]*(child.x-junction.x)+normal[1]*(child.y-junction.y);
  const departure=dot>=0?normal:normal.map(value=>-value);
  return {normal:departure,points:routeChild(junction,departure,child,nodes,CLEARANCE,false,routingIndex)};
}

function childLink(child,{parents,children,junction,records,nodes,step,track,key,nodeIndex,routingIndex,maxHalfWidth}) {
  const edges=records.filter(e=>e.kind==='parent'&&e.data.child===child.id);
  const route=childRoute(junction,child,parents,step,track,nodes,nodeIndex,routingIndex);
  const {normal,points,band}=route;
  const local=child.packed&&junction.depth&&localFanCurve(route,junction,child,nodes,children,nodeIndex);
  const curve=local||((parents[0].depth||children.length>2)&&fanCurve(route,junction,child,nodes,children,nodeIndex,maxHalfWidth));
  return {
    id:`${key}:${child.id}`,source:parents[0].id,target:child.id,refs:edges.map(e=>e.id),
    parents:parents.map(p=>p.id),kind:'parent',type:parentType(edges),family:key,
    junction:[junction.x,junction.y],normal,points,d:curve||bezierPath(points,nodes,[child.id],band,nodeIndex)
  };
}

function unionLinks(union,positions,index,nodes,track,step,nodeIndex,routingIndex,radiusIndex) {
  const parents=union.parents.map(id=>positions.get(id));
  const children=union.children.map(id=>positions.get(id)).filter(Boolean);
  const records=familyRecords(union,positions,index);
  if(!records.length)return [];
  const ids=parents.map(p=>p.id),key=union.id;
  if(!children.length||parents.length<2||(parents.length>2&&!parents[0].depth))return directLinks(records,positions,ids,nodes,nodeIndex,routingIndex);
  const {junction,paths}=familyConnector(parents,nodes,nodeIndex,routingIndex,radiusIndex);
  const links=parents.map((p,i)=>({id:`${key}:${p.id}`,source:p.id,target:p.id,refs:records.filter(e=>endpoints(e).includes(p.id)).map(e=>e.id),parents:ids,kind:'union',type:parentType(records.filter(e=>e.data.parent===p.id)),family:key,d:paths[i]}));
  const family={parents,children,junction,records,nodes,step,track,key,nodeIndex,routingIndex,maxHalfWidth:radiusIndex.maxHalfWidth};
  for(const child of children)links.push(childLink(child,family));
  return links;
}

function buildRadiusIndex(nodes) {
  const byRadius=new Map();
  const maxHalfWidth=new Map();
  for(let i=0;i<nodes.length;i++){
    const n=nodes[i],r=n.radius,half=n.card.width/2;
    let band=byRadius.get(r);
    if(!band){band=[];byRadius.set(r,band);maxHalfWidth.set(r,half);}
    else if(half>maxHalfWidth.get(r))maxHalfWidth.set(r,half);
    band.push(n);
  }
  return {byRadius,maxHalfWidth};
}

function drawFamilies(nodes,step,index,state,start) {
  const positions=new Map(nodes.map(n=>[n.id,n])),distances=relationshipDistances(state,start);
  const routes=[breadthTree(index,start,Infinity)];
  for(const route of routes){
    routes.push(...route.children);
    const n=positions.get(route.id);
    if(n)Object.assign(n,{parent:route.parent,ref:route.ref,distance:distances.get(n.id),more:index.adj.get(n.id).filter(r=>!positions.has(r.id)).length});
  }
  const nodeIndex=createNodeIndex(nodes);
  const routingIndex=createRoutingIndex(nodes,CLEARANCE);
  const radiusIndex=buildRadiusIndex(nodes);
  const visible=index.unions.filter(u=>u.parents.every(id=>positions.has(id)));
  const links=visible.flatMap((union,i)=>unionLinks(union,positions,index,nodes,0.25+0.5*i/Math.max(1,visible.length-1),step,nodeIndex,routingIndex,radiusIndex));
  reduceCrossings(links,nodes,positions,nodeIndex);
  return {nodes,links,other:[],step,beyond:distances.size-nodes.length,disconnected:index.people.size-distances.size};
}

export function relationshipRings(state,start,maxDepth,d3,measure=text=>[...text].length*8) {
  const index=relationIndex(state);
  if(!index.people.has(start))return {nodes:[],links:[],other:[],step:210,beyond:0,disconnected:index.people.size};
  const grouped=familyBlocks(index,start,state);
  const tree=breadthTree(grouped,grouped.start,maxDepth);
  const {nodes:seed,step,packedAncestors}=sectorLayout(tree,index,grouped.blocks,start,d3,measure,fullName);
  const descendants=packFamilies(seed,tree);
  const both=packedAncestors.length?packFamilies(descendants||seed,tree,packedAncestors):null;
  for(const nodes of [both,descendants]){
    if(!nodes)continue;
    try{return drawFamilies(nodes,step,index,state,start);}
    catch(error){if(!(error instanceof RouteUnavailable))throw error;}
  }
  return drawFamilies(seed,step,index,state,start);
}
