import test from 'node:test'
import assert from 'node:assert/strict'
import {adapter,connectModel,profiles} from '../models.mjs'
import {createAgent} from '../agent.mjs'
test('custom endpoints require TLS or loopback and no embedded credentials',()=>{
 for(const url of ['http://example.com/v1','https://example.com/v1?x=1','https://user@example.com/path']){
  assert.throws(()=>adapter({provider:'custom',name:'test',url}))
 }
})
test('Claude adapter fixes the destination and extracts a text action',async t=>{
 t.mock.method(globalThis,'fetch',async(url,req)=>{
  assert.equal(url,'https://api.anthropic.com/v1/messages')
  assert.equal(JSON.parse(req.body).model,'claude-sonnet-4-6')
  assert.equal(req.redirect,'error')
  return Response.json({content:[{type:'text',text:JSON.stringify({tool:'',text:'ok',args:'{}'})}]})
 })
 const result=await adapter({provider:'claude',name:'claude-sonnet-4-6',key:'fixture',url:'https://example.invalid'})('hello')
 assert.equal(result.text,'ok')
})
test('verified compatible model handles an agent turn and failed tests are not added',async t=>{
 let n=0
 t.mock.method(globalThis,'fetch',async(url,req)=>{
  assert.ok(!req.headers.Authorization)
  const text=['ready','model selected','malformed'][n++]
  return Response.json({choices:[{message:{content:JSON.stringify({tool:'',text,args:'{}'})}}]})
 })
 const spec={provider:'custom',name:'model',url:'http://localhost:1234/v1/chat/completions'}
 const {id}=await connectModel(spec)
 const agent=createAgent({}, {},{tools:{}})
 assert.equal((await agent.turn({message:'hi'},profiles.get(id))).text,'model selected')
 await assert.rejects(connectModel(spec),/valid Slid Code action/)
 assert.equal(profiles.size,1)
 profiles.delete(id)
})
