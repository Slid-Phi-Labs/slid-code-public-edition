import {silence,unlock,playReply} from './audio.js'
import {conversation} from './call.js'
let away=false
let call=null,queued='',generation=0,connected=false
const liveText=()=>connected?'Listening · speak to interrupt':'Connecting to LiveKit…'
const $=s=>document.querySelector(s)
const key=location.hash.slice(1)||sessionStorage.getItem('slid')
if(location.hash)sessionStorage.removeItem('workspace')
if(key)sessionStorage.setItem('slid',key)
history.replaceState(null,'','/')
let remoteRepo=''
let workspaceId=sessionStorage.getItem('workspace')||'default'
if(location.hash)workspaceId='default'
const verified=new Map()
let session,busy=false,pending=null,voice=false,listening=false,ready=false
const input=$('form textarea'),status=$('#status')
let voiceAvailable=false,converting=false
function element(parent,tag,text,cls=''){
 const x=document.createElement(tag);x.textContent=text;x.className=cls;parent.append(x);return x
}
async function api(route,body,onAnswer){
 const r=await fetch('/api/'+route,{method:body?'POST':'GET',headers:{'X-Workspace':workspaceId,Authorization:'Bearer '+key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
 if(r.headers.get('content-type')?.includes('application/x-ndjson')){
  const reader=r.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest='',result
  for(;;){
   const {value,done}=await reader.read()
   if(done)break
   const lines=(rest+value).split('\n');rest=lines.pop()
   for(const line of lines){
    if(!line)continue
    const msg=JSON.parse(line)
    if(msg.error)throw Error(msg.error)
    if(msg.answer)onAnswer?.(msg.answer)
    if(msg.result)result=msg.result
   }
  }
  if(!result)throw Error('Connection dropped. Reopen this conversation to see progress.')
  return result
 }
 const data=await r.json();if(!r.ok)throw Error(data.error);return data
}
function fill(s){input.value=s;input.focus();document.body.classList.remove('open');$('#menu').setAttribute('aria-expanded','false')}
async function refresh(initial=false){
 let info
 try{info=await api('status')}catch(e){
  if(workspaceId==='default'||!e.message.includes('Workspace expired'))throw e
  workspaceId='default';sessionStorage.removeItem('workspace');info=await api('status')
  status.textContent='Reopen the previous folder to restore its conversations.'
 }
 if(info.version!=='slid-1.0')throw Error('This window is using an older server. Open Slid Code Voice from your desktop.')
 $('#folder').textContent=info.workspace;$('#project').textContent=(info.ec2?'AWS EC2 / ':'Local / ')+info.workspace
 $('#model').textContent=info.model
 $('#standard').textContent=info.model
 if(!$('#voice').options.length){
  for(const [name,id] of Object.entries(info.voices))$('#voice').add(new Option(name,id))
  for(const [name,id] of Object.entries(info.voices))$('#secondVoice').add(new Option(name,id))
  $('#secondVoice').value=localStorage.getItem('slidPartnerVoice')||Object.values(info.voices)[1]
  $('#secondVoice').onchange=()=>localStorage.setItem('slidPartnerVoice',$('#secondVoice').value)
  const saved=localStorage.getItem('slidVoice')
  if(Object.values(info.voices).includes(saved))$('#voice').value=saved
  $('#speed').value=info.voiceReady&&localStorage.getItem('slidModel')!=='standard'?'fast':'standard'
  currentModel=$('#speed').value
  $('#speed option').disabled=!info.voiceReady
 }
 for(const m of info.profiles||[])if(![...$('#speed').options].some(o=>o.value===m.id))$('#speed').add(new Option(m.label,m.id))
 updatePartners()
 $('#details').textContent='Model: '+$('#speed').selectedOptions[0].text+'. '+info.files.length+' visible files. '+info.mcp.map(s=>s.name+(s.online?' connected':' offline')).join(', ')
 $('#files').replaceChildren();$('#tools').replaceChildren();$('#suggest').replaceChildren()
 $('#pairAndroid').hidden=$('#vault').hidden=!info.desktop
 $('#places').hidden=$('#drive').hidden=!info.desktop&&!info.mobile
 $('[data-source="pc"]').hidden=!info.desktop
 for(const id of ['drive','shared'])$('[data-source="'+id+'"]').disabled=!info.drives?.includes(id)
 await showFolder(currentFolder)
 renderConnections(info)
 $('#library').replaceChildren(...(info.library||[]).map(t=>new Option(t.name+(t.online?' · connected':' · available'),t.name)))
 $('#rememberRow').hidden=!!info.mobile
 $('#searchTools').disabled=!info.tavily
 if(!info.tavily)$('#query').placeholder='Tavily key unavailable on this server'
 if(info.githubRepo)$('#project').textContent+=' · '+info.githubRepo
 const prompts=[['Explore project','List this project’s files and explain its structure.'],['Review code','Review the main source file for bugs and suggest fixes.'],['Check issues','Check open GitHub issues for this repository.']]
 for(const [title,msg] of prompts)element($('#suggest'),'button',title).onclick=()=>fill(msg)
 voiceAvailable=info.voiceReady&&!!navigator.mediaDevices?.getUserMedia&&!!window.AudioWorkletNode&&!!window.AudioContext
 $('#sound').disabled=!voiceAvailable||!!call
 if(!call)$('#listen').textContent=voiceAvailable?'Start voice conversation':'LiveKit unavailable · Open connection guide'
 $('#preview').disabled=!$('#voice').value
 $('#conductorOpen').hidden=$('#appSource').hidden=$('#mailOpen').hidden=!info.desktop;if(!initial)ready=true;sync()
}
function updatePartners(){
 const picker=$('#partner'),previous=picker.value
 picker.replaceChildren(new Option('Solo',''))
 for(const o of $('#speed').options)if(!o.disabled&&!['claude','llama','grok','add',currentModel].includes(o.value))picker.add(new Option(o.text,o.value))
 picker.value=[...picker.options].some(o=>o.value===previous)?previous:''
}
$('#partner').onchange=()=>{
 if($('#partner').value&&!confirm('Share this conversation and tool results with both selected models? Only Build while away calls the second model. That task may use both accounts’ credits.'))$('#partner').value=''
 $('#auto').value='off';$('#auto').onchange();sync()
}
function sync(){
 renderFloor()
 $('#finishSpeech').hidden=!call||$('#timing').value!=='-1'
 $('#secondVoice').hidden=true
 const build=$('#awayBuild')
 build.hidden=!away&&!$('#partner').value
 build.disabled=!ready||converting||(!away&&(busy||!!pending))||(away&&!session)
 build.textContent=away?(pending?'Review away task':"I'm back"):'Build while away'
 $('#speed').disabled=busy||!!pending||!!call
 $('#partner').disabled=busy||!!pending||!!call
 input.disabled=$('#send').disabled=!ready||busy||!!pending||listening||converting
 $('#mic').disabled=$('#wave').disabled=!call&&(!ready||busy||!!pending||converting)
 $('#sound').disabled=!!call||!voiceAvailable
 $('#sound').textContent=call?'Live audio':voice?'Audio on':'Audio off'
 $('#mic span').textContent=call?'End call':voiceAvailable?'Start voice':'Set up voice'
 $('#mic').title=call?'End voice conversation':voiceAvailable?'Start hands-free voice':'Open voice setup'
 $('#mic').classList.toggle('active',!!call)
 $('#wave').setAttribute('aria-label',call?'End call':voiceAvailable?'Start voice conversation':'Open voice setup')
 $('#sessions').disabled=!ready||busy||!!call
 $('#forget').disabled=busy||!session||!!call
 $('#pauseJob').hidden=!busy||!session
 $('#reset').disabled=!ready||busy||listening||converting
}
function scroll(){ $('#scroll').scrollTop=$('#scroll').scrollHeight }
function say(name,msg,cls=''){
 const box=element($('#thread'),'article','',cls)
 element(box,'label',name);element(box,'div',msg);scroll()
}
// Use the playback clock, not wall time, so a buffered voice waits its turn.
function showReply(a,followAudio){
 const text=a.text||''
 if(!followAudio||reduced.matches||text.includes('```')||!text.trim())return say(a.speaker,text)
 const box=element($('#thread'),'article','')
 element(box,'label',a.speaker)
 const skip=element(box,'button','Show full reply','showReply')
 const body=element(box,'div','')
 const words=[...text.matchAll(/\S+\s*/gu)]
 let visible=0,finished=false
 function reveal(count){
  if(finished||count<=visible)return
  const pane=$('#scroll'),pinned=pane.scrollHeight-pane.scrollTop-pane.clientHeight<65
  const last=words[Math.min(count,words.length)-1]
  body.textContent=text.slice(0,last.index+last[0].length)
  visible=count
  if(pinned)scroll()
 }
 function finish(){
  if(finished)return
  reveal(words.length);finished=true;skip.remove()
 }
 skip.onclick=finish
 reveal(1);scroll()
 return {finish,progress(fraction){reveal(1+Math.floor(fraction*words.length))}}
}
function review(p){
 const el=element($('#thread'),'article','','review')
 element(el,'label','Review · '+p.tool)
 const pre=element(el,'pre','')
 for(const line of p.preview.split('\n'))element(pre,'span',line+'\n',line.startsWith('+')?'plus':line.startsWith('-')?'minus':'')
 const actions=element(el,'section','','actions')
 for(const [word,decision] of [[p.tool==='edit'?'Apply change':'Allow once','approve'],['Decline','reject']]){
  const b=element(actions,'button',word,decision==='approve'?'approve':'')
  b.onclick=()=>submit({approval:p.id,decision},actions)
 }
 scroll()
}
let followTimer,activeId
async function listSessions(){
 const {items}=await api('sessions',{action:'list'})
 const select=$('#sessions')
 select.replaceChildren(new Option('New conversation',''),...items.map(x=>new Option((x.running?'Working · ':'')+x.title,x.id)))
 select.value=session||''
 $('#forget').disabled=!session||busy||!!call
 return items
}
async function restore(id){
 clearTimeout(followTimer)
 if(!id)return
 const r=await api('sessions',{action:'get',session:id})
 session=activeId=id;pending=r.pending
 away=!!(r.selection?.away&&(r.running||r.pending))
 if(r.selection&&[...$('#speed').options].some(o=>o.value===r.selection.primary&&!o.disabled)){
  currentModel=r.selection.primary;$('#speed').value=currentModel;updatePartners()
  $('#partner').value=r.selection.partner||''
 }
 remoteRepo=r.remoteRepo||''
 $('#exitRemote').hidden=!remoteRepo
 $('#exitRemote').textContent='GitHub · '+remoteRepo+'  ×  Return to local'
 $('#thread').replaceChildren();$('#welcome').hidden=false
 for(const x of r.history){
  $('#welcome').hidden=true
  if(x.role==='user')say('You',x.message,'user')
  if(x.role==='assistant'&&x.text)say(x.speaker||'Slid Code',x.text)
  if(x.role==='tool'){
   const d=element($('#thread'),'details','');element(d,'summary',x.name||'Action')
   element(d,'pre',typeof x.result==='string'?x.result:JSON.stringify(x.result,null,2))
  }
 }
 busy=r.running
 if(pending&&!busy)review(pending)
 status.textContent=busy?'Working in the background…':pending?'Review the action below or start a new conversation.':r.notice||''
 $('#sessions').value=id;sync();scroll()
 if(busy)followTimer=setTimeout(()=>restore(id).catch(e=>{status.textContent=e.message}),1800)
}
$('#sessions').onchange=async e=>{
 if(busy||call)return
 $('#auto').value='off';$('#auto').onchange();$('#partner').value=''
 const id=e.target.value;$('#reset').click()
 if(id)await restore(id)
}
$('#forget').onclick=async()=>{
 if(!session||busy||call||!confirm('Permanently delete this conversation, its memory and any pending review?'))return
 await api('sessions',{action:'delete',session});$('#reset').click();await listSessions()
}
$('#pauseJob').onclick=async()=>{
 try{
 const id=session||activeId
 if(id){await api('sessions',{action:'pause',session:id});status.textContent='Pausing after the current step…'}
 }catch(e){status.textContent=e.message}
}
$('#auto').onchange=()=>{
 if(busy&&session)api('sessions',{action:'pause',session}).catch(e=>{status.textContent=e.message})
 const select=$('#auto')
 if(select.value==='all'&&!confirm('Allow every action in this workspace without further review, including shell commands, deletes, publishing, API and MCP calls? Commands can change files outside this workspace.'))select.value='off'
 $('#policy').textContent=({off:'Manual review',reads:'Remote reads allowed',edits:'File creation and edits allowed',all:'Commands, deletes and publishing allowed'})[select.value]
 $('.note').classList.toggle('enabled',select.value!=='off')
}
$('#awayBuild').onclick=async()=>{
 if(away){
  if(pending){$('.actions button')?.focus();return}
  $('#pauseJob').click();return
 }
 if(busy||pending||!ready||!$('#partner').value)return
 const draft=input.value.trim()
 const task=(draft||prompt('What should both models build and verify while you are away?'))?.trim()
 if(!task||task.length>12000)return
 if(!confirm('Start this task with both models and share this session with them? Your current approval settings still apply.'+(call?' The live call will end.':'')))return
 call?.close();silence()
 away=true;$('#welcome').hidden=true;say('You',task,'user')
 if(draft)input.value=''
 submit({message:task})
}
async function submit(data,actions){
 if(busy||!ready)return
 const building=away,current=call,stamp=generation,displayed=[]
 busy=true;sync();if(actions)actions.hidden=true
 silence();call?.interrupt();clearSpeaker()
 status.textContent=building?'Building together · A1 implementing…':'Working…'
 try{
  if(!session){
   const made=await api('sessions',{action:'create'})
   session=activeId=made.session;sync()
  }
  let shown=0
  const spoken=a=>({caption:a.caption,speaker:a.speaker,voice:$(a.seat===1?'#secondVoice':'#voice').value,text:a.text})
  const r=await api('turn',{session,remoteRepo,...data,stream:true,away:building,helper:$('#partner').value,partner:building?$('#partner').value:'',mode:$('#auto').value,fast:currentModel==='fast',modelId:['fast','standard'].includes(currentModel)?undefined:currentModel},answer=>{
   shown++;answer.caption=showReply(answer,!building&&(current?call===current&&generation===stamp:voice));displayed.push(spoken(answer))
   if(current&&call===current&&generation===stamp)current.speak([spoken(answer)])
   status.textContent=answer.seat===0?'A2 checking the build…':'A1 verifying changes…'
  })
  pending=r.pending
  if(actions)actions.textContent=''
  for(const e of r.events){
   const d=element($('#thread'),'details','');element(d,'summary',e.name)
   if(e.output)element(d,'pre',e.output)
  }
  const answers=r.answers?.length?r.answers.slice(shown):[{speaker:modelLabel('#speed'),text:r.text}]
  for(const a of answers)a.caption=showReply(a,!building&&!pending&&(current?call===current&&generation===stamp:voice))
  const speech=answers.map(spoken)
  if(r.conductorId){
   const open=element($('#thread'),'button','Build in Conductor')
   open.onclick=()=>{$('#conductorOpen').click()}
  }
  if(r.retryRepo){
   const retry=element($('#thread'),'button','List '+r.retryRepo+' again')
   retry.onclick=()=>{if(!busy&&!pending)submit({reviewRepo:r.retryRepo,message:'List this GitHub repository again. Select only paths in the returned tree.'})}
  }
  if(r.needsRepo){
   const pick=element($('#thread'),'button','Choose GitHub repository')
   pick.onclick=()=>{openConnections();$('#fetchRepos').click()}
  }
  if(!building&&!current&&voice&&r.text)playReply(api,[...displayed,...speech],$('#voice').value,{speaking:lightSpeaker,level:levelSpeaker,idle:clearSpeaker}).catch(e=>{status.textContent=e.message})
  status.textContent=''
  if(pending){review(pending);call?.pause(true);status.textContent='Review the action below or start a new conversation.'}
  else{call?.pause(false);if(r.events.some(e=>/edit|mkdir|delete|move|command|restore/.test(e.name)))refresh().catch(e=>{status.textContent=e.message})}
  if(current&&current===call){
   status.textContent=pending?'Mic paused · Review this action':liveText()
   if(stamp===generation)call.speak(pending?[...speech.slice(0,-1),{...speech.at(-1),text:'Please review the '+pending.tool+' action on screen.'}]:speech)
  }
 }catch(e){if(!current)for(const item of displayed)item.caption?.finish();status.textContent=e.message;if(actions)actions.hidden=false;if(pending&&!$('.actions button:enabled'))review(pending)}
 finally{busy=false;if(!pending)away=false;sync();listSessions().catch(()=>{});if(!pending&&!call)input.focus();if(call&&queued&&!pending){const text=queued;queued='';sendVoice(text)}}
}
$('form').onsubmit=e=>{
 e.preventDefault();const message=input.value.trim()
 if(!message||busy||pending||!ready||listening)return
 $('#welcome').hidden=true;say('You',message,'user');input.value='';submit({message})
}
input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();$('form').requestSubmit()}}
$('#reset').onclick=()=>{away=false;$('#partner').value='';clearTimeout(followTimer);activeId=session=undefined;$('#sessions').value='';pending=null;$('#thread').replaceChildren();$('#welcome').hidden=false;status.textContent='';silence();sync();fill('')}
$('#menu').onclick=()=>$('#menu').setAttribute('aria-expanded',String(document.body.classList.toggle('open')))
$('#setup').onclick=()=>$('#guide').showModal()
$('#close').onclick=()=>$('#guide').close()
$('#sound').onclick=async()=>{
 try{
  if(!voice)await unlock()
  voice=!voice
  $('#sound').textContent=voice?'Audio on':'Audio off'
  $('#sound').setAttribute('aria-pressed',String(voice))
  if(!voice){silence();clearSpeaker()}renderFloor()
 }catch{status.textContent='Audio playback is unavailable.'}
}
function sendVoice(text){
 if(!call||pending)return
 if(/^(end (the )?call|stop listening|hang up)[.!?]*$/i.test(text)){call.close();return}
 if(/^(stop|pause|quiet)[.!?]*$/i.test(text)){queued='';call.interrupt();if(busy&&session)$('#pauseJob').click();else status.textContent=liveText();return}
 if(busy){queued=(queued+' '+text).trim();status.textContent='Follow-up queued · '+queued;return}
 $('#welcome').hidden=true
 say('You · voice',text,'user')
 submit({message:text,voice:true})
}
$('#wave').onclick=$('#mic').onclick=()=>{
 if(call){call.close();return}
 if(!voiceAvailable){$('#guide').showModal();return}
 if(busy||pending)return
 stopPreview();silence();generation++;listening=true
 status.textContent='Allow microphone access to start LiveKit…'
 $('#listen').textContent='Connecting · Cancel'
 call=conversation(key,{
  noise:()=>$('#noise').value,voice:()=>$('#voice').value,delay:()=>Number($('#timing').value),
  ready(){
   connected=true;$('#listen').textContent='End call'
   status.textContent=liveText();call.speak('I’m here. What should we build?')
  },
  level:levelSpeaker,silence:clearSpeaker,
  speaking(name){lightSpeaker(name||modelLabel('#speed'));if(verified.get('livekit')?.account!=='Voice verified'){verified.set('livekit',{account:'Voice verified'});renderConnections(lastInfo)}status.textContent=pending?'Mic paused · Review this action':'Speaking · interrupt anytime'},
  idle(){clearSpeaker();status.textContent=pending?'Mic paused · Review this action':busy?'Working…':liveText()},
  partial(text){status.textContent=text||'Listening…'},
  interrupt(){generation++;lightSpeaker('You')},
  message:sendVoice,
  error(text){status.textContent=text},
  end(reason){
   clearSpeaker();call=null;queued='';generation++;listening=false;connected=false
   $('#listen').textContent='Start voice conversation';status.textContent=reason;sync();draw()
  }
 })
 sync();draw();call.start()
}
window.addEventListener('pagehide',()=>call?.close())
const canvas=$('canvas'),ctx=canvas.getContext('2d')
let frame
function draw(){
 cancelAnimationFrame(frame)
 const t=listening?performance.now()/550:0
 ctx.clearRect(0,0,1320,284)
 const g=ctx.createLinearGradient(0,0,1320,0)
 for(const [x,c] of [[0,'#01656b00'],[.12,'#10d8db'],[.34,'#63f2ec'],[.45,'#f6c65b'],[.55,'#f6c65b'],[.66,'#63f2ec'],[.88,'#10d8db'],[1,'#01656b00']])g.addColorStop(x,c)
 ctx.strokeStyle=g;ctx.lineWidth=1.3
 for(const side of [-1,1]){
  for(let i=0;i<28;i++){
   ctx.beginPath()
   for(let x=0;x<575;x+=2){
    const u=x/575,k=i/27
    const y=(28+70*Math.pow(1-u,1.8))*Math.sin(Math.PI*1.9*u+2.2*k+t)*Math.sin(11*u-1.8*k+.75*t)
    ctx.lineTo(660+side*(94+x),142+y+(k-.5)*12)
   }
   ctx.globalAlpha=.18+.52*(1-i/28);ctx.stroke()
  }
 }
 ctx.globalAlpha=1
 if(listening&&!matchMedia('(prefers-reduced-motion: reduce)').matches)frame=requestAnimationFrame(draw)
}
let lastInfo,playing=null
const providers={github:'GitHub',ollama:'Ollama',gitlab:'GitLab',git:'Git',livekit:'LiveKit',aws:'AWS'}
function renderConnections(info){
 lastInfo=info
 $('#tools').replaceChildren();$('#checks').replaceChildren()
 for(const [id,name] of Object.entries(providers)){
  if(info.ec2&&id==='aws'){element($('#tools'),'div','AWS · EC2 host');continue}
  const r=verified.get(id)
  const label=r?.account||r?.error||(id==='livekit'&&info.voiceReady?'Configured · test inference':'Not checked')
  const b=element($('#tools'),'button',name+' · '+(r?.account|| (r?.error?'Unavailable':'Check')))
  b.onclick=()=>{openConnections();checkConnection(id)}
  const row=element($('#checks'),'section','','check')
  element(row,'strong',name);element(row,'span',label)
  const test=element(row,'button',id==='livekit'?'Test':'Check')
  test.onclick=()=>checkConnection(id)
  if(id==='aws'&&r?.error){
   test.textContent='Sign in'
   test.onclick=async()=>{
    if(!confirm('Open AWS browser sign-in for your AWS profile on this computer?'))return
    verified.set(id,{account:'Complete browser sign-in…'});renderConnections(lastInfo)
    try{verified.set(id,await api('login-aws',{}))}catch{verified.set(id,{error:'Sign-in failed. Retry.'})}
    renderConnections(lastInfo)
   }
  }
 }
 for(const server of (info.library||[]).filter(s=>!info.mcp.some(m=>m.name===s.name))){
  const b=element($('#tools'),'button',server.name+(server.online?' · connected':' · Connect'))
  b.onclick=()=>{openConnections();$('#library').value=server.name;$('#discover').click();$('#schemas').scrollIntoView({block:'center'})}
 }
 for(const t of info.mcp)element($('#tools'),'div',t.name+(t.online?' · '+t.count+' MCP tools':' · offline'))
 for(const t of info.tools.filter(k=>k.startsWith('api.')||k.startsWith('task.')))element($('#tools'),'div',t+' · configured')
}
async function checkConnection(name){
 if(!lastInfo)return
 if(name==='aws'&&(lastInfo.ec2||verified.get(name)?.account==='Complete browser sign-in…'))return
 verified.set(name,{account:'Checking…'});renderConnections(lastInfo)
 try{verified.set(name,await api('check',{name}))}catch(e){verified.set(name,{error:e.message})}
 renderConnections(lastInfo)
}
function openConnections(){
 if(!$('#connections').open)$('#connections').showModal()
}
$('#manage').onclick=()=>{openConnections();for(const name of ['github','git','gitlab','aws','ollama'])checkConnection(name)}
$('#dismiss').onclick=()=>$('#connections').close()
let currentModel='standard'
const presets={openai:'https://developers.openai.com/mcp',aws:'https://knowledge-mcp.global.api.aws',microsoft:'https://learn.microsoft.com/api/mcp',deepwiki:'https://mcp.deepwiki.com/mcp',cloudflare:'https://docs.mcp.cloudflare.com/mcp',context7:'https://mcp.context7.com/mcp'}
$('#preset').onchange=()=>{
 const name=$('#preset').value
 $('#kind').value='mcp';$('#toolname').value=name;$('#toolurl').value=presets[name]||''
 $('#feedback').textContent=name?'Connect tool will verify this server.':''
}
$('#kind').onchange=()=>{if($('#preset').value){$('#preset').value='';$('#toolurl').value='';$('#toolname').value=''}}
function selectModel(id){
 $('#auto').value='off';$('#auto').onchange()
 $('#partner').value='';currentModel=id;$('#speed').value=id;updatePartners();sync()
 if(['fast','standard'].includes(id))localStorage.setItem('slidModel',id)
 status.textContent=$('#speed').selectedOptions[0].text+' selected'
}
$('#speed').onchange=()=>{
 const id=$('#speed').value;$('#speed').value=currentModel
 if(busy||pending||call){status.textContent='Finish the action or call before changing models.';return}
 if(!['claude','llama','grok','add'].includes(id))return selectModel(id)
 $('#models').showModal()
 $('#provider').value=({claude:'claude',llama:'ollama',grok:'livekit',add:'custom'})[id]
 $('#provider').onchange()
}
$('#provider').onchange=async()=>{
 const id=$('#provider').value
 $('#keyRow').hidden=['ollama','livekit'].includes(id)
 $('#endpointRow').hidden=id!=='custom'
 $('#vaultKeyRow').hidden=$('#keyRow').hidden||!lastInfo.desktop
 $('#vaultKey').value=''
 if(!$('#vaultKeyRow').hidden)loadEntries().catch(()=>{})
 $('#modelKey').value='';$('#modelFeedback').textContent=''
 $('#localChoices').replaceChildren()
 $('#modelName').value=({claude:'claude-sonnet-4-6',ollama:'llama3.2:3b',livekit:'xai/grok-4-1-fast-non-reasoning',xai:'grok-4-1-fast-non-reasoning',openai:'gpt-4.1-mini'})[id]||''
 if(id==='ollama'){
  try{
   const {models}=await api('local-models',{})
   if($('#provider').value!==id)return
   $('#localChoices').replaceChildren(...models.map(n=>new Option(n,n)))
   $('#modelFeedback').textContent=models.length?'Installed locally · '+models.join(', '):'No local models found. Check Ollama.'
  }catch{$('#modelFeedback').textContent='Could not check local models.'}
 }
}
$('#closeModels').onclick=()=>$('#models').close()
$('#models').onclose=()=>{$('#modelKey').value=''}
$('#connectModel').onclick=async()=>{
 const button=$('#connectModel'),feedback=$('#modelFeedback')
 const spec={vaultId:$('#vaultKey').value,provider:$('#provider').value,name:$('#modelName').value.trim(),url:$('#modelUrl').value.trim(),key:$('#modelKey').value.trim()}
 $('#modelKey').value='';button.disabled=true;feedback.textContent='Testing model…'
 try{
  const {id,label}=await api('model',spec)
  if(!$('#models').open||$('#provider').value!==spec.provider||$('#modelName').value.trim()!==spec.name)return
  canSwitch()
  $('#speed').add(new Option(label,id))
  selectModel(id);$('#models').close()
 }catch(e){feedback.textContent=e.message}finally{button.disabled=false}
}
function stopPreview(){
 if(!playing)return
 playing.pause();playing=null;$('#preview').textContent='▷ Preview'
 if(call&&!pending)call.pause(false)
}
$('#voice').onchange=()=>{
 stopPreview();silence();call?.interrupt()
 localStorage.setItem('slidVoice',$('#voice').value)
 status.textContent='Selected '+$('#voice').selectedOptions[0].text
}
$('#preview').onclick=async()=>{
 if(playing){stopPreview();return}
 silence();call?.interrupt();call?.pause(true)
 const player=playing=new Audio('/previews/'+$('#voice').value+'.wav')
 $('#preview').textContent='Stop preview'
 player.onended=()=>{if(playing===player)stopPreview()}
 try{await player.play()}catch{if(playing===player){stopPreview();status.textContent='Preview could not play.'}}
}
function operation(id,fn){
 $(id).onclick=async()=>{
  const button=$(id);button.disabled=true
  try{await fn()}catch(e){$('#feedback').textContent=e.message;$('#feedback').scrollIntoView({block:'nearest'})}finally{button.disabled=false}
 }
}
operation('#fetchRepos',async()=>{
 $('#feedback').textContent='Loading GitHub repositories…'
 const result=await api('check',{name:'repos'})
 if(!result.repos?.length)throw Error(result.error||'No accessible repositories')
 $('#repos').replaceChildren(new Option('Choose a repository…',''),...result.repos.map(repo=>new Option(repo,repo)))
 $('#repos').hidden=$('#clone').hidden=$('#reviewRepo').hidden=$('#editRepo').hidden=false
 $('#repos').value=lastInfo.githubRepo&&result.repos.includes(lastInfo.githubRepo)?lastInfo.githubRepo:''
 $('#repos').onchange=()=>{$('#actionsPanel').hidden=$('#editRepo').disabled=$('#clone').disabled=$('#reviewRepo').disabled=!$('#repos').value}
 $('#repos').onchange()
 $('#feedback').textContent=result.repos.length+' recent repositories available'
})
function canSwitch(){
 if(pending||busy||call)throw Error('Finish the current action and end the call before switching.')
}
function useRemote(repo){
 remoteRepo=repo
 $('#exitRemote').hidden=!repo
 $('#exitRemote').textContent='GitHub · '+repo+'  ×  Return to local'
 $('#connections').close();$('#reset').click()
}
$('#exitRemote').onclick=()=>{try{canSwitch();useRemote('')}catch(e){status.textContent=e.message}}
operation('#editRepo',async()=>{
 canSwitch();useRemote($('#repos').value)
 fill('Edit the file ')
})
$('#workflowOp').onchange=()=>{
 const op=$('#workflowOp').value
 $('#workflowId').hidden=!op.includes('{id}')
 $('#workflowRef').hidden=!op.includes('dispatches')
 $('#ghMethod').hidden=$('#ghPath').hidden=op!=='custom'
 $('#ghBody').hidden=op!=='custom'&&$('#workflowRef').hidden
}
operation('#performGithub',async()=>{
 canSwitch()
 const repo=$('#repos').value,op=$('#workflowOp').value
 if(!repo)throw Error('Select a repository.')
 let [method,endpoint]=op==='custom'?[$('#ghMethod').value,$('#ghPath').value.trim()]:op.split(' ')
 if(endpoint.includes('{id}')){
  if(!/^[a-zA-Z0-9_.-]+$/.test($('#workflowId').value))throw Error('Enter a workflow filename or ID.')
  endpoint=endpoint.replace('{id}',$('#workflowId').value)
 }
 const githubAction={method,endpoint}
 const fields=!$('#ghBody').hidden&&$('#ghBody').value?JSON.parse($('#ghBody').value):undefined
 if(op.includes('dispatches')){
  if(!$('#workflowRef').value.trim())throw Error('Enter the branch or tag.')
  githubAction.body={ref:$('#workflowRef').value.trim(),inputs:fields||{}}
 }else if(fields)githubAction[method==='GET'?'query':'body']=fields
 useRemote(repo);$('#welcome').hidden=true
 const message=method+' '+repo+'/'+endpoint
 say('You',message,'user')
 await submit({message,githubAction})
})
operation('#reviewRepo',async()=>{
 canSwitch()
 const reviewRepo=$('#repos').value
 if(!reviewRepo)throw Error('Choose a repository first.')
 useRemote(reviewRepo)
 $('#welcome').hidden=true
 const message='Review the GitHub repository '+reviewRepo+' for bugs and suggest fixes. Use GitHub for all file reads.'
 say('You',message,'user')
 await submit({message,reviewRepo})
})
operation('#clone',async()=>{
 canSwitch()
 $('#feedback').textContent='Cloning into Slid-Code-Projects…'
 const result=await api('checkout',{repo:$('#repos').value})
 sessionStorage.setItem('workspace',result.id);location.reload()
})
operation('#notes',async()=>{
 const pane=$('#schemas');pane.hidden=false;pane.replaceChildren()
 const {notes}=await api('notes',{})
 if(!notes.length)pane.textContent='No notes yet. Ask Slid Code to research a tool with Tavily and remember its usage.'
 for(const n of notes){
  const row=element(pane,'div',n.name+' · '+n.note+'\n'+n.source+'\n')
  element(row,'button','Forget').onclick=async()=>{await api('notes',{remove:n.name});row.remove()}
 }
})
operation('#discover',async()=>{
 const pane=$('#schemas');pane.hidden=false;pane.textContent='Discovering tools…'
 try{
  const {tools}=await api('library',{server:$('#library').value})
  pane.textContent=tools.length+' tools connected\n'+tools.map(t=>t.name).join('\n')
  const connected=$('#library').value;await refresh();$('#library').value=connected
  $('#library').selectedOptions[0].text=$('#library').value+' · connected'
 }catch(e){pane.textContent=e.message}
})
operation('#searchTools',async()=>{
 const pane=$('#results');pane.textContent='Searching…'
 try{
  const {results}=await api('search',{query:$('#query').value.trim()})
  pane.textContent=results.length+' results'
  for(const r of results){
   const d=element(pane,'details','')
   element(d,'summary',r.title);element(d,'p',r.content);element(d,'code',r.url)
  }
 }catch(e){pane.textContent=e.message}
})
operation('#attach',async()=>{
 canSwitch()
 $('#feedback').textContent='Connecting…'
 const r=await api('attach',{remember:$('#remember').checked&&!lastInfo.mobile,name:$('#toolname').value.trim(),url:$('#toolurl').value.trim(),type:$('#kind').value})
 await refresh()
 $('#feedback').textContent='Added '+r.tools.join(', ')+($('#kind').value==='apis'?' · availability checked on first approved request':'')
})
let pairTimer
async function pairing(action){
 try{
  const p=await api('phone',{action})
  $('#pairState').textContent=p.paired?'Phone paired · '+p.ip:p.code?'PC address '+p.ip+' · Pairing code '+p.code:'Phone access is off.'
  $('#startPair').disabled=p.enabled;$('#stopPair').disabled=!p.enabled
  clearTimeout(pairTimer)
  if(p.code&&$('#android').open)pairTimer=setTimeout(()=>pairing('state'),3000)
 }catch(e){$('#pairState').textContent=e.message}
}
$('#pairAndroid').onclick=()=>{$('#android').showModal();pairing('state')}
$('#startPair').onclick=()=>pairing('start')
$('#stopPair').onclick=()=>pairing('stop')
$('#android').onclose=()=>clearTimeout(pairTimer)
let currentFolder='',webOrigin='',visibleFiles=[]
function renderFiles(files){
 visibleFiles=files
 $('#files').replaceChildren()
 if(currentFolder)element($('#files'),'button','↑ Parent folder','dir').onclick=()=>showFolder(currentFolder.split('/').slice(0,-1).join('/'))
 for(const f of files){
  const dir=f.endsWith('/')
  const b=element($('#files'),'button',f.slice(currentFolder?currentFolder.length+1:0),dir?'dir':'')
  fileEvents(b,f,dir)
 }
 if(!files.length)element($('#files'),'small','No visible files')
}
async function showFolder(folder){
 try{
  const {files}=await api('directory',{folder})
  currentFolder=folder;renderFiles(files)
 }catch(e){status.textContent=e.message}
}
for(const b of document.querySelectorAll('.done'))b.onclick=()=>b.closest('dialog').close()
$('#places').onclick=$('#drive').onclick=()=>{
 function mounts(drives){
  for(const id of ['drive','shared'])$('[data-source="'+id+'"]').disabled=!drives.includes(id)
  $('#folderResult').textContent=drives.includes('drive')?'Google Drive for desktop is mounted.':'Google Drive is not mounted. Sign in to Drive for desktop, then reopen this panel.'
 }
 mounts(lastInfo.drives)
 api('status').then(info=>{lastInfo.drives=info.drives;mounts(info.drives)}).catch(e=>{$('#folderResult').textContent=e.message})
 $('#folders').showModal()
}
for(const b of document.querySelectorAll('[data-source]'))b.onclick=async()=>{
 try{
  canSwitch();b.disabled=true
  $('#folderResult').textContent=b.dataset.source==='pc'?'Choose a folder in Windows…':'Opening…'
  const r=await api('folder',{source:b.dataset.source})
  if(r.cancelled){$('#folderResult').textContent='No folder selected.';return}
  sessionStorage.setItem('workspace',r.id);location.reload()
 }catch(e){$('#folderResult').textContent=status.textContent=e.message}finally{b.disabled=false}
}
async function loadEntries(){
 const {items}=lastInfo.desktop?await api('vault',{action:'list'}):{items:[]}
 $('#saved').replaceChildren()
 $('#passwordChoice').replaceChildren(new Option('Select a saved password',''))
 $('#vaultKey').replaceChildren(new Option('Use server or entered key',''))
 for(const item of items){
  const text=item.label+' · '+item.origin
  $(item.kind==='password'?'#passwordChoice':'#vaultKey').add(new Option(text,item.id))
  const row=element($('#saved'),'section','')
  element(row,'span',text+' · '+item.kind)
  element(row,'button','Delete').onclick=async()=>{
   if(!confirm('Delete '+text+' from this vault?'))return
   try{await api('vault',{action:'remove',id:item.id});await loadEntries()}catch(e){$('#vaultResult').textContent=e.message}
  }
 }
 if(!items.length)element($('#saved'),'small','No saved entries')
}
$('#vault').onclick=async()=>{
 $('#safe').showModal();$('#vaultResult').textContent=''
 try{await loadEntries()}catch(e){$('#vaultResult').textContent=e.message}
}
$('#safe').onclose=()=>{$('#entrySecret').value=''}
$('#storeEntry').onclick=async()=>{
 const result=$('#vaultResult'),button=$('#storeEntry')
 try{
  button.disabled=true;result.textContent='Encrypting…'
  const spec={action:'save',kind:$('#entryKind').value,label:$('#entryLabel').value,site:$('#entrySite').value,secret:$('#entrySecret').value}
  $('#entrySecret').value=''
  await api('vault',spec)
  $('#entryLabel').value=$('#entrySite').value=''
  await loadEntries();result.textContent='Saved with Windows encryption.'
 }catch(e){result.textContent=e.message}finally{button.disabled=false}
}
$('#browse').onclick=async()=>{
 $('#web').showModal()
 try{await loadEntries()}catch(e){$('#webResult').textContent=e.message}
}
for(const b of document.querySelectorAll('[data-web]'))b.onclick=async()=>{
 const action=b.dataset.web,result=$('#webResult')
 try{
  if(action==='password'){
   if(!webOrigin||!$('#passwordChoice').value)throw Error('Open the login page and choose a saved password.')
   if(!confirm('Fill the matching password on '+webOrigin+'? This gives the site access to it.'))return
  }
  b.disabled=true;result.textContent='Working…'
  const r=await api('browser',{action,url:$('#webUrl').value,target:$('#webTarget').value,text:action==='fill'?$('#webText').value:'',key:'Enter',id:$('#passwordChoice').value,origin:webOrigin})
  webOrigin=r.origin||''
  $('#webPage').textContent=r.closed?'':r.title+'\n\n'+r.text+'\n\nControls\n'+r.controls.map(c=>c.type+' · '+c.label).join('\n')
  result.textContent=r.closed?'Browser session ended':r.origin+(r.privateMode?' · Private, manual control only':'')
  if(r.closed)$('#webText').value=$('#webUrl').value=$('#webTarget').value=''
  result.scrollIntoView({block:'nearest'})
 }catch(e){result.textContent=e.message}finally{b.disabled=false}
}
setInterval(()=>{if(ready)api('heartbeat').catch(()=>{if(!busy)status.textContent='Connection lost. Reopen Slid Code Voice on your PC.'})},30000)
$('#noise').value=localStorage.getItem('slidNoise')||'auto'
$('#noise').onchange=()=>{localStorage.setItem('slidNoise',$('#noise').value);call?.filter()}
$('#timing').value=({'720':'700','1100':'700','1400':'2200'})[localStorage.getItem('slidTiming')]||localStorage.getItem('slidTiming')||'700'
$('#finishSpeech').onclick=()=>call?.flush()
$('#timing').onchange=()=>{localStorage.setItem('slidTiming',$('#timing').value);call?.retime();sync()}
function modelLabel(selector){
 const option=$(selector).selectedOptions[0]
 if(option?.value==='fast')return 'gpt-4.1-mini'
 return option?.text.split(' · ')[0].split(' / ')[0]||'Slid Code'
}
let lit='',micOff
const reduced=matchMedia('(prefers-reduced-motion: reduce)')
function renderFloor(){
 $('#floor').hidden=!call&&!voice&&!$('#partner').value
 $('#speakerA').textContent=modelLabel('#speed')
 $('#speakerB').textContent=modelLabel('#partner')+(away?' · Building':' · Standby')
 $('#speakerB').hidden=!$('#partner').value
 const moving=!reduced.matches&&localStorage.getItem('slidGlow')!=='off'
 $('#motion').textContent=moving?'Reactive':'Still'
 $('#motion').setAttribute('aria-pressed',String(moving))
 $('#voiceGlow').hidden=!moving
}
$('#motion').onclick=()=>{localStorage.setItem('slidGlow',$('#motion').getAttribute('aria-pressed')==='true'?'off':'on');renderFloor()}
reduced.addEventListener('change',renderFloor)
function lightSpeaker(name){
 const id=name==='You'?'You':$('#partner').value&&name===modelLabel('#partner')?'B':'A'
 if(lit===id)return
 clearSpeaker();lit=id
 $('main').dataset.speaker=id
 const tag=$('#speaker'+id);tag.classList.add('lit')
 const label=[...document.querySelectorAll('#thread article label')].reverse().find(x=>x.textContent===name)
 label?.classList.add('lit')
}
function clearSpeaker(){
 clearTimeout(micOff);lit='';delete $('main').dataset.speaker
 for(const x of document.querySelectorAll('.lit'))x.classList.remove('lit')
 $('#voiceGlow').style.opacity='0'
}
function levelSpeaker(name,rms){
 if(name==='You'){
  if(rms<0.018||lit&&lit!=='You')return
  lightSpeaker('You');clearTimeout(micOff);micOff=setTimeout(()=>{if(lit==='You')clearSpeaker()},360)
 }else if(!lit||lit==='You')return
 $('#voiceGlow').style.opacity=String(Math.min(.82,.12+Math.sqrt(Math.max(0,rms))*1.85))
}
draw();sync();refresh(true).then(async()=>{const items=await listSessions();if(items.length)await restore(items[0].id);ready=true;sync();checkConnection('github');checkConnection('git');checkConnection('ollama')}).catch(e=>{status.textContent=e.message;$('#model').textContent='Disconnected';$('#listen').textContent='Reconnect';$('#wave').disabled=false;$('#wave').onclick=()=>location.reload()})
let hovering,hoverTimer,docURL,docVersion=0
const fileSummary=m=>[m.type,m.size==null?'':m.size.toLocaleString()+' bytes',new Date(m.modified).toLocaleString()].filter(Boolean).join(' · ')
function hideInfo(){hovering=null;clearTimeout(hoverTimer);$('#fileHint').hidden=true}
function fileEvents(b,file,dir){
 if(!dir){
  b.draggable=true
  b.ondragstart=e=>{
   hideInfo();e.dataTransfer.effectAllowed='copy'
   e.dataTransfer.setData('application/x-slid-path',file)
   if(!input.disabled)input.closest('form').classList.add('dropReady')
  }
  b.ondragend=()=>input.closest('form').classList.remove('dropReady')
 }
 const hint=$('#fileHint')
 function show(){
  hideInfo();hovering=b
  hoverTimer=setTimeout(async()=>{
   try{
    const m=await api('preview',{file,info:true})
    if(hovering!==b||!b.isConnected)return
    hint.replaceChildren();element(hint,'strong',file);element(hint,'div',fileSummary(m))
    hint.hidden=false
    const r=b.getBoundingClientRect()
    hint.style.left=Math.max(8,Math.min(innerWidth-hint.offsetWidth-10,r.right+10))+'px'
    hint.style.top=Math.max(8,Math.min(innerHeight-hint.offsetHeight-10,r.top))+'px'
   }catch{hideInfo()}
  },280)
 }
 b.onmouseenter=b.onfocus=show;b.onmouseleave=b.onblur=hideInfo
 b.onkeydown=e=>{if(e.key==='Escape')hideInfo()}
 b.onclick=()=>{hideInfo();if(dir)showFolder(file.slice(0,-1));else showDoc(file)}
}
$('#files').addEventListener('scroll',hideInfo)
const composer=input.closest('form')
composer.addEventListener('dragover',e=>{
 if(e.dataTransfer.types.includes('application/x-slid-path')&&!input.disabled){e.preventDefault();e.dataTransfer.dropEffect='copy'}
})
composer.addEventListener('drop',e=>{
 composer.classList.remove('dropReady')
 const path=e.dataTransfer.getData('application/x-slid-path')
 if(!path||input.disabled||!visibleFiles.includes(path)||path.endsWith('/'))return
 e.preventDefault();fill(input.value+(input.value?' ':'')+JSON.stringify(path)+' ')
})
const quick=$('#quick'),query=$('#quickQuery'),rows=$('#quickRows')
let tab='all'
function openQuick(){
 if(!ready||document.querySelector('dialog[open]'))return
 hideInfo();tab='all';query.value='';quick.showModal();drawQuick();query.focus()
}
$('#quickOpen').onclick=openQuick
document.addEventListener('keydown',e=>{
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();openQuick()}
})
function drawQuick(){
 rows.replaceChildren()
 const q=query.value.trim().toLowerCase()
 const match=name=>name.toLowerCase().includes(q)
 $('#quickPath').textContent=tab==='apps'?'Applications':$('#folder').textContent+' / '+currentFolder
 for(const b of quick.querySelectorAll('[data-tab]'))b.setAttribute('aria-pressed',String(b.dataset.tab===tab))
 function row(label,type,action,file){
  const wrap=element(rows,'div','','qrow')
  const b=element(wrap,'button','','qopen')
  element(b,'span',label);element(b,'small',type);b.onclick=action
  if(file){
   const add=element(wrap,'button','+','qadd')
   add.setAttribute('aria-label','Add '+file+' to message')
   add.disabled=input.disabled
   add.onclick=()=>{quick.close();fill(input.value+(input.value?' ':'')+JSON.stringify(file)+' ')}
  }
 }
 async function folder(path){
  await showFolder(path);query.value='';tab='files';drawQuick();query.focus()
 }
 if(tab!=='files'){
  for(const id of ['places','drive','browse','mailOpen','conductorOpen','vault','appSource','manage']){
   const b=$('#'+id)
   if(!b.hidden&&!b.disabled&&match(b.textContent))row(b.textContent,'Open',()=>{quick.close();b.click()})
  }
  if(lastInfo.desktop)for(const name of lastInfo.launchers||[])if(match(name)){
   row(name,'Launch',async e=>{
    const button=e.currentTarget
    if(button.disabled)return
    button.disabled=true
    try{await api('launch',{name});quick.close();status.textContent='Started '+name}
    catch(err){$('#quickPath').textContent=err.message}finally{button.disabled=false}
   })
  }
 }
 if(tab!=='apps'){
  if(currentFolder)row('Parent folder','Up',()=>folder(currentFolder.split('/').slice(0,-1).join('/')))
  for(const f of visibleFiles){
   const name=f.slice(currentFolder?currentFolder.length+1:0)
   if(!match(name))continue
   if(f.endsWith('/'))row(name,'Folder',()=>folder(f.slice(0,-1)))
   else row(name,'Preview',()=>{quick.close();showDoc(f)},f)
  }
 }
 if(!rows.children.length)element(rows,'p','No matches. Try another name or folder.')
 rows.scrollTop=0
}
query.oninput=drawQuick
for(const b of quick.querySelectorAll('[data-tab]'))b.onclick=()=>{tab=b.dataset.tab;drawQuick();query.focus()}
quick.onkeydown=e=>{
 const options=[...rows.querySelectorAll('.qopen')],index=options.indexOf(document.activeElement)
 if(e.key==='Enter'&&e.target===query){e.preventDefault();options[0]?.click()}
 if(['ArrowDown','ArrowUp'].includes(e.key)){
  e.preventDefault()
  const next=index+(e.key==='ArrowDown'?1:-1)
  if(next<0)query.focus();else options[next]?.focus()
 }
}
$('#document').onclose=()=>{docVersion++;if(docURL)URL.revokeObjectURL(docURL);docURL=null;$('#docBody').replaceChildren()}
async function showDoc(file){
 const version=++docVersion,dlg=$('#document'),body=$('#docBody')
 $('#docTitle').textContent=file;$('#docInfo').textContent='Opening preview…';body.replaceChildren()
 $('#popDoc').disabled=true;dlg.showModal()

 $('#askDoc').onclick=()=>{dlg.close();fill('Review '+file+' and explain what you would improve.')}
 try{
  const m=await api('preview',{file})
  if(version!==docVersion)return
  $('#docInfo').textContent=fileSummary(m)
  if(m.mime)docURL=URL.createObjectURL(new Blob([Uint8Array.from(atob(m.bytes),x=>x.charCodeAt(0))],{type:m.mime}))
  if(m.mime==='application/pdf'){
   const frame=element(body,'iframe','');frame.title=file;frame.src=docURL
  }else if(m.mime){const img=element(body,'img','');img.alt=file;img.src=docURL}
  else element(body,'pre',m.text)
  $('#popDoc').disabled=false
  $('#popDoc').onclick=()=>{
   const popup=window.open('','slidDocument','popup,width=1024,height=820,resizable=yes,scrollbars=yes')
   if(!popup){$('#docInfo').textContent='Allow pop-ups to open a document window.';return}
   popup.opener=null;popup.document.title=file
   const style=popup.document.createElement('link');style.rel='stylesheet';style.href='/style.css';popup.document.head.append(style)
   const page=body.cloneNode(true);page.className='standalone'
   if(m.mime){
    const url=popup.URL.createObjectURL(new Blob([Uint8Array.from(atob(m.bytes),x=>x.charCodeAt(0))],{type:m.mime}))
    page.firstChild.src=url
   }
   popup.document.body.replaceChildren(page)
  }
 }catch(e){$('#docInfo').textContent=e.message}
}
let sender='',mailVersion=0
const mailbox=$('#mailRole'),mailState=$('#mailStatus')
async function mailRequest(action,fields={}){
 const version=++mailVersion
 mailState.textContent='Checking mailbox…'
 try{
  const r=await api('mail',{action,role:mailbox.value,...fields})
  if(version!==mailVersion)return
  mailState.textContent=r.email||sender||'Connect an account to begin.'
  return r
 }catch(e){if(version===mailVersion)mailState.textContent=e.message}
}
function clearDraft(){for(const id of ['to','subject','bodyText'])$('#'+id).value=''}
async function loadMailbox(){
 sender='';clearDraft();$('#draft').hidden=true;$('#messages').replaceChildren();$('#letter').textContent=''
 for(const id of ['mailPass','mailAddress','imap','smtp'])$('#'+id).value=''
 $('#compose').disabled=$('#inbox').disabled=true
 $('#mailSetup').open=true
 const r=await mailRequest('status')
 if(!r)return
 sender=r.email;$('#mailSetup').open=!sender
 $('#compose').disabled=$('#inbox').disabled=!sender
 $('#removeMail').disabled=!sender
 if(sender)$('#inbox').click()
 else mailState.textContent='Connect this mailbox below to use Inbox and Compose.'
}
$('#mailOpen').onclick=()=>{$('#mailBox').showModal();loadMailbox()}
$('#mailBox').onclose=()=>{mailVersion++;$('#mailPass').value='';clearDraft();$('#messages').replaceChildren();$('#letter').textContent=''}
mailbox.onchange=loadMailbox
$('#connectMail').onclick=async()=>{
 const password=$('#mailPass').value;$('#mailPass').value=''
 if(!$('#mailAddress').value.trim()||!password){mailState.textContent='Enter an email address and app password.';return}
 const r=await mailRequest('connect',{email:$('#mailAddress').value.trim(),password,imap:$('#imap').value.trim(),smtp:$('#smtp').value.trim(),port:Number($('#smtpPort').value)})
 if(r)loadMailbox()
}
$('#removeMail').onclick=async()=>{if(confirm('Disconnect this mailbox and delete its saved credentials?')&&await mailRequest('disconnect'))loadMailbox()}
$('#compose').onclick=()=>{$('#draft').hidden=false;$('#to').focus()}
$('#inbox').onclick=async()=>{
 const r=await mailRequest('list')
 if(!r)return
 const list=$('#messages');list.replaceChildren()
 if(!r.messages.length)list.textContent='Inbox empty'
 for(const m of r.messages){
  const b=element(list,'button',(m.from||'Unknown')+' · '+m.subject)
  b.onclick=async()=>{
   const msg=await mailRequest('read',{uid:m.uid})
   if(msg)$('#letter').textContent=[msg.from,msg.subject,'',msg.text,msg.truncated?'[Partial preview]':''].join('\n')
  }
 }
}
$('#sendMail').onclick=async()=>{
 const to=$('#to').value.trim(),subject=$('#subject').value,text=$('#bodyText').value
 if(!to||!text.trim()){mailState.textContent='Enter a recipient and message before sending.';return}
 if(!confirm('Send from '+sender+' to '+to+'?\n\n'+subject+'\n\n'+text))return
 $('#sendMail').disabled=true
 try{
  if(await mailRequest('send',{from:sender,to,subject,text})){
   clearDraft();$('#draft').hidden=true;mailState.textContent='Accepted by outgoing server.'
  }
 }finally{$('#sendMail').disabled=false}
}

const panel=$('#conductorPanel'),taskState=$('#conductorState')
let working=false,reviewed=null
async function changeProject(target){
 canSwitch()
 const helper=$('#partner').value
 $('#reset').click();remoteRepo='';$('#exitRemote').hidden=true
 $('#auto').value='off';$('#auto').onchange()
 workspaceId=target.workspace;sessionStorage.setItem('workspace',workspaceId)
 await refresh();$('#partner').value=helper;sync()
 const items=await listSessions()
 if(items.length)await restore(items[0].id)
 panel.close();document.body.classList.remove('open')
}
async function conduct(action,fields={}){
 if(working)return
 working=true;taskState.textContent='Checking Conductor…'
 for(const b of panel.querySelectorAll('button:not(.done)'))b.disabled=true
 try{
  if(['open','home','approve','reject','create'].includes(action))canSwitch()
  if(['open','home'].includes(action)&&input.value.trim()&&!confirm('Switch workspaces and clear the unsent draft?'))return
  const result=await api('conductor',{action,...fields})
  if(action==='open'||action==='home'){
   if(!panel.open)return
   await changeProject(result)
   if(action==='open'&&fields.build&&!pending&&!busy){
    const message=result.intent
    $('#welcome').hidden=true;say('You',message,'user')
    submit({message})
   }
   return
  }
  if(action==='create')$('#intent').value=''
  if(action==='approve'){await refresh();status.textContent='Merged locally. No remote push.'}
  const data=action==='list'?result:await api('conductor',{action:'list'})
  const rows=$('#taskRows');rows.replaceChildren()
  $('#conductorHome').hidden=!data.currentTask
  reviewed=null;$('#taskReview').hidden=true
  taskState.textContent=data.current?data.repo+' / '+data.current+' · '+data.tasks.length+' tasks'+(data.currentTask?' · Working in '+data.currentTask:''):'Open the root of a Git repository with at least one commit.'
  if(action==='approve')taskState.textContent='Merged into '+result.baseName+' locally. No remote push.'
  for(const t of data.tasks){
   const row=element(rows,'section','')
   const label=element(row,'strong',t.intent)
   element(label,'small',t.branch+' · '+t.status.replace('_',' '))
   if(['open','in_review'].includes(t.status)){
    const command=(text,fn)=>{element(row,'button',text).onclick=fn}
    command('Open',()=>conduct('open',{id:t.id}))
    command('Build',()=>{if(confirm('Send this task to Slid Code in its isolated workspace?'+String.fromCharCode(10)+t.intent))conduct('open',{id:t.id,build:true})})
    command('Review',()=>conduct('review',{id:t.id}))
    command('Reject',()=>{if(confirm('Reject '+t.branch+'? Files and branch will be retained.'))conduct('reject',{id:t.id})})
   }
  }
  if(action==='review'){
   reviewed=result
   $('#reviewTitle').textContent=result.branch+' · '+result.review.summary
   const nl=String.fromCharCode(10)
   $('#conductorDiff').textContent=[...result.review.findings.map(f=>f.message),...result.diff.map(f=>f.hunks.join(nl))].join(nl)
   $('#taskReview').hidden=false;$('#taskReview').scrollIntoView({block:'nearest'})
  }
  panel.dataset.repo=data.current||''
 }catch(e){taskState.textContent=e.message;taskState.scrollIntoView({block:'nearest'})}
 finally{
  working=false
  for(const b of panel.querySelectorAll('button:not(.done)'))b.disabled=false
  $('#newTask').disabled=!panel.dataset.repo
 }
}
$('#conductorOpen').onclick=()=>{panel.showModal();$('#taskReview').hidden=true;reviewed=null;conduct('list')}
$('#taskRefresh').onclick=()=>conduct('list')
$('#conductorHome').onclick=()=>conduct('home')
$('#newTask').onclick=()=>conduct('create',{intent:$('#intent').value.trim()})
$('#mergeTask').onclick=()=>{
 if(reviewed&&confirm('Merge the reviewed changes into '+reviewed.baseName+' locally?'))conduct('approve',{id:reviewed.id,tree:reviewed.tree})
}
