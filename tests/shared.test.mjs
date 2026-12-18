import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {openMemory,context} from '../memory.mjs'
import {createAgent} from '../agent.mjs'
import {workspace} from '../workspace.mjs'
import {envelope} from '../mail.mjs'
function temp(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-memory-'))
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true}))
 return dir
}
const final=text=>({text,tool:'',args:'{}'})
test('history survives restart and 24 turns, stays encrypted and deletes permanently',async t=>{
 const dir=temp(t),store=await openMemory(dir),ws=workspace(dir)
 const build=()=>createAgent(ws,{}, {tools:{}},async()=>final('answer'),store(dir))
 const a=build(),{session}=await a.turn({message:'a memorable marker'})
 for(let j=0;j<30;j++)await a.turn({session,message:'next '+j})
 const b=build()
 assert.equal(b.manage({session,action:'get'}).history.length,62)
 assert.equal(store(dir,'other').all().length,0)
 const file=fs.readdirSync(dir,{recursive:true}).find(n=>n.endsWith(session+'.bin'))
 assert.ok(!fs.readFileSync(path.join(dir,file)).includes('memorable marker'))
 b.manage({session,action:'delete'});assert.equal(build().manage().items.length,0)
})
test('distinct models speak serially, wait for approval and see prior answer',async()=>{
 let order=[]
 const a=createAgent({}, {}, {tools:{example:{description:'example',run:()=>{order.push('approved');return 'ok'}}}})
 const pair=[{name:'first',infer:async()=>{order.push('first');return order.length===1?{text:'Check',tool:'example',args:'{}'}:final('prior insight')}},{name:'second',infer:async prompt=>{assert.ok(prompt.includes('prior insight'));order.push('second');return final('another idea')}}]
 const r=await a.turn({message:'work'},null,pair)
 assert.deepEqual(order,['first'])
 const done=await a.turn({session:r.session,decision:'approve',approval:r.pending.id},null,pair)
 assert.deepEqual(order,['first','approved','first','second'])
 assert.equal(done.answers.length,2)
 await assert.rejects(a.turn({message:'x'},null,[{name:'openai/gpt-4.1-mini'},{name:'gpt-4.1-mini'}]),/different/)
})
test('server completes approved work after caller leaves, mail always pauses',async()=>{
 let count=0
 const a=createAgent({}, {}, {tools:{example:{description:'test',run:()=>++count},mail_send:{description:'test',run:()=>assert.fail()}}},async()=>({text:'test',tool:count===12?'mail_send':'example',args:'{}'}))
 const promise=a.turn({message:'continue',mode:'all'})
 assert.ok(a.active())
 const r=await promise
 assert.equal(count,12);assert.equal(r.pending.tool,'mail_send');assert.ok(!a.active())
})
test('mail headers and file previews reject injection and restricted paths',async t=>{
 const dir=temp(t),ws=workspace(dir)
 assert.throws(()=>envelope('mail@test.org',{to:'a@test.com\r\nBcc: x@test.org',subject:'x',text:'y'}))
 fs.writeFileSync(path.join(dir,'hello.txt'),'ready')
 assert.equal((await ws.preview({file:'hello.txt'})).text,'ready')
 assert.ok(!('text' in await ws.preview({file:'hello.txt',info:true})))
 for(const file of ['../dir','.env','Vault/test','Sessions/test'])await assert.rejects(ws.preview({file}))
})
test('bounded context keeps first and latest instructions as valid JSON',()=>{
 const rows=[{role:'user',message:'first'},...Array.from({length:80},()=>({role:'tool',result:'x'.repeat(24000)})),{role:'user',message:'latest'}]
 const text=context(rows)
 assert.ok(text.length<=90000);assert.equal(JSON.parse(text)[0].message,'first');assert.equal(JSON.parse(text).at(-1).message,'latest')
})
import {conversation} from '../web/call.js'
test('MMSW playback waits for final audio frame before changing voices',async t=>{
 let socket,ended=0
 const original=new Map(),sent=[],nodes=[]
 const mock=(name,v)=>{original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{configurable:true,value:v})}
 t.after(()=>{for(const [k,v] of original)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k]})
 mock('navigator',{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[{}],getTracks:()=>[]})}})
 mock('location',{host:'localhost'})
 mock('AudioContext',class{
  audioWorklet={addModule:async()=>{}}
  currentTime=0
  async resume(){}
  async close(){}
  createMediaStreamSource(){return {connect(){},disconnect(){}}}
  createBuffer(){return {getChannelData:()=>new Float32Array(2),duration:.01}}
  createBufferSource(){const node={start(){},stop(){},connect(){}};nodes.push(node);return node}
 })
 mock('AudioWorkletNode',class{port={};connect(){}disconnect(){}})
 mock('WebSocket',class{constructor(){socket=this}readyState=1;close(){}send(data){sent.push(JSON.parse(data))}})
 const call=conversation('test',{ready(){},voice:()=>'',speaking(){},idle(){ended++},end(){}})
 await call.start()
 const deliver=m=>socket.onmessage({data:JSON.stringify(m)})
 deliver({kind:'ready'})
 call.speak([{voice:'one',text:'A'},{voice:'two',text:'B'}])
 deliver({kind:'audio',turn:1,pcm:'AAAAAA=='})
 deliver({kind:'done',turn:1})
 assert.deepEqual(sent.map(x=>x.voice),['one'])
 nodes[0].onended()
 assert.deepEqual(sent.map(x=>x.voice),['one','two'])
 deliver({kind:'done',turn:2})
 assert.equal(ended,1)
 call.close()
})
import {gitDepot} from '../depot.mjs'
import {run} from '../integrations.mjs'
test('GitDepot real Hub binary round trip, restart, isolation and overwrite refusal',async t=>{
 const dir=temp(t),base=temp(t),ws=workspace(dir)
 const bytes=Buffer.from([255,0,1,63,4])
 fs.writeFileSync(path.join(dir,'sample.bin'),bytes)
 const d=gitDepot(ws,base);t.after(()=>d.close())
 const item=await d.run({action:'publish',file:'sample.bin'})
 assert.equal(item.verified,true)
 await assert.rejects(d.run({action:'publish',file:'sample.bin'}),/Name already/)
 d.close()
 const d2=gitDepot(ws,base);t.after(()=>d2.close())
 const [saved]=(await d2.run({action:'list'})).items
 assert.equal(saved.sha256,item.sha256)
 await d2.run({action:'restore',file:'copy.bin',sha256:item.sha256})
 assert.deepEqual(fs.readFileSync(path.join(dir,'copy.bin')),bytes)
 await assert.rejects(d2.run({action:'restore',file:'sample.bin',sha256:item.sha256}),/already/)
 const other=gitDepot(workspace(temp(t)),base);t.after(()=>other.close())
 assert.deepEqual((await other.run({action:'list'})).items,[])
})
test('command runner distinguishes timeout from exit status',async()=>{
 await assert.rejects(run(process.execPath,['-e','process.exit(7)'],process.cwd()),/exited 7/)
 await assert.rejects(run(process.execPath,['-e','setTimeout(()=>{},10000)'],process.cwd(),'',150),/exceeded/)
})

test('away build shares a real file and returns to the primary for verification',async t=>{
 const dir=temp(t),ws=workspace(dir),agent=createAgent(ws,{},{tools:{}})
 const file='feature.txt',target=path.join(dir,file),steps=[]
 const edit=content=>({text:'Update',tool:'edit',args:JSON.stringify({file,content})})
 let a=0,b=0
 const pair=[{name:'A1',infer:async prompt=>{
  if(++a===1)return edit('base')
  if(a===2)return final('Implemented base')
  assert.match(prompt,/Checked base/);assert.equal(fs.readFileSync(target,'utf8'),'base + tests')
  return final('Verified')
 }},{name:'A2',infer:async prompt=>{
  assert.match(prompt,/Implemented base/)
  if(++b===1)return {text:'Inspect',tool:'read',args:JSON.stringify({file})}
  if(b===2)return edit('base + tests')
  return final('Checked base')
 }}]
 const result=await agent.turn({message:'Build and check feature',away:true,mode:'edits'},null,pair,x=>steps.push(x.speaker))
 assert.deepEqual(steps,['A1','A2'])
 assert.deepEqual(result.answers.map(x=>x.speaker),['A1','A2','A1'])
 assert.equal(result.text,'Verified')
})
test('returning during an away build stops handoff before A2 runs',async()=>{
 const agent=createAgent({}, {}, {tools:{}})
 const {session}=agent.manage({action:'create'})
 let called=false
 const pair=[{name:'A1',infer:async()=>{agent.manage({session,action:'pause'});return final('done')}},{name:'A2',infer:async()=>{called=true;return final('unexpected')}}]
 await agent.turn({message:'Build',session,away:true},null,pair)
 assert.equal(called,false)
 assert.equal(agent.active(),false)
})
