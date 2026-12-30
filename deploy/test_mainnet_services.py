import importlib.util
import pathlib
import tempfile
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('services',pathlib.Path(__file__).with_name('mainnet-services.py'))
s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)
class Tests(unittest.TestCase):
 def test_distinct_samples_reset_and_sampling_gap(self):
  state={};bad={'ok':False,'reason':'probe-failed'}
  for at in [1000,1060,1120]:state=s.advance(state,bad,at)
  self.assertEqual(state['failures'],3)
  self.assertEqual(s.advance(state,bad,1120)['failures'],3)
  self.assertEqual(s.advance(state,bad,1500)['failures'],1)
  self.assertEqual(s.advance(state,{'ok':True},1180)['failures'],0)
 def test_one_notification_even_after_recovery_and_recurrence(self):
  with tempfile.TemporaryDirectory() as d,patch.object(s,'ROOT',pathlib.Path(d)):
   sent=[]
   def send(message,thread):sent.append((message,thread));return '123.45'
   def run(at,ok,transport=send):
    s.atomic(s.ROOT/'samples.json',{'at':at,'services':[{'id':'insight','ok':ok,'reason':'healthy' if ok else 'probe-failed'}]})
    s.notify(transport,at)
   run(1000,False);run(1060,False);self.assertEqual(sent,[])
   def fail(*a):raise TimeoutError()
   run(1120,False,fail);self.assertNotIn('thread',s.read(s.ROOT/'alerts.json')['insight'])
   run(1180,False);self.assertEqual(len(sent),0)
   ledger=s.read(s.ROOT/'alerts.json');self.assertTrue(ledger['insight']['deliveryUncertain'])
   # An operator confirms non-delivery before allowing a retry.
   ledger['insight'].pop('deliveryUncertain');s.atomic(s.ROOT/'alerts.json',ledger)
   run(1180,False);self.assertEqual(len(sent),1)
   run(1240,False);self.assertEqual(len(sent),1)
   run(1300,True);self.assertEqual(len(sent),1)
   run(1360,True);self.assertEqual(len(sent),1)
   self.assertTrue(s.read(s.ROOT/'alerts.json')['insight']['recovered'])
   run(1420,True);self.assertEqual(len(sent),1)
   for at in [1480,1540,1600,1660]:run(at,False)
   self.assertEqual(len(sent),1)
   state=s.read(s.ROOT/'alerts.json')['insight']
   self.assertFalse(state['recovered']);self.assertEqual(state['thread'],'123.45')
   # Repeated complete recovery/failure cycles and fresh module load stay silent.
   new=importlib.util.module_from_spec(spec);spec.loader.exec_module(new)
   with patch.object(new,'ROOT',s.ROOT):
    for at,ok in [(1720,True),(1780,True),(1840,False),(1900,False),(1960,False)]:
     s.atomic(s.ROOT/'samples.json',{'at':at,'services':[{'id':'insight','ok':ok}]})
     new.notify(send,at)
   self.assertEqual(len(sent),1)
 def test_live_plugin_and_legacy_receipt_shapes(self):
  import json
  for payload in [{'ok':True,'result':{'messageId':'1793457036.924509','channelId':s.CHANNEL}}, {'messageId':'1793457036.924509'}]:
   with patch.object(s,'command',return_value=json.dumps({'payload':payload})):
    self.assertEqual(s.slack('test'),'1793457036.924509')
  for response in [{'dryRun':True,'payload':{'messageId':'fake'}},{'payload':{'ok':True,'result':{}}}]:
   with patch.object(s,'command',return_value=json.dumps(response)):
    with self.assertRaises(ValueError):s.slack('test')
 def test_bootstrap_runs_in_a_throwaway_container_not_the_gateway(self):
  import json
  calls=[]
  def fake(args,timeout=20):calls.append(args);return json.dumps({'ok':True,'count':5})
  with patch.object(s,'command',fake):
   self.assertEqual(s.bootstrap('seed-1.example'),5);self.assertEqual(s.bootstrap(),5)
  seeded,default=calls
  self.assertEqual(seeded[:3],['docker','run','--rm']);self.assertIn(s.NODE_IMAGE,seeded)
  self.assertNotIn('exec',seeded);self.assertNotIn('infraclaw',seeded)
  self.assertIn(f'{s.RUNTIME}/node_modules:/runtime/node_modules:ro',seeded)
  self.assertEqual(seeded[-1],'seed-1.example');self.assertEqual(default,seeded[:-1])
  for result in [{'ok':False,'count':0},{'ok':True,'count':0}]:
   with patch.object(s,'command',return_value=json.dumps(result)):
    with self.assertRaises(ValueError):s.bootstrap()
 def test_failed_quorum_list_keeps_the_chain_reference(self):
  chain={'chain':'main','initialblockdownload':False,'blocks':10}
  def no_quorums(*args):
   if args[0]=='quorum':raise TimeoutError()
   return dict(chain)
  with patch.object(s,'cli',no_quorums):
   reference=s.core_reference()
  self.assertEqual(reference,chain)
  with patch.object(s,'get',side_effect=[{'success':True,'data':[{'quorum_hash':'a','height':10}]},{'success':True,'data':[{}]}]):
   self.assertEqual(s.quorum(reference),{'ok':None,'reason':'reference-unavailable'})
  with patch.object(s,'cli',side_effect=[dict(chain),{'llmq_100_67':['a']}]):
   self.assertEqual(s.core_reference()['quorums'],['a'])
  for bad in [dict(chain,chain='test'),dict(chain,initialblockdownload=True)]:
   with patch.object(s,'cli',return_value=bad):self.assertIsNone(s.core_reference())
  with patch.object(s,'cli',side_effect=TimeoutError()):self.assertIsNone(s.core_reference())
 def test_quorum_valid_but_stale_and_reference_missing(self):
  with patch.object(s,'get',side_effect=[{'success':True,'data':[{'quorum_hash':'old','height':10}]},{'success':True,'data':[{}]}]):
   self.assertEqual(s.quorum({'quorums':['new']})['reason'],'stale-data')
  with patch.object(s,'get',side_effect=[{'success':True,'data':[{'quorum_hash':'old','height':10}]},{'success':True,'data':[{}]}]):
   self.assertIsNone(s.quorum(None)['ok'])
 def test_insight_after_midnight_before_the_first_block_of_the_day(self):
  import urllib.error
  base='https://insight.dash.org/insight-api'
  # As read on 2026-12-30 between 00:01 and 00:12 UTC: no block since 23:59:49, today's list empty.
  tip={'height':2597068,'hash':'0000000000000024022692633f15de62edaadc6b7516e6c77aac836015e83e80','time':1798588789}
  def answers(today=(),best=tip['hash'],sync='finished',yesterday=(tip,)):
   return {base+'/sync':{'status':sync,'height':tip['height']},
    base+'/blocks?limit=1':{'blocks':list(today),'length':len(today),'pagination':{'prev':'2026-12-29','current':'2026-12-30','isToday':True}},
    base+'/blocks?limit=1&blockDate=2026-12-29':{'blocks':list(yesterday),'length':len(yesterday),'pagination':{'prev':'2026-12-28','current':'2026-12-29','isToday':False}},
    base+'/status?q=getBestBlockHash':{'bestblockhash':best},
    base+'/block/'+tip['hash']:{'hash':tip['hash'],'height':tip['height'],'tx':['coinbase']},
    base+'/tx/coinbase':{'txid':'coinbase'}}
  def run(pages,core=tip['height'],corehash=tip['hash']):
   asked=[]
   def get(url):
    asked.append(url[len(base):])
    if pages.get(url) is None:raise urllib.error.HTTPError(url,503,'Service Unavailable',{},None)
    return pages[url]
   with patch.object(s,'get',get),patch.object(s,'cli',return_value=corehash):
    return s.sampled('insight',lambda:s.insight({'blocks':core})),asked
  healthy={'ok':True,'reason':'healthy','height':tip['height']}
  def same(sample,expected):self.assertEqual({k:v for k,v in sample.items() if k not in ('id','ms')},expected)
  # The night that kept coming back: healthy, with the tip taken from the day before.
  sample,asked=run(answers())
  same(sample,healthy);self.assertIn('/status?q=getBestBlockHash',asked)
  # During the day nothing is asked that was not asked before.
  sample,asked=run(answers(today=(tip,)))
  same(sample,healthy);self.assertEqual(asked,['/sync','/blocks?limit=1','/block/'+tip['hash'],'/tx/coinbase'])
  # An empty list while Insight has a newer best block is no midnight: it fails at once.
  sample,_=run(answers(best='00000000000000newer'))
  same(sample,{'ok':False,'reason':'probe-failed','errorClass':'ValueError'})
  # A tip that is too old, a hash our Core does not have and a sync that is not finished fail as before.
  for sample in [run(answers(),core=tip['height']+7)[0],run(answers(),corehash='00000000000000other')[0],run(answers(sync='syncing'))[0]]:
   same(sample,{'ok':False,'reason':'stale-data','height':tip['height']})
  same(run(answers(),core=tip['height']+6)[0],healthy)
  # No block the day before either, an answer without the day before, and an Insight that does not answer.
  same(run(answers(yesterday=()))[0],{'ok':False,'reason':'probe-failed','errorClass':'IndexError'})
  for broken in [{'blocks':[]},{'blocks':[],'pagination':{'prev':'../status'}}]:
   pages=answers();pages[base+'/blocks?limit=1']=broken
   self.assertEqual(run(pages)[0]['reason'],'probe-failed')
  for missing in ['/sync','/blocks?limit=1','/blocks?limit=1&blockDate=2026-12-29','/status?q=getBestBlockHash','/block/'+tip['hash'],'/tx/coinbase']:
   pages=answers();pages[base+missing]=None
   same(run(pages)[0],{'ok':False,'reason':'probe-failed','errorClass':'HTTPError'})
 def test_explorer_fails_on_lag_wrong_chain_and_status(self):
  import urllib.error
  def answer(indexed,tip,network='evo1'):return {'network':network,'api':{'block':{'height':indexed}},'tenderdash':{'block':{'height':tip}}}
  def run(status,reference=1000):
   with patch.object(s,'page',return_value=None),patch.object(s,'get',return_value=status):return s.explorer(reference)
  self.assertEqual(run(answer(1000,1000)),{'ok':True,'reason':'healthy','height':1000})
  self.assertIs(run(answer(990,1000))['ok'],True)
  # The indexer behind its own node fails with or without a reference.
  for reference in [1000,None]:self.assertEqual(run(answer(989,1000),reference),{'ok':False,'reason':'stale-data','height':989})
  # Its node behind the Platform height the console shows.
  self.assertEqual(run(answer(1000,1000),1011),{'ok':False,'reason':'stale-data','height':1000})
  self.assertEqual(run(answer(1000,1000),None),{'ok':None,'reason':'reference-unavailable','height':1000})
  self.assertEqual(run(answer(1000,1000,'dash-testnet-51')),{'ok':False,'reason':'wrong-chain'})
  for bad in [answer(None,1000),answer(1000,'1000'),answer(0,0),answer(True,True),{'network':'evo1'}]:
   with self.assertRaises(ValueError):run(bad)
  # /status not answering 200: urllib raises, and the sample is a failure.
  refused=urllib.error.HTTPError('https://api.example/status',503,'Service Unavailable',{},None)
  with patch.object(s,'page',return_value=None),patch.object(s,'get',side_effect=refused):
   sample=s.sampled('explorer',lambda:s.explorer(1000))
  self.assertEqual([sample['id'],sample['ok'],sample['reason'],sample['errorClass']],['explorer',False,'probe-failed','HTTPError'])
  # The site: 200 from the address asked, nothing else.
  class Reply:
   def __init__(self,status,url):self.status=status;self.url=url
   def __enter__(self):return self
   def __exit__(self,*a):return False
   def geturl(self):return self.url
  site=f'https://{s.EXPLORER}/'
  with patch.object(s.urllib.request,'urlopen',return_value=Reply(200,site)) as opened:
   self.assertIsNone(s.page(site));self.assertEqual(opened.call_args[0][0].full_url,site)
  for reply in [Reply(204,site),Reply(200,'https://elsewhere.example/')]:
   with patch.object(s.urllib.request,'urlopen',return_value=reply):
    with self.assertRaises(ValueError):s.page(site)
    self.assertEqual(s.sampled('explorer',lambda:s.explorer(1000))['reason'],'probe-failed')
 def test_collect_holds_the_explorer_to_the_console_platform_height(self):
  import contextlib,datetime,io,json
  def collected(summary,age=0):
   board={'generatedAt':(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(seconds=age)).isoformat().replace('+00:00','Z'),'summary':{'mainnet':summary}}
   def get(url):
    if url=='https://status.testnet.networks.dash.org/api/networks/mainnet':return board
    if url==f'https://api.{s.EXPLORER}/status':return {'network':'evo1','api':{'block':{'height':1000}},'tenderdash':{'block':{'height':1000}}}
    raise OSError('not part of this test')
   def offline(*a,**k):raise OSError('not part of this test')
   with tempfile.TemporaryDirectory() as d,patch.object(s,'ROOT',pathlib.Path(d)),patch.object(s,'get',get),patch.object(s,'page',return_value=None),\
     patch.object(s,'cli',offline),patch.object(s,'tls',offline),patch.object(s,'bootstrap',offline),contextlib.redirect_stdout(io.StringIO()) as out:
    s.collect()
    self.assertEqual(s.read(s.ROOT/'samples.json'),json.loads(out.getvalue()))
   sample=[v for v in json.loads(out.getvalue())['services'] if v['id']=='explorer']
   self.assertEqual(len(sample),1)
   return sample[0]['ok'],sample[0]['reason'],sample[0].get('height')
  self.assertEqual(collected({'platformHeight':1005,'platformSyncing':False}),(True,'healthy',1000))
  self.assertEqual(collected({'platformHeight':1011,'platformSyncing':False}),(False,'stale-data',1000))
  # No reference: the report is old, its node is catching up, or it has no height.
  for summary,age in [({'platformHeight':1011,'platformSyncing':False},300),({'platformHeight':1011,'platformSyncing':True},0),({'platformSyncing':False},0),({},0)]:
   self.assertEqual(collected(summary,age),(None,'reference-unavailable',1000))
 def test_stale_monitor_does_not_fake_service_recovery(self):
  with tempfile.TemporaryDirectory() as d,patch.object(s,'ROOT',pathlib.Path(d)):
   s.atomic(s.ROOT/'alerts.json',{'insight':{'thread':'old','at':1,'failures':3}})
   sent=[]
   for at in [1000,1030,1060]:s.notify(lambda m,t:sent.append((m,t)) or 'new',at)
   self.assertEqual(len(sent),1);self.assertIn('monitor',sent[0][0]);self.assertEqual(s.read(s.ROOT/'alerts.json')['insight']['thread'],'old')
if __name__=='__main__':unittest.main()
