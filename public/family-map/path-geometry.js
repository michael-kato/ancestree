export const pathParts=path=>(path.match(/[MLAQC][^MLAQC]+/g)||[]).map(part=>({kind:part[0],values:part.slice(1).match(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/g).map(Number)}));
export const pairs=values=>Array.from({length:values.length/2},(_,i)=>values.slice(i*2,i*2+2));
export function bezierSamples(controls,count=64){
 if(controls.length===4){
  const [p0,p1,p2,p3]=controls;
  const x0=p0[0],y0=p0[1],x1=p1[0],y1=p1[1],x2=p2[0],y2=p2[1],x3=p3[0],y3=p3[1];
  const samples=new Array(count+1);
  for(let step=0;step<=count;step++){
   const t=step/count,u=1-t,uu=u*u,tt=t*t;
   const a=uu*u,b=3*uu*t,c=3*u*tt,d=tt*t;
   samples[step]=[a*x0+b*x1+c*x2+d*x3,a*y0+b*y1+c*y2+d*y3];
  }
  return samples;
 }
 return Array.from({length:count+1},(_,step)=>{
  const t=step/count;let row=controls;
  while(row.length>1)row=row.slice(1).map((p,i)=>p.map((v,a)=>row[i][a]*(1-t)+v*t));
  return row[0];
 });
}
