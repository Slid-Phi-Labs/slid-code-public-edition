import {run,here,realRepo} from './integrations.mjs'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {AccessToken} from 'livekit-server-sdk'
export async function fastModel(config,prompt,id='openai/gpt-4.1-mini'){
 const token=new AccessToken(process.env.LIVEKIT_API_KEY,process.env.LIVEKIT_API_SECRET,{identity:'agent',ttl:90})
 token.addInferenceGrant({perform:true})
 const res=await fetch('https://agent-gateway.livekit.cloud/v1/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(70000),headers:{Authorization:'Bearer '+await token.toJwt(),'Content-Type':'application/json'},body:JSON.stringify({model:id,messages:[{role:'system',content:'Respond only in the requested JSON format. Make spoken responses short, natural, and concrete.'},{role:'user',content:prompt}],response_format:{type:'json_object'},stream:false})})
 if(!res.ok)throw Error('LiveKit model HTTP '+res.status)
 const data=await res.json()
 return JSON.parse(data.choices[0].message.content)
}
const gh=(uri,filter)=>run('gh',['api','--hostname','github.com',uri,'--jq',filter],here,'',20000)
export async function check(name,root){
 try{
  if(name==='ollama'){
   const r=await fetch('http://127.0.0.1:11434/v1/models',{signal:AbortSignal.timeout(5000),redirect:'error'})
   if(!r.ok)throw Error('Ollama unavailable')
   return {account:(await r.json()).data.filter(m=>!m.id.includes('embed')).length+' local models'}
  }
  if(name==='github')return {account:(await gh('user','.login')).trim()}
  if(name==='repos')return {repos:(await gh('user/repos?sort=pushed&per_page=100','.[].full_name')).trim().split(/\r?\n/).filter(Boolean)}
  if(name==='git')return {account:(await run('git',['rev-parse','--abbrev-ref','HEAD'],root)).trim()}
  if(name==='gitlab'){
   if(!process.env.GITLAB_TOKEN)return {error:'Set GITLAB_TOKEN to connect GitLab.com.'}
   const r=await fetch('https://gitlab.com/api/v4/user',{headers:{Authorization:'Bearer '+process.env.GITLAB_TOKEN},redirect:'error',signal:AbortSignal.timeout(8000)})
   if(!r.ok)throw Error('GitLab refused this account.')
   return {account:(await r.json()).username}
  }
  if(name==='livekit'){
   const a=await fastModel({},'Return JSON with text equal to ready, tool empty and args equal to "{}".')
   if(!a.text)throw Error('Model did not respond')
   return {account:'OpenAI inference verified'}
  }
  if(name==='aws'&&!process.env.SLID_EC2){
   const out=await run('aws',['sts','get-caller-identity','--profile',process.env.AWS_PROFILE||'default','--query','Account','--output','text','--no-cli-pager'],here,'',12000)
   return {account:'AWS · …'+out.trim().slice(-4)}
  }
  return {error:'Connection not configured'}
 }catch(e){
  if(name==='github'||name==='repos')return {error:e.message}
  return {error:({github:'GitHub sign-in needed. Use gh auth login on the server.',git:'No Git checkout in this workspace.',gitlab:'Check GitLab access.',aws:'AWS sign-in required for AWS.',livekit:'LiveKit inference failed. Check project access.',repos:'Could not load repositories. Check GitHub access.'})[name]||'Check failed'}}
}
export async function checkout(repo){
 if(!realRepo(repo))throw Error('Choose a GitHub repository')
 const base=path.join(os.homedir(),'Slid-Code-Projects')
 fs.mkdirSync(base,{recursive:true})
 const dir=fs.mkdtempSync(path.join(base,repo.replace('/','-')+'-'))
 await run('gh',['repo','clone','https://github.com/'+repo+'.git',dir,'--','--depth=1'],base,'',180000)
 return dir
}
let login
export async function signInAWS(){
 if(process.env.SLID_EC2==='1')throw Error('Desktop login only')
 if(!login)login=run('aws',['login','--profile',process.env.AWS_PROFILE||'default','--no-cli-pager'],here,'',600000)
  .then(()=>check('aws',here),()=>({error:'AWS login expired or failed. Try again.'}))
  .finally(()=>{login=null})
 return login
}
