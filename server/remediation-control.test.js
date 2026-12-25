import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultPolicy, legacyDispatch, loadControl, nodeOf, nodeRows, resolveIssuePolicy, setDispatch, updatePolicy, validTargetKey, KNOWN_CODES } from './remediation-control.js';
import { TITLES } from './incidents.js';

const now = Date.parse('2026-11-13T12:00:00Z');
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'remediation-control-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const stored = (root) => JSON.parse(readFileSync(join(root, 'remediation-control.json'), 'utf8'));

test('the switch is off until an administrator turns it on; every change advances one counter', (t) => {
  const root = fixture(t);
  assert.deepEqual(loadControl(root), { schemaVersion: 1, seq: 0, dispatch: 'off', clearSeq: 0, policy: defaultPolicy() });
  for (const broken of ['not json', JSON.stringify({ seq: 2, dispatch: 'maybe', clearSeq: 0 }), JSON.stringify({ seq: 1, dispatch: 'on', clearSeq: 5 }), JSON.stringify({ dispatch: 'on' }), JSON.stringify({ seq: 3, dispatch: 'on' }), JSON.stringify({ seq: 1, dispatch: 'on', clearSeq: 0, policy: { defaults: { ci: 'bogus' } } }), JSON.stringify({ seq: 1, dispatch: 'on', clearSeq: 0, policy: { targets: { 'bad:key': 'repair' } } })]) {
    writeFileSync(join(root, 'remediation-control.json'), broken);
    assert.equal(loadControl(root).dispatch, 'off', 'a malformed file is never an implicit on');
    assert.deepEqual(loadControl(root).policy, defaultPolicy());
  }
  rmSync(join(root, 'remediation-control.json'));
  assert.throws(() => setDispatch(root, 'yes', 'someone', now));
  const on = setDispatch(root, true, 'someone', now);
  assert.deepEqual(on, { schemaVersion: 1, seq: 1, dispatch: 'on', clearSeq: 0, updatedAt: new Date(now).toISOString(), updatedBy: 'someone', policy: defaultPolicy() });
  assert.deepEqual(setDispatch(root, false, 'x'.repeat(60), now + 2000), { schemaVersion: 1, seq: 2, dispatch: 'off', clearSeq: 0, updatedAt: new Date(now + 2000).toISOString(), updatedBy: 'x'.repeat(39), policy: defaultPolicy() });
  // A damaged file starts again from zero, and off.
  writeFileSync(join(root, 'remediation-control.json'), 'not json');
  assert.deepEqual([setDispatch(root, true, 'someone', now).seq, loadControl(root).dispatch], [1, 'on']);
});

test('a change through an API token keeps the token id, and the next change without one takes it away', (t) => {
  const root = fixture(t);
  const viaToken = setDispatch(root, true, 'someone', now, { token: '49f52a89' });
  assert.deepEqual([viaToken.updatedBy, viaToken.updatedVia, stored(root).updatedVia], ['someone', '49f52a89', '49f52a89']);
  const policy = updatePolicy(root, { targets: { 'network:devnet-x': 'observe' } }, 'someone', now + 1000, { token: 'a1b2c3d4' });
  assert.deepEqual([policy.updatedVia, stored(root).updatedVia, loadControl(root).updatedVia], ['a1b2c3d4', 'a1b2c3d4', 'a1b2c3d4']);
  // Nothing that is not a token id is kept: not from a caller, not from a file somebody edited.
  for (const never of ['49F52A89', '49f52a8', '49f52a890', 'dst_49f52a89_secret', 12345678, { id: '49f52a89' }, '']) {
    assert.equal('updatedVia' in updatePolicy(root, {}, 'someone', now + 2000, { token: never }), false, JSON.stringify(never));
    assert.equal('updatedVia' in stored(root), false, JSON.stringify(never));
    writeFileSync(join(root, 'remediation-control.json'), JSON.stringify({ ...stored(root), updatedVia: never }));
    assert.equal('updatedVia' in loadControl(root), false, JSON.stringify(never));
  }
  setDispatch(root, false, 'someone', now + 3000, { token: '49f52a89' });
  const browser = setDispatch(root, true, 'other', now + 4000);
  assert.deepEqual([browser.updatedBy, 'updatedVia' in browser, 'updatedVia' in stored(root)], ['other', false, false]);
  const again = updatePolicy(root, { targets: { 'network:devnet-x': null } }, 'other', now + 5000);
  assert.deepEqual(['updatedVia' in again, 'updatedVia' in stored(root)], [false, false]);
});

test('the file keeps the form the release before this one wrote and reads', (t) => {
  const root = fixture(t), file = join(root, 'remediation-control.json');
  // As that release left it, a queue clear included.
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, seq: 7, dispatch: 'on', clearSeq: 5, updatedAt: '2026-11-10T08:00:00.000Z', updatedBy: 'someone', clearedAt: '2026-11-09T08:00:00.000Z', clearedBy: 'other' }));
  assert.deepEqual(loadControl(root), { schemaVersion: 1, seq: 7, dispatch: 'on', clearSeq: 5, updatedAt: '2026-11-10T08:00:00.000Z', updatedBy: 'someone', policy: defaultPolicy() });
  setDispatch(root, false, 'someone', now);
  // What that release checks before it believes the file: two counters, the clear not above the other, on or off.
  const written = stored(root);
  assert.deepEqual(written, { schemaVersion: 1, seq: 8, dispatch: 'off', clearSeq: 5, updatedAt: new Date(now).toISOString(), updatedBy: 'someone' });
  assert.ok(Number.isSafeInteger(written.seq) && Number.isSafeInteger(written.clearSeq) && written.clearSeq <= written.seq && ['on', 'off'].includes(written.dispatch));
});

test('per-target policy validates keys, merges and clears overrides, and resolves specificity chains', (t) => {
  const root = fixture(t);
  for (const good of ['network:mainnet', 'network:testnet', 'network:devnet-humid', 'ci:host', 'ci:host:ubuntu-server-2', 'ci:queue', 'ci:queue:dashpay/platform', 'ci:job', 'ci:job:dashpay/dash', 'aws:alarm', 'aws:alarm:testnet-hp-13-disk', 'aws:health', 'aws:idle', 'aws:monitor', 'aws:egress', 'website:pages', 'website:monitor', 'website:www.dash.org', 'maintenance:platform', 'maintenance:core', 'maintenance:tenderdash']) {
    assert.equal(validTargetKey(good), true, good);
  }
  for (const bad of ['', 'network:', 'network:../etc', 'ci:queue:dashpay/..', 'ci:job:only', 'aws:unknown', 'aws:egress:testnet', 'aws:alarm:*', 'website:https://dash.org', 'maintenance:other']) {
    assert.equal(validTargetKey(bad), false, bad);
  }
  assert.throws(() => updatePolicy(root, { targets: { 'bad:key': 'repair' } }, 'latte', now));
  assert.throws(() => updatePolicy(root, { defaults: { nope: 'repair' } }, 'latte', now));
  assert.throws(() => updatePolicy(root, { targets: { 'network:testnet': 'auto' } }, 'latte', now));

  const c1 = updatePolicy(root, {
    enabled: true,
    defaults: { devnet: 'mute', ci: 'observe' },
    targets: {
      'network:mainnet': 'repair',
      'network:testnet': 'repair',
      'network:devnet-palmatum': 'repair',
      'ci:host': 'repair',
      'ci:host:mac-runner-pasta': 'mute',
      'ci:job:dashpay/platform': 'mute',
      'aws:alarm': 'repair',
      'aws:idle': 'mute',
      'website:monitor': 'repair',
      'maintenance:platform': 'repair',
    },
  }, 'latte', now);
  assert.equal(c1.seq, 1);
  assert.equal(c1.dispatch, 'on');
  assert.ok(stored(root).policy, 'custom policy is persisted');

  // Specificity & inheritance checks.
  const devnets = ['devnet-humid', 'devnet-palmatum'];
  assert.deepEqual(resolveIssuePolicy(c1, { domain: 'network', scope: 'mainnet', target: 'observer', code: 'host_health' }, { devnets }),
    { key: 'network:mainnet', configured: 'repair', effective: 'repair', fixing: 'on', source: 'network:mainnet' });
  assert.deepEqual(resolveIssuePolicy(c1, { domain: 'network', scope: 'devnet-humid', target: 'validators-001', code: 'host_health' }, { devnets }),
    { key: 'network:devnet-humid', configured: 'mute', effective: 'mute', fixing: 'off', source: 'default:devnet' });
  assert.deepEqual(resolveIssuePolicy(c1, { domain: 'network', scope: 'devnet-palmatum', target: 'validators-001', code: 'host_health' }, { devnets }),
    { key: 'network:devnet-palmatum', configured: 'repair', effective: 'repair', fixing: 'on', source: 'network:devnet-palmatum' });
  assert.equal(resolveIssuePolicy(c1, { domain: 'ci', scope: 'ubuntu-server-2', target: 'runner', code: 'runner_offline' }).effective, 'repair');
  assert.equal(resolveIssuePolicy(c1, { domain: 'ci', scope: 'mac-runner-pasta', target: 'runner', code: 'runner_offline' }).effective, 'mute');
  assert.equal(resolveIssuePolicy(c1, { domain: 'ci', scope: 'github', target: 'dashpay/platform/job-1', code: 'job_failed', evidence: { repo: 'dashpay/platform' } }).effective, 'mute');
  assert.equal(resolveIssuePolicy(c1, { domain: 'ci', scope: 'github', target: 'dashpay/dash/job-1', code: 'job_failed', evidence: { repo: 'dashpay/dash' } }).effective, 'observe');
  assert.equal(resolveIssuePolicy(c1, { domain: 'aws', scope: 'us-west-2', target: 'testnet-hp-13-disk', code: 'aws_alarm' }).fixing, 'on');
  assert.equal(resolveIssuePolicy(c1, { domain: 'aws', scope: 'us-west-2', target: 'vol-1', code: 'idle_volume' }).effective, 'mute');
  assert.equal(resolveIssuePolicy(c1, { domain: 'website', scope: 'www.dash.org', target: '/', code: 'page_shape' }).effective, 'observe');
  assert.equal(resolveIssuePolicy(c1, { domain: 'website', scope: 'status', target: 'collector', code: 'website_stale' }).fixing, 'on');
  assert.equal(resolveIssuePolicy(c1, { domain: 'maintenance', scope: 'dash-network-go', target: 'Platform v5.1.1', code: 'platform_release_compatibility' }).fixing, 'on');

  // Flipping master switch off pauses repair targets to observe without losing overrides or unmuting.
  const paused = setDispatch(root, false, 'latte', now + 1000);
  assert.equal(paused.dispatch, 'off');
  assert.equal(resolveIssuePolicy(paused, { domain: 'network', scope: 'mainnet', target: 'observer', code: 'host_health' }, { devnets }).effective, 'observe');
  assert.equal(resolveIssuePolicy(paused, { domain: 'network', scope: 'mainnet', target: 'observer', code: 'host_health' }, { devnets }).fixing, 'off');
  assert.equal(resolveIssuePolicy(paused, { domain: 'network', scope: 'devnet-humid', target: 'validators-001', code: 'host_health' }, { devnets }).effective, 'mute');
  assert.equal(paused.policy.targets['network:mainnet'], 'repair');

  // Clearing an override with null returns it to inheriting from its parent.
  const cleared = updatePolicy(root, { targets: { 'ci:host:mac-runner-pasta': null } }, 'latte', now + 2000);
  assert.equal(Object.hasOwn(cleared.policy.targets, 'ci:host:mac-runner-pasta'), false);
  assert.equal(resolveIssuePolicy({ ...cleared, dispatch: 'on' }, { domain: 'ci', scope: 'mac-runner-pasta', target: 'runner', code: 'runner_offline' }).source, 'ci:host');
});

// What the release before this one does with the file: it reads `dispatch`,
// knows no policy, and repairs every incident when it reads "on".
const previousReads = (root) => stored(root).dispatch;
const everything = { defaults: Object.fromEntries(['network', 'devnet', 'ci', 'aws', 'website', 'maintenance'].map((k) => [k, 'repair'])), targets: { 'network:mainnet': 'repair' } };

test('after a rollback the release before reads "on" only when the policy allows every target repair', (t) => {
  const root = fixture(t);
  // The switch on and nothing set to Repair: this release repairs nothing, so that one must not either.
  const on = setDispatch(root, true, 'latte', now);
  assert.deepEqual([on.dispatch, previousReads(root), stored(root).master], ['on', 'off', 'on']);
  assert.equal(resolveIssuePolicy(on, { domain: 'network', scope: 'testnet', code: 'host_health' }).fixing, 'off');
  // One network to repair, one muted, one to look at only.
  const mixed = updatePolicy(root, { defaults: { devnet: 'repair' }, targets: { 'network:mainnet': 'mute', 'network:testnet': 'observe' } }, 'latte', now);
  assert.deepEqual([mixed.dispatch, previousReads(root), stored(root).master], ['on', 'off', 'on']);
  assert.deepEqual(loadControl(root).policy, mixed.policy, 'and this release reads its own file back');
  // Everything to repair, mainnet by name: now "on" is what that release would be right to do.
  const all = updatePolicy(root, everything, 'latte', now, { replace: true });
  assert.deepEqual([all.dispatch, previousReads(root), 'master' in stored(root)], ['on', 'on', false]);
  for (const less of [{ defaults: { ci: 'observe' } }, { targets: { 'ci:host:strix-pasta': 'mute' } }, { targets: { 'network:mainnet': null } }]) {
    updatePolicy(root, everything, 'latte', now, { replace: true });
    const c = updatePolicy(root, less, 'latte', now);
    assert.deepEqual([c.dispatch, previousReads(root)], ['on', 'off'], JSON.stringify(less));
    assert.equal(legacyDispatch(c), 'off');
  }
  // The switch off writes the file as that release did: no field it does not know of, bar the policy.
  const off = setDispatch(root, false, 'latte', now);
  assert.deepEqual([off.dispatch, previousReads(root), 'master' in stored(root)], ['off', 'off', false]);
});

test('a file the release before wrote keeps its meaning for the switch, and loading it writes nothing', (t) => {
  const root = fixture(t), file = join(root, 'remediation-control.json');
  // The live file at the cutover: off.
  const live = JSON.stringify({ schemaVersion: 1, seq: 4, dispatch: 'off', clearSeq: 0, updatedAt: '2026-11-22T15:51:00.000Z', updatedBy: 'latte' });
  writeFileSync(file, live);
  assert.deepEqual(loadControl(root), { schemaVersion: 1, seq: 4, dispatch: 'off', clearSeq: 0, updatedAt: '2026-11-22T15:51:00.000Z', updatedBy: 'latte', policy: defaultPolicy() });
  assert.equal(readFileSync(file, 'utf8'), live);
  // Left "on" by that release: the switch is on, and with no policy nothing is set to Repair.
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, seq: 5, dispatch: 'on', clearSeq: 0 }));
  const c = loadControl(root);
  assert.equal(c.dispatch, 'on');
  for (const issue of [{ domain: 'network', scope: 'testnet', code: 'host_health' }, { domain: 'ci', scope: 'runner-a', code: 'runner_offline' }, { domain: 'aws', scope: 'us-west-2', target: 'a', code: 'aws_alarm' }])
    assert.deepEqual([resolveIssuePolicy(c, issue).configured, resolveIssuePolicy(c, issue).fixing], ['observe', 'off']);
  // A `master` that is neither on nor off is a damaged file: off.
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, seq: 5, dispatch: 'off', master: 'yes', clearSeq: 0 }));
  assert.equal(loadControl(root).dispatch, 'off');
});

test('mainnet never inherits repair, and a key that can never match is refused by name', (t) => {
  const root = fixture(t);
  const mainnets = ['mainnet', 'main-two'];
  const c = updatePolicy(root, { enabled: true, defaults: { network: 'repair', devnet: 'repair' } }, 'latte', now);
  const net = (scope) => resolveIssuePolicy(c, { domain: 'network', scope, target: 'h', code: 'host_health' }, { devnets: ['devnet-x'], mainnets });
  assert.deepEqual([net('testnet').fixing, net('devnet-x').fixing], ['on', 'on']);
  assert.deepEqual([net('mainnet').configured, net('mainnet').fixing, net('main-two').fixing], ['observe', 'off', 'off'], 'by name, and by chain type');
  assert.equal(resolveIssuePolicy(c, { domain: 'network', scope: 'mainnet', code: 'host_health' }).fixing, 'off', 'also when nobody says which networks are mainnet');
  // It inherits what restricts.
  const muted = updatePolicy(root, { defaults: { network: 'mute' } }, 'latte', now);
  assert.equal(resolveIssuePolicy(muted, { domain: 'network', scope: 'mainnet', code: 'host_health' }).effective, 'mute');
  // And is repaired when that is said of it.
  const named = updatePolicy(root, { defaults: { network: 'observe' }, targets: { 'network:mainnet': 'repair' } }, 'latte', now);
  assert.deepEqual([resolveIssuePolicy(named, { domain: 'network', scope: 'mainnet', code: 'host_health' }, { mainnets }).fixing, resolveIssuePolicy({ ...named, dispatch: 'off' }, { domain: 'network', scope: 'mainnet', code: 'host_health' }).fixing], ['on', 'off']);
  for (const never of ['network:Mainnet', 'network:devnet_x', 'network:-x', 'ci:host:Strix-Pasta', 'ci:host:a.b', 'website:WWW.dash.org']) {
    assert.equal(validTargetKey(never), false, never);
    assert.throws(() => updatePolicy(root, { targets: { [never]: 'observe' } }, 'latte', now), (e) => e.message.includes(never), never);
  }
});

test('a fault code nobody chose for goes by its area, and a job by the stricter of its repository and its host', () => {
  const policy = { defaults: { network: 'observe', devnet: 'observe', ci: 'observe', aws: 'observe', website: 'observe', maintenance: 'observe' },
    targets: { 'aws:health': 'repair', 'ci:host': 'repair', 'ci:host:strix-pasta': 'mute', 'ci:host:brian-linux': 'observe', 'ci:job': 'repair', 'website:pages': 'repair', 'website:www.dash.org': 'mute' } };
  const c = { dispatch: 'on', policy }, of = (issue) => resolveIssuePolicy(c, issue);
  // Every code monitoring can raise has a place: a new one is a decision here, not an accident.
  for (const code of Object.keys(TITLES)) assert.ok(KNOWN_CODES.includes(code), `${code} has no place in the policy`);
  assert.deepEqual([of({ domain: 'aws', scope: 'us-west-2', target: 'i-1', code: 'aws_instance_impaired' }).fixing, of({ domain: 'aws', scope: 'us-west-2', target: 'x', code: 'aws_future_signal' })],
    ['on', { key: 'aws', configured: 'observe', effective: 'observe', fixing: 'off', source: 'default:aws' }]);
  // Data transfer out has a row of its own: what was set for instance health or alarms says nothing of it.
  assert.deepEqual(of({ domain: 'aws', scope: 'us-west-2', target: 'egress:testnet', code: 'aws_egress' }), { key: 'aws:egress', configured: 'observe', effective: 'observe', fixing: 'off', source: 'default:aws' });
  // Like mainnet, it never inherits repair: a default that says "repair" reads as "observe" for it, and "mute" as "mute".
  const egressUnder = (aws, targets = {}) => resolveIssuePolicy({ dispatch: 'on', policy: { defaults: { ...policy.defaults, aws }, targets } }, { domain: 'aws', scope: 'us-west-2', target: 'egress:testnet', code: 'aws_egress' });
  assert.deepEqual([egressUnder('repair').effective, egressUnder('repair').fixing, egressUnder('mute').effective, egressUnder('repair', { 'aws:egress': 'repair' }).fixing, egressUnder('observe', { 'aws:egress': 'repair' }).fixing],
    ['observe', 'off', 'mute', 'on', 'on']);
  assert.deepEqual([of({ domain: 'ci', scope: 'runner-a', target: 'r', code: 'runner_offline' }).fixing, of({ domain: 'ci', scope: 'runner-a', target: 'x', code: 'workflow_future_signal' }).source], ['on', 'default:ci']);
  assert.equal(of({ domain: 'website', scope: 'new.example.org', target: '/', code: 'page_future_signal' }).source, 'default:website');
  // What was said of one host or one site by name holds for a code nobody knows yet, when it is stricter.
  const lax = { dispatch: 'on', policy: { ...policy, defaults: { ...policy.defaults, ci: 'repair', website: 'repair' } } };
  assert.deepEqual([resolveIssuePolicy(lax, { domain: 'ci', scope: 'strix-pasta', target: 'x', code: 'workflow_future_signal' }).effective, resolveIssuePolicy(lax, { domain: 'ci', scope: 'runner-a', target: 'x', code: 'workflow_future_signal' }).effective,
    resolveIssuePolicy(lax, { domain: 'website', scope: 'www.dash.org', target: '/', code: 'page_future_signal' }).effective], ['mute', 'repair', 'mute']);
  // A failing job: its repository says repair; the host it ran on, named and stricter, wins.
  const job = (scope) => of({ domain: 'ci', scope, target: 'dashpay/platform/1/r/1', code: 'job_failed', evidence: { repo: 'dashpay/platform', jobName: 'build' } });
  assert.deepEqual([job('runner-a').fixing, job('strix-pasta').effective, job('strix-pasta').source, job('brian-linux').effective], ['on', 'mute', 'ci:host:strix-pasta', 'observe']);
  // The other way round the job's own setting holds: a host to repair does not make its jobs so.
  const strict = { dispatch: 'on', policy: { ...policy, targets: { ...policy.targets, 'ci:job': 'observe', 'ci:host:runner-a': 'repair' } } };
  assert.equal(resolveIssuePolicy(strict, { domain: 'ci', scope: 'runner-a', target: 'dashpay/platform/1/r/1', code: 'job_failed', evidence: { repo: 'dashpay/platform' } }).fixing, 'off');
});

test('the policy route cannot be made to replace, and two words for the switch must agree', (t) => {
  const root = fixture(t);
  updatePolicy(root, { targets: { 'network:testnet': 'mute', 'ci:host:strix-pasta': 'mute' } }, 'latte', now);
  assert.throws(() => updatePolicy(root, { replace: true, targets: { 'network:devnet-x': 'mute' } }, 'latte', now), /unknown field "replace"/);
  assert.deepEqual(Object.keys(loadControl(root).policy.targets).sort(), ['ci:host:strix-pasta', 'network:testnet'], 'nothing was wiped');
  assert.throws(() => updatePolicy(root, { enabled: false, dispatch: 'on' }, 'latte', now), /different things/);
  assert.throws(() => updatePolicy(root, { enabled: true, dispatch: 'off' }, 'latte', now), /different things/);
  assert.equal(updatePolicy(root, { enabled: true, dispatch: 'on' }, 'latte', now).dispatch, 'on');
  // The whole policy at once is the PUT route's doing.
  assert.deepEqual(updatePolicy(root, { targets: { 'network:devnet-x': 'mute' } }, 'latte', now, { replace: true }).policy.targets, { 'network:devnet-x': 'mute' });
});

test('a policy edited by hand with one bad entry: no repair, the valid entries stay, and a save says what it dropped', (t) => {
  const root = fixture(t), file = join(root, 'remediation-control.json');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, seq: 9, dispatch: 'off', master: 'on', clearSeq: 0,
    policy: { defaults: { devnet: 'repair', nope: 'mute' }, targets: { 'network:mainnet': 'mute', 'netwrok:testnet': 'mute', 'ci:host:strix-pasta': 'MUTE', 'network:devnet-x': 'repair' } } }));
  const c = loadControl(root);
  assert.deepEqual([c.seq, c.dispatch, c.damaged], [9, 'off', ['defaults.nope', 'targets.netwrok:testnet', 'targets.ci:host:strix-pasta']]);
  assert.deepEqual(c.policy.targets, { 'network:mainnet': 'mute', 'network:devnet-x': 'repair' });
  assert.equal(resolveIssuePolicy(c, { domain: 'network', scope: 'mainnet', code: 'host_health' }).effective, 'mute', 'the mute that is valid holds');
  assert.equal(resolveIssuePolicy(c, { domain: 'network', scope: 'devnet-x', code: 'host_health' }).fixing, 'off', 'and nothing is repaired');
  // The switch cannot be put on over it; off can.
  assert.throws(() => setDispatch(root, true, 'latte', now), /cannot be read \(defaults\.nope, targets\.netwrok:testnet, targets\.ci:host:strix-pasta\)/);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).policy.targets['netwrok:testnet'], 'mute', 'a refusal writes nothing');
  // Saving the policy keeps what was valid, drops the rest and says so; the switch stays off until it is put on again.
  const savedAgain = updatePolicy(root, { targets: { 'network:testnet': 'mute' } }, 'latte', now);
  assert.deepEqual(savedAgain.dropped, c.damaged);
  assert.deepEqual([savedAgain.dispatch, savedAgain.damaged, savedAgain.policy.defaults.devnet], ['off', undefined, 'repair']);
  assert.deepEqual(savedAgain.policy.targets, { 'network:mainnet': 'mute', 'network:devnet-x': 'repair', 'network:testnet': 'mute' });
  assert.equal(setDispatch(root, true, 'latte', now).dispatch, 'on');
});

test('no route puts the switch on over a policy with entries that cannot be read', (t) => {
  const root = fixture(t), file = join(root, 'remediation-control.json');
  // An override that said "look only", typed with a capital: it never matched, and beside a default of repair.
  const damaged = JSON.stringify({ schemaVersion: 1, seq: 9, dispatch: 'off', master: 'on', clearSeq: 0, policy: { defaults: { network: 'repair' }, targets: { 'network:Testnet': 'observe' } } });
  for (const [how, put] of [['the policy route, enabled', () => updatePolicy(root, { enabled: true }, 'latte', now)], ['the policy route, dispatch', () => updatePolicy(root, { dispatch: 'on' }, 'latte', now)],
    ['the policy route with a change', () => updatePolicy(root, { enabled: true, targets: { 'network:devnet-x': 'mute' } }, 'latte', now)],
    ['a whole new policy', () => updatePolicy(root, { enabled: true, defaults: { network: 'repair' } }, 'latte', now, { replace: true })], ['the switch', () => setDispatch(root, true, 'latte', now)]]) {
    writeFileSync(file, damaged);
    assert.throws(put, /cannot be read \(targets\.network:Testnet\)/, how);
    assert.equal(readFileSync(file, 'utf8'), damaged, `${how}: a refusal writes nothing`);
  }
  // The way through is two steps, and the first says what it dropped: save, then switch on.
  const savedAgain = updatePolicy(root, {}, 'latte', now);
  assert.deepEqual([savedAgain.dispatch, savedAgain.dropped], ['off', ['targets.network:Testnet']]);
  assert.equal(resolveIssuePolicy(savedAgain, { domain: 'network', scope: 'testnet', code: 'host_health' }).fixing, 'off');
  assert.equal(updatePolicy(root, { enabled: true }, 'latte', now).dispatch, 'on');
  // Off is never refused.
  writeFileSync(file, damaged);
  assert.equal(updatePolicy(root, { enabled: false }, 'latte', now).dispatch, 'off');
});

test('what the release before may read counts every mainnet network, not only the one called mainnet', (t) => {
  const root = fixture(t), mainnets = ['mainnet', 'mainnet-two'];
  const all = { defaults: Object.fromEntries(['network', 'devnet', 'ci', 'aws', 'website', 'maintenance'].map((k) => [k, 'repair'])), targets: { 'network:mainnet': 'repair' } };
  // This release would not repair mainnet-two (it inherits no repair): that one must not read "on".
  const one = updatePolicy(root, { enabled: true, ...all }, 'latte', now, { replace: true, mainnets });
  assert.equal(resolveIssuePolicy(one, { domain: 'network', scope: 'mainnet-two', code: 'host_health' }, { mainnets }).fixing, 'off');
  assert.deepEqual([legacyDispatch(one, mainnets), stored(root).dispatch, stored(root).master], ['off', 'off', 'on']);
  const both = updatePolicy(root, { targets: { 'network:mainnet-two': 'repair' } }, 'latte', now, { mainnets });
  assert.deepEqual([legacyDispatch(both, mainnets), stored(root).dispatch, 'master' in stored(root)], ['on', 'on', false]);
  // The switch's own route asks the same.
  updatePolicy(root, { targets: { 'network:mainnet-two': null } }, 'latte', now, { mainnets });
  setDispatch(root, false, 'latte', now, { mainnets });
  assert.deepEqual([setDispatch(root, true, 'latte', now, { mainnets }).dispatch, stored(root).dispatch], ['on', 'off']);
});

test('a failing job on one of our hosts is held to what was set for hosts; one on GitHub is not', () => {
  const policy = (targets) => ({ dispatch: 'on', policy: { defaults: { network: 'observe', devnet: 'observe', ci: 'observe', aws: 'observe', website: 'observe', maintenance: 'observe' }, targets: { 'ci:job': 'repair', ...targets } } });
  const job = (scope) => ({ domain: 'ci', scope, target: 'dashpay/platform/1/r/1', code: 'job_failed', evidence: { repo: 'dashpay/platform', jobName: 'build' } });
  const of = (targets, scope) => { const r = resolveIssuePolicy(policy(targets), job(scope)); return [r.effective, r.source]; };
  // The row for all hosts, set to Observe or Mute, holds a job on any of our hosts to Observe: named or not.
  assert.deepEqual([of({ 'ci:host': 'observe' }, 'brian-linux'), of({ 'ci:host': 'mute' }, 'brian-linux'), of({ 'ci:host': 'mute' }, 'Mac.Studio')], [['observe', 'ci:host'], ['observe', 'ci:host'], ['observe', 'ci:host']]);
  // Not set, or set to Repair, it limits nothing; and a job that ran on GitHub's runners is never held to it.
  assert.deepEqual([of({}, 'brian-linux'), of({ 'ci:host': 'repair' }, 'brian-linux'), of({ 'ci:host': 'mute' }, 'github'), of({ 'ci:host': 'observe' }, 'github')],
    [['repair', 'ci:job'], ['repair', 'ci:job'], ['repair', 'ci:job'], ['repair', 'ci:job']]);
  // A host set by name is what counts for that host: Mute mutes its jobs, Repair lifts the row for all hosts.
  assert.deepEqual([of({ 'ci:host': 'observe', 'ci:host:strix-pasta': 'mute' }, 'strix-pasta'), of({ 'ci:host:brian-linux': 'observe' }, 'brian-linux'), of({ 'ci:host': 'mute', 'ci:host:ubuntu-server-2': 'repair' }, 'ubuntu-server-2')],
    [['mute', 'ci:host:strix-pasta'], ['observe', 'ci:host:brian-linux'], ['repair', 'ci:job']]);
  // It only ever limits: a job set to look only, or muted, stays so on a host to repair.
  assert.deepEqual([of({ 'ci:job': 'observe', 'ci:host': 'repair' }, 'brian-linux')[0], of({ 'ci:job:dashpay/platform': 'mute', 'ci:host': 'observe' }, 'brian-linux')[0]], ['observe', 'mute']);
  // The row for all hosts is about faults of hosts: muted there, a host's own fault is muted.
  assert.equal(resolveIssuePolicy(policy({ 'ci:host': 'mute' }), { domain: 'ci', scope: 'brian-linux', target: 'r', code: 'runner_offline' }).effective, 'mute');
  // A queue is not a host's doing.
  assert.equal(resolveIssuePolicy(policy({ 'ci:queue': 'repair', 'ci:host': 'mute' }), { domain: 'ci', scope: 'github', target: 'dashpay/platform/9', code: 'queue_wait', evidence: { repo: 'dashpay/platform' } }).fixing, 'on');
});

const soak = 'network:testnet:node:hp-masternode-2';
const host = (scope, target, code = 'host_health') => ({ domain: 'network', scope, target, code });

test('one node of a network has a row of its own: it takes away from its network\'s row, adds nothing, and is never set to repair', (t) => {
  const root = fixture(t);
  for (const good of [soak, 'network:devnet-x:node:validators-001', 'network:mainnet:node:i-0eb19958115adb5d0', 'network:testnet:node:seed_1.a']) {
    assert.equal(validTargetKey(good), true, good);
    assert.deepEqual(Object.keys(nodeOf(good)), ['network', 'node'], good);
  }
  assert.deepEqual([nodeOf(soak), nodeOf('network:testnet'), nodeOf('ci:host:runner-a')], [{ network: 'testnet', node: 'hp-masternode-2' }, null, null]);
  // A name nothing carries, a third part, another word for the node: refused, not saved as a row that never matches.
  for (const bad of ['network:testnet:node:', 'network:testnet:node:Hp-Masternode-2', 'network:Testnet:node:hp-masternode-2', 'network:testnet:host:hp-masternode-2', 'network:testnet:node:a:b', 'network:testnet:node:../x', 'network::node:x', `network:testnet:node:${'x'.repeat(64)}`]) {
    assert.equal(validTargetKey(bad), false, bad);
    assert.throws(() => updatePolicy(root, { targets: { [bad]: 'observe' } }, 'latte', now), bad);
  }
  // Repair on such a row would look like a setting and be none.
  assert.throws(() => updatePolicy(root, { targets: { [soak]: 'repair' } }, 'latte', now), /must be one of mute, observe/);
  const c = updatePolicy(root, { enabled: true, targets: { 'network:testnet': 'repair', 'network:mainnet': 'repair', [soak]: 'observe', 'network:testnet:node:masternode-9': 'mute', 'network:mainnet:node:observer': 'observe' } }, 'latte', now);
  const of = (issue, control = c) => resolveIssuePolicy(control, issue, { devnets: ['devnet-x'], mainnets: ['mainnet'] });
  // The node's own fault goes by its row, and says whose it is; its siblings go by the network's, as before.
  assert.deepEqual(of(host('testnet', 'hp-masternode-2')), { key: 'network:testnet', configured: 'observe', effective: 'observe', fixing: 'off', source: soak, node: 'hp-masternode-2' });
  assert.deepEqual(of(host('testnet', 'hp-masternode-3')), { key: 'network:testnet', configured: 'repair', effective: 'repair', fixing: 'on', source: 'network:testnet' });
  assert.deepEqual([of(host('testnet', 'masternode-9')).effective, of(host('testnet', 'masternode-9')).node], ['mute', 'masternode-9']);
  assert.deepEqual([of(host('mainnet', 'observer')).fixing, of(host('mainnet', 'observer')).node, of(host('mainnet', 'insight')).fixing], ['off', 'observer', 'on']);
  // Only a fault that is the node's own: an endpoint, the collector or discovery of that name is the network's.
  for (const code of ['endpoint_failed', 'collector_stale', 'discovery_failed', 'network_future_signal']) assert.deepEqual(of(host('testnet', 'hp-masternode-2', code)), of(host('testnet', 'hp-masternode-3')), code);
  // Another network's node of the same name has no row.
  assert.equal('node' in of(host('devnet-x', 'hp-masternode-2')), false);
  // It only ever takes away. Where the network says no more than the row does, the network's answer stands and the fault is not marked.
  const strict = updatePolicy(root, { targets: { 'network:testnet': 'observe' } }, 'latte', now);
  assert.deepEqual(of(host('testnet', 'hp-masternode-2'), strict), { key: 'network:testnet', configured: 'observe', effective: 'observe', fixing: 'off', source: 'network:testnet' });
  assert.deepEqual([of(host('testnet', 'masternode-9'), strict).effective, of(host('testnet', 'masternode-9'), strict).node], ['mute', 'masternode-9']);
  const muted = updatePolicy(root, { targets: { 'network:testnet': 'mute' } }, 'latte', now);
  assert.deepEqual([of(host('testnet', 'hp-masternode-2'), muted).effective, of(host('testnet', 'hp-masternode-2'), muted).source], ['mute', 'network:testnet']);
  // It holds under a default as under a row, and with the switch off the node is still marked as set apart.
  const byDefault = updatePolicy(root, { defaults: { network: 'repair' }, targets: { 'network:testnet': null } }, 'latte', now);
  assert.deepEqual([of(host('testnet', 'hp-masternode-2'), byDefault).fixing, of(host('testnet', 'hp-masternode-3'), byDefault).source], ['off', 'default:network']);
  assert.deepEqual([of(host('testnet', 'hp-masternode-2'), { ...byDefault, dispatch: 'off' }).node, of(host('testnet', 'hp-masternode-3'), { ...byDefault, dispatch: 'off' }).fixing], ['hp-masternode-2', 'off']);
  // The rows of single nodes, of one network or of all: what a repair has to leave out.
  assert.deepEqual(nodeRows(byDefault.policy, 'testnet'), [{ key: soak, network: 'testnet', node: 'hp-masternode-2', mode: 'observe' }, { key: 'network:testnet:node:masternode-9', network: 'testnet', node: 'masternode-9', mode: 'mute' }]);
  assert.deepEqual([nodeRows(byDefault.policy).map((r) => r.key), nodeRows(byDefault.policy, 'devnet-x'), nodeRows(null), nodeRows(defaultPolicy())], [['network:mainnet:node:observer', soak, 'network:testnet:node:masternode-9'], [], [], []]);
  // "Inherit" clears it, and the node goes by its network again.
  const cleared = updatePolicy(root, { targets: { [soak]: null } }, 'latte', now);
  assert.deepEqual(of(host('testnet', 'hp-masternode-2'), cleared), of(host('testnet', 'hp-masternode-3'), cleared));
  // The release before this one repairs everything it reads "on" for, and knows no such row: it reads "off".
  const all = updatePolicy(root, { enabled: true, ...everything }, 'latte', now, { replace: true });
  assert.equal(previousReads(root), 'on');
  const one = updatePolicy(root, { targets: { [soak]: 'observe' } }, 'latte', now);
  assert.deepEqual([all.dispatch, one.dispatch, previousReads(root), stored(root).master, legacyDispatch(one)], ['on', 'on', 'off', 'on', 'off']);
  // A file edited by hand that says repair for a node: an entry that cannot be read, so nothing is repaired until it is saved again.
  writeFileSync(join(root, 'remediation-control.json'), JSON.stringify({ ...stored(root), policy: { ...stored(root).policy, targets: { ...stored(root).policy.targets, [soak]: 'repair' } } }));
  assert.deepEqual([loadControl(root).damaged, loadControl(root).dispatch], [[`targets.${soak}`], 'off']);
});

test('the row of a node can have an end time: from then on it is not in force, and nothing has to run for that', (t) => {
  const root = fixture(t), day = 24 * 3600_000, end = new Date(now + 7 * day).toISOString();
  const policy = () => stored(root).policy;
  const fixing = (at, target = 'hp-masternode-2') => resolveIssuePolicy(loadControl(root, at), host('testnet', target)).fixing;
  const set = updatePolicy(root, { enabled: true, targets: { 'network:testnet': 'repair', [soak]: 'observe' }, until: { [soak]: end } }, 'latte', now);
  assert.deepEqual([set.policy.until, policy().until, set.expired], [{ [soak]: end }, { [soak]: end }, undefined]);
  assert.deepEqual(nodeRows(set.policy), [{ key: soak, network: 'testnet', node: 'hp-masternode-2', mode: 'observe', until: end }]);
  // In force until that moment, and not from it on: read when the file is read, as a known entry's date is.
  assert.deepEqual([fixing(now), fixing(now + 7 * day - 1), fixing(now + 7 * day), fixing(now + 30 * day), fixing(now + 30 * day, 'hp-masternode-3')], ['off', 'off', 'on', 'on', 'on']);
  const after = loadControl(root, now + 7 * day);
  assert.deepEqual([after.expired, after.policy.targets, 'until' in after.policy, after.dispatch, after.damaged], [[soak], { 'network:testnet': 'repair' }, false, 'on', undefined]);
  assert.equal(policy().targets[soak], 'observe', 'reading writes nothing: the row is in the file until the next change');
  // The mode is changed: the end time stays. Another node's row beside it has none.
  const mute = updatePolicy(root, { targets: { [soak]: 'mute', 'network:testnet:node:seed-1': 'observe' } }, 'latte', now + day);
  assert.deepEqual([mute.policy.targets[soak], mute.policy.until], ['mute', { [soak]: end }]);
  // Moved, taken away with null, and gone with the row.
  const later = new Date(now + 20 * day).toISOString();
  assert.deepEqual(updatePolicy(root, { until: { [soak]: later } }, 'latte', now + day).policy.until, { [soak]: later });
  const open = updatePolicy(root, { until: { [soak]: null } }, 'latte', now + day);
  assert.deepEqual(['until' in open.policy, 'until' in policy(), open.policy.targets[soak]], [false, false, 'mute']);
  updatePolicy(root, { until: { [soak]: later } }, 'latte', now + day);
  assert.equal('until' in updatePolicy(root, { targets: { [soak]: null } }, 'latte', now + day).policy, false);
  // Refused: a time that is past or more than a year off, no time at all, a row that is no node's, a node with no row.
  for (const [body, why] of [[{ until: { 'network:testnet:node:seed-1': new Date(now + day).toISOString() } }, /within the next year/], [{ until: { 'network:testnet:node:seed-1': new Date(now + 2 * day + 367 * day).toISOString() } }, /within the next year/],
    [{ until: { 'network:testnet': later } }, /for the row of a node/], [{ until: { [soak]: later } }, /has no row/], [{ until: [later] }, /must be an object/],
    // A time is ISO 8601 with its zone written out. Without one it would be read in the server's own zone; a year, a date,
    // a date in words, a number, a day its month does not have and an offset without its colon are refused, with the form to use.
    ...['2027-01-02T12:00', '2027-01-02T12:00:00', 'Jan 2 2027', '2 January 2027 12:00 UTC', '2027', '2027-01-02', '2027-01-02 12:00:00Z', '2027-02-30T12:00:00Z', '2027-01-02T12:00:00+0300', '2027-01-02T12:00:00z', ' 2027-01-02T12:00:00Z', 'next week', now + 5 * day]
      .map((loose) => [{ until: { 'network:testnet:node:seed-1': loose } }, /must be a time written with its zone, as 2027-01-02T12:00:00Z or 2027-01-02T15:00:00\+03:00/])]) {
    const before = readFileSync(join(root, 'remediation-control.json'), 'utf8');
    assert.throws(() => updatePolicy(root, body, 'latte', now + 2 * day), why, JSON.stringify(body));
    assert.equal(readFileSync(join(root, 'remediation-control.json'), 'utf8'), before, 'a refusal writes nothing');
  }
  // Taken: `Z` or an offset, with or without seconds; kept as the same moment in UTC.
  for (const [zoned, moment] of [['2027-01-02T12:00:00Z', '2027-01-02T12:00:00.000Z'], ['2027-01-02T15:00:00+03:00', '2027-01-02T12:00:00.000Z'], ['2027-01-02T12:00Z', '2027-01-02T12:00:00.000Z'],
    ['2027-01-02T07:00:00.250-05:00', '2027-01-02T12:00:00.250Z']])
    assert.equal(updatePolicy(root, { until: { 'network:testnet:node:seed-1': zoned } }, 'latte', now + 2 * day).policy.until['network:testnet:node:seed-1'], moment, zoned);
  updatePolicy(root, { until: { 'network:testnet:node:seed-1': null } }, 'latte', now + 2 * day);
  // A row set together with its end time; the whole policy sent anew (PUT) keeps only the end times it names.
  const both = updatePolicy(root, { targets: { [soak]: 'observe' }, until: { [soak]: later, 'network:testnet:node:seed-1': later } }, 'latte', now + 2 * day);
  assert.deepEqual(both.policy.until, { [soak]: later, 'network:testnet:node:seed-1': later });
  const put = updatePolicy(root, { targets: { 'network:testnet': 'repair', [soak]: 'observe', 'network:testnet:node:seed-1': 'mute' }, until: { [soak]: later } }, 'latte', now + 2 * day, { replace: true });
  assert.deepEqual([put.policy.until, put.policy.targets['network:testnet:node:seed-1']], [{ [soak]: later }, 'mute']);
  // The next change after the end leaves the ended row out of the file, whatever it is about.
  const off = setDispatch(root, false, 'latte', now + 21 * day);
  assert.deepEqual([off.policy.targets, 'until' in off.policy, off.expired, policy().targets], [{ 'network:testnet': 'repair', 'network:testnet:node:seed-1': 'mute' }, false, undefined, { 'network:testnet': 'repair', 'network:testnet:node:seed-1': 'mute' }]);
  // An end time in a file edited by hand that names no row of a node, is no time, or is a time without its zone: an entry that cannot be read.
  writeFileSync(join(root, 'remediation-control.json'), JSON.stringify({ ...stored(root), master: 'on', policy: { targets: { 'network:testnet': 'repair', [soak]: 'observe', 'network:testnet:node:seed-1': 'mute' },
    until: { [soak]: 'soon', 'network:testnet': later, 'network:testnet:node:seed-9': later, 'network:testnet:node:seed-1': '2027-01-02T12:00' } } }));
  const hand = loadControl(root, now);
  assert.deepEqual([hand.damaged, hand.dispatch, hand.policy.targets[soak], 'until' in hand.policy], [[`until.${soak}`, 'until.network:testnet', 'until.network:testnet:node:seed-9', 'until.network:testnet:node:seed-1'], 'off', 'observe', false]);
});

test('the row of a node is set only for a node the console knows; one that is in the policy already stays, and the file is read by form alone', (t) => {
  const root = fixture(t);
  // What the console knows at the moment of the write: the nodes of a network, or null for no such network.
  const have = { testnet: ['hp-masternode-1', 'hp-masternode-2', 'hp-masternode-20', 'seed-1'], 'devnet-new': [] };
  const asked = [], nodes = (network) => { asked.push(network); return have[network] ?? null; };
  const set = (body, more = {}) => updatePolicy(root, body, 'latte', now, { nodes, ...more });
  // A name that is one character off would set nothing apart and still hold the whole network back from today's worker.
  for (const [key, why] of [['network:testnet:node:hp-masternode-02', /the console knows no node hp-masternode-02 on testnet \(of its 4, the names closest to it: hp-masternode-2, hp-masternode-1, hp-masternode-20\)/],
    ['network:nosuch:node:x', /the console has no network nosuch/], ['network:devnet-new:node:validators-001', /knows no node validators-001 on devnet-new \(it knows none of its nodes at the moment\)/]]) {
    for (const body of [{ targets: { 'network:testnet': 'repair', [key]: 'observe' } }, { targets: { [key]: 'mute' }, until: { [key]: '2027-01-02T12:00:00Z' } }]) {
      assert.throws(() => set(body), why, key);
      assert.throws(() => set(body, { replace: true }), why, `${key}, the whole policy`);
    }
  }
  assert.throws(() => readFileSync(join(root, 'remediation-control.json')), 'nothing was written');
  // A node that is there: taken, and only node rows are asked about.
  asked.length = 0;
  const c = set({ enabled: true, targets: { 'network:testnet': 'repair', 'network:devnet-gone': 'observe', [soak]: 'observe' } });
  assert.deepEqual([c.policy.targets[soak], asked], ['observe', ['testnet']]);
  // The node goes away later. Its row stays in the policy: other rows change beside it, its end time can be set and it can be cleared;
  // the policy sent back whole (PUT) with the row as it is, is not refused over it.
  have.testnet = ['hp-masternode-1', 'seed-1'];
  assert.equal(set({ targets: { 'network:mainnet': 'observe' } }).policy.targets[soak], 'observe');
  assert.equal(set({ until: { [soak]: '2027-01-02T12:00:00Z' } }).policy.until[soak], '2027-01-02T12:00:00.000Z');
  assert.equal(set({ targets: { 'network:testnet': 'repair', [soak]: 'observe' } }, { replace: true }).policy.targets[soak], 'observe');
  // Set to something else it is a new setting, for a node that is not there.
  assert.throws(() => set({ targets: { [soak]: 'mute' } }), /knows no node hp-masternode-2 on testnet/);
  assert.equal(Object.hasOwn(set({ targets: { [soak]: null } }).policy.targets, soak), false);
  assert.throws(() => set({ targets: { [soak]: 'observe' } }), /knows no node hp-masternode-2 on testnet/);
  // The file is read by its form, whatever the console knows that moment: a row there for a node that is not known is no
  // entry that cannot be read, and the switch stays as it is. (Triage says of such a row that it names no node.)
  writeFileSync(join(root, 'remediation-control.json'), JSON.stringify({ ...stored(root), policy: { targets: { 'network:testnet': 'repair', 'network:testnet:node:hp-masternode-02': 'observe' } } }));
  const hand = loadControl(root, now);
  assert.deepEqual([hand.damaged, hand.dispatch, hand.policy.targets['network:testnet:node:hp-masternode-02']], [undefined, 'on', 'observe']);
  // Without a list to hold it against (no `nodes`), a write goes by form too, as before.
  assert.equal(updatePolicy(root, { targets: { 'network:testnet:node:anything': 'observe' } }, 'latte', now).policy.targets['network:testnet:node:anything'], 'observe');
});
