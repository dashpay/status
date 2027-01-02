// Public board + operator console. Holds no cloud or SSH credentials: it reads
// agent state files, writes settings, and queues operation requests for the agent.
import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { websiteReport } from './websites.js';
import { createAuth } from './auth.js';
import { createCi } from './ci.js';
import { createOrgQueue } from './ci-queue.js';
import { createCiAnalytics } from './ci-analytics.js';
import { attention } from './ci-attention.js';
import { DIMENSIONS } from './ci-store.js';
import { operationMaintenance } from './operation-maintenance.js';
import { loadIncidentState, publicIssues, apiAuthorized, readSecret, validIgnoredCiJobs } from './incidents.js';
import { remediationView } from './remediation.js';
import { receiveRelease } from './release-webhook.js';
import { createHooks } from './hooks.js';
import { createTriage } from './triage.js';
import { loadControl, setDispatch, updatePolicy, validTargetKey } from './remediation-control.js';
import { clearActivity, loadActivity } from './remediation-activity.js';
import { egressView, publicInventory } from './aws-public.js';
import { createBlocklist, refusal } from './blocklist.js';
import { WORKER } from '../shared/blocklist.js';
import { peerAddress, validNeverBlock } from '../shared/egress.js';
import { COMPONENTS, COMPONENT_REPOS, CORE_ONLY_REFUSAL, accessFor, coreOnlyHeld, adminFor, keepNewerDevnetVersions, memberOf, operatorFor, patchDevnetVersions, readJSON, readSettings, saveSettings, validateSettings, writeAtomic } from '../shared/settings.js';
import { expectations } from '../shared/monitoring.js';
import { evaluateNetwork, projectNetwork } from '../shared/evaluate.js';
import { requestDevnetKeys } from './devnet-keys.js';
import { devnetKeysFor, keySelection } from '../shared/devnet-keys.js';
import { createApiTokens, presentsApiToken } from './api-tokens.js';
import { devnetFiles } from '../shared/devnet-files.js';
import { validateRequest } from '../agent/ops.js';
import { validateMainnetReport } from '../shared/mainnet.js';
import { readGenesisSync, validatePlatformSyncReport } from './platform-sync.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LIFECYCLE_ACTIONS = ['create-devnet', 'delete-devnet', 'devnet-services', 'devnet-platform', 'platform-reset'];

// Memo with a fixed lifetime. Expired entries are dropped on insert, so keys
// that embed a timestamp (the AWS inventory) cannot accumulate.
export function ttlCache(clock, ttl = 15_000) {
  const entries = new Map();
  const cached = (key, fn) => {
    const hit = entries.get(key);
    if (hit && clock() - hit.at < ttl) return hit.value;
    for (const [k, e] of entries) if (clock() - e.at >= ttl) entries.delete(k);
    const value = fn();
    entries.set(key, { at: clock(), value });
    return value;
  };
  return Object.assign(cached, { delete: (key) => entries.delete(key), size: () => entries.size });
}

export function createWeb({ dataDir, origin, auth: authDeps, fetcher = fetch, clock = Date.now, ciGithub = null, ciQueue = {}, mainnetReportToken = process.env.MAINNET_REPORT_TOKEN, platformSyncReportToken = process.env.PLATFORM_SYNC_REPORT_TOKEN, keyReader = requestDevnetKeys, keySocket = process.env.DEVNET_KEYS_SOCKET, hooksDir = process.env.WAKE_HOOKS_DIR, hookWaitMs,
  triageWorkersFile = process.env.TRIAGE_WORKERS_FILE, triageHook = process.env.TRIAGE_HOOK || 'remediation', triageSettleMs, streamsPerAddress = 30 } = {}) {
  const settingsPath = join(dataDir, 'settings.json');
  const dirs = { state: join(dataDir, 'state'), requests: join(dataDir, 'requests'), ops: join(dataDir, 'ops') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  // The settings are the two files settings.json (written here) and
  // devnets.json (written by the agent). Both are replaced by rename, never
  // edited in place, so a file whose stamp is unchanged is the file that was
  // read: a token request, and an open stream every second, asks for the
  // current settings without parsing them again.
  const stamp = (path) => { try { const s = statSync(path); return `${s.ino}|${s.size}|${s.mtimeMs}|${s.ctimeMs}`; } catch { return 'absent'; } };
  const settingsStamp = () => `${stamp(settingsPath)} ${stamp(join(dataDir, 'devnets.json'))}`;
  // Only an answer that came from both files is remembered. A read that failed
  // gives the built-in defaults, which name an admin: kept under the stamp of a
  // good file, one failed read would hand that admin's access to its tokens
  // until the next change. So such an answer is read again on the next call.
  let settings, loadedAs = null, fromFile = false;
  const reloadSettings = () => {
    const now = settingsStamp();
    if (loadedAs !== null && now === loadedAs) return settings;
    const read = readSettings(settingsPath);
    settings = read.settings; fromFile = read.fromFile;
    loadedAs = read.fromFile && read.registryRead ? now : null;
    return settings;
  };
  reloadSettings();
  // The current settings, and true when settings.json itself read and validated
  // (not the defaults standing in for it).
  const settingsValid = () => { reloadSettings(); return fromFile; };
  const app = express();
  const auth = createAuth({ origin }, { store: join(dataDir, 'sessions.json'), ...authDeps });
  const tokens = createApiTokens({ dataDir, clock });
  // A wake refreshes the Webhooks page of whoever has it open. The event says
  // only that something changed: which hook is not for everyone.
  const hooks = createHooks({ dir: hooksDir, dataDir, clock, ...(hookWaitMs ? { waitMs: hookWaitMs } : {}), onChange: () => {
    // The public answer is kept for a few seconds; a page that reloads for this
    // wake must not be given the answer from before it. Only a wake from
    // outside gets here, and that needs the hook's secret, so this tells a
    // stranger nothing. The console's own wakes do not come this way.
    cached.delete('hooks-public');
    clearTimeout(debounce.get('hooks'));
    debounce.set('hooks', setTimeout(() => push('hooks', { at: new Date(clock()).toISOString() }), 300));
  } });
  // Triage of what monitoring reports (server/triage.js). A new incident wakes
  // the worker through a console hook; a change refreshes the page.
  const mainnets = () => reloadSettings().networks.filter((n) => n.chainType === 'mainnet').map((n) => n.name);
  const triage = createTriage({ dataDir, clock, hooks, hook: triageHook, workersFile: triageWorkersFile,
    control: () => loadControl(dataDir, clock()),
    devnets: () => reloadSettings().networks.filter((n) => n.chainType === 'devnet').map((n) => n.name),
    mainnets,
    nodes: (network) => nodesOf(network),
    ...(triageSettleMs === undefined ? {} : { settleMs: triageSettleMs }), onChange: () => {
    clearTimeout(debounce.get('triage'));
    debounce.set('triage', setTimeout(() => push('remediation', { at: new Date(clock()).toISOString() }), 300));
  } });
  const blocklist = createBlocklist({ dataDir, clock });
  const clients = new Set();
  const cache = new Map();
  // Each module reads the other only when a request is served, so ci gets a late-bound runningJobs.
  const ci = createCi({ dataDir, fetcher, clock, github: ciGithub, runningJobs: () => orgQueue.runningJobs(), log: (...a) => console.log(new Date(clock()).toISOString(), ...a) });
  // Every finished job goes on to the CI history, which answers from a thread of its own.
  const ciHistory = createCiAnalytics({ dataDir, clock, org: ciQueue.org, token: ciQueue.token, github: ciGithub, log: (...a) => console.log(new Date(clock()).toISOString(), ...a) });
  const orgQueue = createOrgQueue({ dataDir, fetcher, clock, github: ciGithub, pools: ci.poolCapacity, onJob: ciHistory.addJob, onRun: ciHistory.addRun, ...ciQueue, log: (...a) => console.log(new Date(clock()).toISOString(), ...a) });
  const awsDir = join(dataDir, 'aws');
  mkdirSync(awsDir, { recursive: true });

  // nginx on the host reaches the container through the Docker bridge gateway.
  app.set('trust proxy', ['loopback', 'uniquelocal']);
  app.use(helmet({ contentSecurityPolicy: { directives: { 'style-src': ["'self'", "'unsafe-inline'"], 'img-src': ["'self'", 'data:', 'https://avatars.githubusercontent.com'] } } }));
  // The nginx in front compresses HTML only. An event stream is left alone: compressed, its events would sit in a buffer.
  // Nor a part of a file, whose Content-Range counts the bytes as they are on disk.
  app.use(compression({ filter: (req, res) => !/^text\/event-stream/.test(res.getHeader('Content-Type')) && !res.getHeader('Content-Range') && compression.filter(req, res) }));
  // GitHub org webhook (workflow_job events) for the Actions queue. The HMAC
  // covers the exact bytes GitHub sent, so this reads the raw body. It sits
  // before the /api rate limit, with a much higher one of its own: GitHub sends
  // bursts from a few addresses and does not retry; the signature is the gate.
  app.post('/api/ci/github-webhook', rateLimit({ windowMs: 60_000, limit: 6000, standardHeaders: true, legacyHeaders: false }), (req, res, next) => (orgQueue.configured() ? next() : res.status(404).json({ error: 'Actions queue webhook is not configured' })),
    express.raw({ type: () => true, limit: '512kb' }), (req, res) => {
    if (!orgQueue.verify(req.body, req.get('x-hub-signature-256'))) return res.status(401).json({ error: 'bad signature' });
    const event = req.get('x-github-event');
    if (event === 'ping') return res.json({ ok: true });
    try {
      const scope = orgQueue.webhook(event, JSON.parse(req.body.toString('utf8')));
      pushQueue(scope);
      res.status(scope ? 200 : 202).json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  // Wake hooks (server/hooks.js): a delivery from outside wakes a listener on a
  // machine this host cannot reach. The delivery is read as a stream by the
  // hook itself, so this sits before the body parsers. Like the route above it
  // has its own limit, ahead of the general one: a hook may take a repository's
  // whole workflow_job stream, and a delivery refused with 429 is not sent again.
  app.post('/api/hooks/:name', rateLimit({ windowMs: 60_000, limit: 6000, standardHeaders: true, legacyHeaders: false }), async (req, res) => {
    const r = await hooks.receive(req.params.name, req.headers, req);
    res.status(r.status).json(r.body);
  });
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: true, legacyHeaders: false }));
  app.use('/api/auth/github', rateLimit({ windowMs: 10 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }));
  app.use(['/api/ops/:id', '/api/ops/:id/*rest'], (req, res, next) => (UUID.test(req.params.id) ? next() : res.status(404).json({ error: 'Operation not found' })));
  // CI reporters authenticate with their own bearer token (no session, no CSRF)
  // and send larger bodies than the console does.
  app.post('/api/ci/report', (req, res, next) => {
    // Authenticate before reading the body.
    req.reporter = ci.authenticate(req.get('authorization'));
    return req.reporter ? next() : res.status(401).json({ error: 'unknown reporter token' });
  }, express.json({ limit: '1mb' }), (req, res) => {
    try {
      const r = ci.ingest(req.reporter, req.body);
      clearTimeout(debounce.get('ci'));
      debounce.set('ci', setTimeout(() => { dropCiAnswers(); push('ci', { at: new Date(clock()).toISOString() }); }, 2000));
      res.json(r);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  // One receiver for dashpay/dash, dashpay/platform and dashpay/tenderdash. The
  // first path is the original Platform webhook and keeps working unchanged.
  app.post(['/api/webhooks/github/platform-release', '/api/webhooks/github/release'], express.raw({ type: 'application/json', limit: '1mb' }), (req, res) => {
    try {
      const result = receiveRelease({ dataDir, secret: readSecret(process.env.GITHUB_RELEASE_WEBHOOK_SECRET_FILE), raw: req.body,
        signature: req.get('x-hub-signature-256'), event: req.get('x-github-event'), delivery: req.get('x-github-delivery'), now: clock() });
      res.status(202).json(result);
    } catch (e) { res.status(e.status || 503).json({ error: e.status ? e.message : 'Release persistence unavailable; redeliver this event' }); }
  });
  // The listener's side of a wake hook: a request held open from a machine this
  // host cannot reach. Its token is its own kind, so this sits before the API
  // tokens; it stays under the general /api limit above.
  app.get('/api/hooks/:name/wait', async (req, res) => {
    const closed = new Promise((resolve) => { res.on('close', resolve); });
    const after = req.query.after === undefined || typeof req.query.after === 'string' ? req.query.after : '';
    const r = await hooks.wait(req.params.name, req.get('authorization'), after, closed);
    if (!res.destroyed) res.status(r.status).set('Cache-Control', 'no-store').json(r.body);
  });
  app.use(express.json({ limit: '64kb' }));
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  // Bots authenticate with an API token instead of a browser session. A request
  // that presents one is that token or nothing: it never falls back to a cookie,
  // so this runs before the browser's own session routes.
  const resolveBot = (header) => {
    // The grant is read from the settings on disk, and only from a file that
    // validates: loadSettings falls back to the built-in defaults, which name an
    // admin, and a token must never be authorized by that fallback.
    // settingsValid has just read them: no second read that could fail between.
    if (!settingsValid()) return { status: 503, error: 'Access settings unavailable' };
    const t = tokens.authenticate(header);
    const bot = t && { token: t.id, user: { id: t.owner.id, login: t.owner.login, token: t.id, grant: { role: t.role, networks: t.networks, devnetKeys: t.devnetKeys } } };
    // A demoted or removed account takes its tokens with it at once.
    return bot && accessFor(settings, bot.user) ? { bot } : { status: 401, error: 'API token unknown, revoked or expired' };
  };
  const SESSION_ONLY = 'This needs a signed-in account; API tokens operate networks only';
  app.use('/api', (req, res, next) => {
    if (!presentsApiToken(req.get('authorization'))) return next();
    const r = resolveBot(req.get('authorization'));
    if (!r.bot) return res.status(r.status).json({ error: r.error });
    if (req.path === '/session' || req.path.startsWith('/auth/')) return res.status(403).json({ error: SESSION_ONLY });
    req.bot = r.bot;
    next();
  });
  // An open stream has no next request: it re-checks its token as it goes.
  const botGone = (req) => !!req.bot && !resolveBot(req.get('authorization')).bot;
  auth.install(app);

  // The limited Mainnet board is fed by a separately managed observer/fullnode
  // (not the existing mainnet-support fleet). Keep this write path token-only,
  // strictly scoped and public-data-only; it never queues operations.
  app.post('/api/mainnet/report', (req, res) => {
    if (!apiAuthorized(req.get('authorization'), mainnetReportToken)) return res.status(401).json({ error: 'observer authorization required' });
    try {
      const report = validateMainnetReport(req.body, clock());
      const previous = readJSON(join(dirs.state, 'mainnet.json'));
      if (previous?.generatedAt && Date.parse(report.generatedAt) < Date.parse(previous.generatedAt)) throw new Error('out-of-order report');
      writeAtomic(join(dirs.state, 'mainnet.json'), JSON.stringify(report));
      push('network', { name: 'mainnet', at: report.generatedAt });
      res.status(202).json({ accepted: true, generatedAt: report.generatedAt });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // The from-genesis sync host (dashpay/infra, platform-sync) reports the same
  // way: its own token, an explicit schema, public facts only.
  app.post('/api/platform-sync/report', (req, res) => {
    if (!platformSyncReportToken || req.get('authorization') !== `Bearer ${platformSyncReportToken}`) return res.status(401).json({ error: 'platform-sync authorization required' });
    try {
      const report = validatePlatformSyncReport(req.body, clock());
      const file = join(dirs.state, `platform-sync-${report.network}.json`);
      const previous = readJSON(file);
      if (previous?.generatedAt && Date.parse(report.generatedAt) < Date.parse(previous.generatedAt)) throw new Error('out-of-order report');
      writeAtomic(file, JSON.stringify(report));
      push('network', { name: report.network, at: report.generatedAt });
      res.status(202).json({ accepted: true, generatedAt: report.generatedAt });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // Who is asking: an API token (req.bot) or the signed-in browser session.
  const principal = (req) => req.bot || auth.session(req);
  const user = (req) => principal(req)?.user || null;
  // What is recorded and shown: the account, and the token it acted through.
  const identity = (u) => (u ? { id: u.id, login: u.login, ...(u.token ? { token: u.token } : {}) } : null);
  // CSRF protects cookies. A bearer token is not sent by a browser on its own.
  const csrf = (req, res, next) => (req.bot ? next() : auth.csrf(req, res, next));
  const signedIn = (req, res, next) => {
    if (req.bot) return res.status(403).json({ error: SESSION_ONLY });
    const s = auth.session(req);
    if (!s) return res.status(401).json({ error: 'Sign in required' });
    req.session = s; next();
  };
  const isOperator = (req, network) => operatorFor(settings, user(req), network);
  const isMember = (req, network) => memberOf(settings, user(req), network);
  const isAdmin = (req) => adminFor(settings, user(req));
  const visible = (req) => settings.networks.filter((n) => n.public || isMember(req, n.name));
  // The CI and AWS pages are not divided by network. An account with any access
  // sees them whole; a token does only when its grant covers every network.
  const seesInfrastructure = (u) => !!memberOf(settings, u) && (!u.grant || accessFor(settings, u).networks.includes('*'));
  const stateOf = (name) => readJSON(join(dirs.state, `${name}.json`));

  function view(network, operator) {
    const state = stateOf(network.name);
    const evaluation = evaluateNetwork(network, state, settings, clock(), readJSON(join(dirs.state, 'image-tags.json'), {}), expectations(listOps(network.name), clock()));
    return projectNetwork(network, evaluation, state, operator);
  }
  function brief(v) {
    const { hosts, ...rest } = v;
    return { ...rest, hostCount: hosts.length, roles: hosts.reduce((a, h) => { if (!h.duplicate) a[h.role] = (a[h.role] || 0) + 1; return a; }, {}),
      problems: hosts.filter((h) => !['ok', 'stopped'].includes(h.level) && !h.duplicate).map((h) => ({ name: h.name, role: h.role, level: h.level, reason: h.reasons.find((r) => r.level === h.level)?.text })) };
  }

  // Additive API: public projection; complete evidence only for admins or the
  // dedicated read-only machine token. A member grant is not account-wide access.
  app.get('/api/issues', (req, res) => {
    reloadSettings();
    const state = loadIncidentState(dataDir);
    const full = isAdmin(req) || apiAuthorized(req.get('authorization'), readSecret(process.env.INCIDENT_API_TOKEN_FILE));
    const maintenance = operationMaintenance(dataDir, settings, clock());
    // `delivery` is from when issues were also sent to a repair receiver. It is
    // kept for readers of that answer and always says that none is configured.
    const body = full && state ? { schemaVersion: 1, generatedAt: state.generatedAt, maintenance, issues: state.issues, sources: state.sources, delivery: { configured: false, pending: 0, quarantined: 0 } } : publicIssues(state, visible(req).map((n) => n.name));
    const observedAt = Date.parse(state?.generatedAt);
    const stale = !Number.isFinite(observedAt) || clock() - observedAt > 180_000 || observedAt > clock() + 60_000;
    res.status(stale ? 503 : 200).json({ ...body, stale });
  });

  app.get('/api/websites', (req, res) => res.json(websiteReport(dataDir, clock())));
  app.get('/api/health', (req, res) => res.json({ service: 'dash-status', status: 'ok' }));
  app.get('/api/remediation', (req, res) => {
    reloadSettings();
    const full = isAdmin(req) || apiAuthorized(req.get('authorization'), readSecret(process.env.INCIDENT_API_TOKEN_FILE));
    res.json(remediationView({ ...loadIncidentState(dataDir), activityHistory: loadActivity(dataDir), maintenance:operationMaintenance(dataDir, settings, clock()), control: loadControl(dataDir, clock()) }, { full, visibleNetworks: visible(req).map((n) => n.name), now: clock() }));
  });
  app.get('/api/me', (req, res) => {
    const u = user(req);
    const a = accessFor(settings, u);
    // allNetworks: access covers every network, including ones created after this
    // session loaded (a devnet being created is not yet in the network list).
    res.json({ user: identity(u), role: a?.role || null, allNetworks: !!a?.networks.includes('*'), operatorOf: u ? settings.networks.filter((n) => isOperator(req, n.name)).map((n) => n.name) : [],
      memberOf: u ? settings.networks.filter((n) => isMember(req, n.name)).map((n) => n.name) : [], admin: isAdmin(req) });
  });
  app.get('/api/overview', (req, res) => {
    reloadSettings();
    res.json({ networks: visible(req).map((n) => brief(view(n, isMember(req, n.name)))), at: new Date(clock()).toISOString() });
  });
  app.get('/api/networks/:name', (req, res) => {
    const n = visible(req).find((x) => x.name === req.params.name);
    if (!n) return res.status(404).json({ error: 'Network not found' });
    res.json({ ...view(n, isMember(req, n.name)), genesisSync: readGenesisSync(dataDir, n.name, clock()) });
  });

  // Live updates: agent state rewrites and operation changes are pushed.
  // Anyone may open a stream and it stays open, so one address holds a bounded
  // number: the nginx in front runs out of connections long before this
  // process does, and then the whole site is unreachable.
  app.get('/api/stream', (req, res) => {
    // Visitors and accounts are counted apart: a visitor behind the same
    // address as an operator cannot use up the operator's streams.
    const known = !!user(req);
    let held = 0;
    for (const c of clients) if (c.ip === req.ip && c.known === known) held++;
    if (held >= streamsPerAddress) return res.status(429).set('Retry-After', '30').json({ error: 'Too many live streams from this address' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    // Who a stream belongs to is asked each time something is sent, not once:
    // a session that signed out or ran out is a visitor from then on.
    const client = { res, req, ip: req.ip, known, get user() { return user(req); } };
    clients.add(client);
    // A write to a socket that has gone reports its error here, later. Without
    // a listener that error would end the process, and with it every stream.
    res.on('error', () => {});
    res.write(`retry: 3000\n\n`);
    const ping = setInterval(() => (dropIfGone(client) ? clearInterval(ping) : res.write(`: ping\n\n`)), 25_000);
    req.on('close', () => { clearInterval(ping); clients.delete(client); });
  });
  // A revoked or expired token stops receiving events, and its stream is closed.
  const dropIfGone = (c) => {
    if (c.gone) return true;
    if (!botGone(c.req)) return false;
    c.gone = true;
    clients.delete(c);
    c.res.end(`event: error\ndata: ${JSON.stringify({ error: 'API token unknown, revoked or expired' })}\n\n`);
    return true;
  };
  const push = (event, payload, filter = () => true) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const c of [...clients]) {
      // One stream's failure must not cost the others their event.
      try { if (!dropIfGone(c) && filter(c)) c.res.write(data); }
      catch (e) { console.error(JSON.stringify({ event: 'stream-push-failed', type: event, error: String(e?.message).slice(0, 200), at: new Date(clock()).toISOString() })); }
    }
  };
  const debounce = new Map();
  // A change to a private job is announced to members only: its timing is private too.
  const pushQueue = (scope) => {
    if (!scope) return;
    if (scope === 'all') cached.delete('ci-queue');
    for (const members of scope === 'all' ? [true, false] : [true]) {
      const key = `ci-queue|${members}`;
      clearTimeout(debounce.get(key));
      debounce.set(key, setTimeout(() => push('ci-queue', { at: new Date(clock()).toISOString() }, (c) => seesInfrastructure(c.user) === members), 1000));
    }
  };
  function onStateFile(file) {
    const name = file.replace(/\.json$/, '');
    clearTimeout(debounce.get(name));
    debounce.set(name, setTimeout(() => {
      reloadSettings();
      const n = settings.networks.find((x) => x.name === name);
      if (!n) return;
      push('network', { name, at: new Date(clock()).toISOString() }, (c) => n.public || memberOf(settings, c.user, name));
    }, 300));
  }
  function onOpFile(file) {
    if (!file.endsWith('.json')) return; // log growth is streamed separately
    const id = file.replace(/\.json$/, '');
    if (!UUID.test(id)) return;
    clearTimeout(debounce.get(id));
    debounce.set(id, setTimeout(() => {
      const r = readJSON(join(dirs.ops, `${id}.json`));
      if (r) push('op', { id, network: r.network, status: r.status, updatedAt: r.updatedAt }, (c) => memberOf(settings, c.user, r.network));
    }, 250));
  }
  const onAwsFile = (file) => {
    // The event says only that something changed: each viewer then asks for what it may see.
    if (!['inventory.json', 'egress.json', 'blocklist.json', 'blocklist-state.json'].includes(file)) return;
    clearTimeout(debounce.get('aws'));
    debounce.set('aws', setTimeout(() => push('aws', { at: new Date(clock()).toISOString() }), 500));
  };
  const watchers = [];
  const incidentsDir = join(dataDir, 'incidents');
  mkdirSync(incidentsDir, { recursive: true });
  const onIncidentFile = (file) => {
    if (file !== 'state.json') return;
    clearTimeout(debounce.get('remediation'));
    debounce.set('remediation', setTimeout(() => { triageTick(); push('remediation', { at: new Date(clock()).toISOString() }); }, 300));
  };
  // Monitoring wrote a new state: sort it, and wake the worker for what is new.
  // Also on a timer (startWeb), because a file watch can miss a write.
  const triageTick = () => { try { triage.refresh(); } catch (e) { console.error(JSON.stringify({ event: 'triage-refresh-failed', error: String(e.message).slice(0, 200), at: new Date(clock()).toISOString() })); } };
  for (const [dir, fn] of [[dirs.state, onStateFile], [dirs.ops, onOpFile], [awsDir, onAwsFile], [incidentsDir, onIncidentFile]]) {
    try { watchers.push(watch(dir, (_, f) => f && !f.endsWith('.tmp') && fn(f))); } catch { /* directory created by the agent later */ }
  }

  // Operator API.
  const requireAccess = (check, message) => (req, res, next) => {
    const s = principal(req);
    if (!s) return res.status(401).json({ error: 'Sign in required' });
    req.session = s;
    const network = req.params.name || readJSON(join(dirs.ops, `${req.params.id}.json`))?.network;
    if (!network || !check(settings, s.user, network)) return res.status(403).json({ error: message });
    req.network = network;
    next();
  };
  const requireMember = requireAccess(memberOf, 'Access to this network required');
  const requireOperator = requireAccess(operatorFor, 'Operator access required');
  const opCache = new Map();
  const listOps = (network) => (existsSync(dirs.ops) ? readdirSync(dirs.ops) : []).filter((f) => f.endsWith('.json') && UUID.test(f.slice(0, -5)))
    .map((f) => {
      let mtime; try { mtime = statSync(join(dirs.ops, f)).mtimeMs; } catch { return null; }
      const hit = opCache.get(f);
      if (hit?.mtime === mtime) return hit.r;
      const r = readJSON(join(dirs.ops, f));
      opCache.set(f, { mtime, r });
      return r;
    }).filter((r) => r && (!network || r.network === network))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const request = (payload) => writeAtomic(join(dirs.requests, `${payload.id}${payload.type === 'create' ? '' : '.' + payload.type + '-' + randomUUID().slice(0, 8)}.json`), JSON.stringify(payload));

  app.get('/api/networks/:name/ops', requireMember, (req, res) => res.json({ ops: listOps(req.params.name).slice(0, 100) }));
  // Faucet promo codes of a console devnet: members only, never public.
  app.get('/api/networks/:name/faucet-codes', requireMember, (req, res) => {
    const reg = readJSON(join(dataDir, 'devnets.json'), {})[req.params.name];
    res.json({ codes: reg?.status !== 'deleted' && reg?.promoCodes ? reg.promoCodes : {} });
  });
  const registry = () => readJSON(join(dataDir, 'devnets.json'), {});
  // Connection files of a console devnet, like the legacy dash-network-configs
  // outputs: members only (host addresses, masternode identities).
  app.get('/api/networks/:name/config', requireMember, (req, res) => {
    const n = reloadSettings().networks.find((x) => x.name === req.params.name);
    if (!n || n.kind !== 'dashnet' || !/^devnet-[a-z0-9-]+$/.test(n.name)) return res.status(404).json({ error: 'Connection files exist for console devnets only' });
    const facts = readJSON(join(dataDir, 'devnets', n.name, 'config.json'));
    if (!facts) return res.status(404).json({ error: 'No connection facts yet: they appear once the devnet has a deployment plan' });
    res.json({ facts, files: devnetFiles(facts) });
  });
  // Explicit, network-scoped operator action; never part of config or stream data.
  // An API token needs `devnetKeys`: an admin token has it, another when issued so.
  const requireKeys = requireAccess(devnetKeysFor, 'Operator access required');
  app.post('/api/networks/:name/keys', (req, res, next) => {
    if (!settingsValid()) return res.status(503).json({ error: 'Key access settings unavailable' });
    next();
  }, (req, res, next) => {
    if (req.bot && !req.bot.user.grant.devnetKeys) return res.status(403).json({ error: 'This API token was not issued with access to private devnet keys; that needs a signed-in account or a token that has it' });
    next();
  }, requireKeys, csrf,
    rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: true, legacyHeaders: false, message: { error: 'At most six key requests a minute; try again after Retry-After seconds' } }), async (req, res) => {
      const n = settings.networks.find(x => x.name === req.params.name);
      if (!n || n.kind !== 'dashnet' || n.chainType !== 'devnet' || !/^devnet-[a-z0-9-]+$/.test(n.name)) return res.status(404).json({ error: 'Keys are available for managed devnets only' });
      res.set({ 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' }); res.vary('Cookie'); res.vary('Authorization');
      let want;
      // A body the JSON parser passed over (another content type) is not an empty one.
      if (req.body === undefined && (Number(req.get('content-length')) > 0 || req.get('transfer-encoding'))) return res.status(400).json({ error: 'Send the body as Content-Type: application/json' });
      try { want = keySelection(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
      try {
        const result = await keyReader(keySocket, n.name, req.session.user, want);
        // The read takes a while: a token revoked or an account removed meanwhile gets nothing.
        reloadSettings();
        if (botGone(req) || !devnetKeysFor(settings, user(req), n.name)) return res.status(403).json({ error: 'Operator access required' });
        console.info(JSON.stringify({ event: 'devnet-key-access', network: n.name, actorId: req.session.user.id, ...(req.bot ? { token: req.bot.token } : {}), keys: want.keys || 'all', nodes: want.nodes || 'all', at: new Date(clock()).toISOString() }));
        return res.json(result);
      } catch (e) {
        if (e?.code === 'key-nodes') return res.status(400).json({ error: 'nodes: this devnet has no validator of that name' });
        if (e?.code === 'key-service-busy') return res.status(429).set('Retry-After', '15').json({ error: 'Another key read is running; try again in a few seconds' });
        // A missing key service is a deployment fault; do not blame the devnet for it.
        if (e?.code === 'key-service-down') {
          console.warn(JSON.stringify({ event: 'devnet-key-service-down', network: n.name, at: new Date(clock()).toISOString() }));
          return res.status(503).json({ error: 'Keys unavailable: the key service is not running on the status host' });
        }
        return res.status(503).json({ error: 'Keys unavailable: the devnet must be idle and all node identities must verify' });
      }
    });
  app.post('/api/networks/:name/ops', requireOperator, csrf, (req, res) => {
    const n = settings.networks.find((x) => x.name === req.params.name);
    if (!n) return res.status(404).json({ error: 'Network not found' });
    const body = req.body || {};
    if (LIFECYCLE_ACTIONS.includes(body.action) && !isAdmin(req)) return res.status(403).json({ error: 'Only admins manage devnet lifecycle, services and Platform resets' });
    const q = { id: randomUUID(), network: n.name, action: body.action, nodes: body.nodes || [], components: body.components || [], images: body.images || {}, options: body.options || {}, ...(body.confirmName ? { confirmName: body.confirmName } : {}), ...(body.services ? { services: body.services } : {}) };
    try { validateRequest(settings, q, registry()); } catch (e) { return res.status(400).json({ error: e.message }); }
    const busy = listOps(n.name).find((r) => ['queued', 'preparing', 'confirmed', 'running'].includes(r.status));
    if (busy) return res.status(409).json({ error: `operation ${busy.id.slice(0, 8)} (${busy.request.action}) is ${busy.status} on this network`, id: busy.id });
    request({ type: 'create', ...q, actor: identity(req.session.user) });
    res.status(202).json({ id: q.id });
  });
  // New devnets (admins; billable). The agent prepares a plan that must be confirmed.
  app.get('/api/devnets/defaults', (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins create devnets' });
    res.json({ defaults: reloadSettings().devnets, existing: [...settings.networks.map((n) => n.name), ...Object.entries(registry()).filter(([, reg]) => reg?.status !== 'deleted').map(([name]) => name)] });
  });
  app.post('/api/devnets', (req, res, next) => { const s = principal(req); if (!s) return res.status(401).json({ error: 'Sign in required' }); req.session = s; next(); }, csrf, (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins create devnets' });
    const body = req.body || {};
    const q = { id: randomUUID(), network: body.name, action: 'create-devnet', nodes: [], devnet: body.devnet || {} };
    try { validateRequest(reloadSettings(), q, registry()); } catch (e) { return res.status(400).json({ error: e.message }); }
    if (listOps(q.network).some((r) => !['failed', 'cancelled', 'rejected', 'succeeded'].includes(r.status))) return res.status(409).json({ error: 'an operation for this name is already active' });
    request({ type: 'create', ...q, actor: identity(req.session.user) });
    res.status(202).json({ id: q.id, network: q.network });
  });

  app.get('/api/ops/:id', requireMember, (req, res) => {
    const r = readJSON(join(dirs.ops, `${req.params.id}.json`));
    if (!r) return res.status(404).json({ error: 'Operation not found' });
    res.json({ ...r, log: tail(join(dirs.ops, `${req.params.id}.log`), 256 * 1024) });
  });
  app.get('/api/ops/:id/log', requireMember, (req, res) => {
    const path = join(dirs.ops, `${req.params.id}.log`);
    let offset = Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) offset = 0;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = () => {
      // Whoever reads is checked again on every tick. A token that was revoked,
      // expired or lost this network gets no more of the log; nor does a
      // session that signed out, ran out or lost the network.
      const reader = req.bot ? (botGone(req) ? null : req.bot.user) : auth.session(req)?.user;
      if (!reader || !memberOf(settings, reader, req.network)) {
        clearInterval(timer);
        return res.end(`event: error\ndata: ${JSON.stringify({ error: req.bot ? 'API token unknown, revoked or expired' : 'Signed out, or access to this network was removed' })}\n\n`);
      }
      try {
        if (!existsSync(path)) return;
        const size = statSync(path).size;
        if (size < offset) offset = 0;
        if (size === offset) return;
        const fd = openSync(path, 'r'), buf = Buffer.alloc(Math.min(size - offset, 1 << 20));
        try { readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
        offset += buf.length;
        res.write(`event: log\ndata: ${JSON.stringify({ text: buf.toString(), offset })}\n\n`);
      } catch (e) { res.write(`event: error\ndata: ${JSON.stringify({ error: e.message })}\n\n`); }
    };
    const timer = setInterval(send, 1000);
    req.on('close', () => clearInterval(timer));
    send();
  });
  for (const type of ['confirm', 'cancel', 'resume']) {
    app.post(`/api/ops/:id/${type}`, requireOperator, csrf, (req, res) => {
      if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'invalid id' });
      const r = readJSON(join(dirs.ops, `${req.params.id}.json`));
      if (type === 'confirm' && (r?.status !== 'review' || req.body?.planId !== r.review?.planId)) return res.status(409).json({ error: 'The plan changed or is not awaiting review' });
      if (LIFECYCLE_ACTIONS.includes(r?.request?.action) && !isAdmin(req)) return res.status(403).json({ error: 'Only admins confirm, cancel or resume devnet lifecycle and Platform resets' });
      // The agent refuses it too; said here, the person who clicked learns why.
      if (type !== 'cancel' && r?.request?.action !== 'delete-devnet' && coreOnlyHeld(registry(), req.network)) return res.status(400).json({ error: CORE_ONLY_REFUSAL });
      request({ type, id: req.params.id, network: req.network, planId: req.body?.planId, actor: identity(req.session.user) });
      res.status(202).json({ ok: true });
    });
  }

  // Settings (admins edit everything; any operator may read).
  app.get('/api/settings', (req, res) => {
    if (!memberOf(settings, user(req))) return res.status(403).json({ error: 'Sign in with an account that has access' });
    const s = reloadSettings();
    // Non-admins see only the networks they were granted.
    res.json({ settings: isAdmin(req) ? s : { ...s, networks: s.networks.filter((n) => memberOf(s, user(req), n.name)) }, admin: isAdmin(req) });
  });
  app.put('/api/settings', signedIn, auth.csrf, (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins can change settings' });
    try {
      // Access has its own endpoints; a page-wide save never carries a stale
      // operator list over them.
      const current = reloadSettings(), doc = req.body?.settings;
      // Nor does it put back a devnet version that changed after the page was
      // opened (PATCH below) and that this page did not edit.
      const devnets = doc?.devnets ? { devnets: keepNewerDevnetVersions(doc.devnets, req.body?.loadedDevnets, current.devnets) } : {};
      const next = validateSettings({ ...doc, ...devnets, operators: current.operators });
      // Checked on save only: a list damaged on disk ignores nothing, it does
      // not take the rest of the settings down with it.
      validIgnoredCiJobs(next.remediation?.ignoredCiJobs);
      settings = saveSettings(settingsPath, next);
      push('settings', { at: new Date(clock()).toISOString() });
      res.json({ settings });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // The versions a new devnet starts with (component images, ACME client,
  // quorum list server, Insight, Explorer). The one settings change an admin
  // API token may make: it already picks each of these per devnet, and keeping
  // the defaults current should not wait for a browser session. It edits the
  // current file and touches nothing else in it.
  app.patch('/api/settings/devnet-versions', (req, res, next) => { const s = principal(req); if (!s) return res.status(401).json({ error: 'Sign in required' }); req.session = s; next(); }, csrf, (req, res) => {
    // Never from the built-in defaults: with the file missing or damaged, a
    // save here would replace users and networks with them.
    if (!settingsValid()) return res.status(503).json({ error: 'Settings unavailable' });
    const current = settings;
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins can change devnet defaults' });
    let devnets, changed;
    try { ({ devnets, changed } = patchDevnetVersions(current.devnets, req.body)); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (changed.length) {
      try { settings = saveSettings(settingsPath, { ...current, devnets }); }
      catch (e) { console.error(`settings: devnet versions not saved: ${e.message}`); return res.status(500).json({ error: 'Settings could not be saved' }); }
      console.info(JSON.stringify({ event: 'devnet-versions-changed', changed, actor: identity(user(req)), at: new Date(clock()).toISOString() }));
      push('settings', { at: new Date(clock()).toISOString() });
    }
    res.json({ devnets: { images: settings.devnets.images, services: settings.devnets.services }, changed });
  });

  // Access changes save immediately (no page-wide Save). Each call edits the
  // current file, never a stale browser copy of the whole settings document.
  const adminWrite = [signedIn, auth.csrf,
    (req, res, next) => (isAdmin(req) ? next() : res.status(403).json({ error: 'Only admins can change access' }))];
  const changeAccess = (req, res, fn) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new Error('invalid GitHub user id');
      if (id === req.session.user.id) throw new Error('You cannot change your own access');
      const next = structuredClone(reloadSettings());
      fn(next, id);
      settings = saveSettings(settingsPath, validateSettings(next));
      push('settings', { at: new Date(clock()).toISOString() });
      res.json({ operators: settings.operators });
    } catch (e) { res.status(400).json({ error: e.message }); }
  };
  app.put('/api/access/:id', ...adminWrite, (req, res) => changeAccess(req, res, (next, id) => {
    const { login, role, networks } = req.body || {};
    const entry = { id, login: String(login || '').slice(0, 39), role, networks: role === 'admin' ? ['*'] : networks };
    const i = next.operators.findIndex((o) => o.id === id);
    if (i >= 0) next.operators[i] = { ...next.operators[i], ...entry, login: entry.login || next.operators[i].login };
    else next.operators.push(entry);
  }));
  app.delete('/api/access/:id', ...adminWrite, (req, res) => changeAccess(req, res, (next, id) => {
    if (!next.operators.some((o) => o.id === id)) throw new Error('no such account');
    next.operators = next.operators.filter((o) => o.id !== id);
  }));

  // API tokens for bots: issued and revoked by signed-in admins, never by a
  // token. The token is in the response to its creation and nowhere afterwards.
  app.get('/api/tokens', signedIn, (req, res) => (isAdmin(req) ? res.json({ tokens: tokens.list() }) : res.status(403).json({ error: 'Only admins manage API tokens' })));
  app.post('/api/tokens', ...adminWrite, (req, res) => {
    try {
      const issued = tokens.issue(req.session.user, req.body || {});
      console.info(JSON.stringify({ event: 'api-token-issued', token: issued.id, role: issued.role, networks: issued.networks, devnetKeys: issued.devnetKeys, actorId: req.session.user.id, at: new Date(clock()).toISOString() }));
      res.status(201).set('Cache-Control', 'private, no-store').json(issued);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.delete('/api/tokens/:id', ...adminWrite, (req, res) => {
    try {
      tokens.revoke(req.params.id);
      console.info(JSON.stringify({ event: 'api-token-revoked', token: req.params.id, actorId: req.session.user.id, at: new Date(clock()).toISOString() }));
      res.json({ tokens: tokens.list() });
    } catch (e) { res.status(404).json({ error: e.message }); }
  });

  // The repair switch and per-target remediation policy: administrators only.
  // An administrator is a signed-in session with its CSRF token, or an admin API
  // token: a bot that runs a devnet's whole life sets that devnet to observe
  // for somebody's fault tests without waiting for a browser session, and each
  // change is on record with the account and the token. Not the triage worker:
  // its token is no account, and what decides whether it may repair is not its
  // to change. An operator's or a viewer's token is refused like the account.
  // Both live in remediation-control.json (server/remediation-control.js) and
  // take effect at once: triage sorts muted targets aside, computes `fixing`
  // per incident, and wakes the worker if an unmuted fault becomes new.
  // The repositories with CI activity, for the catalog's rows: the job history
  // and the queue are megabytes, and this list changes when a repository first
  // runs a job. Read at most once in five minutes, and never the CI summary
  // (hour strips over every job: seconds of this one thread, on every answer).
  const activeRepos = ttlCache(clock, 300_000);
  const ciActiveRepos = () => {
    const repos = new Set();
    try { for (const repo of ci.repos()) repos.add(repo); } catch { /* CI data optional */ }
    try { for (const q of orgQueue.summary({ full: true })?.queued || []) if (typeof q?.repo === 'string' && q.repo) repos.add(q.repo); } catch { /* queue data optional */ }
    return [...repos];
  };
  // The nodes of a network, for the rows of single nodes: the names a row can
  // be set for. One list for three uses: what the page offers, what a write is
  // held against (`knownNodes`, read afresh), and what triage takes a row for
  // a node that is not there by. The page asks every few seconds and a
  // network's nodes change with a deployment, so the network's state file is
  // read for this at most once a minute.
  const networkNodes = ttlCache(clock, 60_000);
  const nodesOf = (name) => networkNodes(name, () => {
    const hosts = stateOf(name)?.hosts;
    return (Array.isArray(hosts) ? hosts : []).filter((h) => typeof h?.name === 'string' && !h.duplicate && validTargetKey(`network:${name}:node:${h.name}`)).map((h) => h.name)
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  });
  // For a write: the nodes of a network as its state reads at this moment, or
  // null when the console has no network of that name.
  const knownNodes = (name) => {
    if (!reloadSettings().networks.some((n) => n.name === name)) return null;
    networkNodes.delete(name);
    return nodesOf(name);
  };
  const policyCatalog = (sorted = []) => {
    const s = reloadSettings();
    const excluded = new Set(Array.isArray(s.remediation?.excludedCiHosts) ? s.remediation.excludedCiHosts : []);
    const networks = s.networks.map((n) => ({ name: n.name, displayName: n.displayName || n.name, chainType: n.chainType || (n.name.startsWith('devnet-') ? 'devnet' : n.name), nodes: nodesOf(n.name) }));
    const reporters = readJSON(join(dataDir, 'ci', 'reporters.json'), {});
    const hostMap = new Map();
    for (const [id, r] of Object.entries(reporters || {})) if (!excluded.has(id)) hostMap.set(id, r?.label || id);
    const repoSet = new Set();
    const siteSet = new Set(['www.dash.org', 'yap.pr', 'yappr.pages.dev', 'faucet.thepasta.org']);
    const alarmSet = new Set();
    for (const { issue } of sorted) {
      if (issue.domain === 'ci') {
        if (issue.code === 'queue_wait' || issue.code === 'job_failed') {
          const repo = (typeof issue.evidence?.repo === 'string' && issue.evidence.repo) || String(issue.target || '').split('/').slice(0, 2).join('/');
          if (repo.includes('/')) repoSet.add(repo);
        } else if (issue.code !== 'queue_stale' && issue.scope && !excluded.has(issue.scope) && !hostMap.has(issue.scope)) {
          hostMap.set(issue.scope, issue.scope);
        }
      } else if (issue.domain === 'website' && issue.code !== 'website_stale' && issue.scope) {
        siteSet.add(issue.scope);
      } else if (issue.domain === 'aws' && issue.code === 'aws_alarm' && issue.target) {
        alarmSet.add(issue.target);
      }
    }
    for (const repo of activeRepos('repos', ciActiveRepos)) repoSet.add(repo);
    const ciHosts = [...hostMap.entries()].map(([id, label]) => ({ id, label })).sort((a, b) => a.id.localeCompare(b.id));
    return { networks, ciHosts, ciRepos: [...repoSet].sort(), websites: [...siteSet].sort(), awsAlarms: [...alarmSet].sort() };
  };
  // The change is in the file: whatever the look afterwards runs into, the
  // answer is what was saved, not an error for a change that took effect.
  const saved = (res, control) => {
    // Entries of a hand-edited policy that could not be read went with this write: on record.
    if (control.dropped) console.info(JSON.stringify({ event: 'remediation-policy-entries-dropped', dropped: control.dropped, seq: control.seq, by: control.updatedBy,
      ...(control.updatedVia ? { token: control.updatedVia } : {}), at: control.updatedAt }));
    try { triage.refresh(); } catch (e) { console.info(JSON.stringify({ event: 'remediation-refresh-failed', error: String(e.message).slice(0, 200), at: new Date(clock()).toISOString() })); }
    push('remediation', { at: new Date(clock()).toISOString() });
    res.json({ control });
  };
  const controlAdmin = (req, res, next) => {
    const s = principal(req);
    if (!s) return res.status(401).json({ error: 'Sign in required' });
    req.session = s;
    // Read afresh: a session whose account was demoted a moment ago changes
    // nothing here, whatever this process last read. (A token's account was
    // read by the token check above.) While settings.json cannot be read, a
    // token is refused there with 503 and a session goes by the built-in
    // defaults, as on every other route: the administrator they name can
    // still put repair off from the browser.
    csrf(req, res, () => { reloadSettings(); return isAdmin(req) ? next() : res.status(403).json({ error: 'Only admins change the repair switch and the remediation policy' }); });
  };
  // On record: who, through which token if any, and what the switch says now.
  const controlChanged = (event, req, control) => console.info(JSON.stringify({ event, dispatch: control.dispatch, seq: control.seq, by: control.updatedBy,
    ...(req.session.user.token ? { token: req.session.user.token } : {}), at: control.updatedAt }));
  app.post('/api/remediation/dispatch', controlAdmin, (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    let control;
    // Refused while the policy file has entries that cannot be read.
    try { control = setDispatch(dataDir, req.body.enabled, req.session.user.login, clock(), { mainnets: mainnets(), token: req.session.user.token }); } catch (e) { return res.status(400).json({ error: e.message }); }
    controlChanged('remediation-switch-changed', req, control);
    saved(res, control);
  });
  const savePolicy = (replace) => (req, res) => {
    let control;
    try { control = updatePolicy(dataDir, req.body || {}, req.session.user.login, clock(), { replace, mainnets: mainnets(), token: req.session.user.token, nodes: knownNodes }); } catch (e) { return res.status(400).json({ error: e.message }); }
    controlChanged('remediation-policy-changed', req, control);
    saved(res, control);
  };
  app.patch('/api/remediation/policy', controlAdmin, savePolicy(false));
  app.put('/api/remediation/policy', controlAdmin, savePolicy(true));
  app.post('/api/remediation/activity/clear', ...adminWrite, (req, res) => {
    const activityHistory = clearActivity(dataDir, loadIncidentState(dataDir), req.session.user.login, clock());
    push('remediation', { at: new Date(clock()).toISOString() });
    res.json({ activityHistory });
  });

  // Triage (server/triage.js): incidents, what is known, and what the worker
  // did. Hosts, branches, reasons and reports are for administrators and the
  // triage worker; everyone else gets counts by network and area. Writes come
  // from a signed-in administrator or from the worker, which presents a token
  // of its own (TRIAGE_WORKERS_FILE) and is no account: it reaches these
  // routes, reads the data transfer report in full (/api/aws/egress), and
  // nothing else. Only an administrator removes a known entry, so
  // the worker can file a thing away and cannot quietly bring it back. The
  // administrator may be an admin API token: an entry the worker filed while it
  // could repair nothing keeps hiding its fault once repair is switched on, and
  // taking it away should not wait for a browser session. Filing and changing
  // entries stay with the signed-in account and the worker; the switch and the
  // policy are an administrator's, token or session (above).
  const triageActor = (req, res, next) => {
    const worker = triage.workerOf(req.get('authorization'));
    if (worker) { req.actor = worker; req.worker = true; return next(); }
    signedIn(req, res, () => auth.csrf(req, res, () => {
      if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins and the triage worker change triage' });
      req.actor = req.session.user.login;
      next();
    }));
  };
  const triaged = (res, fn, status = 200) => { try { res.status(status).json(fn()); } catch (e) { res.status(e.status || 400).json({ error: e.message }); } };
  app.get('/api/remediation/triage', (req, res) => {
    reloadSettings();
    const full = isAdmin(req) || !!triage.workerOf(req.get('authorization'));
    // Without an account the answer is the last look, kept for a few seconds:
    // such a request sorts nothing, writes nothing and wakes nobody.
    res.set('Cache-Control', 'private, no-store').vary('Cookie').json(triage.view({ full, visibleNetworks: visible(req).map((n) => n.name),
      // The catalog is what the page draws its rows from: a worker has no use for it.
      control: () => loadControl(dataDir, clock()), catalog: isAdmin(req) ? policyCatalog : null,
      maintenance: () => operationMaintenance(dataDir, settings, clock()) }));
  });
  app.post('/api/remediation/known', triageActor, (req, res) => triaged(res, () => ({ entry: triage.file(req.body, req.actor, { worker: !!req.worker }) }), 201));
  app.patch('/api/remediation/known/:id', triageActor, (req, res) => triaged(res, () => ({ entry: triage.attach(req.params.id, req.body, req.actor, { worker: !!req.worker }) })));
  app.delete('/api/remediation/known/:id', (req, res, next) => { const s = principal(req); if (!s) return res.status(401).json({ error: 'Sign in required' }); req.session = s; next(); }, csrf, (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins remove a known entry' });
    triaged(res, () => { triage.remove(req.params.id, req.session.user.login, req.session.user.token); return { removed: req.params.id }; });
  });
  app.put('/api/remediation/incidents/:id', triageActor, (req, res) => triaged(res, () => triage.report(req.params.id, req.body, req.actor)));

  // Infrastructure pages: full detail for any account with access; otherwise a
  // sanitized view (statistics, nothing identifying). Spend is never shown
  // before sign-in.
  const cached = ttlCache(clock);
  // Every open CI page asks again on each report, so viewers with the same access share one answer until the next.
  app.get('/api/ci', (req, res) => {
    if (!seesInfrastructure(user(req))) return res.json(cached('ci', () => ci.publicSummary()));
    const admin = isAdmin(req);
    res.json(cached(`ci|${admin ? 'admin' : 'member'}`, () => ci.summary({ admin })));
  });
  const dropCiAnswers = () => { for (const k of ['ci', 'ci|admin', 'ci|member']) cached.delete(k); };
  app.get('/api/ci/queue/capacity', (req, res) => {
    const window = typeof req.query.window === 'string' ? req.query.window : '7d';
    res.json(orgQueue.capacity({ full: seesInfrastructure(user(req)), window }));
  });
  app.get('/api/ci/queue', (req, res) => res.json({ ...(seesInfrastructure(user(req)) ? orgQueue.summary({ full: true }) : cached('ci-queue', () => orgQueue.summary())), hosts: cached('ci-loads', () => ci.hostLoads(ciHistory.hostSpeeds())) }));
  // The CI history (server/ci-store.js). Every answer is the public one unless the account sees the infrastructure pages.
  const word = (v, max = 40) => (typeof v === 'string' && v.length <= max ? v : undefined);
  const ciQuestion = (req) => ({ full: seesInfrastructure(user(req)), window: word(req.query.window),
    filters: Object.fromEntries(DIMENSIONS.map((k) => [k, word(req.query[k], 1200)]).filter(([, v]) => v)) });
  const answer = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'The CI history could not be read' }); }
  };
  app.get('/api/ci/usage', answer((req) => ciHistory.query('usage', { ...ciQuestion(req), by: word(req.query.by), sort: word(req.query.sort) }, orgQueue.activeJobs())));
  app.get('/api/ci/jobs', answer((req) => ciHistory.query('jobs', { ...ciQuestion(req), mode: word(req.query.mode) })));
  app.get('/api/ci/steps', answer((req) => ciHistory.query('steps', ciQuestion(req))));
  app.get('/api/ci/failures', answer((req) => ciHistory.query('failures', ciQuestion(req))));
  app.get('/api/ci/workflows', answer((req) => { const { full, window } = ciQuestion(req); return ciHistory.query('workflows', { full, window }, orgQueue.activeJobs()); }));
  app.get('/api/ci/caches', answer((req) => ciHistory.query('caches', { full: seesInfrastructure(user(req)) })));
  app.get('/api/ci/attention', answer(async (req) => {
    const full = seesInfrastructure(user(req));
    const [signals, health] = await Promise.all(['signals', 'health'].map((q) => ciHistory.query(q, { full }).catch(() => null)));
    const queue = full ? orgQueue.summary({ full: true }) : cached('ci-queue', () => orgQueue.summary());
    return { public: !full, at: new Date(clock()).toISOString(), items: attention({ signals, health, queue, fleet: ci.fleet({ full }), now: clock() }), history: health };
  }));
  app.post('/api/ci/reporters', ...adminWrite, (req, res) => {
    try {
      const { id, token } = ci.addReporter(req.body?.label);
      dropCiAnswers();
      res.status(201).json({ id, token, url: `${origin}/api/ci/report` });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.delete('/api/ci/reporters/:id', ...adminWrite, (req, res) => {
    try { dropCiAnswers(); ci.removeReporter(req.params.id); res.json({ ok: true }); } catch (e) { res.status(404).json({ error: e.message }); }
  });
  // The Webhooks page. Like the other infrastructure pages: an account with
  // access sees every hook, by name, with its listeners and what arrived;
  // anyone else gets counts. Hook names are not public, so the public answer
  // names no hook, no listener and no event, and holds no count that a caller
  // without a secret can move (server/hooks.js, status): otherwise guessing a
  // name and reading the counts again would tell whether it exists.
  app.get('/api/hooks', (req, res) => {
    res.vary('Cookie');
    if (!seesInfrastructure(user(req))) {
      return res.json(cached('hooks-public', () => { const s = hooks.status(); return { public: true, at: new Date(clock()).toISOString(), startedAt: s.open.startedAt, invalid: s.invalid, summary: s.open, hooks: [] }; }));
    }
    const s = hooks.status();
    res.json({ public: false, at: new Date(clock()).toISOString(), startedAt: s.startedAt, invalid: s.invalid, summary: s.summary, hooks: s.hooks });
  });
  app.get('/api/aws', (req, res) => {
    const inv = readJSON(join(awsDir, 'inventory.json'));
    if (!inv) return res.status(404).json({ error: 'No AWS inventory yet; the agent collects it every 10 minutes' });
    const viewer = user(req);
    // Cost visibility follows the authenticated session, never query parameters.
    // Keep signed-in summaries separate from the anonymous projection cache.
    // A token narrowed to some networks gets the anonymous projection, without costs.
    const browser = !!viewer && !req.bot;
    res.vary('Cookie').json(seesInfrastructure(viewer) ? inv : cached(`aws|${browser ? 'signed-in' : 'public'}|${inv.at}`, () => publicInventory(inv, { includeCosts: browser })));
  });

  // Data transfer out against its baseline. A route of its own, not a part of
  // /api/aws: that one hands the whole inventory to any account with access,
  // and here the line is drawn at administrators. Everybody gets the figures
  // per group; the instances and the peers (third parties' addresses) are for
  // an administrator, the incident reader and the triage worker, as the
  // evidence of the issue is. A member who is no administrator gets the
  // public answer.
  app.get('/api/aws/egress', (req, res) => {
    const report = readJSON(join(awsDir, 'egress.json'));
    if (!report) return res.status(404).json({ error: 'No data transfer report yet; the agent makes one every 30 minutes' });
    // Who is an administrator is read afresh, as for the issues and triage answers.
    reloadSettings();
    const full = isAdmin(req) || apiAuthorized(req.get('authorization'), readSecret(process.env.INCIDENT_API_TOKEN_FILE)) || !!triage.workerOf(req.get('authorization'));
    res.set('Cache-Control', full ? 'private, no-store' : 'no-store').vary('Cookie').json(egressView(report, { full, now: clock(), blocked: full ? blocklist.blocked() : undefined }));
  });

  // The block list (server/blocklist.js): outside addresses the agent denies at
  // the network ACLs. Everybody is told how many; which, by whom and why are
  // for an administrator, the incident reader and the triage worker. An
  // administrator (a session, or an admin API token) blocks and unblocks
  // whatever the guard rails allow (shared/blocklist.js). The triage worker
  // blocks only what monitoring itself measured, on an incident it may repair,
  // and cannot unblock: it can cut an address off and cannot quietly let one
  // back in.
  const blockReader = (req) => isAdmin(req) || apiAuthorized(req.get('authorization'), readSecret(process.env.INCIDENT_API_TOKEN_FILE)) || !!triage.workerOf(req.get('authorization'));
  app.get('/api/aws/blocks', (req, res) => {
    // Who is an administrator is read afresh, as for the issues and triage answers.
    reloadSettings();
    const full = blockReader(req);
    res.set('Cache-Control', full ? 'private, no-store' : 'no-store').vary('Cookie').json(blocklist.view({ full }));
  });
  // An administrator: a signed-in session with its CSRF token, or an admin API token.
  const blockAdmin = (req, res, next, message) => {
    const s = principal(req);
    if (!s) return res.status(401).json({ error: 'Sign in required' });
    req.session = s;
    // Read afresh: somebody who was demoted a moment ago blocks and unblocks nothing.
    csrf(req, res, () => { reloadSettings(); return isAdmin(req) ? next() : res.status(403).json({ error: message }); });
  };
  // What the worker may block: an address the current report measures as a
  // candidate, named by the data transfer fault of an open incident that the
  // policy and the switch let it repair, and that accounts for a material part
  // of the rise. And only so much of it: three blocks of its own at a time,
  // never an address an administrator unblocked in the last 30 days, and not
  // before somebody has said which outside addresses are ours. Each refusal
  // says which of these failed. (The numbers: WORKER in shared/blocklist.js.)
  const workerMayBlock = (body) => {
    if (typeof body.address !== 'string') throw refusal(400, 'address is one IPv4 address');
    if (typeof body.incident !== 'string' || !/^[a-f0-9]{16}$/.test(body.incident)) throw refusal(400, 'incident is the id of the open incident this block is for');
    // An empty never-block list means nobody has looked at this yet; one that cannot be read is refused by the guard rails below.
    let never = null;
    try { never = validNeverBlock(settings.aws.neverBlock); } catch { /* the guard rails say so */ }
    if (never && !never.length) throw refusal(409, 'Not blocked: nobody has said yet which outside addresses are ours (settings: aws.neverBlock); until then an administrator blocks');
    const lifted = blocklist.liftedByAdministrator(body.address);
    if (lifted) throw refusal(409, `Not blocked: this address was lifted by an administrator on ${lifted.slice(0, 10)}; an administrator's unblock holds for ${WORKER.liftHoldsMs / 86400_000} days`);
    if (blocklist.byWorker() >= WORKER.maxBlocks) throw refusal(409, `Not blocked: the worker's ${['no', 'one', 'two', 'three'][WORKER.maxBlocks] || WORKER.maxBlocks} blocks are in use; an administrator has to look`);
    const report = readJSON(join(awsDir, 'egress.json')), measured = report ? egressView(report, { full: true, now: clock() }) : null;
    if (!measured || measured.stale || clock() - Date.parse(measured.at) > WORKER.reportMaxAgeMs)
      throw refusal(409, `Not blocked: the data transfer report is missing or more than ${WORKER.reportMaxAgeMs / 60_000} minutes old, and the worker acts only on what is measured now`);
    if (!measured.peers.some((p) => p.candidate && p.address === body.address)) throw refusal(403, 'Not blocked: monitoring does not measure this address as a candidate now, and the triage worker blocks candidates only');
    // The same answer the worker reads its incidents from: what it may repair is decided there, once.
    const answer = triage.view({ full: true, control: () => loadControl(dataDir, clock()), maintenance: () => operationMaintenance(dataDir, settings, clock()) });
    if (answer.stale) throw refusal(409, 'Not blocked: monitoring is stale, and nothing moves on an old list');
    const incident = answer.incidents.find((i) => i.id === body.incident && i.state !== 'ended');
    if (!incident) throw refusal(403, 'Not blocked: no open incident has this id');
    const named = incident.issues.filter((i) => i.code === 'aws_egress' && Array.isArray(i.evidence?.peers)).flatMap((i) => i.evidence.peers).filter((p) => p?.address === body.address);
    if (!named.length) throw refusal(403, 'Not blocked: this incident has no data transfer fault that names this address');
    if (incident.fixing !== 'on') throw refusal(403, 'Not blocked: repair is not switched on for this incident');
    // A bystander that happens to be on three nodes is not what the rise is made of: at the rate it is taking, the address would
    // explain a fifth of the rise of the group it is measured in (each fault is one network in one region, and carries its own
    // figures). And a rate alone is not enough: a connection that is twenty minutes old and fast has that rate too, so the nodes
    // there must really have sent it 5 GB. Neither is proof; together they are what the owner asked the worker to act on.
    const weighed = named.filter((p) => typeof p.share === 'number' && p.share >= WORKER.minShare);
    if (!weighed.length) throw refusal(403, `Not blocked: at the rate it is taking, this address would explain less than ${WORKER.minShare * 100}% of the rise; the worker blocks what the rise is made of, and an administrator decides the rest`);
    if (!weighed.some((p) => typeof p.takenBytes === 'number' && p.takenBytes >= WORKER.minTakenBytes))
      throw refusal(403, `Not blocked: the nodes that measure this address have sent it less than ${WORKER.minTakenBytes / 1e9} GB so far; a fast connection that is young is not yet what the rise is made of`);
  };
  const blockChanged = (res, status, body, entry) => {
    console.info(JSON.stringify({ ...entry, at: new Date(clock()).toISOString() }));
    push('aws', { at: new Date(clock()).toISOString() });
    res.status(status).json(body);
  };
  const blockFailed = (res, e) => {
    if (!e.status) console.error(JSON.stringify({ event: 'aws-block-failed', error: String(e.message).slice(0, 200), at: new Date(clock()).toISOString() }));
    res.status(e.status || 500).json({ error: e.status ? e.message : 'The block list could not be changed' });
  };
  app.post('/api/aws/blocks', (req, res, next) => {
    const worker = triage.workerOf(req.get('authorization'));
    if (!worker) return blockAdmin(req, res, next, 'Only admins and the triage worker block an address');
    req.worker = worker; next();
  }, (req, res) => {
    // Never on the built-in defaults: they have no never-block list.
    if (!settingsValid()) return res.status(503).json({ error: 'Settings unavailable' });
    try {
      const body = req.body, fields = req.worker ? ['address', 'incident', 'reason'] : ['address', 'reason', 'days'];
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw refusal(400, 'a JSON object is needed');
      const unknown = Object.keys(body).find((k) => !fields.includes(k));
      if (unknown) throw refusal(400, req.worker && unknown === 'days' ? `the triage worker does not say how long a block lasts: it is ${WORKER.days} days` : `unknown field ${JSON.stringify(unknown).slice(0, 40)}`);
      // Nobody blocks the address their own request comes from, the worker no more than an administrator. `req.ip` is the
      // client's as nginx hands it on, as for the rate limits: nginx is the one proxy hop here, and a second hop in front
      // of it (a CDN, another balancer) would make this the address of that hop and is not provided for.
      if (typeof body.address === 'string' && peerAddress(req.ip) === body.address.trim()) throw refusal(409, 'Not blocked: this is the address your own request comes from');
      if (req.worker) workerMayBlock(body);
      const block = blocklist.add({ address: body.address, reason: body.reason, days: req.worker ? WORKER.days : body.days, incident: req.worker ? body.incident : null,
        by: req.worker ? { worker: req.worker } : identity(req.session.user) }, { inventory: readJSON(join(awsDir, 'inventory.json')), neverBlock: settings.aws.neverBlock });
      blockChanged(res, 201, { block }, { event: 'aws-block-added', address: block.address, expiresAt: block.expiresAt, incident: block.incident, actor: block.by });
    } catch (e) { blockFailed(res, e); }
  });
  app.delete('/api/aws/blocks/:address', (req, res, next) => (triage.workerOf(req.get('authorization'))
    ? res.status(403).json({ error: 'The triage worker blocks and cannot unblock; an administrator does' }) : blockAdmin(req, res, next, 'Only admins unblock an address')), (req, res) => {
    try {
      blocklist.remove(req.params.address, identity(req.session.user));
      blockChanged(res, 200, { removed: req.params.address }, { event: 'aws-block-removed', address: req.params.address, actor: identity(req.session.user) });
    } catch (e) { blockFailed(res, e); }
  });

  // GitHub account lookup so admins can grant access by login.
  app.get('/api/github/users/:login', async (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only admins can add users' });
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(req.params.login)) return res.status(400).json({ error: 'Not a valid GitHub login' });
    try {
      const r = await fetcher(`https://api.github.com/users/${req.params.login}`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dash-status' }, signal: AbortSignal.timeout(10_000) });
      if (r.status === 404) return res.status(404).json({ error: `GitHub user ${req.params.login} not found` });
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      const u = await r.json();
      if (!Number.isSafeInteger(u.id) || typeof u.login !== 'string') throw new Error('Unexpected GitHub response');
      res.json({ id: u.id, login: u.login, name: u.name || null, type: u.type, avatar: u.avatar_url });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // Image tags from Docker Hub for the upgrade form.
  app.get('/api/images/:component/tags', async (req, res) => {
    if (!operatorFor(settings, user(req))) return res.status(403).json({ error: 'Operator access required' });
    const repo = COMPONENT_REPOS[req.params.component];
    if (!repo || !COMPONENTS.includes(req.params.component)) return res.status(404).json({ error: 'Unknown component' });
    const hit = cache.get(repo);
    if (hit && clock() - hit.at < 10 * 60_000) return res.json(hit.value);
    try {
      const r = await fetcher(`https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100&ordering=last_updated`, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`Docker Hub ${r.status}`);
      const body = await r.json();
      const value = { repo, tags: (body.results || []).map((t) => ({ name: t.name, updated: t.last_updated, digest: t.digest || null, arches: (t.images || []).map((i) => i.architecture).filter((a) => a && a !== 'unknown') })) };
      cache.set(repo, { at: clock(), value });
      res.json(value);
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint' }));
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('.html')) res.set('Cache-Control', 'no-cache'); } }));
    app.get('/{*path}', (req, res) => res.set('Cache-Control', 'no-cache').sendFile('index.html', { root: dist }));
  }
  app.use((error, req, res, next) => { if (res.headersSent) return next(error); res.status([400, 413].includes(error.status) ? error.status : 500).json({ error: error.status === 413 ? 'Request body too large' : 'Request could not be processed' }); });
  app.close = () => { for (const w of watchers) w.close(); for (const c of clients) c.res.end(); hooks.close(); orgQueue.flush(); ciHistory.close(); };
  app.startCiHistory = () => ciHistory.start();
  app.ci = ci;
  app.triageTick = triageTick;
  app.tickQueue = () => orgQueue.tick().then(pushQueue);
  return app;
}

function tail(path, bytes) {
  try {
    const size = statSync(path).size;
    if (size <= bytes) return { text: readFileSync(path, 'utf8'), offset: size, truncated: false };
    const fd = openSync(path, 'r'), buf = Buffer.alloc(bytes);
    readSync(fd, buf, 0, bytes, size - bytes); closeSync(fd);
    return { text: buf.toString().replace(/^[^\n]*\n/, ''), offset: size, truncated: true };
  } catch { return { text: '', offset: 0, truncated: false }; }
}

export function startWeb() {
  const dataDir = process.env.STATUS_DATA_DIR || '/var/lib/dash-status';
  const origin = process.env.PUBLIC_ORIGIN || 'https://status.testnet.networks.dash.org';
  const id = process.env.GITHUB_OAUTH_CLIENT_ID, secret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  // The OAuth app's client credentials raise GitHub's public-API limit to 5000/h.
  // Actions queue: org webhook secret; an optional read-only token (Actions: read on
  // every repository) lets the sweep check private repositories as well.
  const ciQueue = { org: process.env.CI_QUEUE_ORG || 'dashpay', secret: process.env.CI_WEBHOOK_SECRET || null, token: process.env.CI_QUEUE_GITHUB_TOKEN || null };
  const app = createWeb({ dataDir, origin, ciGithub: id && secret ? { id, secret } : null, ciQueue, mainnetReportToken: process.env.MAINNET_REPORT_TOKEN });
  const ciTimer = setInterval(() => { app.ci.tick(); app.tickQueue(); app.triageTick(); }, 60_000);
  ciTimer.unref();
  app.startCiHistory();
  const server = app.listen(Number(process.env.PORT) || 3001, process.env.BIND_ADDRESS || '127.0.0.1', () => console.log(`dash-status web on ${process.env.PORT || 3001}`));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { app.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
  return server;
}
