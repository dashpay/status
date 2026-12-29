"""Contract tests: real filesystem metadata with a fake Docker boundary.

No live containers or volumes are changed by these tests.
"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('native_reset', Path(__file__).with_name('reset-dashnet.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class ResetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.r = mod.Reset({'exec': '11111111-1111-4111-8111-111111111111', 'node': 'validators-001',
                            'config': 'devnet-sakura', 'anchorHeight': 123}, self.root / 'host', self.root / 'state')
        self.r.state.mkdir(parents=True)

    def test_pv_override_is_explicit_and_only_changes_genesis_app_version(self):
        genesis = {'chain_id':'same','consensus_params':{'version':{'app_version':'14'},'block':{'max_bytes':'123'}}}
        original = json.loads(json.dumps(genesis))
        self.assertEqual(self.r.genesis_protocol(genesis), original)
        self.r.q['genesisProtocolVersion'] = 15
        result = self.r.genesis_protocol(genesis)
        self.assertEqual(result['consensus_params']['version']['app_version'], '15')
        original['consensus_params']['version']['app_version'] = '15'
        self.assertEqual(result, original)
        for pv in [0, -1, True, '15', 15.5, 4294967296]:
            self.r.q['genesisProtocolVersion'] = pv
            with self.assertRaisesRegex(mod.Fail, 'Platform version'):
                self.r.genesis_protocol(genesis)

    def containers(self):
        return {s: {'Id': s, 'Mounts': [{'Type': 'volume', 'Name': s+'-volume', 'Destination': d}]}
                for s,d in mod.DATA_MOUNTS.items()}

    def test_refuses_shared_or_bind_mounted_chain_data(self):
        cs = self.containers()
        with patch.object(self.r, 'all_containers', return_value=list(cs.values())):
            self.assertEqual(set(self.r.data_volumes(cs).values()), {'drive_abci-volume','drive_tenderdash-volume'})
        intruder = {'Id': 'core', 'Mounts': [{'Name': 'drive_abci-volume'}]}
        with patch.object(self.r, 'all_containers', return_value=[*cs.values(), intruder]):
            with self.assertRaisesRegex(mod.Fail, 'shared'):
                self.r.data_volumes(cs)
        cs['drive_abci']['Mounts'][0]['Type'] = 'bind'
        with self.assertRaisesRegex(mod.Fail, 'unsupported'):
            self.r.data_volumes(cs)

    def test_wipe_only_removes_reviewed_platform_data_volumes_not_core_or_logs(self):
        cs = self.containers()
        b = {'platform': {s: {'id': c['Id']} for s,c in cs.items()}, 'volumes': {s:s+'-volume' for s in cs}}
        mod.write(self.r.state / 'prepared.json', {'images':{},'files':{},'platform':{}})
        mod.write(self.r.state / 'wipe-started.json', {})
        calls, compose = [], []
        def run(args, **_):
            calls.append(args)
            return 'drive_abci-volume\ndrive_tenderdash-volume\ncore-data\ndrive-logs\n'
        with patch.object(self.r, 'desired', return_value={}), patch.object(self.r, 'baseline_record', return_value=b), patch.object(self.r, 'preserved'), \
             patch.object(self.r, 'owned', return_value=cs), patch.object(self.r, 'rpc', return_value={'state':'READY'}), \
             patch.object(self.r, 'compose', side_effect=lambda _, *args: compose.append(args)), patch.object(mod, 'run', side_effect=run):
            self.r.wipe()
        self.assertEqual(compose, [('stop', 'drive_abci','drive_tenderdash'), ('rm','--force','drive_abci','drive_tenderdash')])
        self.assertEqual([c for c in calls if c[:3] == ['docker','volume','rm']], [
            ['docker','volume','rm','drive_abci-volume'], ['docker','volume','rm','drive_tenderdash-volume']])

    def test_core_drift_stops_wipe_before_any_docker_command(self):
        with patch.object(self.r, 'baseline_record', return_value={'preserve': 'original'}), \
             patch.object(self.r, 'snapshot', return_value='changed'), patch.object(mod, 'run') as run:
            with self.assertRaisesRegex(mod.Fail, 'changed since preparation'):
                self.r.wipe()
            run.assert_not_called()

    def test_apply_keeps_core_ssl_and_writes_continuity_metadata(self):
        stage = self.r.state / 'render'
        files = {
            'config.json': '{}', '.envs': 'UNCHANGED=1', '.dashnet-compose.json': '{}',
            'validators-001/core/dash.conf': 'rendered salted core',
            'validators-001/platform/gateway/ssl/private.key': 'not-a-real-key-staged',
            'validators-001/platform/drive/tenderdash/genesis.json': '{"initial_core_chain_locked_height":123,"consensus_params":{"version":{"app_version":"15"}}}',
            'validators-001/platform/drive/tenderdash/node_key.json': '{"test":"identity"}',
        }
        for name, data in files.items():
            for base in [stage, self.r.home]:
                p = base / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(data)
        core = self.r.config / 'core/dash.conf'
        ssl = self.r.config / 'platform/gateway/ssl/private.key'
        core.write_text('live exact core'); ssl.write_text('live mock certificate key')
        mod.write(self.r.state / 'prepared.json', {'anchor':123,'files':{name:mod.digest(stage/name) for name in files}})
        mod.write(self.r.state / 'wipe-started.json', {})
        mod.write(self.r.root / 'platform/inputs.json', {'genesisCoreHeight':1,'peers':['same']})
        with patch.object(self.r, 'baseline_record', return_value={}), patch.object(self.r, 'preserved'):
            self.r.apply()
        self.assertEqual(core.read_text(), 'live exact core')
        self.assertEqual(ssl.read_text(), 'live mock certificate key')
        self.assertEqual(mod.read(self.r.root / 'platform/inputs.json'), {'genesisCoreHeight':123,'initialProtocolVersion':15,'peers':['same']})
        self.assertEqual(mod.read(self.r.root / 'platform/identity.json'), {n:mod.digest(self.r.td/n) for n in ['genesis.json','node_key.json']})
        (stage / '.envs').write_text('tampered')
        with patch.object(self.r, 'baseline_record', return_value={}), patch.object(self.r, 'preserved'):
            with self.assertRaisesRegex(mod.Fail, 'prepared files changed'):
                self.r.apply()

    def test_release_rpc_migrations_are_automatic_but_identity_and_credentials_are_preserved(self):
        before = {'rpc': {'users': {'drive_consensus': {'password':'test-only', 'whitelist':['getblockhash']}}},
                  'docker': {'image':'pinned-core'}, 'devnet': {'name':'sakura'}}
        after = json.loads(json.dumps(before))
        after['rpc']['users']['drive_consensus']['whitelist'].append('getspecialtxes')
        self.assertEqual(mod.Reset.core_changes(before, after), [{'user':'drive_consensus','added':['getspecialtxes'],'removed':[]}])
        for path, value, reason in [('password','changed','RPC credentials'), ('whitelist', None, 'whitelist migration'),
                                    ('whitelist', [], 'whitelist migration'), ('whitelist', ['getblockhash; stop'], 'whitelist migration')]:
            broken = json.loads(json.dumps(after))
            broken['rpc']['users']['drive_consensus'][path] = value
            with self.assertRaisesRegex(mod.Fail, reason):
                mod.Reset.core_changes(before, broken)
        for users in [{}, {'drive_consensus': before['rpc']['users']['drive_consensus'], 'intruder': {'password':'x', 'whitelist':['stop']}},
                      {'renamed': before['rpc']['users']['drive_consensus']}, None]:
            broken = json.loads(json.dumps(after))
            broken['rpc']['users'] = users
            with self.assertRaisesRegex(mod.Fail, 'RPC identities'):
                mod.Reset.core_changes(before, broken)
        for broken in [{}, {'rpc': None}, {'rpc': {}}, {'rpc': []}, None, [], 'core']:
            with self.assertRaisesRegex(mod.Fail, 'RPC identities'):
                mod.Reset.core_changes(before, broken)
        for entry in [None, [], 'test-only']:
            with self.assertRaisesRegex(mod.Fail, 'RPC credentials'):
                mod.Reset.core_changes(before, {'rpc': {'users': {'drive_consensus': entry}}})
        # Equal in Python, not the same secret: 1 == True.
        numeric = {'rpc': {'users': {'u': {'password': 1, 'whitelist': ['getblockhash']}}}}
        with self.assertRaisesRegex(mod.Fail, 'RPC credentials'):
            mod.Reset.core_changes(numeric, {'rpc': {'users': {'u': {'password': True, 'whitelist': ['getblockhash']}}}})

    def test_release_options_that_render_nothing_for_core_do_not_refuse_a_reset(self):
        # dashmate's config format 5.2.0-dev.10 adds this block to every config
        # (`options.core.local ??= base.getStored('core.local')`). It is for
        # local networks; nothing Core runs with on a devnet or testnet changes.
        before = {'rpc': {'users': {'drive_consensus': {'password':'test-only', 'whitelist':['getblockhash'], 'lowPriority': False}}},
                  'docker': {'image':'pinned-core'}, 'devnet': {'name':'sakura'}}
        after = json.loads(json.dumps(before))
        after['local'] = {'llmq': {'instantSend': 'llmq_test_instantsend', 'dip0024QuorumsHeight': None,
                                   'params': {'test': None, 'testInstantSend': None, 'testV17': None, 'testDip0024': None, 'testPlatform': None}},
                          'chain': {'profile': None, 'coreVersion': None, 'imageId': None}}
        self.assertEqual(mod.Reset.core_changes(before, after), [])
        self.assertNotIn('local', before, 'the options under comparison are not modified')
        # The options are not where a change to what Core runs with is judged:
        # render() compares Core's Compose service and every file under core/.
        after['devnet']['name'] = 'different-chain'
        after['docker']['image'] = 'another-core'
        self.assertEqual(mod.Reset.core_changes(before, after), [])
        after['rpc']['users']['drive_consensus']['whitelist'].append('getspecialtxes')
        self.assertEqual(mod.Reset.core_changes(before, after), [{'user':'drive_consensus','added':['getspecialtxes'],'removed':[]}])

    def test_template_rpc_compatibility_flags_migrate_without_relaxing_data_or_auth_guards(self):
        before = b'datadir=/data\ndevnet=sakura\nrpcauth=user:verified\nrpcwhitelist=drive:getblockhash\n'
        after = before + b'# Release compatibility\ndeprecatedrpc=masternode_list_v0\n'
        self.assertEqual(mod.Reset.core_compatibility_options(before, after), [{'option':'deprecatedrpc','added':['masternode_list_v0'],'removed':[]}])
        for setting in [b'datadir=/different', b'rpcpassword=changed', b'rpcbind=0.0.0.0', b'reindex=1', b'llmqinstantsend=llmq_test_instantsend']:
            with self.assertRaisesRegex(mod.Fail, 'preserved chain, data, credentials'):
                mod.Reset.core_compatibility_options(before, after + setting + b'\n')
        for was, now in [(b'devnet=sakura', b'devnet=different-chain'), (b'datadir=/data\n', b''), (b'rpcauth=user:verified', b'rpcauth=user:other')]:
            with self.assertRaisesRegex(mod.Fail, 'preserved chain, data, credentials'):
                mod.Reset.core_compatibility_options(before, after.replace(was, now))

    def test_core_migration_changes_only_reviewed_config_keeps_data_and_resumes(self):
        node = self.r.node
        self.r.q['coreChain'] = 'devnet-sakura'
        doc = {'configs': {node: {'core': {'rpc': {'users': {}}}}}}
        mod.write(self.r.home / 'config.json', doc)
        live = self.r.config / 'core/dash.conf'
        live.parent.mkdir(parents=True)
        live.write_text('rpcwhitelist=drive:getblockhash\n')
        overrides = {'services': {'core': {'labels': {'dashnet.config':'old'}}}}
        mod.write(self.r.home / '.dashnet-compose.json', overrides)
        stage = self.r.state / 'render'
        mod.write(stage / 'config.json', doc)
        changed = stage / node / 'core/dash.conf'
        changed.parent.mkdir(parents=True)
        changed.write_text('rpcwhitelist=drive:getblockhash,getspecialtxes\n')
        prepared = {'coreMigration':[{'user':'drive','added':['getspecialtxes'],'removed':[]}],
                    'coreFiles':[f'{node}/core/dash.conf'], 'coreFingerprints': {'core':'new'},
                    'files': {str(p.relative_to(stage)):mod.digest(p) for p in stage.rglob('*') if p.is_file()}}
        mod.write(self.r.state / 'prepared.json', prepared)
        mod.write(self.r.state / 'wipe-started.json', {})
        b = {'journal': {'preservation': {'coreConfig':'old-config','coreGenesis':'genesis'}}, 'preserve':{}}
        mod.write(self.r.state / 'baseline.json', b)
        core = {'Id':'old-core', 'State':{'Running':True}, 'Config':{'Labels':{'dashnet.config':'old'}}}
        owned = {'core':core}; calls=[]
        def compose(_home, *args):
            calls.append(('compose',args))
            owned['core']={'Id':'new-core','State':{'Running':True},'Config':{'Labels':{'dashnet.config':'new'}}}
        def rpc(method, *_):
            return {'getblockchaininfo':{'chain':'devnet-sakura','initialblockdownload':False},
                    'getblockhash':'genesis','mnsync':{'IsSynced':True},'masternode':{'state':'READY'},
                    'getconnectioncount':8,'getpeerinfo':[], 'protx':[], 'quorum':{'quorumConnections':[]}}[method]
        clock=iter(range(0,10000,31))
        journal={'preservation':{'coreConfig':mod.digest(changed),'coreId':'new-core'}}
        with patch.object(self.r,'preserved'), patch.object(self.r,'migration_guard'), \
             patch.object(self.r,'owned_optional',side_effect=lambda:owned), patch.object(self.r,'compose',side_effect=compose), \
             patch.object(self.r,'rpc',side_effect=rpc), patch.object(self.r,'journal_baseline',return_value=journal), \
             patch.object(self.r,'snapshot',return_value={'new':'snapshot'}), patch.object(mod.os,'chown'), \
             patch.object(mod.time,'monotonic',side_effect=lambda:next(clock)), patch.object(mod.time,'sleep'), \
             patch.object(mod,'run',side_effect=lambda args,**_:calls.append(('run',args))):
            restarted=self.r.core_restart()
            self.assertTrue(restarted['restarted'])
            self.assertFalse((self.r.state/'baseline-effective.json').exists(),'restart alone is not verified migration')
            first=self.r.core_verify()
            second=self.r.core_migrate()
        self.assertTrue(first['migrated'] and second['migrated'])
        self.assertEqual(live.read_text(), changed.read_text())
        self.assertEqual(len([x for x in calls if x[0]=='compose']),1,'lost response resumes without restarting Core again')
        self.assertEqual([x for x in calls if x[0]=='run'], [('run',['docker','stop','--time','120','old-core'])])
        self.assertEqual(mod.read(self.r.state/'baseline.json'),b,'original preservation evidence retained')
        self.assertEqual(mod.read(self.r.state/'baseline-effective.json')['journal'],journal)
        self.assertEqual(mod.read(self.r.state/'core-migration.json')['phase'],'complete')

    def test_mining_pause_has_recovery_timer_and_resume_is_idempotent(self):
        self.r.q['role']='wallet'
        miner={'Id':'owned-miner','State':{'Running':True,'Paused':False}}
        calls=[]
        def run(args,**_):
            calls.append(args)
            if args[:2]==['docker','pause']: miner['State']['Paused']=True
            if args[:2]==['docker','unpause']: miner['State']['Paused']=False
            if args[:2]==['systemctl','show']: return 'loaded'
            return ''
        with patch.object(self.r,'miner',side_effect=lambda:miner), patch.object(self.r,'rpc',return_value=13), \
             patch.object(mod,'run',side_effect=run), patch.object(mod.time,'sleep'):
            self.assertTrue(self.r.mining_pause()['quiet'])
            self.assertTrue(self.r.mining_pause()['quiet'])
            self.assertTrue(self.r.mining_resume()['resumed'])
            self.assertTrue(self.r.mining_resume()['resumed'])
        self.assertIn('--on-active=15m',calls[0])
        self.assertEqual(calls[0][-3:],['/usr/bin/docker','unpause','owned-miner'])
        self.assertEqual(len([c for c in calls if c[:2]==['docker','unpause']]),1)
        self.assertEqual(len([c for c in calls if c[:2]==['systemctl','restart']]),1,'retry renews mining recovery lease')
        self.assertFalse(miner['State']['Paused'])
        calls.clear()
        with patch.object(self.r,'miner',return_value=miner), patch.object(self.r,'rpc',return_value=3), patch.object(mod,'run',side_effect=run):
            self.assertFalse(self.r.mining_pause()['quiet'])
        self.assertEqual(calls,[],'active DKG window never pauses mining')

    def test_commit_on_a_wallet_compares_core_and_carries_the_journal_helper_pin(self):
        # A native Platform upgrade moved the wallet's helper pin in the journal
        # and rendered into the stage only: the live render names the old helper.
        preserve = {'coreId':'core', 'coreStarted':'t0', 'coreConfig':'c', 'coreGenesis':'g'}
        journal = {'core':'core@sha256:1', 'helper':'helper@sha256:new'}
        change = {'id':'f'*64, 'previousId':'a'*64, 'from':journal, 'to':journal, 'preserve':preserve}
        def observed(core='core@sha256:1'):
            return {'images': {'core':core, 'helper':'helper@sha256:old'}, 'previousId':'a'*64, 'preservation':preserve}
        self.r.q.update(role='wallet', transition=change)
        with patch.object(self.r, 'journal_baseline', return_value=observed()):
            self.assertEqual(self.r.journal_commit(), {'committed': True})
        self.assertEqual(mod.read(self.r.root / 'upgrade.json'), {**change, 'phase':'applied', 'reset':True})
        with patch.object(self.r, 'journal_baseline', return_value=observed('core@sha256:2')):
            with self.assertRaisesRegex(mod.Fail, 'installed images differ from journal target'):
                self.r.journal_commit()
        # A validator's helper is installed by every operation: no allowance.
        (self.r.root / 'upgrade.json').unlink()
        for role in ['validator', 'hpmn', None]:
            self.r.q['role'] = role
            with patch.object(self.r, 'journal_baseline', return_value=observed()):
                with self.assertRaisesRegex(mod.Fail, 'installed images differ from journal target'):
                    self.r.journal_commit()
        self.assertFalse((self.r.root / 'upgrade.json').exists())

    def test_prepared_target_drift_refused_before_destructive_commands(self):
        mod.write(self.r.state / 'prepared.json', {'images': {'drive':'old'}, 'files':{}})
        with patch.object(self.r, 'baseline_record', return_value={}), patch.object(self.r, 'preserved'), \
             patch.object(self.r, 'desired', return_value={'drive':'new'}), patch.object(mod, 'run') as run:
            with self.assertRaisesRegex(mod.Fail, 'target images changed'):
                self.r.wipe()
            run.assert_not_called()

    def test_command_errors_do_not_leak_rpc_or_compose_secrets(self):
        class Result:
            returncode = 1
            stdout = b'password=secret'
            stderr = b'rpcpassword=secret'
        with patch.object(mod.subprocess, 'run', return_value=Result()):
            with self.assertRaisesRegex(mod.Fail, '^docker failed \\(exit 1\\)$'):
                mod.run(['docker','compose','config'])


NODE = 'validators-001'
PLATFORM_SERVICES = ['drive_abci', 'drive_tenderdash', 'rs_dapi', 'gateway']
LOCAL = {'llmq': {'instantSend': 'llmq_test_instantsend', 'dip0024QuorumsHeight': None}, 'chain': {'profile': None}}


class PreparationCoreGuardTests(unittest.TestCase):
    """release() and render() themselves, on a dashmate home in a temporary directory.

    What stands in for the host: the helper (a function that migrates the options and
    renders Core's files with fresh salts, as dashmate does), Compose (a service model
    read from the home it is asked about), Core RPC and the container list. The guards
    that keep Core as it is run unpatched: core_changes, the Compose comparison, the
    walk over core/, normalized, core_compatibility_options and the fingerprints.
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.r = mod.Reset({'exec': '11111111-1111-4111-8111-111111111111', 'node': NODE, 'config': 'devnet-mezcal', 'anchorHeight': 123},
                           root / 'host', root / 'state')
        self.r.state.mkdir(parents=True)
        self.options = None       # what the helper's migration does to the node's `core` options
        self.rendered = None      # what the helper's render does to the stage, after Core's files
        self.methods = {'getblockhash', 'getspecialtxes'}
        users = {u: {'password': 'pw-' + u, 'whitelist': ['getblockhash'], 'lowPriority': False} for u in ['dapi', 'drive_consensus']}
        users['dashnet'] = {'password': 'pw-dashnet', 'whitelist': None, 'lowPriority': False}
        core = {'docker': {'image': 'dashpay/dashd:23'}, 'rpc': {'port': 20002, 'users': users},
                'tor': {'enabled': True, 'control': {'password': 'torpw'}}, 'devnet': {'name': 'mezcal'}}
        docker = lambda: {'docker': {'image': 'installed'}}
        # dashmate renders the genesis file from the genesis stored in the options.
        genesis = {'chain_id': 'dash-devnet-mezcal', 'initial_core_chain_locked_height': 100, 'consensus_params': {'version': {'app_version': '16'}}}
        platform = {'drive': {'abci': {**docker(), 'epochTime': 3600}, 'tenderdash': {**docker(), 'genesis': genesis}},
                    'dapi': {'rsDapi': docker()}, 'gateway': docker()}
        self.platform52 = False   # the target helper is Platform 5.2's: pull_policy on every service, app_state in the genesis
        home = self.r.home
        (home / NODE / 'core/tor').mkdir(parents=True)
        (home / NODE / 'platform/drive/tenderdash').mkdir(parents=True)
        (home / NODE / 'platform/gateway/conf/nested').mkdir(parents=True)
        (home / NODE / 'platform/gateway/ssl').mkdir()
        (home / NODE / 'platform/gateway/conf/envoy.yaml').write_text('listeners: live\n')
        (home / NODE / 'platform/gateway/conf/nested/extra.yaml').write_text('extra: same\n')
        (home / NODE / 'platform/gateway/ssl/private.key').write_text('the live certificate key (a placeholder)\n')
        mod.write(home / 'config.json', {'configFormatVersion': '5.1.3', 'configs': {NODE: {'core': core, 'platform': platform}}})
        self.core_files(home, 'aaaa')
        mod.write(self.r.td / 'genesis.json', genesis)
        mod.write(self.r.td / 'node_key.json', {'id': 'node'})
        mod.write(home / '_model.json', self.model())
        mod.write(home / '.dashnet-compose.json', {'services': {s: {'labels': {'dashnet.config': 'unset'}} for s in ['core', 'core_tor', *PLATFORM_SERVICES]}})
        self.label_live()
        self.baseline = {'platform': {s: {} for s in PLATFORM_SERVICES}, 'epochTime': 3600, 'helper': 'helper-5.2.0-dev.1',
                         'configHash': mod.digest(home / 'config.json')}

    # -- the fixture -----------------------------------------------------------------

    @staticmethod
    def tor_hash(password):
        salt, indicator = b'\x01' * 8, 0x60
        count = (16 + (indicator & 15)) << ((indicator >> 4) + 6)
        data = salt + password.encode()
        whole, rest = divmod(count, len(data))
        return '16:' + (salt + bytes([indicator]) + mod.hashlib.sha1(data * whole + data[:rest]).digest()).hex().upper()

    def core_files(self, base, salt):
        core = mod.read(base / 'config.json')['configs'][NODE]['core']
        lines = ['# rendered by dashmate\n', 'server=1\n', 'deprecatedrpc=service\n']
        for user, o in core['rpc']['users'].items():
            lines.append('rpcauth=%s:%s$%s\n' % (user, salt, mod.hmac.new(salt.encode(), o['password'].encode(), mod.hashlib.sha256).hexdigest()))
            if o.get('whitelist') is not None:
                lines.append('rpcwhitelist=%s:%s\n' % (user, ','.join(o['whitelist'])))
        lines += ['torpassword=%s\n' % core['tor']['control']['password'], 'devnet=%s\n' % core['devnet']['name'], '[devnet]\n', 'rpcport=%s\n' % core['rpc']['port']]
        (base / NODE / 'core/dash.conf').write_text(''.join(lines))
        (base / NODE / 'core/tor/torrc').write_text('DataDirectory /var/lib/tor\nHashedControlPassword %s\n' % self.tor_hash(core['tor']['control']['password']))

    @staticmethod
    def model(image='dashpay/dashd:23', command=('dashd',), pull_policy=None):
        services = {'core': {'image': image, 'command': list(command), 'labels': {},
                             'volumes': [{'type': 'volume', 'source': 'core_data', 'target': '/home/dash'},
                                         {'type': 'bind', 'source': '@HOME@/%s/core/dash.conf' % NODE, 'target': '/home/dash/.dashcore/dash.conf'}]},
                    'core_tor': {'image': 'tor@sha256:pinned', 'labels': {}, 'network_mode': 'service:core',
                                 'volumes': [{'type': 'bind', 'source': '@HOME@/%s/core/tor/torrc' % NODE, 'target': '/etc/tor/torrc'}]}}
        for s in PLATFORM_SERVICES:
            services[s] = {'image': 'platform-' + s, 'labels': {}, 'volumes': []}
        # Every shape of mount dashnet's fingerprint knows: a file, a directory, the certificates it leaves
        # out, a file that is not there, a path outside the home, a named volume.
        platform = '@HOME@/%s/platform/' % NODE
        services['drive_tenderdash']['volumes'] = [{'type': 'bind', 'source': platform + 'drive/tenderdash/genesis.json', 'target': '/genesis.json'}]
        services['gateway']['volumes'] = [{'type': 'bind', 'source': platform + 'gateway/conf', 'target': '/etc/envoy'},
                                          {'type': 'bind', 'source': platform + 'gateway/ssl', 'target': '/etc/ssl'},
                                          {'type': 'bind', 'source': platform + 'gateway/absent.yaml', 'target': '/etc/absent.yaml'},
                                          {'type': 'bind', 'source': '/etc/localtime', 'target': '/etc/localtime'},
                                          {'type': 'volume', 'source': 'gateway_data', 'target': '/data'}]
        if pull_policy:   # Platform 5.2's compose files say it on every service
            for service in services.values():
                service['pull_policy'] = pull_policy
        return {'services': services}

    @staticmethod
    def app_state(version):
        """As dashmate writes it from 5.2.0-dev.1 on: base64 of JSON.stringify({version: 1, initial_protocol_version})."""
        return mod.base64.b64encode(json.dumps({'version': 1, 'initial_protocol_version': version}, separators=(',', ':')).encode()).decode()

    @staticmethod
    def compose(base, *args, override=True):
        services = json.loads((base / '_model.json').read_text().replace('@HOME@', str(base)))['services']
        if override:
            for name, extra in mod.read(base / '.dashnet-compose.json')['services'].items():
                if name in services:
                    services[name]['labels'].update(extra.get('labels', {}))
        return json.dumps({'services': services})

    def engine_labels(self, base, counting=False):
        """dashnet's fingerprints of the home in `base`, written out here on its own
        (Worker.fingerprints): plain, or counting `pull_policy` as its recipes before 79f69fec did."""
        home, doc = self.r.home, mod.read(base / 'config.json')
        services = json.loads(self.compose(base).replace(str(base), str(home)))['services']
        ssl = home / NODE / 'platform/gateway/ssl'
        def content(path):   # Worker.content
            if path.is_dir():
                return {str(p.relative_to(path)): content(p) for p in sorted(path.rglob('*')) if not p.is_dir()}
            return mod.hashlib.sha256(self.r.normalized(path, path.read_bytes(), doc)).hexdigest() if path.exists() else None
        labels = {}
        for name in ['core', 'core_tor', *PLATFORM_SERVICES]:
            model = json.loads(json.dumps(services[name])); model['labels'].pop('dashnet.config', None)
            if not counting:
                model.pop('pull_policy', None)
            mounts = [Path(m['source']).relative_to(home) for m in model['volumes']   # Worker.mounts
                      if m['type'] == 'bind' and Path(m['source']).is_relative_to(home) and not Path(m['source']).is_relative_to(ssl)]
            entry = [model, {str(m): content(base / m) for m in mounts}] + ([labels['core']] if name == 'core_tor' else [])
            labels[name] = mod.hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest()
        return labels

    def label_live(self, counting=False):
        """Gives the live home the fingerprint labels dashnet recorded for it."""
        home = self.r.home
        overrides = mod.read(home / '.dashnet-compose.json')
        for name, value in self.engine_labels(home, counting).items():
            overrides['services'][name]['labels']['dashnet.config'] = value
        mod.write(home / '.dashnet-compose.json', overrides)

    def live_on_platform52(self, counting, pinned=None, rolled=False):
        """The live home as Platform 5.2 rendered it, with labels in one of dashnet's two forms.
        pinned: the first protocol version dashmate's migration wrote into the options (a devnet that came from 5.1).
        rolled: dashnet has rendered the started chain again since, which copies the genesis file, `app_state`
        included, into the genesis stored in the options."""
        home = self.r.home
        mod.write(home / '_model.json', self.model(pull_policy='never'))
        genesis = mod.read(self.r.td / 'genesis.json')
        genesis['app_state'] = self.app_state(int(genesis['consensus_params']['version']['app_version']))
        mod.write(self.r.td / 'genesis.json', genesis)
        doc = mod.read(home / 'config.json')
        doc['configFormatVersion'] = '5.2.0-dev.8'
        if pinned:
            doc['configs'][NODE]['platform']['drive']['tenderdash']['initialProtocolVersion'] = pinned
        if rolled:
            doc['configs'][NODE]['platform']['drive']['tenderdash']['genesis'] = genesis
        mod.write(home / 'config.json', doc)
        self.baseline['configHash'] = mod.digest(home / 'config.json')
        self.label_live(counting)
        self.platform52 = True

    def helper(self, stage, action):
        """dashmate, as its source has it (5.2.0-dev.2: getConfigFileMigrationsFactory.js,
        renderServiceTemplatesFactory.js, getEffectiveInitialProtocolVersion.js)."""
        doc = mod.read(stage / 'config.json')
        tenderdash = doc['configs'][NODE]['platform']['drive']['tenderdash']
        stored = tenderdash['genesis']
        if action == 'migrate':
            # Migration 5.2.0-dev.4 pins a devnet's first protocol version to the one its genesis has. Migrations
            # run by config format, so once: a home that 5.2 created never gets the option.
            if self.platform52 and doc['configFormatVersion'].startswith('5.1'):
                tenderdash.setdefault('initialProtocolVersion', int(stored['consensus_params']['version']['app_version']))
            if self.platform52:
                doc['configFormatVersion'] = '5.2.0-dev.10'
                tenderdash.setdefault('storage', {'sidecarPruning': False, 'sidecarRetention': 0})
            if self.options:
                self.options(doc['configs'][NODE]['core'])
            mod.write(stage / 'config.json', doc)
            return
        self.core_files(stage, 'bbbb')
        # The genesis file is the genesis stored in the options. 5.2 adds `app_state` for a devnet when the
        # stored one has none (a stored one is rendered as it stands), from the option when that is set and
        # else from the stored `app_version`.
        genesis = json.loads(json.dumps(stored))
        if self.platform52:
            if 'app_state' not in stored:
                genesis['app_state'] = self.app_state(tenderdash.get('initialProtocolVersion', int(stored['consensus_params']['version']['app_version'])))
            mod.write(stage / '_model.json', self.model(pull_policy='never'))
            storage = tenderdash.get('storage', {})
            (stage / NODE / 'platform/drive/tenderdash/config.toml').write_text('# Keep all witness sidecars unless pruning is enabled.\nsidecar-pruning = %s\n\nsidecar-retention = %d\n' % (
                str(storage.get('sidecarPruning', False)).lower(), storage.get('sidecarRetention', 0)))
            (stage / NODE / 'platform/gateway/conf/envoy.yaml').write_text('listeners: as the target release renders them\n')
        (stage / NODE / 'platform/gateway/ssl/private.key').write_text('whatever a render leaves here is not what runs\n')
        mod.write(stage / NODE / 'platform/drive/tenderdash/genesis.json', genesis)
        if self.rendered:
            self.rendered(stage)

    def rpc(self, method, *args):
        self.assertEqual(method, 'help')
        return '%s "arg"\n\nResult' % args[0] if args[0] in self.methods else 'help: unknown command: %s' % args[0]

    def prepare(self, **q):
        self.r.q.update(q)
        images = {k: 'target-' + k for k in ['drive', 'dapi', 'tenderdash', 'gateway']} | {'helper': 'helper-5.2.0-dev.2'}
        def no_run(*a, **k):
            raise AssertionError('a host command was run: %r' % (a,))
        with patch.object(self.r, 'helper', side_effect=self.helper), patch.object(self.r, 'compose', side_effect=self.compose), \
             patch.object(self.r, 'rpc', side_effect=self.rpc), patch.object(self.r, 'owned', return_value={'core': {}, 'core_tor': {}}), \
             patch.object(self.r, 'preserved'), patch.object(self.r, 'baseline_record', return_value=self.baseline), \
             patch.object(self.r, 'desired', return_value=images), patch.object(mod.os, 'chown'), patch.object(mod, 'run', side_effect=no_run):
            return self.r.render()

    def refused(self, reason, **q):
        (self.r.state / 'prepared.json').unlink(missing_ok=True)   # of an earlier, admitted preparation in the same test
        with self.assertRaisesRegex(mod.Fail, reason):
            self.prepare(**q)
        self.assertFalse((self.r.state / 'prepared.json').exists(), 'a refused preparation leaves nothing to confirm')

    # -- what is admitted ------------------------------------------------------------

    def test_a_release_that_changes_nothing_for_core_is_prepared_with_core_unchanged(self):
        checks = self.prepare()['checks']
        self.assertEqual((checks['coreSectionUnchanged'], checks['coreOptions'], checks['coreMigration']), (True, [], []))
        prepared = mod.read(self.r.state / 'prepared.json')
        self.assertEqual(prepared['coreFiles'], [])
        self.assertEqual((self.r.state / 'render' / NODE / 'core/dash.conf').read_bytes(), (self.r.home / NODE / 'core/dash.conf').read_bytes(),
                         'the live dash.conf, salts included, is what a confirmed reset would install')

    def test_an_option_the_release_adds_that_renders_nothing_is_prepared_and_named(self):
        # devnet-mezcal, 2026-12-27: dashmate's config format 5.2.0-dev.10 adds `core.local`.
        self.options = lambda core: core.update(local=LOCAL)
        for q in [{}, {'requireUnchangedCore': True}]:
            checks = self.prepare(**q)['checks']
            self.assertEqual(checks['coreMigration'], [])
            self.assertEqual(checks['coreOptions'], ['local'])
            self.assertFalse(checks['coreSectionUnchanged'], 'the options did change; the review must not say they did not')
            self.assertEqual(mod.read(self.r.state / 'prepared.json')['coreFiles'], [])
        self.assertNotIn('local', mod.read(self.r.home / 'config.json')['configs'][NODE]['core'], 'preparation writes nothing into the live home')
        # An option that arrives with no value is a changed option too.
        self.options = lambda core: core.update(addedEmpty=None)
        checks = self.prepare()['checks']
        self.assertEqual((checks['coreOptions'], checks['coreSectionUnchanged']), (['addedEmpty'], False))

    def test_a_reviewed_whitelist_change_is_prepared_as_a_core_migration_beside_such_an_option(self):
        def options(core):
            core.update(local=LOCAL)
            core['rpc']['users']['drive_consensus']['whitelist'] = ['getblockhash', 'getspecialtxes']
        self.options = options
        checks = self.prepare()['checks']
        self.assertEqual(checks['coreMigration'], [{'user': 'drive_consensus', 'added': ['getspecialtxes'], 'removed': []}])
        self.assertEqual(checks['coreOptions'], ['local', 'rpc'])
        self.assertEqual(mod.read(self.r.state / 'prepared.json')['coreFiles'], [NODE + '/core/dash.conf'])
        self.refused('Core migration forbidden', requireUnchangedCore=True)

    # -- what is refused, and by which guard -----------------------------------------

    def test_rpc_identities_and_credentials_are_refused_on_the_options(self):
        cases = {'RPC credentials': lambda core: core['rpc']['users']['dapi'].update(password='other'),
                 'RPC identities': lambda core: core['rpc']['users'].update(intruder={'password': 'x', 'whitelist': ['stop']}),
                 'invalid release RPC whitelist': lambda core: core['rpc']['users']['dapi'].update(whitelist=['getblockhash', 'stop; reindex']),
                 'unavailable Core method': lambda core: core['rpc']['users']['dapi'].update(whitelist=['getblockhash', 'not_in_this_core'])}
        for reason, options in cases.items():
            with self.subTest(reason):
                self.options = options
                self.refused(reason)

    def test_a_changed_core_compose_service_is_refused_whatever_the_options_say(self):
        def bump(core):
            core['docker']['image'] = 'dashpay/dashd:24'
        cases = {'image follows the option': (bump, self.model(image='dashpay/dashd:24')),
                 'image changes with no option': (None, self.model(image='dashpay/dashd:24')),
                 'command gains an argument': (None, self.model(command=('dashd', '-reindex')))}
        for name, (options, model) in cases.items():
            with self.subTest(name):
                self.options, self.rendered = options, lambda stage, model=model: mod.write(stage / '_model.json', model)
                self.refused('changes Core Compose service')
        tor = self.model(); tor['services']['core_tor']['image'] = 'tor@sha256:other'
        self.options, self.rendered = None, lambda stage: mod.write(stage / '_model.json', tor)
        self.refused('changes Core Compose service')

    def test_core_options_that_reach_dash_conf_are_refused_on_the_rendered_file(self):
        cases = {'chain': lambda core: core['devnet'].update(name='another-chain'),
                 'rpc port': lambda core: core['rpc'].update(port=9998),
                 'tor control password': lambda core: core['tor']['control'].update(password='other')}
        for name, options in cases.items():
            with self.subTest(name):
                self.options = options
                self.refused('preserved chain, data, credentials or network settings|tor-password-mismatch')

    def test_a_changed_or_missing_file_of_core_and_an_added_dash_conf_line_are_refused(self):
        def torrc(stage):
            with open(stage / NODE / 'core/tor/torrc', 'a') as f:
                f.write('ControlPort 0.0.0.0:9051\n')
        self.rendered = torrc
        self.refused('unexpected Core file migration')
        self.rendered = lambda stage: (stage / NODE / 'core/tor/torrc').unlink()
        self.refused('removed a preserved Core file')
        def line(stage):
            with open(stage / NODE / 'core/dash.conf', 'a') as f:
                f.write('reindex=1\n')
        self.rendered = line
        self.refused('preserved chain, data, credentials or network settings')

    def test_a_rendered_credential_that_is_not_the_configured_one_is_refused(self):
        # The salts differ on every render, so the salted lines are compared by what they verify.
        def rpcauth(stage):
            path = stage / NODE / 'core/dash.conf'
            other = 'rpcauth=dapi:cccc$%s\n' % mod.hmac.new(b'cccc', b'not-the-configured-password', mod.hashlib.sha256).hexdigest()
            path.write_text(''.join(other if line.startswith('rpcauth=dapi:') else line for line in path.read_text().splitlines(keepends=True)))
        self.rendered = rpcauth
        self.refused('rpcauth-mismatch')
        self.rendered = lambda stage: (stage / NODE / 'core/tor/torrc').write_text(
            'DataDirectory /var/lib/tor\nHashedControlPassword %s\n' % self.tor_hash('not-the-configured-password'))
        self.refused('tor-password-mismatch')

    def test_a_core_fingerprint_other_than_the_live_label_is_refused(self):
        overrides = mod.read(self.r.home / '.dashnet-compose.json')
        overrides['services']['core']['labels']['dashnet.config'] = 'made-by-another-recipe'
        mod.write(self.r.home / '.dashnet-compose.json', overrides)
        self.baseline['configHash'] = mod.digest(self.r.home / 'config.json')
        self.refused('preserved Core fingerprint differs')

    # -- a reset onto Platform 5.2 ---------------------------------------------------
    # Its compose files say `pull_policy: never` on every service, and its dashmate writes the first
    # protocol version into the genesis `app_state`. dashnet takes both (dash-network-go #54, #55).

    def staged(self):
        stage = self.r.state / 'render'
        labels = {s: v['labels']['dashnet.config'] for s, v in mod.read(stage / '.dashnet-compose.json')['services'].items()}
        return (labels, mod.read(stage / NODE / 'platform/drive/tenderdash/genesis.json'),
                mod.read(stage / 'config.json')['configs'][NODE]['platform']['drive']['tenderdash'])

    def live_labels(self):
        return {s: v['labels']['dashnet.config'] for s, v in mod.read(self.r.home / '.dashnet-compose.json')['services'].items()}

    def test_a_reset_from_platform_5_1_onto_5_2_is_prepared_with_core_as_it_is(self):
        self.platform52 = True
        checks = self.prepare()['checks']
        labels, genesis, tenderdash = self.staged()
        self.assertEqual((checks['coreMigration'], checks['genesisProtocolVersion']), ([], 16))
        self.assertEqual(mod.read(self.r.state / 'prepared.json')['coreFiles'], [])
        self.assertEqual({s: labels[s] for s in ['core', 'core_tor']}, {s: self.live_labels()[s] for s in ['core', 'core_tor']},
                         'Core is not recreated and keeps its label')
        self.assertEqual(labels, self.engine_labels(self.r.state / 'render'), 'every label is the one dashnet computes for this render')
        self.assertEqual(genesis['app_state'], self.app_state(16))
        self.assertEqual(tenderdash['initialProtocolVersion'], 16)

    def test_a_reset_onto_5_2_that_selects_a_protocol_version_starts_the_chain_at_it(self):
        # dashmate's migration pins the option to the version the chain had; app_state follows the option.
        self.platform52 = True
        checks = self.prepare(genesisProtocolVersion=17)['checks']
        labels, genesis, tenderdash = self.staged()
        self.assertEqual((checks['genesisProtocolVersion'], genesis['consensus_params']['version']['app_version']), (17, '17'))
        self.assertEqual(genesis['app_state'], self.app_state(17), 'Drive reads the first version here under Tenderdash 3')
        self.assertEqual(tenderdash['initialProtocolVersion'], 17)

    def test_a_devnet_that_came_from_5_1_and_one_created_on_5_2_both_take_a_selected_version(self):
        self.live_on_platform52(counting=False, pinned=16)   # upgraded from 5.1: the option is there, and says 16
        self.prepare(genesisProtocolVersion=17)
        labels, genesis, tenderdash = self.staged()
        self.assertEqual((genesis['app_state'], tenderdash['initialProtocolVersion']), (self.app_state(17), 17))
        self.assertEqual({s: labels[s] for s in ['core', 'core_tor']}, {s: self.live_labels()[s] for s in ['core', 'core_tor']})

    def test_a_devnet_created_on_5_2_takes_a_selected_version_without_the_option(self):
        self.live_on_platform52(counting=False)
        self.prepare(genesisProtocolVersion=17)
        labels, genesis, tenderdash = self.staged()
        self.assertEqual(genesis['app_state'], self.app_state(17))
        self.assertNotIn('initialProtocolVersion', tenderdash, 'an option the helper did not put there is not invented')

    def test_a_selected_version_replaces_an_app_state_dashnet_stored_with_the_genesis(self):
        # After dashnet's next render of a started 5.2 chain the stored genesis holds the chain's `app_state`,
        # and dashmate renders a stored one as it stands: the old version, under the selected `app_version`.
        for pinned in [None, 16]:
            with self.subTest(pinned=pinned):
                self.live_on_platform52(counting=False, pinned=pinned, rolled=True)
                checks = self.prepare(genesisProtocolVersion=17)['checks']
                labels, genesis, tenderdash = self.staged()
                self.assertEqual((checks['genesisProtocolVersion'], genesis['app_state']), (17, self.app_state(17)))
                self.assertNotIn('app_state', tenderdash['genesis'], 'the stored genesis leaves it to the render')
        self.live_on_platform52(counting=False, rolled=True)
        del self.r.q['genesisProtocolVersion']
        self.prepare()
        self.assertEqual(self.staged()[1]['app_state'], self.app_state(16), 'and without a selected version the chain starts where it did')

    def test_a_witness_retention_starts_the_chain_from_a_full_version_3_genesis(self):
        self.platform52 = True
        checks = self.prepare(genesisProtocolVersion=16, witnessRetention=500, sidecarPruning=[])['checks']
        _, genesis, tenderdash = self.staged()
        # As /consensus_params answers on a devnet at protocol version 16 (devnet-mezcal, Platform 5.2.0-dev.2,
        # 2026-12-28), but for the retention and the app_version Tenderdash does not repeat.
        live = json.loads('{"block":{"max_bytes":"1048576","max_gas":"57631392000","max_witness_bytes":"1048576","witness_retention":"100000"},'
                          '"evidence":{"max_age_num_blocks":"100000","max_age_duration":"172800000000000","max_bytes":"0"},'
                          '"validator":{"pub_key_types":["bls12381"],"threshold":0},"version":{"consensus":"3"},'
                          '"synchrony":{"precision":"1000000000","message_delay":"70000000000"},'
                          '"timeout":{"propose":"50000000000","propose_delta":"5000000000","vote":"10000000000","vote_delta":"1000000000",'
                          '"proposer_heartbeat":"1000000000","proposer_silence":"5000000000"},"abci":{"recheck_tx":true}}')
        live['block']['witness_retention'] = '500'
        live['version']['app_version'] = '16'
        self.assertEqual(genesis['consensus_params'], live)
        self.assertEqual(tenderdash['genesis']['consensus_params'], live, 'the stored genesis is what the next render writes')
        self.assertEqual(genesis['app_state'], self.app_state(16))
        before = mod.read(self.r.td / 'genesis.json')
        self.assertEqual({k: v for k, v in genesis.items() if k not in ['consensus_params', 'app_state', 'initial_core_chain_locked_height']},
                         {k: v for k, v in before.items() if k not in ['consensus_params', 'app_state', 'initial_core_chain_locked_height']})
        self.assertEqual((checks['witnessRetention'], checks['genesisOnlyAnchorChanged'], checks['genesisProtocolVersion']), ('500', False, 16))
        prepared = mod.read(self.r.state / 'prepared.json')
        self.assertEqual({k: prepared[k] for k in ['genesisProtocolVersion', 'witnessRetention', 'sidecarPruning']},
                         {'genesisProtocolVersion': 16, 'witnessRetention': 500, 'sidecarPruning': []})

    def test_sidecar_pruning_is_on_for_the_named_validators_and_off_for_the_others(self):
        self.platform52 = True
        toml = self.r.state / 'render' / NODE / 'platform/drive/tenderdash/config.toml'
        for names, on in [([NODE], True), (['validators-999'], False), ([], False)]:
            with self.subTest(names):
                self.assertIs(self.prepare(sidecarPruning=names)['checks']['sidecarPruning'], on)
                self.assertEqual(self.staged()[2]['storage'], {'sidecarPruning': on, 'sidecarRetention': 0})
                self.assertIn('sidecar-pruning = %s\n' % str(on).lower(), toml.read_text())
        # Not named: whatever the validator has stays.
        doc = mod.read(self.r.home / 'config.json')
        doc['configs'][NODE]['platform']['drive']['tenderdash']['storage'] = {'sidecarPruning': True, 'sidecarRetention': 900}
        mod.write(self.r.home / 'config.json', doc)
        self.baseline['configHash'] = mod.digest(self.r.home / 'config.json')
        self.assertIsNone(self.prepare(sidecarPruning=None)['checks']['sidecarPruning'])
        self.assertEqual(self.staged()[2]['storage'], {'sidecarPruning': True, 'sidecarRetention': 900})

    def test_witness_settings_the_target_cannot_hold_are_refused_before_anything_is_wiped(self):
        self.refused('no sidecar pruning option', sidecarPruning=[NODE])   # a release before 5.2
        self.r.q['sidecarPruning'] = None
        self.platform52 = True
        self.refused('needs Platform version', genesisProtocolVersion=15, witnessRetention=500)
        for value in [0, -1, True, '500', 1.5, 1000001]:
            with self.subTest(value):
                self.refused('invalid witness retention', genesisProtocolVersion=16, witnessRetention=value)
        def unpruned(stage):
            (stage / NODE / 'platform/drive/tenderdash/config.toml').write_text('sidecar-pruning = false\nsidecar-retention = 0\n')
        self.rendered = unpruned
        self.refused('rendered sidecar pruning differs', witnessRetention=None, sidecarPruning=[NODE])

    def test_a_full_genesis_is_carried_over_and_cannot_go_below_its_protocol_version(self):
        genesis = mod.read(self.r.td / 'genesis.json')
        genesis['consensus_params'] = mod.full_consensus_params('16', 500)
        mod.write(self.r.td / 'genesis.json', genesis)
        doc = mod.read(self.r.home / 'config.json')
        doc['configs'][NODE]['platform']['drive']['tenderdash']['genesis'] = genesis
        mod.write(self.r.home / 'config.json', doc)
        self.live_on_platform52(counting=False)
        checks = self.prepare()['checks']
        self.assertEqual((checks['witnessRetention'], checks['genesisOnlyAnchorChanged']), ('500', True))
        self.assertEqual(self.staged()[1]['consensus_params'], mod.full_consensus_params('16', 500))
        self.refused('needs Platform version', genesisProtocolVersion=15)

    def test_a_confirmed_reset_runs_only_with_the_witness_settings_that_were_reviewed(self):
        self.platform52 = True
        self.prepare(genesisProtocolVersion=16, witnessRetention=500, sidecarPruning=[NODE])
        mod.write(self.r.state / 'wipe-started.json', {'at': 1})
        images = mod.read(self.r.state / 'prepared.json')['images']
        for change in [{'witnessRetention': 100}, {'witnessRetention': None}, {'sidecarPruning': []}]:
            for step in ['prewipe', 'apply']:
                with self.subTest((change, step)), patch.dict(self.r.q, change), patch.object(self.r, 'preserved'), \
                     patch.object(self.r, 'desired', return_value=images), patch.object(self.r, 'baseline_record', return_value=self.baseline):
                    with self.assertRaisesRegex(mod.Fail, 'reviewed witness settings changed'):
                        getattr(self.r, step)()

    def test_core_keeps_a_label_in_either_of_dashnets_forms_and_platform_gets_the_current_one(self):
        for counting in [True, False]:
            with self.subTest(counting=counting):
                self.live_on_platform52(counting)
                self.assertNotEqual(self.engine_labels(self.r.home, True), self.engine_labels(self.r.home, False))
                self.prepare()
                labels, _, _ = self.staged()
                stage = self.r.state / 'render'
                self.assertEqual({s: labels[s] for s in ['core', 'core_tor']}, {s: self.live_labels()[s] for s in ['core', 'core_tor']})
                self.assertEqual({s: labels[s] for s in ['core', 'core_tor']}, {s: self.engine_labels(stage, counting)[s] for s in ['core', 'core_tor']})
                self.assertEqual({s: labels[s] for s in PLATFORM_SERVICES}, {s: self.engine_labels(stage)[s] for s in PLATFORM_SERVICES},
                                 'the Platform services are created anew: the form dashnet writes now')

    def test_platform_labels_are_of_what_the_target_release_rendered(self):
        self.platform52 = True
        before = self.live_labels()
        self.prepare()
        labels, _, _ = self.staged()
        for service in ['drive_tenderdash', 'gateway']:   # a new anchor in the genesis, a new envoy.yaml
            self.assertNotEqual(labels[service], before[service], service)
        self.assertEqual(labels['drive_abci'], before['drive_abci'], 'pull_policy alone moves no label')
        (self.r.state / 'render' / NODE / 'platform/gateway/ssl/private.key').write_text('another certificate\n')
        self.assertEqual(self.engine_labels(self.r.state / 'render')['gateway'], labels['gateway'], 'certificates are not configuration')

    def test_a_core_migration_on_a_devnet_with_counting_labels_gives_core_the_current_form(self):
        self.live_on_platform52(counting=True)
        self.options = lambda core: core['rpc']['users']['drive_consensus'].update(whitelist=['getblockhash', 'getspecialtxes'])
        self.prepare()
        labels, _, _ = self.staged()
        self.assertEqual(labels, self.engine_labels(self.r.state / 'render'), 'a recreated Core carries what dashnet writes now')
        self.assertEqual(mod.read(self.r.state / 'prepared.json')['coreFingerprints'], {s: labels[s] for s in ['core', 'core_tor']})

    def test_on_5_2_a_core_service_that_differs_in_more_than_pull_policy_is_still_refused(self):
        self.platform52 = True
        self.rendered = lambda stage: mod.write(stage / '_model.json', self.model(pull_policy='never', command=('dashd', '-reindex')))
        self.refused('changes Core Compose service')
        self.live_on_platform52(counting=False)
        overrides = mod.read(self.r.home / '.dashnet-compose.json')
        overrides['services']['core']['labels']['dashnet.config'] = self.engine_labels(self.r.home, True)['core_tor']   # neither form of Core
        mod.write(self.r.home / '.dashnet-compose.json', overrides)
        self.rendered = None
        self.refused('preserved Core fingerprint differs')

    def test_an_app_state_that_is_not_the_first_version_of_its_genesis_is_refused(self):
        self.platform52 = True
        def app_state(value):
            def rendered(stage):
                path = stage / NODE / 'platform/drive/tenderdash/genesis.json'
                genesis = mod.read(path); genesis['app_state'] = value
                mod.write(path, genesis)
            return rendered
        extra = mod.base64.b64encode(b'{"version":1,"initial_protocol_version":16,"more":true}').decode()
        for value in [self.app_state(15), self.app_state(1), extra, '', 'not base64', None, 16]:
            with self.subTest(value=value):
                self.rendered = app_state(value)
                self.refused('app_state is not the first protocol version')
        def padded(stage):   # the same number written another way is another genesis
            path = stage / NODE / 'platform/drive/tenderdash/genesis.json'
            genesis = mod.read(path); genesis['consensus_params']['version']['app_version'] = '016'
            mod.write(path, genesis)
        self.rendered = padded
        self.refused('app_state is not the first protocol version')

    def test_a_release_that_drops_the_app_state_of_a_live_genesis_is_refused(self):
        self.live_on_platform52(counting=False)
        self.platform52 = False   # a helper from before 5.2: no app_state, no pull_policy
        self.refused('app_state is not the first protocol version')

    def test_a_genesis_or_node_key_that_changes_beyond_the_reviewed_fields_is_refused(self):
        def chain(stage):
            path = stage / NODE / 'platform/drive/tenderdash/genesis.json'
            genesis = mod.read(path); genesis['chain_id'] = 'dash-devnet-another'
            mod.write(path, genesis)
        for platform52 in [False, True]:
            self.platform52, self.rendered = platform52, chain
            self.refused('genesis changed beyond reviewed anchor/protocol')
        self.rendered = lambda stage: mod.write(stage / NODE / 'platform/drive/tenderdash/node_key.json', {'id': 'another node'})
        self.refused('node identity changed')

    def test_core_restart_puts_only_the_reviewed_whitelist_into_the_live_options(self):
        def options(core):
            core.update(local=LOCAL)
            core['rpc']['users']['drive_consensus']['whitelist'] = ['getblockhash', 'getspecialtxes']
        self.options = options
        self.prepare()
        self.assertIn('local', mod.read(self.r.state / 'render/config.json')['configs'][NODE]['core'])
        before = mod.read(self.r.home / 'config.json')
        mod.write(self.r.state / 'wipe-started.json', {})
        mod.write(self.r.state / 'baseline.json', {'journal': {'preservation': {'coreConfig': 'old'}}, 'preserve': {}})
        owned = {name: {'Id': 'old-' + name, 'State': {'Running': True}, 'Config': {'Labels': {'dashnet.config': 'old'}}} for name in ['core', 'core_tor']}
        with patch.object(self.r, 'preserved'), patch.object(self.r, 'migration_guard'), patch.object(self.r, 'owned_optional', return_value=owned), \
             patch.object(self.r, 'compose'), patch.object(mod.os, 'chown'), patch.object(mod, 'run'):
            self.assertTrue(self.r.core_restart()['restarted'])
        after = mod.read(self.r.home / 'config.json')
        self.assertEqual(after['configs'][NODE]['core']['rpc']['users']['drive_consensus']['whitelist'], ['getblockhash', 'getspecialtxes'])
        self.assertIn('rpcwhitelist=drive_consensus:getblockhash,getspecialtxes', (self.r.home / NODE / 'core/dash.conf').read_text())
        after['configs'][NODE]['core']['rpc']['users']['drive_consensus']['whitelist'] = ['getblockhash']
        self.assertEqual(after, before, 'the live config keeps its own format: nothing else of the staged Core options is written before apply()')


if __name__ == '__main__':
    unittest.main()
