import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import {once} from 'node:events'
import {workspace} from '../workspace.mjs'
import {createAgent} from '../agent.mjs'
import {integrations,here,model} from '../integrations.mjs'
import {SlidCode} from '../sdk.mjs'
const temp=t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-test-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 fs.writeFileSync(path.join(dir,'a.js'),'old')
 return workspace(dir)
}
test('project boundary and stale diff',t=>{
 const w=temp(t)
 for(const f of ['../file','C:/demo','.git/config','nested/../test','.env','a.js:stream','config.local.json','NUL','.aws/credentials']){
  assert.throws(()=>w.prepare({file:f,content:'x'}))
 }
 const p=w.prepare({file:'a.js',content:'new'})
 fs.writeFileSync(path.join(w.root,'a.js'),'concurrent')
 assert.throws(p.run,/changed/)
 assert.equal(w.read('a.js'),'concurrent')
 const target=path.join(w.root,'link.js')
 fs.linkSync(path.join(w.root,'a.js'),target)
 assert.throws(()=>w.read('link.js'))
})
test('external calls require a matching single-use approval and support refusal',async t=>{
 let calls=0
 const links={tools:{example:{description:'test',run(){calls++;return 'ok'}}}}
 const a=createAgent(temp(t),{},links,async()=>calls?{text:'done',tool:''}:{text:'confirm',tool:'example',args:'{}'})
 const first=await a.turn({message:'test'})
 const {session}=first
 await assert.rejects(a.turn({session,decision:'approve',approval:'unrelated'}))
 await a.turn({session,decision:'reject',approval:first.pending.id})
 assert.equal(calls,0)
 const next=await a.turn({session,message:'test'})
 const confirm={session,decision:'approve',approval:next.pending.id}
 assert.equal((await a.turn(confirm)).text,'done')
 await assert.rejects(a.turn(confirm))
 assert.equal(calls,1)
})
test('MCP stdio discovery and bounded read',async t=>{
 const w=temp(t)
 const links=await integrations({mcp:{local:{command:process.execPath,args:[path.join(here,'mcp-server.mjs'),w.root]}}},w.root)
 try{
 assert.equal(links.status[0].online,true)
 assert.equal((await links.tools['mcp.local.read'].run({file:'a.js'}))[0].text,'old')
 await assert.rejects(links.tools['mcp.local.read'].run({file:'../secret'}))
 }finally{await links.close()}
})
test('compatible model, API adapter and SDK over loopback',async t=>{
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const part of req)body+=part
  const data=body?JSON.parse(body):{}
  res.setHeader('Content-Type','application/json')
  if(req.url==='/model')res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({text:'yes',tool:'',args:'{}'})}}]}))
  else if(req.url==='/api/turn')res.end(JSON.stringify({session:'test',request:data}))
  else res.end(JSON.stringify({path:req.url}))
 })
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close())
 const url='http://127.0.0.1:'+server.address().port
 const w=temp(t)
 const l=await integrations({apis:{example:{url:url+'/check'}}},w.root)
 assert.equal((await l.tools['api.example'].run({q:'a b'})).path,'/check?q=a+b')
 assert.equal((await model({model:{provider:'compatible',url:url+'/model',name:'test'}},'hello')).text,'yes')
 const sdk=new SlidCode({url,key:'fixture'})
 assert.equal((await sdk.ask('hello')).request.message,'hello')
 assert.equal((await sdk.review('id',false)).request.decision,'reject')
})
test('tasks use configured arguments only',async t=>{
 const w=temp(t)
 const x=await integrations({tasks:{echo:[process.execPath,'-e','console.log(42)']}},w.root)
 assert.equal((await x.tools['task.echo'].run({command:'unrelated'})).trim(),'42')
 await assert.rejects(x.tools.github.run({repo:'../x',resource:'file'}))
 assert.throws(()=>x.tools.gitlab.run({repo:'x/y',resource:'delete'}))
})
