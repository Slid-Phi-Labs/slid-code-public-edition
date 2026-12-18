import os, tempfile, secrets, socket, time, subprocess, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
with tempfile.TemporaryDirectory() as d,sync_playwright() as pw:
 root=Path(d)/'project';root.mkdir();(root/'manual.txt').write_text('A clean test document.')
 with socket.socket() as sock:
  sock.bind(('127.0.0.1',0));port=str(sock.getsockname()[1])
 url='http://127.0.0.1:'+port
 key=secrets.token_hex(32)
 def start():
  p=subprocess.Popen(['node','server.mjs',str(root)],env={**os.environ,'LOCALAPPDATA':d,'SLID_MEMORY_DIR':d+'/store','SLID_CONDUCTOR_DIR':d+'/branches','SLID_SESSION_KEY':key,'SLID_HEADLESS':'1','SLID_PORT':port})
  for _ in range(120):
   try:urllib.request.urlopen(url,timeout=1).close();return p
   except OSError:time.sleep(.15)
  p.terminate();raise RuntimeError('Server failed to launch')
 def git(*args):
  return subprocess.check_output(['git',*args],cwd=root,text=True).strip()
 git('init','-q','-b','main');git('config','user.name','Test');git('config','user.email','test@example.org')
 git('add','manual.txt');git('commit','-qm','baseline')
 p=start()
 try:
  browser=pw.chromium.launch(headless=True)
  page=browser.new_page(viewport={'width':1366,'height':830})
  errors=[]
  page.on('pageerror',lambda e:errors.append(str(e)))
  page.on('dialog',lambda dialog:dialog.accept())
  page.goto(url+'/#'+key)
  loc=page.locator

  page.set_default_timeout(20000)
  expect(loc('form textarea')).to_be_enabled(timeout=15000)
  loc('#conductorOpen').click()
  loc('#intent').fill('Read manual.txt then use the edit tool to replace its content with exactly blue sky. Do not use git or any other tools.')
  loc('#newTask').click()
  page.get_by_role('button',name='Build',exact=True).click()
  expect(loc('.approve')).to_be_visible(timeout=65000)
  assert (root/'manual.txt').read_text()=='A clean test document.'
  loc('.approve').click()
  expect(loc('form textarea')).to_be_enabled(timeout=65000)
  loc('#conductorOpen').click()
  page.get_by_role('button',name='Review',exact=True).click()
  expect(loc('#conductorDiff')).to_contain_text('+blue sky',timeout=30000)
  assert (root/'manual.txt').read_text()=='A clean test document.'
  print('PASS isolated live model edit and review',flush=True)
  loc('#mergeTask').click()
  expect(loc('#conductorState')).to_contain_text('Merged into main locally',timeout=35000)
  assert git('show','HEAD:manual.txt')=='blue sky'
  loc('#conductorHome').click()
  expect(loc('#folder')).to_have_text('project',timeout=20000)
  assert not errors
  print('PASS approved local merge and workspace return',flush=True)
  browser.close()
 finally:
  p.terminate();p.wait()
