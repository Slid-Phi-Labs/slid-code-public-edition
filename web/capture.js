class Capture extends AudioWorkletProcessor{
 constructor(){super();this.frame=new Int16Array(320);this.i=0}
 process(inputs){
  const samples=inputs[0]?.[0]
  if(samples)for(const s of samples){
   this.frame[this.i++]=Math.round(Math.max(-1,Math.min(1,s))*32767)
   if(this.i===320){this.port.postMessage(this.frame.buffer,[this.frame.buffer]);this.frame=new Int16Array(320);this.i=0}
  }
  return true
 }
}
registerProcessor('capture',Capture)
