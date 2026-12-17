"""Private loopback adapter for the unmodified GitDepot Hub. No durable member keys."""
import os,sys,hashlib,threading
from http.server import ThreadingHTTPServer
os.environ['GITDEPOT_DATA']=sys.argv[1]
os.environ['GITDEPOT_WORKER']='0'
import server
digest=hashlib.sha256(sys.stdin.buffer.readline().strip()).hexdigest()
server.load_members=lambda:[dict(seat_id='slid-code',team='workspace',key_sha256=digest)]
http=ThreadingHTTPServer(('127.0.0.1',0),server.Hub)
def stop():
    sys.stdin.buffer.read()
    http.shutdown()
threading.Thread(target=stop,daemon=True).start()
print(http.server_port,flush=True)
http.serve_forever()
