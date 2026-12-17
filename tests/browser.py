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
        page.locator('#voice').select_option(index=1)
        page.locator('#preview').click()
        expect(page.locator('#preview')).to_have_text('Stop preview')
        expect(page.locator('#preview')).to_contain_text('Preview',timeout=15000)
        page.reload()
        expect(page.locator('#voice')).to_have_value(list(json.loads(Path('web/voices.json').read_text(encoding='utf8')).values())[1])
        page.locator('#manage').click()
        page.locator('#fetchRepos').click()
        expect(page.locator('#repos')).to_be_visible(timeout=25000)
        print('GitHub repositories',page.locator('#repos option').count(),flush=True)
        page.locator('#dismiss').click()
        page.screenshot(path=str(Path(tempfile.gettempdir())/'slid-voice-ui.png'))
        page.locator('#wave').click()
        try:
            expect(page.locator('#listen')).to_have_text('End call',timeout=75000)
            expect(page.locator('#status')).to_contain_text('Speaking',timeout=30000)
            page.evaluate('b=>feed(b)',base64.b64encode(audio.read_bytes()).decode())
            page.locator('article.user').first.wait_for(timeout=25000)
            print('Voice auto-submitted',page.locator('article.user').first.inner_text(),flush=True)
            page.locator('article:not(.user)').first.wait_for(timeout=120000)
            expect(page.locator('#status')).to_contain_text('Speaking',timeout=30000)
            print('Spoken answer',page.locator('article:not(.user)').first.inner_text()[:100],flush=True)
            page.evaluate('b=>feed(b)',base64.b64encode(speech('Now add three to that result.')).decode())
            expect(page.locator('article.user')).to_have_count(2,timeout=30000)
            expect(page.locator('article:not(.user)')).to_have_count(2,timeout=120000)
            print('Second turn',page.locator('article:not(.user)').last.inner_text()[:100],flush=True)
            page.locator('#mic').click()
            expect(page.locator('#mic')).to_contain_text('Start voice')
            assert page.evaluate('dest.stream.getTracks().every(t=>t.readyState==="ended")')
        except Exception:
            print('Voice status',page.locator('#status').inner_text(),errors,flush=True)
            raise
        page.locator('#reset').click()
        page.set_viewport_size({'width':390,'height':800})
        assert page.evaluate("document.body.scrollWidth<=innerWidth")
        page.locator('#menu').click()
        page.locator('#setup').click()
        page.locator('#close').click()
        page.locator('#menu').click()
        page.set_viewport_size({'width':1366,'height':820})
        page.locator('form textarea').fill('Read hello.js then edit hello.js so an empty name greets world. Use the edit tool now.')
        page.locator('#send').click()
        page.locator('.approve, body:has(form textarea:enabled) article:not(.user)').first.wait_for(timeout=120000)
        if not page.locator('.approve').count():
            print('Edit response',page.locator('article:not(.user)').last.inner_text()[:200],flush=True)
            raise AssertionError('Missing edit proposal')
        assert (root/'hello.js').read_bytes()==Path('demo/hello.js').read_bytes()
        page.locator('.approve').click()
        expect(page.locator('form textarea')).to_be_enabled(timeout=180000)
        assert 'world' in (root/'hello.js').read_text().lower()
        assert not errors, errors
        print('PASS real LiveKit model edit, browser approval, responsive layout, LiveKit synthetic microphone round trip')
        browser.close()
    finally:
        proc.terminate()
        proc.wait()
