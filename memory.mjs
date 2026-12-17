import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomBytes,createHash,createCipheriv,createDecipheriv} from 'node:crypto'
import {crypt} from './vault.mjs'

export async function openMemory(base=path.join(process.env.LOCALAPPDATA||os.homedir(),'SlidCodeClean','Sessions')){
 fs.mkdirSync(base,{recursive:true,mode:0o700})
 const file=path.join(base,'key.bin')
 const protect=process.platform==='win32'?crypt:async x=>x
 if(!fs.existsSync(file)){
  const sealed=await protect(randomBytes(32))
  try{fs.writeFileSync(file,sealed,{mode:0o600,flag:'wx'})}catch(e){if(e.code!=='EEXIST')throw e}
 }
 const key=await protect(fs.readFileSync(file),true)
 return (root,scope='desktop')=>{
  const dir=path.join(base,createHash('sha256').update(JSON.stringify([fs.realpathSync(root),scope])).digest('hex'))
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  function location(id){
   if(!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid conversation')
   return path.join(dir,id+'.bin')
  }
  function load(id){
   const bytes=fs.readFileSync(location(id))
   const d=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12))
   d.setAAD(Buffer.from(dir+id));d.setAuthTag(bytes.subarray(12,28))
   return JSON.parse(Buffer.concat([d.update(bytes.subarray(28)),d.final()]).toString())
  }
  return {
   all(){return fs.readdirSync(dir).filter(x=>x.endsWith('.bin')).map(x=>{const id=x.slice(0,-4);return [id,load(id)]})},
   remove(id){fs.rmSync(location(id),{force:true})},
   save(id,state){
    const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv)
    c.setAAD(Buffer.from(dir+id))
    const data=Buffer.concat([c.update(JSON.stringify(state)),c.final()])
    const dest=location(id),tmp=dest+'.tmp'
    fs.writeFileSync(tmp,Buffer.concat([iv,c.getAuthTag(),data]),{mode:0o600,flush:true})
    fs.renameSync(tmp,dest)
   }
  }
 }
}

// Retain all turns on disk. Pack complete records into a bounded prompt.
export function context(history,limit=90000){
 const query=history.findLast(x=>x.role==='user')?.message||''
 const words=new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{4,}/gu)||[])
 const rows=history.map((item,i)=>{
  const text=JSON.stringify(item)
  const compact=text.length>29000?{role:item.role,name:item.name,excerpt:text.slice(0,19000)+' … '+text.slice(-9000)}:item
  const lower=text.toLowerCase()
  const score=(item.role==='user'?3:0)+[...words].slice(0,32).filter(w=>lower.includes(w)).length
  return {i,score,compact,size:JSON.stringify(compact).length+1}
 })
 const chosen=new Map()
 let left=limit-2
 function add(x){if(x&&!chosen.has(x.i)&&x.size<=left){chosen.set(x.i,x.compact);left-=x.size}}
 add(rows.findLast(x=>x.compact.role==='user'));add(rows.at(-1));add(rows[0])
 for(const row of rows.slice(-10).reverse())if(left>16000)add(row)
 for(const row of rows.sort((a,b)=>b.score-a.score||b.i-a.i))add(row)
 return JSON.stringify([...chosen].sort(([a],[b])=>a-b).map(([,r])=>r))
}
