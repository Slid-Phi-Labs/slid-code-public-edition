import fs from 'node:fs'
import path from 'node:path'
export async function preview(resolve,{file,info=false}){
 const folder=typeof file==='string'&&file.endsWith('/')
 const full=resolve(folder?file.slice(0,-1):file,false,folder)
 const stat=fs.statSync(full),ext=path.extname(full).toLowerCase()
 const meta={file,type:folder?'Folder':ext.slice(1).toUpperCase()||'File',size:folder?null:stat.size,modified:stat.mtime.toISOString()}
 if(info||folder)return meta
 if(stat.size>16*1024*1024)return {...meta,text:'Preview limited to 16 MiB.'}
 const buf=fs.readFileSync(full)
 const mime={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.pdf':'application/pdf'}[ext]
 if(mime)return {...meta,mime,bytes:buf.toString('base64')}
 let text
 try{
  if(ext==='.docx')text=(await (await import('mammoth')).default.extractRawText({buffer:buf,externalFileAccess:false})).value
  else if(ext==='.doc'){const Reader=(await import('word-extractor')).default;text=(await new Reader().extract(buf)).getBody()}
  else {text=new TextDecoder('utf-8',{fatal:true}).decode(buf);if(text.includes('\0'))throw Error()}
 }catch{return {...meta,text:'No readable preview for this file.'}}
 return {...meta,text:text.slice(0,500000)+(text.length>500000?'\n[Preview truncated]':'')}
}
