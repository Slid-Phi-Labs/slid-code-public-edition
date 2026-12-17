import {spawn} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import {vaultPath,crypt} from './vault.mjs'

const sha=data=>createHash('sha256').update(data).digest('hex')
const limit=32*1024*1024
const script=fileURLToPath(new URL('./vendor/gitdepot/bridge.py',import.meta.url))
export function gitDepot(ws,base=path.dirname(vaultPath)){
 const root=path.join(base,'GitDepot',sha(ws.root))
 const settings=path.join(root,'remote.dpapi')
 let child,starting
 function local(){
  if(starting)return starting
  const key=randomBytes(32).toString('hex')
  fs.mkdirSync(root,{recursive:true,mode:0o700})
  const python=path.resolve(path.dirname(script),'../../.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
  const p=child=spawn(fs.existsSync(python)?python:process.platform==='win32'?'python':'python3',['-B','-u',script,root],{cwd:path.dirname(script),stdio:['pipe','pipe','ignore'],windowsHide:true,env:Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|USERPROFILE|LOCALAPPDATA|SYSTEMROOT|TEMP|TMP|WINDIR|HOME)$/i.test(k)))})
  starting=new Promise((resolve,reject)=>{
   const fail=()=>{clearTimeout(timer);if(child===p)child=starting=null;reject(Error('Local GitDepot requires Python 3.11 or newer. Check the desktop installation.'))}
   const timer=setTimeout(()=>{p.kill();fail()},12000)
   p.on('exit',fail);p.on('error',fail);p.stdin.on('error',fail)
   createInterface({input:p.stdout}).once('line',line=>{
    if(!/^\d{1,5}$/.test(line)){p.kill();return fail()}
    clearTimeout(timer);resolve({url:'http://127.0.0.1:'+line,key})
   })
   p.stdin.write(key+'\n')
  })
  return starting
 }
 async function connection(){
  if(!fs.existsSync(settings))return local()
  const data=await crypt(fs.readFileSync(settings),true)
  try{return JSON.parse(data.toString())}finally{data.fill(0)}
 }
 async function request(c,route,body){
  const r=await fetch(c.url+'/api/'+route,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(90000),headers:{Authorization:'Bearer '+c.key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
  if(!r.ok)throw Error('GitDepot HTTP '+r.status+(r.status===401?' · Check the member key.':r.status===403?' · Check team permissions and quota.':''))
  if(route.startsWith('blob/')){
   const parts=[];let n=0
   for await(const b of r.body){n+=b.length;if(n>limit)throw Error('File exceeds the 32 MiB transfer limit.');parts.push(b)}
   return Buffer.concat(parts)
  }
  return r.json()
 }
 async function inventory(c){
  const {team,depots}=await request(c,'depot/list')
  if(!Array.isArray(depots)||!team)throw Error('Invalid GitDepot inventory.')
  return {hub:c.url.startsWith('https:')?c.url:'Local GitDepot',team,items:depots.map(({name,size,sha256,stored_size,has_blob,compression})=>({name,size,sha256,stored_size,has_blob,compression}))}
 }
 async function execute(q){
  if(q.action==='connect'){
   const u=new URL(q.url)
   if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/'||typeof q.key!=='string'||!q.key.trim())throw Error('Enter an HTTPS origin and GitDepot member key.')
   const remote={url:u.origin,key:q.key.trim()}
   const list=await inventory(remote)
   fs.mkdirSync(root,{recursive:true,mode:0o700})
   fs.writeFileSync(settings,await crypt(Buffer.from(JSON.stringify(remote))),{mode:0o600})
   return list
  }
  if(q.action==='local')fs.rmSync(settings,{force:true})
  const c=await connection(),list=await inventory(c)
  if(['list','local'].includes(q.action))return list
  if(q.action==='publish'){
   const data=ws.exportFile(q.file,limit),hash=sha(data)
   const name=q.name||q.file
   if(typeof name!=='string'||!name.trim()||name.length>256||/[\x00-\x1f]/.test(name))throw Error('Choose a short artifact name.')
   if(list.items.some(x=>x.name===name))throw Error('Name already in use. Choose a new version name.')
   const result=await request(c,'depot/publish',{name,sha256:hash,size:data.length,blob_b64:data.toString('base64'),provenance:{source:'Slid Code Voice'}})
   if(result.sha256!==hash||sha(await request(c,'blob/'+hash))!==hash)throw Error('GitDepot verification failed. Inspect the inventory before retrying.')
   return {published:name,size:data.length,sha256:hash,verified:true,hub:list.hub}
  }
  if(q.action==='restore'){
   const item=list.items.find(x=>x.sha256===q.sha256&&x.has_blob)
   if(!item||!/^[0-9a-f]{64}$/.test(q.sha256)||item.size>limit)throw Error('Select an available artifact up to 32 MiB.')
   const data=await request(c,'blob/'+q.sha256)
   if(sha(data)!==q.sha256||data.length!==item.size)throw Error('Artifact verification failed.')
   ws.importFile(q.file,data)
   return {restored:q.file,size:data.length,verified:true}
  }
  throw Error('Unknown GitDepot operation.')
 }
 let tail=Promise.resolve()
 function run(q){const r=tail.then(()=>execute(q));tail=r.catch(()=>{});return r}
 const tools={}
 for(const [action,description] of Object.entries({list:'List GitDepot artifacts in this workspace {}',publish:'Publish one workspace file to the selected GitDepot and verify retrieval {file,name}. Only by explicit request.',restore:'Restore a verified GitDepot artifact to a NEW workspace file {file,sha256}. Never overwrite.'})){
  tools['depot_'+action]={description,run:q=>run({...q,action})}
 }
 return {run,tools,close:()=>child?.stdin.end()}
}
