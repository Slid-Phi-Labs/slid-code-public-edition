import {TaskService} from './vendor/conductor/tasks.js'
import {runReview} from './vendor/conductor/review.js'
import {workspace} from './workspace.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const exec=promisify(execFile)
const key=id=>createHash('sha256').update(id).digest('hex').slice(0,36)
const fail=msg=>{throw Error(msg)}
async function git(root,args,extra={}){
 try{
  const {stdout}=await exec('git',['-c','core.hooksPath=NUL','-c','core.fsmonitor=false','--literal-pathspecs',...args],{cwd:root,windowsHide:true,timeout:30000,maxBuffer:1200000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',...extra}})
  return stdout
 }catch{fail('Git '+args[0]+' failed. Check the repository, local identity, file sizes and branch state.')}
}
const ref=async(root,...args)=>(await git(root,args)).trim()
const branch=root=>ref(root,'symbolic-ref','--short','HEAD')
const head=root=>ref(root,'rev-parse','HEAD')
const summary=({id,intent,status,branch,review,baseName,mergeCommit})=>({id,intent,status,branch,review,baseName,mergeCommit})
export function conductor(ws,storage,base=path.join(os.homedir(),'Slid-Code-Projects','Conductor')){
 const root=ws.root,repo=path.basename(root)
 const folder=id=>path.join(base,key(root),id)
 const backend={
  async get(id){return storage.all().find(([k])=>k===key(id))?.[1]||null},
  async list(){return storage.all().map(([,t])=>t).sort((a,b)=>b.createdAt-a.createdAt)},
  async put(task){storage.save(key(task.id),task)}
 }
 let active,lock=Promise.resolve()
 async function checkRoot(){
  if(await ref(root,'rev-parse','--show-prefix'))fail('Open the Git repository root first.')
  await head(root);return branch(root)
 }
 async function validate(task){
  const dir=folder(task.id)
  if(await branch(dir)!==task.branch||await head(dir)!==task.base)fail('Task branch changed outside Conductor. Review the branch manually.')
  if(await ref(dir,'rev-parse','--path-format=absolute','--git-common-dir')!==await ref(root,'rev-parse','--path-format=absolute','--git-common-dir'))fail('Task folder no longer belongs to this project.')
  return dir
 }
 async function snapshot(task){
  const dir=await validate(task),w=workspace(dir,true)
  const files=[...new Set((await git(dir,['ls-files','-z','--modified','--deleted','--others','--exclude-standard'])).split('\0').filter(Boolean))]
  if((await git(dir,['diff','--cached','--name-only'])).trim())fail('Task has staged changes. Unstage them before review.')
  if(!files.length||files.length>60)fail('Review requires 1 to 60 changed text files.')
  let bytes=0
  for(const file of files){
   if(file.split('/').some(x=>!x||x.startsWith('.')||/credential|private.?key|password|secret|token|\.pem$|\.key$|\.dpapi$/i.test(x)))fail('Restricted path. Remove it from the task before review.')
   if(fs.existsSync(path.join(dir,file))){
    const data=w.exportFile(file,300000)
    if(data.includes(0)||(bytes+=data.length)>800000)fail('Review supports small text changes only.')
    const scan=await runReview(task,[{path:file,added:0,removed:0,hunks:[data.toString('utf8')]}])
    if(scan.findings.some(f=>f.severity==='block'))fail('Conductor blocked a possible secret. Remove it before review.')
   }
  }
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'slid-review-'))
  const env={GIT_INDEX_FILE:path.join(tmp,'index')}
  try{
   await git(dir,['read-tree',task.base],env)
   await git(dir,['add','--',...files],env)
   const tree=(await git(dir,['write-tree'],env)).trim()
   const diff=[]
   let size=0
   for(const file of files){
    const raw=await git(dir,['diff','--no-ext-diff','--no-textconv','--no-renames',task.base,tree,'--',file])
    if(!raw)continue
    if(/Binary files |^new file mode (120000|160000)/m.test(raw)||(size+=raw.length)>350000)fail('Binary, linked or oversized changes cannot be reviewed here.')
    const hunks=raw.split('\n')
    diff.push({path:file,hunks,added:hunks.filter(x=>/^\+(?!\+\+)/.test(x)).length,removed:hunks.filter(x=>/^-(?!--)/.test(x)).length})
   }
   if(!diff.length)fail('No changes to review.')
   const review=await runReview(task,diff)
   if(review.findings.some(f=>f.severity==='block'))fail('Conductor blocked a possible secret. Remove it before review.')
   return {diff,tree}
  }finally{fs.rmSync(path.join(tmp,'index'),{force:true});fs.rmSync(path.join(tmp,'index.lock'),{force:true});fs.rmdirSync(tmp)}
 }
 const svc=new TaskService({
  getRepo:async()=>({name:repo,defaultBranch:await checkRoot()}),
  async forkForTask(_,id){
   const dir=folder(id),name='conductor/'+id
   const relative=path.relative(root,dir)
   if(relative.split(path.sep)[0]!=='..'&&!path.isAbsolute(relative))fail('Choose a project outside the Conductor worktree folder.')
   fs.mkdirSync(path.dirname(dir),{recursive:true})
   await git(root,['worktree','add','-b',name,dir,active.base])
   return {branch:name,remote:'local',token:''}
  },
  async readFile(){return null},
  async diff(){const result=await snapshot(active);active.tree=result.tree;return result.diff},
  async mergeBranch(){
   const t=active,dir=await validate(t)
   if(await branch(root)!==t.baseName||await head(root)!==t.base||await git(root,['status','--porcelain']))fail('Starting branch changed or has uncommitted files. No merge performed.')
   if((await snapshot(t)).tree!==t.tree)fail('Files changed since review. Review the new diff first.')
   const commit=await ref(dir,'commit-tree',t.tree,'-p',t.base,'-m','Conductor '+t.id)
   await git(dir,['update-ref','refs/heads/'+t.branch,commit,t.base])
   await git(dir,['read-tree',commit])
   try{await git(root,['merge','--ff-only',commit])}
   catch(error){
    await git(dir,['update-ref','refs/heads/'+t.branch,t.base,commit])
    await git(dir,['read-tree',t.base])
    throw error
   }
   return {commit}
  }
 },backend)
 async function action(q){
  if(q.action==='list'){
   let current=''
   try{current=await checkRoot()}catch{}
   return {repo,current,tasks:(await svc.list()).map(summary)}
  }
  if(q.action==='create'){
   if(typeof q.intent!=='string'||!q.intent.trim()||q.intent.length>6000)fail('Describe the task in 1 to 6000 characters.')
   active={baseName:await checkRoot(),base:await head(root)}
   const task=await svc.createIntent(repo,q.intent.trim())
   Object.assign(task,active);await backend.put(task)
   return summary(task)
  }
  if(!/^t-[a-z0-9]+-[a-z0-9]+$/.test(q.id||''))fail('Choose a Conductor task.')
  active=await svc.get(q.id)
  if(!active)fail('Unknown task.')
  if(q.action==='get')return {...summary(active),diff:active.diff,tree:active.tree}
  if(!['open','in_review'].includes(active.status))fail('This task is closed.')
  if(q.action==='open')return {dir:await validate(active),...summary(active)}
  if(q.action==='review'){
   const task=await svc.onPush(active.id)
   task.tree=active.tree;await backend.put(task)
   return {...summary(task),diff:task.diff,tree:task.tree}
  }
  if(q.action==='approve'){
   if(!active.tree||q.tree!==active.tree)fail('Open the reviewed diff before approval.')
   return summary(await svc.approve(active.id))
  }
  if(q.action==='reject')return summary(await svc.reject(active.id))
  fail('Unknown Conductor operation.')
 }
 function run(q){const next=lock.then(()=>action(q));lock=next.catch(()=>{});return next}
 return {run,tools:{
  conductor_tasks:{description:'List local Conductor tasks and branches {}.',run:()=>run({action:'list'})},
  conductor_create:{description:'Create a Conductor task on a separate Git branch {intent}. Ask the user to open it with Build in Conductor before editing. Do not edit the original workspace.',run:({intent})=>run({action:'create',intent})},
  conductor_review:{description:'Run Conductor review on a task {id}. Only a human can merge or reject in the Conductor panel.',run:({id})=>run({action:'review',id})}
 }}
}
