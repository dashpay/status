import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, validateSettings, operatorFor } from './settings.js';
import { evaluateNetwork, projectNetwork, tagOf } from './evaluate.js';

const settings = structuredClone(DEFAULT_SETTINGS);
const network = settings.networks[0];

test('report-backed networks never claim health without a fresh report', () => {
  const mainnet = settings.networks.find((n) => n.name === 'mainnet');
  const now = Date.parse('2026-09-30T08:00:00Z');
  for (const state of [undefined, { hosts: [] }, { hosts: [], generatedAt: '2026-09-30T07:00:00Z' }, { hosts: [], generatedAt: '2026-09-30T09:00:00Z' }]) {
    assert.equal(evaluateNetwork(mainnet, state, settings, now).level, 'unreachable');
  }
  const state = { generatedAt: new Date(now).toISOString(), hosts: [{
    name: 'mainnet-observer', role: 'fullnode', state: 'running', probe: { ok: true, at: new Date(now).toISOString(), data: {
      core: { chain: 'main', blocks: 100 }, mainnet: { chainLockHeight: 100, chainLockAgeSeconds: 1, bigBans: 0, platformHeight: 50, quorumServer: { status: 200, listed: 10, quorums: 4 } },
    } },
  }] };
  assert.equal(evaluateNetwork(mainnet, state, settings, now).level, 'ok');
  const stale = evaluateNetwork(mainnet, state, settings, now + 31 * 60_000);
  assert.equal(stale.level, 'unreachable');
  assert.equal(stale.summary.counts.unreachable, 1);
});

test('default settings validate; bad edits are rejected with a reason', () => {
  assert.ok(validateSettings(settings));
  const bad = structuredClone(settings);
  bad.networks.push({ ...{ name: 'mainnet-bad', displayName: 'Mainnet bad', tag: 'mainnet-bad', chainType: 'mainnet', coreNetwork: 'main', p2pPort: 9999, public: true, deployable: false, showBalances: false, endpoints: [], observationWindow: '4m', operationTimeout: '110m' }, deployable: true });
  assert.throws(() => validateSettings(bad), /mainnet workloads are not deployable/);
  const url = structuredClone(settings);
  url.networks[0].endpoints.push({ label: 'x', url: 'http://user:pw@example.com' });
  assert.throws(() => validateSettings(url), /credential-free https/);
  // Testnet's Platform Explorer is a checked endpoint of a kind of its own.
  assert.deepEqual(network.endpoints.filter((e) => e.kind === 'explorer'), [{ label: 'Explorer', url: 'https://explorer.testnet.networks.dash.org/', kind: 'explorer' }]);
  const kind = structuredClone(settings);
  kind.networks[0].endpoints.push({ label: 'x', url: 'https://example.com/', kind: 'indexer' });
  assert.throws(() => validateSettings(kind), /endpoint kind must be http, dapi, quorum, faucet or explorer/);
  assert.equal(operatorFor(settings, { id: 9920871 }, 'testnet'), true);
  assert.equal(operatorFor(settings, { id: 1 }, 'testnet'), false);
});

test('tagOf reads tags and short digests', () => {
  assert.equal(tagOf('dashpay/drive:4.2.0-beta.5'), '4.2.0-beta.5');
  assert.equal(tagOf('dashpay/drive@sha256:ed5085edd04bc4da6107dfe1b9f5ae16888532de5950f32d410c90af1b224da3'), '@ed5085edd04b');
});

const evo = (name, extra = {}) => ({
  name, role: 'validator', state: 'running', publicIp: '192.0.2.1', instanceId: 'i-1', privateIp: '10.0.0.1',
  probe: { ok: true, at: new Date().toISOString(), data: {
    core: { chain: 'test', blocks: 100, chainLockHeight: 100, synced: true, masternode: { state: 'READY', posePenalty: 0 } },
    tenderdash: { height: 50, network: 'dash-testnet-51' }, dapi: { ok: true },
    containers: [{ name: 'core', repo: 'dashpay/dashd', image: 'dashpay/dashd:23', running: true }], system: { disks: [{ mount: '/', used: 10, size: 100 }], memTotal: 100, memAvailable: 50 },
    ...extra } },
});

test('evaluation gives a level with concrete reasons, and orphan containers are informational', () => {
  const lagging = evo('b', { core: { chain: 'test', blocks: 90, masternode: { state: 'READY', posePenalty: 12 } } });
  const orphan = evo('c', { containers: [{ name: 'core', repo: 'dashpay/dashd', image: 'dashpay/dashd:23', running: true }, { name: 'old', repo: 'dashpay/dashd', image: 'dashpay/dashd:22', running: false, state: 'exited', exitCode: 1 }] });
  const e = evaluateNetwork(network, { hosts: [evo('a'), lagging, orphan, { name: 'd', role: 'seed', state: 'running', publicIp: '192.0.2.4', probe: { ok: false, error: 'connect ETIMEDOUT' } }] }, settings);
  const [a, b, c, d] = e.rows;
  assert.equal(a.level, 'ok');
  assert.equal(b.level, 'warn');
  assert.deepEqual(b.reasons.map((r) => r.text), ['Core 10 blocks behind tip', 'PoSe penalty 12']);
  assert.equal(c.level, 'ok');
  assert.equal(c.reasons[0].level, 'info');
  assert.equal(d.level, 'unreachable');
  assert.equal(e.summary.core.height, 100);
  const pub = projectNetwork(network, e, { hosts: [] }, false);
  assert.equal(pub.hosts[0].instanceId, undefined);
  assert.equal(pub.hosts[3].reasons[0].text, 'host not reachable by status agent');
  const op = projectNetwork(network, e, { hosts: [] }, true);
  assert.equal(op.hosts[0].instanceId, 'i-1');
  assert.match(op.hosts[3].reasons[0].text, /ETIMEDOUT/);
});

test('only explicit successful one-shot migrations are complete; shared-image failures are not orphans', () => {
  const migration = { name: 'services-explorer-migrate-1', service: 'explorer-migrate', repo: 'ghcr.io/pshenmic/platform-explorer-indexer', running: false, state: 'exited', exitCode: 0, restartPolicy: 'no', oneShot: true };
  const indexer = { ...migration, name: 'services-explorer-indexer-1', service: 'explorer-indexer', oneShot: false, running: true, state: 'running' };
  const row = (m) => evaluateNetwork(network, { hosts: [evo('a', { containers: [m, indexer] })] }, settings).rows[0];
  assert.equal(row(migration).level, 'ok');
  assert.match(row(migration).reasons[0].text, /one-shot completed successfully/);
  for (const changes of [{ exitCode: 1 }, { exitCode: undefined }, { restartPolicy: 'always' }, { restartPolicy: undefined }, { restarting: true }]) {
    assert.equal(row({ ...migration, ...changes }).level, 'down', JSON.stringify(changes));
  }
  assert.equal(row({ ...migration, oneShot: false }).level, 'down', 'ordinary stopped service is not completed by a zero exit');
  const onlyMigration = evaluateNetwork(network, { hosts: [evo('a', { containers: [{ ...indexer, running: false, state: 'restarting' }, { ...migration, running: true, state: 'running' }] })] }, settings).rows[0];
  assert.equal(onlyMigration.level, 'down', 'a running migration does not supersede a crashed indexer with the same image');
});

test('explorer availability fails closed for crashes, unhealthy processes and missing indexing heights', () => {
  const explorer = { status: 200, indexerRunning: true, indexerRestarting: false, indexedHeight: 50, chainHeight: 50 };
  const row = (changes) => evaluateNetwork(network, { hosts: [evo('a', { explorer: { ...explorer, ...changes } })] }, settings).rows[0];
  assert.equal(row({}).level, 'ok');
  for (const changes of [{ indexerRunning: false }, { indexerRestarting: true }, { indexerState: 'restarting' }, { indexerHealth: 'unhealthy' }, { status: 500 }]) assert.equal(row(changes).level, 'down');
  for (const changes of [{ indexerHealth: 'starting' }, { chainHeight: null }, { indexedHeight: null }, { indexedHeight: 0 }, { chainHeight: '50' }, { indexedHeight: 51 }, { chainHeight: 80 }]) assert.equal(row(changes).level, 'warn', JSON.stringify(changes));
  const reference = evo('tip', { tenderdash: { height: 100 } });
  assert.equal(evaluateNetwork(network, { hosts: [evo('a', { explorer }), reference] }, settings).rows[0].level, 'warn', 'stale explorer chain height cannot hide network lag');
});

test('missing, malformed and future host timestamps cannot certify explorer or network health', () => {
  const now = Date.parse('2026-10-02T10:00:00Z');
  for (const at of [undefined, 'invalid', new Date(now + 90_000).toISOString()]) {
    const h = evo('a'); h.probe.at = at;
    const e = evaluateNetwork(network, { hosts: [h], generatedAt: new Date(now).toISOString() }, settings, now);
    assert.equal(e.rows[0].level, 'unreachable');
    assert.equal(e.summary.platform, null);
  }
});

test('explorer runtime identity stays private while readiness diagnostics remain public', () => {
  const h = evo('a', { explorer: { status: 200, indexerRunning: true, indexedHeight: 50, chainHeight: 50, indexerId: 'private-container-identity', indexerRestarting: false } });
  const state = { hosts: [h] }, e = evaluateNetwork(network, state, settings);
  assert.equal(projectNetwork(network, e, state, false).hosts[0].explorer.indexerId, undefined);
  assert.equal(projectNetwork(network, e, state, true).hosts[0].explorer.indexerId, 'private-container-identity');
});

test('explorer repair readiness requires fresh independent indexing progress and bounded lag under the same identity', async () => {
  const { explorerReadiness } = await import('./evaluate.js');
  const now = Date.parse('2026-10-02T10:00:00Z');
  const sample = (at, indexedHeight, chainHeight) => ({ instanceId: 'i-wallet', state: 'running', probe: { ok: true, at: new Date(at).toISOString(), data: { explorer: {
    status: 200, indexerRunning: true, indexerState: 'running', indexerRestarting: false, indexerHealth: null, indexerId: 'idx-1', indexerRestarts: 3, network: 'dash-devnet-sakura-g1', indexedHeight, chainHeight,
  } } } });
  const previous = sample(now - 30_000, 100, 110), current = sample(now, 110, 115);
  assert.deepEqual(explorerReadiness(current, previous, 10, now), { ready: true });
  assert.equal(explorerReadiness(current, null, 10, now).ready, false);
  assert.equal(explorerReadiness(current, current, 10, now).ready, false);
  assert.equal(explorerReadiness(current, previous, -1, now).ready, false);
  assert.equal(explorerReadiness(current, previous, 10, now + 240_000).ready, false);
  const invalidPrevious = structuredClone(previous); invalidPrevious.probe.data.explorer.chainHeight = 99;
  assert.equal(explorerReadiness(current, invalidPrevious, 10, now).ready, false);
  for (const changes of [{ indexedHeight: 100 }, { indexedHeight: 99 }, { indexedHeight: 116 }, { chainHeight: 109 }, { chainHeight: 150 }, { indexedHeight: null }, { indexerRunning: false }, { indexerState: 'restarting' }, { indexerRestarting: true }, { indexerHealth: 'starting' }, { indexerHealth: 'unhealthy' }, { indexerHealth: 'unknown' }, { indexerId: 'replaced' }, { indexerRestarts: 4 }, { indexerRestarts: undefined }, { network: 'dash-devnet-sakura-g2' }, { status: 500 }]) {
    const bad = structuredClone(current);
    Object.assign(bad.probe.data.explorer, changes);
    assert.equal(explorerReadiness(bad, previous, 10, now).ready, false, JSON.stringify(changes));
  }
  const replacedHost = { ...current, instanceId: 'i-replacement' };
  assert.equal(explorerReadiness(replacedHost, previous, 10, now).ready, false);
  const future = sample(now + 90_000, 120, 125);
  assert.equal(explorerReadiness(future, previous, 10, now).ready, false);
});

test('roles: admins cover everything, viewers never operate, one admin must remain', async () => {
  const { memberOf, adminFor } = await import('./settings.js');
  const s = structuredClone(settings);
  s.operators.push({ id: 5, login: 'v', role: 'viewer', networks: ['devnet-moutai'] }, { id: 6, login: 'o', role: 'operator', networks: ['testnet'] });
  const v = validateSettings(s);
  assert.equal(memberOf(v, { id: 5 }, 'devnet-moutai'), true);
  assert.equal(operatorFor(v, { id: 5 }, 'devnet-moutai'), false);
  assert.equal(operatorFor(v, { id: 6 }, 'testnet'), true);
  assert.equal(operatorFor(v, { id: 6 }, 'devnet-moutai'), false);
  assert.equal(adminFor(v, { id: 9920871 }), true);
  assert.equal(adminFor(v, { id: 6 }), false);
  s.operators = [{ id: 5, login: 'v', role: 'viewer', networks: ['testnet'] }];
  assert.throws(() => validateSettings(s), /At least one admin/);
  s.operators = [{ id: 1, login: 'a', networks: ['*'] }, { id: 1, login: 'a', networks: ['*'] }];
  assert.throws(() => validateSettings(s), /listed twice/);
});

test('console devnets merge into settings and deleted ones drop out', async () => {
  const { mergeDevnets } = await import('./settings.js');
  const s = structuredClone(settings);
  const merged = mergeDevnets(s, { 'devnet-bonsai': { status: 'ready', displayName: 'Bonsai', coreNetwork: 'devnet-bonsai-g1', dns: { quorums: { host: 'quorums.bonsai.networks.dash.org' } } } });
  const n = merged.networks.find((x) => x.name === 'devnet-bonsai');
  assert.equal(n.kind, 'dashnet');
  assert.equal(n.coreNetwork, 'devnet-bonsai-g1');
  // dashnet plans name the chain without the devnet- prefix Core reports.
  assert.equal(mergeDevnets(structuredClone(settings), { 'devnet-bonsai': { status: 'ready', coreNetwork: 'bonsai-g1' } }).networks.find((x) => x.name === 'devnet-bonsai').coreNetwork, 'devnet-bonsai-g1');
  assert.equal(n.endpoints[0].url, 'https://quorums.bonsai.networks.dash.org/health');
  assert.ok(validateSettings(merged));
  const gone = mergeDevnets(structuredClone(merged), { 'devnet-bonsai': { status: 'deleted' } });
  assert.equal(gone.networks.some((x) => x.name === 'devnet-bonsai'), false);
});

test('saving settings never freezes console devnet entries', async () => {
  const { mergeDevnets, saveSettings } = await import('./settings.js');
  const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  const registry = { 'devnet-bonsai': { status: 'creating', coreNetwork: 'devnet-bonsai-g1' } };
  writeFileSync(join(dir, 'devnets.json'), JSON.stringify(registry));
  const saved = saveSettings(join(dir, 'settings.json'), mergeDevnets(structuredClone(settings), registry));
  assert.ok(saved.networks.some((n) => n.name === 'devnet-bonsai'), 'still merged in memory');
  assert.ok(!JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).networks.some((n) => n.name === 'devnet-bonsai'), 'not written to settings.json');
});

test('hidden balances never reach the public projection', () => {
  const s = structuredClone(settings);
  const n = { ...s.networks[0], name: 'mainnet', tag: 'mainnet-support', chainType: 'mainnet', coreNetwork: 'main', deployable: false, showBalances: false };
  const host = { name: 'wallet-1', role: 'wallet', state: 'running', publicIp: '192.0.2.9', probe: { ok: true, at: new Date().toISOString(), data: {
    core: { chain: 'main', blocks: 10, wallets: [{ name: 'dashd-wallet-1-faucet', trusted: 12.34 }] }, faucet: { kind: 'dash-faucet', status: 503, state: 'low_balance', balance: 12.34, utxos: 3 }, containers: [] } } };
  const e = evaluateNetwork(n, { hosts: [host] }, s);
  const pub = JSON.stringify(projectNetwork(n, e, { hosts: [host] }, false));
  assert.ok(!pub.includes('12.34'), pub);
  assert.ok(pub.includes('balance below threshold'));
});

test('a validator without Tenderdash RPC is down, not merely behind', () => {
  const e = evaluateNetwork(network, { hosts: [evo('a'), evo('b', { tenderdash: null })] }, settings);
  assert.equal(e.rows[1].level, 'down');
});

test('a trusted gateway certificate close to expiry means renewal is failing', () => {
  const soon = new Date(Date.now() + 10 * 3600_000).toISOString(), later = new Date(Date.now() + 5 * 86400_000).toISOString();
  const tls = (trusted, expiresAt) => ({ dapi: { ok: true, latencyMs: 5, height: 10, tls: { trusted, issuer: "Let's Encrypt YR2", expiresAt } } });
  const reasons = (hosts) => evaluateNetwork(network, { hosts }, settings).rows.flatMap((r) => r.reasons.map((x) => x.text));
  assert.ok(reasons([evo('a', tls(true, soon))]).some((t) => /expires in 10 h/.test(t)));
  assert.ok(!reasons([evo('a', tls(true, later))]).some((t) => /certificate/.test(t)));
  assert.ok(!reasons([evo('a', tls(false, soon))]).some((t) => /certificate/.test(t)), 'self-signed certificates are not judged');
  const lapsed = tls(false, new Date(Date.now() - 3600_000).toISOString());
  lapsed.dapi.tls.expired = true;
  assert.ok(reasons([evo('a', lapsed)]).includes('gateway certificate expired'), 'an expired issued certificate fails verification yet is reported');
});

test('console devnets carry their images and dashmate release; sidecars are labelled', async () => {
  const { devnetEntry } = await import('./settings.js');
  const { sidecarOf } = await import('./evaluate.js');
  const entry = devnetEntry('devnet-x', { status: 'ready', images: { helper: 'dashpay/dashmate-helper:4.2.0-beta.6' }, dashmate: true });
  assert.equal(entry.dashmate, true);
  assert.equal(entry.images.helper, 'dashpay/dashmate-helper:4.2.0-beta.6');
  assert.equal(entry.observationWindow, '30s', 'Platform liveness no longer needs a long window');
  assert.equal(devnetEntry('devnet-old', { status: 'ready' }).dashmate, false);
  assert.equal(sidecarOf({ repo: 'osminogin/tor-simple', name: 'dashnet-x-validators-001-core_tor' }), 'Tor');
  assert.equal(sidecarOf({ repo: 'envoyproxy/ratelimit', name: 'x-gateway_rate_limiter' }), 'rate limiter');
  assert.equal(sidecarOf({ repo: 'redis', name: 'dashnet-x-validators-001-gateway_rate_limiter_redis' }), 'rate limiter store');
  assert.equal(sidecarOf({ repo: 'redis', name: 'some-cache' }), null, 'only the rate limiter store is a sidecar');
  assert.equal(sidecarOf({ repo: 'dashpay/drive', name: 'x-drive_abci' }), null);
});

test('API token grants only narrow the account they act for', async () => {
  const { accessFor, adminFor, memberOf } = await import('./settings.js');
  const s = structuredClone(settings);
  s.operators.push({ id: 6, login: 'o', role: 'operator', networks: ['testnet', 'devnet-a'] }, { id: 5, login: 'v', role: 'viewer', networks: ['testnet'] });
  const v = validateSettings(s);
  const as = (id, role, networks) => accessFor(v, { id, grant: { role, networks } });
  assert.deepEqual([as(9920871, 'admin', ['*']).role, as(9920871, 'admin', ['*']).networks], ['admin', ['*']]);
  assert.deepEqual([as(9920871, 'operator', ['testnet']).role, as(9920871, 'operator', ['testnet']).networks], ['operator', ['testnet']]);
  assert.equal(adminFor(v, { id: 9920871, grant: { role: 'operator', networks: ['*'] } }), false);
  // An account below the token's role or outside its networks wins.
  assert.deepEqual([as(6, 'admin', ['*']).role, as(6, 'admin', ['*']).networks], ['operator', ['testnet', 'devnet-a']]);
  assert.deepEqual(as(6, 'operator', ['devnet-a', 'devnet-b']).networks, ['devnet-a']);
  assert.equal(as(6, 'operator', ['devnet-b']), null);
  assert.equal(as(5, 'operator', ['testnet']).role, 'viewer');
  assert.equal(operatorFor(v, { id: 5, grant: { role: 'operator', networks: ['testnet'] } }, 'testnet'), false);
  assert.equal(memberOf(v, { id: 6, grant: { role: 'viewer', networks: ['testnet'] } }, 'devnet-a'), false);
  assert.equal(as(1, 'admin', ['*']), null, 'no account, no access');
  assert.equal(as(6, 'owner', ['testnet']), null, 'unknown role');
});

test('a devnet declared Core only is checked for Core alone', async () => {
  const { devnetEntry, mergeDevnets } = await import('./settings.js');
  const reg = { status: 'ready', displayName: 'Pasta', coreNetwork: 'devnet-pq25', images: { core: 'dashpay/dashd:24' },
    dns: { insight: { host: 'insight.pasta.networks.dash.org' }, faucet: { host: 'faucet.pasta.networks.dash.org' } } };
  const usual = devnetEntry('devnet-pasta', reg);
  assert.equal(usual.coreOnly, null);
  assert.equal(usual.deployable, true);
  assert.equal(usual.endpoints.length, 2);
  const n = devnetEntry('devnet-pasta', { ...reg, coreOnly: { note: '  pq25:\n Platform off  ', since: '2026-12-06T19:23:00Z' } });
  assert.deepEqual(n.coreOnly, { note: 'pq25: Platform off', since: '2026-12-06T19:23:00.000Z' });
  assert.equal(n.deployable, false, 'the console does not operate it');
  assert.deepEqual(n.endpoints, [], 'the names of services that are off are not checked');
  assert.deepEqual(devnetEntry('devnet-pasta', { ...reg, coreOnly: true }).coreOnly, { note: '', since: null }, 'a bare flag is enough');
  assert.equal(mergeDevnets(structuredClone(settings), { 'devnet-pasta': { ...reg, coreOnly: { note: 'x' } } }).networks.find((x) => x.name === 'devnet-pasta').coreOnly.note, 'x');

  const core = { name: 'v-core', repo: 'dashpay/dashd', image: 'dashpay/dashd:24', running: true, state: 'running' };
  const tor = { name: 'v-core_tor', repo: 'osminogin/tor-simple', image: 'osminogin/tor-simple:0.4', running: true, state: 'running' };
  const off = [{ name: 'v-gateway', repo: 'dashpay/envoy', image: 'dashpay/envoy:1', running: false, state: 'exited', exitCode: 0 },
    { name: 'v-acme', repo: 'goacme/lego', image: 'goacme/lego:v5', running: false, state: 'exited', exitCode: 137 },
    { name: 'v-gateway_rate_limiter_redis', repo: 'redis', image: 'redis:8', running: false, state: 'exited', exitCode: 0 }];
  const host = (extra = {}) => evo('validators-001', { core: { chain: 'devnet-pq25', blocks: 100, chainLockHeight: 100, synced: true, masternode: { state: 'READY', posePenalty: 0 } },
    tenderdash: null, dapi: null, containers: [core, tor, ...off], ...extra });
  const rows = (network, h) => evaluateNetwork(network, { hosts: [h] }, settings);

  const before = rows(usual, host()).rows[0];
  assert.equal(before.level, 'down', 'without the declaration, Platform off is a fault');
  assert.ok(before.reasons.some((r) => r.code === 'platform_rpc'));

  const e = rows(n, host()), row = e.rows[0];
  assert.equal(row.level, 'ok', JSON.stringify(row.reasons));
  assert.equal(e.level, 'ok');
  assert.deepEqual(row.reasons.map((r) => [r.level, r.code]), [['info', 'container'], ['info', 'container'], ['info', 'container']]);
  assert.match(row.reasons[0].text, /container v-gateway exited; not expected to run on a Core-only devnet/);
  assert.equal(e.summary.dapi.total, 0, 'no DAPI is counted as failing');
  assert.equal(projectNetwork(n, e, { hosts: [host()] }, false).coreOnly.note, 'pq25: Platform off');

  // Core is judged as everywhere.
  assert.equal(rows(n, host({ core: { chain: 'devnet-pasta', blocks: 100, chainLockHeight: 100, synced: true, masternode: { state: 'READY', posePenalty: 0 } } })).rows[0].level, 'down', 'the wrong chain');
  assert.equal(rows(n, host({ core: { chain: 'devnet-pq25', blocks: 100, chainLockHeight: 100, synced: true, masternode: { state: 'POSE_BANNED', posePenalty: 0 } } })).rows[0].level, 'down', 'a masternode that is not READY');
  assert.equal(rows(n, host({ core: null })).rows[0].level, 'down', 'Core RPC not answering');
  for (const stopped of [{ ...core, running: false, state: 'exited', exitCode: 1 }, { ...tor, running: false, state: 'exited', exitCode: 1 }]) {
    const r = rows(n, host({ containers: [stopped, ...off] })).rows[0];
    assert.equal(r.level, 'down', `${stopped.name} stopped`);
    assert.ok(r.reasons.some((x) => x.level === 'down' && x.code === 'container' && x.subject === stopped.name));
  }
  assert.equal(rows(n, host({ containers: [core, tor, { ...off[0], running: true, state: 'running', health: 'unhealthy' }] })).rows[0].level, 'warn', 'a container that does run is judged as ever');
});

test('Core only is declared by a console devnet\'s registry entry and by nothing else', async () => {
  const { coreOnlyOf, coreOnlyHeld, devnetEntry, validateSettings: validate } = await import('./settings.js');
  const { isCoreOnly } = await import('./evaluate.js');
  for (const odd of ['false', 'no', 'true', 1, [], [{ note: 'x' }], false, 0, '', null, undefined]) assert.equal(coreOnlyOf({ coreOnly: odd }), null, JSON.stringify(odd));
  assert.deepEqual(coreOnlyOf({ coreOnly: {} }), { note: '', since: null });
  assert.deepEqual(coreOnlyOf({ coreOnly: { note: 7, since: 'never', extra: 'x'.repeat(5000) } }), { note: '', since: null }, 'only a one-line note and a date come out');
  assert.equal(coreOnlyOf({ coreOnly: { note: 'x'.repeat(5000) } }).note.length, 300);
  assert.equal(coreOnlyHeld({ a: { status: 'ready', coreOnly: true } }, 'a'), true);
  assert.equal(coreOnlyHeld({ a: { status: 'deleted', coreOnly: true } }, 'a'), false, 'a deleted devnet holds nothing: the name can be used again');
  for (const registry of [null, undefined, [], 'x', { a: null }, { a: 'x' }, {}]) assert.equal(coreOnlyHeld(registry, 'a'), false);

  // settings.json cannot declare it: the key is dropped from every network read from there,
  const doc = structuredClone(settings);
  doc.networks[0].coreOnly = { note: 'not from the registry' };
  assert.equal(validate(doc).networks[0].coreOnly, undefined);
  // and an entry that carries it anyway is not a console devnet's.
  const managed = { ...network, coreOnly: { note: 'x' } };
  assert.equal(isCoreOnly(managed), false);
  const down = evaluateNetwork(managed, { hosts: [evo('a', { tenderdash: null })] }, settings);
  assert.equal(down.rows[0].level, 'down');
  assert.equal(projectNetwork(managed, down, { hosts: [] }, false).coreOnly, null);
  assert.equal(isCoreOnly(devnetEntry('devnet-x', { status: 'ready', coreOnly: true })), true);
});

test('a Core-only devnet is held to its Core image and to Core\'s containers, whatever ran there before', async () => {
  const { devnetEntry } = await import('./settings.js');
  const digest = `sha256:${'a'.repeat(64)}`, image3 = `dashpay/dashd:24.1.0-test@${digest}`;
  const n = devnetEntry('devnet-pasta', { status: 'ready', coreNetwork: 'devnet-pq25', images: { core: image3, drive: 'dashpay/drive:5' }, coreOnly: true });
  const healthy = { chain: 'devnet-pq25', blocks: 100, chainLockHeight: 100, synced: true, masternode: { state: 'READY', posePenalty: 0 } };
  const core = { name: 'v-core', repo: 'dashpay/dashd', service: 'core', image: `index.docker.io/dashpay/dashd@${digest}`, digest, running: true, state: 'running' };
  const row = (containers, expected = {}, extra = {}) => evaluateNetwork(n, { endpoints: [{ label: 'Insight', kind: 'http', ok: false, at: new Date().toISOString() }],
    hosts: [{ ...evo('validators-001', { core: healthy, tenderdash: null, dapi: null, containers }), arch: 'arm64', ...extra }] }, settings, Date.now(), {}, expected);
  // An earlier upgrade pinned Drive on this host; Drive is gone on purpose.
  const pinned = { 'validators-001': { drive: { to: 'dashpay/drive:5.1.1', since: '2026-12-05T00:00:00Z' }, core: { to: 'dashpay/dashd:24.0.5', since: '2026-12-05T00:00:00Z' } } };
  const ok = row([core], pinned);
  assert.equal(ok.rows[0].level, 'ok', JSON.stringify(ok.rows[0].reasons));
  assert.deepEqual(ok.rows[0].convergence, [{ component: 'core', status: 'matched', expected: image3 }]);
  assert.equal(ok.level, 'ok', 'a service name listed by a state written earlier is not judged');
  assert.deepEqual(ok.endpoints, []);
  // Another Core image than the entry names is still drift.
  const drift = row([{ ...core, image: 'dashpay/dashd:24.0.5', digest: `sha256:${'b'.repeat(64)}` }]);
  assert.equal(drift.rows[0].level, 'warn');
  assert.ok(drift.rows[0].reasons.some((r) => r.code === 'images'));
  // Core's containers are known by their service too: a miner or Tor from another image, stopped, is a fault.
  for (const k of [{ name: 'w-miner', repo: 'example/cpuminer', service: 'miner' }, { name: 'v-core_tor', repo: 'example/tor', service: 'core_tor' }, { name: 'v-core', repo: 'sha256', service: 'core' }]) {
    const r = row([core, { ...k, image: `${k.repo}:1`, running: false, state: 'exited', exitCode: 1 }]).rows[0];
    assert.equal(r.level, 'down', k.name);
  }
  // Platform that still answers and stands still is not this devnet's fault either.
  assert.equal(row([core], {}, { observation: { platform: { stalledSeconds: 3600 }, core: { stalledSeconds: 0 } } }).rows[0].level, 'ok');
  assert.equal(row([core], {}, { observation: { core: { stalledSeconds: 3600 } } }).rows[0].level, 'down', 'a Core chain that stands still is');
});
