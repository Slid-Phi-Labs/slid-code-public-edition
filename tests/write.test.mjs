import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {workspace} from '../workspace.mjs'
import {createAgent} from '../agent.mjs'
import {integrations,model} from '../integrations.mjs'
import {bridge} from '../deploy/bridge.mjs'

test('reviewed workspace writes and a real local git commit',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-review-'))
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true}))
 const w=workspace(dir)
 const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim()
 git('init','-q');git('config','user.email','test@example.invalid');git('config','user.name','Slid Test')
 const links=await integrations({},dir)
 let proposed
 const a=createAgent(w,{},links,async()=>{const reply=proposed;proposed=null;return reply||{text:'complete',tool:''}})
 async function ask(tool,args,allow=true){
  proposed={tool,args:JSON.stringify(args),text:'review'}
  const r=await a.turn({message:tool})
  assert.ok(r.pending)
  const reply=await a.turn({session:r.session,decision:allow?'approve':'reject',approval:r.pending.id})
  assert.equal(reply.text,allow?'complete':'Declined. No action taken.')
  return reply
 }
 await ask('mkdir',{file:'src'})
 await ask('edit',{file:'src/a.js',content:'console.log(46)'})
 await ask('move',{file:'src/a.js',to:'src/b.js'})
 await ask('delete',{file:'src/b.js'},false)
 assert.equal(w.read('src/b.js'),'console.log(46)')
 const r=await ask('command',{program:process.execPath,args:['src/b.js']})
 assert.equal(r.events[0].output.trim(),'46')
 await ask('git',{action:'branch',branch:'review-test'})
 await ask('git',{action:'stage',files:['src/b.js']})
 await ask('git',{action:'commit',message:'Local test'})
 assert.equal(git('show','HEAD:src/b.js'),'console.log(46)')
 await ask('delete',{file:'src/b.js'})
 assert.equal(fs.existsSync(path.join(dir,'src/b.js')),false)
 await assert.rejects(links.tools.github_write.run({repo:'invalid',action:'issue',body:'fail closed'}))
})
test('private model relay authenticates callers before inference',async t=>{
 let calls=0
 const s=bridge('test-key',async(_,prompt)=>{calls++;return {text:prompt,tool:'',args:'{}'}})
 s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>s.close())
 const url='http://127.0.0.1:'+s.address().port+'/reason'
 const request=key=>fetch(url,{method:'POST',headers:{Authorization:'Bearer '+key},body:JSON.stringify({prompt:'hello'})})
 assert.equal((await request('wrong')).status,403)
 assert.equal(calls,0)
 assert.equal((await (await request('test-key')).json()).text,'hello')
 assert.equal(calls,1)
})
test('OpenAI structured response adapter uses no storage',async t=>{
 const old=process.env.OPENAI_API_KEY
 process.env.OPENAI_API_KEY='fixture'
 t.after(()=>{if(old)process.env.OPENAI_API_KEY=old;else delete process.env.OPENAI_API_KEY})
 t.mock.method(globalThis,'fetch',async(url,opts)=>{
  assert.equal(url,'https://api.openai.com/v1/responses')
  const body=JSON.parse(opts.body)
  assert.equal(body.store,false);assert.equal(body.text.format.strict,true)
  return Response.json({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({text:'ready',tool:'',args:'{}'})}]}]})
 })
 assert.equal((await model({model:{provider:'openai'}},'test')).text,'ready')
})
