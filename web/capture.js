// 20 ms mono frames at 16 kHz. Keep the clock running even in silence.
class Capture extends AudioWorkletProcessor{
 constructor(){
  super()
  this.frame=new Int16Array(320);this.i=0;this.mode='auto'
  this.x=0;this.y=0;this.floor=.002;this.gain=1;this.hold=0
  this.port.onmessage=({data})=>{this.mode=data}
 }
 filter(){
  const strong=this.mode==='strong'
  let sum=0
  for(let i=0;i<this.frame.length;i++){
   const x=this.frame[i]/32768
   // Two cascaded high passes reduce rumble before estimating ambient noise.
   this.y=.964*(this.y+x-this.x);this.x=x
   const y=this.z=.964*((this.z||0)+this.y-(this.prev||0));this.prev=this.y
   this.frame[i]=Math.max(-32768,Math.min(32767,Math.round(y*32768)))
   sum+=y*y
  }
  const rms=Math.sqrt(sum/this.frame.length)
  // Track a rising floor slowly so a word does not become the new floor.
  this.floor+=((Math.min(strong ? .035:.018,rms))-this.floor)*(rms<this.floor ? .16:.009)
  const threshold=Math.max(strong ? .009:.004,this.floor*(strong?2.6:1.85))
  if(rms>threshold)this.hold=strong?6:9
  const target=this.hold>0?1:strong ? .035:.15
  if(this.hold>0)this.hold--
  const step=target>this.gain ? .06:.002
  for(let i=0;i<this.frame.length;i++){
   this.gain+=(target-this.gain)*step
   this.frame[i]=Math.round(this.frame[i]*this.gain)
  }
 }
 process(inputs){
  const samples=inputs[0]?.[0]
  if(samples)for(const s of samples){
   this.frame[this.i++]=Math.round(Math.max(-1,Math.min(1,s))*32767)
   if(this.i===320){
    if(this.mode!=='browser')this.filter()
    this.port.postMessage(this.frame.buffer,[this.frame.buffer])
    this.frame=new Int16Array(320);this.i=0
   }
  }
  return true
 }
}
registerProcessor('capture',Capture)
