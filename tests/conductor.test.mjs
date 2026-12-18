import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {workspace} from '../workspace.mjs'
import {openMemory} from '../memory.mjs'
import {conductor} from '../conductor.mjs'
async function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-conductor-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const root=path.join(dir,'fixture');fs.mkdirSync(root)
 const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true}).toString().trim()
 git('init','-q','-b','main');git('config','user.name','Local test');git('config','user.email','fixture@example.org')
 fs.writeFileSync(path.join(root,'note.txt'),'start\n');git('add','note.txt');git('commit','-qm','initial')
 const store=(await openMemory(path.join(dir,'store')))(root,'conductor')
 const make=()=>conductor(workspace(root),store,path.join(dir,'work'))
 const {run,tools}=make(),{id}=await tools.conductor_create.run({intent:'Update note'})
 const task=await run({action:'open',id})
 return {run,make,git,id,root,tools,file:path.join(task.dir,'note.txt')}
}
test('Conductor isolates changes, persists review and only merges reviewed content',async t=>{
 const {run,make,git,id,root,tools,file}=await fixture(t)
 assert.equal(tools.conductor_approve,undefined)
 fs.writeFileSync(file,'change\n')
 const review=await tools.conductor_review.run({id})
 assert.equal(review.status,'in_review')
 assert.equal(review.review.filesChanged,1)
 assert.equal(fs.readFileSync(path.join(root,'note.txt'),'utf8'),'start\n')
 assert.equal((await make().run({action:'get',id})).tree,review.tree)
 fs.writeFileSync(file,'later\n')
 await assert.rejects(run({action:'approve',id,tree:review.tree}),/changed/)
 const second=await run({action:'review',id})
 await assert.rejects(run({action:'approve',id,tree:review.tree}),/reviewed diff/)
 const result=await run({action:'approve',id,tree:second.tree})
 assert.equal(result.status,'merged');assert.equal(git('show','HEAD:note.txt'),'later')
 assert.equal(git('status','--porcelain'),'')
 await assert.rejects(run({action:'reject',id}),/closed/)
})
test('Conductor refuses sensitive files, dirty base and closed tasks',async t=>{
 const {run,id,root,file}=await fixture(t)
 const hidden=path.join(path.dirname(file),'.env')
 fs.writeFileSync(hidden,'test')
 await assert.rejects(run({action:'review',id}),/Restricted/)
 fs.unlinkSync(hidden)
 fs.writeFileSync(file,'test')
 const r=await run({action:'review',id})
 fs.writeFileSync(path.join(root,'note.txt'),'local')
 await assert.rejects(run({action:'approve',id,tree:r.tree}),/uncommitted/)
 assert.equal((await run({action:'reject',id})).status,'rejected')
 assert.equal(fs.readFileSync(file,'utf8'),'test')
 await assert.rejects(run({action:'review',id}),/closed/)
})
