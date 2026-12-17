import test from 'node:test'
import assert from 'node:assert/strict'
import {createAgent} from '../agent.mjs'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {integrations,realRepo} from '../integrations.mjs'
const ask=async()=>({tool:'github',text:'Which repository?',args:JSON.stringify({repo:'owner/repo',resource:'tree'})})
test('no placeholder approvals or network reads without a target',async t=>{
 const root=await mkdtemp(join(tmpdir(),'slid-no-repo-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const links=await integrations({},root)
 const agent=createAgent({}, {},links,ask)
 const r=await agent.turn({message:'Review my GitHub repository'})
 assert.equal(r.needsRepo,true)
 assert.ok(!r.pending)
 assert.equal(realRepo('OWNER/REPO'),false)
 await assert.rejects(links.tools.github.run({repo:'owner/repo',resource:'tree'}),/Invalid GitHub/)
 await links.close()
})
test('review uses the active repository and waits for approval',async()=>{
 let seen
 const links={githubRepo:'octocat/Hello-World',tools:{github:{description:'Read GitHub',run:a=>{seen=a.repo;return []}}}}
 const agent=createAgent({}, {},links,ask)
 const r=await agent.turn({message:'Look over my repo'})
 assert.match(r.pending.preview,/octocat\/Hello-World/)
 assert.doesNotMatch(r.pending.preview,/owner\/repo/)
 assert.equal(seen,undefined)
 await agent.turn({session:r.session,approval:r.pending.id,decision:'approve'})
 assert.equal(seen,links.githubRepo)
})
test('picker requests a specific GitHub tree without model guessing',async()=>{
 const agent=createAgent({}, {},{tools:{github:{description:'read'}}},()=>{throw Error('Unexpected inference')})
 const r=await agent.turn({message:'Review it',reviewRepo:'octocat/Hello-World'})
 assert.match(r.pending.preview,/octocat\/Hello-World/)
 assert.match(r.pending.preview,/tree/)
 await assert.rejects(agent.turn({message:'Review it',reviewRepo:'owner/repo'}),/Choose/)
})
