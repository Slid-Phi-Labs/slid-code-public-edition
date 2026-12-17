import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

function mic(mode){
 let Capture,frame
 runInNewContext(readFileSync(new URL('../web/capture.js',import.meta.url),'utf8'),{
  AudioWorkletProcessor:class{port={postMessage:data=>{frame=new Int16Array(data)}}},
  registerProcessor:(_,cls)=>{Capture=cls}
 })
 const c=new Capture()
 c.port.onmessage({data:mode})
 return (hz,amplitude)=>{
  const samples=Float32Array.from({length:320},(_,i)=>amplitude*Math.sin(i*2*Math.PI*hz/16000))
  c.process([[samples]])
  assert.equal(frame.length,320)
  return Math.sqrt(frame.reduce((s,v)=>s+v*v,0)/320)/32768
 }
}
test('filter reduces low rumble and opens on the first voiced frame',()=>{
 for(const mode of ['auto','strong']){
  const feed=mic(mode)
  let noise
  for(let i=0;i<120;i++)noise=feed(50,.025)
  assert.ok(noise<.002)
  assert.ok(feed(600,.09)>.052)
 }
})
test('strong mode attenuates low steady sound, browser only leaves PCM unchanged',()=>{
 const feed=mic('strong'),raw=mic('browser')
 let noise
 for(let i=0;i<120;i++)noise=feed(500,.008)
 assert.ok(noise<.0004)
 assert.ok(raw(500,.008)>.0055)
})
