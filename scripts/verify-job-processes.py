"""Offline lifecycle acceptance with real API/worker processes and loopback fake suppliers.

Run from the checkout using apps/server/.venv/bin/python scripts/verify-job-processes.py.
No existing services, production data, external models, or credentials are used. All
SQLite databases, assets, and child logs live in a newly created temporary directory.
For container verification set HUABU_PROOF_SERVER and HUABU_PROOF_MEDIA explicitly.
"""
import http.server, ipaddress, json, os, signal, socket, subprocess, sys, tempfile, threading, time, uuid
from pathlib import Path
from urllib.parse import urlparse
ROOT=Path(os.environ.get('HUABU_PROOF_ROOT',str(Path(__file__).resolve().parent.parent)))
SERVER=Path(os.environ.get('HUABU_PROOF_SERVER',str(ROOT/'apps/server')))
DATA=Path(tempfile.mkdtemp(prefix='huabu-queue-accept-'))
MEDIA=Path(os.environ.get('HUABU_PROOF_MEDIA',str(ROOT/'apps/client/src/studios/__fixtures__/tiny.mp4'))).read_bytes()
state={'creates':0,'polls':0,'texts':0,'wrong_account':0,'allow':False,'calls':[]}
lock=threading.Lock()
class Mock(http.server.BaseHTTPRequestHandler):
 def log_message(self,*_): pass
 def answer(self,obj,status=200):
  data=json.dumps(obj).encode(); self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
 def account(self):
  okay=self.headers.get('Authorization')=='Bearer process-proof-key'
  if not okay:
   with lock: state['wrong_account']+=1
  return okay
 def do_POST(self):
  body=json.loads(self.rfile.read(int(self.headers.get('Content-Length',0))) or b'{}')
  if not self.account(): return self.answer({'error':{'message':'wrong synthetic account'}},401)
  if self.path=='/v1/video_generation':
   with lock:
    state['creates']+=1; tid='remote-'+str(state['creates']); state['calls'].append(('create',tid))
   return self.answer({'task_id':tid})
  if self.path=='/v1/chat/completions':
   with lock: state['texts']+=1
   # A deliberately blocking synchronous endpoint: kill only our worker while it waits.
   deadline=time.monotonic()+40
   while time.monotonic()<deadline and not (DATA/'release-text').exists(): time.sleep(.05)
   try: self.answer({'choices':[{'message':{'content':'synthetic delayed text'}}]})
   except (BrokenPipeError,ConnectionResetError): pass
   return
  self.answer({'error':{'message':'unexpected synthetic endpoint'}},404)
 def do_GET(self):
  if self.path.startswith('/v1/query/video_generation'):
   if not self.account(): return self.answer({'message':'wrong synthetic account'},401)
   with lock:
    state['polls']+=1; allow=state['allow']; state['calls'].append(('poll',self.path))
   return self.answer({'status':'Success','video_url':f'http://127.0.0.1:{self.server.server_port}/clip.mp4'} if allow else {'status':'Processing'})
  if self.path=='/clip.mp4':
   self.send_response(200); self.send_header('Content-Type','video/mp4'); self.send_header('Content-Length',str(len(MEDIA))); self.end_headers(); self.wfile.write(MEDIA); return
  self.answer({'message':'missing'},404)
mock=http.server.ThreadingHTTPServer(('127.0.0.1',0),Mock)
threading.Thread(target=mock.serve_forever,daemon=True).start()
with socket.socket() as s: s.bind(('127.0.0.1',0)); apiport=s.getsockname()[1]
os.environ.update(DATABASE_URL='sqlite:///'+str(DATA/'proof.db'),ASSET_DIR=str(DATA/'assets'),JWT_SECRET='process-proof-synthetic-secret-not-for-production',JOB_LEASE_SECONDS='4',JOB_HEARTBEAT_SECONDS='1',JOB_POLL_INTERVAL_SECONDS='0.1',JOB_TOTAL_DEADLINE_SECONDS='120',JOB_RECOVER_INTERVAL_SECONDS='1',JOB_IDLE_SLEEP_SECONDS='0.1',JOB_DRAIN_SECONDS='1',PROVIDER_API_KEY='',AGNES_API_KEY='',PROOF_API_PORT=str(apiport),PYTHONPATH=str(SERVER))
sys.path.insert(0,str(SERVER)); os.chdir(DATA)
from sqlalchemy import select,func
from app.db import SessionLocal
from app.models import Base,User,Provider,ProviderKey,Model,Project,Canvas,CanvasNode,Task,Asset,Ledger
from app import admin_control_models
from app.schema_init import ensure_schema
from app.security import hash_password,create_token
ensure_schema()
with SessionLocal() as db:
 user=User(account='process-proof',password_hash=hash_password('synthetic-pass'),credits=100); db.add(user); db.flush()
 provider=Provider(name='loopback synthetic MiniMax',adapter='minimax',base_url=f'http://127.0.0.1:{mock.server_port}/v1',api_key='',rpm_limit=0); db.add(provider); db.flush()
 original_key=ProviderKey(provider_id=provider.id,api_key='process-proof-key'); db.add(original_key)
 video=Model(id='synthetic-video',provider_id=provider.id,provider=str(provider.id),display_name='synthetic video',kind='video',credit_rate=7)
 text=Model(id='synthetic-text',provider_id=provider.id,provider=str(provider.id),display_name='synthetic text',kind='text',credit_rate=5)
 db.add_all([video,text]); project=Project(owner_id=user.id,name='process acceptance'); db.add(project); db.flush(); canvas=Canvas(project_id=project.id,name='process acceptance'); db.add(canvas); db.flush()
 db.add_all([CanvasNode(id='proof-video',canvas_id=canvas.id,kind='video',title='video'),CanvasNode(id='proof-text',canvas_id=canvas.id,kind='text',title='text')]); db.commit()
 uid,pid,kid,vid,txt=str(user.id),str(provider.id),str(original_key.id),str(video.uid),str(text.uid)
headers={'Authorization':'Bearer '+create_token(uid)}
entry=DATA/'entry.py'; entry.write_text('''import ipaddress,os,runpy,socket,sys\nreal=socket.create_connection\ndef guard(address,*args,**kwargs):\n host=address[0]\n try: allowed=ipaddress.ip_address(host).is_loopback\n except ValueError: allowed=host=="localhost"\n if not allowed: raise RuntimeError("acceptance forbids non-loopback outbound connections")\n return real(address,*args,**kwargs)\nsocket.create_connection=guard\nmode=sys.argv[1];sys.argv=[sys.argv[0]]\nif mode=="api":\n import uvicorn\n uvicorn.run("app.main:app",host="127.0.0.1",port=int(os.environ["PROOF_API_PORT"]),log_level="warning")\nelse:\n if mode=="once":sys.argv.append("--once")\n runpy.run_module("app.queue_worker",run_name="__main__")\n''')
children=[]
def start(mode):
 log=open(DATA/(mode+'-'+str(len(children))+'.log'),'w'); p=subprocess.Popen([sys.executable,str(entry),mode],cwd=DATA,env=os.environ.copy(),stdout=log,stderr=subprocess.STDOUT);children.append((p,log)); return p

def until(fn,seconds=25):
 deadline=time.monotonic()+seconds; last=None
 while time.monotonic()<deadline:
  try:
   last=fn()
   if last:return last
  except Exception as exc:last=type(exc).__name__+':'+str(exc)[:160]
  time.sleep(.05)
 raise AssertionError('condition timed out: '+str(last)+'; logs in '+str(DATA))

def task(tid):
 with SessionLocal() as db:
  t=db.get(Task,uuid.UUID(tid));return {c.name:getattr(t,c.name) for c in Task.__table__.columns}

def stop(p,hard=False):
 if p.poll() is None:
  p.send_signal(signal.SIGKILL if hard else signal.SIGTERM)
  try:p.wait(timeout=8)
  except subprocess.TimeoutExpired:p.kill();p.wait()
import httpx
http=httpx.Client(base_url=f'http://127.0.0.1:{apiport}',headers=headers,timeout=5,trust_env=False)
def api_ready():
 try:return http.get('/api/health').status_code==200
 except httpx.HTTPError:return False

def submit(node,mid):
 r=http.post('/api/nodes/'+node+'/generate',json={'model_id':mid,'prompt':'synthetic process recovery'});assert r.status_code==200,r.text;return r.json()['task_id']
try:
 api=start('api');until(api_ready)
 video_id=submit('proof-video',vid)
 assert task(video_id)['status']=='pending' and state['creates']==0,'API executed work without worker'
 r=http.post('/api/nodes/proof-video/generate',json={'model_id':vid,'prompt':'duplicate'});assert r.status_code==409
 stop(api);api=start('api');until(api_ready);assert task(video_id)['status']=='pending' and state['creates']==0
 print(json.dumps({'queued_survives_api_restart_without_supplier_call':True}),flush=True)
 worker=start('worker');until(lambda:task(video_id)['provider_task_id'])
 before=task(video_id);assert before['provider_task_id']=='remote-1' and state['creates']==1
 until(lambda:state['polls']>0)
 stop(api);api=start('api');until(api_ready);assert task(video_id)['status']=='running'
 old_beat=task(video_id)['heartbeat_at'];until(lambda:task(video_id)['heartbeat_at']!=old_beat,6)
 stop(worker,True)
 # A second unused account must never replace the original account during resume.
 with SessionLocal() as db:
  db.add(ProviderKey(provider_id=uuid.UUID(pid),api_key='unused-synthetic-account'));db.commit()
 worker=start('worker');until(lambda:task(video_id)['attempt']>before['attempt'],15)
 assert task(video_id)['deadline_at']==before['deadline_at'],'restart reset total deadline'
 with lock:state['allow']=True
 until(lambda:task(video_id)['status']=='succeeded',25)
 assert state['creates']==1 and state['wrong_account']==0,state
 with SessionLocal() as db:
  t=db.get(Task,uuid.UUID(video_id));a=db.get(Asset,t.asset_id)
  from app.storage import asset_path
  assert asset_path(a.storage_key).read_bytes()==MEDIA
  assert db.get(User,uuid.UUID(uid)).credits==93
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==video_id)));assert len(rows)==1 and rows[0].amount==-7
 print(json.dumps({'async_worker_killed_then_resumed_original_id':True,'supplier_creates':state['creates'],'api_restart_preserves_live_worker':True,'heartbeat_advances_during_poll':True,'original_account_preserved':True,'deadline_preserved':True,'one_asset_one_charge':True}),flush=True)
 # Remove the unused test account before a NEW submission; new jobs may legitimately rotate keys.
 with SessionLocal() as db:
  for extra in db.scalars(select(ProviderKey).where(ProviderKey.provider_id==uuid.UUID(pid),ProviderKey.id!=uuid.UUID(kid))):db.delete(extra)
  db.commit()
 text_id=submit('proof-text',txt);until(lambda:state['texts']==1)
 stop(worker,True);worker=start('worker');until(lambda:task(text_id)['status']=='failed',15)
 stop(worker);worker=start('worker')
 until(lambda:task(text_id)['status']=='failed')
 with SessionLocal() as db:
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==text_id)));assert len(rows)==2 and sum(r.amount for r in rows)==0
  assert db.get(User,uuid.UUID(uid)).credits==93
 assert state['texts']==1
 print(json.dumps({'interrupted_sync_not_resubmitted':True,'one_refund_original_wallet':True,'final_paid_balance':93}),flush=True)
 with lock: state['allow']=False
 drift_id=submit('proof-video',vid)
 until(lambda:task(drift_id)['provider_task_id'])
 stop(worker,True)
 prior_polls=state['polls']
 with SessionLocal() as db:
  db.get(ProviderKey,uuid.UUID(kid)).api_key='synthetic-replaced-same-row';db.commit()
 worker=start('worker');until(lambda:task(drift_id)['status']=='failed',15)
 assert task(drift_id)['error_code']=='provider_credentials_changed',task(drift_id)
 assert state['polls']==prior_polls and state['creates']==2 and state['wrong_account']==0,state
 with SessionLocal() as db:
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==drift_id)));assert len(rows)==2 and sum(r.amount for r in rows)==0
  db.get(ProviderKey,uuid.UUID(kid)).api_key='process-proof-key';db.commit()
 print(json.dumps({'same_key_row_credential_rotation_detected_without_wrong_account_poll_or_resubmit':True}),flush=True)
 graceful_id=submit('proof-text',txt);until(lambda:state['texts']==2)
 began=time.monotonic();worker.send_signal(signal.SIGTERM);worker.wait(timeout=4);elapsed=time.monotonic()-began
 assert elapsed<3 and worker.returncode==0,(elapsed,worker.returncode)
 assert task(graceful_id)['status']=='running'
 worker=start('worker');until(lambda:task(graceful_id)['status']=='failed',15)
 assert state['texts']==2
 with SessionLocal() as db:
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==graceful_id)));assert len(rows)==2 and sum(r.amount for r in rows)==0
  assert db.get(User,uuid.UUID(uid)).credits==93
 print(json.dumps({'sigterm_really_exits_within_drain':round(elapsed,3),'after_drain_uncertain_sync_refunds_once_without_resubmit':True,'final_paid_balance':93,'proof_data':str(DATA)}),flush=True)
 # A single-job worker must enforce its absolute deadline and EXIT without external SIGTERM.
 stop(worker)
 bounded_id=submit('proof-text',txt)
 from datetime import datetime,timedelta,timezone
 with SessionLocal() as db:
  db.get(Task,uuid.UUID(bounded_id)).deadline_at=datetime.now(timezone.utc)+timedelta(seconds=3);db.commit()
 began=time.monotonic();worker=start('once');until(lambda:state['texts']==3)
 worker.wait(timeout=12);elapsed=time.monotonic()-began
 assert worker.returncode==0 and elapsed<10,(worker.returncode,elapsed)
 assert task(bounded_id)['status']=='failed' and task(bounded_id)['error_code']=='deadline_exceeded',task(bounded_id)
 with SessionLocal() as db:
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==bounded_id)));assert len(rows)==2 and sum(r.amount for r in rows)==0
 assert state['texts']==3
 print(json.dumps({'once_blocked_call_deadline_refunded_and_process_exited_without_signal_seconds':round(elapsed,3)}),flush=True)
 # A migrated NULL deadline is fixed once from created_at, so an ancient job never calls a supplier.
 legacy_id=submit('proof-text',txt)
 with SessionLocal() as db:
  old=db.get(Task,uuid.UUID(legacy_id));old.created_at=datetime.now(timezone.utc)-timedelta(hours=2);old.deadline_at=None;db.commit()
 worker=start('worker');until(lambda:task(legacy_id)['status']=='failed')
 legacy_due=task(legacy_id)['deadline_at'];assert legacy_due is not None and task(legacy_id)['error_code']=='deadline_exceeded'
 assert state['texts']==3
 stop(worker);worker=start('worker');assert task(legacy_id)['deadline_at']==legacy_due
 with lock: state['allow']=True
 last_id=submit('proof-video',vid);until(lambda:task(last_id)['status']=='succeeded')
 assert state['creates']==3 and state['wrong_account']==0
 with SessionLocal() as db:
  assert db.get(User,uuid.UUID(uid)).credits==86
  rows=list(db.scalars(select(Ledger).where(Ledger.ref_id==legacy_id)));assert len(rows)==2 and sum(r.amount for r in rows)==0
 print(json.dumps({'legacy_null_deadline_materialized_once_expired_without_call':True,'subsequent_job_succeeds':True,'final_paid_balance':86,'proof_data':str(DATA)}),flush=True)
finally:
 (DATA/'release-text').touch()
 for p,log in reversed(children):stop(p);log.close()
 http.close();mock.shutdown()
