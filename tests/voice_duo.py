"""Browser integration smoke test. Run from project root with Python Playwright."""
import json, base64, os, secrets, subprocess, shutil, tempfile, time, urllib.request, socket
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
    root=Path(temp)/'sample'
    shutil.copytree('demo',root)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=str(sock.getsockname()[1])
    secret=secrets.token_hex(32)
    proc=subprocess.Popen(['node','server.mjs',str(root)],env={**os.environ,'SLID_SESSION_KEY':secret,'SLID_PORT':port,'SLID_HEADLESS':'1'})
    try:
        url='http://127.0.0.1:'+port
        for i in range(60):
            try:
                urllib.request.urlopen(url,timeout=1).close()
                break
            except OSError: time.sleep(.15)
        def speech(text):
            req=urllib.request.Request(url+'/api/voice',data=json.dumps({'op':'speak','text':text}).encode(),headers={'Authorization':'Bearer '+secret,'Content-Type':'application/json'})
            with urllib.request.urlopen(req,timeout=85) as response:
                return base64.b64decode(json.load(response)['audio'])
        audio=Path(temp)/'fixture.wav'
        audio.write_bytes(speech('Please tell me what two plus two is.'))
        browser=pw.chromium.launch(headless=True,args=['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+str(audio)])
        page=browser.new_page(viewport={'width':1366,'height':820})
        errors=[]
        page.on('pageerror',lambda err:errors.append(str(err)))
        page.add_init_script("""navigator.mediaDevices.getUserMedia=async()=>{
           window.fakeCtx=new AudioContext()
           window.dest=fakeCtx.createMediaStreamDestination()
           window.feed=async b64=>{
             await fakeCtx.resume()
             const n=fakeCtx.createBufferSource()
             n.buffer=await fakeCtx.decodeAudioData(Uint8Array.from(atob(b64),c=>c.charCodeAt(0)).buffer)
             n.connect(dest);n.start()
           }
           return dest.stream
        }""")
        page.goto(url+'/#'+secret)
        expect(page.locator('#voice option')).to_have_count(8)
        page.once('dialog',lambda dialog:dialog.accept())
        page.locator('#partner').select_option('standard')
        page.evaluate('''() => {
          window.observed=[]
          setInterval(()=>{
            const who=document.querySelector("main").dataset.speaker
            const glow=+getComputedStyle(document.querySelector("#voiceGlow")).opacity
            const lit=document.querySelector("#floor .lit")?.textContent
            if(who&&lit&&glow>.12)observed.push([who,lit,glow])
          },25)
        }''')
        page.locator('#wave').click()
        expect(page.locator('#status')).to_contain_text('Speaking',timeout=30000)
        page.evaluate('b=>feed(b)',base64.b64encode(audio.read_bytes()).decode())
        def wait(expr,timeout):
            until=time.monotonic()+timeout/1000
            while time.monotonic()<until:
                if page.evaluate(expr):return
                page.wait_for_timeout(120)
            raise AssertionError((expr,page.locator('#status').inner_text(),errors))
        wait("observed.some(x=>x[0]==='You')",timeout=20000)
        wait("observed.some(x=>x[0]==='B')",timeout=150000)
        expect(page.locator('#thread article:not(.user)')).to_have_count(2,timeout=60000)
        wait("!document.querySelector('#floor .lit')",timeout=60000)
        print('Speech levels and labels:',page.evaluate('''() => Object.fromEntries(['You','A','B'].map(k=>[k,[...new Set(observed.filter(x=>x[0]===k).map(x=>x[1]))].concat(new Set(observed.filter(x=>x[0]===k).map(x=>x[2])).size)]))'''))
        assert not errors,errors
        browser.close()
    finally:
        proc.terminate()
        proc.wait()
