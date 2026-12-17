import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {here} from './integrations.mjs'
const localPython=path.join(here,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
const python=localPython
export const voiceReady=Boolean(fs.existsSync(python)&&process.env.LIVEKIT_API_KEY&&process.env.LIVEKIT_API_SECRET)
let worker,job,idle
export function shutdownVoice(){
 const w=worker;worker=null;clearTimeout(idle)
 if(w)w.kill()
 if(job){clearTimeout(job.timeout);job.reject(Error('LiveKit worker stopped. Check the voice installation.'));job=null}
}
export function voiceWorker(script){
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^LIVEKIT_API_(KEY|SECRET)$|^(PATH|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMROOT|TEMP|TMP|WINDIR|PROGRAMFILES|COMSPEC|HOMEDRIVE|HOMEPATH|SSL_CERT_FILE)$/i.test(k)))
 return spawn(python,['-u',path.join(here,script)],{stdio:['pipe','pipe','ignore'],windowsHide:true,cwd:here,env})
}
function start(){
 const w=worker=voiceWorker('voice.py')
 const died=()=>{if(worker===w)shutdownVoice()}
 w.once('error',died);w.once('exit',died);w.stdin.on('error',died)
 createInterface({input:w.stdout}).on('line',line=>{
  if(worker!==w||!job)return
  let result
  try{result=JSON.parse(line)}catch{return}
  if(!result||typeof result!=='object'||!('audio' in result||'text' in result||'error' in result))return
  clearTimeout(job.timeout)
  if(result.error)job.reject(Error(result.error));else job.resolve(result)
  job=null;idle=setTimeout(shutdownVoice,300000);idle.unref()
 })
}
export function voice(data){
 if(!voiceReady)throw Error('LiveKit needs its Python environment and project credentials.')
 if(job)throw Error('LiveKit is finishing the previous request. Try again shortly.')
 if(!((data.op==='speak'&&typeof data.text==='string'&&data.text.trim()&&data.text.length<=900)||(data.op==='listen'&&typeof data.audio==='string'&&data.audio.length<=2560000)))throw Error('Invalid voice input')
 clearTimeout(idle)
 if(!worker)start()
 return new Promise((resolve,reject)=>{
  job={resolve,reject,timeout:setTimeout(shutdownVoice,70000)}
  worker.stdin.write(JSON.stringify(data)+'\n')
 })
}
