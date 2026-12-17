"""LiveKit Inference worker. One JSON line per request. No recordings on disk."""
import asyncio, base64, io, json, logging, sys, wave
import aiohttp
from livekit import rtc
from livekit.agents import inference, stt, APIConnectOptions

logging.disable(logging.CRITICAL)
options=APIConnectOptions(max_retry=0,timeout=12)
from pathlib import Path
voices=json.loads((Path(__file__).parent/'web/voices.json').read_text(encoding='utf8'))
def choose(value=None):
    return value if value in voices.values() else next(iter(voices.values()))
async def speak(text,session,voice=None):
    t=inference.TTS(model='cartesia/sonic-3',voice=choose(voice),language='en',sample_rate=24000,http_session=session)
    try:
        data=io.BytesIO()
        with wave.open(data,'wb') as wav:
            wav.setparams((1,2,24000,0,'NONE','NONE'))
            async with t.synthesize(text,conn_options=options) as stream:
                async for event in stream:
                    f=event.frame
                    if f.num_channels!=1 or f.sample_rate!=24000:raise ValueError('audio parameters')
                    wav.writeframes(bytes(f.data))
        if len(data.getvalue())<=44:raise ValueError('empty speech')
        return data.getvalue()
    finally:await t.aclose()

async def listen(pcm,session):
    recognizer=inference.STT(model='deepgram/nova-3',language='en',sample_rate=16000,http_session=session)
    parts=[]
    try:
        async with recognizer.stream(conn_options=options) as stream:
            for i in range(0,len(pcm),3200):
                chunk=pcm[i:i+3200]
                stream.push_frame(rtc.AudioFrame(data=chunk,sample_rate=16000,num_channels=1,samples_per_channel=len(chunk)//2))
            stream.end_input()
            async for event in stream:
                if event.type==stt.SpeechEventType.FINAL_TRANSCRIPT and event.alternatives:
                    parts.append(event.alternatives[0].text)
        return ' '.join(parts).strip()
    finally:await recognizer.aclose()

async def handle(req,session):
    if req['op']=='speak':
        return {'audio':base64.b64encode(await speak(req['text'][:900],session,req.get('voice'))).decode()}
    if req['op']=='listen':
        pcm=base64.b64decode(req['audio'],validate=True)
        if not 0<len(pcm)<=1920000 or len(pcm)%2:raise ValueError('invalid audio')
        return {'text':await listen(pcm,session)}
    raise ValueError('operation')

async def main():
    async with aiohttp.ClientSession() as session:
        while line:=await asyncio.to_thread(sys.stdin.buffer.readline):
            try:
                result=await asyncio.wait_for(handle(json.loads(line),session),35)
            except Exception as e:
                result={'error':'LiveKit request failed ('+type(e).__name__+'). Check project access and network.'}
            print(json.dumps(result),flush=True)
if __name__=='__main__':asyncio.run(main())
