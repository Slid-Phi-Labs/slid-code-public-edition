import {createTwoFilesPatch} from 'diff'
import {run,here,realRepo} from './integrations.mjs'
function apiPath(s){
 if(typeof s!=='string'||s.length>500||s.split('/').some(p=>!p||/^\.+$|[\\\0?#]/.test(p)))throw Error('Choose an exact repository path.')
 return s.split('/').map(encodeURIComponent).join('/')
}
export async function githubRequest({repo,method='GET',endpoint='',body,query={}},execute=run){
 if(!realRepo(repo)||!['GET','POST','PATCH','PUT','DELETE'].includes(method))throw Error('Invalid repository request.')
 if(!endpoint&&method!=='GET')throw Error('Changing the repository itself is not supported.')
 if(/(^|\/)(secrets|keys|tokens|registration-token|remove-token|access-tokens|credentials|generate-jitconfig)(\/|$)/i.test(endpoint))throw Error('Manage credentials in GitHub settings.')
 const url='repos/'+repo+(endpoint?'/'+apiPath(endpoint):'')+(Object.keys(query).length?'?'+new URLSearchParams(query):'')
 const args=['api','--hostname','github.com','--method',method,url]
 if(body!==undefined){if(method==='GET')throw Error('Use query parameters for GET.');args.push('--input','-')}
 const raw=await execute('gh',args,here,body===undefined?'':JSON.stringify(body),45000)
 if(!raw.trim())return {ok:true}
 try{return JSON.parse(raw)}catch{return raw.slice(0,12000)}
}
export async function githubFile({repo,path,branch},api=githubRequest){
 const meta=await api({repo})
 const ref=branch||meta.default_branch
 if(!ref)throw Error('No default branch. Initialize the repository first.')
 const data=await api({repo,endpoint:'contents/'+path,query:{ref}})
 if(data.type!=='file'||data.encoding!=='base64'||data.size>100000)throw Error('Choose a UTF-8 file under 100 KB.')
 const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.from(data.content,'base64'))
 if(content.includes('\0'))throw Error('Choose a text file.')
 return {repo,path,branch:ref,sha:data.sha,content,writable:meta.permissions?.push!==false}
}
export function prepareRemote(before,args,api=githubRequest){
 const {repo,path,branch,sha,content,writable}=before
 if(content.length>21000)throw Error('This file is too large for safe whole-file replacement. Clone and open the project to make a local edit.')
 if(!writable)throw Error('This account has read-only access. Choose a writable branch or fork.')
 if(args.repo!==repo||args.path!==path||args.branch&&args.branch!==branch)throw Error('Read the chosen file on this branch first.')
 if(typeof args.content!=='string'||Buffer.byteLength(args.content)>100000||args.content===content)throw Error('Expected changed UTF-8 file content.')
 const message=String(args.message||'Update '+path+' from Slid Code').slice(0,250)
 const preview='Commit to '+repo+' · '+branch+'\n'+message+'\n'+createTwoFilesPatch(path,path,content,args.content)
 return {preview,async run(){
  const current=await githubFile({repo,path,branch},api)
  if(current.sha!==sha||current.content!==content)throw Error('The GitHub file changed. Read it again before committing.')
  const result=await api({repo,endpoint:'contents/'+path,method:'PUT',body:{branch,message,sha,content:Buffer.from(args.content).toString('base64')}})
  if(!result.commit?.sha)throw Error('GitHub did not confirm a commit. Check history before retrying.')
  return {commit:result.commit.sha,url:result.commit.html_url,repo,branch,path}
 }}
}
export async function repositoryAction(a){
 if(!a.endpoint||/^(contents|git\/blobs|git\/trees|git\/commits)(\/|$)/.test(a.endpoint)&&a.method!=='GET')throw Error('Use github_edit for file changes or edit a clone and push it.')
 const result=await githubRequest(a)
 return JSON.stringify(result,(key,value)=>/^(token|secret|password|authorization|access_token|client_secret|private_key)$/i.test(key)?undefined:value).slice(0,20000)
}
