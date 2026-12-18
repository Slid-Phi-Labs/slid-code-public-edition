"""Full-duplex LiveKit Inference audio over private parent process pipes."""
import asyncio
import base64
import json
import sys

from voice import APIConnectOptions, aiohttp, choose, inference, options, rtc, stt

# Nova-3 may finalize multiple segments during one thought. The client owns
# conversational endpointing and can keep collecting them in manual mode.
TRANSCRIPTION = {
    "interim_results": True,
    "punctuate": True,
    "endpointing": 250,
    "vad_events": True,
    "keyterm": ["Slid Code", "Conductor", "GitHub", "MMSW", "PowerShell"],
}
STT_CONNECTION = APIConnectOptions(max_retry=1, retry_interval=0.25, timeout=12)


def emit(kind, **fields):
    print(json.dumps(dict(kind=kind, **fields), separators=(",", ":")), flush=True)


async def transcribe(stream):
    kind = stt.SpeechEventType
    try:
        async for event in stream:
            if event.type == kind.START_OF_SPEECH:
                emit("onset")
            elif event.type == kind.END_OF_SPEECH:
                # No text here. LiveKit can include the last final again.
                emit("boundary")
            elif event.type in (kind.INTERIM_TRANSCRIPT, kind.FINAL_TRANSCRIPT) and event.alternatives:
                part = event.alternatives[0]
                text = part.text.strip()
                if text:
                    emit("final" if event.type == kind.FINAL_TRANSCRIPT else "partial",
                         text=text, confidence=part.confidence)
    except asyncio.CancelledError:
        raise
    except Exception:
        pass
    emit("failed")


async def speak_one(speaker, item):
    turn = item["turn"]
    sent = False
    try:
        speaker.update_options(voice=choose(item.get("voice")))
        # A transient failure may be retried only before any audio was sent.
        for attempt in range(2):
            try:
                async with speaker.synthesize(item["text"], conn_options=options) as chunks:
                    async for chunk in chunks:
                        frame = chunk.frame
                        if frame.num_channels != 1 or frame.sample_rate != 24000:
                            raise ValueError("Unexpected synthesis format")
                        if frame.samples_per_channel:
                            emit("audio", turn=turn, pcm=base64.b64encode(frame.data).decode("ascii"))
                            sent = True
                if not sent:
                    raise ValueError("Empty audio")
                emit("done", turn=turn)
                return
            except Exception:
                if sent or attempt:
                    raise
                await asyncio.sleep(0.15)
    except Exception:
        emit("speakerError", turn=turn)


async def speech_loop(speaker, queue):
    while True:
        item = await queue.get()
        await speak_one(speaker, item)


async def main():
    async with aiohttp.ClientSession() as session:
        recognizer = inference.STT(model="deepgram/nova-3", language="en", sample_rate=16000,
                                   extra_kwargs=TRANSCRIPTION.copy(), http_session=session)
        speaker = inference.TTS(model="cartesia/sonic-3", voice=choose(), language="en",
                                sample_rate=24000, http_session=session)
        speaker.prewarm()
        try:
            async with recognizer.stream(conn_options=STT_CONNECTION) as stream:
                reader = asyncio.create_task(transcribe(stream))
                queue = asyncio.Queue(maxsize=8)
                speech = asyncio.create_task(speech_loop(speaker, queue))
                emit("ready")
                try:
                    while line := await asyncio.to_thread(sys.stdin.buffer.readline):
                        data = json.loads(line)
                        if data["op"] == "mic":
                            pcm = base64.b64decode(data["pcm"], validate=True)
                            stream.push_frame(rtc.AudioFrame(data=pcm, sample_rate=16000,
                                                             num_channels=1, samples_per_channel=len(pcm)//2))
                        elif data["op"] == "interrupt":
                            # Only an explicit human interruption clears queued speech.
                            speech.cancel()
                            await asyncio.gather(speech, return_exceptions=True)
                            queue = asyncio.Queue(maxsize=8)
                            speech = asyncio.create_task(speech_loop(speaker, queue))
                        elif data["op"] == "speak":
                            if queue.full():
                                emit("speakerError", turn=data["turn"])
                            else:
                                queue.put_nowait(data)
                finally:
                    reader.cancel()
                    speech.cancel()
                    await asyncio.gather(reader, speech, return_exceptions=True)
        finally:
            await asyncio.gather(speaker.aclose(), recognizer.aclose(), return_exceptions=True)


if __name__ == "__main__" and sys.stdin.buffer.readline().strip() == b"start":
    asyncio.run(main())
