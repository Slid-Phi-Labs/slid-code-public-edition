import {test} from 'node:test'
import assert from 'node:assert/strict'
import {conversation,turnDelay} from '../web/call.js'

async function rig(t,delay=1100){
 const log=[],requests=[],nodes=[],original=new Map()
 let ws,worklet,clock=0
 t.mock.timers.enable({apis:['setTimeout','setInterval']})
 const mock=(name,value)=>{
  original.set(name,Object.getOwnPropertyDescriptor(globalThis,name))
  Object.defineProperty(globalThis,name,{configurable:true,value})
 }
 mock('navigator',{mediaDevices:{getUserMedia:async()=>({getAudioTracks:()=>[{}],getTracks:()=>[]})}})
 mock('location',{host:'local.test'})
 mock('performance',{now:()=>clock})
 mock('AudioContext',class{
  audioWorklet={addModule:async()=>{}}
  get currentTime(){return clock/1000}
  async resume(){}
  async close(){}
  createMediaStreamSource(){return {connect(){},disconnect(){}}}
  createBuffer(){return {getChannelData:()=>new Float32Array(2),duration:.15}}
  createBufferSource(){
   const node={start(at){node.startAt=at},stop(){node.stopped=true},connect(){}}
   nodes.push(node);return node
  }
  createAnalyser(){return {connect(){},disconnect(){},getFloatTimeDomainData(a){a.fill(.25)}}}
 })
 mock('AudioWorkletNode',class{constructor(){worklet=this}port={};connect(){}disconnect(){}})
 mock('WebSocket',class{constructor(){ws=this}readyState=1;close(){}send(data){if(typeof data==='string')requests.push(JSON.parse(data))}})
 const hooks=Object.fromEntries(['ready','partial','end','interrupt','message','speaking','silence','level','idle','error'].map(k=>[k,(...args)=>log.push([k,...args])]))
 const call=conversation('test',{...hooks,voice:()=>'',delay:()=>delay})
 t.after(()=>{
  call.close()
  for(const [k,v] of original)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k]
 })
 await call.start()
 const message=(kind,text,extra)=>ws.onmessage({data:JSON.stringify({kind,text,...extra})})
 const tick=ms=>{clock+=ms;t.mock.timers.tick(ms)}
 const level=value=>worklet.port.onmessage({data:new Int16Array(320).fill(value).buffer})
 const entries=k=>log.filter(([n])=>n===k).map(([,v])=>v)
 message('ready')
 return {call,log,nodes,requests,message,tick,entries,level,setDelay(value){delay=value;call.retime()}}
}

test('fragmented request stays together across pauses and provider boundaries',async t=>{
 const {message,tick,entries}=await rig(t)
 message('final','Well.');message('boundary');tick(5000)
 message('final',"What we’re gonna have to do is");message('boundary');tick(2100)
 message('onset');tick(1000);message('partial','clean up');tick(1500)
 assert.deepEqual(entries('message'),[])
 message('final','clean up the UI');message('boundary');tick(800)
 message('onset');message('partial','of this app');tick(900)
 message('final','of this app.');message('boundary');tick(1099)
 assert.deepEqual(entries('message'),[])
 tick(1)
 assert.deepEqual(entries('message'),["Well. What we’re gonna have to do is clean up the UI of this app."])
 assert.deepEqual(entries('interrupt'),[undefined])
})
test('manual speech holds across pauses and send waits for a stable final',async t=>{
 const {message,tick,entries,call}=await rig(t,-1)
 message('final','Check files');message('boundary');tick(50000)
 message('partial','and');call.flush();tick(200)
 assert.deepEqual(entries('message'),[])
 message('final','and Git.');tick(500)
 assert.deepEqual(entries('message'),['Check files and Git.'])
 call.flush();tick(100)
 assert.equal(entries('message').length,1)
})
test('changing timing cancels the old deadline, approval pause cancels speech',async t=>{
 const {message,tick,entries,call,setDelay}=await rig(t,300)
 message('final','Please send');tick(100);setDelay(-1);tick(10000)
 assert.deepEqual(entries('message'),[])
 setDelay(2200);tick(2150);call.pause(true);message('final','muted');tick(2000);call.pause(false);tick(3000)
 assert.deepEqual(entries('message'),[])
 message('final','Stop.');assert.deepEqual(entries('message'),['Stop.'])
 assert.equal(turnDelay('What comes next?',300),300)
})
test('resumed local microphone activity protects a pending turn before network STT',async t=>{
 const {message,tick,entries,level,log}=await rig(t,300)
 message('final','Label this button');tick(280);level(8192);tick(50)
 assert.deepEqual(entries('message'),[])
 assert.ok(log.some(([kind,name,rms])=>kind==='level'&&name==='You'&&rms===.25))
 message('partial','open');message('final','Open folder');tick(310)
 assert.deepEqual(entries('message'),['Label this button Open folder'])
})
test('model labels follow audio, ignore stale frames and stop on user speech',async t=>{
 const {message,tick,entries,call,nodes,requests,log}=await rig(t)
 call.speak([{text:'One',voice:'v1',speaker:'Alpha'},{text:'Two',voice:'v2',speaker:'Beta'}])
 assert.deepEqual(entries('speaking'),[])
 const audio=turn=>message('audio',null,{turn,pcm:'AAAAAA=='})
 audio(1);message('done',null,{turn:1});tick(20)
 assert.equal(requests.length,1);assert.deepEqual(entries('speaking'),[])
 tick(5);assert.deepEqual(entries('speaking'),['Alpha'])
 assert.ok(log.some(([kind,name,rms])=>kind==='level'&&name==='Alpha'&&rms===.25))
 tick(150);nodes[0].onended()
 assert.equal(requests[1].voice,'v2');assert.equal(entries('silence').length,1)
 audio(1);audio(2);tick(30)
 assert.deepEqual(entries('speaking'),['Alpha','Beta'])
 message('onset');assert.ok(!nodes[1].stopped)
 message('partial','Stop');assert.ok(nodes[1].stopped)
 message('done',null,{turn:2});audio(2);tick(500)
 assert.equal(nodes.length,2);assert.equal(entries('silence').length,2)
 assert.equal(entries('interrupt').length,1)
})

test('natural timing counts silence spent waiting for a final transcript',async t=>{
 const {message,tick,entries,level}=await rig(t,700)
 message('partial','Please tell me');level(5000);tick(460)
 message('final','Please tell me what two plus two is.')
 tick(239);assert.deepEqual(entries('message'),[])
 tick(1);assert.equal(entries('message').length,1)
 assert.ok(turnDelay('What we have to do is',700)>=2800)
})

test('caption progress follows playback and interruption reveals queued text',async t=>{
 const {call,message,tick,nodes}=await rig(t)
 const seen=[],done=[]
 const line=speaker=>({text:'one two three',speaker,caption:{progress:f=>seen.push([speaker,f]),finish:()=>done.push(speaker)}})
 call.speak([line('A'),line('B')])
 message('audio',null,{turn:1,pcm:'AAAAAA=='})
 message('done',null,{turn:1})
 tick(25);tick(60)
 assert.ok(seen.some(([speaker,f])=>speaker==='A'&&f>0&&f<1))
 assert.ok(!seen.some(([speaker])=>speaker==='B'))
 call.interrupt()
 assert.deepEqual(done,['A','B'])
 assert.ok(nodes[0].stopped)
})
