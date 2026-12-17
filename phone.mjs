import tls from 'node:tls'
import net from 'node:net'
import os from 'node:os'
import {randomBytes,randomInt} from 'node:crypto'
import {mobileIdentity} from './vault.mjs'
export function phoneLink(port){
 let listener,device='',code='',expires=0,tries=0,ip='',timer
 const sockets=new Set()
 function stop(){
  clearTimeout(timer)
  device=code='';expires=tries=0
  for(const s of sockets)s.destroy()
  listener?.close();listener=null
  return {enabled:false}
 }
 function state(){
  return {enabled:!!listener,paired:!!device,ip,code:Date.now()<expires?code:'',port:47839}
 }
 async function start(){
  if(listener)return state()
  const entries=Object.entries(os.networkInterfaces()).sort(([a],[b])=>Number(/wi-?fi/i.test(b))-Number(/wi-?fi/i.test(a)))
  const nic=entries.flatMap(([,n])=>n).find(n=>!n.internal&&n.family==='IPv4'&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address))
  if(!nic)throw Error('Connect this PC to a private Wi-Fi network.')
  ip=nic.address
  const allowed=new net.BlockList()
  const network=ip.split('.').map((x,i)=>Number(x)&Number(nic.netmask.split('.')[i])).join('.')
  allowed.addSubnet(network,Number(nic.cidr.split('/')[1]))
  const identity=await mobileIdentity()
  const srv=tls.createServer({...identity,minVersion:'TLSv1.2',handshakeTimeout:6000},s=>{
   if(!allowed.check(s.remoteAddress)||sockets.size>=30)return s.destroy()
   sockets.add(s);s.on('close',()=>sockets.delete(s));s.on('error',()=>s.destroy())
   s.setTimeout(7000,()=>s.destroy())
   let line=''
   const hello=b=>{
    line+=b.toString('ascii')
    if(line.length>90)return s.destroy()
    if(!line.endsWith('\n'))return
    s.off('data',hello)
    if(line.startsWith('PAIR ')&&code&&Date.now()<expires){
     if(line!=='PAIR '+code+'\n'){if(++tries>=5)stop();else s.end('DENIED\n');return}
     clearTimeout(timer);device=randomBytes(32).toString('hex');code=''
     s.end('OK '+device+' '+port+'\n');return
    }
    if(!device||line!=='LINK '+device+'\n')return s.end('DENIED\n')
    s.setTimeout(0)
    const backend=net.connect(port,'127.0.0.1',()=>{
     s.write('OK\n')
     s.pipe(backend);backend.pipe(s)
    })
    backend.on('error',()=>s.destroy())
    s.on('close',()=>backend.destroy());backend.on('close',()=>s.destroy())
   }
   s.on('data',hello)
  })
  srv.maxConnections=32
  await new Promise((ok,fail)=>{
   srv.once('error',()=>fail(Error('Cannot open phone port 47839. Close another active phone link.')))
   srv.listen(47839,ip,ok)
  })
  listener=srv
  code=String(randomInt(10000000,100000000))
  expires=Date.now()+300000;tries=0
  timer=setTimeout(()=>{if(!device)stop()},300000);timer.unref()
  return state()
 }
 return {start,stop,state,valid:k=>!!device&&k===device}
}
