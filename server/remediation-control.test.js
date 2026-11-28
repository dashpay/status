import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaultPolicy, loadControl, resolveIssuePolicy, setDispatch, updatePolicy, validTargetKey } from './remediation-control.js';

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
  for (const good of ['network:mainnet', 'network:testnet', 'network:devnet-humid', 'ci:host', 'ci:host:ubuntu-server-2', 'ci:queue', 'ci:queue:dashpay/platform', 'ci:job', 'ci:job:dashpay/dash', 'aws:alarm', 'aws:alarm:testnet-hp-13-disk', 'aws:health', 'aws:idle', 'aws:monitor', 'website:pages', 'website:monitor', 'website:www.dash.org', 'maintenance:platform', 'maintenance:core', 'maintenance:tenderdash']) {
    assert.equal(validTargetKey(good), true, good);
  }
  for (const bad of ['', 'network:', 'network:../etc', 'ci:queue:dashpay/..', 'ci:job:only', 'aws:unknown', 'aws:alarm:*', 'website:https://dash.org', 'maintenance:other']) {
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
