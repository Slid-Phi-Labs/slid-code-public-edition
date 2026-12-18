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
             if(window.addNoise){const osc=fakeCtx.createOscillator(),gain=fakeCtx.createGain();osc.frequency.value=50;gain.gain.value=.025;osc.connect(gain);gain.connect(dest);osc.start()}n.connect(dest);n.start();window.audioEnd=performance.now()+1000*n.buffer.duration
           }
           return dest.stream
        }""")
        page.goto(url+'/#'+secret)
        expect(page.locator('#voice option')).to_have_count(8)
        page.once('dialog',lambda dialog:dialog.accept())
        page.locator('#partner').select_option('standard')
        for width in (390,1366):
            page.set_viewport_size({'width':width,'height':820})
            page.wait_for_timeout(200)
            assert page.evaluate('''() => {
              const [a,u,b,f]=['speakerA','speakerYou','speakerB','floor'].map(id=>document.getElementById(id).getBoundingClientRect())
              return a.width>0 && b.width>0 && a.right<=u.left && b.left>=u.right && a.left-f.left<18 && f.right-b.right<18 && Math.abs(a.top-b.top)<4
            }'''),width
        print('Model positions verified at 390 and 1366 px',flush=True)
        page.evaluate('''() => {
          window.oldCall=new WebSocket('ws://'+location.host+'/conversation')
          oldCall.onopen=()=>oldCall.send(sessionStorage.getItem('slid'))
          oldCall.onmessage=e=>{if(JSON.parse(e.data).kind==='ready')window.firstReady=true}
          oldCall.onclose=e=>window.previousClose=e.code
        }''')
        page.wait_for_function('window.firstReady===true',timeout=35000)
        assert page.evaluate('''() => new Promise(resolve=>{
          const invalid=new WebSocket('ws://'+location.host+'/conversation')
          invalid.onopen=()=>invalid.send('invalid')
          invalid.onclose=e=>resolve(e.code===1008 && oldCall.readyState===1)
        })''')
        print('Invalid login rejected without displacing call',flush=True)
        page.evaluate('''() => {
          window.partialReply=false;window.observed=[];window.marks={};
          setInterval(()=>{
            if(document.querySelector('#thread .showReply'))window.partialReply=true
            const who=document.querySelector("main").dataset.speaker
            const glow=+getComputedStyle(document.querySelector("#voiceGlow")).opacity
            const lit=document.querySelector("#floor .lit")?.textContent
            if(window.audioEnd){for(const [k,yes] of Object.entries({submit:document.querySelector('#thread article.user'),firstText:document.querySelector('#thread article:not(.user)'),firstAudio:who==='A',partnerAudio:who==='B'}))if(yes)marks[k]??=Math.round(performance.now()-audioEnd)};if(who&&lit&&glow>.12)observed.push([who,lit,glow])
          },25)
        }''')
        if os.getenv('SLID_TEST_NOISE')=='1':
            page.evaluate('window.addNoise=true')
            page.locator('#noise').select_option('strong')
        page.locator('#wave').click()
        expect(page.locator('#status')).to_contain_text('Speaking',timeout=30000)
        page.wait_for_function('window.previousClose===4001',timeout=5000)
        print('Reconnected with the first socket still open',flush=True)
        expect(page.locator('#status')).to_contain_text('Listening',timeout=15000)
        page.evaluate('b=>feed(b)',base64.b64encode(audio.read_bytes()).decode())
        def wait(expr,timeout):
            until=time.monotonic()+timeout/1000
            while time.monotonic()<until:
                if page.evaluate(expr):return
                page.wait_for_timeout(120)
            print(page.evaluate('marks'),flush=True);raise AssertionError((expr,page.locator('#status').inner_text(),errors))
        wait("observed.some(x=>x[0]==='You')",timeout=20000)
        wait("document.querySelector('#thread article.user')",timeout=18000)
        print('Speech submitted',flush=True)
        wait("observed.some(x=>x[0]==='A' && x[1]!=='You') && document.querySelector('#thread article:not(.user)')",timeout=65000)
        print('First reply received',flush=True)
        expect(page.locator('#partner')).to_have_value('standard')
        expect(page.locator('#pauseJob')).to_be_hidden(timeout=15000)
        expect(page.locator('#thread article:not(.user)')).to_have_count(1,timeout=5000)
        assert page.evaluate("!observed.some(x=>x[0]==='B')")
        wait("marks.firstAudio && partialReply && !document.querySelector('#thread .showReply') && !document.querySelector('#floor .lit')",timeout=60000)
        assert page.evaluate("partialReply && !document.querySelector('#thread .showReply') && [...document.querySelectorAll('#thread article:not(.user) div')].every(el=>el.textContent.trim().length>0)")
        print('Speech levels and labels:',page.evaluate('''() => Object.fromEntries(['You','A','B'].map(k=>[k,[...new Set(observed.filter(x=>x[0]===k).map(x=>x[1]))].concat(new Set(observed.filter(x=>x[0]===k).map(x=>x[2])).size)]))'''))
        print(page.evaluate('marks'),flush=True);assert not errors,errors
        browser.close()
    finally:
        proc.terminate()
        proc.wait()
