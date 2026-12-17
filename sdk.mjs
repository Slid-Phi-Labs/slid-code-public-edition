export class SlidCode {
 constructor({url='http://127.0.0.1:47831',key=process.env.SLID_SESSION_KEY}={}){
  if(!key)throw Error('Provide the local session key')
  this.url=url;this.key=key
 }
 async request(route,body){
  const response=await fetch(this.url+'/api/'+route,{method:body?'POST':'GET',redirect:'error',headers:{Authorization:'Bearer '+this.key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
  const r=await response.json()
  if(!response.ok)throw Error(r.error)
  if(r.session)this.session=r.session
  return r
 }
 status(){return this.request('status')}
 ask(message){return this.request('turn',{session:this.session,message})}
 review(approval,allow){return this.request('turn',{session:this.session,approval,decision:allow===true?'approve':'reject'})}
}
