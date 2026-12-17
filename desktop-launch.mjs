import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const lab=path.join(os.homedir(),'Slid-Code-Projects','Workspace')
if(!process.argv[2]){
 fs.mkdirSync(lab,{recursive:true})
 process.argv.push(lab)
}
process.env.SLID_DESKTOP='1'
let reopened=false
if(!process.env.SLID_PORT&&!process.env.SLID_HEADLESS&&(!process.argv[2]||process.argv[2]===lab)){
 try{
  const r=await fetch('http://127.0.0.1:47849/reopen',{method:'POST',headers:{'X-Slid-Launch':'desktop'},redirect:'error',signal:AbortSignal.timeout(1800)})
  reopened=r.ok&&(await r.json()).opened===true
 }catch{}
}
if(!reopened)await import('./server.mjs')
