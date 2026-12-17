// Capture only on a user gesture. PCM never goes to browser speech services.
let context,source,serial=0
export function silence(){
 serial++
 if(source){source.stop();source=null}
}
export function unlock(){
 context??=new AudioContext()
 return context.resume()
}
export async function playReply(api,text,voice,hooks={}){
 silence()
 const id=serial
 for(const line of [text].flat())for(const chunk of (line.text??line).match(/[\s\S]{1,880}(?:\s|$)|[\s\S]{1,880}/g)||[]){
 if(serial!==id)return
 const result=await api('voice',{op:'speak',voice:line.voice||voice,text:chunk})
 const buffer=await context.decodeAudioData(Uint8Array.from(atob(result.audio),c=>c.charCodeAt(0)).buffer)
 if(serial!==id)return
 const node=context.createBufferSource()
 node.buffer=buffer
 const meter=context.createAnalyser();meter.fftSize=512
 node.connect(meter);meter.connect(context.destination)
 const samples=new Float32Array(meter.fftSize)
 let frame
 function tick(){
  if(source!==node)return
  meter.getFloatTimeDomainData(samples)
  let sum=0;for(const x of samples)sum+=x*x
  hooks.level?.(line.speaker,Math.sqrt(sum/samples.length));frame=requestAnimationFrame(tick)
 }
 await new Promise(resolve=>{
  node.onended=()=>{cancelAnimationFrame(frame);meter.disconnect();if(node===source){source=null;hooks.idle?.()}resolve()}
  source=node;node.start();hooks.speaking?.(line.speaker);tick()
 })
 }
}
window.addEventListener('pagehide',silence)
