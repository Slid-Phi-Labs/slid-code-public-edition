"""Opt-in LiveKit test. Sends synthetic speech only. Uses inference credits."""
import asyncio,io,wave,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from voice import speak,listen,aiohttp
from livekit import rtc
async def test():
    async with aiohttp.ClientSession() as session:
        data=await speak('Please review the code and explain the changes.',session)
        print('TTS received',len(data),'bytes',flush=True)
        with wave.open(io.BytesIO(data)) as wav:
            n=wav.getnframes()
            frame=rtc.AudioFrame(data=wav.readframes(n),sample_rate=24000,num_channels=1,samples_per_channel=n)
        converter=rtc.AudioResampler(input_rate=24000,output_rate=16000)
        pcm=b''.join(bytes(f.data) for f in [*converter.push(frame),*converter.flush()])
        transcript=await listen(pcm+b'\0'*32000,session)
        print('Transcribed synthetic speech:',transcript,flush=True)
        assert 'code' in transcript.lower() and 'review' in transcript.lower()
try:asyncio.run(asyncio.wait_for(test(),45))
except Exception as e:
    while e:
        print(type(e).__name__,getattr(e,'status_code',None),flush=True)
        e=e.__cause__
    sys.exit(1)
