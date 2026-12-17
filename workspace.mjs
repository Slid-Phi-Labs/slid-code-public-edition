import {preview} from './preview.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID, createHash} from 'node:crypto'
import {createTwoFilesPatch} from 'diff'
const deny = /^(?:Sessions|Vault|AppData|SlidCodeClean|SlidCode|\.git|\.env.*|\.ssh|\.aws|\.npmrc|\.netrc|\.codex|\.vscode|node_modules|dist|target|\.venv|config\.local\.json|.*(?:credential|secret|token|password|private[-_]?key|id_rsa).*|.*\.(?:pem|key|pfx|p12|dpapi|kdbx))$/i
const digest = s=>createHash('sha256').update(s).digest('hex')
export function workspace(dir,shallow=false) {
 const root=fs.realpathSync(dir)
 if (!fs.statSync(root).isDirectory() || root===path.parse(root).root) throw Error('Choose a project directory')
 function resolve(file,missing=false,folder=false){
  if(typeof file!=='string'||!file||file.length>500)throw Error('Invalid path')
  let full=root
  const parts=file.split(/[\\/]/)
  for(const [i,p] of parts.entries()){
   if(!p||deny.test(p)||/[. ]$|[:~\x00-\x1f*?"<>|]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))throw Error('Restricted path')
   full=path.join(full,p)
   const st=fs.lstatSync(full,{throwIfNoEntry:false})
   if(!st&&missing&&i===parts.length-1)break
   if(!st||st.isSymbolicLink()||st.nlink>1&&st.isFile()||!fs.realpathSync(full).startsWith(root+path.sep))throw Error('Missing or linked path')
   if(i===parts.length-1&&!(folder?st.isDirectory():st.isFile()))throw Error('Expected a regular file')
  }
  return full
 }
 function directory(folder=''){
  const target=folder?resolve(folder,false,true):root
  return fs.readdirSync(target,{withFileTypes:true}).filter(e=>!deny.test(e.name)&&!e.isSymbolicLink()&&(e.isDirectory()||e.isFile())).slice(0,500).map(e=>(folder?folder+'/':'')+e.name+(e.isDirectory()?'/':''))
 }
 function list(){
  if(shallow)return directory()
  const out=[],queue=[''];let dirs=0
  while(queue.length&&out.length<400&&dirs++<150){
   const dir=queue.shift()
   for(const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){
    if(deny.test(e.name)||e.isSymbolicLink()||out.length>=400)continue
    const f=dir+e.name
    if(e.isDirectory())queue.push(f+'/')
    if(e.isFile())out.push(f)
   }
  }
  return out
 }
 function read(file){
  const p=resolve(file)
  if(fs.statSync(p).size>64000)throw Error('Use a text file under 64 KB')
  const s=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(p))
  if(s.includes('\0'))throw Error('Binary file')
  return s
 }
 function prepare({file,content}){
  const p=resolve(file,true),before=fs.existsSync(p)?read(file):null
  if(typeof content!=='string'||Buffer.byteLength(content)>64000||content.includes('\0')||content===before)throw Error('Invalid or unchanged edit')
  const patch=createTwoFilesPatch(file,file,before??'',content,before===null?'new file':'before','after')
  return {preview:patch,run(){
   if(resolve(file,true)!==p||(fs.existsSync(p)?read(file):null)!==before)throw Error('File changed since review. Request a fresh diff.')
   if(before===null)fs.writeFileSync(p,content,{flag:'wx'})
   else{
    const tmp=p+'.'+randomUUID()
    try{fs.writeFileSync(tmp,content,{flag:'wx',mode:fs.statSync(p).mode});fs.renameSync(tmp,p)}
    finally{fs.rmSync(tmp,{force:true})}
   }
   return 'Saved '+file+' ('+digest(read(file)).slice(0,10)+')'
  }}
 }
 function change(op,{file,to}){
  const src=resolve(file,op==='mkdir')
  const empty=target=>{if(fs.lstatSync(target,{throwIfNoEntry:false}))throw Error('Destination exists')}
  if(op==='mkdir'){
   empty(src)
   return {preview:'Create directory '+file,run(){if(resolve(file,true)!==src)throw Error('Path changed');fs.mkdirSync(src);return 'Created '+file}}
  }
  const before=read(file)
  const dest=op==='move'?resolve(to,true):null
  if(dest)empty(dest)
  if(!dest&&op!=='delete')throw Error('Unknown operation')
  return {preview:dest?'Move '+file+' to '+to:createTwoFilesPatch(file,'/dev/null',before,'','delete',''),run(){
   if(resolve(file)!==src||read(file)!==before)throw Error('File changed since review')
   if(dest){
    if(resolve(to,true)!==dest)throw Error('Path changed')
    fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL)
   }
   fs.unlinkSync(src)
   return dest?'Moved '+file+' to '+to:'Deleted '+file
  }}
 }
 function exportFile(file,limit){
  const p=resolve(file)
  if(fs.statSync(p).size>limit)throw Error('File exceeds 32 MiB.')
  return fs.readFileSync(p)
 }
 function importFile(file,data){
  const p=resolve(file,true)
  if(fs.existsSync(p))throw Error('Destination already exists. Choose a new filename.')
  fs.writeFileSync(p,data,{flag:'wx',mode:0o600})
 }
 return {root,list,directory,read,prepare,change,exportFile,importFile,preview:q=>preview(resolve,q)}
}
