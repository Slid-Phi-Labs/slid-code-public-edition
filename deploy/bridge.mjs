import http from 'node:http'
import {model} from '../integrations.mjs'
// Only the remote Slid Code service can ask for constrained Codex inference.
export function bridge(key,infer=model){
 return http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json')
  if(req.method!=='POST'||req.url!=='/reason'||req.headers.authorization!=='Bearer '+key){res.writeHead(403);res.end('{}');return}
  try{
   let body=''
   req.setEncoding('utf8')
   for await(const part of req){body+=part;if(body.length>260000)throw Error('Too large')}
   const {prompt}=JSON.parse(body)
   if(typeof prompt!=='string'||prompt.length>120000)throw Error('Invalid prompt')
   const result=await infer({model:{provider:'codex'}},prompt)
   res.end(JSON.stringify(result))
  }catch{res.writeHead(502);res.end('{}')}
 })
}
