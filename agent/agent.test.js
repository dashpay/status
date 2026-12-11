import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify } from './discover.js';
import { createOps, manifestFor, operationBudget, validateRequest } from './ops.js';
import { gatewayPublicPort } from './collector.js';
import { DEFAULT_SETTINGS, mergeDevnets } from '../shared/settings.js';
import { legacyNetwork } from './fixtures/legacy-network.js';

const settings = structuredClone(DEFAULT_SETTINGS);
settings.networks.push(structuredClone(legacyNetwork));
const testnet = settings.networks[0];

test('classify maps EC2 Name tags to roles, including suffixed restores and dh- hosts', () => {
  assert.deepEqual(classify('testnet', 'dn-testnet-hp-masternode-1-restore-test-2').name, 'hp-masternode-1');
  assert.equal(classify('testnet', 'dn-testnet-hp-masternode-1').role, 'validator');
  assert.equal(classify('testnet', 'dn-testnet-seed-2').role, 'seed');
  assert.equal(classify('testnet', 'dn-testnet-dashd-wallet-1').name, 'wallet-1');
  assert.equal(classify('testnet', 'dh-testnet-mixer-2').role, 'mixer');
  assert.equal(classify('testnet', 'dn-devnet-moutai-seed-1'), null);
  assert.equal(classify('devnet-moutai', 'dn-devnet-moutai-quorum-list-server-1').role, 'quorums');
  assert.equal(classify('testnet', 'testnet-platform-donor27-restore-20260726'), null);
});

test('gateway public port comes from the dashmate envoy binding', () => {
  assert.equal(gatewayPublicPort({ containers: [{ repo: 'dashpay/envoy', running: true, ports: ['10.0.0.1:9090->9090/tcp', '0.0.0.0:1443->10000/tcp'] }] }), 1443);
  assert.equal(gatewayPublicPort({ containers: [] }), null);
});

const host = (name, role, containers, extra = {}) => ({
  name, role, instanceId: `i-${String(name.length).padStart(17, '0')}${name.slice(-1)}`.slice(0, 19), publicIp: `192.0.2.${name.length}`, arch: 'arm64',
  state: 'running', tagged: true, probe: { ok: true, data: { containers: containers.map(([n, repo, running = true]) => ({ name: n, repo, running })) } }, ...extra,
});

test('manifest includes both seeds and maps dashmate containers; web/wallet are monitored only', () => {
  const state = { hosts: [
    host('hp-masternode-1', 'validator', [['dashmate_testnet-core-1', 'dashpay/dashd'], ['dashmate_testnet-drive_abci-1', 'dashpay/drive'], ['dashmate_testnet-drive_tenderdash-1', 'dashpay/tenderdash'], ['dashmate_testnet-rs_dapi-1', 'dashpay/rs-dapi'], ['dashmate_testnet-gateway-1', 'dashpay/envoy'], ['dashmate_testnet-dashmate_helper-1', 'dashpay/dashmate-helper'], ['old_helper', 'dashpay/dashmate-helper', false]]),
    host('seed-1', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']]),
    host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']]),
    host('masternode-1', 'masternode', [['dashd', 'dashpay/dashd']]),
    host('web-1', 'web', [['insight', 'dashpay/insight']]),
    host('masternode-2', 'masternode', [['dashd', 'dashpay/dashd']], { tagged: false }),
  ] };
  const { manifest, excluded } = manifestFor(settings, testnet, state);
  assert.deepEqual(manifest.targets.map((t) => t.name), ['hp-masternode-1', 'seed-1', 'seed-2', 'masternode-1']);
  assert.equal(manifest.targets[0].containers.helper, 'dashmate_testnet-dashmate_helper-1');
  assert.deepEqual(manifest.targets[1].containers, { core: 'dashd', tenderdash: 'tenderdash' });
  assert.deepEqual(excluded, [{ name: 'masternode-2', reason: 'missing DashNetwork tag' }]);
  assert.equal(manifest.chainType, 'testnet');
});

test('requests are validated against the network and component repositories', () => {
  const id = '6c8139ad-e92f-40da-943d-1e001efaccb5';
  assert.ok(validateRequest(settings, { id, network: 'testnet', action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' } }));
  assert.throws(() => validateRequest(settings, { id, network: 'testnet', action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'evil/tenderdash:1' } }), /tenderdash: image must be/);
  const withMainnet = { ...settings, networks: [...settings.networks, { name: 'mainnet', displayName: 'Mainnet', tag: 'mainnet-support', chainType: 'mainnet', coreNetwork: 'main', p2pPort: 9999, public: true, deployable: false, showBalances: false, endpoints: [], observationWindow: '4m', operationTimeout: '110m' }] };
  assert.throws(() => validateRequest(withMainnet, { id, network: 'mainnet', action: 'doctor', nodes: ['seed-1'] }), /not deployable/);
  assert.throws(() => validateRequest(settings, { id, network: 'testnet', action: 'deploy', nodes: ['seed-1'], components: ['core'], images: { core: 'dashpay/dashd:23' } }), /only upgrades/);
  assert.throws(() => validateRequest(settings, { id, network: 'testnet', action: 'rm', nodes: ['x'] }), /unsupported/);
});

// Fake dashnet: writes the --out artifact each command would produce.
function fakeDashnet(calls, journal = { missing: true }) {
  return (binary, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => {};
    calls.push(args);
    const out = args[args.indexOf('--out') + 1];
    setImmediate(() => {
      const cmd = args[0];
      if (cmd === 'managed-operation') {
        if (journal.spawnError) { child.emit('error', new Error(journal.spawnError)); child.emit('close', -2); return; }
        if (journal.missing) child.stderr.emit('data', 'dashnet: operation not found\n');
        else if (journal.error) child.stderr.emit('data', journal.error + '\n');
        else if (!journal.noOutput) writeFileSync(out, JSON.stringify(journal.record ? { record: journal.record } : journal));
        child.emit('close', journal.missing || journal.error ? 1 : 0);
        return;
      }
      if (cmd === 'managed-import') writeFileSync(out, JSON.stringify({ id: 'a'.repeat(64), nodes: { 'seed-2': { components: { tenderdash: { image: 'dashpay/tenderdash:1.8.1', digests: ['dashpay/tenderdash@sha256:' + 'b'.repeat(64)] } } } } }));
      if (cmd === 'managed-enroll') { child.stderr.emit('data', 'runner: ' + 'c'.repeat(32) + '\nenrolled seed-2; services unchanged\n'); writeFileSync(out, '{}'); }
      if (cmd === 'managed-plan') writeFileSync(out, JSON.stringify({ id: 'd'.repeat(64), operation: 'upgrade', images: { 'seed-2': { tenderdash: 'index.docker.io/dashpay/tenderdash@sha256:' + 'e'.repeat(64) } } }));
      if (cmd === 'managed-upgrade') {
        child.stderr.emit('data', 'managed-staging\nmanaged target seed-2 applying\nmanaged-applying\nmanaged target seed-2 starting: Core starting (Loading block index)\n');
        // The node is starting until the next lines: long enough to be observed.
        setTimeout(() => { child.stderr.emit('data', 'managed target seed-2 ready\nmanaged-verifying\nmanaged target seed-2 applied\nmanaged-verifying\n'); child.emit('close', 0); }, 150);
        return;
      }
      child.emit('close', 0);
    });
    return child;
  };
}

async function prepareWithJournal(journal, options) {
  const root = mkdtempSync(join(tmpdir(), 'ops-journal-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const calls = [];
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => 'x\n', pins: new Proxy({}, { get: () => ({ type: 'ssh-ed25519', key: 'k' }) }) }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet(calls, journal) });
  mkdirSync(dirs.state, { recursive: true });
  writeFileSync(join(dirs.state, 'testnet.json'), JSON.stringify({ hosts: [host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']])] }));
  const id = '6c8139ad-e92f-40da-943d-1e001efaccb5', actor = { id: 9920871, login: 'ktechmidas' };
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'upgrade', options, nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' }, actor }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  const until = async (statuses) => {
    for (let i = 0; i < 200; i++) { ops.tick(); if (statuses.includes(read().status)) return read(); await new Promise((r) => setTimeout(r, 5)); }
    throw new Error(`operation did not settle: ${read().status}`);
  };
  await until(['review', 'failed']);
  return { dirs, id, actor, calls, read, until };
}

test('requested concurrency reaches managed planner and ignored options cannot auto-run', async () => {
  const { read, calls } = await prepareWithJournal({ record: { phase: 'enrolled', enrolled: { 'seed-2': true } } }, { concurrency: 3, pauseMining: false, autoRun: true });
  const args = calls.find((a) => a[0] === 'managed-plan');
  assert.equal(args[args.indexOf('--concurrency') + 1], '3');
  // This old-executor fixture returns no rollout policy: fail before confirmation.
  assert.equal(read().status, 'failed');
  assert.match(read().error, /rollout|concurrency/);
  assert.ok(!calls.some((a) => a[0] === 'managed-upgrade'));
});

test('journal failures stop before enrollment/planning and retain an actionable error', async (t) => {
  for (const journal of [
    { error: 'dashnet: unenrolled target in operation' },
    { error: 'dashnet: AccessDeniedException: table not found' },
    { error: 'dashnet: operation not found\nextra failure' },
    { spawnError: 'spawn dashnet ENOENT' },
    { noOutput: true },
    { record: { enrolled: [] } },
  ]) await t.test(JSON.stringify(journal), async () => {
    const { read, calls, dirs, id } = await prepareWithJournal(journal);
    const r = read();
    assert.equal(r.status, 'failed');
    assert.match(r.error, /Cannot read management journal:/);
    if (journal.error) assert.ok(r.error.includes(journal.error.split('\n').at(-1)));
    assert.equal(r.steps.at(-1).name, 'Read management journal');
    assert.equal(r.steps.at(-1).status, 'failed');
    assert.ok(!calls.some((a) => ['managed-enroll', 'managed-plan', 'managed-upgrade', 'managed-unlock'].includes(a[0])));
    assert.ok(!readdirSync(join(dirs.work, id, '1')).some((f) => f.startsWith('journal-')), 'temporary journal result cleaned up');
  });
});

test('successful journal reads reuse the exact instance enrollment', async () => {
  const instanceId = host('seed-2', 'seed', []).instanceId;
  const { read, calls } = await prepareWithJournal({ record: { phase: 'enrolled', enrolled: { 'seed-2': true }, instances: { 'seed-2': instanceId } } });
  assert.equal(read().status, 'review');
  assert.ok(calls.some((a) => a[0] === 'managed-plan'));
  assert.ok(!calls.some((a) => a[0] === 'managed-enroll'));
});

test('a replacement instance still needs explicit enrollment', async () => {
  const { read, calls } = await prepareWithJournal({ record: { phase: 'enrolled', enrolled: { 'seed-2': true }, instances: { 'seed-2': 'i-old' } } });
  assert.equal(read().status, 'review');
  assert.ok(calls.some((a) => a[0] === 'managed-enroll'));
});

test('a journal failure after confirmation stops before unlock or upgrade', async () => {
  const journal = { record: { phase: 'enrolled', enrolled: { 'seed-2': true } } };
  const { dirs, id, actor, read, until, calls } = await prepareWithJournal(journal);
  const r = read();
  assert.equal(r.status, 'review');
  journal.error = 'dashnet: journal revision mismatch';
  writeFileSync(join(dirs.requests, `${id}.confirm.json`), JSON.stringify({ type: 'confirm', id, network: 'testnet', planId: r.review.planId, actor }));
  const failed = await until(['failed']);
  assert.match(failed.error, /journal revision mismatch/);
  assert.ok(!calls.some((a) => ['managed-unlock', 'managed-upgrade'].includes(a[0])));
});

test('operation lifecycle: request -> enroll -> plan -> review -> confirm -> upgrade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const calls = [];
  const s = structuredClone(settings);
  const ops = createOps({ settings: () => s, dirs, key: { path: '/key' }, pool: { knownHosts: () => 'x\n', pins: new Proxy({}, { get: () => ({ type: 'ssh-ed25519', key: 'k' }) }) }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet(calls) });
  mkdirSync(dirs.state, { recursive: true });
  writeFileSync(join(dirs.state, 'testnet.json'), JSON.stringify({ hosts: [host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']])] }));
  const id = '6c8139ad-e92f-40da-943d-1e001efaccb5';
  const actor = { id: 9920871, login: 'ktechmidas' };
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' }, actor }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  const until = async (status) => { for (let i = 0; i < 200; i++) { ops.tick(); if (read().status === status) return read(); await new Promise((r) => setTimeout(r, 5)); } throw new Error(`never reached ${status}: ${read().status} ${read().error}`); };
  let r = await until('review');
  assert.equal(r.review.changes.length, 1);
  assert.equal(r.review.changes[0].from, 'dashpay/tenderdash:1.8.1');
  assert.deepEqual(JSON.parse(readFileSync(join(dirs.work, id, '1', 'images.json'), 'utf8')), { tenderdash: 'docker.io/dashpay/tenderdash:1.8.2' });
  assert.ok(calls.some((a) => a[0] === 'managed-enroll' && a.includes('seed-2')));
  // A confirmation for a different plan is ignored.
  writeFileSync(join(dirs.requests, `${id}.confirm-a.json`), JSON.stringify({ type: 'confirm', id, network: 'testnet', planId: 'f'.repeat(64), actor }));
  ops.tick();
  assert.equal(read().status, 'review');
  writeFileSync(join(dirs.requests, `${id}.confirm-b.json`), JSON.stringify({ type: 'confirm', id, network: 'testnet', planId: r.review.planId, actor }));
  for (let i = 0; i < 100 && !read().progress?.starting; i++) { ops.tick(); await new Promise((res) => setTimeout(res, 5)); }
  assert.equal(read().progress.starting, 'seed-2: Core starting (Loading block index)');
  assert.equal(read().progress.phase, 'node-startup');
  r = await until('succeeded');
  assert.deepEqual(r.progress.completed, ['seed-2']);
  const upgrade = calls.find((a) => a[0] === 'managed-upgrade');
  assert.ok(upgrade.includes('d'.repeat(64)) && upgrade.includes('4m') && upgrade.includes('110m'));
  assert.ok(readFileSync(join(dirs.ops, `${id}.log`), 'utf8').includes('managed target seed-2 applied'));
  assert.ok(readFileSync(join(dirs.ops, `${id}.log`), 'utf8').includes('managed target seed-2 starting: Core starting (Loading block index)'));
  assert.equal(r.progress.starting, undefined);
  assert.equal(readdirSync(dirs.requests).length, 0);
});

test('every step of an operation, the journal reads included, runs the binary it was planned with', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-pin-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const image = join(root, 'image-dashnet');
  writeFileSync(image, 'planned-with', { mode: 0o755 });
  const used = [], fake = fakeDashnet([]);
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => 'x\n', pins: new Proxy({}, { get: () => ({ type: 'ssh-ed25519', key: 'k' }) }) }, binary: image, log: () => {},
    spawnImpl: (bin, args, options) => { used.push([args[0], bin]); return fake(bin, args, options); } });
  mkdirSync(dirs.state, { recursive: true });
  writeFileSync(join(dirs.state, 'testnet.json'), JSON.stringify({ hosts: [host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']])] }));
  const id = '5c8139ad-e92f-40da-943d-1e001efaccb5', actor = { id: 9920871, login: 'ktechmidas' };
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' }, actor }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  const until = async (status) => { for (let i = 0; i < 200; i++) { ops.tick(); if (read().status === status) return read(); await new Promise((r) => setTimeout(r, 5)); } throw new Error(`never reached ${status}: ${read().status} ${read().error}`); };
  const r = await until('review');
  // The agent image is replaced between review and confirmation.
  writeFileSync(image, 'a-later-image', { mode: 0o755 });
  writeFileSync(join(dirs.requests, `${id}.confirm.json`), JSON.stringify({ type: 'confirm', id, network: 'testnet', planId: r.review.planId, actor }));
  await until('succeeded');
  const pinned = join(dirs.work, id, '1', 'dashnet');
  assert.equal(readFileSync(pinned, 'utf8'), 'planned-with');
  assert.equal(used.filter(([cmd]) => cmd === 'managed-operation').length, 2, 'the journal is read when planning and again when executing');
  assert.ok(used.some(([cmd]) => cmd === 'managed-upgrade'));
  for (const [cmd, bin] of used) assert.equal(bin, pinned, `${cmd} ran ${bin}`);
});

test('run as soon as ready: the prepared plan is confirmed automatically and executed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const calls = [];
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => 'x\n', pins: new Proxy({}, { get: () => ({ type: 'ssh-ed25519', key: 'k' }) }) }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet(calls) });
  mkdirSync(dirs.state, { recursive: true });
  writeFileSync(join(dirs.state, 'testnet.json'), JSON.stringify({ hosts: [host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']])] }));
  const id = '8c8139ad-e92f-40da-943d-1e001efaccb5';
  const actor = { id: 9920871, login: 'ktechmidas' };
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' }, options: { autoRun: true }, actor }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  for (let i = 0; i < 300; i++) { ops.tick(); if (existsSync(join(dirs.ops, `${id}.json`)) && ['succeeded', 'failed'].includes(read().status)) break; await new Promise((r) => setTimeout(r, 5)); }
  const r = read();
  assert.equal(r.status, 'succeeded', r.error);
  assert.ok(r.autoConfirmed && r.confirmedBy.login === 'ktechmidas' && r.review.planId, 'plan kept and confirmed on the requester\'s behalf');
  assert.ok(calls.some((a) => a[0] === 'managed-upgrade'));
  assert.match(readFileSync(join(dirs.ops, `${id}.log`), 'utf8'), /confirmed automatically/);
});

test('requests from non-operators are dropped', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet([]) });
  const id = '7c8139ad-e92f-40da-943d-1e001efaccb5';
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'doctor', nodes: ['seed-1'], actor: { id: 1, login: 'mallory' } }));
  ops.tick();
  assert.equal(existsSync(join(dirs.ops, `${id}.json`)), false);
});

test('a request made through an API token records the token; access is still the account', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet([]) });
  const read = (id) => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  const a = '7c8139ad-e92f-40da-943d-1e001efaccb6', b = '7c8139ad-e92f-40da-943d-1e001efaccb7', c = '7c8139ad-e92f-40da-943d-1e001efaccb8';
  const request = (id, network, actor) => writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network, action: 'doctor', nodes: ['seed-1'], actor }));
  request(a, 'testnet', { id: 9920871, login: 'ktechmidas', token: '0a1b2c3d', grant: { role: 'admin', networks: ['*'] } });
  // A grant in a request file is never honoured: an unknown account stays unknown.
  request(c, 'testnet', { id: 1, login: 'mallory', token: '0a1b2c3d', grant: { role: 'admin', networks: ['*'] } });
  ops.tick();
  assert.deepEqual(read(a).actor, { id: 9920871, login: 'ktechmidas', token: '0a1b2c3d' });
  assert.match(readFileSync(join(dirs.ops, `${a}.log`), 'utf8'), /requested by ktechmidas \(API token 0a1b2c3d\): doctor/);
  assert.equal(existsSync(join(dirs.ops, `${c}.json`)), false);
  // Anything that is not a token id is dropped from the record.
  const root2 = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs2 = { data: root2, private: join(root2, 'private'), requests: join(root2, 'req'), ops: join(root2, 'ops'), work: join(root2, 'work'), state: join(root2, 'state') };
  const ops2 = createOps({ settings: () => settings, dirs: dirs2, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet([]) });
  writeFileSync(join(dirs2.requests, `${b}.json`), JSON.stringify({ type: 'create', id: b, network: 'testnet', action: 'doctor', nodes: ['seed-1'], actor: { id: 9920871, login: 'ktechmidas', token: '../../etc' } }));
  ops2.tick();
  assert.deepEqual(JSON.parse(readFileSync(join(dirs2.ops, `${b}.json`), 'utf8')).actor, { id: 9920871, login: 'ktechmidas' });
});

test('devnet requests: admin-only fields, permanent names, placement from settings', async () => {
  const { validateDevnetRequest, networkYaml, estimate } = await import('./devnets.js');
  const s = structuredClone(settings);
  const q = { id: '6c8139ad-e92f-40da-943d-1e001efaccb5', network: 'devnet-bonsai', action: 'create-devnet', devnet: { validators: 15 } };
  const d = validateDevnetRequest(s, q, {});
  assert.equal(d.validators, 15);
  assert.equal(d.subnetId, s.devnets.subnetId);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { subnetId: 'subnet-evil' } }, {}), /not settable/);
  assert.throws(() => validateDevnetRequest(s, { ...q, network: 'devnet-moutai' }, {}), /already exists/);
  assert.equal(validateDevnetRequest(s, q, { 'devnet-bonsai': { status: 'deleted' } }).validators, 15, 'a deleted devnet releases its name');
  for (const status of ['creating', 'services', 'ready', 'failed', 'deleting']) assert.throws(() => validateDevnetRequest(s, q, { 'devnet-bonsai': { status } }), /already exists/);
  assert.throws(() => validateDevnetRequest(s, { ...q, network: 'bonsai' }, {}), /devnet-<name>/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { validators: 7 } }, {}), /13..25/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { images: { drive: 'evil/drive:1' } } }, {}), /images.drive/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { services: { faucetAmount: '1\nDASH_RPC_HOST=evil' } } }, {}), /faucetAmount/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { services: { quorumServer: 'evil/image:1' } } }, {}), /quorumServer/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { services: { explorerVersion: '--orphan=x' } } }, {}), /explorerVersion/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { services: { dnsZoneId: 'Z1' } } }, {}), /not settable/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { displayName: '<script>' } }, {}), /display name/);
  assert.equal(validateDevnetRequest(s, { ...q, devnet: { services: { faucetAmount: 25 } } }, {}).services.faucetAmount, 25);
  const yaml = networkYaml(s, 'devnet-bonsai', d, { arm64: 'ami-1', amd64: 'ami-2' });
  assert.match(yaml, /name: devnet-bonsai/);
  assert.match(yaml, /count: 15/);
  assert.match(yaml, /ipamPoolId: ipam-pool-/);
  assert.match(yaml, /drive: docker.io\/dashpay\/drive:/);
  assert.match(yaml, /acme: docker.io\/goacme\/lego:v5/, 'ACME client for trusted gateway certificates');
  assert.doesNotMatch(networkYaml(s, 'devnet-bonsai', { ...d, images: { ...d.images, acme: '' } }, { arm64: 'ami-1', amd64: 'ami-2' }), /acme:/);
  assert.throws(() => validateDevnetRequest(s, { ...q, devnet: { images: { acme: 'evil/lego:1' } } }, {}), /images.acme/);
  assert.ok(estimate(d).hourly > 0.5);
  assert.throws(() => validateRequest(s, { id: q.id, network: 'devnet-bonsai', action: 'delete-devnet', confirmName: 'devnet-bonsai' }, {}), /only devnets created/);
  assert.throws(() => validateRequest(s, { id: q.id, network: 'devnet-bonsai', action: 'delete-devnet', confirmName: 'nope' }, { 'devnet-bonsai': { status: 'ready' } }), /type devnet-bonsai/);
});

test('discovery classifies dash-network-go instances by tag', async () => {
  const { createDiscovery } = await import('./discover.js');
  const tags = (o) => Object.entries(o).map(([Key, Value]) => ({ Key, Value }));
  const client = { send: async () => ({ Reservations: [{ Instances: [
    { InstanceId: 'i-01', State: { Name: 'running' }, Architecture: 'arm64', PublicIpAddress: '68.67.122.90', Tags: tags({ Name: 'devnet-bonsai-validators-001', DashNetwork: 'devnet-bonsai', 'dashnet:managed-by': 'dash-network-go', 'dashnet:network': 'devnet-bonsai', 'dashnet:role': 'validator', 'dashnet:node': 'validators-001' }) },
    { InstanceId: 'i-02', State: { Name: 'running' }, Architecture: 'x86_64', PublicIpAddress: '68.67.122.91', Tags: tags({ Name: 'devnet-bonsai-wallet-001', DashNetwork: 'devnet-bonsai', 'dashnet:managed-by': 'dash-network-go', 'dashnet:network': 'devnet-bonsai', 'dashnet:role': 'wallet', 'dashnet:node': 'wallet-001' }) },
  ] }] }) };
  const found = await createDiscovery({ region: 'us-west-2', tagKey: 'DashNetwork' }, client)([{ name: 'devnet-bonsai', tag: 'devnet-bonsai' }]);
  assert.deepEqual(found['devnet-bonsai'].map((h) => [h.name, h.role, h.arch]), [['validators-001', 'validator', 'arm64'], ['wallet-001', 'wallet', 'amd64']]);
});

test('a truncated DAPI gRPC-web reply fails fast instead of hanging', async () => {
  const { dapiCheck } = await import('./collector.js');
  const http = await import('node:http');
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/grpc-web+proto' }); res.end(Buffer.from([0, 0, 0, 0, 10, 0x0a, 8, 8])); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const started = Date.now();
    const r = await dapiCheck(`http://127.0.0.1:${server.address().port}/`, 2000);
    assert.equal(r.ok, false);
    assert.ok(Date.now() - started < 2000);
  } finally { server.close(); }
});

// The Explorer's /status as testnet's answered on 2026-12-09, cut down to what the check reads.
const explorerStatus = (indexed, tip, network = 'dash-testnet-51') => ({ network, api: { version: '2.6.2', block: { height: indexed } }, tenderdash: { version: '2.0.0', block: { height: tip } } });
// One answer per host name; a host without one does not resolve.
const explorerFetch = (answers) => async (url) => {
  const a = answers[new URL(url).hostname];
  if (!a) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  return new Response(a.body === undefined ? '<html></html>' : JSON.stringify(a.body), { status: a.status ?? 200 });
};
const explorerUrl = 'https://explorer.testnet.networks.dash.org/';

test('the explorer check passes only with the site up, the API on the network\'s chain and the indexer at the tip', async () => {
  const { explorerCheck, platformSeen } = await import('./collector.js');
  const check = (api, site = {}, ref = {}) => explorerCheck(explorerUrl, { chainType: 'testnet', maxLag: 10, ...ref },
    { fetchImpl: explorerFetch({ 'explorer.testnet.networks.dash.org': site, 'api.explorer.testnet.networks.dash.org': api }) });
  const failure = async (...args) => { const r = await check(...args); assert.deepEqual([r.ok, r.status], [false, null]); return r.error; };
  const seen = { chainId: 'dash-testnet-51', height: 1000 }, level = { body: explorerStatus(1000, 1000) };
  assert.deepEqual({ ...await check(level, {}, { seen }), ms: 0 }, { url: explorerUrl, status: 200, ok: true, ms: 0, height: 1000, chainId: 'dash-testnet-51', version: '2.6.2' });
  assert.equal((await check({ body: explorerStatus(990, 1000) }, {}, { seen })).ok, true, 'ten blocks behind is within the threshold');
  // The indexer behind its own node; and its node behind the tip the network's own nodes showed.
  assert.equal(await failure({ body: explorerStatus(989, 1000) }), 'explorer indexer 11 blocks behind');
  assert.equal(await failure(level, {}, { seen: { ...seen, height: 1030 } }), 'explorer indexer 30 blocks behind');
  assert.equal((await check(level, {}, { seen: { ...seen, height: 1030 }, maxLag: 30 })).ok, true, 'the threshold is the setting');
  assert.equal((await check(level, {}, { seen: { chainId: null, height: 0 } })).ok, true, 'no node of the network answered: the explorer is held to its own node');
  // Either address not answering 200.
  assert.equal(await failure({ status: 503, body: {} }), 'explorer API /status HTTP 503');
  assert.equal(await failure({ status: 503, body: { ...explorerStatus(1000, 1000), api: { block: { height: null } } } }), 'explorer API /status HTTP 503', 'no indexed height: its backend is down');
  assert.equal(await failure({ status: 500, body: explorerStatus(1000, 1000) }), 'explorer API /status HTTP 500');
  // The API's own 503: its indexer is more than one block behind its node (testnet, 2026-12-11, a block every 1.5 s). The threshold decides.
  assert.equal((await check({ status: 503, body: explorerStatus(997, 1000) }, {}, { seen })).ok, true, 'three blocks behind is within the threshold, whatever the API calls it');
  assert.equal(await failure({ status: 503, body: explorerStatus(989, 1000) }), 'explorer indexer 11 blocks behind');
  assert.equal(await failure({ status: 503, body: explorerStatus(1000, 1000, 'evo1') }), 'explorer on chain "evo1"');
  assert.equal(await failure(level, { status: 502 }), 'explorer site HTTP 502');
  assert.equal(await failure(level, { status: 301 }), 'explorer site HTTP 301');
  assert.equal(await failure(undefined), 'ENOTFOUND');
  // Another chain: not a testnet one, or not the one the network's nodes are on (a Platform reset leaves the old one behind).
  assert.equal(await failure({ body: explorerStatus(1000, 1000, 'evo1') }), 'explorer on chain "evo1"');
  assert.equal(await failure(level, {}, { seen: { chainId: 'dash-testnet-52', height: 5 } }), 'explorer on chain "dash-testnet-51"');
  assert.equal(await failure({ body: { api: {}, tenderdash: {} } }), 'explorer on chain "unknown"');
  assert.equal((await check({ body: explorerStatus(1000, 1000, 'evo1') }, {}, { chainType: 'mainnet' })).ok, true);
  for (const body of [explorerStatus(null, 1000), explorerStatus(1000, '1000'), explorerStatus(0, 0), { network: 'dash-testnet-51' }]) assert.equal(await failure({ body }), 'explorer indexing heights unavailable');

  const node = (data, ok = true) => ({ probe: { ok, data } });
  assert.deepEqual(platformSeen([node({ core: {} }), node({ tenderdash: { network: 'dash-testnet-51', height: 990 } }), node({ dapi: { height: 1000 } }),
    node({ tenderdash: { network: 'other', height: 5000 } }, false), { probe: undefined }]), seen);
  assert.deepEqual(platformSeen([]), { chainId: null, height: 0 });
});

test('a network\'s explorer endpoint is held to the Platform tip its own hosts showed in the same pass', async (t) => {
  const { createCollector } = await import('./collector.js');
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = explorerFetch({ 'explorer.testnet.networks.dash.org': {}, 'api.explorer.testnet.networks.dash.org': { body: explorerStatus(1000, 1000) } });
  let lag = 10;
  const pool = { exec: async () => JSON.stringify({ tenderdash: { network: 'dash-testnet-51', height: 1030 } }) };
  const collector = createCollector({ pool, stateDir: mkdtempSync(join(tmpdir(), 'collect-')), thresholds: () => ({ platformLagBlocks: lag }), log: () => {} });
  // Testnet as the defaults have it, with the explorer alone.
  const network = { ...testnet, endpoints: testnet.endpoints.filter((e) => e.kind === 'explorer') };
  assert.deepEqual(network.endpoints, [{ label: 'Explorer', url: explorerUrl, kind: 'explorer' }]);
  const hosts = [{ name: 'services-1', role: 'service', state: 'running', publicIp: '192.0.2.1', instanceId: 'i-0000000000000001' }];
  const behind = (await collector.collectNetwork(network, hosts, {})).endpoints;
  assert.deepEqual(behind.map((e) => [e.label, e.kind, e.ok, e.status, e.error]), [['Explorer', 'explorer', false, null, 'explorer indexer 30 blocks behind']]);
  lag = 30;
  const within = (await collector.collectNetwork(network, hosts, {})).endpoints;
  assert.deepEqual(within.map((e) => [e.label, e.kind, e.ok, e.status, e.height]), [['Explorer', 'explorer', true, 200, 1000]]);
});

test('cancel during a running operation ends it as cancelled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const slow = (binary, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const t = setTimeout(() => { writeFileSync(args[args.indexOf('--out') + 1], JSON.stringify({ id: 'a'.repeat(64), nodes: { 'seed-2': {} } })); child.emit('close', 0); }, 300);
    child.kill = () => { clearTimeout(t); setImmediate(() => child.emit('close', null, 'SIGTERM')); };
    return child;
  };
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => 'x\n', pins: new Proxy({}, { get: () => ({ type: 'ssh-ed25519', key: 'k' }) }) }, binary: 'dashnet', log: () => {}, spawnImpl: slow });
  mkdirSync(dirs.state, { recursive: true });
  writeFileSync(join(dirs.state, 'testnet.json'), JSON.stringify({ hosts: [host('seed-2', 'seed', [['dashd', 'dashpay/dashd'], ['tenderdash', 'dashpay/tenderdash']])] }));
  const id = '8c8139ad-e92f-40da-943d-1e001efaccb5', actor = { id: 9920871, login: 'ktechmidas' };
  writeFileSync(join(dirs.requests, `${id}.json`), JSON.stringify({ type: 'create', id, network: 'testnet', action: 'doctor', nodes: ['seed-2'], actor }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  ops.tick();
  for (let i = 0; i < 100 && read().status !== 'preparing'; i++) { ops.tick(); await new Promise((r) => setTimeout(r, 5)); }
  writeFileSync(join(dirs.requests, `${id}.cancel-a.json`), JSON.stringify({ type: 'cancel', id, network: 'testnet', actor }));
  ops.tick();
  for (let i = 0; i < 200 && !['cancelled', 'failed', 'succeeded'].includes(read().status); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(read().status, 'cancelled');
});

test('platform reset: review from non-destructive stages; a failed wipe stops before apply', async () => {
  const { createReset } = await import('./reset.js');
  const root = mkdtempSync(join(tmpdir(), 'reset-'));
  const dirs = { private: join(root, 'p'), state: join(root, 'state') };
  mkdirSync(dirs.state, { recursive: true });
  const mk = (name, role) => ({ name, role, state: 'running', publicIp: `192.0.2.${name.length}`, instanceId: `i-${name}`, probe: { ok: true } });
  writeFileSync(join(dirs.state, 'devnet-moutai.json'), JSON.stringify({ hosts: [mk('hp-masternode-1', 'validator'), mk('hp-masternode-2', 'validator'), mk('seed-1', 'seed'), mk('web-1', 'web')] }));
  const calls = [];
  let failWipeOn = 'hp-masternode-2';
  const pool = { exec: async (h, cmd) => {
    const stage = cmd.split(' ')[4];
    calls.push(`${stage}:${h.name}`);
    assert.equal(JSON.parse(Buffer.from(cmd.split(' ')[5], 'base64')).genesisProtocolVersion,15);
    const result = { baseline: { images: { drive: 'dashpay/drive:1' }, anchor: 10, epochTime: 3600, dashmate: 'dm', configFormatVersion: '4.2.0', tor: { enabled: false }, height: 100, tenderdashImage: 'dashpay/tenderdash:1' },
      anchor: { height: 99, hash: 'ab' }, canary: { checks: { epochTime: 3600, epochEnv: '3600', coreSectionUnchanged: true, anchor: 99 }, rendered: ['dynamic-compose.yml'] } }[stage] || {};
    const ok = !(stage === 'wipe' && h.name === failWipeOn);
    return JSON.stringify({ ok, stage, result, error: ok ? undefined : 'boom' });
  } };
  const records = [];
  const r = { id: 'x1', network: 'devnet-moutai', steps: [], request: { network: 'devnet-moutai', images: { drive: 'dashpay/drive:2', dapi: 'dashpay/rs-dapi:2', tenderdash: 'dashpay/tenderdash:2' }, options: {genesisProtocolVersion:15} } };
  const ctx = { step: () => () => {}, save: (x) => records.push(x.status), write: () => {} };
  const reset = createReset({ ctx, dirs, pool, getSettings: () => settings });
  await reset.prepareReset(r);
  assert.equal(r.review.hpmns, 2);
  assert.equal(r.review.seeds, 1);
  assert.equal(r.review.anchor.height, 99);
  assert.ok(!calls.some((c) => c.includes('web-1')), 'web hosts are never targets');
  assert.ok(calls.includes('canary:hp-masternode-1') && !calls.some((c) => /^(wipe|apply|start)/.test(c)), 'prepare is non-destructive');
  await assert.rejects(reset.executeReset(r), /wipe failed on hp-masternode-2/);
  assert.ok(!calls.some((c) => /^(apply|start)/.test(c)), 'nothing applied after a failed wipe');
  assert.ok(!calls.includes('wipe:seed-1'), 'seed is reset only after every HPMN wiped');
  failWipeOn = null;
  await reset.executeReset(r);
  assert.equal(calls.filter((c) => c === 'wipe:hp-masternode-1').length, 1, 'successful targets are not wiped twice on resume');
  assert.ok(calls.includes('verify:seed-1') && r.result.healthy === true);
  // Per-host results are recorded as each host finishes.
  assert.ok(r.stages.start['hp-masternode-2'].ok && r.stages.verify['seed-1'].ok);
});

test('a devnet Core + Platform upgrade runs Core first, then plans and runs Platform from the result', async () => {
  const { createDevnets } = await import('./devnets.js');
  const root = mkdtempSync(join(tmpdir(), 'dn-'));
  const dirs = { data: root, private: join(root, 'p'), state: join(root, 'state') };
  const dir = join(dirs.private, 'devnets', 'devnet-x');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'deployment.json'), '{}');
  writeFileSync(join(dir, 'network.yaml'), 'images:\n  core: docker.io/dashpay/dashd:23.1.7\n  drive: docker.io/dashpay/drive:4.2.0-beta.5\n');
  writeFileSync(join(dir, 'dashnet'), '#!/bin/sh\n', { mode: 0o755 });
  const calls = [];
  const dashnet = async (r, args, opts) => {
    assert.equal(opts.bin, r.artifacts.bin, 'every upgrade call uses the planning binary snapshot');
    calls.push([args[0], args.includes('--scope') ? args[args.indexOf('--scope') + 1] : '']);
    const out = args[args.indexOf('--out') + 1];
    if (args[0] === 'resolve') writeFileSync(out, '{}');
    if (args[0] === 'upgrade-plan') {
      const scope = args[args.indexOf('--scope') + 1];
      const candidate = readFileSync(args[args.indexOf('--network') + 1], 'utf8');
      // Platform is planned from the network file that already carries the new Core.
      if (scope === 'platform') assert.match(candidate, /dashd:23\.1\.8/);
      writeFileSync(out, JSON.stringify({ id: `${scope}`.padEnd(64, '0'), scope, from: { v: { core: 'a', drive: 'a' } }, to: { v: { core: scope === 'core' ? 'b' : 'a', drive: scope === 'core' ? 'a' : 'b' } } }));
    }
    return 0;
  };
  const r = { id: 'u1', network: 'devnet-x', steps: [], actor: { login: 'k' }, request: { components: ['core', 'drive'], images: { core: 'dashpay/dashd:23.1.8', drive: 'dashpay/drive:4.2.0-beta.6' } } };
  const d = createDevnets({ ctx: { dashnet, step: () => () => {}, save: () => {}, write: () => {}, pinBinary: () => 'dashnet' }, dirs, key: { path: '/k' }, pool: {}, getSettings: () => settings, region: 'us-west-2', log: () => {} });
  await d.prepareUpgrade(r);
  assert.equal(r.review.scope, 'core + platform');
  assert.equal(r.review.changes[0].component, 'core', 'the reviewed plan is the Core rollout');
  assert.deepEqual(r.review.then[0].images, { drive: 'dashpay/drive:4.2.0-beta.6' });
  await d.executeUpgrade(r);
  assert.deepEqual(calls.map((c) => c.join(':')), ['resolve:', 'upgrade-plan:core', 'upgrade:', 'resolve:', 'upgrade-plan:platform', 'upgrade:']);
  const current = readFileSync(join(dir, 'network-current.yaml'), 'utf8');
  assert.match(current, /dashd:23\.1\.8/);
  assert.match(current, /drive:4\.2\.0-beta\.6/);
  // A resumed operation does not repeat a finished phase.
  await d.executeUpgrade(r);
  assert.equal(calls.filter((c) => c[0] === 'upgrade').length, 2);
});

test('a devnet moves to a newer dashnet only when its plans bind the same node and bootstrap recipes', async () => {
  const { createDevnets } = await import('./devnets.js');
  const root = mkdtempSync(join(tmpdir(), 'pin-'));
  const dirs = { data: root, private: join(root, 'p'), state: join(root, 'state') };
  const dir = join(dirs.private, 'devnets', 'devnet-x');
  mkdirSync(dir, { recursive: true });
  const fake = (version, node) => `#!/bin/sh\ncase "$1" in version) echo ${version};; recipes) echo '{"node":"${node}","bootstrap":"b"}';; upgrade-plan) echo 'or core (Core only, every node)' >&2;; *) exit 0;; esac\n`;
  const V = (date, c) => `${date}-${c.repeat(40)}`;
  writeFileSync(join(dir, 'dashnet'), fake(V('20260928T120000Z', 'a'), 'n1'), { mode: 0o755 });
  writeFileSync(join(root, 'current'), fake(V('20260928T190000Z', 'b'), 'n1'), { mode: 0o755 });
  writeFileSync(join(dir, 'deployment.json'), JSON.stringify({ recipeSha256: 'n1' }));
  writeFileSync(join(dir, 'bootstrap-plan.json'), JSON.stringify({ recipeSha256: 'b' }));
  writeFileSync(join(root, 'devnets.json'), JSON.stringify({ 'devnet-x': { status: 'ready' } }));
  const logs = [];
  const d = createDevnets({ ctx: { dashnet: async () => 0, step: () => () => {}, save: () => {}, write: (id, l) => logs.push(l), pinBinary: () => join(dir, 'dashnet'), binary: join(root, 'current') }, dirs, key: { path: '/k' }, pool: {}, getSettings: () => settings, region: 'us-west-2', log: () => {} });
  const r = { id: 'd1', network: 'devnet-x', steps: [] };
  await d.doctor(r).catch(() => {});
  assert.match(readFileSync(join(dir, 'dashnet'), 'utf8'), /20260928T190000Z/, 'compatible newer binary adopted');
  assert.ok(logs.some((l) => /dashnet 20260928T120 -> 20260928T190/.test(l)));
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'devnets.json'), 'utf8'))['devnet-x'].upgradeScopes, ['platform', 'tenderdash', 'core']);
  // A different node recipe means the new binary would refuse the plan: keep the pin.
  writeFileSync(join(dir, 'dashnet'), fake(V('20260928T120000Z', 'a'), 'n1'), { mode: 0o755 });
  writeFileSync(join(root, 'current'), fake(V('20260929T000000Z', 'c'), 'n2'), { mode: 0o755 });
  await d.doctor(r).catch(() => {});
  assert.match(readFileSync(join(dir, 'dashnet'), 'utf8'), /20260928T120000Z/, 'incompatible binary not adopted');
  // An older build (agent rollback) never replaces a newer pin.
  writeFileSync(join(root, 'current'), fake(V('20260927T000000Z', 'd'), 'n1'), { mode: 0o755 });
  await d.doctor(r).catch(() => {});
  assert.match(readFileSync(join(dir, 'dashnet'), 'utf8'), /20260928T120000Z/, 'no downgrade');
  // A newer build on another node recipe that lists this devnet's as accepted
  // operates its plans: adopt it. The bootstrap recipe must still be the same.
  const accepting = (version, bootstrap) => `#!/bin/sh\ncase "$1" in version) echo ${version};; recipes) echo '{"node":"n2","nodeAccepts":"n0,n1","bootstrap":"${bootstrap}"}';; upgrade-plan) echo 'or core (Core only, every node)' >&2;; *) exit 0;; esac\n`;
  writeFileSync(join(root, 'current'), accepting(V('20260930T000000Z', 'e'), 'other'), { mode: 0o755 });
  await d.doctor(r).catch(() => {});
  assert.match(readFileSync(join(dir, 'dashnet'), 'utf8'), /20260928T120000Z/, 'another bootstrap recipe not adopted');
  writeFileSync(join(root, 'current'), accepting(V('20260930T000000Z', 'e'), 'b'), { mode: 0o755 });
  await d.doctor(r).catch(() => {});
  assert.match(readFileSync(join(dir, 'dashnet'), 'utf8'), /20260930T000000Z/, 'accepting newer binary adopted');
  assert.ok(logs.some((l) => /accepts this devnet's node recipe/.test(l)));
  assert.match(JSON.parse(readFileSync(join(root, 'devnets.json'), 'utf8'))['devnet-x'].dashnet, /^20260930T000000Z/);
});

test('a recipe is accepted when it is the build\'s own or one the build lists', async () => {
  const { recipeAccepted } = await import('./devnets.js');
  const rec = { node: 'n2', nodeAccepts: 'n0,n1', upgrade: 'u2', upgradeAccepts: '' };
  assert.equal(recipeAccepted(rec, 'node', 'n2'), true);
  assert.equal(recipeAccepted(rec, 'node', 'n1'), true);
  assert.equal(recipeAccepted(rec, 'node', 'n3'), false);
  assert.equal(recipeAccepted(rec, 'upgrade', 'u2'), true);
  // An empty list accepts nothing, and neither does a missing or malformed one.
  for (const digest of ['u1', '', undefined, null]) assert.equal(recipeAccepted(rec, 'upgrade', digest), false);
  assert.equal(recipeAccepted({ node: 'n2' }, 'node', 'n1'), false);
  assert.equal(recipeAccepted({ node: 'n2', nodeAccepts: ['n1'] }, 'node', 'n1'), false);
  assert.equal(recipeAccepted({ node: 'n2', nodeAccepts: 'n1' }, 'node', 'n'), false);
  assert.equal(recipeAccepted(null, 'node', 'n1'), false);
});

test('a resumed upgrade moves to a newer dashnet only when the reviewed plan still accepts it', async () => {
  const { createDevnets } = await import('./devnets.js');
  const root = mkdtempSync(join(tmpdir(), 'snap-'));
  const dirs = { data: root, private: join(root, 'p'), state: join(root, 'state') };
  const dir = join(dirs.private, 'devnets', 'devnet-x');
  mkdirSync(dir, { recursive: true });
  const fake = (version, upgrade) => `#!/bin/sh\ncase "$1" in version) echo ${version};; recipes) echo '{"node":"n1","bootstrap":"b","upgrade":"${upgrade}"}';; *) exit 0;; esac\n`;
  const V = (date, c) => `${date}-${c.repeat(40)}`;
  writeFileSync(join(dir, 'deployment.json'), JSON.stringify({ recipeSha256: 'n1' }));
  writeFileSync(join(dir, 'network.yaml'), 'images:\n  core: docker.io/dashpay/dashd:23.1.7\n');
  writeFileSync(join(dir, 'upgrade-0.json'), JSON.stringify({ id: 'p'.repeat(64), scope: 'core', recipeSha256: 'u1', from: {}, to: {} }));
  writeFileSync(join(dir, 'candidate-0.yaml'), 'images:\n  core: docker.io/dashpay/dashd:23.1.8\n');
  const snap = join(dir, 'dashnet.upgrade-t');
  writeFileSync(snap, fake(V('20260928T120000Z', 'a'), 'u1'), { mode: 0o755 });
  const binary = join(root, 'current');
  const used = [];
  const d = createDevnets({ ctx: { dashnet: async (r, args, opts) => { used.push(readFileSync(opts.bin, 'utf8')); return 0; }, step: () => () => {}, save: () => {}, write: () => {}, pinBinary: () => snap, binary }, dirs, key: { path: '/k' }, pool: {}, getSettings: () => settings, region: 'us-west-2', log: () => {} });
  const r = () => ({ id: 'u', network: 'devnet-x', steps: [], review: { planId: 'p'.repeat(64) }, artifacts: { ts: 't', bin: snap, phases: [{ scope: 'core', components: ['core'], plan: 'upgrade-0.json', planId: 'p'.repeat(64), candidate: 'candidate-0.yaml' }] }, request: { components: ['core'], images: {} } });
  // A newer build with a different upgrade recipe would be refused by the plan: keep the snapshot.
  writeFileSync(binary, fake(V('20260929T000000Z', 'b'), 'u2'), { mode: 0o755 });
  await d.executeUpgrade(r());
  assert.match(used.pop(), /20260928T120000Z/);
  // Same upgrade and node recipes, newer build: the resume uses it.
  writeFileSync(binary, fake(V('20260929T000000Z', 'b'), 'u1'), { mode: 0o755 });
  await d.executeUpgrade(r());
  assert.match(used.pop(), /20260929T000000Z/);
  // A still newer build on another upgrade recipe that lists the plan's as accepted.
  writeFileSync(binary, `#!/bin/sh\ncase "$1" in version) echo ${V('20260930T000000Z', 'c')};; recipes) echo '{"node":"n1","bootstrap":"b","upgrade":"u3","upgradeAccepts":"u1"}';; *) exit 0;; esac\n`, { mode: 0o755 });
  await d.executeUpgrade(r());
  assert.match(used.pop(), /20260930T000000Z/);
});

test('service images are prebuilt on the wallet host without the chain, best effort', async () => {
  const { prebuildServices } = await import('./services.js');
  const dplan = { coreNetwork: 'console-9-g1', platformChainId: 'dash-devnet-console-9', ports: {},
    targets: [{ name: 'wallet-001', role: 'wallet', instanceId: 'i-0aaaaaaaaaaaaaaa1', sshAddress: '198.51.100.9' },
      { name: 'validators-001', role: 'validator', instanceId: 'i-0aaaaaaaaaaaaaaa2', sshAddress: '198.51.100.10', peerAddress: '198.51.100.10', privateAddress: '10.0.0.10' }] };
  const d = { displayName: 'Console 9', dnsSuffix: 'networks.dash.org', services: { quorumServer: 'dashpay/quorum-list-server:0.7.0', insightImage: 'dashpay/insight:4.0.10', explorerVersion: '2.5.3', faucetRef: 'b'.repeat(40) } };
  const lines = [], calls = [];
  const pool = { exec: async (h, cmd) => {
    calls.push([h.name, cmd]);
    const run = cmd.match(/python3 \/opt\/devnet-services\/runners\/[a-f0-9]{64}\/services\.py (\S+)/);
    if (!run) return '';
    const cfg = JSON.parse(Buffer.from(run[1], 'base64').toString());
    assert.equal(cfg.prebuildOnly, true);
    assert.equal(cfg.hosts.explorer, 'explorer.console-9.networks.dash.org');
    return JSON.stringify({ faucetImage: 'devnet-faucet:x', frontendImage: 'devnet-explorer-frontend:y', pulled: 6 });
  } };
  await prebuildServices({ r: { id: 'op' }, write: (_, l) => lines.push(l), dplan, d, name: 'devnet-console-9', pool });
  assert.ok(calls.every(([n]) => n === 'wallet-001'), 'only the wallet host');
  assert.match(lines.at(-1), /built devnet-faucet:x and devnet-explorer-frontend:y, pulled 6 images/);
  const failing = { exec: async () => { throw new Error('ssh: connection reset'); } };
  await prebuildServices({ r: { id: 'op' }, write: (_, l) => lines.push(l), dplan, d, name: 'devnet-console-9', pool: failing });
  assert.match(lines.at(-1), /connection reset; the install builds them instead/);
});

test('Platform follows a creation in its own confirmed operation, never on request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const ran = [];
  const devnetsImpl = { registry: () => ({}), executePlatform: async (r) => { ran.push(r.id); } };
  const ops = createOps({ settings: () => settings, dirs, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: 'dashnet', log: () => {}, spawnImpl: fakeDashnet([]), devnetsImpl });
  const actor = { id: 9920871, login: 'ktechmidas' };
  assert.throws(() => validateRequest(settings, { id: '6c8139ad-e92f-40da-943d-1e001efacc01', network: 'devnet-x', action: 'devnet-platform' }), /automatically/);
  // As executeCreate queues it: already confirmed by the creation's confirmation.
  const id = '6c8139ad-e92f-40da-943d-1e001efacc02', now = new Date().toISOString();
  writeFileSync(join(dirs.ops, `${id}.json`), JSON.stringify({ id, network: 'devnet-x', actor, createdAt: now, status: 'confirmed', confirmedBy: actor, confirmedAt: now, autoConfirmed: true, steps: [],
    request: { id, network: 'devnet-x', action: 'devnet-platform', nodes: [], components: [], images: {}, options: {} }, review: { kind: 'devnet-platform', planId: 'platform-devnet-x', preparedAt: now } }));
  const read = () => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  for (let i = 0; i < 200 && read().status !== 'succeeded'; i++) { ops.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(read().status, 'succeeded');
  assert.deepEqual(ran, [id]);
});

test('block time is part of a devnet request and bounded', async () => {
  const { validateDevnetRequest } = await import('./devnets.js');
  const s = structuredClone(settings);
  const q = (blockTimeSeconds) => ({ id: '6c8139ad-e92f-40da-943d-1e001efacc03', network: 'devnet-blocks', action: 'create-devnet', devnet: { blockTimeSeconds } });
  assert.equal(validateDevnetRequest(s, q(150), {}).blockTimeSeconds, 150);
  for (const bad of [5, 7, 601, 2.5]) assert.throws(() => validateDevnetRequest(s, q(bad), {}), /blockTimeSeconds/);
});

test('Platform epoch is part of a devnet request: one hour by default, 60 s .. 30 days', async () => {
  const { validateDevnetRequest } = await import('./devnets.js');
  const s = structuredClone(settings);
  const q = (devnet) => ({ id: '6c8139ad-e92f-40da-943d-1e001efacc05', network: 'devnet-epochs', action: 'create-devnet', devnet });
  assert.equal(validateDevnetRequest(s, q({}), {}).platformEpochSeconds, 3600);
  assert.equal(validateDevnetRequest(s, q({ platformEpochSeconds: 600 }), {}).platformEpochSeconds, 600);
  for (const bad of [59, 179, 30 * 86400 + 1, 1.5, '3600']) assert.throws(() => validateDevnetRequest(s, q({ platformEpochSeconds: bad }), {}), /platformEpochSeconds/);
});

test('services before Platform skip only the Platform-dependent checks', async () => {
  const { deployServices } = await import('./services.js');
  const dplan = { coreNetwork: 'console-9-g1', platformChainId: 'dash-devnet-console-9', ports: {}, platformEpochSeconds: 600,
    targets: [{ name: 'wallet-001', role: 'wallet', instanceId: 'i-0aaaaaaaaaaaaaaa1', sshAddress: '198.51.100.9' },
      { name: 'validators-001', role: 'validator', instanceId: 'i-0aaaaaaaaaaaaaaa2', sshAddress: '198.51.100.10', peerAddress: '198.51.100.10', privateAddress: '10.0.0.10' }] };
  const d = { displayName: 'Console 9', dnsZoneId: 'Z1', dnsSuffix: 'networks.dash.org', services: { quorumServer: 'dashpay/quorum-list-server:0.7.0', insightImage: 'dashpay/insight:4.0.10', explorerVersion: '2.5.3', faucetRef: 'b'.repeat(40) } };
  const r53 = { send: async () => ({ ChangeInfo: { Id: 'c', Status: 'INSYNC' } }) };
  const result = { faucetBalance: 50000, quorums: 200, quorumList: null, insight: 200, insightBlocks: 4100, faucet: 200, explorerApi: null, explorerValidators: null, explorerFrontend: 200, walletAddress: 'y1', promoCodes: {} };
  let sent;
  const pool = { exec: async (h, cmd) => {
    const run = cmd.match(/python3 \/opt\/devnet-services\/runners\/[a-f0-9]{64}\/services\.py (\S+)/);
    if (!run) return '';
    sent = JSON.parse(Buffer.from(run[1], 'base64').toString());
    return JSON.stringify(result);
  } };
  const args = { r: { id: 'op' }, write: () => {}, dplan, d, name: 'devnet-console-9', pool, r53 };
  const out = await deployServices({ ...args, platformPending: true });
  assert.equal(sent.platformPending, true);
  assert.equal(sent.epochSeconds, 600, 'the explorer follows the Platform epoch in the deployment plan');
  assert.match(out.summary, /Platform Explorer follows Platform/);
  await assert.rejects(deployServices(args), /explorerApi/, 'full checks once Platform runs');
});

test('services publish DAPI seeds and the quorum host SDKs derive from the Core devnet name', async () => {
  const { deployServices, serviceNames } = await import('./services.js');
  const { validateDevnetRequest } = await import('./devnets.js');
  const names = serviceNames('devnet-bonsia', { dnsSuffix: 'networks.dash.org' }, 'devnet-bonsia-g1');
  assert.equal(names.quorums_sdk.host, 'quorums.bonsia-g1.networks.dash.org');
  assert.deepEqual(Object.keys(names).filter((k) => k.startsWith('seed-')), ['seed-1', 'seed-2', 'seed-3']);
  assert.equal(names['seed-3'].url, 'https://seed-3.bonsia.networks.dash.org:1443');
  const plain = serviceNames('devnet-sakura', {}, 'devnet-sakura');
  assert.equal(plain.quorums.host, 'quorums.sakura.networks.dash.org');
  assert.equal(plain.quorums_sdk, undefined, 'a chain named after the devnet needs no alias');
  assert.deepEqual(serviceNames('devnet-sakura', {}), plain, 'the devnet name by default');
  assert.equal(serviceNames('devnet-bonsia', {}, 'bonsia-g2').quorums_sdk.host, 'quorums.bonsia-g2.networks.dash.org');
  const { coreNetwork } = await import('./devnets.js');
  assert.equal(coreNetwork('devnet-sakura'), 'devnet-sakura', 'no generation suffix on a first chain');
  assert.equal(coreNetwork('devnet-sakura', 2), 'devnet-sakura-g2');
  // An alias like quorums.<x>-g1 must never be another devnet's own name.
  assert.throws(() => validateDevnetRequest(structuredClone(settings), { id: '6c8139ad-e92f-40da-943d-1e001efacc06', network: 'devnet-bonsia-g1', action: 'create-devnet', devnet: {} }, {}), /-g<number>/);

  const dplan = { coreNetwork: 'console-9-g1', platformChainId: 'dash-devnet-console-9-g1', ports: {}, gatewayTls: { issuer: 'letsencrypt' },
    targets: [{ name: 'wallet-001', role: 'wallet', instanceId: 'i-0aaaaaaaaaaaaaaa1', sshAddress: '198.51.100.9' },
      ...[10, 11, 12].map((n, i) => ({ name: `validators-00${i + 1}`, role: 'validator', instanceId: `i-0aaaaaaaaaaaaaa${n}`, sshAddress: `198.51.100.${n}`, peerAddress: `198.51.100.${n}`, privateAddress: `10.0.0.${n}` }))] };
  const d = { displayName: 'Console 9', dnsZoneId: 'Z1', dnsSuffix: 'networks.dash.org', services: { quorumServer: 'dashpay/quorum-list-server:0.7.0', insightImage: 'dashpay/insight:4.0.10', explorerVersion: '2.5.3', faucetRef: 'b'.repeat(40) } };
  const upserts = [];
  const r53 = { send: async (c) => { for (const x of c.input?.ChangeBatch?.Changes || []) upserts.push([x.ResourceRecordSet.Name, x.ResourceRecordSet.ResourceRecords[0].Value]); return { ChangeInfo: { Id: 'c', Status: 'INSYNC' } }; } };
  let sent;
  const pool = { exec: async (h, cmd) => {
    const run = cmd.match(/python3 \/opt\/devnet-services\/runners\/[a-f0-9]{64}\/services\.py (\S+)/);
    if (!run) return '';
    sent = JSON.parse(Buffer.from(run[1], 'base64').toString());
    return JSON.stringify({ faucetBalance: 50000, quorums: 200, quorumList: 4, insight: 200, insightBlocks: 4100, faucet: 200, explorerApi: 200, explorerValidators: 200, explorerFrontend: 200, walletAddress: 'y1', promoCodes: {} });
  } };
  const out = await deployServices({ r: { id: 'op' }, write: () => {}, dplan, d, name: 'devnet-console-9', pool, r53 });
  assert.ok(upserts.every(([, ip]) => ip === '198.51.100.9'), 'every name points at the wallet host');
  for (const host of ['quorums.console-9-g1.networks.dash.org', 'seed-1.console-9.networks.dash.org', 'seed-3.console-9.networks.dash.org']) assert.ok(upserts.some(([n]) => n === host), host);
  assert.deepEqual(sent.gateways, ['https://198.51.100.10:1443', 'https://198.51.100.11:1443', 'https://198.51.100.12:1443'], 'seeds spread over every validator');
  assert.equal(sent.hosts.quorums_sdk, 'quorums.console-9-g1.networks.dash.org');
  assert.ok(out.dns['seed-2'] && out.dns.quorums_sdk, 'registered, so deleting the devnet removes them');
});

test('upgrades wait until a new devnet has started Platform', () => {
  const s = structuredClone(settings);
  s.networks.push({ ...s.networks[0], name: 'devnet-fresh', kind: 'dashnet', chainType: 'devnet', deployable: true });
  const q = { id: '6c8139ad-e92f-40da-943d-1e001efacc04', network: 'devnet-fresh', action: 'upgrade', nodes: [], components: ['drive'], images: { drive: 'dashpay/drive:4.2.0-beta.6' } };
  for (const platform of ['starting', 'stopped']) {
    assert.throws(() => validateRequest(s, q, { 'devnet-fresh': { status: 'ready', platform, upgradeScopes: ['platform', 'tenderdash', 'core'] } }), /Platform has not started/);
  }
});

test('the operation timeout is a per-node budget', () => {
  assert.deepEqual(operationBudget('110m', 1), { ms: 110 * 60_000, flag: '110m' });
  assert.deepEqual(operationBudget('110m', 36), { ms: 36 * 110 * 60_000, flag: '3960m' });
  assert.deepEqual(operationBudget('90s', 3), { ms: 270_000, flag: '270s' });
  assert.equal(operationBudget('2h', 0).flag, '120m');
  assert.deepEqual(operationBudget('4h', 200), { ms: 7 * 24 * 3_600_000, flag: '10080m' });
});

test('deleting a devnet releases its addresses only once EC2 has detached them', async () => {
  const { createDevnets } = await import('./devnets.js');
  const root = mkdtempSync(join(tmpdir(), 'del-'));
  const dirs = { data: join(root, 'data'), private: join(root, 'private') };
  mkdirSync(join(dirs.private, 'devnets', 'devnet-gone'), { recursive: true });
  mkdirSync(dirs.data, { recursive: true });
  writeFileSync(join(dirs.data, 'devnets.json'), JSON.stringify({ 'devnet-gone': { status: 'ready', dns: {}, dnsZoneId: 'Z1' } }));
  writeFileSync(join(dirs.private, 'devnets', 'devnet-gone', 'ec2-plan.json'), JSON.stringify({ id: 'p'.repeat(64) }));
  // EC2 keeps the address attached for two polls after the instance is gone.
  let terminated = false, attachedPolls = 2, volumes = ['vol-1', 'vol-2'];
  const events = [];
  const ec2 = { send: async (cmd) => {
    const n = cmd.constructor.name;
    if (n === 'DescribeInstancesCommand') return { Reservations: terminated ? [] : [{ Instances: [{ InstanceId: 'i-1', State: { Name: 'running' } }] }] };
    if (n === 'TerminateInstancesCommand') { terminated = true; return {}; }
    if (n === 'DescribeAddressesCommand') { const on = attachedPolls-- > 0; events.push(on ? 'attached' : 'detached'); return { Addresses: [{ PublicIp: '198.51.100.9', AllocationId: 'eipalloc-1', ...(on ? { AssociationId: 'eipassoc-1' } : {}) }] }; }
    if (n === 'DescribeVolumesCommand') return { Volumes: volumes.map((v) => ({ VolumeId: v, State: 'available' })) };
    if (n === 'DeleteVolumeCommand') { volumes = volumes.filter((v) => v !== cmd.input.VolumeId); return {}; }
    throw new Error(n);
  } };
  const r53 = { send: async () => ({ ResourceRecordSets: [] }) };
  const steps = [];
  const ctx = {
    dashnet: async (r, args, opts) => { events.push(args[0]); assert.equal(opts.bin, '/usr/local/bin/dashnet', 'cleanup uses the current dashnet'); return 0; },
    step: (r, name) => { const s = { name }; steps.push(s); return (status) => { s.status = status; }; },
    save: () => {}, write: () => {}, pinBinary: () => 'pinned/dashnet', binary: '/usr/local/bin/dashnet',
  };
  const devnets = createDevnets({ ctx, dirs, key: { path: '/k' }, pool: {}, getSettings: () => settings, region: 'us-west-2', log: () => {}, clients: { ec2, r53, ssm: {} }, wait: async () => {} });
  await devnets.executeDelete({ id: 'op', network: 'devnet-gone', actor: { login: 'ktechmidas' } });
  assert.deepEqual(events, ['attached', 'attached', 'detached', 'release-addresses']);
  assert.deepEqual(steps.map((s) => [s.name, s.status]), [['Remove DNS records', 'ok'], ['Terminate instances', 'ok'], ['Wait for addresses to detach', 'ok'],
    ['Release BYOIP addresses (dashnet release-addresses)', 'ok'], ['Delete retained root volumes', 'ok']]);
  assert.equal(JSON.parse(readFileSync(join(dirs.data, 'devnets.json'), 'utf8'))['devnet-gone'].status, 'deleted');
});

test('dashmate-rendered devnets need an IPAM pool, and their dashmate follows Drive', async () => {
  const { validateDevnetRequest, imagesOf, helperFollowsDrive } = await import('./devnets.js');
  const s = structuredClone(settings);
  const q = (devnet) => ({ id: '6c8139ad-e92f-40da-943d-1e001efacc06', network: 'devnet-dashmate', action: 'create-devnet', devnet });
  assert.equal(validateDevnetRequest(s, q({}), {}).images.helper, s.devnets.images.helper);
  // A newer Drive brings its own dashmate release unless the helper is chosen too.
  assert.equal(validateDevnetRequest(s, q({ images: { drive: 'dashpay/drive:4.2.0-beta.6' } }), {}).images.helper, 'dashpay/dashmate-helper:4.2.0-beta.6');
  assert.equal(validateDevnetRequest(s, q({ images: { drive: 'dashpay/drive:4.2.0-beta.6', helper: 'dashpay/dashmate-helper:4.2.0-beta.5' } }), {}).images.helper, 'dashpay/dashmate-helper:4.2.0-beta.5');
  assert.deepEqual(helperFollowsDrive({ drive: 'dashpay/drive@sha256:' + 'a'.repeat(64), helper: 'h' }), { drive: 'dashpay/drive@sha256:' + 'a'.repeat(64), helper: 'h' }, 'a digest pins no release to follow');
  s.devnets.ipamPoolId = '';
  assert.throws(() => validateDevnetRequest(s, q({}), {}), /IPAM pool is required/);
  assert.deepEqual(imagesOf('apiVersion: x\nimages:\n  core: docker.io/dashpay/dashd:23\n  helper: docker.io/dashpay/dashmate-helper:4.2.0-beta.6\n  acme: docker.io/goacme/lego:v5.5.2\nnodes: []\n'),
    { core: 'dashpay/dashd:23', helper: 'dashpay/dashmate-helper:4.2.0-beta.6', acme: 'goacme/lego:v5.5.2' });
});

test('a deleted devnet releases its name: the new one reuses none of its files or registry data', async () => {
  const { createDevnets } = await import('./devnets.js');
  const root = mkdtempSync(join(tmpdir(), 'reuse-'));
  const dirs = { data: join(root, 'data'), private: join(root, 'private') };
  const name = 'devnet-sakura', work = join(dirs.private, 'devnets', name), facts = join(dirs.data, 'devnets', name);
  mkdirSync(work, { recursive: true }); mkdirSync(facts, { recursive: true });
  // What the deleted devnet left behind.
  for (const f of ['deployment.json', 'bootstrap-plan.json', 'ec2-plan.json', 'known_hosts', 'dashnet']) writeFileSync(join(work, f), 'OLD');
  writeFileSync(join(facts, 'config.json'), JSON.stringify({ hosts: ['OLD'] }));
  const deletedAt = '2026-11-10T10:00:00.000Z';
  const old = { status: 'deleted', deletedAt, createdAt: '2026-11-01T10:00:00.000Z', createdBy: 'first-owner', operation: 'old-op', coreNetwork: name, readyAt: '2026-11-01T11:00:00.000Z',
    platform: 'ready', walletAddress: 'yOLD', promoCodes: { OLD: 1 }, upgradeScopes: ['core'], dns: { explorer: { host: 'explorer.sakura.networks.dash.org' } }, dnsZoneId: 'Z1' };
  const registryPath = join(dirs.data, 'devnets.json'), entry = () => JSON.parse(readFileSync(registryPath, 'utf8'))[name];
  writeFileSync(registryPath, JSON.stringify({ [name]: old }));
  const planId = 'a'.repeat(64), calls = [];
  const dashnet = async (r, args) => {
    calls.push(args[0]);
    const out = args[args.indexOf('--out') + 1];
    if (args[0] === 'resolve') writeFileSync(out, '{}');
    if (args[0] === 'provision-plan') writeFileSync(out, JSON.stringify({ id: planId, targets: [{ group: 'validators', instanceType: 'c7g.large', architecture: 'arm64' }] }));
    return args[0] === 'provision' ? 1 : 0; // stop at the first step that would touch AWS
  };
  const steps = [];
  const ctx = { dashnet, step: (r, n) => { const s = { name: n }; steps.push(s); return (status, detail) => { s.status = status; s.detail = detail; }; }, save: () => {}, write: () => {}, pinBinary: (dir) => join(dir, 'dashnet') };
  const devnets = createDevnets({ ctx, dirs, key: { path: '/k' }, pool: {}, getSettings: () => structuredClone(settings), region: 'us-west-2', log: () => {}, clients: { ec2: {}, r53: {}, ssm: { send: async () => ({ Parameter: { Value: 'ami-1' } }) } }, wait: async () => {} });
  const request = { id: '6c8139ad-e92f-40da-943d-1e001efacc20', network: name, action: 'create-devnet', devnet: { validators: 13 } };
  const op = (id, createdAt) => ({ id, network: name, createdAt, actor: { login: 'second-owner' }, request, steps: [] });

  // The creation that built the deleted devnet cannot be resumed into the name,
  // even with its reviewed plan still on disk.
  writeFileSync(join(work, 'request.json'), '{}'); writeFileSync(join(work, 'ec2-plan.json'), JSON.stringify({ id: planId }));
  await assert.rejects(devnets.executeCreate({ ...op('old-op', '2026-11-01T10:00:00.000Z'), review: { planId } }), /is deleted; this creation cannot resume/);
  const fresh = op('new-op', '2026-11-12T10:00:00.000Z');
  // A new creation that was never prepared must not run on the old files.
  await assert.rejects(devnets.executeCreate({ ...fresh, review: { planId } }), /prepare this creation again/);
  assert.equal(entry().status, 'deleted', 'nothing was changed by the refused runs');

  await devnets.prepareCreate(fresh);
  assert.deepEqual(steps[0], { name: 'Set aside the files of the deleted devnet of this name', status: 'ok', detail: 'kept, not reused' });
  const kept = readdirSync(join(dirs.private, 'devnets-deleted'));
  assert.equal(kept.length, 1); assert.match(kept[0], /^devnet-sakura-/);
  assert.equal(readFileSync(join(dirs.private, 'devnets-deleted', kept[0], 'deployment.json'), 'utf8'), 'OLD', 'the old files are kept');
  for (const f of ['deployment.json', 'bootstrap-plan.json', 'known_hosts', 'dashnet']) assert.equal(existsSync(join(work, f)), false, `${f} of the deleted devnet is not in the new work directory`);
  assert.equal(JSON.parse(readFileSync(join(work, 'ec2-plan.json'), 'utf8')).id, planId);
  assert.equal(existsSync(join(facts, 'config.json')), false, 'the old connection facts are no longer published');
  assert.deepEqual(fresh.review.replaces, { deletedAt, createdBy: 'first-owner' });
  assert.equal(entry().status, 'deleted', 'the name is taken only when the creation is confirmed and runs');
  // Preparing again does not move the new files away.
  await devnets.prepareCreate(fresh);
  assert.equal(readdirSync(join(dirs.private, 'devnets-deleted')).length, 1);

  await assert.rejects(devnets.executeCreate(fresh), /provision failed/);
  assert.deepEqual(calls.at(-1), 'provision');
  const now = entry();
  assert.deepEqual([now.status, now.createdBy, now.operation], ['creating', 'second-owner', 'new-op']);
  for (const k of ['readyAt', 'platform', 'walletAddress', 'promoCodes', 'upgradeScopes', 'deletedAt', 'filesSetAsideAt']) assert.equal(now[k], undefined, `${k} of the deleted devnet is not carried over`);
  assert.deepEqual(now.previous, [{ createdAt: old.createdAt, createdBy: 'first-owner', deletedAt, operation: 'old-op', coreNetwork: name }]);
  // Resuming the new creation continues it; the deleted devnet's operation cannot.
  await assert.rejects(devnets.executeCreate(fresh), /provision failed/);
  assert.equal(entry().previous.length, 1);
  await assert.rejects(devnets.executeCreate({ ...op('old-op', '2026-11-01T10:00:00.000Z'), review: { planId } }), /belongs to another creation/);
});

test('the console does not operate a devnet declared Core only, and can still delete it', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const reg = { status: 'ready', coreNetwork: 'devnet-pq25', upgradeScopes: ['platform', 'tenderdash', 'core'], images: { core: 'dashpay/dashd:24' } };
  const s = mergeDevnets(structuredClone(DEFAULT_SETTINGS), { 'devnet-pasta': reg });
  const upgrade = { id, network: 'devnet-pasta', action: 'upgrade', nodes: ['validators-001'], components: ['core'], images: { core: 'dashpay/dashd:24.1.0' } };
  assert.ok(validateRequest(s, upgrade, { 'devnet-pasta': reg }), 'an ordinary console devnet takes the upgrade');
  const held = { 'devnet-pasta': { ...reg, coreOnly: { note: 'pq25' } } }, hs = mergeDevnets(structuredClone(DEFAULT_SETTINGS), held);
  for (const q of [upgrade, { id, network: 'devnet-pasta', action: 'doctor' }, { id, network: 'devnet-pasta', action: 'devnet-services', services: {} },
    { id, network: 'devnet-pasta', action: 'platform-reset' }, { id, network: 'devnet-pasta', action: 'deploy', nodes: ['validators-001'], components: ['core'] }]) {
    assert.throws(() => validateRequest(hs, q, held), /declared Core only and is run by hand/, q.action);
  }
  assert.deepEqual(validateRequest(hs, { id, network: 'devnet-pasta', action: 'delete-devnet', confirmName: 'devnet-pasta' }, held), { lifecycle: true });
  // A name used again after the Core-only devnet was deleted is an ordinary devnet.
  assert.throws(() => validateRequest(hs, { id, network: 'devnet-pasta', action: 'doctor' }, { 'devnet-pasta': { ...held['devnet-pasta'], status: 'deleted' } }), /devnet is not ready|not deployable|unsupported/);
});

test('operations accepted before a devnet was declared Core only do not reach the engine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-only-ops-'));
  const dirs = { data: root, private: join(root, 'private'), requests: join(root, 'req'), ops: join(root, 'ops'), work: join(root, 'work'), state: join(root, 'state') };
  const actor = { id: 9920871, login: 'ktechmidas' }, engine = [], platformFailed = [];
  let registry = { 'devnet-pasta': { status: 'ready', platform: 'ready', coreNetwork: 'devnet-pq25', upgradeScopes: ['core'], images: { core: 'dashpay/dashd:24' }, coreOnly: { note: 'pq25' } } };
  const call = (what, then = () => {}) => async (r) => { engine.push(`${what}:${r.request.action}`); then(r); };
  const review = (planId) => (r) => { r.review = { planId, preparedAt: new Date().toISOString(), changes: [] }; };
  const devnetsImpl = { registry: () => registry, prepareCreate: call('prepare', review('create-1')), executeCreate: call('execute'), prepareUpgrade: call('prepare', review('up-1')), executeUpgrade: call('execute'),
    doctor: call('doctor', (r) => { r.result = { healthy: true, nodes: {} }; }), executePlatform: call('execute'), prepareServices: call('prepare'), executeServices: call('execute'),
    prepareDelete: call('prepare', review('delete-1')), executeDelete: call('execute'), markFailed: () => {}, markPlatformFailed: (name) => platformFailed.push(name) };
  const ops = createOps({ settings: () => mergeDevnets(structuredClone(DEFAULT_SETTINGS), registry), dirs, key: { path: '/key' }, pool: { knownHosts: () => '', pins: {} }, binary: 'dashnet', log: () => {},
    spawnImpl: () => { engine.push('spawn'); throw new Error('no engine in this test'); }, devnetsImpl });
  const record = (id) => JSON.parse(readFileSync(join(dirs.ops, `${id}.json`), 'utf8'));
  const put = (id, action, status, extra = {}) => { const now = new Date().toISOString();
    writeFileSync(join(dirs.ops, `${id}.json`), JSON.stringify({ id, network: 'devnet-pasta', actor, createdAt: now, status, steps: [], request: { id, network: 'devnet-pasta', action, nodes: [], components: [], images: {}, options: {} }, ...extra })); };
  const ask = (type, id, extra = {}) => writeFileSync(join(dirs.requests, `${id}.${type}.json`), JSON.stringify({ type, id, network: 'devnet-pasta', actor, ...extra }));
  const spin = async () => { for (let i = 0; i < 20; i++) { ops.tick(); await new Promise((r) => setTimeout(r, 5)); } };
  const now = new Date().toISOString(), confirmed = { confirmedBy: actor, confirmedAt: now, review: { planId: 'p', preparedAt: now, changes: [] } };
  const ids = ['1', '2', '3', '4', '5', '6', '7'].map((d) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`);
  put(ids[0], 'upgrade', 'confirmed', confirmed); put(ids[1], 'doctor', 'queued'); put(ids[2], 'devnet-platform', 'confirmed', confirmed); put(ids[3], 'devnet-services', 'confirmed', confirmed);
  await spin();
  for (const id of ids.slice(0, 4)) {
    assert.deepEqual([record(id).status, /declared Core only/.test(record(id).error)], ['failed', true], record(id).request.action);
  }
  assert.deepEqual(engine, [], 'nothing was prepared or run');
  assert.deepEqual(platformFailed, ['devnet-pasta'], 'the entry does not stay at "Platform is starting"');
  // A plan left in review is closed when somebody confirms it, and a stopped one is not taken up again.
  put(ids[4], 'upgrade', 'review', { review: { planId: 'up-1', preparedAt: now, changes: [] } }); put(ids[5], 'upgrade', 'interrupted', confirmed);
  ask('confirm', ids[4], { planId: 'up-1' }); ask('resume', ids[5]);
  await spin();
  assert.deepEqual([record(ids[4]).status, record(ids[5]).status, engine], ['failed', 'interrupted', []]);
  assert.match(record(ids[4]).error, /declared Core only/);
  // It can be deleted, and the name used again by an ordinary devnet although the old entry still carries the key.
  put(ids[6], 'delete-devnet', 'confirmed', confirmed);
  await spin();
  assert.deepEqual([record(ids[6]).status, engine], ['succeeded', ['execute:delete-devnet']]);
  registry = { 'devnet-pasta': { ...registry['devnet-pasta'], status: 'deleted' } };
  const again = '99999999-9999-4999-8999-999999999999';
  put(again, 'create-devnet', 'review', { review: { planId: 'create-1', preparedAt: new Date().toISOString() } });
  ask('confirm', again, { planId: 'create-1' });
  await spin();
  assert.deepEqual([record(again).status, engine.at(-1)], ['succeeded', 'execute:create-devnet']);
  // Declared while a "run as soon as ready" upgrade is being planned: the plan is not confirmed for anybody.
  const ordinary = { status: 'ready', platform: 'ready', coreNetwork: 'devnet-x', upgradeScopes: ['core'], images: { core: 'dashpay/dashd:24' } };
  registry = { 'devnet-pasta': ordinary };
  devnetsImpl.prepareUpgrade = call('prepare', (r) => { review('up-2')(r); registry = { 'devnet-pasta': { ...ordinary, coreOnly: true } }; });
  const auto = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', before = engine.length;
  put(auto, 'upgrade', 'queued'); const queued = record(auto); queued.request.options = { autoRun: true }; writeFileSync(join(dirs.ops, `${auto}.json`), JSON.stringify(queued));
  await spin();
  assert.deepEqual([record(auto).status, engine.slice(before)], ['failed', ['prepare:upgrade']]);
  assert.match(record(auto).error, /declared Core only/);
});
