/** Bounded SVG path subset. Reject arcs/shorthand instead of approximating them. */
export function parseBoundedPath(source, transform = point => point) {
  const text=String(source??'');
  const tokens=text.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g)??[];
  if(text.replace(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?|[\s,]+/g,'') || tokens.length>4096) return null;
  const count={M:2,L:2,H:1,V:1,C:6,Q:4,Z:0};let cursor=0,current={x:0,y:0},start=null,command=null;const commands=[];
  while(cursor<tokens.length){
    if(/^[a-zA-Z]$/.test(tokens[cursor])) command=tokens[cursor++];
    if(!command || !(command.toUpperCase() in count))return null;
    const kind=command.toUpperCase(),relative=command!==kind,n=count[kind];
    if(kind==='Z'){if(!start)return null;commands.push({kind:'close',points:[]});current={...start};command=null;continue;}
    const values=tokens.slice(cursor,cursor+n).map(Number);if(values.length!==n||values.some(v=>!Number.isFinite(v)))return null;cursor+=n;
    let points=[];
    if(kind==='H')points=[{x:values[0]+(relative?current.x:0),y:current.y}];
    else if(kind==='V')points=[{x:current.x,y:values[0]+(relative?current.y:0)}];
    else for(let i=0;i<n;i+=2)points.push({x:values[i]+(relative?current.x:0),y:values[i+1]+(relative?current.y:0)});
    if(!start&&kind!=='M')return null;
    current={...points.at(-1)};if(kind==='M')start={...current};
    commands.push({kind:({M:'move',C:'cubic',Q:'quadratic'})[kind]??'line',points:points.map(transform)});
    if(kind==='M')command=relative?'l':'L';
  }
  return commands.length>1?commands:null;
}
