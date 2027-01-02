import sys,ssl,signal,os,pty,subprocess,fcntl,termios,struct,time,select,json,threading,http.server,tempfile,shutil
root=os.path.realpath(tempfile.mkdtemp(prefix="iad-tui-"))
fixture=json.load(open("test/contract/fixtures/immich/v2.0.0/responses.json"))
album="11111111-1111-4111-8111-111111111111"
key="synthetic-integration-key"
first=fixture["listing"][0]
first["albumName"]="Very long duplicate album name " * 5
second={**first,"id":"11111111-1111-4111-8111-111111111112"}
third={**first,"id":"33333333-3333-4333-8333-333333333333","albumName":"Other"}
fixture["listing"]=[first,second,third]
group_signal = "--group-signal" in sys.argv
terminating = "--signal" in sys.argv or group_signal
restart = "--restart" in sys.argv or terminating
cancel = "--cancel" in sys.argv or restart
offline = "--offline" in sys.argv
private_ca = "--ca" in sys.argv
indonesian = "--indonesian" in sys.argv
def text(en, identity):
 return identity if indonesian else en
release = threading.Event()
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def do_GET(self):
  if self.path=="/api/server/version": data=fixture["version"]
  elif self.headers.get("x-api-key")!=key: return self.send_error(401)
  elif self.path=="/api/albums": data=fixture["listing"]
  elif self.path.startswith("/api/albums/"+album): data=fixture["detail"]
  elif self.path.startswith("/api/assets/") and self.path.endswith("/original"):
   if cancel and not release.is_set(): release.wait(30)
   try:
    self.send_response(200); self.send_header("Content-Type","application/octet-stream"); self.send_header("Content-Length","4"); self.end_headers(); self.wfile.write(b"test")
   except (BrokenPipeError, ConnectionResetError): pass
   return
  else: return self.send_error(404)
  payload=json.dumps(data).encode();self.send_response(200);self.send_header("Content-Type","application/json");self.send_header("Content-Length",str(len(payload)));self.end_headers();self.wfile.write(payload)
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Handler)
if private_ca:
 cert=root+"/ca.pem"
 private_key=root+"/server.key"
 subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-keyout",private_key,
  "-out",cert,"-days","1","-subj","/CN=test-ca","-addext","subjectAltName=IP:127.0.0.1",
  "-addext","basicConstraints=critical,CA:TRUE"],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
 context.load_cert_chain(cert,private_key)
 server.socket=context.wrap_socket(server.socket,server_side=True)
threading.Thread(target=server.serve_forever,daemon=True).start()
master,slave=pty.openpty()
saved_slave=os.dup(slave)
initial_flags=termios.tcgetattr(saved_slave)[3]
width = 40 if "--narrow" in sys.argv or "--short" in sys.argv else 80
height = 12 if "--short" in sys.argv else 24
fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack("HHHH",height,width,0,0))
env={k:v for k,v in os.environ.items() if not k.startswith("IMMICH_") and k not in ["DEFAULT_OUTPUT","CI"]}
env.update({"IMMICH_CONFIG_DIR":root+"/config","IMMICH_STATE_DIR":root+"/state","IMMICH_CACHE_DIR":root+"/cache","IMMICH_ALLOW_INSECURE_HTTP":"true","LANG":"en_US.UTF-8","NO_COLOR":"1"})
if "--default-output" in sys.argv:
 env["DEFAULT_OUTPUT"]=root+"/env-media"
if "--color" in sys.argv:
 env.pop("NO_COLOR",None)
 env["TERM"]="xterm-256color"
p=subprocess.Popen(["node",os.path.abspath("dist/main.js"),"tui"],stdin=slave,stdout=slave,stderr=slave,env=env,cwd=root,start_new_session=group_signal)
os.close(slave)
data=b""
def wait(text,timeout=15):
 global data
 target=text.encode(); start=time.time(); captured=b""
 while time.time()-start<timeout:
  ready,_,_=select.select([master],[],[],.2)
  if ready:
   try: chunk=os.read(master,65536)
   except OSError: break
   data+=chunk;captured+=chunk
   if target in captured: print("OK",text); return
  if p.poll() is not None: break
 print("FAILED",text,"exit",p.poll(),"tail",data[-5000:].decode(errors="replace"));raise SystemExit(1)
def send(value):
 os.write(master,value.encode());time.sleep(.15)
try:
 wait("Choose language")
 if indonesian: send("\x1b[A")
 send("\r")
 wait(text("Connect to Immich","Hubungkan ke Immich"))
 if private_ca:
  send("\x05")
  wait("Private CA certificate")
  send(cert);send("\r")
  wait("Connect to Immich")
 send(("https" if private_ca else "http")+"://127.0.0.1:"+str(server.server_port));send("\t");send(key);send("\t")
 if "--symlink" in sys.argv:
  os.mkdir(root+"/outside")
  os.symlink(root+"/outside",root+"/link")
  send("\x15");send(root+"/link");send("\x06")
  wait("Operation failed");send("\r")
  wait("Connect to Immich")
  send("\x15");send(root+"/media")
 elif "--browse" in sys.argv:
  send("\x06")
  wait("Choose folder")
  send("\x1b[B");send("\x1b[B");send("\r")
  wait("New folder")
  send("albumfiles");send("\r")
  wait("Create folder?")
  send("\x1b[B");send("\r")
  wait("Connect to Immich")
 elif "--default-output" not in sys.argv: send("\x15");send(root+"/media")
 send("\t");send("\r")
 wait(text("Save API key?","Simpan API key?"))
 if restart or offline: send("\x1b[B")
 send("\r")
 wait(text("Albums","Album"))
 time.sleep(1)
 ready,_,_=select.select([master],[],[],.5)
 if ready: data+=os.read(master,65536)
 if b"111111111111" not in data or b"111111111112" not in data: raise SystemExit("Duplicate IDs not visible")
 send(" ");send("/");send("Other");send("\r")
 wait("hidden")
 send("q")
 deadline=time.time()+10
 while p.poll() is None and time.time()<deadline:
  ready,_,_=select.select([master],[],[],.1)
  if ready:
   try: data+=os.read(master,65536)
   except OSError: break
 p.wait(timeout=1)
 if p.returncode != 0: raise SystemExit("TUI exit failed")
 print("PASS duplicate IDs and hidden count")
 raise SystemExit(0)
finally:
 if p.poll() is None: p.kill()
 server.shutdown();os.close(saved_slave);os.close(master);shutil.rmtree(root)
