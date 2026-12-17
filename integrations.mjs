import {rgPath} from '@vscode/ripgrep'
import {repositoryAction} from './github.mjs'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
export const here=fileURLToPath(new URL('.',import.meta.url))
export function githubError(stderr,reason){
 if(/rate limit/i.test(stderr))return 'GitHub rate limit reached. Wait before retrying.'
 if(/401|bad credentials|not logged|auth login/i.test(stderr))return 'GitHub sign-in expired. Reconnect GitHub on this PC.'
 if(/protected branch|GH006|GH013|ruleset/i.test(stderr))return 'GitHub branch protection blocks this change. Push a new branch and open a pull request.'
 if(/409|sha does not match/i.test(stderr))return 'The branch or file changed on GitHub. Read the latest version and try again.'
 if(/403|saml|access denied|permission denied/i.test(stderr))return 'GitHub denied access. Check account permissions and organization SSO.'
 if(/empty repository|repository is empty/i.test(stderr))return 'This repository has no commits yet.'
 if(/404|not found|could not resolve/i.test(stderr))return 'GitHub could not find the repository, branch or path (404). Check its exact spelling and access.'
 if(/422|already exists|no commits between/i.test(stderr))return 'GitHub rejected the request. Check branches, changes and existing pull requests.'
 if(/disabled issues|issues are disabled/i.test(stderr))return 'Issues are disabled for this repository.'
 if(/too large|exceeds/i.test(stderr))return 'GitHub response is too large. Choose a subfolder or smaller file.'
 if(/timeout|timed out|connect|TLS|resolve host|network/i.test(stderr)||reason)return 'GitHub connection timed out or was interrupted. Retry the request.'
 return 'GitHub could not complete this operation. Check the selected repository and requested action.'
}
export function run(cmd,args,cwd,input='',timeout=90000){
 return new Promise((resolve,reject)=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^SLID_SESSION/i.test(k)))
  const pathKey=Object.keys(env).find(k=>k.toLowerCase()==='path')||'PATH'
  env[pathKey]=path.dirname(rgPath)+path.delimiter+(env[pathKey]||'')
  if(cmd==='gh'){
   for(const key of ['GH_TOKEN','GITHUB_TOKEN'])if(process.env[key])env[key]=process.env[key]
   env.GH_PROMPT_DISABLED='1'
  }
  const p=spawn(cmd,args,{cwd,env,shell:false,windowsHide:true,stdio:'pipe'})
  let timedOut=false
  const timer=setTimeout(()=>{timedOut=true;p.kill()},timeout);timer.unref()
  let out='',err=''
  p.stdout.setEncoding('utf8');p.stderr.setEncoding('utf8')
  p.stdout.on('data',b=>{out+=b;if(out.length>1500000)p.kill()})
  p.stderr.on('data',b=>{if(err.length<20000)err+=b})
  p.stdin.on('error',()=>{});p.stdin.end(input)
  p.on('error',e=>{clearTimeout(timer);reject(Error('Could not start '+path.basename(cmd)+' ('+e.code+'). Check the program path.'))})
  p.on('close',(code,signal)=>{
   clearTimeout(timer)
   const name=path.basename(cmd)
   if(timedOut)return reject(Error(name+' exceeded '+Math.round(timeout/1000)+' seconds. Check the current state before retrying.'))
   if(out.length>1500000)return reject(Error(name+' output exceeded 1.5 million characters. Narrow the search.'))
   if(code===0)return resolve(out)
   if(cmd==='gh')return reject(Error(githubError(err,signal)))
   if(/authenticat|login|unauthorized|401/i.test(err))return reject(Error('Authentication required. Check the configured account.'))
   const detail=/CommandNotFoundException|not recognized/i.test(err)?'Program or cmdlet not found.':/PathNotFound|Cannot find path/i.test(err)?'Path not found in the current workspace.':/ParserError|Unexpected token/i.test(err)?'PowerShell syntax error. Use Windows PowerShell 5.1 syntax.':/Access is denied|PermissionDenied/i.test(err)?'Access denied.':/PSSecurityException/i.test(err)?'Script execution blocked by Windows policy.':code===1&&!err.trim()&&args.some(x=>/\brg\b/.test(x))?'Search returned no matches.':'Check the arguments and selected project.'
   reject(Error(name+' exited '+(code??signal)+'. '+detail))
  })
 })
}
function endpoint(url){
 const u=new URL(url)
 if(u.username||u.password||u.hash||u.search||!(u.protocol==='https:'||u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw Error('Use HTTPS or localhost, without embedded credentials')
 return u
}
function auth(env){
 if(!env)return {}
 if(!process.env[env])throw Error('Missing environment variable '+env)
 return {Authorization:'Bearer '+process.env[env]}
}
async function json(url,opts){
 const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(90000),...opts})
 if(!r.ok)throw Error('Upstream HTTP '+r.status)
 return r.json()
}
export async function model(config,prompt){
 const m=config.model??{}
 if(!m.provider||m.provider==='codex'){
  const win=process.platform==='win32'
  const script=win&&path.join(process.env.APPDATA,'npm/node_modules/@openai/codex/bin/codex.js')
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-voice-'))
  try{
   const file=path.join(dir,'answer.json')
   await run(win?process.execPath:'codex',[...(win?[script]:[]),'exec',...(config.voiceTurn?['-c','model_reasoning_effort="low"']:[]),'--ignore-user-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--disable','shell_tool','--output-schema',path.join(here,'schema.json'),'-o',file,...(m.name?['-m',m.name]:[]),'-'],dir,prompt,150000)
   return JSON.parse(fs.readFileSync(file,'utf8'))
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
 }
 if(m.provider==='relay'){
  return json('http://127.0.0.1:47834/reason',{method:'POST',headers:{...auth('SLID_RELAY_KEY'),'Content-Type':'application/json'},body:JSON.stringify({prompt})})
 }
 if(m.provider==='openai'){
  const schema=JSON.parse(fs.readFileSync(path.join(here,'schema.json'),'utf8'))
  const result=await json('https://api.openai.com/v1/responses',{method:'POST',headers:{...auth('OPENAI_API_KEY'),'Content-Type':'application/json'},body:JSON.stringify({model:m.name||'gpt-5-mini',store:false,input:prompt,text:{format:{type:'json_schema',name:'agent_action',strict:true,schema}}})})
  const answer=result.output.flatMap(item=>item.content??[]).find(part=>part.type==='output_text')
  if(!answer)throw Error('No action returned by OpenAI')
  return JSON.parse(answer.text)
 }
 if(m.provider!=='compatible')throw Error('Unknown model provider')
 const url=endpoint(m.url)
 const data=await json(url,{method:'POST',headers:{...auth(m.keyEnv),'Content-Type':'application/json'},body:JSON.stringify({model:m.name,messages:[{role:'user',content:prompt}],response_format:{type:'json_object'},stream:false})})
 return JSON.parse(data.choices[0].message.content)
}
export async function integrations(config,root){
 const clients=[],tools={},status=[]
 const add=(name,description,run)=>{tools[name]={description,run}}
 add('command','Run one OS executable in the project directory. {program:string,args:string[]}. Can change files outside the project with user permissions. Output is shared with the model. Use npm via node and npm-cli.js on Windows, or explicit PowerShell. No secrets.',async a=>{
  if(typeof a.program!=='string'||!a.program.trim()||!Array.isArray(a.args)||a.args.some(x=>typeof x!=='string'||x.includes('\0')))throw Error('Invalid executable or arguments')
  return (await run(a.program,a.args,root)).slice(0,24000)||'Command completed successfully'
 })
 add('git','Local Git operation {action:"status"|"diff"|"stage"|"commit"|"branch"|"push", files?:string[],message?:string,branch?:string}. Push to origin only. Stage named files only. Commit staged files.',async a=>{
  const validBranch=typeof a.branch==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(a.branch)&&!a.branch.includes('..')
  const commands={status:['status','--short'],diff:['diff','--no-ext-diff'],stage:Array.isArray(a.files)&&a.files.length&&a.files.every(x=>typeof x==='string'&&/^[\w.-]+(?:\/[\w.-]+)*$/.test(x)&&!x.split('/').some(p=>/^\.+$/.test(p))&&!/(?:^|\/)\.env|secret|credential|\.pem$/i.test(x))?['--literal-pathspecs','add','--',...a.files]:null,commit:typeof a.message==='string'&&a.message.trim()?['commit','-m',a.message]:null,branch:validBranch?['switch','-c',a.branch]:null,push:validBranch?['push','origin','HEAD:refs/heads/'+a.branch]:null}
  const args=commands[a.action]
  if(!Array.isArray(args))throw Error('Invalid Git operation')
  return await run('git',args,root)||'Git '+a.action+' succeeded'
 })
 add('github_api','GitHub repository REST operation {repo,method:"GET"|"POST"|"PATCH"|"PUT"|"DELETE",endpoint:relative path after repository name,query?:object,body?:object}. Use for workflows, runs, jobs, dispatches, re-runs, cancellations, artifacts, branches, tags, commits, issues, PR reviews, merging, labels, releases, forks, collaborators and repo settings. No secret management.',repositoryAction)
 add('github_write','Publish on GitHub via gh. {repo:string,action:"issue"|"pull"|"comment",title?:string,body:string,base?:string,head?:string,number?:number}. Creates a new issue, draft PR or issue comment.',async a=>{
  if(!realRepo(a.repo)||typeof a.body!=='string'||!a.body.trim())throw Error('Invalid GitHub content')
  const common=['--repo',a.repo,'--body',a.body]
  if(a.action==='comment'&&Number.isSafeInteger(a.number)&&a.number>0)return run('gh',['issue','comment',String(a.number),...common],here)
  if(typeof a.title!=='string'||!a.title.trim())throw Error('Title required')
  if(a.action==='issue')return run('gh',['issue','create','--title',a.title,...common],here)
  if(a.action==='pull'&&[a.base,a.head].every(b=>typeof b==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(b)))return run('gh',['pr','create','--draft','--title',a.title,'--base',a.base,'--head',a.head,...common],here)
  throw Error('Invalid GitHub action')
 })
 add('github','GitHub read via signed-in gh. {repo:string,resource:"overview"|"issues"|"pulls"|"tree"|"file",path?:string}',async a=>{
  const suffix={overview:'',issues:'/issues',pulls:'/pulls',tree:'/contents',file:'/contents'}[a.resource]
  if(typeof suffix!=='string'||!realRepo(a.repo))throw Error('Invalid GitHub request')
  const file=String(a.path??'').trim().replace(/^\.?\/+|\/+$/g,'').replace(/^\.$/,'')
  if(a.resource==='file'&&!file)throw Error('Select a file from the repository tree first.')
  const url='repos/'+a.repo+suffix+(suffix==='/contents'&&file?'/'+safePath(file):'')
  const filter='if type=="array" then .[:100] | map({name,path,title,number,html_url,type}) else {full_name,description,default_branch,encoding,content,type,size} end'
  const out=await run('gh',['api','--hostname','github.com','--method','GET',url,'--jq',filter],here,'',30000).catch(e=>{throw Error('GitHub '+a.resource+' · '+a.repo+(file?' / '+file:'')+' — '+e.message)})
  const data=JSON.parse(out)
  if(a.resource==='file'&&Array.isArray(data))throw Error('This path is a directory. List its tree first.')
  if(data.type==='file'){
   if(a.resource!=='file')throw Error('This path is a file. Request a file read.')
   if(data.encoding!=='base64'||data.size>150000)throw Error('Select a text file under 150 KB.')
   return Buffer.from(data.content,'base64').toString()
  }
  return Array.isArray(data)?data.slice(0,100).map(({name,path,title,number,html_url,type})=>({name,path,title,number,html_url,type})): {name:data.full_name,description:data.description,branch:data.default_branch}
 })
 add('gitlab','GitLab.com read. {repo:"group/project",resource:"issues"|"merge_requests"|"tree"}',a=>{
  const suffix={issues:'issues',merge_requests:'merge_requests',tree:'repository/tree'}[a.resource]
  if(!validRepo(a.repo)||typeof suffix!=='string')throw Error('Invalid GitLab request')
  return json('https://gitlab.com/api/v4/projects/'+encodeURIComponent(a.repo)+'/'+suffix,{headers:auth(process.env.GITLAB_TOKEN?'GITLAB_TOKEN':null)})
 })
 for(const [name,v] of Object.entries(config.tasks??{})){
  if(!Array.isArray(v)||!v.length)throw Error('Invalid task')
  add('task.'+name,'Run fixed task '+JSON.stringify(v)+' with no arguments',()=>run(v[0],v.slice(1),root))
 }
 for(const [name,v] of Object.entries(config.apis??{})){
  const url=endpoint(v.url),method=v.method??'GET'
  if(!['GET','POST'].includes(method))throw Error('Use GET or POST')
  add('api.'+name,method+' '+url+' '+(v.description??''),a=>{
   const u=new URL(url)
   if(method==='GET')u.search=new URLSearchParams(a).toString()
   return json(u,{method,headers:{...auth(v.keyEnv),'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(a):undefined})
  })
 }
 for(const [name,v] of Object.entries(config.mcp??{})){
  const client=new Client({name:'slid-code-voice',version:'0.1.0'})
  try{
   const transport=v.url?new StreamableHTTPClientTransport(endpoint(v.url),{requestInit:{headers:auth(v.keyEnv),redirect:'error'}}):new StdioClientTransport({command:v.command,args:v.args??[],cwd:root,stderr:'ignore',env:{...v.localEnv,...Object.fromEntries((v.passEnv??[]).filter(k=>process.env[k]).map(k=>[k,process.env[k]]))}})
   await client.connect(transport,{timeout:12000})
   const result=await client.listTools({},{timeout:12000})
   for(const t of result.tools) add('mcp.'+name+'.'+t.name,((t.description??'')+' '+JSON.stringify(t.inputSchema)).slice(0,2000),async args=>{
    const r=await client.callTool({name:t.name,arguments:args})
    if(r.isError)throw Error('MCP tool reported an error')
    return r.content
   })
   clients.push(client);status.push({name,online:true,count:result.tools.length})
  }catch(e){
   await client.close().catch(()=>{})
   const code=e.code||e.cause?.code||''
   const error=/401|403|unauthor|forbidden/i.test(e.message)?'Server requires authorization. Check the MCP credentials.':
    /timeout|timed out/i.test(e.message)?'MCP handshake timed out. Retry or check the server.':
    /ENOTFOUND|ECONNREFUSED|CERT|ENOENT/.test(code)?'MCP connection failed ('+code+'). Check the endpoint or installed program.':'MCP handshake failed. Use a Streamable HTTP MCP endpoint.'
   status.push({name,online:false,error})
  }
 }
 let githubRepo=''
 try{
  const origin=(await run('git',['config','--get','remote.origin.url'],root,'',3000)).trim()
  const slug=origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/i)?.[1]?.replace(/\.git$/i,'')
  if(realRepo(slug))githubRepo=slug
 }catch{}
 return {githubRepo,tools,status,close:()=>Promise.allSettled(clients.map(c=>c.close()))}
}
export function realRepo(s){
 return validRepo(s)&&/^[a-z0-9][a-z0-9-]*\//i.test(s)&&!/^(?:owner|user|username|your[-_]?username|your[-_]?org|org|example)\/(?:repo|repository|repo[-_]?name|your[-_]?repo|project)$/i.test(s)
}
function validRepo(s){return typeof s==='string'&&/^[\w.-]+\/[\w.-]+$/.test(s)&&s.split('/').every(x=>!/^\.+$/.test(x))}
function safePath(p){return p.split('/').map(x=>{if(!x||/^\.+$/.test(x)||/\\/.test(x))throw Error('Invalid remote path');return encodeURIComponent(x)}).join('/')}
