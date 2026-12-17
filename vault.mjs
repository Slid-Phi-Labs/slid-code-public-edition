import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
export const vaultPath=path.join(process.env.LOCALAPPDATA||os.homedir(),'SlidCodeClean','Vault')
const windows=process.platform==='win32'
export function crypt(value,unlock=false){
 if(!windows)throw Error('Vault requires Windows desktop.')
 return new Promise((resolve,reject)=>{
  const code="Add-Type -AssemblyName System.Security; $ErrorActionPreference='Stop'; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $out=[Security.Cryptography.ProtectedData]::"+(unlock?'Unprotect':'Protect')+"($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($out))"
  const p=spawn(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',code],{windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:15000})
  let data=''
  p.stdout.on('data',b=>data+=b)
  const fail=()=>reject(Error('Windows could not unlock or protect this entry.'))
  p.on('error',fail);p.stdin.on('error',fail)
  p.on('close',c=>c||!data?fail():resolve(Buffer.from(data,'base64')))
  p.stdin.end(value.toString('base64'))
 })
}
function entry(id){
 if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw Error('Invalid vault entry')
 return path.join(vaultPath,id+'.json')
}
export function listVault(){
 if(!windows||!fs.existsSync(vaultPath))return []
 return fs.readdirSync(vaultPath).filter(n=>/^[a-f0-9-]{36}\.json$/.test(n)).map(n=>{
  const {id,label,kind,origin}=JSON.parse(fs.readFileSync(path.join(vaultPath,n),'utf8'))
  return {id,label,kind,origin}
 })
}
export async function saveSecret({label,kind,site,secret}){
 if(!windows||typeof label!=='string'||!label.trim()||label.length>70||!['password','key'].includes(kind)||typeof secret!=='string'||!secret||secret.length>8192)throw Error('Enter a label, site and secret.')
 let u
 try{u=new URL(site)}catch{throw Error('Enter a full HTTPS URL.')}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('Use an HTTPS site without credentials or query parameters.')
 const meta={id:randomUUID(),kind,label:label.trim(),origin:u.origin}
 const bytes=Buffer.from(JSON.stringify({...meta,secret}))
 try{
  const box=await crypt(bytes)
  fs.mkdirSync(vaultPath,{recursive:true})
  fs.writeFileSync(entry(meta.id),JSON.stringify({...meta,box:box.toString('base64')}),{flag:'wx',mode:0o600})
  return meta
 }finally{bytes.fill(0)}
}
export async function useSecret(id,kind,origin,consume){
 const saved=JSON.parse(fs.readFileSync(entry(id),'utf8'))
 if(saved.kind!==kind||saved.origin!==origin)throw Error('Vault entry does not match this site or purpose.')
 const clear=await crypt(Buffer.from(saved.box,'base64'),true)
 try{
  const item=JSON.parse(clear.toString())
  if(item.id!==id||item.kind!==kind||item.origin!==origin||item.label!==saved.label)throw Error('Vault entry mismatch.')
  return await consume(item.secret)
 }finally{clear.fill(0)}
}
export function removeSecret(id){fs.unlinkSync(entry(id));return {removed:true}}
export async function mobileIdentity(){
 const bytes=await crypt(fs.readFileSync(path.join(vaultPath,'mobile.dpapi')),true)
 try{return {key:bytes.toString(),cert:bytes.toString().split('-----END CERTIFICATE-----')[0]+'-----END CERTIFICATE-----'}}finally{bytes.fill(0)}
}


