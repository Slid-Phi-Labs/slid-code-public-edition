"""Exercise real local UI with third-party and destructive operations intercepted."""
import os, subprocess, tempfile, secrets, time, socket, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

with tempfile.TemporaryDirectory() as temp,sync_playwright() as pw:
 root=Path(temp)/'project';root.mkdir();(root/'file.txt').write_text('sample file')
 (root/'nested').mkdir();(root/'nested'/'child.txt').write_text('child')
 with socket.socket() as s:
  s.bind(('127.0.0.1',0));port=str(s.getsockname()[1])
 url='http://127.0.0.1:'+port
 key=secrets.token_hex(32)
 env={**os.environ,'SLID_SESSION_KEY':key,'SLID_PORT':port,'SLID_HEADLESS':'1','LOCALAPPDATA':temp,'SLID_MEMORY_DIR':temp+'/store'}
 proc=subprocess.Popen(['node','server.mjs',str(root)],env=env,stdout=subprocess.DEVNULL)
 try:
  for i in range(100):
   try:urllib.request.urlopen(url,timeout=1).close();break
   except OSError:time.sleep(.15)
  browser=pw.chromium.launch(headless=True)
  page=browser.new_page(viewport={'width':1366,'height':820});page.set_default_timeout(3500)
  errors=[];events=[];clicks=set();disconnected=False
  page.on('pageerror',lambda e:errors.append(type(e).__name__))
  page.on('dialog',lambda d:d.accept('restored.txt') if d.type=='prompt' else d.accept())
  def route(r):
   global disconnected
   op=r.request.url.split('/')[-1]
   if op in ['sessions','preview','directory','heartbeat']:return r.continue_()
   if op=='status':
    res=r.fetch();data=res.json();data.update(voiceReady=False,tavily=True,drives=['drive','shared'],launchers=['Notepad'])
    return r.fulfill(json=data)
   a=r.request.post_data_json or {};act=a.get('action','')
   events.append((op,act))
   if op=='check':data={'repos':['test/fixture']} if a['name']=='repos' else {'account':'Verified'}
   elif op=='mail':
    if act=='disconnect':disconnected=True
    if act=='connect':disconnected=False
    data={'email':'' if disconnected else 'team@example.org','messages':[{'uid':1,'from':'unit','subject':'sample mail'}],'text':'body'}
   elif op=='browser':data={'origin':'https://example.org','title':'Fixture','text':'test','controls':[],'closed':act=='close'}
   elif op=='depot':data={'items':[{'name':'sample','size':10,'sha256':'a'*64}],'hub':'Test hub','team':'A'}
   elif op=='phone':data={'enabled':act=='start'}
   elif op=='vault':data={'items':[]}
   elif op=='turn':data={'text':'Fixture reply','events':[]}
   elif op=='search':data={'results':[{'title':'Found','content':'OK','url':'https://example.org'}]}
   elif op=='notes':data={'notes':[]}
   elif op=='model':data={'id':'model-'+a['provider'],'label':'Fixture '+a['provider']}
   elif op=='local-models':data={'models':['local']}
   elif op in ['library','attach']:data={'tools':[{'name':'tool'}] if op=='library' else ['tool']}
   elif op=='folder':data={'cancelled':True}
   elif op=='checkout':return r.fulfill(status=400,json={'error':'Clone fixture refused'})
   elif op=='launch':data={'started':True}
   else:errors.append(op);return r.abort()
   r.fulfill(json=data)
  page.route('**/api/**',route)
  L=page.locator
  def click(sel):
   clicks.add(sel);L(sel).click();page.wait_for_timeout(55)
  def close(id):click('#'+id+' .done')
  page.goto(url+'/#'+key)
  expect(L('form textarea')).to_be_enabled()
  print('ready',flush=True)
  for button in L('#suggest button').all():
   button.click();assert L('form textarea').input_value()
  click('#reset')
  for value in ['300','2200','-1','700']:L('#timing').select_option(value)
  for value in ['strong','browser','auto']:L('#noise').select_option(value)
  for i in range(L('#voice option').count()):
   L('#voice').select_option(index=i);click('#preview')
   expect(L('#preview')).to_have_text('Stop preview')
   click('#preview')
  for value in ['reads','edits','all','off']:L('#auto').select_option(value)
  L('#partner').select_option('standard' if L('#speed').input_value()!='standard' else 'fast') if L('#partner option').count()>1 else None
  if L('#motion').is_visible():click('#motion');click('#motion')
  click('#reset')
  for id in ['places','drive']:
   click('#'+id)
   for src in ['pc','drive','shared','home']:click('[data-source='+src+']')
   close('folders')
  click('#appSource')
  click('#pairAndroid');click('#startPair');click('#stopPair');close('android')
  click('#setup');click('#close');click('#wave');click('#close');click('#mic');click('#close')
  click('#quickOpen');click('[data-tab=apps]');L('#quickQuery').fill('Notepad');page.keyboard.press('Enter')
  expect(L('#status')).to_contain_text('Started')
  click('#quickOpen');click('[data-tab=files]');click('#quickRows .qopen:has-text("nested")');click('#quickRows .qopen:has-text("child")')
  click('#askDoc');expect(L('form textarea')).to_have_value('Review nested/child.txt and explain what you would improve.')
  click('#files .dir');click('#reset')
  print('navigation',flush=True)
  click('#mailOpen')
  for role in ['agent','user']:
   L('#mailRole').select_option(role);click('#inbox');click('#messages button');expect(L('#letter')).to_contain_text('body')
   click('#compose');L('#to').fill('test@example.org');L('#subject').fill('test');L('#bodyText').fill('test');click('#sendMail')
   click('#mailSetup summary');click('#removeMail');L('#mailAddress').fill('user@example.org');L('#mailPass').fill('test-only');click('#connectMail')
  close('mailBox')
  click('#browse')
  for action in ['open','inspect','fill','click','press','back','password','close']:click('[data-web='+action+']')
  close('web')
  click('#vault');click('#storeEntry');close('safe')
  click('#depotOpen');click('#depotRefresh');click('#depotDialog summary');click('#depotLocal');click('#depotConnect')
  L('#depotFile').fill('file.txt');click('#depotPublish');click('#depotItems button');close('depotDialog')
  print('mail, browser, vault, depot',flush=True)
  for provider in ['claude','ollama','livekit','xai','openrouter','openai','custom']:
   L('#speed').select_option('add');L('#provider').select_option(provider);click('#connectModel');expect(L('#models')).to_be_hidden()
  click('#manage')
  for i in range(L('#checks button').count()):L('#checks button').nth(i).click()
  click('#discover');click('#notes');L('#query').fill('fixture');click('#searchTools')
  for opt in ['openai','aws','microsoft','deepwiki','cloudflare','context7']:
   L('#preset').select_option(opt);click('#attach')
  click('#fetchRepos');L('#repos').select_option('test/fixture');click('#clone')
  expect(L('#feedback')).to_contain_text('Clone fixture refused')
  click('#editRepo');click('#exitRemote')
  print('connections',flush=True)
  for i in range(L('#workflowOp option').count()):
   click('#manage');click('#fetchRepos');L('#repos').select_option('test/fixture')
   if not L('#actionsPanel').evaluate('e=>e.open'):click('#actionsPanel summary')
   L('#workflowOp').select_option(index=i)
   for id,v in [('workflowId','123'),('workflowRef','main'),('ghPath','issues')]:
    if L('#'+id).is_visible():L('#'+id).fill(v)
   click('#performGithub');expect(L('#connections')).to_be_hidden();expect(L('form textarea')).to_be_enabled();click('#exitRemote')
  print('GitHub actions',flush=True)
  static=page.evaluate('''()=>[...document.querySelectorAll('button')].filter(b=>!b.onclick && b.id!=='send' && b.id).map(b=>b.id)''')
  assert not static,static
  for w in [1366,390]:
   page.set_viewport_size({'width':w,'height':820})
   if w<500:click('#menu')
   for button,dlg in [('mailOpen','mailBox'),('places','folders'),('quickOpen','quick'),('browse','web'),('vault','safe'),('setup','guide'),('depotOpen','depotDialog'),('pairAndroid','android')]:
    click('#'+button)
    assert L('#'+dlg).evaluate('e=>e.open && e.getBoundingClientRect().right<=innerWidth+1'),(w,dlg)
    page.keyboard.press('Escape')
   if w<500:click('#menu')
   click('#manage');click('#dismiss')
  assert not errors,errors
  print('PASS',len(clicks),'unique selectors,',len(events),'intercepted calls, 17 workflow options, 7 providers')
  browser.close()
 finally:
  proc.terminate();proc.wait()
