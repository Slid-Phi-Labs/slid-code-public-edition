import fs from 'node:fs'
const model=JSON.parse(fs.readFileSync(new URL('./router.json',import.meta.url),'utf8'))
const stop=new Set('a an i my could would can is for the of me you your are in on or please to from using by and at have with do how what want like it this my need get'.split(' '))
function encode(s){
 const t=(s.toLowerCase().match(/[a-z0-9]+/g)||[]).filter(w=>!stop.has(w)).map(w=>w.length>4?w.replace(/(ing|ers|ed|es|s)$/,''):w)
 return [new Set(t),new Set(t.slice(1).map((w,i)=>t[i]+' '+w)),new Set(t.flatMap(w=>Array.from({length:Math.max(w.length-2,0)},(_,i)=>w.slice(i,i+3))))]
}
export function scoreTool(text,name,description){
 const q=encode(text),features=[]
 for(const side of [encode(name),encode(description)]){
  for(let i=0;i<3;i++){
   const a=q[i],b=side[i],n=[...a].filter(x=>b.has(x)).length
   features.push(n/Math.max(1,a.size),n/Math.max(1,b.size),n/Math.sqrt(Math.max(1,a.size*b.size)),Math.log1p(n))
  }
 }
 return features.reduce((v,x,i)=>v+x*model.weights[i],model.bias)
}
export function recommend(text,catalog){
 return Object.entries(catalog).map(([name,d])=>({name,score:scoreTool(text,name,d)})).filter(r=>r.score>model.bias+0.23).sort((a,b)=>b.score-a.score).slice(0,4).map(r=>r.name)
}
