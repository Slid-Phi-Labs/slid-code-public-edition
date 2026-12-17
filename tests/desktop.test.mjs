import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {saveSecret,useSecret,removeSecret,listVault,vaultPath} from '../vault.mjs'
import {workspace} from '../workspace.mjs'
import {browserDriver} from '../browser.mjs'
test('DPAPI protects a temporary value and checks the exact HTTPS origin and type',{skip:process.platform!=='win32'},async t=>{
 const secret=randomUUID()
 const item=await saveSecret({kind:'password',site:'https://example.com/login',label:'Slid Code test '+randomUUID(),secret})
 t.after(()=>removeSecret(item.id))
 const raw=fs.readFileSync(path.join(vaultPath,item.id+'.json'),'utf8')
 assert.ok(!raw.includes(secret))
 assert.ok(!JSON.stringify(listVault()).includes(secret))
 await assert.rejects(useSecret(item.id,'password','https://example.com.evil.invalid',()=>{}),/match/)
 await assert.rejects(useSecret(item.id,'key',item.origin,()=>{}),/match/)
 assert.ok(await useSecret(item.id,'password',item.origin,value=>value===secret))
})
test('shallow folders are navigable without exposing parent directories or vaults',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'slid-folder-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 fs.mkdirSync(path.join(dir,'work'))
 fs.mkdirSync(path.join(dir,'Vault'))
 fs.writeFileSync(path.join(dir,'work','source.txt'),'test')
 const ws=workspace(dir,true)
 assert.deepEqual(ws.list(),['work/'])
 assert.deepEqual(ws.directory('work'),['work/source.txt'])
 assert.throws(()=>ws.directory('..'))
 assert.throws(()=>ws.directory('Vault'))
})
test('browser tool cannot request a vault fill or load a file',async()=>{
 const b=browserDriver()
 await assert.rejects(b.act({action:'password'}),/Private browser/)
 await assert.rejects(b.act({action:'open',url:'file:///C:/'}),/public/)
 await b.close()
})
