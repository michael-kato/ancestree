import {createCircleGrid} from './spatial-index.js';
const GAP=68;

function bounds(people) {
  const left=Math.min(...people.map(p=>p.x-p.card.width/2));
  const right=Math.max(...people.map(p=>p.x+p.card.width/2));
  const top=Math.min(...people.map(p=>p.y-p.card.width/2));
  const bottom=Math.max(...people.map(p=>p.y+p.card.width/2));
  return {left,right,top,bottom,width:right-left};
}

function rowPeople(group) {
  const width=group.reduce((sum,p)=>sum+p.card.width,0)+GAP*(group.length-1);
  let cursor=-width/2;
  return group.map(p=>{
    const x=cursor+p.card.width/2;
    cursor+=p.card.width+GAP;
    return {...p,x,y:0};
  });
}

function childRows(children) {
  const columns=Math.ceil(Math.sqrt(children.length*2.3));
  const rows=[];
  for(let i=0;i<children.length;i+=columns)rows.push(children.slice(i,i+columns));
  return rows;
}

function buildPatch(branch,groups) {
  const people=rowPeople(groups.get(branch.id));
  const children=branch.children.map(child=>buildPatch(child,groups));
  let top=bounds(people).bottom+138;
  for(const [i,row] of childRows(children).entries()){
    const width=row.reduce((sum,p)=>sum+p.box.width,0)+GAP*(row.length-1);
    let left=-width/2+(i%2?55:0);
    let height=0;
    for(const patch of row){
      const dx=left-patch.box.left,dy=top-patch.box.top;
      for(const person of patch.people)people.push({...person,x:person.x+dx,y:person.y+dy});
      left+=patch.box.width+GAP;
      height=Math.max(height,patch.box.bottom-patch.box.top);
    }
    top+=height+GAP;
  }
  return {people,box:bounds(people)};
}

function projectedPatch(patch,axis,distance) {
  const [x,y]=axis;
  return patch.people.map(p=>{
    const outward=distance+p.y;
    const px=p.x*y+x*outward,py=-p.x*x+y*outward;
    return {...p,x:px,y:py,radius:Math.hypot(px,py),angle:Math.atan2(px,-py),free:true};
  });
}

function patchFits(patch,sx,sy,distance,grid,hint) {
  const {left,right,top,bottom}=patch.box;
  const reach=grid.maxRadius+GAP;
  const c0x=left*sy+sx*(distance+top),c0y=-left*sx+sy*(distance+top);
  const c1x=right*sy+sx*(distance+top),c1y=-right*sx+sy*(distance+top);
  const c2x=left*sy+sx*(distance+bottom),c2y=-left*sx+sy*(distance+bottom);
  const c3x=right*sy+sx*(distance+bottom),c3y=-right*sx+sy*(distance+bottom);
  const minX=Math.min(c0x,c1x,c2x,c3x),maxX=Math.max(c0x,c1x,c2x,c3x);
  const minY=Math.min(c0y,c1y,c2y,c3y),maxY=Math.max(c0y,c1y,c2y,c3y);
  if(maxX+reach<grid.minX||minX-reach>grid.maxX||maxY+reach<grid.minY||minY-reach>grid.maxY)return -1;
  const people=patch.people,len=people.length;
  if(hint>=0&&hint<len){
    const p=people[hint],outward=distance+p.y;
    if(grid.hasCollision(p.x*sy+sx*outward,-p.x*sx+sy*outward,p.card.width*0.5))return hint;
  }
  for(let i=0;i<len;i++){
    if(i===hint)continue;
    const p=people[i];
    const outward=distance+p.y;
    const px=p.x*sy+sx*outward,py=-p.x*sx+sy*outward;
    if(grid.hasCollision(px,py,p.card.width*0.5))return i;
  }
  return -1;
}

function placePatch(branch,patch,groups,grid) {
  const group=groups.get(branch.id);
  const dx=group.reduce((sum,p)=>sum+p.x,0),dy=group.reduce((sum,p)=>sum+p.y,0),r=Math.hypot(dx,dy);
  const bearing=Math.atan2(dx/r,-dy/r);
  let hint=0;
  for(let distance=335;distance<=12000;distance+=44)for(const offset of [0,0.12,-0.12,0.24,-0.24,0.36,-0.36]){
    const angle=bearing+offset,sx=Math.sin(angle),sy=-Math.cos(angle);
    const failed=patchFits(patch,sx,sy,distance,grid,hint);
    if(failed!==-1){hint=failed;continue;}
    return projectedPatch(patch,[sx,sy],distance);
  }
}

function turnCouple(group,parent,grid,cohortId,entryById) {
  const [a,b]=group;
  const x=(a.x+b.x)/2,y=(a.y+b.y)/2;
  const px=parent.reduce((sum,p)=>sum+p.x,0)/parent.length;
  const py=parent.reduce((sum,p)=>sum+p.y,0)/parent.length;
  const current=Math.atan2(b.y-a.y,b.x-a.x);
  const turn=Math.atan2(y-py,x-px)+Math.PI/2-current;
  const angle=Math.atan2(Math.sin(2*turn),Math.cos(2*turn))/2;
  const adx=a.x-x,ady=a.y-y,bdx=b.x-x,bdy=b.y-y;
  const ahw=a.card.width*0.5,bhw=b.card.width*0.5;
  for(const amount of [1,0.6,0.3]){
    const cos=Math.cos(angle*amount),sin=Math.sin(angle*amount);
    const ax=x+adx*cos-ady*sin,ay=y+adx*sin+ady*cos;
    if(grid.hasCollision(ax,ay,ahw,cohortId))continue;
    const bx=x+bdx*cos-bdy*sin,by=y+bdx*sin+bdy*cos;
    if(grid.hasCollision(bx,by,bhw,cohortId))continue;
    grid.update(entryById.get(a.id),ax,ay);
    grid.update(entryById.get(b.id),bx,by);
    return [
      {...a,x:ax,y:ay,radius:Math.hypot(ax,ay),angle:Math.atan2(ax,-ay)},
      {...b,x:bx,y:by,radius:Math.hypot(bx,by),angle:Math.atan2(bx,-by)},
    ];
  }
  return group;
}

function orientPairs(tree,placed,packed,grid,entryById) {
  const groups=new Map();
  for(const p of placed){
    if(!groups.has(p.cohort))groups.set(p.cohort,[]);
    groups.get(p.cohort).push(p);
  }
  function visit(branch,parent) {
    let group=groups.get(branch.id);
    if(packed.has(branch.branch)&&branch.depth>=2&&group.length===2){
      group=turnCouple(group,parent,grid,branch.id,entryById);
      groups.set(branch.id,group);
    }
    for(const child of branch.children)visit(child,group);
  }
  visit(tree,null);
  return [...groups.values()].flat();
}

export function packFamilies(nodes,tree,branchIds) {
  const groups=new Map();
  let maxR=0;
  for(const person of nodes){
    if(!groups.has(person.cohort))groups.set(person.cohort,[]);
    groups.get(person.cohort).push(person);
    const r=person.card.width*0.5;
    if(r>maxR)maxR=r;
  }
  const branches=tree.children.filter(branch=>branchIds?branchIds.includes(branch.id):groups.get(branch.id)[0].packed);
  if(!branches.length)return null;
  const packed=new Set(branches.map(branch=>branch.id));
  const placed=nodes.filter(n=>!packed.has(n.branch));
  const grid=createCircleGrid(GAP,maxR,1e-6);
  const entryById=new Map();
  for(const p of placed)entryById.set(p.id,grid.insert(p.x,p.y,p.card.width*0.5,p.cohort));
  for(const branch of branches){
    const patch=buildPatch(branch,groups);
    const people=placePatch(branch,patch,groups,grid);
    if(!people)return null;
    for(const p of people){
      placed.push(p);
      entryById.set(p.id,grid.insert(p.x,p.y,p.card.width*0.5,p.cohort));
    }
  }
  const byId=new Map(orientPairs(tree,placed,packed,grid,entryById).map(p=>[p.id,p]));
  return nodes.map(p=>byId.get(p.id));
}
