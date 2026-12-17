import {useSecret} from './vault.mjs'
import {fastModel} from './connections.mjs'
import {randomUUID} from 'node:crypto'
const ollama='http://127.0.0.1:11434/v1'
const providers={
 claude:['https://api.anthropic.com/v1/messages','ANTHROPIC_API_KEY'],
 xai:['https://api.x.ai/v1/chat/completions','XAI_API_KEY'],
 openrouter:['https://openrouter.ai/api/v1/chat/completions','OPENROUTER_API_KEY'],
 openai:['https://api.openai.com/v1/chat/completions','OPENAI_API_KEY'],
 ollama:[ollama+'/chat/completions']
}
export async function localModels(){
 try{
  const r=await fetch(ollama+'/models',{redirect:'error',signal:AbortSignal.timeout(1800)})
  return (await r.json()).data.map(m=>m.id).filter(id=>typeof id==='string'&&!/embed/i.test(id))
 }catch{return []}
}
export function adapter({provider,name,url,key}){
 if(typeof name!=='string'||!/^[a-z0-9][a-z0-9_.:/@+-]{0,160}$/i.test(name))throw Error('Enter the model ID.')
 if(provider==='livekit')return prompt=>fastModel({},prompt,name)
 if(provider==='custom'){
  const u=new URL(url)
  if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw Error('Use HTTPS or a loopback URL without credentials.')
  url=u.href
 }else{
  if(!Object.hasOwn(providers,provider))throw Error('Choose a provider.')
  const [dest,env]=providers[provider]
  url=dest
  if(env&&!key)key=process.env[env]
  if(env&&!key)throw Error('Add an API key or configure '+env+' on the server.')
 }
 const claude=provider==='claude'
 return async prompt=>{
  const headers={'Content-Type':'application/json'}
  if(claude){headers['x-api-key']=key;headers['anthropic-version']='2023-06-01'}
  else if(key)headers.Authorization='Bearer '+key
  const body={model:name,messages:[{role:'user',content:prompt}],stream:false}
  if(claude)body.max_tokens=4096
  if(provider==='ollama')body.response_format={type:'json_object'}
  const res=await fetch(url,{headers,body:JSON.stringify(body),method:'POST',redirect:'error',signal:AbortSignal.timeout(150000)})
  if(!res.ok)throw Error('Model returned HTTP '+res.status+'. Check model ID, access and billing.')
  const data=await res.json()
  const raw=claude?data.content.find(p=>p.type==='text')?.text:data.choices?.[0]?.message?.content
  if(typeof raw!=='string')throw Error('No text returned by model.')
  return JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''))
 }
}
export const profiles=new Map()
export async function connectModel(spec){
 if(spec.vaultId){
  const dest=spec.provider==='custom'?spec.url:providers[spec.provider]?.[0]
  if(!dest)throw Error('Select a key-based provider.')
  const origin=new URL(dest).origin
  const {vaultId,...base}=spec
  return useSecret(vaultId,'key',origin,key=>connectModel({...base,key}))
 }
 if(profiles.size>=32)throw Error('Restart Slid Code to clear session connections.')
 const infer=adapter(spec)
 const test=await infer('Respond only with this JSON object, no other text: {"text":"ready","tool":"","args":"{}"}')
 if(test?.text!=='ready'||test.tool!==''||![undefined,'{}'].includes(test.args)&&JSON.stringify(test.args)!=='{}')throw Error('Model did not return a valid Slid Code action.')
 const id=randomUUID()
 infer.modelName=spec.name;infer.provider=spec.provider;profiles.set(id,infer)
 return {id,label:spec.name+' · '+spec.provider}
}
