import {WebSocketServer} from 'ws'
import {createInterface} from 'node:readline'
import {voiceReady,voiceWorker} from './voice.mjs'
export function attachVoice(server,origin,key,phone){
 let warm
 function prepare(){
  if(!voiceReady||warm||!server.listening)return
  const child=warm=voiceWorker('conversation.py')
  const remove=()=>{if(warm===child)warm=null}
  child.once('error',remove);child.once('exit',remove);child.stdin.on('error',remove)
 }
 prepare()
 server.once('close',()=>warm?.kill())
 const wss=new WebSocketServer({noServer:true,maxPayload:8192,perMessageDeflate:false})
 server.on('upgrade',(req,socket,head)=>{
  if(req.url!=='/conversation'||req.headers.origin!==origin||req.headers.host!==new URL(origin).host||!voiceReady)return socket.destroy()
  wss.handleUpgrade(req,socket,head,ws=>{
   let worker,active=true,lastTurn=-1,interruptAt=-1,heartbeat,deadline=setTimeout(()=>ws.terminate(),5000)
   const end=()=>{clearInterval(heartbeat);clearTimeout(deadline);if(worker){worker.stdin.end();worker.kill();worker=null;prepare()}}
   ws.on('close',end);ws.on('error',end)
   ws.on('message',(buf,binary)=>{
    if(!worker){
     if(binary||(buf.toString()!==key&&!phone?.valid(buf.toString()))||wss.clients.size>1)return ws.close(1008,'Invalid or busy voice session')
     clearTimeout(deadline)
     // Ping detects abandoned clients without cutting off an active conversation.
     ws.on('pong',()=>{active=true})
     heartbeat=setInterval(()=>{
      if(!active)return ws.terminate()
      if(ws.readyState===1){active=false;ws.ping()}
     },30000)
     heartbeat.unref()
     deadline=setTimeout(()=>ws.close(1011,'Speech service startup timed out'),30000)
     worker=warm||voiceWorker('conversation.py');warm=null
     worker.stdin.write('start\n')
     worker.on('error',()=>ws.close(1011));worker.stdin.on('error',()=>ws.close(1011))
     worker.on('exit',()=>ws.close(1011))
     createInterface({input:worker.stdout}).on('line',line=>{
      if(ws.readyState!==1||!line.startsWith('{'))return
      let msg
      try{msg=JSON.parse(line)}catch{return ws.close(1011,'Invalid speech response')}
      if(msg.kind==='ready')clearTimeout(deadline)
      if(Number.isSafeInteger(msg.turn)&&msg.turn<=interruptAt)return
      if(ws.bufferedAmount>1500000)return ws.close(1013,'Playback too far behind')
      ws.send(line)
     })
     return
    }
    active=true
    if(worker.stdin.writableLength>350000||ws.bufferedAmount>1500000)return ws.close(1013,'Audio backpressure')
    if(binary){
     if(buf.length!==640&&buf.length!==1280)return ws.close(1008)
     worker.stdin.write(JSON.stringify({op:'mic',pcm:buf.toString('base64')})+'\n')
    }else{
     let v;try{v=JSON.parse(buf.toString())}catch{return ws.close(1008)}
     if(!['speak','interrupt'].includes(v.op)||!Number.isSafeInteger(v.turn)||v.op==='speak'&&(typeof v.text!=='string'||!v.text.length||v.text.length>900))return ws.close(1008)
     if(v.turn<=lastTurn)return
     lastTurn=v.turn
     if(v.op==='interrupt')interruptAt=v.turn
     worker.stdin.write(JSON.stringify({op:v.op,text:v.text,turn:v.turn,voice:v.voice})+'\n')
    }
   })
  })
 })
}
