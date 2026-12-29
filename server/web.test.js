import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import fs, { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWeb, ttlCache } from './web.js';
import { requestDevnetKeys } from './devnet-keys.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

async function start(userId = 9920871, extraUsers = [], options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'web-'));
  mkdirSync(join(dataDir, 'state'), { recursive: true });
  writeFileSync(join(dataDir, 'state', 'testnet.json'), JSON.stringify({ generatedAt: new Date().toISOString(), hosts: [
    { name: 'seed-2', role: 'seed', state: 'running', publicIp: '192.0.2.2', instanceId: 'i-0eb19958115adb5d0', probe: { ok: true, at: new Date().toISOString(), data: { core: { chain: 'test', blocks: 10 }, containers: [] } } },
  ] }));
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...structuredClone(DEFAULT_SETTINGS), operators: [...DEFAULT_SETTINGS.operators, ...extraUsers] }));
  const github = async (url) => url.includes('access_token') ? Response.json({ access_token: 't' })
    : url.includes('/users/octocat') ? Response.json({ id: 583231, login: 'octocat', name: 'The Octocat', type: 'User', avatar_url: 'https://avatars.githubusercontent.com/u/583231' })
      : url.includes('/users/') ? new Response('{}', { status: 404 }) : Response.json({ id: userId, login: 'someone' });
  const origin = 'http://127.0.0.1';
  const app = createWeb({ dataDir, origin, mainnetReportToken: 'fixture-mainnet-token', platformSyncReportToken: 'fixture-sync-token', auth: { clientId: 'c', clientSecret: 's', fetcher: github }, fetcher: github, ...options });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (path, opts = {}) => {
    const r = await fetch(base + path, { redirect: 'manual', ...opts, headers: { cookie, origin, ...(opts.headers || {}) } });
    for (const c of r.headers.getSetCookie()) cookie = [cookie, c.split(';')[0]].filter(Boolean).join('; ');
    return r;
  };
  const login = async () => {
    const r = await req('/api/auth/github');
    const state = new URL(r.headers.get('location')).searchParams.get('state');
    await req(`/api/auth/callback?state=${state}&code=x`);
    return (await (await req('/api/session')).json()).csrf;
  };
  return { dataDir, base, req, login, app, cookie: () => cookie, close: () => { app.close(); server.close(); } };
}

test('public board needs no session and hides operator fields', async () => {
  const w = await start();
  try {
    const overview = await (await w.req('/api/overview')).json();
    assert.deepEqual(overview.networks.map((n) => n.name), ['testnet', 'mainnet']);
    const n = await (await w.req('/api/networks/testnet')).json();
    assert.equal(n.hosts[0].name, 'seed-2');
    assert.equal(n.hosts[0].instanceId, undefined);
    assert.equal((await w.req('/api/networks/testnet/ops')).status, 401);
  } finally { w.close(); }
});

test('genesis sync report is token-scoped and appears on its network only', async () => {
  const w = await start();
  try {
    const post = (body, token) => w.req('/api/platform-sync/report', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const body = { schema: 1, network: 'testnet', updatedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), phase: 'following', healthy: true, height: 720000, referenceHeight: 720001,
      run: { id: 'gh-1-1-testnet', result: 'passed', finishedAt: new Date().toISOString(), durationSeconds: 21000, image: { ref: 'dashpay/drive:5.1.0-dev.2', version: '5.1.0-dev.2' }, bytes: { platformRx: 3000000000 } } };
    assert.equal((await w.req('/api/networks/testnet').then((r) => r.json())).genesisSync, null);
    assert.equal((await post(body)).status, 401);
    assert.equal((await post(body, 'fixture-mainnet-token')).status, 401);
    assert.equal((await post({ ...body, network: 'devnet-x' }, 'fixture-sync-token')).status, 400);
    assert.equal((await post(body, 'fixture-sync-token')).status, 202);
    const g = (await (await w.req('/api/networks/testnet')).json()).genesisSync;
    assert.equal(g.run.result, 'passed');
    assert.equal(g.run.image.version, '5.1.0-dev.2');
    assert.equal(g.run.id, undefined);
    assert.equal(g.stale, false);
    assert.equal((await (await w.req('/api/networks/mainnet')).json()).genesisSync, null);
    assert.equal((await post({ ...body, updatedAt: new Date(Date.now() - 60_000).toISOString() }, 'fixture-sync-token')).status, 400);
  } finally { w.close(); }
});

test('mainnet observer report is token-scoped and appears as limited signals', async () => {
  const w = await start();
  try {
    const body = JSON.stringify({ network: 'mainnet', generatedAt: new Date().toISOString(), probeMs: 42,
      core: { chain: 'main', blocks: 200, headers: 200, chainLockHeight: 200, blockTime: Math.floor(Date.now() / 1000), synced: true },
      platform: { height: 300, blockTime: new Date().toISOString(), network: 'evo1', catchingUp: false },
      quorumServer: { status: 200, latencyMs: 12, quorums: 10, banned: 2, enabled: 100 },
      mainnet: { chainLockAgeSeconds: 4, bigBans: 2, coreStall: false, platformStall: false } });
    assert.equal((await w.req('/api/mainnet/report', { method: 'POST', body, headers: { 'content-type': 'application/json' } })).status, 401);
    for (const wrong of ['Bearer fixture-mainnet-tokeN', 'Bearer fixture-mainnet-token-and-more', 'Bearer fixture', 'fixture-mainnet-token', 'Bearer ']) {
      assert.equal((await w.req('/api/mainnet/report', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: wrong } })).status, 401, wrong);
    }
    const report = await w.req('/api/mainnet/report', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-mainnet-token' } });
    assert.equal(report.status, 202);
    const mainnet = await (await w.req('/api/networks/mainnet')).json();
    assert.equal(mainnet.summary.mainnet.platformHeight, 300);
    assert.equal(mainnet.summary.mainnet.bigBans, 2);
    assert.equal(mainnet.hosts[0].mainnet.quorumServer.quorums, 10);
    assert.equal(mainnet.hosts[0].instanceId, undefined);
  } finally { w.close(); }
});

test('operator sign-in queues a validated deployment request; CSRF and non-operators are refused', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    const n = await (await w.req('/api/networks/testnet')).json();
    assert.equal(n.hosts[0].instanceId, 'i-0eb19958115adb5d0');
    const body = JSON.stringify({ action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' } });
    assert.equal((await w.req('/api/networks/testnet/ops', { method: 'POST', body, headers: { 'content-type': 'application/json' } })).status, 403);
    const bad = await w.req('/api/networks/testnet/ops', { method: 'POST', body: JSON.stringify({ action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'evil/x:1' } }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(bad.status, 400);
    const ok = await w.req('/api/networks/testnet/ops', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(ok.status, 202);
    const { id } = await ok.json();
    const files = readdirSync(join(w.dataDir, 'requests'));
    assert.deepEqual(files, [`${id}.json`]);
    const q = JSON.parse(readFileSync(join(w.dataDir, 'requests', files[0]), 'utf8'));
    assert.equal(q.type, 'create');
    assert.deepEqual(q.actor, { id: 9920871, login: 'someone' });
    // Settings are editable by full-access operators and validated server-side.
    const { settings } = await (await w.req('/api/settings')).json();
    settings.pollSeconds = 20;
    const saved = await w.req('/api/settings', { method: 'PUT', body: JSON.stringify({ settings }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(saved.status, 200);
    // A page-wide save never changes access (it has its own endpoints), so a
    // stale or edited operator list cannot lock admins out or revert a grant.
    settings.operators = [{ id: 1, login: 'x', networks: ['*'] }];
    const stale = await w.req('/api/settings', { method: 'PUT', body: JSON.stringify({ settings }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(stale.status, 200);
    assert.ok((await stale.json()).settings.operators.some((o) => o.id === 9920871), 'operators kept from disk');
  } finally { w.close(); }
});

test('signed-in non-operators get the public view only', async () => {
  const w = await start(42);
  try {
    await w.login();
    assert.equal((await w.req('/api/networks/testnet/ops')).status, 403);
    assert.equal((await w.req('/api/settings')).status, 403);
  } finally { w.close(); }
});

test('viewers read granted networks and operations but cannot deploy; admins look up GitHub users', async () => {
  const w = await start(77, [{ id: 77, login: 'viewer', role: 'viewer', networks: ['testnet'] }]);
  try {
    const csrf = await w.login();
    assert.equal((await w.req('/api/networks/testnet/ops')).status, 200);
    const n = await (await w.req('/api/networks/testnet')).json();
    assert.equal(n.hosts[0].instanceId, 'i-0eb19958115adb5d0');
    const post = await w.req('/api/networks/testnet/ops', { method: 'POST', body: JSON.stringify({ action: 'doctor', nodes: ['seed-2'] }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(post.status, 403);
    assert.equal((await w.req('/api/github/users/octocat')).status, 403);
    const me = await (await w.req('/api/me')).json();
    assert.equal(me.role, 'viewer');
    assert.deepEqual(me.operatorOf, []);
    assert.equal(me.allNetworks, false);
  } finally { w.close(); }
  const a = await start();
  try {
    await a.login();
    const u = await (await a.req('/api/github/users/octocat')).json();
    assert.deepEqual([u.id, u.login], [583231, 'octocat']);
    assert.equal((await a.req('/api/github/users/nobody-here')).status, 404);
    assert.equal((await a.req('/api/github/users/bad..name')).status, 400);
  } finally { a.close(); }
});

test('sessions survive a web restart', async () => {
  const w = await start();
  let cookie;
  try {
    await w.login();
    const r = await w.req('/api/me');
    const me = await r.json();
    assert.equal(me.role, 'admin');
    assert.equal(me.allNetworks, true, 'wildcard access covers devnets created after the session loaded');
    cookie = w.cookie();
  } finally { w.close(); }
  await new Promise((r) => setTimeout(r, 300));
  const again = createWeb({ dataDir: w.dataDir, origin: 'http://127.0.0.1', auth: { clientId: 'c', clientSecret: 's' } });
  const server = await new Promise((r) => { const s = again.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const me = await (await fetch(`http://127.0.0.1:${server.address().port}/api/me`, { headers: { cookie } })).json();
    assert.equal(me.role, 'admin');
  } finally { again.close(); server.close(); }
});

test('operation ids are validated before touching the filesystem', async () => {
  const w = await start();
  try {
    await w.login();
    assert.equal((await w.req('/api/ops/..%2Fstate%2Ftestnet')).status, 404);
    assert.equal((await w.req('/api/ops/not-a-uuid/log')).status, 404);
  } finally { w.close(); }
});

test('network operators cannot confirm, cancel or resume lifecycle operations', async () => {
  const w = await start(88, [{ id: 88, login: 'op', role: 'operator', networks: ['testnet'] }]);
  try {
    const csrf = await w.login();
    const id = '0b6f3a52-6d0e-4a36-9d7e-6f1c2b3a4d5e';
    mkdirSync(join(w.dataDir, 'ops'), { recursive: true });
    writeFileSync(join(w.dataDir, 'ops', `${id}.json`), JSON.stringify({ id, network: 'testnet', status: 'review', request: { action: 'platform-reset' }, review: { planId: 'p1' }, steps: [] }));
    for (const type of ['confirm', 'cancel', 'resume']) {
      const r = await w.req(`/api/ops/${id}/${type}`, { method: 'POST', body: JSON.stringify({ planId: 'p1' }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
      assert.equal(r.status, 403, type);
    }
    assert.ok(!readdirSync(join(w.dataDir, 'requests')).length, 'no request reaches the agent');
  } finally { w.close(); }
});

test('faucet promo codes reach network members only', async () => {
  const w = await start(77, [{ id: 77, login: 'viewer', role: 'viewer', networks: ['devnet-bonsai'] }]);
  try {
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-bonsai': { status: 'ready', coreNetwork: 'bonsai-g1', promoCodes: { 'EVONODE-ABCD1234': 4005 } } }));
    assert.equal((await w.req('/api/networks/devnet-bonsai/faucet-codes')).status, 401);
    const pub = JSON.stringify(await (await w.req('/api/overview')).json()) + JSON.stringify(await (await w.req('/api/networks/devnet-bonsai')).json());
    assert.ok(!pub.includes('EVONODE-ABCD1234'), 'codes never in public views');
    await w.login();
    assert.deepEqual((await (await w.req('/api/networks/devnet-bonsai/faucet-codes')).json()).codes, { 'EVONODE-ABCD1234': 4005 });
    assert.equal((await w.req('/api/networks/testnet/faucet-codes')).status, 403);
  } finally { w.close(); }
});

test('access changes save at once and survive a reload; admins cannot lock themselves out', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    const put = (id, body) => w.req(`/api/access/${id}`, { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal((await put(583231, { login: 'octocat', role: 'admin' })).status, 200);
    const onDisk = JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'));
    assert.deepEqual(onDisk.operators.find((o) => o.id === 583231), { id: 583231, login: 'octocat', role: 'admin', networks: ['*'] });
    assert.ok((await (await w.req('/api/settings')).json()).settings.operators.some((o) => o.id === 583231), 'visible after reload');
    assert.equal((await put(583231, { login: 'octocat', role: 'viewer', networks: ['testnet'] })).status, 200);
    assert.equal((await put(9920871, { login: 'someone', role: 'viewer', networks: ['testnet'] })).status, 400, 'own access is not changeable');
    assert.equal((await w.req('/api/access/583231', { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    assert.ok(!JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8')).operators.some((o) => o.id === 583231));
    assert.equal((await w.req('/api/access/583231', { method: 'PUT', body: '{}', headers: { 'content-type': 'application/json' } })).status, 403, 'CSRF required');
  } finally { w.close(); }
});

test('CI: admins issue reporter tokens; reporters post with them; infrastructure pages need access', async () => {
  const w = await start();
  try {
    // Signed out: the sanitized views.
    assert.equal((await (await w.req('/api/ci')).json()).public, true);
    assert.equal((await w.req('/api/aws')).status, 404, 'no inventory yet');
    const csrf = await w.login();
    const created = await w.req('/api/ci/reporters', { method: 'POST', body: JSON.stringify({ label: 'ubuntu-server-2' }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(created.status, 201);
    const { id, token, url } = await created.json();
    assert.equal(url, 'http://127.0.0.1/api/ci/report');
    const body = JSON.stringify({ v: 1, at: '2026-09-29T12:00:00Z', host: { hostname: 'ubuntu-server-2', cpus: 32, load: [0.2, 0.5, 2.4], disks: [] }, runners: [{ key: 'dash-ci-runner', name: 'ubuntu-server-2', kind: 'docker', listening: true, busy: false }],
      jobs: Array.from({ length: 250 }, (_, i) => ({ runner: 'dash-ci-runner', runnerName: 'ubuntu-server-2', name: `job ${i} ${'x'.repeat(200)}`, start: new Date(Date.now() - i * 60_000).toISOString().replace(/\.\d+Z/, 'Z'), result: 'Succeeded' })) });
    const post = (auth) => w.req('/api/ci/report', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: auth } });
    assert.equal((await post('Bearer dcr_nope_0000000000000')).status, 401);
    const ok = await post(`Bearer ${token}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { accepted: 250 });
    const huge = JSON.stringify({ v: 1, host: {}, runners: [], pad: 'x'.repeat(1_100_000) });
    assert.equal((await w.req('/api/ci/report', { method: 'POST', body: huge, headers: { 'content-type': 'application/json' } })).status, 401);
    assert.equal((await w.req('/api/ci/report', { method: 'POST', body: huge, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } })).status, 413);
    const s = await (await w.req('/api/ci')).json();
    assert.equal(s.runners[0].name, 'ubuntu-server-2');
    assert.equal(s.reporters[0].id, id);
    assert.equal((await w.req('/api/aws')).status, 404);
    writeFileSync(join(w.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: 'now', regions: ['us-west-2'], errors: [],
      instances: [{ region: 'us-west-2', id: 'i-0123456789abcdef0', type: 't4g.small', state: 'running', arch: 'arm64', publicIp: '192.0.2.9', tags: { Name: 'dn-testnet-masternode-1', DashNetwork: 'testnet' }, vcpus: 2, memoryMiB: 2048 }],
      volumes: [{ region: 'us-west-2', id: 'vol-1', sizeGiB: 50, type: 'gp3' }], addresses: [{ region: 'us-west-2', publicIp: '192.0.2.9' }], natGateways: [], loadBalancers: [{ region: 'us-west-2', name: 'testnet-alb', type: 'application', dns: 'testnet-alb.elb.amazonaws.com' }],
      lambda: [{ name: 'killdate' }], dynamodb: [], ecr: [{ name: 'rs-dapi', images: 10, bytes: 1e9 }], snapshots: [], cloudfront: [{ aliases: ['quorums.testnet.networks.dash.org'] }], s3: [{ name: 'dash-terraform-state' }],
      costs: { at: 'now', month: '2026-09', monthToDate: 3270.85, monthEndEstimate: 3503.4, lastMonth: 3109.17, byService: [{ service: 'EC2 - Other', amount: 1178.9 }], daily: [] } }));
    assert.equal((await (await w.req('/api/aws')).json()).at, 'now');
    assert.equal((await (await w.req('/api/aws')).json()).instances[0].publicIp, '192.0.2.9', 'members see the inventory');
    assert.equal((await w.req(`/api/ci/reporters/${id}`, { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    // Signed out: resource breakdowns only; the live board keeps costs private.
    await w.req('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': csrf } });
    const pub = await (await w.req('/api/aws')).json();
    assert.equal(pub.public, true);
    assert.deepEqual(pub.byNetwork, [{ label: 'testnet', count: 1, vcpus: 2, memoryGiB: 2 }]);
    assert.equal(pub.costs, undefined);
    const text = JSON.stringify(pub);
    for (const leak of ['192.0.2.9', 'i-0123456789abcdef0', 'dn-testnet-masternode-1', 'testnet-alb', 'elb.amazonaws', 'killdate', 'rs-dapi', 'quorums.testnet', 'dash-terraform-state', 'vol-1'])
      assert.ok(!text.includes(leak), `leaked ${leak}`);
    assert.equal((await post(`Bearer ${token}`)).status, 401);
  } finally { w.close(); }
});

test('console devnet connection files reach members only', async () => {
  const w = await start();
  try {
    const reg = { 'devnet-fixture': { status: 'ready', displayName: 'Fixture', coreNetwork: 'devnet-fixture-g1' } };
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify(reg));
    mkdirSync(join(w.dataDir, 'devnets', 'devnet-fixture'), { recursive: true });
    writeFileSync(join(w.dataDir, 'devnets', 'devnet-fixture', 'config.json'), JSON.stringify({ name: 'devnet-fixture', displayName: 'Fixture',
      core: { devnet: 'fixture-g1', chain: 'devnet-fixture-g1', port: 20001, blockSeconds: 10, minimumDifficultyBlocks: 1000000, highSubsidyBlocks: 500, highSubsidyFactor: 100,
        llmq: { chainlocks: 'llmq_devnet', instantsendDip0024: 'llmq_devnet_dip0024', platform: 'llmq_devnet_platform', mnhf: 'llmq_devnet' }, sporkAddress: 'ySpork', seeds: ['198.51.100.1:20001'] },
      platform: { chainId: 'dash-devnet-fixture-g1', initialProtocolVersion: 14, epochSeconds: 3600, quorums: { validatorSet: {}, chainLock: {}, instantLock: {} }, dapi: ['https://198.51.100.1:1443'] },
      services: {}, faucetAddress: null, images: [], hosts: [{ name: 'validators-001', role: 'validator', instanceId: 'i-1', arch: 'arm64', publicIp: '198.51.100.1', privateIp: '10.42.0.1' }] }));
    assert.equal((await w.req('/api/networks/devnet-fixture/config')).status, 401);
    await w.login();
    const r = await (await w.req('/api/networks/devnet-fixture/config')).json();
    assert.deepEqual(r.files.map((f) => f.name), ['devnet-fixture.conf', 'devnet-fixture.inventory', 'devnet-fixture.yml']);
    assert.match(r.files[0].text, /^devnet=fixture-g1$/m);
    assert.equal((await w.req('/api/networks/testnet/config')).status, 404, 'managed networks have no console connection files');
  } finally { w.close(); }
});

test('issue API is additive, fails visibly when stale, and limits private detail to admins', async () => {
  const w = await start();
  try {
    assert.equal((await w.req('/api/issues')).status, 503);
    mkdirSync(join(w.dataDir, 'incidents'), { recursive: true });
    const issues = [{ id: 'a'.repeat(24), domain: 'network', scope: 'testnet', target: 'PRIVATE-HOST', code: 'host_health', severity: 'critical', status: 'open', evidence: { key: 'PRIVATE-EVIDENCE' } },
      { id: 'b'.repeat(24), domain: 'network', scope: 'hidden-network', target: 'PRIVATE', code: 'host_health', severity: 'critical', status: 'open' }];
    const state = { generatedAt: new Date().toISOString(), issues, sources: { 'network:testnet': { fresh: true } }, outbox: [] };
    writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify(state));
    const anonymous = await w.req('/api/issues'); assert.equal(anonymous.status, 200);
    const text = await anonymous.text(); assert.ok(!text.includes('PRIVATE')); assert.ok(!text.includes('hidden-network'));
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['generatedAt', 'issues', 'schemaVersion', 'stale']);
    const invalid = await w.req('/api/issues', { headers: { authorization: 'Bearer invented' } });
    assert.ok(!(await invalid.text()).includes('PRIVATE'));
    await w.login(); const full = await (await w.req('/api/issues')).json();
    assert.equal(full.issues[0].evidence.key, 'PRIVATE-EVIDENCE');
    assert.deepEqual(Object.keys(full).sort(), ['delivery', 'generatedAt', 'issues', 'maintenance', 'schemaVersion', 'sources', 'stale']);
    assert.deepEqual([full.issues, full.sources, full.delivery], [issues, state.sources, { configured: false, pending: 0, quarantined: 0 }]);
    // A state the release that still sent events wrote: the answer does not repeat what it kept about its receiver.
    writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ ...state, outbox: [{ eventId: 'x:1', issue: issues[0] }], quarantined: [{ event: { issue: issues[0] } }],
      delivery: { configured: true, attempts: 794, error: 'receiver HTTP 502', receiver: { control: { seq: 9, dispatch: 'on', clearSeq: 0 } } } }));
    assert.deepEqual((await (await w.req('/api/issues')).json()).delivery, { configured: false, pending: 0, quarantined: 0 });
  } finally { w.close(); }
});

test('the case list keeps targets and details for administrators, and shows nothing a retired receiver left in the state', async () => {
  const w = await start();
  try {
    const at = new Date().toISOString();
    writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt: at, outbox: [],
      issues: [{ id: 'a'.repeat(24), domain: 'network', scope: 'testnet', target: 'PRIVATE-HOST', code: 'host_health', severity: 'critical', status: 'open', evidence: { reasons: ['PRIVATE-REASON'] } }],
      delivery: { receiver: { remediation: { schemaVersion: 1, generatedAt: at, enabled: true, cases: [
        { issueId: 'a'.repeat(24), workerState: 'completed', lastResponse: { outcome: 'blocked', summary: 'RECEIVER-NOTE' } },
      ] } } } }));
    const anonymous = await w.req('/api/remediation'); assert.equal(anonymous.status, 200);
    assert.doesNotMatch(await anonymous.text(), /PRIVATE|RECEIVER/);
    const invalid = await w.req('/api/remediation', { headers: { authorization: 'Bearer invented' } });
    assert.doesNotMatch(await invalid.text(), /PRIVATE|RECEIVER/);
    await w.login(); const response = await w.req('/api/remediation'), body = await response.text(), full = JSON.parse(body);
    assert.deepEqual([full.public, full.cases[0].stage, full.cases[0].target, full.cases[0].detail], [false, 'open', 'PRIVATE-HOST', 'PRIVATE-REASON']);
    assert.doesNotMatch(body, /RECEIVER/);
  } finally { w.close(); }
});

test('private keys require network operator and CSRF, not admin; grants reload immediately', async () => {
  for (const role of ['operator', 'viewer']) {
    let reads = 0;
    const w = await start(777, [{ id: 777, login: 'keys', role, networks: ['devnet-sakura'] }], { keyReader: async () => { reads++; return { fixturePrivateKey: 'fixture-only' }; } });
    try {
      writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' }, 'devnet-other': { status: 'ready' } }));
      const path = '/api/networks/devnet-sakura/keys';
      assert.equal((await w.req(path, { method: 'POST' })).status, 401);
      const csrf = await w.login(), headers = { 'x-csrf-token': csrf };
      assert.equal((await w.req(path, { method: 'POST' })).status, 403);
      assert.equal((await w.req('/api/networks/devnet-other/keys', { method: 'POST', headers })).status, 403);
      assert.equal((await w.req(path, { method: 'POST', headers: { ...headers, origin: 'https://evil.example' } })).status, 403);
      const response = await w.req(path, { method: 'POST', headers });
      assert.equal(response.status, role === 'operator' ? 200 : 403);
      assert.equal(reads, role === 'operator' ? 1 : 0);
      if (role === 'operator') {
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal((await response.json()).fixturePrivateKey, 'fixture-only');
        const settings = JSON.parse(readFileSync(join(w.dataDir, 'settings.json')));
        settings.operators = settings.operators.filter(x => x.id !== 777);
        writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify(settings));
        assert.equal((await w.req(path, { method: 'POST', headers })).status, 403);
        assert.equal(reads, 1);
      }
    } finally { w.close(); }
  }
});

test('key route excludes Mainnet/Testnet and suppresses internal errors', async () => {
  let reads = 0;
  const w = await start(9920871, [], { keyReader: async () => { reads++; throw Error('secret fixture must never escape'); } });
  try {
    const csrf = await w.login(), headers = { 'x-csrf-token': csrf };
    for (const network of ['mainnet', 'testnet']) assert.equal((await w.req(`/api/networks/${network}/keys`, { method: 'POST', headers })).status, 404);
    assert.equal(reads, 0);
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' } }));
    const response = await w.req('/api/networks/devnet-sakura/keys', { method: 'POST', headers });
    assert.equal(response.status, 503); assert.ok(!(await response.text()).includes('secret fixture'));
  } finally { w.close(); }
});

test('key route names a missing key service instead of blaming the devnet', async () => {
  // Default reader, no socket configured: what a web container rolled without the keys overlay sees.
  const w = await start(9920871, [], { keySocket: '' });
  try {
    const csrf = await w.login(), headers = { 'x-csrf-token': csrf };
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' } }));
    const response = await w.req('/api/networks/devnet-sakura/keys', { method: 'POST', headers });
    assert.equal(response.status, 503);
    const { error } = await response.json();
    assert.match(error, /key service is not running/); assert.doesNotMatch(error, /must be idle/);
  } finally { w.close(); }
});

test('key reader marks an absent or unreachable socket, and only that, as a service fault', async () => {
  await assert.rejects(requestDevnetKeys('', 'devnet-sakura', { id: 1 }), { code: 'key-service-down' });
  await assert.rejects(requestDevnetKeys(join(tmpdir(), `absent-${process.pid}-keys.sock`), 'devnet-sakura', { id: 1 }), { code: 'key-service-down' });
});

test('the repair switch is administrator-only, CSRF-protected, off by default, and triage answers with its file alone', async () => {
  const post = (w, path, body, csrf) => w.req(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(csrf ? { 'x-csrf-token': csrf } : {}) } });
  const file = (w) => join(w.dataDir, 'remediation-control.json');
  const stored = (w) => JSON.parse(readFileSync(file(w), 'utf8'));
  const fixing = async (w) => (await (await w.req('/api/remediation/triage')).json()).fixing;
  const w = await start();
  try {
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: true })).status, 401);
    assert.equal(await fixing(w), 'off', 'no file: off, also for a visitor without an account');
    const csrf = await w.login();
    assert.deepEqual([await fixing(w), (await (await w.req('/api/remediation')).json()).control.requested], ['off', 'off']);
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: true })).status, 403, 'a session without the CSRF token is refused');
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: 'yes' }, csrf)).status, 400);
    const switched = await post(w, '/api/remediation/dispatch', { enabled: true }, csrf);
    assert.equal(switched.status, 200);
    // The switch is `master` in the file. `dispatch` is what the release before
    // this one would read after a rollback, and it repairs everything on "on":
    // with nothing set to Repair it must read "off".
    assert.deepEqual(Object.keys(stored(w)).sort(), ['clearSeq', 'dispatch', 'master', 'schemaVersion', 'seq', 'updatedAt', 'updatedBy']);
    assert.deepEqual([stored(w).seq, stored(w).master, stored(w).dispatch, stored(w).clearSeq, stored(w).updatedBy], [1, 'on', 'off', 0, 'someone']);
    const switchedBody = (await switched.json()).control;
    assert.deepEqual({ schemaVersion: switchedBody.schemaVersion, seq: switchedBody.seq, dispatch: 'off', clearSeq: switchedBody.clearSeq, updatedAt: switchedBody.updatedAt, updatedBy: switchedBody.updatedBy, master: switchedBody.dispatch }, stored(w));
    assert.equal(switchedBody.policy.defaults.network, 'observe');
    const view = await (await w.req('/api/remediation')).json();
    assert.deepEqual([await fixing(w), view.control.requested, view.control.changedBy], ['on', 'on', 'someone']);
    // The retired receiver's last acknowledgement, kept in a state by the
    // release that still asked it: a higher sequence, and it says off. It is
    // not asked. The switch is on because its file says on.
    mkdirSync(join(w.dataDir, 'incidents'), { recursive: true });
    const left = (control) => writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt: new Date().toISOString(), issues: [], sources: {}, outbox: [],
      delivery: { lastAckAt: new Date().toISOString(), receiver: { control } } }));
    left({ seq: 9, dispatch: 'off', clearSeq: 4, localEnabled: true });
    assert.deepEqual([await fixing(w), (await (await w.req('/api/remediation')).json()).control.requested], ['on', 'on']);
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: false }, csrf)).status, 200);
    assert.deepEqual([stored(w).seq, stored(w).dispatch, stored(w).clearSeq, await fixing(w)], [2, 'off', 0, 'off'], 'numbered from the file, not from the receiver');
    // And the other way round: the receiver last said on, the file says off, is lost, or is damaged. Off.
    left({ seq: 9, dispatch: 'on', clearSeq: 4, localEnabled: true });
    assert.equal(await fixing(w), 'off');
    rmSync(file(w));
    assert.deepEqual([await fixing(w), (await (await w.req('/api/remediation')).json()).control.requested], ['off', 'off'], 'a missing file is off');
    for (const damaged of ['not json', JSON.stringify({ dispatch: 'on' }), JSON.stringify({ seq: 1, dispatch: 'on', clearSeq: 5 })]) {
      writeFileSync(file(w), damaged);
      assert.equal(await fixing(w), 'off', damaged);
    }
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: true }, csrf)).status, 200);
    assert.deepEqual([stored(w).seq, stored(w).master, await fixing(w)], [1, 'on', 'on'], 'a damaged file starts again from zero');
    assert.equal((await post(w, '/api/remediation/clear', undefined, csrf)).status, 404, 'there is no queue to clear any more');
    // Granular policy route: admin + CSRF only, updates control and keeps catalog out of public triage view.
    const patch = (path, body, token) => w.req(path, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { 'x-csrf-token': token } : {}) } });
    assert.equal((await patch('/api/remediation/policy', { targets: { 'network:mainnet': 'repair' } })).status, 403, 'policy requires CSRF');
    assert.equal((await patch('/api/remediation/policy', { targets: { 'bad:key': 'repair' } }, csrf)).status, 400);
    const updated = await patch('/api/remediation/policy', { defaults: { devnet: 'mute' }, targets: { 'network:mainnet': 'repair', 'network:testnet': 'repair' } }, csrf);
    assert.equal(updated.status, 200);
    const upBody = await updated.json();
    assert.equal(upBody.control.policy.targets['network:mainnet'], 'repair');
    assert.equal(upBody.control.policy.defaults.devnet, 'mute');
    const adminTriage = await (await w.req('/api/remediation/triage')).json();
    assert.equal(adminTriage.control.policy.targets['network:testnet'], 'repair');
    assert.ok(Array.isArray(adminTriage.catalog?.networks), 'admin view carries policy target catalog');
    assert.deepEqual(adminTriage.catalog.websites.filter((s) => s.startsWith('yap')), ['yap.pr', 'yappr.pages.dev']);
    // The page asks for this answer every few seconds and after every click.
    // Its catalog must not be built from the CI summary (hour strips over every
    // job: seconds of the one thread on the live data), and the list of
    // repositories with CI activity is read once in five minutes, not per answer.
    const ciOf = w.app.ci, summary = ciOf.summary, repos = ciOf.repos;
    let summaries = 0, listings = 0;
    ciOf.summary = (...a) => { summaries++; return summary(...a); };
    ciOf.repos = () => { listings++; return [...repos(), 'dashpay/only-in-the-job-history']; };
    try {
      for (let i = 0; i < 3; i++) assert.ok(Array.isArray((await (await w.req('/api/remediation/triage')).json()).catalog?.ciRepos));
      assert.equal(summaries, 0, 'the catalog does not compute the CI summary');
      assert.ok(listings <= 1, `the repository list is kept between answers (read ${listings} times in three)`);
    } finally { ciOf.summary = summary; ciOf.repos = repos; }
    // Unauthenticated visitor sees no control policy or target catalog.
    const pubTriage = await (await fetch(`${w.base}/api/remediation/triage`)).json();
    assert.equal(pubTriage.public, true);
    assert.equal(pubTriage.control, undefined);
    assert.equal(pubTriage.catalog, undefined);
    assert.deepEqual([pubTriage.muted, pubTriage.counts.muted, pubTriage.master], [undefined, undefined, undefined]);
    // PATCH merges; it cannot be told to replace, and takes no field it does not know.
    assert.equal((await patch('/api/remediation/policy', { replace: true, targets: { 'network:devnet-x': 'mute' } }, csrf)).status, 400);
    assert.equal(stored(w).policy.targets['network:testnet'], 'repair', 'nothing was wiped');
    assert.equal((await patch('/api/remediation/policy', { enabled: false, dispatch: 'on' }, csrf)).status, 400, 'two words for the switch that disagree');
    const refused = await patch('/api/remediation/policy', { targets: { 'network:Mainnet': 'observe' } }, csrf);
    assert.deepEqual([refused.status, (await refused.json()).error.includes('network:Mainnet')], [400, true], 'a key that can never match is refused by name');
    // PUT is the whole policy.
    const put = await w.req('/api/remediation/policy', { method: 'PUT', body: JSON.stringify({ targets: { 'network:devnet-x': 'mute' } }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.deepEqual([put.status, (await put.json()).control.policy.targets], [200, { 'network:devnet-x': 'mute' }]);
    // A policy file edited by hand with an entry that cannot be read: the switch is not put on over it.
    writeFileSync(file(w), JSON.stringify({ schemaVersion: 1, seq: 20, dispatch: 'off', master: 'on', clearSeq: 0, policy: { targets: { 'network:mainnet': 'mute', 'netwrok:testnet': 'mute' } } }));
    const over = await post(w, '/api/remediation/dispatch', { enabled: true }, csrf);
    assert.deepEqual([over.status, (await over.json()).error.includes('netwrok:testnet')], [400, true]);
    assert.deepEqual((await (await w.req('/api/remediation/triage')).json()).control.damaged, ['targets.netwrok:testnet']);
    // Nor through the policy routes, which would drop the entry and switch on in one write.
    const damagedFile = readFileSync(file(w), 'utf8');
    for (const method of ['PATCH', 'PUT']) {
      const sneaked = await w.req('/api/remediation/policy', { method, body: JSON.stringify({ enabled: true }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
      assert.deepEqual([sneaked.status, (await sneaked.json()).error.includes('netwrok:testnet'), readFileSync(file(w), 'utf8') === damagedFile], [400, true, true], method);
    }
    const resaved = await patch('/api/remediation/policy', {}, csrf);
    assert.deepEqual([resaved.status, (await resaved.json()).control.dropped, stored(w).policy.targets], [200, ['targets.netwrok:testnet'], { 'network:mainnet': 'mute' }]);
    assert.equal((await post(w, '/api/remediation/dispatch', { enabled: true }, csrf)).status, 200);
  } finally { w.close(); }
  // A change that is saved is answered as saved, whatever the look afterwards runs into.
  let armed = false;
  const clock = () => {
    if (armed && /\brefresh\b/.test(new Error().stack)) { armed = false; throw new Error('the look after the write failed'); }
    return Date.now();
  };
  const faulty = await start(9920871, [], { clock });
  try {
    const csrf = await faulty.login();
    const send = (method, path, body) => faulty.req(path, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    armed = true;
    const changed = await send('PATCH', '/api/remediation/policy', { targets: { 'network:testnet': 'mute' } });
    assert.deepEqual([changed.status, armed, (await changed.json()).control.policy.targets, stored(faulty).policy.targets], [200, false, { 'network:testnet': 'mute' }, { 'network:testnet': 'mute' }]);
    armed = true;
    const switchedOn = await send('POST', '/api/remediation/dispatch', { enabled: true });
    assert.deepEqual([switchedOn.status, armed, (await switchedOn.json()).control.dispatch, stored(faulty).master], [200, false, 'on', 'on']);
  } finally { faulty.close(); }
  const member = await start(42);
  try {
    const csrf = await member.login();
    assert.equal((await post(member, '/api/remediation/dispatch', { enabled: true }, csrf)).status, 403);
    assert.equal((await member.req('/api/remediation/policy', { method: 'PATCH', body: JSON.stringify({ targets: { 'network:testnet': 'repair' } }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } })).status, 403);
    assert.equal((await (await member.req('/api/remediation')).json()).control.changedBy, undefined);
  } finally { member.close(); }
});

test('Actions queue: signed org webhook in, public and member views out', async () => {
  const w = await start(9920871, [], { ciQueue: { secret: 'hook-secret' } });
  try {
    const send = (event, payload, secret = 'hook-secret') => {
      const body = JSON.stringify(payload);
      return w.req('/api/ci/github-webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': event,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } });
    };
    const job = (id, name, priv) => ({ action: 'queued', organization: { login: 'dashpay' }, repository: { full_name: name, private: priv },
      workflow_job: { id, run_id: id, status: 'queued', name: 'lint', workflow_name: 'CI', labels: ['dash-x64-light'], created_at: new Date().toISOString(), head_branch: 'feat/a' } });
    assert.equal((await send('ping', { zen: 'hi' })).status, 200);
    assert.equal((await send('workflow_job', job(1, 'dashpay/dash', false), 'wrong')).status, 401);
    assert.equal((await send('workflow_job', job(1, 'dashpay/dash', false))).status, 200);
    assert.equal((await send('workflow_job', job(2, 'dashpay/hotfix', true))).status, 200);
    assert.equal((await send('workflow_run', { action: 'requested' })).status, 202);
    const pub = await (await w.req('/api/ci/queue')).json();
    assert.equal(pub.public, true);
    assert.deepEqual(pub.waiting.map((j) => j.repo), ['dashpay/dash']);
    assert.equal(pub.waiting[0].branch, undefined);
    await w.login();
    const full = await (await w.req('/api/ci/queue')).json();
    assert.equal(full.public, false);
    assert.deepEqual(full.waiting.map((j) => j.repo).sort(), ['dashpay/dash', 'dashpay/hotfix']);
    const cap = await (await w.req('/api/ci/queue/capacity?window=24h')).json();
    assert.deepEqual([cap.public, cap.window], [false, '24h']);
    assert.deepEqual(cap.labels.map((g) => g.labels), [['dash-x64-light']]);
  } finally { w.close(); }
  const anon = await start(9920871, [], { ciQueue: { secret: 'hook-secret' } });
  try {
    const cap = await (await anon.req('/api/ci/queue/capacity?window=14d')).json();
    assert.deepEqual([cap.public, cap.window], [true, '14d']);
  } finally { anon.close(); }
});

test('CI history: what the webhook delivers is answered from its own thread, by who asks', async () => {
  const w = await start(9920871, [], { ciQueue: { secret: 'hook-secret' } });
  try {
    const send = (event, payload) => {
      const body = JSON.stringify({ organization: { login: 'dashpay' }, ...payload });
      return w.req('/api/ci/github-webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}` } });
    };
    const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
    const finished = async (id, name, priv) => {
      const repository = { full_name: name, private: priv };
      await send('workflow_run', { action: 'completed', repository, workflow_run: { id, name: 'CI', path: '.github/workflows/ci.yml', event: 'push', actor: { login: 'someone-real' }, head_branch: 'feat/a', status: 'completed', conclusion: 'failure', created_at: ago(20) } });
      const r = await send('workflow_job', { action: 'completed', repository, workflow_job: { id, run_id: id, run_attempt: 1, status: 'completed', conclusion: 'failure', name: 'lint', workflow_name: 'CI', labels: ['x'], runner_name: 'box-1', runner_group_name: 'Default', head_branch: 'feat/a',
        created_at: ago(20), started_at: ago(15), completed_at: ago(5), steps: [{ name: 'Run lint', conclusion: 'failure', started_at: ago(14), completed_at: ago(6) }] } });
      assert.equal(r.status, 200);
    };
    await finished(1, 'dashpay/dash', false);
    await finished(2, 'dashpay/hotfix', true);
    const get = async (path) => { const r = await w.req(path); assert.equal(r.status, 200, path); return r.json(); };
    const paths = ['usage?window=24h&by=file', 'usage?window=24h&by=actor', 'jobs?window=24h', 'steps?window=24h', 'failures?window=24h', 'workflows?window=24h', 'caches', 'attention'];
    const pub = JSON.stringify(await Promise.all(paths.map((p) => get(`/api/ci/${p}`))));
    assert.ok(!/hotfix|someone-real|feat\/a|box-1/.test(pub), 'a visitor is told of no private repository, person, branch or runner');
    assert.deepEqual((await get('/api/ci/usage?window=24h&by=file')).rows.map((r) => [r.repo, r.file, r.runnerSec, r.failRate]), [['dashpay/dash', '.github/workflows/ci.yml', 600, 1]]);
    assert.equal((await get('/api/ci/jobs?window=24h&mode=failed')).jobs[0].step, 'Run lint');
    assert.equal((await get('/api/ci/usage?window=nonsense&by=__proto__&repo[]=x')).window, '7d');
    await w.login();
    assert.deepEqual((await get('/api/ci/usage?window=24h&by=repo')).rows.map((r) => r.repo).sort(), ['dashpay/dash', 'dashpay/hotfix']);
    assert.deepEqual((await get('/api/ci/usage?window=24h&by=runner')).rows.map((r) => r.runner), ['box-1']);
  } finally { w.close(); }
});

test('Actions queue webhook is off without a secret', async () => {
  const w = await start();
  try {
    assert.equal((await w.req('/api/ci/github-webhook', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-github-event': 'ping' } })).status, 404);
    assert.deepEqual((await (await w.req('/api/ci/queue')).json()).configured, { webhook: false, sweep: null });
  } finally { w.close(); }
});

test('Actions queue: private changes are announced to members only', async () => {
  const w = await start(9920871, [], { ciQueue: { secret: 'hook-secret' } });
  const streams = [];
  try {
    const send = (id, priv) => {
      const body = JSON.stringify({ action: 'queued', organization: { login: 'dashpay' }, repository: { full_name: priv ? 'dashpay/hotfix' : 'dashpay/dash', private: priv },
        workflow_job: { id, run_id: id, status: 'queued', name: 'lint', workflow_name: 'CI', labels: ['x'], created_at: new Date().toISOString() } });
      return w.req('/api/ci/github-webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}` } });
    };
    // Collects the event types one stream receives.
    const listen = async (cookie) => {
      const ctl = new AbortController();
      const r = await w.req('/api/stream', { headers: cookie ? {} : { cookie: '' }, signal: ctl.signal });
      const seen = [];
      (async () => { try { for await (const chunk of r.body) for (const m of String(Buffer.from(chunk)).matchAll(/^event: (\S+)/gm)) seen.push(m[1]); } catch { /* aborted */ } })();
      streams.push(ctl);
      return seen;
    };
    const anon = await listen(false);
    await w.login();
    const member = await listen(true);
    const settle = () => new Promise((r) => setTimeout(r, 1300)); // notices are debounced by 1 s
    await send(1, true);
    await settle();
    assert.deepEqual([member.includes('ci-queue'), anon.includes('ci-queue')], [true, false]);
    await send(2, false);
    await settle();
    assert.equal(anon.includes('ci-queue'), true);
  } finally { for (const s of streams) s.abort(); w.close(); }
});

test('a deleted devnet no longer blocks its name in the new-devnet form', async () => {
  const w = await start();
  try {
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'deleted' }, 'devnet-bonsai': { status: 'ready' }, 'devnet-stuck': { status: 'deleting' } }));
    await w.login();
    const { existing } = await (await w.req('/api/devnets/defaults')).json();
    assert.equal(existing.includes('devnet-sakura'), false);
    assert.ok(existing.includes('devnet-bonsai') && existing.includes('devnet-stuck') && existing.includes('testnet'));
  } finally { w.close(); }
});

test('public projection cache keeps its 15 s lifetime and evicts expired keys on insert', () => {
  let now = 0, calls = 0;
  const cached = ttlCache(() => now);
  for (const at of ['a', 'b']) for (const view of ['public', 'signed-in']) cached(`aws|${view}|${at}`, () => ++calls);
  assert.equal(cached('aws|public|a', () => ++calls), 1, 'a live entry is reused');
  now = 14_999;
  assert.equal(cached('ci', () => ++calls), 5);
  assert.equal(cached.size(), 5, 'nothing is evicted before it expires');
  now = 15_000;
  assert.equal(cached('aws|public|c', () => ++calls), 6);
  assert.equal(cached.size(), 2, 'entries from the previous inventory are gone');
  assert.equal(cached('ci', () => ++calls), 5);
  cached.delete('ci');
  assert.equal(cached('ci', () => ++calls), 7);
});

// A bot: no cookie jar, no Origin header, only the bearer token.
const bot = (w, token) => (path, opts = {}) => fetch(w.base + path, { ...opts, headers: { ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) } });
const issueToken = async (w, csrf, body) => {
  const r = await w.req('/api/tokens', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
  return { status: r.status, ...(await r.json()) };
};

test('API tokens: an admin issues one; a bot queues and confirms operations with it, without a session or CSRF', async () => {
  const w = await start();
  try {
    assert.equal((await w.req('/api/tokens')).status, 401, 'signed out');
    const csrf = await w.login();
    assert.equal((await w.req('/api/tokens', { method: 'POST', body: JSON.stringify({ label: 'infraclaw', role: 'admin' }), headers: { 'content-type': 'application/json' } })).status, 403, 'CSRF required to issue');
    assert.equal((await issueToken(w, csrf, { label: '', role: 'admin' })).status, 400);
    assert.equal((await issueToken(w, csrf, { label: 'x', role: 'root' })).status, 400);
    assert.equal((await issueToken(w, csrf, { label: 'x', role: 'operator', networks: [] })).status, 400);
    assert.equal((await issueToken(w, csrf, { label: 'x', role: 'operator', networks: ['testnet'], expiresDays: 0 })).status, 400);
    const issued = await issueToken(w, csrf, { label: 'infraclaw', role: 'admin', networks: ['testnet'] });
    assert.equal(issued.status, 201);
    assert.match(issued.token, /^dst_[a-f0-9]{8}_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual([issued.role, issued.networks, issued.owner], ['admin', ['*'], { id: 9920871, login: 'someone' }]);
    // Only the hash is kept, and the list never returns the token.
    const stored = readFileSync(join(w.dataDir, 'api-tokens.json'), 'utf8');
    // The secret is base64url and may itself contain or start with an underscore.
    const secret = issued.token.slice(`dst_${issued.id}_`.length);
    assert.equal(secret.length, 43);
    assert.ok(!stored.includes(issued.token) && !stored.includes(secret));
    const listed = await (await w.req('/api/tokens')).json();
    assert.deepEqual(listed.tokens.map((t) => [t.id, t.label, t.token]), [[issued.id, 'infraclaw', undefined]]);

    const call = bot(w, issued.token);
    const me = await (await call('/api/me')).json();
    assert.deepEqual(me.user, { id: 9920871, login: 'someone', token: issued.id });
    assert.deepEqual([me.role, me.admin, me.allNetworks], ['admin', true, true]);
    assert.equal((await (await call('/api/networks/testnet')).json()).hosts[0].instanceId, 'i-0eb19958115adb5d0', 'member detail');
    const body = JSON.stringify({ action: 'upgrade', nodes: ['seed-2'], components: ['tenderdash'], images: { tenderdash: 'dashpay/tenderdash:1.8.2' } });
    assert.equal((await bot(w)('/api/networks/testnet/ops', { method: 'POST', body })).status, 401, 'no token, no session');
    const queued = await call('/api/networks/testnet/ops', { method: 'POST', body });
    assert.equal(queued.status, 202);
    const { id } = await queued.json();
    const q = JSON.parse(readFileSync(join(w.dataDir, 'requests', `${id}.json`), 'utf8'));
    assert.deepEqual(q.actor, { id: 9920871, login: 'someone', token: issued.id }, 'the account, and the token it acted through; never the grant');
    // Review, then confirm with the plan id, as the console does.
    mkdirSync(join(w.dataDir, 'ops'), { recursive: true });
    writeFileSync(join(w.dataDir, 'ops', `${id}.json`), JSON.stringify({ id, network: 'testnet', status: 'review', review: { planId: 'plan-1' }, request: { action: 'upgrade' }, createdAt: new Date().toISOString() }));
    assert.equal((await (await call(`/api/ops/${id}`)).json()).status, 'review');
    assert.equal((await call(`/api/ops/${id}/confirm`, { method: 'POST', body: JSON.stringify({ planId: 'stale' }) })).status, 409);
    assert.equal((await call(`/api/ops/${id}/confirm`, { method: 'POST', body: JSON.stringify({ planId: 'plan-1' }) })).status, 202);
    const confirm = readdirSync(join(w.dataDir, 'requests')).find((f) => f.startsWith(`${id}.confirm-`));
    assert.deepEqual(JSON.parse(readFileSync(join(w.dataDir, 'requests', confirm), 'utf8')).actor, { id: 9920871, login: 'someone', token: issued.id });
    assert.ok((await (await w.req('/api/tokens')).json()).tokens[0].lastUsedAt, 'use is recorded');

    // A presented token is that token or nothing: a wrong one never falls back to the browser session.
    const wrong = `${issued.token.slice(0, -1)}${issued.token.endsWith('A') ? 'B' : 'A'}`;
    assert.equal((await w.req('/api/me', { headers: { authorization: `Bearer ${wrong}` } })).status, 401);
    assert.equal((await bot(w, 'dst_nope')('/api/overview')).status, 401);
    // Revoked: dead at once.
    assert.equal((await w.req('/api/tokens/ffffffff', { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 404);
    assert.equal((await w.req(`/api/tokens/${issued.id}`, { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    assert.equal((await call('/api/me')).status, 401);
    assert.equal((await call('/api/networks/testnet/ops', { method: 'POST', body })).status, 401);
  } finally { w.close(); }
});

test('private devnet keys: an admin token or one issued for them, only on its devnets, only what it asks for', async () => {
  const seen = [];
  const w = await start(9920871, [], { keyReader: async (socket, network, user, want) => {
    seen.push({ network, want });
    if (want.nodes?.includes('validators-099')) throw Object.assign(Error('x'), { code: 'key-nodes' });
    if (want.nodes?.includes('validators-098')) throw Object.assign(Error('x'), { code: 'key-service-busy' });
    return { fixturePrivateKey: 'fixture-only' };
  } });
  try {
    const csrf = await w.login();
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' }, 'devnet-other': { status: 'ready' } }));
    const post = (call, network, body) => call(`/api/networks/${network}/keys`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal((await issueToken(w, csrf, { label: 'x', role: 'viewer', networks: ['*'], devnetKeys: 'yes' })).status, 400);
    const plain = await issueToken(w, csrf, { label: 'plain operator', role: 'operator', networks: ['*'] });
    const qa = await issueToken(w, csrf, { label: 'qa', role: 'viewer', networks: ['devnet-sakura', 'testnet'], devnetKeys: true });
    assert.deepEqual([plain.devnetKeys, qa.devnetKeys], [false, true]);

    // An operator token without the grant, as every one issued before it existed, reads nothing.
    const refused = await post(bot(w, plain.token), 'devnet-sakura');
    assert.equal(refused.status, 403); assert.match((await refused.json()).error, /not issued with access/);
    const call = bot(w, qa.token);
    assert.equal((await post(call, 'devnet-other')).status, 403, 'a devnet it was not issued for');
    assert.equal((await post(call, 'testnet')).status, 404, 'never testnet, even when its networks name it');
    assert.equal((await post(call, 'devnet-sakura', { keys: ['voting', 'rpc'] })).status, 400);
    assert.equal((await post(call, 'devnet-sakura', { nodes: ['../x'] })).status, 400);
    assert.deepEqual(seen, [], 'nothing refused reached the key service');

    const ok = await post(call, 'devnet-sakura', { keys: ['voting'], nodes: ['validators-001'] });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'private, no-store');
    assert.equal((await ok.json()).fixturePrivateKey, 'fixture-only');
    assert.deepEqual(seen, [{ network: 'devnet-sakura', want: { keys: ['voting'], nodes: ['validators-001'] } }]);
    assert.equal((await post(call, 'devnet-sakura', { nodes: ['validators-099'] })).status, 400);
    const busy = await post(call, 'devnet-sakura', { nodes: ['validators-098'] });
    assert.deepEqual([busy.status, busy.headers.get('retry-after')], [429, '15']);
    // The viewer role stays a viewer: keys, and no operation.
    assert.equal((await call('/api/networks/devnet-sakura/ops', { method: 'POST', body: JSON.stringify({ action: 'doctor', nodes: [] }) })).status, 403);
  } finally { w.close(); }
});

test('private devnet keys: every admin token reads them, one stored before the grant existed too', async () => {
  const seen = [];
  const w = await start(9920871, [], { keyReader: async (socket, network, user, want) => { seen.push([network, want]); return { fixturePrivateKey: 'fixture-only' }; } });
  try {
    const csrf = await w.login();
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' } }));
    const { id, token, devnetKeys } = await issueToken(w, csrf, { label: 'admin', role: 'admin' });
    assert.equal(devnetKeys, true);
    assert.ok(!('devnetKeys' in JSON.parse(readFileSync(join(w.dataDir, 'api-tokens.json'), 'utf8'))[id]), 'by its role, nothing extra is stored');
    const call = bot(w, token);
    assert.equal((await call('/api/networks/devnet-sakura/keys', { method: 'POST' })).status, 200);
    assert.deepEqual(seen, [['devnet-sakura', { keys: null, nodes: null }]]);
    for (const network of ['testnet', 'mainnet']) assert.equal((await call(`/api/networks/${network}/keys`, { method: 'POST' })).status, 404);
    assert.equal(seen.length, 1);
  } finally { w.close(); }
});

test('private devnet keys: a request that is not understood is refused, never read as every key', async () => {
  let reads = 0;
  const open = async () => {
    const w = await start(9920871, [], { keyReader: async () => { reads++; return {}; } });
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' } }));
    const { token } = await issueToken(w, await w.login(), { label: 'admin', role: 'admin' });
    return { w, send: (body, type) => fetch(`${w.base}/api/networks/devnet-sakura/keys`, { method: 'POST', body, headers: { authorization: `Bearer ${token}`, ...(type ? { 'content-type': type } : {}) } }) };
  };
  const a = await open(), b = await open();
  try {
    const voting = '{"keys":["voting"]}';
    // What curl -d sends without a header, then plain text and none at all.
    for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'application/octet-stream']) {
      const r = await a.send(voting, type); assert.equal(r.status, 400, type); assert.match((await r.json()).error, /application\/json/);
    }
    for (const body of ['{"key":["voting"]}', '["voting"]', '{"keys":["voting"],"node":["v1"]}']) assert.equal((await a.send(body, 'application/json')).status, 400, body);
    assert.equal(reads, 0);
    const limited = await a.send('{}', 'application/json');
    assert.equal(limited.status, 429); assert.match((await limited.json()).error, /six/); assert.ok(limited.headers.get('retry-after'));
    // Nothing sent and an empty object are every key, as the page asks for it.
    assert.equal((await b.send(undefined)).status, 200);
    assert.equal((await b.send('{}', 'application/json')).status, 200);
    assert.equal(reads, 2);
  } finally { a.w.close(); b.w.close(); }
});

test('private devnet keys: a token revoked while the keys are read gets none', async () => {
  let revoke;
  const w = await start(9920871, [], { keyReader: async () => { await revoke(); return { fixturePrivateKey: 'fixture-only' }; } });
  try {
    const csrf = await w.login();
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-sakura': { status: 'ready' } }));
    const { id, token } = await issueToken(w, csrf, { label: 'qa', role: 'operator', networks: ['devnet-sakura'], devnetKeys: true });
    revoke = () => w.req(`/api/tokens/${id}`, { method: 'DELETE', headers: { 'x-csrf-token': csrf } });
    const r = await bot(w, token)('/api/networks/devnet-sakura/keys', { method: 'POST' });
    assert.equal(r.status, 403); assert.ok(!(await r.text()).includes('fixture-only'));
  } finally { w.close(); }
});

test('API tokens operate networks only: no settings, access, tokens, CI reporters or activity clear', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-palmatum': { status: 'ready', coreNetwork: 'palmatum-g1' } }));
    const { token } = await issueToken(w, csrf, { label: 'admin bot', role: 'admin' });
    const call = bot(w, token);
    const { settings } = await (await call('/api/settings')).json();
    assert.ok(settings.networks.length, 'settings are readable');
    const refused = [
      ['PUT', '/api/settings', { settings }], ['PUT', '/api/access/583231', { login: 'octocat', role: 'admin' }], ['DELETE', '/api/access/9920871'],
      ['GET', '/api/tokens'], ['POST', '/api/tokens', { label: 'more', role: 'admin' }], ['DELETE', '/api/tokens/00000000'],
      ['POST', '/api/remediation/activity/clear', {}], ['POST', '/api/ci/reporters', { label: 'h' }],
    ];
    for (const [method, path, body] of refused) {
      // Even with the admin's own cookie and CSRF value attached, a token request stays a token request.
      const r = await w.req(path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-csrf-token': csrf } });
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.match((await r.json()).error, /signed-in account/, `${method} ${path}`);
    }
    assert.equal(Object.keys(JSON.parse(readFileSync(join(w.dataDir, 'api-tokens.json'), 'utf8'))).length, 1);
    assert.equal((await call('/api/auth/logout', { method: 'POST' })).status, 403);
    // Admin tokens do manage devnet lifecycle and Platform resets, which is what a bot is for.
    const reset = await call('/api/networks/devnet-palmatum/ops', { method: 'POST', body: JSON.stringify({ action: 'platform-reset', images: { drive: 'dashpay/drive:5.0.3' }, options: { genesisProtocolVersion: 14 } }) });
    assert.equal(reset.status, 202);
  } finally { w.close(); }
});

test('API tokens: an admin token changes the versions a new devnet starts with, and nothing else in the settings', async () => {
  const w = await start(9920871, [{ id: 77, login: 'op', role: 'operator', networks: ['*'] }]);
  try {
    const path = '/api/settings/devnet-versions';
    const send = (call, body, headers = {}) => call(path, { method: 'PATCH', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
    const file = () => JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'));
    const insight = { services: { insightImage: 'dashpay/insight:4.0.12' } };
    assert.equal((await send(bot(w), insight)).status, 401, 'signed out, no token');
    const csrf = await w.login();
    // A settings file as a running console has it: a block and a key this code
    // does not know, and console devnets that live in devnets.json, not in it.
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify({ ...file(), remediation: { ignoredCiJobs: [] }, keptForLater: { a: 1 } }));
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-palmatum': { status: 'ready', coreNetwork: 'palmatum-g1' }, 'devnet-gone': { status: 'deleted' } }));
    const before = file();
    assert.equal(before.devnets.services.insightImage, 'dashpay/insight:4.0.11', 'the built-in default reads Core 24 blocks');
    const admin = bot(w, (await issueToken(w, csrf, { label: 'admin bot', role: 'admin' })).token);
    const operator = bot(w, (await issueToken(w, csrf, { label: 'operator bot', role: 'operator', networks: ['*'] })).token);
    const viewer = bot(w, (await issueToken(w, csrf, { label: 'viewer bot', role: 'viewer', networks: ['*'] })).token);
    for (const call of [operator, viewer]) {
      const r = await send(call, insight);
      assert.equal(r.status, 403);
      assert.match((await r.json()).error, /Only admins/);
    }

    // Only the listed version keys, only as strings, and only values the settings would accept from the page.
    const refused = [
      {}, [], { images: {} , operators: [{ id: 1, login: 'x', role: 'admin', networks: ['*'] }] }, { settings: { devnets: {} } },
      { vpcId: 'vpc-0abc' }, { validators: 25 }, { services: { faucetRef: 'a'.repeat(40) } }, { services: { faucetFunding: 1 } }, { services: { epochSeconds: 60 } },
      { images: { miner: 'dashpay/dashd:24' } }, { images: ['dashpay/dashd:24'] }, { services: 'dashpay/insight:4.0.12' }, { services: { insightImage: 4 } },
      { services: { insightImage: 'evil/insight:4.0.12' } }, { services: { insightImage: 'dashpay/insight' } }, { images: { core: 'dashpay/drive:5.0.3' } },
      { services: { explorerVersion: 'latest; rm -rf /' } }, { services: { quorumServer: 'dashpay/insight:4.0.12' } },
      { services: { explorerVersion: `${'1'.repeat(40)}.0.0` } }, { images: { acme: '' } }, { images: { acme: '  ' } }, { services: { insightImage: '' } },
      '{"services":{"__proto__":"dashpay/insight:4.0.12"}}', '{"__proto__":{"insightImage":"dashpay/insight:4.0.12"}}', '{"constructor":{}}',
    ];
    for (const body of refused) assert.equal((await send(admin, body)).status, 400, JSON.stringify(body));
    assert.deepEqual(file(), before, 'a refused request writes nothing');

    const r = await send(admin, { images: { core: ' dashpay/dashd:24.0.3 ' }, services: { insightImage: 'dashpay/insight:4.0.12', explorerVersion: before.devnets.services.explorerVersion } });
    assert.equal(r.status, 200);
    const out = await r.json();
    assert.deepEqual(out.changed, [
      { key: 'images.core', from: before.devnets.images.core, to: 'dashpay/dashd:24.0.3' },
      { key: 'services.insightImage', from: 'dashpay/insight:4.0.11', to: 'dashpay/insight:4.0.12' },
    ], 'a value that is already set is not a change');
    assert.deepEqual([out.devnets.images.core, out.devnets.services.insightImage], ['dashpay/dashd:24.0.3', 'dashpay/insight:4.0.12']);
    const after = file();
    assert.deepEqual([after.devnets.images.core, after.devnets.services.insightImage], ['dashpay/dashd:24.0.3', 'dashpay/insight:4.0.12']);
    const restored = structuredClone(after);
    restored.devnets.images.core = before.devnets.images.core;
    restored.devnets.services.insightImage = before.devnets.services.insightImage;
    assert.deepEqual(restored, before, 'users, networks, thresholds and every other devnet default are as they were');
    assert.equal((await (await admin('/api/settings')).json()).settings.devnets.services.insightImage, 'dashpay/insight:4.0.12', 'what the next new devnet reads');

    // The same request again changes nothing and says so.
    const again = await (await send(admin, insight)).json();
    assert.deepEqual(again.changed, []);
    // A signed-in admin may use it too, with the CSRF value like any other write.
    const back = { images: { core: before.devnets.images.core }, services: { insightImage: 'dashpay/insight:4.0.11' } };
    assert.equal((await send(w.req, back)).status, 403, 'CSRF required for a session');
    assert.equal((await send(w.req, back, { 'x-csrf-token': csrf, origin: 'https://elsewhere.example' })).status, 403, 'and the console as Origin');
    const viaSession = await send(w.req, back, { 'x-csrf-token': csrf });
    assert.equal(viaSession.status, 200);
    assert.deepEqual(file(), before);
    // Everything else in the settings still needs the signed-in account.
    const full = await admin('/api/settings', { method: 'PUT', body: JSON.stringify({ settings: before }) });
    assert.equal(full.status, 403);
    assert.match((await full.json()).error, /signed-in account/);

    // A Settings page opened before a bot's change does not put the old version back when it saves something else...
    const page = (await (await w.req('/api/settings')).json()).settings;
    assert.equal((await send(admin, insight)).status, 200);
    const put = (settings, loadedDevnets) => w.req('/api/settings', { method: 'PUT', body: JSON.stringify({ settings, loadedDevnets }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    const edited = structuredClone(page);
    edited.thresholds.diskWarnPercent = 70;
    assert.equal((await put(edited, page.devnets)).status, 200);
    assert.deepEqual([file().thresholds.diskWarnPercent, file().devnets.services.insightImage], [70, 'dashpay/insight:4.0.12']);
    // ...and a version edited on that page is the admin's choice and is saved.
    edited.devnets.services.insightImage = 'dashpay/insight:4.0.13';
    assert.equal((await put(edited, page.devnets)).status, 200);
    assert.equal(file().devnets.services.insightImage, 'dashpay/insight:4.0.13');

    // The account behind the token is demoted: the token no longer changes defaults.
    const good = file();
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify({ ...good, operators: [{ id: 77, login: 'op', role: 'admin', networks: ['*'] }, { id: 9920871, login: 'someone', role: 'operator', networks: ['*'] }] }));
    assert.equal((await send(admin, back)).status, 403);
    // A damaged settings file is never replaced by defaults plus the change.
    writeFileSync(join(w.dataDir, 'settings.json'), '{ not json');
    assert.equal((await send(admin, back)).status, 503);
    assert.equal((await send(w.req, back, { 'x-csrf-token': csrf })).status, 503);
    assert.equal(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'), '{ not json');
  } finally { w.close(); }
});

test('API tokens: an admin token removes a known entry, and makes no other triage write', async () => {
  const w = await start(9920871, [{ id: 77, login: 'op', role: 'operator', networks: ['*'] }]);
  const info = console.info, logged = [];
  try {
    const file = join(w.dataDir, 'remediation-known.json');
    // As the triage worker files them: an alarm it could do nothing about while repair was off.
    const entry = (id) => ({ id, title: `disk alarm ${id}`, reason: 'the alarm flaps and repair is off', match: [{ domain: 'aws', scope: 'us-west-2', target: `host-${id}-diskspace`, code: 'aws_alarm', severity: 'warning' }],
      covers: [], standing: false, until: null, by: 'infraclaw', worker: true, at: new Date().toISOString(), idleSince: null });
    const A = 'aaaaaaaaaaaa', B = 'bbbbbbbbbbbb';
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: [entry(A), entry(B)] }));
    const ids = () => JSON.parse(readFileSync(file, 'utf8')).entries.map((e) => e.id);
    const remove = (call, id, headers = {}) => call(`/api/remediation/known/${id}`, { method: 'DELETE', headers });
    assert.equal((await remove(bot(w), A)).status, 401, 'signed out, no token');
    const csrf = await w.login();
    const issued = await issueToken(w, csrf, { label: 'admin bot', role: 'admin' });
    const admin = bot(w, issued.token);
    const operator = bot(w, (await issueToken(w, csrf, { label: 'operator bot', role: 'operator', networks: ['*'] })).token);
    const viewer = bot(w, (await issueToken(w, csrf, { label: 'viewer bot', role: 'viewer', networks: ['*'] })).token);
    for (const call of [operator, viewer]) {
      const r = await remove(call, A);
      assert.equal(r.status, 403);
      assert.match((await r.json()).error, /Only admins/);
    }
    assert.equal((await remove(bot(w, 'dst_nope'), A)).status, 401, 'an unknown token is nobody');
    assert.deepEqual(ids(), [A, B]);

    // The admin token: no cookie, origin or CSRF value, and the log names the account and the token.
    console.info = (line) => { try { logged.push(JSON.parse(line)); } catch { /* not ours */ } };
    const gone = await remove(admin, A);
    console.info = info;
    assert.deepEqual([gone.status, await gone.json()], [200, { removed: A }]);
    assert.deepEqual(ids(), [B]);
    const line = logged.find((e) => e.event === 'triage-known-removed');
    assert.deepEqual([line.entry, line.by, line.token], [A, 'someone', issued.id]);
    assert.equal((await remove(admin, A)).status, 404, 'gone is gone');

    // Filing and changing entries and reports still need the signed-in account, or the worker's own token.
    const pattern = { domain: 'aws', scope: 'us-west-2', target: 'host-c-diskspace', code: 'aws_alarm', severity: 'warning' };
    const refused = [
      ['POST', '/api/remediation/known', { reason: 'filed by a token', match: [pattern] }], ['PATCH', `/api/remediation/known/${B}`, { reason: 'reworded by a token' }],
      ['PUT', '/api/remediation/incidents/ffffffffffffffff', { state: 'noted' }], ['POST', '/api/remediation/activity/clear', {}],
    ];
    for (const [method, path, body] of refused) {
      const r = await admin(path, { method, body: JSON.stringify(body) });
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.match((await r.json()).error, /signed-in account/, `${method} ${path}`);
    }
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries.map((e) => [e.id, e.reason]), [[B, 'the alarm flaps and repair is off']]);

    // The signed-in administrator removes one as before: with the CSRF value, and no token in the log.
    assert.equal((await w.req(`/api/remediation/known/${B}`, { method: 'DELETE' })).status, 403, 'no CSRF token');
    console.info = (line2) => { try { logged.push(JSON.parse(line2)); } catch { /* not ours */ } };
    assert.equal((await w.req(`/api/remediation/known/${B}`, { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    console.info = info;
    assert.deepEqual(ids(), []);
    assert.equal('token' in logged.find((e) => e.entry === B), false);
  } finally { console.info = info; w.close(); }
});

test('API tokens: an admin token sets the repair switch and the policy, on record with its id; no other token does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'control-tokens-'));
  const workerToken = 'w'.repeat(40);
  writeFileSync(join(dir, 'workers.json'), JSON.stringify({ schemaVersion: 1, workers: { infraclaw: createHash('sha256').update(workerToken).digest('hex') } }));
  const w = await start(9920871, [{ id: 77, login: 'op', role: 'operator', networks: ['*'] }], { triageWorkersFile: join(dir, 'workers.json') });
  const info = console.info, logged = [];
  try {
    const stored = () => JSON.parse(readFileSync(join(w.dataDir, 'remediation-control.json'), 'utf8'));
    const untouched = () => assert.equal(existsSync(join(w.dataDir, 'remediation-control.json')), false);
    const observe = { targets: { 'network:devnet-sotol': 'observe' } };
    const writes = [['POST', '/api/remediation/dispatch', { enabled: true }], ['PATCH', '/api/remediation/policy', observe], ['PUT', '/api/remediation/policy', observe]];
    const send = (call, [method, path, body], headers = {}) => call(path, { method, body: JSON.stringify(body), headers });
    const csrf = await w.login();
    const issued = await issueToken(w, csrf, { label: 'admin bot', role: 'admin' });
    const admin = bot(w, issued.token);
    const operator = bot(w, (await issueToken(w, csrf, { label: 'operator bot', role: 'operator', networks: ['*'] })).token);
    const viewer = bot(w, (await issueToken(w, csrf, { label: 'viewer bot', role: 'viewer', networks: ['*'] })).token);
    for (const write of writes) {
      assert.equal((await send(bot(w), write)).status, 401, `${write[0]} ${write[1]}: signed out, no token`);
      assert.equal((await send(bot(w, 'dst_nope'), write)).status, 401, `${write[0]} ${write[1]}: an unknown token is nobody`);
      // The triage worker's token is no account: what decides whether it may repair is not its to change.
      assert.equal((await send(bot(w), write, { authorization: `Bearer ${workerToken}` })).status, 401, `${write[0]} ${write[1]}: the triage worker`);
      for (const call of [operator, viewer]) {
        const r = await send(call, write);
        assert.equal(r.status, 403, `${write[0]} ${write[1]}`);
        assert.match((await r.json()).error, /Only admins/);
      }
    }
    untouched();

    // The admin token: no cookie, origin or CSRF value. The file, the answer and the log name the account and the token.
    console.info = (line) => { try { logged.push(JSON.parse(line)); } catch { /* not ours */ } };
    const set = await send(admin, writes[1]);
    assert.equal(set.status, 200);
    const control = (await set.json()).control;
    assert.deepEqual([control.policy.targets, control.updatedBy, control.updatedVia, control.dispatch], [{ 'network:devnet-sotol': 'observe' }, 'someone', issued.id, 'off']);
    assert.deepEqual([stored().policy.targets, stored().updatedBy, stored().updatedVia], [{ 'network:devnet-sotol': 'observe' }, 'someone', issued.id]);
    assert.equal((await send(admin, ['PATCH', '/api/remediation/policy', { targets: { 'bad:key': 'repair' } }])).status, 400, 'what the policy refuses, it refuses a token too');
    const on = await send(admin, writes[0]);
    assert.deepEqual([on.status, (await on.json()).control.dispatch, stored().master, stored().updatedVia], [200, 'on', 'on', issued.id]);
    const replaced = await send(admin, ['PUT', '/api/remediation/policy', { targets: { 'network:devnet-x': 'mute' } }]);
    assert.deepEqual([replaced.status, (await replaced.json()).control.policy.targets], [200, { 'network:devnet-x': 'mute' }]);
    console.info = info;
    assert.deepEqual(logged.filter((e) => /^remediation-(switch|policy)-changed$/.test(e.event)).map((e) => [e.event, e.by, e.token, e.dispatch]),
      [['remediation-policy-changed', 'someone', issued.id, 'off'], ['remediation-switch-changed', 'someone', issued.id, 'on'], ['remediation-policy-changed', 'someone', issued.id, 'on']]);
    // The page's own read shows it to an administrator.
    assert.equal((await (await w.req('/api/remediation/triage')).json()).control.updatedVia, issued.id);
    // Even with the admin's own cookie attached and no CSRF value, a token request is the token's.
    assert.equal((await w.req('/api/remediation/dispatch', { method: 'POST', body: JSON.stringify({ enabled: false }), headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.token}` } })).status, 200);
    assert.equal(stored().updatedVia, issued.id);

    // Clearing the activity list stays with the signed-in account.
    const clear = await admin('/api/remediation/activity/clear', { method: 'POST', body: '{}' });
    assert.equal(clear.status, 403);
    assert.match((await clear.json()).error, /signed-in account/);

    // The signed-in administrator changes it as before: with the CSRF value, and the token is gone from the record.
    const json = (body, headers = {}) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
    assert.equal((await w.req('/api/remediation/policy', { method: 'PATCH', ...json(observe) })).status, 403, 'no CSRF token');
    logged.length = 0;
    console.info = (line) => { try { logged.push(JSON.parse(line)); } catch { /* not ours */ } };
    const browser = await w.req('/api/remediation/policy', { method: 'PATCH', ...json(observe, { 'x-csrf-token': csrf }) });
    console.info = info;
    assert.deepEqual([browser.status, 'updatedVia' in (await browser.json()).control, 'updatedVia' in stored(), stored().updatedBy], [200, false, false, 'someone']);
    assert.equal('token' in logged.find((e) => e.event === 'remediation-policy-changed'), false);

    // Entries that could not be read and went with a token's save: that line names the token too.
    writeFileSync(join(w.dataDir, 'remediation-control.json'), JSON.stringify({ ...stored(), policy: { ...stored().policy, targets: { 'network:devnet-x': 'mute', 'network:Bad Name': 'repair' } } }));
    logged.length = 0;
    console.info = (line) => { try { logged.push(JSON.parse(line)); } catch { /* not ours */ } };
    assert.equal((await send(admin, ['PATCH', '/api/remediation/policy', {}])).status, 200);
    console.info = info;
    const droppedLine = logged.find((e) => e.event === 'remediation-policy-entries-dropped');
    assert.deepEqual([droppedLine.dropped, droppedLine.by, droppedLine.token], [['targets.network:Bad Name'], 'someone', issued.id]);

    // The account behind the token is demoted: the token changes nothing any more.
    const before = readFileSync(join(w.dataDir, 'remediation-control.json'), 'utf8');
    const good = JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'));
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify({ ...good, operators: [{ id: 77, login: 'op', role: 'admin', networks: ['*'] }, { id: 9920871, login: 'someone', role: 'operator', networks: ['*'] }] }));
    // The session first, before any request has made this process read the file again: the guard reads it itself.
    for (const [method, path, body] of writes) assert.equal((await w.req(path, { method, ...json(body, { 'x-csrf-token': csrf }) })).status, 403, `${method} ${path}: the demoted account's session`);
    for (const write of writes) assert.equal((await send(admin, write)).status, 403, `${write[0]} ${write[1]}: demoted`);
    // A settings file that cannot be read authorizes no token.
    writeFileSync(join(w.dataDir, 'settings.json'), '{ not json');
    for (const write of writes) assert.equal((await send(admin, write)).status, 503, `${write[0]} ${write[1]}: settings unreadable`);
    assert.equal(readFileSync(join(w.dataDir, 'remediation-control.json'), 'utf8'), before);
  } finally { console.info = info; w.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('one node of a network is set apart through the policy route, by a session or an admin token; the worker is told which nodes to leave out, and an end time ends the row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'node-rows-'));
  const workerToken = 'w'.repeat(40), key = 'network:testnet:node:seed-2', day = 24 * 3600_000;
  writeFileSync(join(dir, 'workers.json'), JSON.stringify({ schemaVersion: 1, workers: { infraclaw: createHash('sha256').update(workerToken).digest('hex') } }));
  let now = Date.now();
  const w = await start(9920871, [], { triageWorkersFile: join(dir, 'workers.json'), triageSettleMs: 0, clock: () => now });
  const info = console.info, logged = [];
  try {
    const stored = () => JSON.parse(readFileSync(join(w.dataDir, 'remediation-control.json'), 'utf8'));
    const csrf = await w.login();
    const admin = bot(w, (await issueToken(w, csrf, { label: 'admin bot', role: 'admin' })).token);
    const patch = (body) => admin('/api/remediation/policy', { method: 'PATCH', body: JSON.stringify(body) });
    const asWorker = async () => (await fetch(`${w.base}/api/remediation/triage`, { headers: { authorization: `Bearer ${workerToken}` } })).json();
    const faults = (...targets) => writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt: new Date(now).toISOString(),
      issues: targets.map((target) => ({ id: `fault-${target}`, domain: 'network', scope: 'testnet', target, code: 'host_health', severity: 'warning', status: 'open', firstSeen: new Date(now).toISOString(), lastSeen: new Date(now).toISOString(), evidence: {} })) }));
    // The page is given the nodes a row can be set for: those of the network's state, by the names a row can carry.
    const state = JSON.parse(readFileSync(join(w.dataDir, 'state', 'testnet.json'), 'utf8'));
    writeFileSync(join(w.dataDir, 'state', 'testnet.json'), JSON.stringify({ ...state, hosts: [...state.hosts, null, { role: 'seed' }, { name: 'seed-2~5adb5', duplicate: true }, { name: 'Seed-3' }, { name: 'hp-masternode-10' }, { name: 'hp-masternode-9' }] }));
    assert.deepEqual((await (await w.req('/api/remediation/triage')).json()).catalog.networks.find((n) => n.name === 'testnet').nodes, ['hp-masternode-9', 'hp-masternode-10', 'seed-2']);
    // Repair is no setting for a node, the worker's own token sets nothing, and what is refused writes nothing.
    const refused = await patch({ targets: { [key]: 'repair' } });
    assert.deepEqual([refused.status, /must be one of mute, observe/.test((await refused.json()).error)], [400, true]);
    assert.equal((await fetch(`${w.base}/api/remediation/policy`, { method: 'PATCH', body: JSON.stringify({ targets: { [key]: 'observe' } }), headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}` } })).status, 401);
    // A row for a node the console does not know, or of a network it does not have, is refused by both routes and says what
    // comes close: one character off, it would set nothing apart and still hold all of testnet back from today's worker.
    for (const [bad, why] of [['network:testnet:node:seed-02', /the console knows no node seed-02 on testnet \(of its 3, the names closest to it: seed-2, /], ['network:nosuch:node:x', /the console has no network nosuch/]]) {
      for (const method of ['PATCH', 'PUT']) {
        const r = await admin('/api/remediation/policy', { method, body: JSON.stringify({ targets: { 'network:testnet': 'repair', [bad]: 'observe' } }) });
        assert.deepEqual([r.status, why.test((await r.json()).error)], [400, true], `${method} ${bad}`);
      }
    }
    // An end time is written with its zone: without one it would be read in the server's own.
    const end = new Date(now + 7 * day).toISOString();
    for (const loose of [end.slice(0, 16), end.slice(0, 19), end.slice(0, 10), end.slice(0, 4), new Date(now + 7 * day).toUTCString()]) {
      const r = await patch({ targets: { [key]: 'observe' }, until: { [key]: loose } });
      assert.deepEqual([r.status, /must be a time written with its zone, as 2027-01-02T12:00:00Z or 2027-01-02T15:00:00\+03:00/.test((await r.json()).error)], [400, true], loose);
    }
    assert.equal(existsSync(join(w.dataDir, 'remediation-control.json')), false);
    // A node that came a moment ago is known to a write at once: it reads the network's state afresh.
    writeFileSync(join(w.dataDir, 'state', 'testnet.json'), JSON.stringify({ ...state, hosts: [...state.hosts, { name: 'hp-masternode-9' }, { name: 'hp-masternode-10' }, { name: 'seed-7' }] }));
    assert.equal((await patch({ targets: { 'network:testnet:node:seed-7': 'mute' } })).status, 200);
    assert.equal((await patch({ targets: { 'network:testnet:node:seed-7': null } })).status, 200);
    // An admin token sets it, with an end time; the release before this one must not read "on" from the file.
    const set = await patch({ enabled: true, targets: { 'network:testnet': 'repair', [key]: 'observe' }, until: { [key]: end } });
    assert.deepEqual([set.status, (await set.json()).control.policy.until, stored().policy.until, stored().dispatch, stored().master], [200, { [key]: end }, { [key]: end }, 'off', 'on']);
    // The signed-in administrator changes its mode on the page: the end time stays.
    const viaPage = (mode) => w.req('/api/remediation/policy', { method: 'PATCH', body: JSON.stringify({ targets: { [key]: mode } }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.deepEqual([(await viaPage('mute')).status, stored().policy.targets[key], stored().policy.until, (await viaPage('observe')).status], [200, 'mute', { [key]: end }, 200]);
    // What the worker reads: the nodes to leave out, at the top and with the network's incident, and what holds for the rest.
    faults('seed-2', 'hp-masternode-5');
    let v = await asWorker();
    assert.deepEqual(v.apart, [{ key, network: 'testnet', node: 'seed-2', mode: 'observe', until: end }]);
    assert.deepEqual([v.incidents.length, v.incidents[0].fixing, v.incidents[0].apart, v.incidents[0].issues.map((i) => [i.target, i.apart === true]), 'catalog' in v],
      [1, 'off', { fixing: 'on', nodes: [{ key, node: 'seed-2', mode: 'observe', until: end, faults: 1 }] }, [['seed-2', true], ['hp-masternode-5', false]], false]);
    // Without an account nothing of it shows.
    const open = await (await fetch(`${w.base}/api/remediation/triage`)).json();
    assert.deepEqual([open.public, 'apart' in open, 'control' in open], [true, false, false]);
    // A node that had a row goes away (its instance is gone from the network's state). The row stays and is said to name no
    // node; it can still be cleared. The row of a node with an open fault is not doubted.
    const other = 'network:testnet:node:hp-masternode-9';
    assert.equal((await patch({ targets: { [other]: 'mute' } })).status, 200);
    writeFileSync(join(w.dataDir, 'state', 'testnet.json'), JSON.stringify({ ...state, hosts: [{ name: 'hp-masternode-10' }] }));
    now += 61_000;
    faults('seed-2', 'hp-masternode-5');
    v = await (await w.req('/api/remediation/triage')).json();
    assert.deepEqual([v.apart.map((n) => [n.node, n.known]), v.incidents[0].apart.nodes.map((n) => [n.node, n.known]), v.incidents[0].fixing, v.catalog.networks.find((n) => n.name === 'testnet').nodes],
      [[['hp-masternode-9', false], ['seed-2', undefined]], [['hp-masternode-9', false], ['seed-2', undefined]], 'off', ['hp-masternode-10']]);
    const again = await patch({ targets: { [other]: 'observe' } });
    assert.deepEqual([again.status, /knows no node hp-masternode-9 on testnet/.test((await again.json()).error), (await patch({ targets: { [other]: null } })).status], [400, true, 200]);
    // The end time passes. Nothing ran: the next look reads the row as ended, says so once, and the node goes by its network's row.
    console.info = (line) => { try { logged.push(JSON.parse(line)); } catch { /* not ours */ } };
    now += 7 * day + 1000;
    faults('seed-2', 'hp-masternode-5');
    v = await asWorker();
    await asWorker();
    console.info = info;
    assert.deepEqual([v.apart, v.control.expired, 'apart' in v.incidents[0], v.incidents[0].fixing, v.incidents[0].issues.some((i) => 'apart' in i)], [[], [key], false, 'on', false]);
    assert.deepEqual(logged.filter((e) => e.event === 'remediation-row-ended').map((e) => e.key), [key]);
    assert.equal(stored().policy.targets[key], 'observe', 'the file is as it was until the next change');
  } finally { console.info = info; w.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('API tokens narrow their account: role, networks, expiry, and the account losing access', async () => {
  let now = Date.now();
  const w = await start(9920871, [{ id: 77, login: 'op', role: 'operator', networks: ['testnet'] }], { clock: () => now });
  try {
    const csrf = await w.login();
    writeFileSync(join(w.dataDir, 'devnets.json'), JSON.stringify({ 'devnet-palmatum': { status: 'ready', coreNetwork: 'palmatum-g1', public: false } }));
    const doctor = JSON.stringify({ action: 'doctor', nodes: ['seed-2'] });
    const viewer = bot(w, (await issueToken(w, csrf, { label: 'viewer', role: 'viewer', networks: ['testnet'] })).token);
    assert.equal((await viewer('/api/networks/testnet/ops')).status, 200);
    assert.equal((await viewer('/api/networks/testnet/ops', { method: 'POST', body: doctor })).status, 403);
    assert.equal((await viewer('/api/networks/devnet-palmatum')).status, 404, 'a private network outside the grant stays hidden');
    assert.deepEqual((await (await viewer('/api/settings')).json()).settings.networks.map((n) => n.name), ['testnet']);

    const operator = bot(w, (await issueToken(w, csrf, { label: 'testnet operator', role: 'operator', networks: ['testnet'], expiresDays: 2 })).token);
    assert.deepEqual((await (await operator('/api/me')).json()).operatorOf, ['testnet']);
    assert.equal((await operator('/api/networks/testnet/ops', { method: 'POST', body: doctor })).status, 202);
    assert.equal((await operator('/api/networks/devnet-palmatum/ops', { method: 'POST', body: doctor })).status, 403, 'not granted');
    const wide = bot(w, (await issueToken(w, csrf, { label: 'all networks', role: 'operator', networks: ['*'] })).token);
    assert.equal((await wide('/api/networks/devnet-palmatum/ops', { method: 'POST', body: JSON.stringify({ action: 'platform-reset' }) })).status, 403, 'lifecycle needs an admin token');
    assert.equal((await wide('/api/devnets', { method: 'POST', body: JSON.stringify({ name: 'devnet-new' }) })).status, 403);
    now += 2 * 86400_000;
    assert.equal((await operator('/api/me')).status, 401, 'expired');
    assert.equal((await wide('/api/me')).status, 200, 'no expiry');

    // The issuing admin is demoted by another admin: its tokens follow at once.
    const s = JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'));
    s.operators = [{ id: 77, login: 'op', role: 'admin', networks: ['*'] }, { id: 9920871, login: 'someone', role: 'operator', networks: ['testnet'] }];
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify(s));
    const me = await (await wide('/api/me')).json();
    assert.deepEqual([me.role, me.operatorOf, me.allNetworks], ['operator', ['testnet'], false]);
    assert.equal((await wide('/api/networks/devnet-palmatum/ops', { method: 'POST', body: doctor })).status, 403);
    s.operators = [{ id: 77, login: 'op', role: 'admin', networks: ['*'] }];
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify(s));
    assert.equal((await wide('/api/me')).status, 401, 'account removed');
    assert.equal((await viewer('/api/networks/testnet/ops')).status, 401);
  } finally { w.close(); }
});

test('API tokens: a presented token is enforced on the session routes, and never authorized by default settings', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    const { token } = await issueToken(w, csrf, { label: 'bot', role: 'admin' });
    // The browser's own cookie is attached to every one of these.
    const withToken = (path, t, opts = {}) => w.req(path, { ...opts, headers: { authorization: `Bearer ${t}`, 'x-csrf-token': csrf, ...(opts.headers || {}) } });
    assert.equal((await withToken('/api/session', 'dst_nope')).status, 401, 'a wrong token does not fall back to the session');
    assert.equal((await withToken('/api/session', token)).status, 403);
    assert.equal((await withToken('/api/auth/logout', token, { method: 'POST' })).status, 403);
    assert.equal((await withToken('/api/auth/github', token)).status, 403);
    assert.equal((await (await w.req('/api/session')).json()).user.id, 9920871, 'the browser session survived');

    // Unreadable or invalid settings: loadSettings falls back to defaults that name an admin.
    const saved = readFileSync(join(w.dataDir, 'settings.json'), 'utf8');
    for (const broken of ['{ not json', JSON.stringify({ ...JSON.parse(saved), pollSeconds: 1 })]) {
      writeFileSync(join(w.dataDir, 'settings.json'), broken);
      const r = await bot(w, token)('/api/me');
      assert.equal(r.status, 503);
      assert.match((await r.json()).error, /settings unavailable/);
      assert.equal((await bot(w, token)('/api/networks/testnet/ops', { method: 'POST', body: JSON.stringify({ action: 'doctor', nodes: ['seed-2'] }) })).status, 503);
    }
    rmSync(join(w.dataDir, 'settings.json'));
    assert.equal((await bot(w, token)('/api/me')).status, 503, 'no settings file');
    assert.equal((await bot(w)('/api/overview')).status, 200, 'the public board still answers');
    writeFileSync(join(w.dataDir, 'settings.json'), saved);
    assert.equal((await bot(w, token)('/api/me')).status, 200);
  } finally { w.close(); }
});

test('API tokens: CI and AWS detail only for a grant that covers every network', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    mkdirSync(join(w.dataDir, 'aws'), { recursive: true });
    writeFileSync(join(w.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: 'now', regions: ['us-west-2'], errors: [],
      instances: [{ region: 'us-west-2', id: 'i-0123456789abcdef0', type: 't4g.small', state: 'running', arch: 'arm64', publicIp: '192.0.2.9', tags: { Name: 'dn-devnet-secret-1', DashNetwork: 'devnet-secret' }, vcpus: 2, memoryMiB: 2048 }],
      volumes: [], addresses: [], natGateways: [], loadBalancers: [], lambda: [], dynamodb: [], ecr: [], snapshots: [], cloudfront: [], s3: [],
      costs: { at: 'now', month: '2026-11', monthToDate: 100, monthEndEstimate: 200, lastMonth: 150, byService: [], daily: [] } }));
    const narrow = bot(w, (await issueToken(w, csrf, { label: 'testnet only', role: 'operator', networks: ['testnet'] })).token);
    const wide = bot(w, (await issueToken(w, csrf, { label: 'everything', role: 'viewer', networks: ['*'] })).token);
    const aws = await (await narrow('/api/aws')).json();
    assert.equal(aws.public, true);
    assert.equal(aws.costs, undefined, 'no spend for a narrowed token');
    for (const leak of ['192.0.2.9', 'i-0123456789abcdef0', 'dn-devnet-secret-1']) assert.ok(!JSON.stringify(aws).includes(leak), `leaked ${leak}`);
    assert.equal((await (await narrow('/api/ci')).json()).public, true);
    assert.equal((await (await narrow('/api/ci/queue')).json()).public, true);
    const all = await (await wide('/api/aws')).json();
    assert.equal(all.instances[0].publicIp, '192.0.2.9');
    assert.equal((await (await wide('/api/ci')).json()).public, undefined);
    // The browser account keeps its view, and the anonymous cache is not poisoned by either.
    assert.equal((await (await w.req('/api/aws')).json()).instances[0].id, 'i-0123456789abcdef0');
    assert.equal((await (await bot(w)('/api/aws')).json()).costs, undefined);
  } finally { w.close(); }
});

test('data transfer out: figures for everybody; instances and peer addresses for administrators, the incident reader and the triage worker only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'web-egress-'));
  const workerToken = 'w'.repeat(40), readToken = 'r'.repeat(40), saved = process.env.INCIDENT_API_TOKEN_FILE;
  writeFileSync(join(dir, 'workers.json'), JSON.stringify({ schemaVersion: 1, workers: { infraclaw: createHash('sha256').update(workerToken).digest('hex') } }));
  writeFileSync(join(dir, 'read-token'), `${readToken}\n`);
  process.env.INCIDENT_API_TOKEN_FILE = join(dir, 'read-token');
  const at = new Date().toISOString();
  const report = { at, windowEndsAt: at, regions: ['us-west-2'], inventory: { at, complete: true }, errors: [{ region: 'eu-west-1', scope: 'cloudwatch:GetMetricData', error: 'AccessDenied' }], remembered: [],
    groups: [{ region: 'us-west-2', group: 'testnet', instances: 50, baselinePerDayBytes: 350e9, last24hBytes: 1070e9, recent6hBytes: 267.5e9, expected6hBytes: 87.5e9, ratio: 3.06, excessBytes: 180e9, state: 'above', since: at,
      daily: new Array(15).fill(350e9), hourly: new Array(72).fill(14e9), top: [{ id: 'i-0123456789abcdef0', name: 'dn-testnet-hp-masternode-13', recent6hBytes: 20e9, expected6hBytes: 2e9 }] }],
    peers: [{ network: 'testnet', group: 'testnet', address: '203.0.113.7', client: 'opentxs:3.2.1', hosts: 11, sentBytes: 40e9, blockBytes: 39e9, bytesPerSecond: 7_700_000, inbound: true, at, candidate: true }] };
  const private_ = ['203.0.113.7', 'i-0123456789abcdef0', 'dn-testnet-hp-masternode-13', 'opentxs', 'AccessDenied', 'eu-west-1'];
  const put = (w) => { mkdirSync(join(w.dataDir, 'aws'), { recursive: true }); writeFileSync(join(w.dataDir, 'aws', 'egress.json'), JSON.stringify(report)); };
  const isPublic = async (response, who) => {
    assert.equal(response.status, 200, who);
    assert.deepEqual([response.headers.get('cache-control'), response.headers.get('vary')], ['no-store', 'Cookie, Accept-Encoding'], who);
    const text = await response.text(), body = JSON.parse(text);
    assert.deepEqual([body.public, body.groups.length, body.groups[0].group, body.groups[0].state, body.groups[0].ratio, body.groups[0].daily.length, body.incomplete], [true, 1, 'testnet', 'above', 3.06, 15, 1], who);
    for (const leak of private_) assert.ok(!text.includes(leak), `${who}: leaked ${leak}`);
  };
  const isFull = async (response, who) => {
    assert.equal(response.status, 200, who);
    assert.deepEqual([response.headers.get('cache-control'), response.headers.get('vary')], ['private, no-store', 'Cookie, Accept-Encoding'], who);
    const body = await response.json();
    assert.deepEqual([body.public, body.groups[0].top[0].id, body.peers[0].address, body.peers[0].client, body.peers[0].candidate, body.errors[0].error], [false, 'i-0123456789abcdef0', '203.0.113.7', 'opentxs:3.2.1', true, 'AccessDenied'], who);
  };
  const admin = await start(undefined, [], { triageWorkersFile: join(dir, 'workers.json'), triageSettleMs: 0 });
  const member = await start(77, [{ id: 77, login: 'viewer', role: 'viewer', networks: ['*'] }], { triageSettleMs: 0 });
  try {
    assert.equal((await admin.req('/api/aws/egress')).status, 404, 'no report yet');
    put(admin); put(member);
    await isPublic(await admin.req('/api/aws/egress'), 'a visitor');
    for (const [who, authorization] of [['an invented token', 'Bearer invented'], ['a token of the wrong length', `Bearer ${readToken}x`], ['the worker token cut short', `Bearer ${workerToken.slice(1)}`]])
      await isPublic(await bot(admin)('/api/aws/egress', { headers: { authorization } }), who);
    // An account with access to every network sees the whole inventory, and of this the public answer: it is no administrator.
    await member.login();
    writeFileSync(join(member.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at, regions: ['us-west-2'], errors: [], instances: [{ region: 'us-west-2', id: 'i-0123456789abcdef0', state: 'running', tags: {} }] }));
    assert.equal((await (await member.req('/api/aws')).json()).instances[0].id, 'i-0123456789abcdef0');
    await isPublic(await member.req('/api/aws/egress'), 'a member who is no administrator');
    const csrf = await admin.login();
    await isFull(await admin.req('/api/aws/egress'), 'an administrator');
    await isFull(await bot(admin)('/api/aws/egress', { headers: { authorization: `Bearer ${readToken}` } }), 'the incident reader');
    await isFull(await bot(admin)('/api/aws/egress', { headers: { authorization: `Bearer ${workerToken}` } }), 'the triage worker');
    // API tokens: an administrator's is one; a viewer's and a narrowed one get the public answer.
    await isFull(await bot(admin, (await issueToken(admin, csrf, { label: 'admin', role: 'admin', networks: ['*'] })).token)('/api/aws/egress'), 'an admin API token');
    await isPublic(await bot(admin, (await issueToken(admin, csrf, { label: 'viewer', role: 'viewer', networks: ['*'] })).token)('/api/aws/egress'), 'a viewer API token');
    await isPublic(await bot(admin, (await issueToken(admin, csrf, { label: 'narrow', role: 'operator', networks: ['testnet'] })).token)('/api/aws/egress'), 'a narrowed API token');
    // Who is an administrator is read afresh for this answer: one who is demoted gets the public answer on the next request, with no other request in between.
    const settingsFile = join(admin.dataDir, 'settings.json'), was = readFileSync(settingsFile, 'utf8'), doc = JSON.parse(was);
    writeFileSync(settingsFile, JSON.stringify({ ...doc, operators: [...doc.operators.map((o) => (o.id === 9920871 ? { ...o, role: 'viewer' } : o)), { id: 1, login: 'another', role: 'admin', networks: ['*'] }] }));
    await isPublic(await admin.req('/api/aws/egress'), 'an administrator demoted a moment ago');
    writeFileSync(settingsFile, was);
    await isFull(await admin.req('/api/aws/egress'), 'an administrator again');

    // Nothing else the console serves to a visitor or a member has the address. The issue that carries it is open in
    // monitoring's state, and an administrator is shown it there: that is what the others must not be.
    const paths = ['/api/overview', '/api/networks/testnet', '/api/aws', '/api/aws/egress', '/api/issues', '/api/remediation', '/api/remediation/triage', '/api/ci', '/api/websites', '/api/me'];
    const issue = { id: 'e'.repeat(24), domain: 'aws', scope: 'us-west-2', target: 'egress:testnet', code: 'aws_egress', severity: 'warning', status: 'open', firstSeen: at, lastSeen: at, observedAt: at,
      evidence: { ratio: 3.06, top: report.groups[0].top, peers: [{ address: '203.0.113.7', client: 'opentxs:3.2.1', hosts: 11, countingHosts: 11, sentBytes: 40e9, bytesPerSecond: 7_700_000 }] } };
    for (const w of [admin, member]) {
      mkdirSync(join(w.dataDir, 'incidents'), { recursive: true });
      writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt: new Date().toISOString(), issues: [issue], sources: {}, outbox: [] }));
    }
    for (const path of ['/api/issues', '/api/remediation/triage', '/api/aws/egress']) assert.ok((await (await admin.req(path)).text()).includes('203.0.113.7'), `an administrator is shown it by ${path}`);
    assert.ok((await (await bot(admin)('/api/remediation/triage', { headers: { authorization: `Bearer ${workerToken}` } })).text()).includes('203.0.113.7'), 'and so is the triage worker');
    // Signed out again: the public answer, not the one the administrator was just given.
    await admin.req('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': csrf } });
    await isPublic(await admin.req('/api/aws/egress'), 'signed out');
    for (const [who, reader] of [['a visitor', admin.req], ['a member who is no administrator', member.req], ['an invented token', (path) => bot(admin)(path, { headers: { authorization: 'Bearer invented' } })]]) for (const path of paths) {
      const text = await (await reader(path)).text();
      // (A member is shown the inventory, and with it the instances by id: not the address, and not the peer's client.)
      for (const leak of private_.slice(0, 4)) assert.ok(!text.includes(leak) || (leak.startsWith('i-') && path === '/api/aws' && who.startsWith('a member')), `${who}, ${path}: ${leak}`);
    }
  } finally {
    admin.close(); member.close();
    if (saved === undefined) delete process.env.INCIDENT_API_TOKEN_FILE; else process.env.INCIDENT_API_TOKEN_FILE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('block list: an administrator blocks and unblocks; the triage worker blocks only what a rise is made of, on an incident it may repair, and only so much of it; everybody else is told a count', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'web-blocks-'));
  const workerToken = 'w'.repeat(40), readToken = 'r'.repeat(40), saved = process.env.INCIDENT_API_TOKEN_FILE;
  writeFileSync(join(dir, 'workers.json'), JSON.stringify({ schemaVersion: 1, workers: { infraclaw: createHash('sha256').update(workerToken).digest('hex') } }));
  writeFileSync(join(dir, 'read-token'), readToken);
  process.env.INCIDENT_API_TOKEN_FILE = join(dir, 'read-token');
  const logged = [];
  t.mock.method(console, 'info', (line) => logged.push(JSON.parse(line)));
  const taker = '203.0.113.7', bystander = '203.0.113.8', at = () => new Date().toISOString();
  const w = await start(undefined, [{ id: 77, login: 'viewer', role: 'viewer', networks: ['*'] }], { triageWorkersFile: join(dir, 'workers.json'), triageSettleMs: 0 });
  const member = await start(77, [{ id: 77, login: 'viewer', role: 'viewer', networks: ['*'] }]);
  const json = (body, headers = {}) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  const refused = async (response, status, pattern, why) => { const body = await response.json(); assert.equal(response.status, status, `${why}: ${JSON.stringify(body)}`); assert.match(body.error, pattern, why); };
  const peer = (address, candidate = true) => ({ network: 'testnet', group: 'testnet', address, client: 'opentxs:3.2.1', hosts: 11, sentBytes: 40e9, blockBytes: 39e9, bytesPerSecond: 7_700_000, inbound: true, at: at(), candidate });
  const report = (ms, peers) => writeFileSync(join(w.dataDir, 'aws', 'egress.json'), JSON.stringify({ at: new Date(ms).toISOString(), windowEndsAt: at(), regions: ['us-west-2'], inventory: { at: at(), complete: true }, errors: [], groups: [], peers }));
  const inventory = (more = {}) => writeFileSync(join(w.dataDir, 'aws', 'inventory.json'), JSON.stringify({ at: at(), regions: ['us-west-2'], errors: [], volumes: [], addresses: [{ region: 'us-west-2', publicIp: '198.51.100.200' }], natGateways: [],
    instances: [{ region: 'us-west-2', id: 'i-0123456789abcdef0', state: 'running', publicIp: '198.51.100.1', privateIp: '10.0.0.1', tags: {} }], ...more }));
  // A peer of a fault: its address, how much of the rise it would explain at its rate, and what the nodes there have sent it
  // (an address alone: 0.92 and 40 GB; [address, share, takenBytes] to say). A fault is one network in one region.
  const fault = (id, target, peers, scope = 'us-west-2') => ({ id, domain: 'aws', scope, target, code: 'aws_egress', severity: 'warning', status: 'open', firstSeen: at(), lastSeen: at(),
    evidence: { peers: peers.map((p) => (typeof p === 'string' ? { address: p, share: 0.92, takenBytes: 40e9 } : { address: p[0], share: p[1], takenBytes: p.length > 2 ? p[2] : 40e9 })) } });
  const monitoring = (issues, generatedAt = at()) => writeFileSync(join(w.dataDir, 'incidents', 'state.json'), JSON.stringify({ generatedAt, issues, sources: {}, outbox: [] }));
  const asWorker = bot(w, workerToken), blocks = (who) => who('/api/aws/blocks').then((r) => r.json());
  // The settings file: what is said of AWS, and who the accounts are.
  const settingsFile = join(w.dataDir, 'settings.json'), original = JSON.parse(readFileSync(settingsFile, 'utf8')), ours = { neverBlock: ['192.0.2.0/24'] };
  const configure = (aws = {}, operators = original.operators) => writeFileSync(settingsFile, JSON.stringify({ ...original, operators, aws: { ...original.aws, ...aws } }));
  // More candidates than one: the worker's own limit is three blocks.
  const second = '203.0.113.21', third = '203.0.113.22', fourth = '203.0.113.23', small = '203.0.113.20';
  try {
    mkdirSync(join(w.dataDir, 'aws'), { recursive: true }); mkdirSync(join(w.dataDir, 'incidents'), { recursive: true });
    inventory(); report(Date.now(), [peer(taker), peer(bystander, false)]);
    monitoring([fault('a'.repeat(24), 'egress:testnet', [taker]), fault('b'.repeat(24), 'egress:devnet-foo', [bystander])]);
    const incidents = (await (await asWorker('/api/remediation/triage')).json()).incidents;
    const incident = incidents.find((i) => i.title.includes('testnet')).id, elsewhere = incidents.find((i) => i.title.includes('devnet-foo')).id;
    assert.deepEqual([incidents.length, incidents.map((i) => i.fixing)], [2, ['off', 'off']]);
    const workerBlocks = (body, headers = {}) => asWorker('/api/aws/blocks', { method: 'POST', ...json(body, headers) });
    const ask = { address: taker, incident, reason: 'holds inbound connections to eleven testnet nodes and pulls blocks from each' };

    // ---- before anything is blocked: nobody without a right to changes the list ----
    assert.deepEqual(await blocks(w.req), { public: true, count: 0 });
    await refused(await w.req('/api/aws/blocks', { method: 'POST', ...json({ address: taker, reason: 'reason' }) }), 401, /Sign in required/, 'a visitor');
    await refused(await w.req(`/api/aws/blocks/${taker}`, { method: 'DELETE' }), 401, /Sign in required/, 'a visitor');
    const memberCsrf = await member.login();
    mkdirSync(join(member.dataDir, 'aws'), { recursive: true });
    await refused(await member.req('/api/aws/blocks', { method: 'POST', ...json({ address: taker, reason: 'reason' }, { 'x-csrf-token': memberCsrf }) }), 403, /Only admins and the triage worker/, 'a signed-in account that is no administrator');
    await refused(await member.req(`/api/aws/blocks/${taker}`, { method: 'DELETE', headers: { 'x-csrf-token': memberCsrf } }), 403, /Only admins unblock/, 'a signed-in account that is no administrator');
    const csrf = await w.login();
    await refused(await w.req('/api/aws/blocks', { method: 'POST', ...json({ address: taker, reason: 'reason' }) }), 403, /./, 'an administrator session without its CSRF token');
    const viewerToken = bot(w, (await issueToken(w, csrf, { label: 'viewer', role: 'viewer', networks: ['*'] })).token);
    const operatorToken = bot(w, (await issueToken(w, csrf, { label: 'operator', role: 'operator', networks: ['*'] })).token);
    const adminToken = bot(w, (await issueToken(w, csrf, { label: 'admin', role: 'admin', networks: ['*'] })).token);
    for (const [who, token] of [['a viewer token', viewerToken], ['an operator token', operatorToken]]) {
      await refused(await token('/api/aws/blocks', { method: 'POST', ...json({ address: taker, reason: 'reason' }) }), 403, /Only admins and the triage worker/, who);
      await refused(await token(`/api/aws/blocks/${taker}`, { method: 'DELETE' }), 403, /Only admins unblock/, who);
      assert.deepEqual(await blocks(token), { public: true, count: 0 }, who);
    }
    await refused(await bot(w, readToken)('/api/aws/blocks', { method: 'POST', ...json({ address: taker, reason: 'reason' }) }), 401, /Sign in required/, 'the incident reader reads and writes nothing');

    // ---- the triage worker: each condition has its own refusal ----
    // Until somebody has said which outside addresses are ours, it blocks nothing.
    await refused(await workerBlocks(ask), 409, /nobody has said yet which outside addresses are ours \(settings: aws\.neverBlock\)/, 'settings without a never-block list');
    configure({ neverBlock: [] });
    await refused(await workerBlocks(ask), 409, /nobody has said yet which outside addresses are ours/, 'an empty never-block list');
    configure(ours);
    await refused(await workerBlocks(ask), 403, /repair is not switched on for this incident/, 'fixing is off');
    const policy = (body) => w.req('/api/remediation/policy', { method: 'PATCH', ...json(body, { 'x-csrf-token': csrf }) });
    assert.equal((await policy({ enabled: true })).status, 200);
    await refused(await workerBlocks(ask), 403, /repair is not switched on for this incident/, 'the switch is on and the target is not set to repair');
    // Repair for all of AWS is not repair for this: cutting somebody off is allowed only by the row's own word.
    assert.equal((await policy({ defaults: { aws: 'repair' } })).status, 200);
    await refused(await workerBlocks(ask), 403, /repair is not switched on for this incident/, 'the AWS default says repair and the target says nothing');
    assert.equal((await policy({ enabled: false, targets: { 'aws:egress': 'repair' } })).status, 200);
    await refused(await workerBlocks(ask), 403, /repair is not switched on for this incident/, 'the target is set to repair and the switch is off');
    assert.equal((await policy({ enabled: true })).status, 200);
    await refused(await workerBlocks({ ...ask, days: 365 }), 400, /does not say how long a block lasts: it is 7 days/, 'the worker cannot set days');
    await refused(await workerBlocks({ ...ask, days: null }), 400, /does not say how long/, 'nor ask for a block that is kept');
    await refused(await workerBlocks({ ...ask, by: { id: 1, login: 'latte' } }), 400, /unknown field "by"/, 'nor say who it is');
    await refused(await workerBlocks({ ...ask, incident: undefined }), 400, /incident is the id/, 'no incident');
    await refused(await workerBlocks({ ...ask, incident: 'not-an-id' }), 400, /incident is the id/, 'no incident id');
    await refused(await workerBlocks({ ...ask, address: undefined }), 400, /address is one IPv4 address/, 'no address');
    await refused(await workerBlocks({ ...ask, reason: undefined }), 400, /a reason of 3 to 200 characters/, 'no reason');
    await refused(await workerBlocks({ ...ask, address: bystander }), 403, /does not measure this address as a candidate now/, 'a peer of the report that is no candidate');
    await refused(await workerBlocks({ ...ask, address: '203.0.113.99' }), 403, /does not measure this address as a candidate now/, 'an address the report does not have');
    await refused(await workerBlocks({ ...ask, incident: 'f'.repeat(16) }), 403, /no open incident has this id/, 'an incident that does not exist');
    await refused(await workerBlocks({ ...ask, incident: elsewhere }), 403, /no data transfer fault that names this address/, 'an incident whose fault names another address');
    // What it acts on is measured now: a report of the last 45 minutes, which is one collection and half of the next.
    for (const age of [46 * 60_000, 2 * 3600_000 + 60_000]) {
      report(Date.now() - age, [peer(taker)]);
      await refused(await workerBlocks(ask), 409, /data transfer report is missing or more than 45 minutes old/, `a report ${age / 60_000} minutes old`);
    }
    rmSync(join(w.dataDir, 'aws', 'egress.json'));
    await refused(await workerBlocks(ask), 409, /data transfer report is missing or more than 45 minutes old/, 'no report');
    const candidates = [peer(taker), peer(bystander, false), peer('198.51.100.200'), peer(small), peer(second), peer(third), peer(fourth)];
    report(Date.now() - 40 * 60_000, candidates);
    // An incident that is not about data transfer, though something in it names the address.
    monitoring([{ ...fault('c'.repeat(24), 'some-alarm', [taker]), code: 'aws_alarm' }, fault('a'.repeat(24), 'egress:testnet', [taker, '198.51.100.200'])]);
    const alarm = (await (await asWorker('/api/remediation/triage')).json()).incidents.find((i) => i.title.includes('some-alarm')).id;
    await refused(await workerBlocks({ ...ask, incident: alarm }), 403, /no data transfer fault that names this address/, 'an incident of another kind');
    // The guard rails hold for the worker as for anybody: a candidate that is one of ours, and an inventory that cannot say.
    await refused(await workerBlocks({ ...ask, address: '198.51.100.200' }), 409, /Not blocked: this is one of our own addresses/, 'our own Elastic IP');
    inventory({ errors: [{ region: 'us-west-2', scope: 'ec2:DescribeAddresses', error: 'throttled' }] });
    await refused(await workerBlocks(ask), 409, /cannot tell which addresses are ours right now/, 'an incomplete inventory');
    inventory();
    monitoring([fault('a'.repeat(24), 'egress:testnet', [taker])], new Date(Date.now() - 10 * 60_000).toISOString());
    await refused(await workerBlocks(ask), 409, /monitoring is stale/, 'monitoring that has stopped');
    // A candidate that is on the nodes and is not what the rise is made of: 400 kB/s against a rise of 180 GB is a twentieth of it.
    // (What the nodes have sent it is 40 GB unless it is said, and saying `undefined` is saying that the evidence has no such figure.)
    const rise = (share, ...rest) => monitoring([fault('a'.repeat(24), 'egress:testnet', [taker, [small, share, rest.length ? rest[0] : 40e9], [second, 0.2, 5e9], third, fourth]), ...(rest[1] || [])]);
    for (const [share, why] of [[0.05, 'a bystander'], [0.19, 'just under a fifth'], [0.195, 'what rounding would make a fifth'], [0.1999, 'a hair under'], [0, 'nothing of it'], [undefined, 'evidence that does not say'], ['0.9', 'a share that is no number'], [null, 'no share']]) {
      rise(share);
      await refused(await workerBlocks({ ...ask, address: small }), 403, /at the rate it is taking, this address would explain less than 20% of the rise; the worker blocks what the rise is made of/, why);
    }
    // A rate alone is not enough. A connection twenty minutes old at 6 MB/s would explain 0.72 of the rise and has taken 7.2 GB;
    // one that is five minutes old has the same rate and has taken next to nothing. The nodes there must have sent it 5 GB.
    for (const [taken, why] of [[4.9e9, 'under 5 GB'], [1.8e9, 'five minutes of it'], [0, 'nothing'], [undefined, 'evidence that does not say'], ['9e9', 'bytes that are no number'], [null, 'no bytes']]) {
      rise(0.72, taken);
      await refused(await workerBlocks({ ...ask, address: small }), 403, /the nodes that measure this address have sent it less than 5 GB so far; a fast connection that is young is not yet what the rise is made of/, why);
    }
    // A network in two regions is two faults and two incidents, each with the figures of its own region. Fast and young here, old and slow
    // there: it is weighed where the worker says the rise is, and neither rise is one it would explain and has really been taking from.
    rise(0.9, 1e9, [fault('d'.repeat(24), 'egress:testnet', [[small, 0.05, 50e9]], 'eu-west-1')]);
    const there = (await (await asWorker('/api/remediation/triage')).json()).incidents.find((i) => i.title.includes('testnet') && i.title.includes('eu-west-1')).id;
    assert.notEqual(there, incident);
    await refused(await workerBlocks({ ...ask, address: small }), 403, /have sent it less than 5 GB so far/, 'in the region where it is fast');
    await refused(await workerBlocks({ ...ask, address: small, incident: there }), 403, /would explain less than 20% of the rise/, 'in the region where it has taken much');
    rise(null);
    // The address the request itself comes from is refused for the worker as for an administrator.
    await refused(await workerBlocks(ask, { 'x-forwarded-for': taker }), 409, /Not blocked: this is the address your own request comes from/, 'the worker\'s own address');
    await refused(await workerBlocks(ask, { 'x-forwarded-for': `198.18.0.1, ::ffff:${taker}` }), 409, /your own request comes from/, 'as nginx hands it on');
    // A never-block list that cannot be read protects everything, for the worker as for anybody. The rest of the settings stands.
    configure({ neverBlock: ['192.0.2.0/24', 'not an address'] });
    await refused(await workerBlocks(ask), 409, /never-block list in the settings cannot be read/, 'a never-block entry that is no address');
    configure(ours);
    assert.deepEqual(await blocks(w.req).then((b) => b.count), 0, 'nothing was blocked by any of that');
    assert.equal(logged.filter((l) => l.event?.startsWith('aws-block')).length, 0);

    // ---- allowed: 201, seven days, on record as the worker's ----
    const before = Date.now(), done = await workerBlocks(ask, { 'x-forwarded-for': '198.18.0.1' });
    assert.equal(done.status, 201);
    const { block } = await done.json();
    assert.deepEqual({ ...block, addedAt: null, expiresAt: null }, { address: taker, addedAt: null, by: { worker: 'infraclaw' }, reason: ask.reason, incident, expiresAt: null });
    assert.ok(Date.parse(block.expiresAt) - Date.parse(block.addedAt) === 7 * 86400_000 && Date.parse(block.addedAt) >= before, 'the worker\'s blocks last a week');
    assert.deepEqual(logged.filter((l) => l.event === 'aws-block-added').map((l) => [l.address, l.actor, l.incident, l.expiresAt]), [[taker, { worker: 'infraclaw' }, incident, block.expiresAt]]);
    await refused(await workerBlocks(ask), 409, /blocked already/, 'a candidate is blocked once');
    // The worker cannot unblock, and what it reads says the address is dealt with.
    await refused(await asWorker(`/api/aws/blocks/${taker}`, { method: 'DELETE' }), 403, /blocks and cannot unblock/, 'the worker');
    assert.deepEqual((await (await asWorker('/api/aws/egress')).json()).peers.filter((p) => p.blocked).map((p) => p.address), [taker]);

    // ---- who reads what ----
    for (const [who, reader] of [['the worker', asWorker], ['the incident reader', bot(w, readToken)], ['an administrator', w.req], ['an admin API token', adminToken]]) {
      const response = await reader('/api/aws/blocks'), full = await response.json();
      assert.deepEqual([response.headers.get('cache-control'), response.headers.get('vary')], ['private, no-store', 'Cookie, Accept-Encoding'], who);
      assert.deepEqual([full.public, full.count, full.max, full.blocks.map((b) => [b.address, b.by, b.incident, b.inPlace, b.acls]), full.applied], [false, 1, 12, [[taker, { worker: 'infraclaw' }, incident, 0, 0]], null], who);
    }
    for (const [who, reader] of [['a visitor', bot(w)], ['an invented token', bot(w, 'x'.repeat(40))], ['a viewer token', viewerToken], ['a member who is no administrator', member.req]]) {
      const response = await reader('/api/aws/blocks'), text = await response.text();
      assert.deepEqual([response.status, response.headers.get('cache-control'), response.headers.get('vary')], [200, 'no-store', 'Cookie, Accept-Encoding'], who);
      assert.deepEqual(JSON.parse(text), who.startsWith('a member') ? { public: true, count: 0 } : { public: true, count: 1 }, who);
    }

    // ---- the worker's part is narrow: three blocks of its own, and never against a person's unblock ----
    const adminBlocks = (body, who = w.req, headers = {}) => who('/api/aws/blocks', { method: 'POST', ...json(body, who === w.req ? { 'x-csrf-token': csrf, ...headers } : headers) });
    const unblocks = (address, who = w.req) => who(`/api/aws/blocks/${address}`, { method: 'DELETE', headers: who === w.req ? { 'x-csrf-token': csrf } : {} });
    // A fifth of the rise is enough, and so is the second and the third block.
    assert.deepEqual([(await workerBlocks({ ...ask, address: second })).status, (await workerBlocks({ ...ask, address: third })).status], [201, 201]);
    await refused(await workerBlocks({ ...ask, address: fourth }), 409, /the worker's three blocks are in use; an administrator has to look/, 'a fourth block');
    // An administrator looks, and lets one go: the worker has room for another, and not for the one a person let go.
    assert.equal((await unblocks(third, adminToken)).status, 200);
    await refused(await workerBlocks({ ...ask, address: third }), 409, new RegExp(`lifted by an administrator on ${new Date().toISOString().slice(0, 4)}-\\d\\d-\\d\\d; an administrator's unblock holds for 30 days`), 'what an administrator unblocked');
    assert.equal((await workerBlocks({ ...ask, address: fourth })).status, 201);
    await refused(await workerBlocks({ ...ask, address: third }), 409, /lifted by an administrator/, 'and that is said before the limit is');
    await refused(await workerBlocks({ ...ask, address: small }), 409, /three blocks are in use/, 'three again');
    // The administrator may: block it again, and unblock it again.
    assert.deepEqual([(await adminBlocks({ address: third, reason: 'on second thoughts' })).status, (await unblocks(third)).status], [201, 200]);
    await refused(await workerBlocks({ ...ask, address: third }), 409, /lifted by an administrator/, 'the last word on it is still a person\'s');
    assert.deepEqual((await blocks(w.req)).blocks.map((b) => [b.address, b.by.worker]), [[taker, 'infraclaw'], [second, 'infraclaw'], [fourth, 'infraclaw']]);

    // ---- an administrator: a session, or an admin API token ----
    // Its own block needs no candidate, no incident, and no never-block list in the settings; and the worker's three do not stand in its way.
    configure();
    const kept = await adminBlocks({ address: bystander, reason: 'asked for by the owner', days: null });
    configure(ours);
    assert.equal(kept.status, 201);
    assert.deepEqual(await kept.json().then((r) => [r.block.by, r.block.expiresAt, r.block.incident]), [{ id: 9920871, login: 'someone' }, null, null], 'no candidate needed, and kept until removed');
    const week = await adminBlocks({ address: '203.0.113.9', reason: 'a week', days: 7 }, adminToken);
    assert.equal(week.status, 201);
    const weekBlock = (await week.json()).block;
    assert.deepEqual([weekBlock.by.login, typeof weekBlock.by.token, Date.parse(weekBlock.expiresAt) - Date.parse(weekBlock.addedAt)], ['someone', 'string', 7 * 86400_000], 'on record with the token it was done through');
    assert.equal((await adminBlocks({ address: '203.0.113.10', reason: 'the default' })).status, 201);
    await refused(await adminBlocks({ address: '203.0.113.11', reason: 'reason', incident }), 400, /unknown field "incident"/, 'an administrator names no incident');
    await refused(await adminBlocks({ address: '203.0.113.11', reason: 'reason', days: 366 }), 400, /days is 1 to 365/, 'days');
    await refused(await adminBlocks({ address: '203.0.113.11' }), 400, /a reason of 3 to 200 characters/, 'no reason');
    await refused(await adminBlocks([]), 400, /a JSON object is needed/, 'not an object');
    for (const [address, pattern] of [['198.51.100.1', /one of our own addresses/], ['10.0.0.1', /not an address of the public internet/], ['100.64.0.9', /not an address of the public internet/], ['2001:db8::7', /IPv6/], ['203.0.113.0/24', /not a range/], [taker, /blocked already/]])
      await refused(await adminBlocks({ address, reason: 'reason' }), 409, pattern, address);
    // Nobody blocks the address their own request comes from: the one nginx hands on, which is the last one somebody outside could not have written.
    const mine = '203.0.113.77';
    for (const [from, who] of [[mine, w.req], [mine, adminToken], [`::ffff:${mine}`, w.req], [`198.18.0.1, ${mine}`, w.req], [`${mine}, 10.0.0.5`, adminToken]])
      await refused(await adminBlocks({ address: mine, reason: 'reason' }, who, { 'x-forwarded-for': from }), 409, /Not blocked: this is the address your own request comes from/, `from ${from}`);
    // From anywhere else it gets as far as the next question; an address written in front of the real one is not where the request comes from.
    for (const from of ['203.0.113.78', `${mine}, 203.0.113.78`]) await refused(await adminBlocks({ address: mine, reason: 'reason', days: 366 }, w.req, { 'x-forwarded-for': from }), 400, /days is 1 to 365/, `from ${from}`);
    // The never-block list of the settings.
    configure({ neverBlock: ['203.0.113.64/26'] });
    await refused(await adminBlocks({ address: '203.0.113.100', reason: 'reason' }, adminToken), 409, /never-block list/, 'an address in a protected range');
    // One entry of it that is no address: the list cannot be read, which protects everything. It is not an empty list, and the other settings stand.
    configure({ neverBlock: ['203.0.113.64/26', '203.0.113.300'] });
    await refused(await adminBlocks({ address: '203.0.113.12', reason: 'reason' }), 409, /never-block list in the settings cannot be read/, 'a never-block list with an entry that is no address');
    assert.deepEqual([(await blocks(w.req)).public, (await blocks(viewerToken)).public, (await unblocks('203.0.113.12')).status], [false, true, 404], 'administrators are who they were, and unblocking goes on');
    // And it does not stand in the way of any other change to the settings, least of all of taking somebody's access away: a write that
    // does not touch the list saves, and the list goes through as the file has it, entry for entry, for whoever comes to correct it.
    const raw = ['203.0.113.64/26', '203.0.113.300'], onDisk = () => JSON.parse(readFileSync(settingsFile, 'utf8'));
    const access = (id, method, body) => w.req(`/api/access/${id}`, { method, ...(body ? json(body, { 'x-csrf-token': csrf }) : { headers: { 'x-csrf-token': csrf } }) });
    assert.equal((await access(583231, 'PUT', { login: 'octocat', role: 'operator', networks: ['testnet'] })).status, 200, 'access is given');
    assert.deepEqual([onDisk().operators.map((o) => o.id), onDisk().aws.neverBlock], [[9920871, 77, 583231], raw]);
    assert.equal((await access(583231, 'PUT', { login: 'octocat', role: 'viewer', networks: ['testnet'] })).status, 200, 'and changed');
    assert.deepEqual([(await access(583231, 'DELETE')).status, (await access(77, 'DELETE')).status], [200, 200], 'and taken away');
    assert.deepEqual([onDisk().operators.map((o) => o.id), onDisk().aws.neverBlock], [[9920871], raw]);
    const page = (await (await w.req('/api/settings')).json()).settings, save = (settings) => w.req('/api/settings', { method: 'PUT', ...json({ settings }, { 'x-csrf-token': csrf }) });
    assert.equal(page.aws.neverBlock, 'unreadable', 'the page is told that there is a list and that it cannot be read');
    assert.equal((await save({ ...page, pollSeconds: 45 })).status, 200, 'the page saves what it changed');
    assert.deepEqual([onDisk().pollSeconds, onDisk().aws.neverBlock], [45, raw]);
    // Still unreadable to the block list; and only a write that itself sets a list that is none is refused.
    await refused(await adminBlocks({ address: '203.0.113.12', reason: 'reason' }), 409, /never-block list in the settings cannot be read/, 'after those writes');
    await refused(await save({ ...page, aws: { ...page.aws, neverBlock: ['203.0.113.64/26', 'x'] } }), 400, /aws\.neverBlock/, 'a write that sets a list that is none');
    assert.deepEqual(onDisk().aws.neverBlock, raw);
    // A write that sets a list that is one puts it right.
    assert.equal((await save({ ...page, aws: { ...page.aws, neverBlock: ['203.0.113.64/26'] } })).status, 200);
    await refused(await adminBlocks({ address: '203.0.113.100', reason: 'reason' }), 409, /this address is on the never-block list/, 'the list is a list again');
    // Settings that cannot be read at all: nothing is blocked on the built-in defaults.
    writeFileSync(settingsFile, '{');
    await refused(await adminBlocks({ address: '203.0.113.12', reason: 'reason' }), 503, /Settings unavailable/, 'settings that cannot be read');
    configure(ours);
    // Unblock: a session, or an admin API token; then it is gone and can be blocked again.
    await refused(await w.req(`/api/aws/blocks/${bystander}`, { method: 'DELETE' }), 403, /./, 'a session without its CSRF token');
    const lifted = await unblocks(bystander);
    assert.deepEqual([lifted.status, await lifted.json()], [200, { removed: bystander }]);
    assert.deepEqual([(await unblocks(taker, adminToken)).status, (await unblocks(taker, adminToken)).status], [200, 404]);
    await refused(await adminToken('/api/aws/blocks/not-an-address', { method: 'DELETE' }), 404, /not blocked/, 'nothing by that name');
    const left = [second, fourth, '203.0.113.9', '203.0.113.10'];
    assert.deepEqual((await blocks(w.req)).blocks.map((b) => b.address), left);
    assert.deepEqual(logged.filter((l) => l.event === 'aws-block-removed').map((l) => [l.address, l.actor.login, typeof l.actor.token]),
      [[third, 'someone', 'string'], [third, 'someone', 'undefined'], [bystander, 'someone', 'undefined'], [taker, 'someone', 'string']]);
    assert.equal(logged.filter((l) => l.event === 'aws-block-added').length, 8);
    assert.ok(logged.filter((l) => l.event?.startsWith('aws-block')).every((l) => Number.isFinite(Date.parse(l.at))));
    const listFile = () => JSON.parse(readFileSync(join(w.dataDir, 'aws', 'blocklist.json'), 'utf8')), file = listFile();
    assert.deepEqual([file.schemaVersion, file.seq, file.blocks.length], [1, 12, 4], 'eight blocks and four unblocks: twelve changes, and no refusal counted');
    // What was let go is on record, by whom: the agent removes a deny for these, and for nothing else.
    assert.deepEqual(file.lifted.map((l) => [l.address, l.by.login, typeof l.by.token]).sort(), [[bystander, 'someone', 'undefined'], [taker, 'someone', 'string'], [third, 'someone', 'undefined']].sort());
    assert.ok(file.lifted.every((l) => Number.isFinite(Date.parse(l.at)) && l.by.id === 9920871));

    // ---- an administrator who was demoted a moment ago is none on the very next request ----
    const demoted = [{ id: 1, login: 'other', role: 'admin', networks: ['*'] }, ...original.operators.map((o) => (o.id === 9920871 ? { ...o, role: 'viewer' } : o))];
    for (const [what, attempt, said] of [
      ['reading the list', () => w.req('/api/aws/blocks'), async (r) => assert.deepEqual([r.status, r.headers.get('cache-control'), await r.json()], [200, 'no-store', { public: true, count: 4 }])],
      ['reading it with the token', () => adminToken('/api/aws/blocks'), async (r) => assert.deepEqual(await r.json(), { public: true, count: 4 })],
      ['blocking', () => adminBlocks({ address: '203.0.113.12', reason: 'reason' }), (r) => refused(r, 403, /Only admins and the triage worker block an address/, 'blocking')],
      ['blocking with the token', () => adminBlocks({ address: '203.0.113.12', reason: 'reason' }, adminToken), (r) => refused(r, 403, /Only admins and the triage worker block an address/, 'blocking with the token')],
      ['unblocking', () => unblocks(second), (r) => refused(r, 403, /Only admins unblock an address/, 'unblocking')],
      ['unblocking with the token', () => unblocks(second, adminToken), (r) => refused(r, 403, /Only admins unblock an address/, 'unblocking with the token')]]) {
      // An administrator on the request before; then the settings change, and nothing else is asked in between.
      configure(ours);
      assert.equal((await blocks(w.req)).public, false, what);
      configure(ours, demoted);
      await said(await attempt());
    }
    configure(ours);
    assert.deepEqual([(await blocks(w.req)).blocks.map((b) => b.address), listFile().seq], [left, 12], 'none of that changed the list');

    // ---- no address in anything a visitor or a member is served ----
    const handMade = [{ number: 10, direction: 'inbound', address: '203.0.113.200' }, { number: 10, direction: 'outbound', address: '203.0.113.200' }];
    writeFileSync(join(w.dataDir, 'aws', 'blocklist-state.json'), JSON.stringify({ at: at(), seq: 12, errors: [], refused: [], regions: [
      { region: 'us-west-2', read: true, errors: [], acls: [{ id: 'acl-00000001', vpcId: 'vpc-00000001', inbound: ['203.0.113.9', '203.0.113.10'], outbound: ['203.0.113.9'], foreign: [], unowned: handMade, errors: [] },
        { id: 'acl-00000002', vpcId: 'vpc-00000002', untagged: true, inbound: ['203.0.113.9'], outbound: ['203.0.113.9'], foreign: [], unowned: [], errors: ['NetworkAclNotTagged'] }] },
      { region: 'eu-west-1', read: false, errors: ['RequestExpired'], acls: [] }] }));
    const shown = await blocks(adminToken);
    assert.deepEqual(shown.blocks.map((b) => [b.address, b.inPlace, b.acls]), [[second, 0, 1], [fourth, 0, 1], ['203.0.113.9', 1, 1], ['203.0.113.10', 0, 1]]);
    // In place, not on the list: an administrator is shown where; which region the last pass could not read; and an ACL that holds denies and lost its tag.
    assert.deepEqual([shown.applied.unowned, shown.applied.unread, shown.applied.untagged], [handMade.map((u) => ({ region: 'us-west-2', acl: 'acl-00000001', ...u })), ['eu-west-1'], [{ region: 'us-west-2', acl: 'acl-00000002', addresses: ['203.0.113.9'] }]]);
    await w.req('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': csrf } });
    writeFileSync(join(member.dataDir, 'aws', 'egress.json'), readFileSync(join(w.dataDir, 'aws', 'egress.json')));
    for (const file_ of ['blocklist.json', 'blocklist-state.json', 'inventory.json']) writeFileSync(join(member.dataDir, 'aws', file_), readFileSync(join(w.dataDir, 'aws', file_)));
    for (const [who, reader] of [['a visitor', w.req], ['a member', member.req], ['a viewer token', viewerToken]]) for (const path of ['/api/aws/blocks', '/api/aws/egress', '/api/overview', '/api/networks/testnet', '/api/issues', '/api/remediation', '/api/remediation/triage', '/api/ci', '/api/settings', '/api/me']) {
      const text = await (await reader(path)).text();
      assert.ok(!text.includes('203.0.113.'), `${who}, ${path}`);
    }
    assert.deepEqual(await blocks(member.req), { public: true, count: 4 });
  } finally {
    w.close(); member.close();
    if (saved === undefined) delete process.env.INCIDENT_API_TOKEN_FILE; else process.env.INCIDENT_API_TOKEN_FILE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('API tokens: an open operation log and event stream end when the token is revoked', async () => {
  const w = await start();
  try {
    const csrf = await w.login();
    const issued = await issueToken(w, csrf, { label: 'stream', role: 'admin' });
    const id = '6c8139ad-e92f-40da-943d-1e001efaccb5';
    mkdirSync(join(w.dataDir, 'ops'), { recursive: true });
    writeFileSync(join(w.dataDir, 'ops', `${id}.json`), JSON.stringify({ id, network: 'testnet', status: 'running', request: { action: 'upgrade' }, createdAt: new Date().toISOString() }));
    writeFileSync(join(w.dataDir, 'ops', `${id}.log`), 'first line\n');
    const text = new TextDecoder();
    // Reads until the server ends the stream; fails the test if it is still open after the limit.
    const drain = async (response, limitMs) => {
      const reader = response.body.getReader();
      let seen = '';
      const timeout = setTimeout(() => reader.cancel('still open'), limitMs);
      try { for (;;) { const { done, value } = await reader.read(); if (done) break; seen += text.decode(value); } } finally { clearTimeout(timeout); }
      return seen;
    };
    const log = await bot(w, issued.token)(`/api/ops/${id}/log`);
    const events = await bot(w, issued.token)('/api/stream');
    assert.equal(log.status, 200); assert.equal(events.status, 200);
    const logDone = drain(log, 8000), eventsDone = drain(events, 8000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await w.req(`/api/tokens/${issued.id}`, { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    writeFileSync(join(w.dataDir, 'ops', `${id}.log`), 'first line\nwritten after the token was revoked\n');
    // The event stream is checked on its next event: an operation change is one.
    writeFileSync(join(w.dataDir, 'ops', `${id}.json`), JSON.stringify({ id, network: 'testnet', status: 'succeeded', request: { action: 'upgrade' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
    const [logText, eventText] = await Promise.all([logDone, eventsDone]);
    assert.match(logText, /first line/);
    assert.ok(!logText.includes('written after the token was revoked'), 'nothing after revocation');
    assert.match(logText, /event: error\ndata: \{"error":"API token unknown, revoked or expired"\}/);
    assert.match(eventText, /event: error/);
    assert.ok(!eventText.includes('"status":"succeeded"'), 'no event after revocation');
  } finally { w.close(); }
});

test('the public Webhooks answer cannot be used to find hook names by guessing', async () => {
  const hooksDir = mkdtempSync(join(tmpdir(), 'web-hooks-'));
  writeFileSync(join(hooksDir, 'hooks.json'), JSON.stringify({ schemaVersion: 1, hooks: { 'agent-directory': { source: 'github', events: ['pull_request'], listeners: { 'worker-vm': 'a'.repeat(64) } } } }));
  writeFileSync(join(hooksDir, 'agent-directory.secret'), 'fixture-hook-secret-0123456789\n');
  let now = Date.now();
  const w = await start(9920871, [], { hooksDir, clock: () => now });
  try {
    const look = async () => { const answer = await (await fetch(`${w.base}/api/hooks`)).json(); delete answer.at; return answer; };
    const probe = (name) => fetch(`${w.base}/api/hooks/${name}`, { method: 'POST', body: '{}', headers: { 'x-github-event': 'push', 'x-github-delivery': 'x', 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` } });
    const before = await look();
    for (const name of ['agent-directory', 'agent-directory', 'nothing-here']) assert.equal((await probe(name)).status, 401);
    now += 20_000; // past the few seconds the public answer is kept
    assert.deepEqual(await look(), before, 'refusals of a real name move nothing a stranger can read');
    // A real delivery is seen at once, not when the kept answer runs out.
    const body = '{"action":"opened"}';
    assert.equal((await fetch(`${w.base}/api/hooks/agent-directory`, { method: 'POST', body, headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'x',
      'x-hub-signature-256': `sha256=${createHmac('sha256', 'fixture-hook-secret-0123456789').update(body).digest('hex')}` } })).status, 202);
    assert.equal((await look()).summary.woke, 1);
    // They did happen, and an account with access sees them.
    await w.login();
    const full = await (await w.req('/api/hooks')).json();
    assert.deepEqual([full.hooks[0].deliveries.refused, full.summary.refused, full.hooks[0].level], [2, 2, 'info']);
  } finally { w.close(); rmSync(hooksDir, { recursive: true, force: true }); }
});

test('the Webhooks page: an account with access sees the hooks by name, everyone else counts', async () => {
  const hooksDir = mkdtempSync(join(tmpdir(), 'web-hooks-'));
  writeFileSync(join(hooksDir, 'hooks.json'), JSON.stringify({ schemaVersion: 1, hooks: {
    'agent-directory': { source: 'github', events: ['pull_request'], listeners: { 'worker-vm': 'a'.repeat(64) } },
    'forum-queue': { source: 'xenforo', events: ['user.insert'], listeners: { 'ubuntu-server-2': 'b'.repeat(64) } } } }));
  writeFileSync(join(hooksDir, 'agent-directory.secret'), 'fixture-hook-secret-0123456789\n');
  const named = (body) => /agent-directory|forum-queue|worker-vm|ubuntu-server-2|pull_request|user\.insert/.test(JSON.stringify(body));
  // An admin, an operator of one network, and an account that was never granted anything.
  const admin = await start(9920871, [], { hooksDir });
  const operator = await start(88, [{ id: 88, login: 'op', role: 'operator', networks: ['testnet'] }], { hooksDir });
  const stranger = await start(4242, [], { hooksDir });
  try {
    const anonymous = await (await fetch(`${admin.base}/api/hooks`)).json();
    assert.equal(anonymous.public, true);
    assert.deepEqual(anonymous.hooks, []);
    assert.deepEqual([anonymous.summary.hooks, anonymous.summary.down, anonymous.summary.starting], [2, 1, 1], 'one has no secret file, one waits for its listener');
    assert.equal(named(anonymous), false, 'nothing that names a hook, a listener or an event');
    assert.deepEqual(Object.keys(anonymous.summary).sort(), ['down', 'hooks', 'ignored', 'lastDeliveryAt', 'lastWakeAt', 'listening', 'startedAt', 'starting', 'woke'], 'no refusals and no warn: a stranger could move those');
    const answer = await fetch(`${admin.base}/api/hooks`);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    assert.match(answer.headers.get('vary') || '', /Cookie/);

    const csrf = await admin.login();
    const full = await (await admin.req('/api/hooks')).json();
    assert.equal(full.public, false);
    assert.deepEqual(full.hooks.map((h) => [h.name, h.source, h.level, h.listeners[0].id]), [['agent-directory', 'github', 'info', 'worker-vm'], ['forum-queue', 'xenforo', 'down', 'ubuntu-server-2']]);
    assert.equal(/secret-0123456789|aaaaaaaa|bbbbbbbb/.test(JSON.stringify(full)), false, 'no secret and no token digest, for anyone');

    await operator.login();
    const member = await (await operator.req('/api/hooks')).json();
    assert.equal(member.public, false, 'any account with access, as on the CI and AWS pages');
    assert.equal(member.hooks.length, 2);

    await stranger.login();
    const none = await (await stranger.req('/api/hooks')).json();
    assert.equal(none.public, true);
    assert.equal(named(none), false);

    // An admin token for every network reads it as its account does; one narrowed to a network does not.
    const all = await issueToken(admin, csrf, { label: 'all', role: 'admin', networks: ['*'] });
    const narrow = await issueToken(admin, csrf, { label: 'narrow', role: 'operator', networks: ['testnet'] });
    assert.equal((await (await bot(admin, all.token)('/api/hooks')).json()).hooks.length, 2);
    assert.equal((await (await bot(admin, narrow.token)('/api/hooks')).json()).public, true);
  } finally { admin.close(); operator.close(); stranger.close(); rmSync(hooksDir, { recursive: true, force: true }); }
});

// EventSource hands a page only the event types it has a listener for, and
// drops the rest without a sign: the Webhooks page waited for `hooks` for a day
// and got its updates from a timer.
test('every event the server pushes has a listener in the browser', () => {
  const server = readFileSync(new URL('./web.js', import.meta.url), 'utf8'), browser = readFileSync(new URL('../src/lib.js', import.meta.url), 'utf8');
  const pushed = [...new Set([...server.matchAll(/\bpush\('([a-z-]+)'/g)].map((m) => m[1]))].sort();
  const heard = JSON.parse(/STREAM_EVENTS = (\[[^\]]+\])/.exec(browser)[1].replaceAll("'", '"'));
  assert.ok(pushed.length >= 8, 'the pushes were found');
  assert.deepEqual(pushed.filter((e) => !heard.includes(e)), []);
  assert.deepEqual(heard.filter((e) => !pushed.includes(e)), [], 'no listener for an event nothing sends');
});

test('an open stream and an open operation log stop serving a session that signed out', async () => {
  const w = await start(9920871, [], { ciQueue: { secret: 'hook-secret' } });
  const ctl = new AbortController();
  try {
    const send = (id, priv) => {
      const body = JSON.stringify({ action: 'queued', organization: { login: 'dashpay' }, repository: { full_name: priv ? 'dashpay/hotfix' : 'dashpay/dash', private: priv },
        workflow_job: { id, run_id: id, status: 'queued', name: 'lint', workflow_name: 'CI', labels: ['x'], created_at: new Date().toISOString() } });
      return w.req('/api/ci/github-webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': 'workflow_job', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook-secret').update(body).digest('hex')}` } });
    };
    const settle = () => new Promise((r) => setTimeout(r, 2000)); // notices are debounced by 1 s; room for a loaded runner
    const csrf = await w.login();
    const id = '6c8139ad-e92f-40da-943d-1e001efaccb5';
    mkdirSync(join(w.dataDir, 'ops'), { recursive: true });
    writeFileSync(join(w.dataDir, 'ops', `${id}.json`), JSON.stringify({ id, network: 'testnet', status: 'running', request: { action: 'upgrade' }, createdAt: new Date().toISOString() }));
    writeFileSync(join(w.dataDir, 'ops', `${id}.log`), 'first line\n');
    // Both are opened while signed in, with the session's cookie.
    const stream = await w.req('/api/stream', { signal: ctl.signal });
    const seen = [];
    (async () => { try { for await (const chunk of stream.body) for (const m of String(Buffer.from(chunk)).matchAll(/^event: (\S+)/gm)) seen.push(m[1]); } catch { /* aborted */ } })();
    const log = await w.req(`/api/ops/${id}/log`, { signal: ctl.signal });
    assert.equal(log.status, 200);
    let logText = '', logEnded = false;
    (async () => { try { for await (const chunk of log.body) logText += String(Buffer.from(chunk)); } catch { /* closed */ } logEnded = true; })();
    await send(1, true);
    await settle();
    assert.equal(seen.includes('ci-queue'), true, 'signed in: the private notice arrives');
    assert.match(logText, /first line/);

    assert.equal((await w.req('/api/auth/logout', { method: 'POST', headers: { 'x-csrf-token': csrf } })).status, 200);
    seen.length = 0;
    writeFileSync(join(w.dataDir, 'ops', `${id}.log`), 'first line\nwritten after signing out\n');
    await send(2, true);
    await settle();
    assert.equal(seen.includes('ci-queue'), false, 'a private notice no longer reaches the stream');
    await send(3, false);
    await settle();
    assert.equal(seen.includes('ci-queue'), true, 'it stays open, as a visitor\'s');
    assert.equal(logEnded, true, 'the log stream was closed');
    assert.ok(!logText.includes('written after signing out'));
    assert.match(logText, /event: error\ndata: \{"error":"Signed out, or access to this network was removed"\}/);
  } finally { ctl.abort(); w.close(); }
});

// The built-in defaults name an admin. A read of settings.json that fails once
// (too many open files, an I/O error) answers with them; remembered under the
// stamp of the good file, they would stay until the next change.
test('a read of the settings that fails once is refused and not remembered', async () => {
  const w = await start(9920871, [{ id: 77, login: 'other', role: 'admin', networks: ['*'] }]);
  const real = fs.readFileSync;
  try {
    const csrf = await w.login();
    const token = bot(w, (await issueToken(w, csrf, { label: 'was admin', role: 'admin' })).token);
    // Another admin makes the account a viewer: in the file it is one from now on.
    const s = JSON.parse(readFileSync(join(w.dataDir, 'settings.json'), 'utf8'));
    s.operators = [{ id: 77, login: 'other', role: 'admin', networks: ['*'] }, { id: 9920871, login: 'someone', role: 'viewer', networks: ['testnet'] }];
    writeFileSync(join(w.dataDir, 'settings.json'), JSON.stringify(s));
    assert.equal((await (await token('/api/me')).json()).role, 'viewer');
    // The agent replaces devnets.json, and the read of settings.json that follows fails, once.
    let failures = 1;
    fs.readFileSync = (path, ...rest) => {
      if (failures && String(path).endsWith('settings.json')) { failures -= 1; throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }); }
      return real(path, ...rest);
    };
    syncBuiltinESMExports();
    writeFileSync(join(w.dataDir, 'devnets.json'), '{}');
    assert.equal((await token('/api/me')).status, 503, 'no answer from the defaults');
    assert.equal(failures, 0, 'the read did fail');
    const after = await token('/api/me');
    assert.deepEqual([after.status, (await after.json()).role], [200, 'viewer'], 'the next request reads the file again');
  } finally { fs.readFileSync = real; syncBuiltinESMExports(); w.close(); }
});

test('one address holds a bounded number of live streams, and gets them back when it closes one', async () => {
  const w = await start(9920871, [], { streamsPerAddress: 2 });
  const open = [];
  const stream = async () => { const ctl = new AbortController(); const r = await w.req('/api/stream', { signal: ctl.signal }); if (r.status === 200) open.push(ctl); else await r.arrayBuffer(); return r; };
  try {
    assert.deepEqual([(await stream()).status, (await stream()).status], [200, 200]);
    const refused = await stream();
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('retry-after'), '30');
    assert.equal((await w.req('/api/overview')).status, 200, 'only streams are counted');
    open.shift().abort();
    let again = 0;
    for (let i = 0; i < 40 && again !== 200; i++) { await new Promise((r) => setTimeout(r, 50)); again = (await stream()).status; }
    assert.equal(again, 200);
    // The visitors hold their two again. An account at the same address has its own.
    await w.login();
    assert.equal((await stream()).status, 200, 'a signed-in stream is not refused for the visitors\' two');
  } finally { for (const s of open) s.abort(); w.close(); }
});

test('CI: viewers with the same access share one summary until the next report; reporters are for administrators only', async () => {
  const w = await start(9920871, [{ id: 777, login: 'other-admin', role: 'admin', networks: ['*'] }]);
  try {
    let made = 0;
    const summary = w.app.ci.summary;
    w.app.ci.summary = (o) => { made++; return summary(o); };
    const csrf = await w.login();
    const read = async () => (await w.req('/api/ci')).json();
    assert.deepEqual((await read()).reporters, []);
    await read();
    assert.equal(made, 1);
    const created = await w.req('/api/ci/reporters', { method: 'POST', body: JSON.stringify({ label: 'mac' }), headers: { 'content-type': 'application/json', 'x-csrf-token': csrf } });
    assert.equal(created.status, 201);
    assert.deepEqual((await read()).reporters.map((r) => r.id), ['mac']);
    const signedOut = async () => (await (await fetch(w.base + '/api/ci')).json()).hosts.length;
    assert.deepEqual([(await read()).hosts.length, await signedOut()], [0, 0]);
    const stream = await fetch(w.base + '/api/stream', { signal: AbortSignal.timeout(10_000) }), reader = stream.body.getReader();
    const { token } = await created.json();
    const report = { v: 1, host: { hostname: 'mac', os: 'macOS' }, runners: [], jobs: [] };
    assert.equal((await w.req('/api/ci/report', { method: 'POST', body: JSON.stringify(report), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } })).status, 200);
    for (let seen = ''; !seen.includes('event: ci\n');) seen += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.deepEqual([(await read()).hosts.length, await signedOut()], [1, 1], 'a page that reloads for the event gets the report it announces');
    // The same account a moment later, no longer an administrator: the answer kept for administrators is not for it.
    const settingsFile = join(w.dataDir, 'settings.json'), settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    const roles = (role) => { for (const o of settings.operators) if (o.id === 9920871) Object.assign(o, { role, networks: ['*'] }); writeFileSync(settingsFile, JSON.stringify(settings)); };
    roles('viewer');
    await w.req('/api/overview');
    const member = await read();
    assert.deepEqual([member.public, member.hosts.length, member.reporters], [undefined, 1, undefined]);
    roles('admin');
    await w.req('/api/overview');
    assert.equal((await w.req('/api/ci/reporters/mac', { method: 'DELETE', headers: { 'x-csrf-token': csrf } })).status, 200);
    assert.deepEqual((await read()).reporters, []);
    const anonymous = await (await fetch(w.base + '/api/ci')).json();
    assert.deepEqual([anonymous.public, anonymous.reporters], [true, undefined]);
  } finally { w.close(); }
});

test('large answers are compressed; a live stream is not and arrives at once', async () => {
  const w = await start();
  try {
    const encoding = async (path, accept) => (await fetch(w.base + path, { headers: { 'accept-encoding': accept } })).headers.get('content-encoding');
    assert.equal(await encoding('/api/overview', 'gzip'), 'gzip');
    assert.equal(await encoding('/api/overview', 'identity'), null);
    assert.equal((await (await fetch(w.base + '/api/overview', { headers: { 'accept-encoding': 'gzip' } })).json()).networks.length, 2);
    const stream = await fetch(w.base + '/api/stream', { headers: { 'accept-encoding': 'gzip, br' }, signal: AbortSignal.timeout(5000) });
    assert.equal(stream.headers.get('content-encoding'), null);
    const reader = stream.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /^retry: 3000/);
    await reader.cancel();
  } finally { w.close(); }
});
