// Renders the real frontend against fixture agent state and walks the public
// board and the operator deploy flow. No cloud, SSH or identity provider.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { createWeb } from '../server/web.js';
import { legacyNetwork } from '../agent/fixtures/legacy-network.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';

const temp = mkdtempSync(join(tmpdir(), 'dash-status-browser-'));
const at = new Date().toISOString();
const container = (name, image, running = true) => ({ name, image, repo: image.split(/[:@]/)[0], running, state: running ? 'running' : 'exited', restarts: 0, startedAt: at, ports: [] });
const system = { load: [0.2, 0.3, 0.3], cpus: 2, memTotal: 4e9, memAvailable: 2e9, uptime: 86400 * 30, disks: [{ mount: '/', size: 5e10, used: 2e10, avail: 3e10 }], os: 'Ubuntu 22.04', kernel: '6.8' };
function state(name, chain, platform) {
  const hosts = [];
  const add = (hostName, role, data, n) => hosts.push({ name: hostName, role, state: 'running', publicIp: `192.0.2.${n}`, privateIp: `10.0.0.${n}`, instanceId: `i-PRIVATE${String(n).padStart(9, '0')}`, instanceType: 't4g.small', arch: 'arm64', az: 'us-west-2a', tagged: true, probe: { ok: true, at, ms: 900, data: { system, ...data } } });
  for (let i = 1; i <= 4; i++) add(`hp-masternode-${i}`, 'validator', {
    core: { chain, blocks: 1000, headers: 1000, chainLockHeight: 1000, subversion: '/Dash Core:23.1.8/', protocol: 70240, connections: 40, synced: true, masternode: { state: 'READY', posePenalty: 0, proTxHash: 'ab'.repeat(32), type: 'Evo' } },
    tenderdash: platform ? { height: 500, network: platform, protocolApp: 13, peers: 30, version: '1.8.1', validatorSetSize: 4, blockTime: at } : null,
    dapi: { ok: true, latencyMs: 25, dapiVersion: '4.2.0-beta.5', driveVersion: '4.2.0-beta.5' },
    containers: [container('dashmate-core-1', 'dashpay/dashd:23'), container('dashmate-drive_abci-1', 'dashpay/drive:4.2.0-beta.5'), container('dashmate-drive_tenderdash-1', 'dashpay/tenderdash:1.8.1'), container('dashmate-rs_dapi-1', 'dashpay/rs-dapi:4.2.0-beta.5'), container('dashmate-gateway-1', 'dashpay/envoy:1.30.2-impr.1'), container('dashmate-dashmate_helper-1', 'dashpay/dashmate-helper:4.2.0-beta.4')],
  }, i);
  for (let i = 1; i <= 2; i++) add(`seed-${i}`, 'seed', { core: { chain, blocks: 1000, connections: 90, connectionsIn: 80 }, tenderdash: { source: 'p2p', peers: 25, network: platform }, containers: [container('dashd', 'dashpay/dashd:23'), container('tenderdash', 'dashpay/tenderdash:1.8.1')] }, 10 + i);
  add('web-1', 'web', { core: { chain, blocks: 1000, subversion: '/Dash Core:23.0.0/' }, insight: { blocks: 1000, syncStatus: 'finished', syncPercentage: 100 }, faucet: { status: 200, latencyMs: 300, title: 'Dash Faucet' }, containers: [container('insight', 'dashpay/insight:4.0.10'), container('faucet', 'dashpay/multifaucet:0.9.2')] }, 20);
  add('wallet-1', 'wallet', { core: { chain, blocks: 1000, wallets: [{ name: 'dashd-wallet-1-faucet', trusted: 147078.24 }, { name: 'dashd-wallet-1-mno', trusted: 298406.03 }] }, containers: [container('dashd', 'dashpay/dashd:22.1.0')] }, 21);
  hosts.push({ name: 'masternode-9', role: 'masternode', state: 'running', publicIp: '192.0.2.40', instanceId: 'i-PRIVATE000000040', tagged: true, probe: { ok: false, at, ms: 12000, error: 'Timed out while waiting for handshake' } });
  return { network: name, generatedAt: at, pollSeconds: 30, discovery: { at }, endpoints: [{ label: 'Insight', url: 'https://insight.testnet.networks.dash.org/insight/', status: 200, ok: true, ms: 40 }], hosts };
}

const dataDir = join(temp, 'data');
mkdirSync(join(dataDir, 'state'), { recursive: true });
writeFileSync(join(dataDir, 'state', 'testnet.json'), JSON.stringify(state('testnet', 'test', 'dash-testnet-51')));
writeFileSync(join(dataDir, 'state', 'devnet-moutai.json'), JSON.stringify(state('devnet-moutai', 'devnet-moutai', 'dash-devnet-moutai')));
const settings = structuredClone(DEFAULT_SETTINGS);
settings.networks.push(structuredClone(legacyNetwork));
settings.operators.push({ id: 42, login: 'fixture-operator', role: 'admin', networks: ['*'] });
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(settings));

// One failed job of a pull request's run as a pool runner reports it, and GitHub's side of it below: the pull request
// was merged an hour before the job ran. The CI page marks it "superseded" for a member, and for nobody else.
const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
const refused = { runner: 'r730-light-0000ff', runnerName: 'r730-light-0000ff', pool: 'light', name: 'Select compatible runner image', start: hoursAgo(0.3), end: hoursAgo(0.29), result: 'Failed',
  repo: 'dashpay/platform', runId: 77, attempt: 1, workflow: 'Tests', event: 'pull_request', headRef: 'fix/fixture', ref: 'refs/pull/7/merge', visibility: 'public' };
const fetcher = async (url) => {
  if (url.includes('/actions/runs/77/attempts/1/jobs')) return Response.json({ jobs: [{ id: 770, name: refused.name, status: 'completed', conclusion: 'failure', head_sha: 'a'.repeat(40), created_at: hoursAgo(2), started_at: refused.start, completed_at: refused.end,
    runner_name: refused.runnerName, labels: ['dash-x64-light'], steps: [{ name: 'Select provisioned pool or exact PR candidate', conclusion: 'failure', started_at: refused.start }] }] });
  if (url.endsWith('/repos/dashpay/platform/pulls/7')) return Response.json({ state: 'closed', closed_at: hoursAgo(1.3), merged_at: hoursAgo(1.3), head: { sha: 'a'.repeat(40), ref: 'fix/fixture', repo: { full_name: 'dashpay/platform' } } });
  if (url.endsWith('/repos/dashpay/platform/actions/runs/77/attempts/1')) return Response.json({ event: 'pull_request', created_at: hoursAgo(2), run_started_at: hoursAgo(2) });
  if (url.includes('access_token')) return Response.json({ access_token: 'fixture-token' });
  if (url.includes('api.github.com/users/octocat')) return Response.json({ id: 583231, login: 'octocat', name: 'The Octocat', type: 'User', avatar_url: 'data:,' });
  if (url.includes('hub.docker.com')) return Response.json({ results: [{ name: '4.2.0-beta.5', last_updated: at, images: [{ architecture: 'amd64' }, { architecture: 'arm64' }] }] });
  return Response.json({ id: 42, login: 'fixture-operator' });
};
const origin = 'http://127.0.0.1:4799';
// Wake hooks: four, as on the live console. One listener asks and stays connected, one never does.
const hooksDir = join(temp, 'hooks'), hookSecret = 'fixture-hook-secret-0123456789', hookToken = 'fixture-listener-token-0123456789abcdef';
const tokenDigest = createHash('sha256').update(hookToken).digest('hex');
mkdirSync(hooksDir);
writeFileSync(join(hooksDir, 'hooks.json'), JSON.stringify({ schemaVersion: 1, hooks: {
  'agent-directory': { source: 'github', events: ['pull_request', 'push'], listeners: { 'worker-vm': tokenDigest } },
  'platform-release': { source: 'github', events: ['release'], listeners: { 'ubuntu-server-2': tokenDigest } },
  'platform-release-jobs': { source: 'github', events: ['workflow_job'], match: [{ path: 'workflow_job.labels', pattern: '^platform-release-' }], listeners: { 'ubuntu-server-2': tokenDigest } },
  'forum-queue': { source: 'xenforo', events: ['user.insert', 'post.insert', 'thread.insert'], listeners: { 'fixture-absent-listener': 'c'.repeat(64) } } } }));
for (const name of ['agent-directory', 'platform-release', 'platform-release-jobs', 'forum-queue']) writeFileSync(join(hooksDir, `${name}.secret`), hookSecret);
// The triage worker's token, as the console holds it: a digest.
const triageToken = 'fixture-triage-worker-token-0123456789abc', triageWorkersFile = join(temp, 'triage-workers.json');
writeFileSync(triageWorkersFile, JSON.stringify({ schemaVersion: 1, workers: { infraclaw: createHash('sha256').update(triageToken).digest('hex') } }));
const app = createWeb({ dataDir, origin, hooksDir, triageWorkersFile, triageSettleMs: 0, ciQueue: { secret: 'fixture-ci' }, auth: { clientId: 'fixture', clientSecret: 'fixture', fetcher }, fetcher });
const server = app.listen(4799, '127.0.0.1');
const browser = await chromium.launch();
mkdirSync('artifacts', { recursive: true });
try {
  for (const [label, viewport] of [['desktop', { width: 1600, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin);
    await page.getByText('Core height').first().waitFor();
    assert.ok((await page.locator('body').innerText()).includes('Testnet'));
    await page.screenshot({ path: `artifacts/overview-${label}.png`, fullPage: true });
    await page.goto(origin + '/n/testnet');
    await page.getByText('Seeds · 2').waitFor();
    await page.getByRole('region', { name: 'Functional monitoring' }).waitFor();
    const search = page.getByPlaceholder('filter: name, IP, version, reason…');
    assert.ok((await search.boundingBox()).width >= 160, 'search stays usable on mobile');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'long real endpoint URLs must not widen the document');
    const text = await page.locator('body').innerText();
    assert.ok(text.includes('seed-2') && text.includes('wallet-1') && text.includes('web-1'));
    assert.ok(!text.includes('i-PRIVATE') && !text.includes('10.0.0.'), 'public view must not expose instance IDs or private IPs');
    await page.screenshot({ path: `artifacts/network-${label}.png`, fullPage: true });
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Operator: sign in, prepare an upgrade from the form.
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const start = await page.request.get(origin + '/api/auth/github', { maxRedirects: 0 });
  const state = new URL(start.headers().location).searchParams.get('state');
  await page.goto(`${origin}/api/auth/callback?state=${state}&code=fixture`);
  await page.goto(origin + '/n/devnet-moutai/deploy');
  await page.getByText('Upgrade images').click();
  // Every healthy node starts selected; the unreachable one does not.
  await page.getByText('2 · Nodes · 6 selected').waitFor();
  await page.getByRole('button', { name: 'clear' }).click();
  await page.getByRole('row', { name: /hp-masternode-1/ }).click();
  await page.getByLabel(/^helper/).check();
  await page.getByRole('button', { name: '4.2.0-beta.5' }).click();
  await page.screenshot({ path: 'artifacts/deploy.png', fullPage: true });
  // One click: the upgrade starts as soon as its plan is ready (the default).
  await page.getByRole('button', { name: 'Upgrade now' }).click();
  await page.waitForURL('**/n/devnet-moutai/ops/*');
  const [file] = readdirSync(join(dataDir, 'requests')).filter((f) => f.endsWith('.json'));
  const q = JSON.parse(readFileSync(join(dataDir, 'requests', file), 'utf8'));
  assert.deepEqual([q.action, q.nodes, q.components, q.images, q.options.autoRun], ['upgrade', ['hp-masternode-1'], ['helper'], { helper: 'dashpay/dashmate-helper:4.2.0-beta.5' }, true]);
  rmSync(join(dataDir, 'requests', file));
  // From the network page: newer releases are offered, one click rolls them out.
  await page.goto(origin + '/n/devnet-moutai');
  await page.getByText('updates available').waitFor();
  await page.getByRole('button', { name: 'Upgrade now' }).click();
  await page.waitForURL('**/n/devnet-moutai/ops/*');
  const [one] = readdirSync(join(dataDir, 'requests')).filter((f) => f.endsWith('.json'));
  const u = JSON.parse(readFileSync(join(dataDir, 'requests', one), 'utf8'));
  assert.deepEqual([u.components, u.images, u.options.autoRun, u.nodes.sort()], [['helper'], { helper: 'dashpay/dashmate-helper:4.2.0-beta.5' }, true, ['hp-masternode-1', 'hp-masternode-2', 'hp-masternode-3', 'hp-masternode-4']]);
  rmSync(join(dataDir, 'requests', one));
  // Admin: prepare (non-destructive) a Platform wipe/redeploy of a dashmate devnet.
  await page.goto(origin + '/n/devnet-moutai/reset');
  await page.getByText('Wipe and redeploy Platform').waitFor();
  await page.screenshot({ path: 'artifacts/platform-reset.png', fullPage: true });
  await page.getByRole('button', { name: 'Prepare (non-destructive)' }).click();
  await page.waitForURL('**/n/devnet-moutai/ops/*');
  const reset = readdirSync(join(dataDir, 'requests')).map((f) => JSON.parse(readFileSync(join(dataDir, 'requests', f), 'utf8'))).find((x) => x.action === 'platform-reset');
  assert.deepEqual(reset.images, { drive: 'dashpay/drive:4.2.0-beta.5', dapi: 'dashpay/rs-dapi:4.2.0-beta.5', tenderdash: 'dashpay/tenderdash:1.8.1' });
  assert.equal(reset.options.epochSeconds, 3600);

  // Admin: prepare a new devnet from the form.
  await page.goto(origin + '/devnets/new');
  await page.getByPlaceholder('bonsai').fill('fixture');
  await page.screenshot({ path: 'artifacts/new-devnet.png', fullPage: true });
  await page.getByRole('button', { name: 'Prepare plan for review' }).click();
  await page.waitForURL('**/n/devnet-fixture/ops/*');
  const created = readdirSync(join(dataDir, 'requests')).map((f) => JSON.parse(readFileSync(join(dataDir, 'requests', f), 'utf8'))).find((x) => x.action === 'create-devnet');
  assert.equal(created.network, 'devnet-fixture');
  assert.equal(created.devnet.validators, 13);
  assert.equal(created.devnet.platformEpochSeconds, 3600, 'Platform epochs default to one hour');
  assert.equal(created.devnet.subnetId, undefined, 'placement is never sent by the browser');
  await page.goto(origin + '/settings');
  await page.getByPlaceholder('GitHub login, e.g. octocat').fill('octocat');
  await page.getByRole('button', { name: 'Look up' }).click();
  await page.getByText('The Octocat').waitFor();
  const accessForm = page.locator('form', { hasText: 'Add a GitHub user' });
  await accessForm.locator('select').selectOption('viewer');
  await accessForm.locator('.chip', { hasText: 'devnet-moutai' }).click();
  await page.getByRole('button', { name: 'Add @octocat' }).click();
  // Saved on add, with no page-wide Save: a reload keeps the new account.
  await page.getByText('saved', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save settings' }).isDisabled(), true, 'adding access leaves nothing unsaved');
  await page.reload();
  await page.getByText('@octocat').waitFor();
  const saved = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  assert.deepEqual(saved.operators.find((o) => o.login === 'octocat'), { id: 583231, login: 'octocat', role: 'viewer', networks: ['devnet-moutai'] });
  // API tokens: issued once in Settings, used by a bot with no session, revoked from the table.
  const tokenForm = page.locator('form', { hasText: 'Issue a token for a bot' });
  await tokenForm.getByPlaceholder('label, e.g. infraclaw').fill('fixture bot');
  await tokenForm.locator('select').selectOption('admin');
  await tokenForm.getByRole('button', { name: 'Issue token' }).click();
  const apiToken = (await tokenForm.locator('.select-all').innerText()).trim();
  assert.match(apiToken, /^dst_[a-f0-9]{8}_[A-Za-z0-9_-]{43}$/);
  const asBot = (path, init = {}) => fetch(origin + path, { ...init, headers: { authorization: `Bearer ${apiToken}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } });
  const botMe = await (await asBot('/api/me')).json();
  assert.deepEqual([botMe.user.login, botMe.admin], ['fixture-operator', true]);
  assert.equal((await asBot('/api/tokens')).status, 403, 'a token never manages tokens');
  const tokenRow = page.getByRole('row', { name: /fixture bot/ });
  await tokenRow.waitFor();
  await page.screenshot({ path: 'artifacts/settings.png', fullPage: true });
  page.once('dialog', (d) => d.accept());
  await tokenRow.getByRole('button', { name: 'revoke' }).click();
  await page.getByText('No API tokens.').waitFor();
  assert.equal((await asBot('/api/me')).status, 401, 'revoked');
  assert.equal(await page.getByRole('button', { name: 'Save settings' }).isDisabled(), true, 'tokens leave nothing unsaved');

  // Infrastructure pages: CI runners (a reporter's push) and the AWS inventory.
  const { id: reporter } = app.ci.addReporter('mac-runner-fixture');
  const hour = (h) => new Date(Date.now() - h * 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  app.ci.ingest(reporter, { v: 1, reporter: '1', python: '3.9.6', at: hour(0),
    host: { hostname: 'fixture.lan', os: 'macOS 26.6.2', arch: 'arm64', cpus: 14, load: [2, 2, 2], memTotal: 38e9, memUsed: 20e9, uptimeSec: 86400, disks: [{ path: '/System/Volumes/Data', total: 5e11, free: 1.2e11 }], docker: null },
    runners: [{ key: '/Users/runner/actions-runner', name: 'mac-runner-fixture', pool: 'platform-repositories', kind: 'native', version: '2.337.0', listening: true, busy: true, job: { name: 'Swift SDK build', start: hour(0.1), repo: 'dashpay/platform', runId: 1, workflow: 'Tests' }, diag: { bytes: 6e9, files: 162880 } }],
    jobs: [3, 5, 9, 30].map((h, i) => ({ runner: '/Users/runner/actions-runner', runnerName: 'mac-runner-fixture', name: 'Swift SDK build', start: hour(h), end: hour(h - 0.1), result: i === 1 ? 'Failed' : 'Succeeded', repo: 'dashpay/platform', runId: 10 + i, attempt: 1, workflow: 'Tests', visibility: 'public' })) });
  // A dash-ci-pool host: a pool of single-use runners, no long-lived ones.
  const { id: poolReporter } = app.ci.addReporter('r730-fixture');
  app.ci.ingest(poolReporter, { v: 1, reporter: '2', python: '3.11.2', at: hour(0),
    host: { hostname: 'proxmox3', os: 'Debian GNU/Linux 12 (bookworm)', arch: 'x86_64', cpus: 88, load: [6, 5, 5], memTotal: 270e9, memUsed: 120e9, uptimeSec: 864000, disks: [{ path: '/', total: 9e11, free: 4e11 }], docker: null },
    runners: [],
    pools: [{ name: 'light', controller: 'r730', backend: 'proxmox-lxc', labels: ['self-hosted', 'Linux', 'X64', 'dash-x64-light'], size: 12, idle: 9, busy: 2, starting: 1, draining: false, at: hour(0),
      instances: [{ name: 'r730-light-0a1b2c', state: 'busy', since: hour(0.01) }, { name: 'r730-light-3d4e5f', state: 'busy', since: hour(0.02) }] }],
    jobs: [0.5, 1, 2, 4, 6, 20].map((h, i) => ({ runner: `r730-light-00000${i}`, runnerName: `r730-light-00000${i}`, pool: 'light', name: i % 2 ? 'Validate PR title' : 'Lint', start: hour(h), end: hour(h - 0.01), result: i === 2 ? 'Failed' : 'Succeeded', repo: 'dashpay/dash', runId: 40 + i, attempt: 1, workflow: 'CI', visibility: 'public' })).concat(refused) });
  // The server asks GitHub about the failed job of the pull request, as it does once a minute.
  await app.ci.tick();
  // The CI history: finished jobs as the org webhook delivers them, one of them in a private repository, and one waiting.
  const deliver = async (event, payload) => {
    const body = JSON.stringify({ organization: { login: 'dashpay' }, ...payload });
    const r = await fetch(`${origin}/api/ci/github-webhook`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'fixture-ci').update(body).digest('hex')}` } });
    assert.ok(r.ok, `webhook ${event}`);
  };
  for (const [i, [repo, file, job, labels, conclusion, minutes]] of [['platform', 'tests', 'Rust workspace tests', ['self-hosted', 'dash-x64-build'], 'success', 45], ['platform', 'tests', 'Swift SDK build', ['macos-26'], 'failure', 20], ['dash', 'build', 'linux64', ['ubuntu-24.04'], 'success', 90],
    ['dash', 'build', 'lint', ['dash-x64-light'], 'cancelled', 2], ['private-hotfix', 'build', 'linux64', ['ubuntu-24.04'], 'success', 30]].entries()) {
    const repository = { full_name: `dashpay/${repo}`, private: repo === 'private-hotfix' }, id = 9000 + i;
    await deliver('workflow_run', { repository, workflow_run: { id, name: file === 'tests' ? 'Tests' : 'CI', path: `.github/workflows/${file}.yml`, event: 'push', actor: { login: 'fixture-author' }, head_branch: 'v5-dev', status: 'completed', conclusion, created_at: hour(4) } });
    await deliver('workflow_job', { repository, workflow_job: { id, run_id: id, run_attempt: 1, status: 'completed', conclusion, name: job, workflow_name: file === 'tests' ? 'Tests' : 'CI', labels, head_branch: 'v5-dev', runner_name: 'fixture-runner', runner_group_name: labels[0] === 'ubuntu-24.04' ? 'GitHub Actions' : 'Default',
      created_at: hour(3.1), started_at: hour(3), completed_at: hour(3 - minutes / 60), steps: [{ name: 'Run the tests', conclusion, started_at: hour(3), completed_at: hour(3 - minutes / 60) }] } });
  }
  await deliver('workflow_job', { repository: { full_name: 'dashpay/dash', private: false }, workflow_job: { id: 9100, run_id: 9100, status: 'queued', name: 'waits', workflow_name: 'CI', labels: ['ubuntu-24.04'], created_at: hour(1) } });
  mkdirSync(join(dataDir, 'aws'), { recursive: true });
  writeFileSync(join(dataDir, 'aws', 'inventory.json'), JSON.stringify({ at, tookMs: 4000, regions: ['us-west-2'], errors: [],
    instances: [{ region: 'us-west-2', az: 'us-west-2a', id: 'i-0123456789abcdef0', type: 't4g.small', state: 'running', launchTime: at, publicIp: '192.0.2.9', tags: { Name: 'dn-testnet-masternode-1', DashNetwork: 'testnet' }, volumes: ['vol-1'], vcpus: 2, memoryMiB: 2048, lifecycle: 'on-demand' }],
    volumes: [{ region: 'us-west-2', id: 'vol-1', sizeGiB: 50, type: 'gp3', state: 'in-use', attachedTo: 'i-0123456789abcdef0' }, { region: 'us-west-2', id: 'vol-2', sizeGiB: 200, type: 'gp2', state: 'available', attachedTo: null, createTime: at }],
    addresses: [], natGateways: [], loadBalancers: [], lambda: [], dynamodb: [], ecr: [{ region: 'eu-west-1', name: 'rs-dapi', images: 7770, untagged: 5402, bytes: 4.45e11, lastPush: at }], snapshots: [], cloudfront: [], s3: [],
    costs: { at, month: at.slice(0, 7), monthToDate: 3270.85, monthEndEstimate: 3503.4, lastMonth: 3109.17, byService: [{ service: 'EC2 - Other', amount: 1178.9 }, { service: 'Amazon Elastic Compute Cloud - Compute', amount: 897.3 }], daily: [{ day: at.slice(0, 10), amount: 110.2 }] } }));
  // Data transfer out: testnet tripled in its last two days and one outside address is on eleven of its nodes; a devnet at its baseline; one too young for one.
  const sent = (perDay, more = {}) => ({ region: 'us-west-2', instances: 50, baselinePerDayBytes: perDay, last24hBytes: perDay, recent6hBytes: perDay / 4, expected6hBytes: perDay / 4, ratio: 1, excessBytes: 0, state: 'normal', since: null,
    daily: new Array(15).fill(perDay), hourly: new Array(72).fill(perDay / 24), top: [], ...more });
  writeFileSync(join(dataDir, 'aws', 'egress.json'), JSON.stringify({ at, windowEndsAt: at, regions: ['us-west-2'], inventory: { at, complete: true }, errors: [], remembered: [], groups: [
    sent(350e9, { group: 'testnet', last24hBytes: 1070e9, recent6hBytes: 267.5e9, ratio: 3.06, excessBytes: 180e9, state: 'above', since: hour(30), daily: Array.from({ length: 15 }, (_, d) => (d < 13 ? 350e9 : 1070e9)),
      top: [{ id: 'i-0123456789abcdef0', name: 'dn-testnet-hp-masternode-13', recent6hBytes: 20e9, expected6hBytes: 2e9 }] }),
    sent(12e9, { group: 'devnet-moutai', instances: 9 }), sent(null, { group: 'devnet-new', instances: 4, last24hBytes: 3e9, recent6hBytes: 1e9, expected6hBytes: null, ratio: null, excessBytes: null, state: 'learning', daily: [...new Array(12).fill(0), 2e9, 3e9, 3e9] })],
  peers: [{ network: 'testnet', group: 'testnet', address: '203.0.113.7', client: 'opentxs:3.2.1', hosts: 11, countingHosts: 11, sentBytes: 40e9, blockBytes: 39e9, bytesPerSecond: 7_700_000,
    regions: [{ region: 'us-west-2', countingHosts: 11, sentBytes: 40e9, bytesPerSecond: 7_700_000 }], inbound: true, at, candidate: true },
    { network: 'testnet', group: 'testnet', address: '203.0.113.99', client: 'DashCore:23.1.8', hosts: 1, sentBytes: 1e9, blockBytes: 1e9, bytesPerSecond: 90_000, inbound: false, at, candidate: false }] }));
  for (const [label, viewport] of [['desktop', { width: 1600, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
    await page.setViewportSize(viewport);
    await page.goto(origin + '/ci');
    await page.getByText('Runner hosts').waitFor();
    const ciPage = await page.locator('body').innerText();
    assert.ok(ciPage.includes('mac-runner-fixture') && ciPage.includes('light pool') && ciPage.includes('r730-light-000000'), 'runners, pools and pool jobs');
    assert.equal(ciPage.split('Failed · superseded').length - 1, 1, 'the one failed job whose pull request was merged before it ran says so');
    await page.screenshot({ path: `artifacts/ci-${label}.png`, fullPage: true });
    const fits = async (what) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: ${what} does not scroll sideways`);
    await page.goto(origin + '/ci/queue');
    await page.locator('[data-attention="wait-hosted"]').waitFor();
    // From the overview to a repository, its workflow file, and the job: each a link, each a filter.
    await page.getByRole('link', { name: 'platform', exact: true }).first().click();
    await page.getByRole('heading', { name: 'CI usage' }).waitFor();
    await page.getByRole('link', { name: /^tests\.yml/ }).click();
    await page.getByRole('link', { name: 'Swift SDK build' }).first().waitFor();
    await page.getByText('Run the tests').first().waitFor();
    assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { repo: 'dashpay/platform', file: '.github/workflows/tests.yml', window: '7d', by: 'job' });
    await fits('the usage page');
    await page.screenshot({ path: `artifacts/ci-usage-${label}.png`, fullPage: true });
    await page.getByRole('button', { name: /Remove the filter Repository/ }).click();
    await page.getByRole('button', { name: 'Started by' }).click();
    await page.getByRole('link', { name: 'fixture-author' }).waitFor();
    for (const [path, heading, seen] of [['queue', 'CI overview', 'private-hotfix'], ['workflows', 'Workflow files', 'tests.yml'], ['failures', 'CI failures', 'Swift SDK build'], ['live', 'Live queue', 'waits']]) {
      await page.goto(`${origin}/ci/${path}`);
      await page.getByRole('heading', { name: heading, exact: true }).waitFor();
      await page.getByText(seen).first().waitFor();
      await fits(`/ci/${path}`);
      await page.screenshot({ path: `artifacts/ci-${path}-${label}.png`, fullPage: true });
    }
    await page.goto(origin + '/aws');
    await page.getByText('Worth a look').waitFor();
    const text = await page.locator('body').innerText();
    assert.ok(text.includes('dn-testnet-masternode-1') && text.includes('Unattached volume') && text.includes('$3,271'));
    await page.getByText('above baseline').waitFor();
    const egressText = await page.locator('body').innerText();
    for (const shown of ['devnet-moutai', 'no baseline yet', 'dn-testnet-hp-masternode-13', '203.0.113.7', 'opentxs:3.2.1']) assert.ok(egressText.includes(shown), `data transfer out, for an administrator: ${shown}`);
    assert.ok(!egressText.includes('203.0.113.99'), 'a peer that is no candidate is not listed');
    // The block list. On the first pass an administrator blocks the candidate, with a reason; the agent then reports it in place.
    const blockFile = join(dataDir, 'aws', 'blocklist.json'), peerRow = page.locator('[data-peer="203.0.113.7"]'), blockRow = page.locator('[data-block="203.0.113.7"]');
    if (label === 'desktop') {
      assert.equal(await page.locator('[data-blocked]').count(), 0, 'nothing is blocked yet');
      await peerRow.getByRole('button', { name: 'Block…' }).click();
      assert.ok(await peerRow.getByRole('button', { name: 'Block', exact: true }).isDisabled(), 'a reason is needed');
      await peerRow.getByLabel('Reason').fill('holds inbound connections to eleven testnet nodes and pulls blocks from each');
      await peerRow.getByLabel('For how long').selectOption('7');
      await peerRow.getByRole('button', { name: 'Block', exact: true }).click();
      await blockRow.getByText('not applied yet').waitFor();
      const saved = JSON.parse(readFileSync(blockFile, 'utf8'));
      assert.deepEqual([saved.seq, saved.blocks.map((b) => [b.address, b.by.login, b.incident, Math.round((Date.parse(b.expiresAt) - Date.parse(b.addedAt)) / 86400_000)])], [1, [['203.0.113.7', 'fixture-operator', null, 7]]]);
      await peerRow.getByText('blocked', { exact: true }).waitFor();
      // What the agent writes after its pass: denied in both directions on both tagged network ACLs; one rule in the range that is somebody
      // else's; a deny somebody made by hand for an address the list never held; and a region it could not read this time.
      const aclState = (id, more = {}) => ({ id: `acl-0000000${id}`, vpcId: `vpc-0000000${id}`, inbound: ['203.0.113.7'], outbound: ['203.0.113.7'], foreign: [], unowned: [], errors: [], ...more });
      const handMade = [{ number: 10, direction: 'inbound', address: '198.18.0.9' }, { number: 10, direction: 'outbound', address: '198.18.0.9' }];
      writeFileSync(join(dataDir, 'aws', 'blocklist-state.json'), JSON.stringify({ at: new Date().toISOString(), seq: 1, errors: [], refused: [], regions: [
        { region: 'us-west-2', read: true, errors: [], acls: [aclState(1), aclState(2, { foreign: [{ number: 5, direction: 'inbound' }], unowned: handMade }), aclState(3, { untagged: true, errors: ['NetworkAclNotTagged'] })] },
        { region: 'eu-west-1', read: false, errors: ['RequestExpired'], acls: [] }] }));
      await blockRow.getByText('in place on 2 of 2 network ACLs').waitFor();
    }
    const blockedText = await page.locator('[data-blocked]').innerText();
    for (const shown of ['203.0.113.7', 'fixture-operator', 'pulls blocks from each', 'in place on 2 of 2 network ACLs', '1 other entry in rules 1 to 40 left alone', 'eu-west-1: RequestExpired', 'not read on the last pass, shown as last seen: eu-west-1',
      'In place, not on the list', '198.18.0.9 on acl-00000002 in us-west-2 (rule 10 inbound, rule 10 outbound)', 'No longer tagged for the list, and still holding its denies', 'acl-00000003 in us-west-2 (203.0.113.7)'])
      assert.ok(blockedText.includes(shown), `blocked addresses, for an administrator: ${shown}`);
    assert.equal(await page.locator('[data-block]').count(), 1, 'what is in place and not on the list is no block of the list, and has no Unblock');
    assert.ok(await blockRow.getByRole('button', { name: 'Unblock' }).isVisible());
    await page.screenshot({ path: `artifacts/aws-${label}.png`, fullPage: true });
    // Webhooks: deliveries arrive; three listeners have asked (two still hold their request, the one whose hook woke
    // was answered), the fourth was never seen.
    const deliver = (hook, event, body) => fetch(`${origin}/api/hooks/${hook}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': event,
      'x-github-delivery': '5d2b6b10-cb1c-11f0-9d5f-0123456789ab', 'x-hub-signature-256': `sha256=${createHmac('sha256', hookSecret).update(body).digest('hex')}` } });
    const listening = new AbortController();
    for (const hook of ['agent-directory', 'platform-release', 'platform-release-jobs']) {
      const { seq } = await (await fetch(`${origin}/api/hooks/${hook}/wait`, { headers: { authorization: `Bearer ${hookToken}` } })).json();
      fetch(`${origin}/api/hooks/${hook}/wait?after=${hook === 'agent-directory' ? seq + 1 : seq}`, { headers: { authorization: `Bearer ${hookToken}` }, signal: listening.signal }).catch(() => {});
    }
    assert.equal((await deliver('agent-directory', 'pull_request', '{"action":"opened"}')).status, 202);
    assert.equal((await deliver('platform-release-jobs', 'workflow_job', '{"workflow_job":{"labels":["ubuntu-24.04"]}}')).status, 202);
    assert.equal((await fetch(`${origin}/api/hooks/platform-release`, { method: 'POST', body: '{}', headers: { 'x-github-event': 'release', 'x-github-delivery': 'x', 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` } })).status, 401);
    await page.goto(origin + '/webhooks');
    await page.getByText('Hooks listening').waitFor();
    await page.getByText('agent-directory').first().waitFor();
    const hooksPage = await page.locator('body').innerText();
    assert.ok(['agent-directory', 'platform-release-jobs', 'forum-queue', 'worker-vm', 'XenForo', '1 rule', 'never seen'].every((t) => hooksPage.includes(t)), 'hooks, senders, rules and listeners');
    // In the console's first two minutes a listener that has not asked yet is "starting", after that it is away.
    assert.ok(hooksPage.includes('3/4') && /fixture-absent-listener is not connected|waiting for listener fixture-absent-listener to ask again/.test(hooksPage) && hooksPage.includes('The newest delivery was refused'), 'what is wrong is said in words');
    assert.ok(!hooksPage.includes(hookSecret) && !hooksPage.includes(tokenDigest), 'no secret and no token digest on the page');
    await page.screenshot({ path: `artifacts/webhooks-${label}.png`, fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: the Webhooks page does not scroll sideways`);
    listening.abort();
    await page.goto(origin + '/aws');
    await page.getByText('Worth a look').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: no horizontal page scroll`);
  }
  // Signed out: the sanitized views, nothing that names or locates a host.
  const anon = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  await anon.goto(origin + '/ci');
  await anon.getByText('Public view').waitFor();
  const ciText = await anon.locator('body').innerText();
  assert.ok(ciText.includes('macOS host 1') && ciText.includes('Linux host 1 · light pool') && !ciText.includes('mac-runner-fixture') && !ciText.includes('fixture.lan') && !/r730|proxmox3/.test(ciText), 'public CI anonymised');
  assert.ok(ciText.includes('Select compatible runner image') && !ciText.includes('superseded'), 'signed out, the failed job is listed and nothing is said of its pull request');
  await anon.screenshot({ path: 'artifacts/ci-public.png', fullPage: true });
  for (const path of ['queue', 'usage?by=file', 'workflows', 'failures', 'live']) {
    await anon.goto(`${origin}/ci/${path}`);
    await anon.getByText('Public view').waitFor();
    await anon.waitForFunction(() => !document.body.innerText.includes('Loading…'));
    assert.ok(!/private-hotfix|fixture-author|v5-dev|fixture-runner/.test(await anon.locator('body').innerText()), `public /ci/${path} names no private repository, person, branch or runner`);
  }
  await anon.goto(origin + '/aws');
  await anon.getByText('Running instances by network').waitFor();
  await anon.getByText('above baseline').waitFor();
  const awsText = await anon.locator('body').innerText();
  assert.ok(!awsText.includes('192.0.2.9') && !awsText.includes('dn-testnet-masternode-1') && !awsText.includes('Worth a look'), 'public AWS has totals only');
  assert.ok(awsText.includes('devnet-moutai') && awsText.includes('no baseline yet') && !awsText.includes('203.0.113.') && !awsText.includes('hp-masternode-13') && !awsText.includes('opentxs'), 'public data transfer has figures only');
  // Of the block list a visitor is told how many, and nothing more: no address, no reason, nobody's name.
  assert.equal(await anon.locator('[data-blocked-count]').innerText(), '1 address blocked at the network ACLs');
  assert.ok(!awsText.includes('pulls blocks') && !awsText.includes('fixture-operator') && !awsText.includes('Unblock') && !awsText.includes('Block…') && !awsText.includes('acl-') && !awsText.includes('198.18.0.9') && !awsText.includes('not on the list'), 'public block list is a count');
  assert.deepEqual(await (await fetch(`${origin}/api/aws/blocks`)).json(), { public: true, count: 1 });
  await anon.screenshot({ path: 'artifacts/aws-public.png', fullPage: true });
  // The administrator unblocks: asked once, then the address is off the list, and the visitor's count line is gone.
  await page.goto(origin + '/aws');
  page.once('dialog', (dialog) => { assert.match(dialog.message(), /Unblock 203\.0\.113\.7\?/); dialog.accept(); });
  await page.locator('[data-block="203.0.113.7"]').getByRole('button', { name: 'Unblock' }).click();
  await page.locator('[data-block="203.0.113.7"]').waitFor({ state: 'detached' });
  const unblocked = JSON.parse(readFileSync(join(dataDir, 'aws', 'blocklist.json'), 'utf8'));
  assert.deepEqual([unblocked.blocks, unblocked.lifted.map((l) => [l.address, l.by.login])], [[], [['203.0.113.7', 'fixture-operator']]], 'off the list, and on record as let go: that is what lets the agent remove its deny');
  const afterText = await page.locator('[data-blocked]').innerText();
  assert.ok(afterText.includes('unblocked and still denied: 203.0.113.7'), 'until the agent has removed it, the page says the deny is still there');
  assert.ok(afterText.includes('198.18.0.9 on acl-00000002'), 'and what was made by hand is as it was');
  assert.deepEqual(await (await fetch(`${origin}/api/aws/blocks`)).json(), { public: true, count: 0 });
  await anon.goto(origin + '/webhooks');
  await anon.getByText('Public view: counts only').waitFor();
  const hooksPublic = await anon.locator('body').innerText();
  assert.ok(!/refused|to check/i.test(hooksPublic), 'public Webhooks page shows nothing a refused delivery moves');
  assert.ok(/hooks listening/i.test(hooksPublic) && hooksPublic.includes('3/4') && !/agent-directory|platform-release|forum-queue|worker-vm|ubuntu-server-2|pull_request|workflow_job/.test(hooksPublic), 'public Webhooks page names nothing');
  await anon.screenshot({ path: 'artifacts/webhooks-public.png', fullPage: true });

  // Triage: what monitoring reports is sorted into incidents and piles. An
  // administrator files an incident as known with a reason, the worker reports
  // on another through its own token, and without an account the page names no
  // host, repository or reason.
  const board = { generatedAt: new Date().toISOString(), outbox: [], issues: [] };
  const fault = (id, domain, scope, target, code, severity, evidence = {}, more = {}) => ({ id, domain, scope, target, code, severity, status: 'open', firstSeen: at, lastSeen: at, evidence, ...more });
  board.issues.push(
    fault('insight', 'network', 'testnet', 'private-insight', 'endpoint_failed', 'warning', { kind: 'http', status: 502 }),
    fault('core', 'network', 'testnet', 'private-host-1', 'host_health', 'critical', { reasons: ['private core is not running'] }),
    fault('held', 'network', 'testnet', 'private-host-2', 'host_health', 'warning', { reasons: ['restarting'] }, { suppressed: true }),
    fault('volume', 'aws', 'us-west-2', 'vol-private', 'idle_volume', 'info', { sizeGiB: 80 }),
    fault('gone', 'network', 'testnet', 'private-gone-host', 'host_health', 'critical', {}, { status: 'resolved', resolvedAt: at }));
  // The same job failing twice is one incident with two faults.
  for (const n of [1, 2]) board.issues.push(fault(`job-${n}`, 'ci', 'private-ci-host', `dashpay/platform/${n}/private-ci-host/1`, 'job_failed', 'warning',
    { repo: 'dashpay/platform', runId: 100 + n, attempt: 1, jobName: 'Swift SDK build', workflow: 'Tests', branch: 'private-branch', runner: 'private-ci-host' }));
  const boardFile = join(dataDir, 'incidents', 'state.json');
  const writeBoard = (generatedAt = new Date().toISOString()) => writeFileSync(boardFile, JSON.stringify({ ...board, generatedAt }));
  writeBoard();
  const boardErrors = [];
  page.on('pageerror', (error) => boardErrors.push(error.message));
  const workerSays = (id, body) => fetch(`${origin}/api/remediation/incidents/${id}`, { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${triageToken}` } });
  for (const [label, viewport] of [['desktop', { width: 1600, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
    await page.setViewportSize(viewport);
    await page.getByRole('link', { name: 'Remediation', exact: true }).click();
    await page.getByText('Agent repair:').waitFor();
    if (label === 'desktop') {
      // Two incidents from five open faults: the network and the failing job.
      await page.locator('[data-incident]').first().waitFor();
      assert.match(await page.locator('[data-triage-summary]').innerText(), /NEW\s*2/i);
      assert.equal(await page.locator('[data-incident]').count(), 2);
      const network = page.locator('[data-incident]', { hasText: 'testnet' }), job = page.locator('[data-incident]', { hasText: 'Swift SDK build' });
      assert.match(await job.innerText(), /2 faults/);
      await network.locator('summary').click();
      assert.match(await network.innerText(), /private-insight[\s\S]*private core is not running/);
      assert.ok(!(await network.innerText()).includes('private-host-2'), 'a fault held for an operation is not part of the incident');
      assert.ok(!(await page.locator('body').innerText()).includes('private-gone-host'), 'a resolved fault is in no pile');
      // A change in progress on the incident's hosts: its faults are held, stay
      // listed with the incident, and the incident can still be filed although
      // none of them is open.
      const own = board.issues.filter((i) => ['core', 'insight'].includes(i.id));
      for (const i of own) i.suppressed = true;
      writeBoard();
      const heldFaults = network.locator('[data-incident-held]');
      await heldFaults.waitFor({ timeout: 20_000 });
      await network.getByText('2 held').waitFor({ timeout: 20_000 });
      assert.match(await heldFaults.innerText(), /private-insight[\s\S]*private core is not running/);
      assert.ok(!(await heldFaults.innerText()).includes('private-host-2'), 'a fault that was held before it ever counted is not part of the incident');
      assert.ok(!/0 faults|No fault of this incident is open/.test(await network.innerText()), 'held is not "nothing open"');
      assert.equal(await network.locator('[data-known-open]').count(), 1, 'an incident with nothing but held faults can be filed');
      for (const i of own) delete i.suppressed;
      writeBoard();
      await heldFaults.waitFor({ state: 'detached', timeout: 20_000 });
      assert.match(await network.innerText(), /private-insight[\s\S]*private core is not running/);
      // One node of the network set apart, with the network itself on Repair:
      // an administrator gives the node a row of its own under its network,
      // with no Repair to choose. Its fault stays in the incident, marked, and
      // "Inherit" clears the row again.
      board.issues.push(fault('soak', 'network', 'testnet', 'hp-masternode-2', 'host_health', 'warning', { reasons: ['private drive is behind'] }));
      writeBoard();
      const soakFault = network.locator('li', { hasText: 'private drive is behind' });
      await soakFault.waitFor({ timeout: 20_000 });
      await page.locator('[data-scopes-toggle]').click();
      const networkRow = page.locator('[data-policy-row="network:testnet"]');
      await networkRow.getByRole('button', { name: 'Repair', exact: true }).click();
      await networkRow.locator('button[aria-pressed="true"]', { hasText: 'Repair' }).waitFor({ timeout: 10_000 });
      const adder = page.locator('[data-node-add="testnet"]');
      await adder.getByLabel('Node of testnet', { exact: true }).selectOption('hp-masternode-2');
      // The console refuses (an end time that is past): what was chosen stays in the form, to be corrected.
      const endTime = adder.getByLabel('End time for the node of testnet', { exact: true });
      await endTime.fill('2020-01-01T00:00');
      await adder.getByRole('button', { name: 'Set' }).click();
      await page.locator('[data-policy-controls]').getByText('must be a time within the next year').waitFor({ timeout: 10_000 });
      assert.deepEqual([await adder.getByLabel('Node of testnet', { exact: true }).inputValue(), await endTime.inputValue()], ['hp-masternode-2', '2020-01-01T00:00'], 'a refusal does not empty the form');
      assert.equal(await page.locator('[data-policy-row="network:testnet:node:hp-masternode-2"]').count(), 0);
      await endTime.fill('');
      await adder.getByRole('button', { name: 'Set' }).click();
      const nodeRow = page.locator('[data-policy-row="network:testnet:node:hp-masternode-2"]');
      await nodeRow.waitFor({ timeout: 10_000 });
      assert.equal(await adder.getByLabel('Node of testnet', { exact: true }).inputValue(), '', 'taken: the form is empty again');
      assert.deepEqual(await nodeRow.getByRole('button').allInnerTexts(), ['Inherit (Repair)', 'Mute', 'Observe'], 'a node is never set to Repair by itself');
      assert.equal(await nodeRow.getByRole('button', { name: 'Observe', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await adder.locator('option[value="hp-masternode-2"]').count(), 0, 'a node that has a row is not offered a second one');
      // What the page says of repair has to hold whichever worker reads the answer, and the page cannot know which:
      // it says what each of the two is told. With the switch off both are told the same, and one word does.
      const told = network.locator('[data-incident-apart]');
      await told.waitFor({ timeout: 10_000 });
      assert.match(await told.innerText(), /hp-masternode-2 \(observe\)[\s\S]*apart\.fixing, which is off: it looks and repairs nothing[\s\S]*goes by fixing, which is off: it repairs nothing on this network\./);
      assert.deepEqual([await network.locator('[data-fixing-rest]').count(), await network.locator('summary .tag', { hasText: /^observe$/ }).count()], [0, 1]);
      // The switch on: the rest may be repaired by a worker that leaves the node out, and by no other.
      page.once('dialog', (dialog) => dialog.accept());
      await page.locator('[data-repair-switch]').click();
      await network.locator('[data-fixing-rest]').waitFor({ timeout: 10_000 });
      assert.deepEqual([await network.locator('[data-fixing-rest]').innerText(), await network.locator('[data-fixing-plain]').innerText()],
        ['repair on for the rest, for a worker that leaves the nodes set apart out', 'observe for a worker that does not']);
      assert.ok(!/repair on(?! for the rest, for a worker)/.test(await network.locator('summary').innerText()), 'nowhere a bare "repair on" for this incident');
      assert.match(await page.locator('[data-policy-held]').innerText(), /With a node set apart, testnet is repaired only by a triage worker that leaves such nodes out; one that knows nothing of them repairs nothing there\./);
      assert.match(await told.innerText(), /apart\.fixing, which is on: it repairs the rest and changes nothing on these nodes[\s\S]*goes by fixing, which is off: it repairs nothing on this network, the rest included/);
      await page.screenshot({ path: 'artifacts/remediation-node-row-switch-on.png', fullPage: true });
      page.once('dialog', (dialog) => dialog.accept());
      await page.locator('[data-repair-switch]').click();
      await network.locator('[data-fixing-rest]').waitFor({ state: 'detached', timeout: 10_000 });
      assert.match(await soakFault.innerText(), /hp-masternode-2[\s\S]*private drive is behind[\s\S]*set apart: looked at, never repaired/);
      assert.equal(await network.locator('li', { hasText: 'set apart' }).count(), 1, 'only that node\'s fault is marked');
      assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'remediation-control.json'), 'utf8')).policy.targets, { 'network:testnet': 'repair', 'network:testnet:node:hp-masternode-2': 'observe' });
      await page.screenshot({ path: 'artifacts/remediation-node-row.png', fullPage: true });
      await nodeRow.getByRole('button', { name: /^Inherit/ }).click();
      await nodeRow.waitFor({ state: 'detached', timeout: 10_000 });
      await network.locator('[data-incident-apart]').waitFor({ state: 'detached', timeout: 10_000 });
      assert.equal(await adder.locator('option[value="hp-masternode-2"]').count(), 1);
      assert.equal(await network.locator('li', { hasText: 'set apart' }).count(), 0);
      await networkRow.getByRole('button', { name: /^Inherit/ }).click();
      await networkRow.locator('button[aria-pressed="true"]', { hasText: 'Inherit' }).waitFor({ timeout: 10_000 });
      await page.locator('[data-scopes-toggle]').click();
      board.issues.splice(board.issues.findIndex((i) => i.id === 'soak'), 1);
      writeBoard();
      await soakFault.waitFor({ state: 'detached', timeout: 20_000 });
      // The worker reports on the job through its own token; the page follows without a reload.
      const jobId = await job.getAttribute('data-incident');
      assert.equal((await workerSays(jobId, { state: 'needs_you', summary: 'Private worker report: the build needs a maintainer', slack: { channel: 'C0C5QSM5FFG', ts: '1764237600.000100' } })).status, 200);
      await page.getByText('Private worker report: the build needs a maintainer').waitFor({ timeout: 10_000 });
      assert.match(await page.locator('[data-triage-summary]').innerText(), /NEW\s*1[\s\S]*NEEDS YOU\s*1/i);
      // "Known…": a reason, and whatever else it causes on that network.
      await network.locator('[data-known-open]').click();
      assert.ok(await network.getByRole('button', { name: 'File as known' }).isDisabled(), 'no reason, no filing');
      await network.getByLabel('Why is this known?').fill('Private reason: testnet web host is being rebuilt this week');
      await network.getByLabel('and whatever else it causes on testnet').check();
      await network.getByRole('button', { name: 'File as known' }).click();
      await page.locator('[data-known]').waitFor();
      assert.equal(await page.locator('[data-incident]').count(), 1);
      assert.match(await page.locator('[data-triage-summary]').innerText(), /NEW\s*0[\s\S]*KNOWN\s*2/i);
      assert.match(await page.locator('[data-known]').innerText(), /Private reason: testnet web host is being rebuilt[\s\S]*2 open now[\s\S]*fixture-operator/);
      // Something else fails on that network: expected, not new.
      board.issues.push(fault('faucet', 'network', 'testnet', 'private-faucet', 'endpoint_failed', 'warning', { kind: 'http', status: 500 }));
      writeBoard();
      await page.getByText('1 expected').first().waitFor({ timeout: 10_000 });
      assert.match(await page.locator('[data-triage-summary]').innerText(), /NEW\s*0[\s\S]*EXPECTED\s*1/i);
      // The switch is the administrator's, and says what it does before it does it.
      page.once('dialog', (dialog) => { assert.match(dialog.message(), /Switch agent repair on\?/); dialog.accept(); });
      await page.locator('[data-repair-switch]').click();
      await page.getByText('switched on', { exact: true }).waitFor();
    }
    await page.locator('[data-known] summary').click();
    await page.evaluate(() => scrollTo(0, 0));
    await page.screenshot({ path: `artifacts/remediation-${label}.png`, fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${label}: remediation fits viewport`);
    // Reset details for the next viewport without reloading identity.
    await page.goto(origin + '/aws');
  }
  await anon.goto(origin + '/remediation');
  await anon.getByText('Public view: counts by network and area').waitFor();
  const publicBoard = await anon.locator('body').innerText();
  assert.ok(!/private|Private|Swift SDK|dashpay\/platform|fixture-operator|vol-/.test(publicBoard), 'the public page names no host, job, reason or report');
  assert.match(publicBoard, /Agent repair: switched on/);
  assert.equal(await anon.locator('[data-repair-switch]').count(), 0);
  await anon.screenshot({ path: 'artifacts/remediation-public.png', fullPage: true });
  // Actual server file watcher -> SSE -> client refresh, without navigation.
  board.issues.push(fault('alarm', 'aws', 'us-west-2', 'private-alarm', 'aws_alarm', 'warning', { state: 'ALARM' }));
  writeBoard();
  await anon.getByText('AWS · Area').first().waitFor({ timeout: 10_000 });
  await anon.setViewportSize({ width: 390, height: 844 });
  await anon.screenshot({ path: 'artifacts/remediation-public-mobile.png', fullPage: true });
  assert.ok(await anon.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'triage fits a phone');
  // Monitoring stops: the page says the list is old, and nothing is opened or closed on it.
  writeBoard('2020-01-01T00:00:00Z');
  await anon.getByText('Monitoring is stale or unavailable').waitFor({ timeout: 20_000 });
  assert.deepEqual(boardErrors, []);
  await anon.close();
  console.log(JSON.stringify({ public: 'passed', deployRequest: q.id, settings: 'user added' }));
} finally {
  await browser.close();
  app.close(); server.close();
  rmSync(temp, { recursive: true, force: true });
}
