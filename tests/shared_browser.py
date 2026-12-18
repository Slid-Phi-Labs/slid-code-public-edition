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
  p=subprocess.Popen(['node','server.mjs',str(root)],env={**os.environ,'LOCALAPPDATA':d,'SLID_MEMORY_DIR':d+'/store','SLID_SESSION_KEY':key,'SLID_HEADLESS':'1','SLID_PORT':port})
  for _ in range(120):
   try:urllib.request.urlopen(url,timeout=1).close();return p
   except OSError:time.sleep(.15)
  p.terminate();raise RuntimeError('Server failed to launch')
 p=start()
 try:
  browser=pw.chromium.launch(headless=True)
  page=browser.new_page(viewport={'width':1366,'height':830})
  errors=[]
  page.on('pageerror',lambda e:errors.append(str(e)))
  page.on('dialog',lambda dialog:dialog.accept())
  page.goto(url+'/#'+key)
  loc=page.locator
  for i in range(6):(root/f'zzz{i}.txt').write_text('data')
  page.reload()
  expect(loc('#files button')).to_have_count(7)
  assert loc('#files').evaluate('(el)=>el.clientHeight===102 && el.scrollHeight>el.clientHeight')
  assert loc('aside h2').first.evaluate('(el)=>getComputedStyle(el).color')=='rgb(244, 198, 109)'
  page.keyboard.press('Control+k')
  expect(loc('#quick')).to_be_visible()
  loc('#quickQuery').fill('manual')
  loc('.qadd').click()
  expect(loc('form textarea')).to_have_value('"manual.txt" ')
  loc('#quickOpen').click()
  loc('#quickQuery').fill('manual')
  page.keyboard.press('Enter')
  expect(loc('#docBody')).to_contain_text('clean test')
  loc('#document .done').click()
  loc('#quickOpen').click()
  loc('[data-tab="apps"]').click()
  expect(loc('#quickRows')).to_contain_text('Notepad')
  page.keyboard.press('Escape')
  file=loc('#files button').filter(has_text='manual.txt')
  loc('form textarea').fill('')
  file.drag_to(loc('form textarea'))
  expect(loc('form textarea')).to_have_value('"manual.txt" ')
  assert page.evaluate('''async()=> (await fetch('/api/launch',{method:'POST',headers:{Authorization:'Bearer '+sessionStorage.getItem('slid'),'Content-Type':'application/json'},body:JSON.stringify({name:'unlisted.exe'})})).status===403''')
  file.hover();expect(loc('#fileHint')).to_contain_text('bytes')
  file.click();expect(loc('#docBody')).to_contain_text('clean test')
  with page.expect_popup() as win:loc('#popDoc').click()
  expect(win.value.locator('body')).to_contain_text('clean test')
  win.value.close();loc('#document .done').click()
  loc('#conductorOpen').click();expect(loc('#conductorState')).to_contain_text('Git repository',timeout=18000)
  loc('#conductorPanel .done').click()
  loc('#mailOpen').click();expect(loc('#mailRole option')).to_have_count(2)
  loc('#mailBox .done').click()
  print('PASS preview, hover, popup and mailbox selector',flush=True)
  loc('#manage').click();loc('#library').select_option('openai');loc('#discover').click()
  expect(loc('#schemas')).to_contain_text('tools connected',timeout=30000)
  loc('#dismiss').click()
  print('PASS MCP discovery',flush=True)
  loc('#partner').select_option('standard')
  loc('form textarea').fill('What is a creative use of a blue marble? Answer in one sentence. Avoid tool calls.')
  loc('#awayBuild').click()
  expect(loc('#thread article:not(.user)')).to_have_count(3,timeout=180000)
  tags=loc('#thread article:not(.user) label').all_text_contents()
  assert len(set(tags))==2,tags
  assert 'unavailable' not in loc('#thread').inner_text().lower()
  print('PASS real MMSW',tags,flush=True)
  p.terminate();p.wait();p=start();page.reload()
  expect(loc('#thread article:not(.user)')).to_have_count(3,timeout=15000)
  loc('#forget').click();expect(loc('#sessions option')).to_have_count(1)
  page.reload();expect(loc('#folder')).to_have_text('project');expect(loc('#thread article')).to_have_count(0)
  assert not errors,errors
  print('PASS restart, deletion and browser errors check',flush=True)
  browser.close()
 finally:
  p.terminate();p.wait()
