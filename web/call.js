const trimEnd=text=>text.toLowerCase().replace(/[.!?…\s]+$/gu,'').trim()
const commands=/^(?:stop|pause|quiet|end (?:the )?call|stop listening|hang up)$/i

// STT final means a stable fragment. Silence and the words at the end of the
// accumulated utterance determine whether the speaker has finished a thought.
export function turnDelay(text,delay){
 if(delay<0)return -1
 const words=trimEnd(text)
 if(commands.test(words))return 0
 if(/\b(?:tell me|show me|explain|know) (?:what|where|who|how) .+ (?:is|are|was|were)$/.test(words))return delay
 if(/^(?:uh+|um+|so|well|like|you know|and then|i mean|first of all|during your next|that's on|that’s on)$/.test(words))return -1
 if(!/\?\s*$/.test(text)&&/(?:\b(?:and|with|then|or|because|the|to|is|are|a|an|of|for|my|your|that|where|under|gonna|wanna|from|such as|you can|i want|i need|have to|i was|we should|going to)|[,\u2013\u2014-])$/.test(words))return Math.max(2800,delay+1200)
 if(!/\?\s*$/.test(text)&&/\b(?:first|next|scrollable|like|on|about|also|if|but|while|when|what|which|how|we|you|i|so)$/.test(words))return Math.max(1950,delay+850)
 return delay
}

export function conversation(key,hooks){
 let ws,media,ctx,worklet,source,next=0,turn=0,ended=false,online=false,complete=false,muted=false
 let timer,watchdog,tail='',active=false,interim='',sendWhenFinal=false
 let lastVoice=-Infinity,speechSeen=false,quietAt=0,micAt=-1,volumeTimer,lightTimer,offTimer,analyser,samples
 let speaker='',lit=false,speaking=false
 let line,startedAt=0
 const nodes=new Set(),queue=[]
 const send=msg=>{if(online&&ws.readyState===1)ws.send(JSON.stringify(msg))}
 function dark(){
  clearTimeout(lightTimer);lightTimer=null
  clearTimeout(offTimer);clearInterval(volumeTimer)
  if(lit){lit=false;hooks.level?.(speaker,0);hooks.silence?.()}
 }
 function indicate(at){
  clearTimeout(offTimer)
  if(lit||lightTimer!=null)return
  const token=turn
  function start(){
   lightTimer=null
   if(token!==turn||ended||!nodes.size)return
   // The AudioContext clock pauses if the device is suspended.
   if(ctx.currentTime+.002<at){lightTimer=setTimeout(start,Math.max(10,1000*(at-ctx.currentTime)));return}
   lit=true;hooks.speaking(speaker)
   if(hooks.level&&analyser){
    const level=()=>{
     if(line?.caption){
      const duration=complete?next-startedAt:Math.max(next-startedAt,line.text.trim().split(/\s+/).length*.35)
      const fraction=Math.max(0,Math.min(1,(ctx.currentTime-startedAt)/Math.max(.01,duration)))
      line.caption.progress(line.from+(line.to-line.from)*fraction)
     }
     analyser.getFloatTimeDomainData(samples)
     let sum=0
     for(const x of samples)sum+=x*x
     hooks.level(speaker,Math.sqrt(sum/samples.length))
    }
    level();volumeTimer=setInterval(level,40)
   }
  }
  lightTimer=setTimeout(start,Math.max(0,1000*(at-ctx.currentTime)))
 }
 function interrupt(){
  line?.caption?.finish();line=null;for(const item of queue)item.caption?.finish()
  turn++;next=0;complete=false;speaking=false;queue.length=0
  dark()
  for(const node of nodes){node.onended=null;node.stop()}
  nodes.clear()
  send({op:'interrupt',turn})
 }
 function clearInput(){
  clearTimeout(timer);clearTimeout(watchdog)
  tail=interim='';active=speechSeen=sendWhenFinal=false;quietAt=0;lastVoice=-Infinity
  hooks.level?.('You',0)
 }
 function close(reason='Voice ended'){
  if(ended)return
  ended=true;online=false;clearInput()
  interrupt();worklet?.disconnect();source?.disconnect();analyser?.disconnect()
  media?.getTracks().forEach(t=>t.stop());ws?.close();ctx?.close().catch(()=>{})
  hooks.end(reason)
 }
 function speak(text){
  if(!online||ended||!text)return
  for(const line of [text].flat()){
   const raw=typeof line==='string'?line:line.text
   if(!raw?.trim())continue
   const content=raw.replace(/\x60{3}[\s\S]*?\x60{3}/g,'Code is on screen.').replace(/[*#\x60]/g,'').trim()||'See the screen.'
   let offset=0
   for(const chunk of content.match(/[\s\S]{1,880}(?:\s|$)|[\s\S]{1,880}/g)||[]){
    const from=offset/content.length
    offset+=chunk.length
    queue.push({text:chunk,voice:line.voice||hooks.voice(),speaker:line.speaker||'Slid Code',caption:line.caption,from,to:offset/content.length})
   }
  }
  if(!speaking)advance()
 }
 function advance(){
  dark()
  if(line?.to===1)line.caption?.finish()
  line=null;startedAt=0
  if(!queue.length){speaking=false;hooks.idle();return}
  line=queue.shift()
  speaker=line.speaker;turn++;complete=false;speaking=true
  send({op:'speak',turn,voice:line.voice,text:line.text})
 }
 function play(pcm){
  const data=new Int16Array(Uint8Array.from(atob(pcm),x=>x.charCodeAt(0)).buffer)
  if(!data.length)return
  const buffer=ctx.createBuffer(1,data.length,24000),f=buffer.getChannelData(0)
  for(let i=0;i<f.length;i++)f[i]=data[i]/32768
  const node=ctx.createBufferSource();node.buffer=buffer;node.connect(analyser||ctx.destination)
  const token=turn
  node.onended=()=>{
   if(token!==turn||!nodes.delete(node)||nodes.size)return
   if(complete)advance()
   else offTimer=setTimeout(()=>{if(token===turn&&!nodes.size)dark()},115)
  }
  next=Math.max(ctx.currentTime+.025,next)
  if(!startedAt)startedAt=next
  nodes.add(node);node.start(next);indicate(next);next+=buffer.duration
 }
 function pause(on){
  if(muted===on)return
  muted=on;clearInput()
  for(const track of media?.getAudioTracks()??[])track.enabled=!on
 }
 function commit(){
  clearTimeout(timer)
  if(active||muted||ended||!tail)return
  const text=tail
  clearInput();hooks.message(text)
 }
 function flush(){
  if(ended||muted)return
  if(active){sendWhenFinal=true;return}
  commit()
 }
 function retime(){
  clearTimeout(timer)
  if(!tail||active||muted||ended)return
  const delay=turnDelay(tail,hooks.delay?.()??1100)
  if(sendWhenFinal||delay===0)return commit()
  if(delay<0)return
  // A resumed syllable can arrive on the mic before the next STT partial.
  function afterQuiet(){
   if(active||muted||ended)return
   const remaining=quietAt-performance.now()
   if(remaining>0){timer=setTimeout(afterQuiet,Math.ceil(remaining));return}
   commit()
  }
  // Credit silence already observed while the recognizer finalized audio.
  const elapsed=performance.now()-lastVoice
  const credit=elapsed<2000?Math.min(elapsed,Math.max(0,delay-180)):0
  timer=setTimeout(afterQuiet,delay-credit)
 }
 function claim(){
  if(speechSeen)return
  speechSeen=true;interrupt();hooks.interrupt()
 }
 function receive(e){
  if(ended)return
  const msg=JSON.parse(e.data)
  if(msg.kind==='failed')return close('LiveKit disconnected. Start voice to reconnect.')
  if(msg.kind==='ready'){
   if(online)return
   online=true;source.connect(worklet);worklet.connect(ctx.destination)
   hooks.ready();return
  }
  if(msg.turn===turn&&speaking&&!complete){
   if(msg.kind==='audio')play(msg.pcm)
   if(msg.kind==='done'){complete=true;if(!nodes.size)advance()}
   if(msg.kind==='speakerError'){interrupt();hooks.error('LiveKit playback failed. Check your audio connection.')}
  }
  if(muted)return
  if(msg.kind==='onset'||msg.kind==='partial'){
   clearTimeout(timer);clearTimeout(watchdog);active=true
   if(msg.kind==='partial'&&msg.text?.trim()){
    interim=msg.text.trim();claim()
   }
   // An onset can be a tap or breath. Cancel the current deadline but
   // never send an unconfirmed partial to an agent or discard a held draft.
   watchdog=setTimeout(()=>{
    if(!interim){active=false;retime()}
    else hooks.partial([tail,interim].filter(Boolean).join(' ')+' · Waiting for final speech')
   },3500)
   if(tail||interim)hooks.partial([tail,interim].filter(Boolean).join(' '))
  }
  if(msg.kind==='boundary'&&active&&!interim){
   clearTimeout(watchdog);active=false;retime()
  }
  if(msg.kind==='final'&&msg.text?.trim()){
   clearTimeout(watchdog);claim()
   active=false;interim=''
   const part=msg.text.trim()
   tail=commands.test(trimEnd(part))?part:[tail,part].filter(Boolean).join(' ')
   hooks.partial(tail);retime()
  }
 }
 function filter(){worklet?.port.postMessage?.(hooks.noise?.()||'auto')}
 async function start(){
  try{
   ctx=new AudioContext({sampleRate:16000});await ctx.resume()
   if(hooks.level&&ctx.createAnalyser){
    analyser=ctx.createAnalyser();analyser.fftSize=512
    samples=new Float32Array(analyser.fftSize);analyser.connect(ctx.destination)
   }
   await ctx.audioWorklet.addModule('/capture.js')
   if(ended)return
   media=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}})
   if(ended){media.getTracks().forEach(t=>t.stop());return}
   media.getAudioTracks()[0].onended=()=>close('Microphone disconnected.')
   worklet=new AudioWorkletNode(ctx,'capture');filter()
   source=ctx.createMediaStreamSource(media)
   worklet.port.onmessage=e=>{
    if(!online||muted||ws.readyState!==1)return
    const data=new Int16Array(e.data)
    let sum=0
    for(const x of data)sum+=x*x
    const rms=Math.sqrt(sum/data.length)/32768,now=performance.now()
    if(now-micAt>=40){hooks.level?.('You',rms);micAt=now}
    if(rms>.014)lastVoice=now
    if(tail&&rms>.025)quietAt=now+300
    ws.send(e.data)
   }
   ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/conversation')
   ws.onopen=()=>{if(!ended)ws.send(key)}
   ws.onmessage=receive
   ws.onclose=e=>close(e.reason||'Voice connection closed. Start again to reconnect.')
   ws.onerror=()=>close('Voice connection unavailable. Check LiveKit setup.')
  }catch(e){close(e.name==='NotAllowedError'?'Allow microphone access and start voice again.':'Voice failed to start. '+e.message)}
 }
 return {start,speak,interrupt,close,pause,flush,retime,filter}
}
