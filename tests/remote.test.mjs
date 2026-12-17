import test from 'node:test'
import assert from 'node:assert/strict'
import {githubFile,prepareRemote,githubRequest} from '../github.mjs'
import {githubError} from '../integrations.mjs'
test('reviewed GitHub update checks exact branch and original SHA',async()=>{
 const actions=[]
 let sha='abc'
 const fake=async q=>{
  actions.push(q)
  if(q.method==='PUT')return {commit:{sha:'new-id'}}
  if(!q.endpoint)return {default_branch:'trunk',permissions:{push:true}}
  return {type:'file',content:Buffer.from('old').toString('base64'),encoding:'base64',size:3,sha}
 }
 const file=await githubFile({repo:'octocat/Hello-World',path:'hello.txt'},fake)
 const task=prepareRemote(file,{repo:file.repo,path:file.path,content:'new'},fake)
 assert.match(task.preview,/trunk/)
 assert.match(task.preview,/\+new/)
 assert.equal(actions.some(x=>x.method==='PUT'),false)
 const result=await task.run()
 assert.equal(result.commit,'new-id')
 assert.equal(actions.at(-1).body.sha,'abc')
 assert.equal(actions.at(-1).body.branch,'trunk')
 sha='unexpected'
 await assert.rejects(task.run(),/changed/)
 assert.equal(actions.filter(x=>x.method==='PUT').length,1)
})
test('GitHub workflow inputs travel on stdin and stay in the selected repo',async()=>{
 const calls=[]
 await githubRequest({repo:'octocat/Hello-World',endpoint:'actions/workflows/test.yml/dispatches',method:'POST',body:{ref:'main'}},async(...args)=>{calls.push(args);return ''})
 const [program,args,,input]=calls[0]
 assert.equal(program,'gh')
 assert.ok(args.includes('repos/octocat/Hello-World/actions/workflows/test.yml/dispatches'))
 assert.equal(JSON.parse(input).ref,'main')
 for(const endpoint of ['../other','actions/secrets','/orgs/foo','keys','actions/runners/registration-token'])await assert.rejects(githubRequest({repo:'octocat/Hello-World',endpoint}))
 assert.match(githubError('HTTP 404'),/404/)
 assert.match(githubError('GH006'),/branch protection/)
})
