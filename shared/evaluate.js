// Turns agent state into what the board shows. Every status comes with the
// concrete facts that produced it; there is no status without a reason.
import { liveServiceEndpoints } from './mainnet.js';
import { convergence, monitoringSummary } from './monitoring.js';
import { COMPONENT_REPOS, SIDECAR_REPOS, coreOnlyOf } from './settings.js';
import { REASON_CODES } from './reasons.js';

export const LEVELS = ['ok', 'warn', 'down', 'unreachable', 'stopped', 'deploying'];
// `info` facts are shown with the host but never change its status.
const RANK = { info: 0, ok: 0, stopped: 1, deploying: 1, warn: 2, down: 3, unreachable: 3 };
const BY_REPO = Object.fromEntries(Object.entries(COMPONENT_REPOS).map(([c, r]) => [r, c]));
// Older agents reported index.docker.io/ prefixes for digest-pulled images.
const COMPONENT_OF = new Proxy(BY_REPO, { get: (t, k) => (typeof k === 'string' ? t[k.replace(/^(index\.)?docker\.io\//, '')] : undefined) });
// What a dashmate sidecar container is for, if it is one.
export function sidecarOf(container) {
  const repo = String(container.repo || '').replace(/^(index\.)?docker\.io\/(library\/)?/, '');
  if (SIDECAR_REPOS[repo]) return SIDECAR_REPOS[repo];
  return repo === 'redis' && /rate_limiter_redis/.test(container.name || '') ? 'rate limiter store' : null;
}
// True when an unhealthy container is the Tor sidecar (the service `core_tor`,
// which is also what proves the fault over in server/incidents.js) and the Core whose
// network namespace it shares was started before it. Anything that cannot be
// read (no Core container, no start time) is false: the ordinary fault.
export function torExitOnly(container, containers) {
  if (container?.service !== 'core_tor') return false;
  const tor = Date.parse(container.startedAt);
  // The probe lists stopped containers too (docker ps -a), and a Core that was
  // replaced can leave its old container behind: only the running ones count.
  const cores = (containers || []).filter((o) => o !== container && o.service === 'core' && o.running === true);
  if (!Number.isFinite(tor) || cores.length !== 1) return false;
  const core = Date.parse(cores[0].startedAt);
  return Number.isFinite(core) && core <= tor;
}
const CORE_ROLES = new Set(['validator', 'masternode', 'seed', 'fullnode', 'web', 'wallet', 'miner', 'mixer']);

export function tagOf(image) {
  if (!image) return null;
  const [name, digest] = image.split('@');
  const last = name.split('/').pop();
  return last.includes(':') ? last.split(':').pop() : digest ? `@${digest.slice(7, 19)}` : 'latest';
}

// Human version of a container: the tag when there is one, else the version the
// service reports about itself (e.g. DAPI getStatus), else the short digest.
function versionOf(component, container, data, tags = {}) {
  const tag = tagOf(container.image);
  if (!tag?.startsWith('@')) return tag;
  const known = tags[container.image.split('@')[1]];
  if (known) return tagOf(known);
  const reported = { dapi: data.dapi?.dapiVersion, drive: data.dapi?.driveVersion, tenderdash: data.tenderdash?.version || data.dapi?.tenderdashVersion }[component];
  return reported ? `${reported.replace(/^unreleased-/, '').slice(0, 24)} ${tag}` : tag;
}

const pct = (used, total) => (total ? Math.round((used / total) * 1000) / 10 : null);
const height = (v) => Number.isSafeInteger(v) && v > 0;
// A reason says what it is about as well as what to show. Incidents are keyed
// on the code and subject (shared/reasons.js); the sentence is for people and
// can be reworded freely. Every reason is built here, code first.
const reason = (code, level, text, subject) => ({ level, text, code, ...(REASON_CODES[code] ? { subject: String(subject) } : {}) });

// Repair readiness is stronger than HTTP/process availability. The caller
// persists independent host samples; this pure evaluator never starts a probe
// or assumes that a historical indexed block proves current progress.
export function explorerReadiness(current, previous, maxLagBlocks, now = Date.now()) {
  const no = (reason) => ({ ready: false, reason });
  if (!Number.isSafeInteger(maxLagBlocks) || maxLagBlocks < 0) return no('invalid lag threshold');
  const valid = (h) => {
    const at = Date.parse(h?.probe?.at), e = h?.probe?.data?.explorer;
    return h?.probe?.ok === true && h.state === 'running' && typeof h.instanceId === 'string' && h.instanceId
      && Number.isFinite(at) && now - at <= 180_000 && at <= now + 60_000 && e?.status === 200
      && e.indexerRunning === true && e.indexerState === 'running' && e.indexerRestarting === false && (e.indexerHealth == null || e.indexerHealth === 'healthy')
      && typeof e.indexerId === 'string' && e.indexerId && Number.isSafeInteger(e.indexerRestarts) && e.indexerRestarts >= 0
      && typeof e.network === 'string' && e.network && height(e.indexedHeight) && height(e.chainHeight) && e.indexedHeight <= e.chainHeight;
  };
  if (!valid(current)) return no('current explorer observation incomplete or unhealthy');
  if (!valid(previous)) return no('previous explorer observation incomplete or unhealthy');
  const a = previous.probe.data.explorer, b = current.probe.data.explorer;
  if (current.instanceId !== previous.instanceId || a.indexerId !== b.indexerId || a.network !== b.network || a.indexerRestarts !== b.indexerRestarts) return no('explorer identity or restart continuity changed');
  if (Date.parse(current.probe.at) <= Date.parse(previous.probe.at)) return no('observations are not independent and ordered');
  if (b.chainHeight < a.chainHeight || b.indexedHeight <= a.indexedHeight) return no('indexing progress not observed');
  if (b.indexedHeight > b.chainHeight || b.chainHeight - b.indexedHeight > maxLagBlocks) return no('explorer height disagrees with or lags the chain');
  return { ready: true };
}

export function evaluateNetwork(network, state, settings, now = Date.now(), tags = {}, expected = {}) {
  const t = settings.thresholds;
  const hosts = state?.hosts || [];
  const fresh = (h) => { const at = Date.parse(h?.probe?.at); return Number.isFinite(at) && now - at <= Math.max(180_000, (state?.pollSeconds || 30) * 3000) && at <= now + 60_000; };
  const live = (h) => (h?.probe?.ok && fresh(h) ? h.probe.data : null);
  const coreTip = Math.max(0, ...hosts.map((h) => live(h)?.core?.blocks || 0));
  const platformTip = Math.max(0, ...hosts.map((h) => live(h)?.tenderdash?.height || live(h)?.dapi?.height || 0));
  const tipHost = hosts.find((h) => live(h)?.core?.blocks === coreTip);
  const platformHost = hosts.find((h) => (live(h)?.tenderdash?.height || 0) === platformTip && live(h)?.tenderdash?.blockTime);

  const building = ['creating', 'services'].includes(network.lifecycle?.status);
  // A devnet declared Core only (shared/settings.js, coreOnlyOf) has Platform and
  // its services off on purpose: neither is looked for, and a container of theirs
  // that is not running is a fact, not a fault. Core is judged as everywhere.
  const coreOnly = isCoreOnly(network);
  const rows = hosts.map((h) => {
    const d = live(h) || {};
    const reasons = [];
    let level = 'ok';
    const flag = (...fact) => { const r = reason(...fact); reasons.push(r); if (RANK[r.level] > RANK[level]) level = r.level; };
    if (h.state !== 'running') flag('note', 'stopped', `instance ${h.state}`);
    else if (h.probe?.skipped) { flag('note', 'info', 'service health not observed; EC2 state only'); }
    else if (!h.probe?.ok) flag('probe', 'unreachable', `probe failed: ${h.probe?.error || 'no result yet'}`);
    else if (!fresh(h)) flag('probe', 'unreachable', 'host observation is stale');
    else {
      const c = d.core;
      if (CORE_ROLES.has(h.role)) {
        if (!c) flag('core_rpc', 'down', (d.containers || []).some((k) => k.running) ? 'Core RPC not answering' : 'no Dash services running on host');
        else {
          if (c.chain && network.coreNetwork && !chainMatches(c.chain, network)) flag('core_chain', 'down', `Core on chain "${c.chain}"`);
          if (c.ibd) flag('core_sync', 'warn', `Core initial sync ${Math.round((c.progress || 0) * 1000) / 10}%`);
          const lag = coreTip - (c.blocks || 0);
          if (lag > t.coreLagBlocks) flag('core_lag', 'warn', `Core ${lag} blocks behind tip`);
          if (Number.isFinite(c.headers) && c.headers - c.blocks > t.coreLagBlocks) flag('core_headers', 'warn', `Core headers ${c.headers - c.blocks} ahead of validated blocks`);
          if (!c.ibd && c.chainLockTime && now / 1000 - c.chainLockTime > 1800) flag('chainlock_age', 'warn', 'ChainLock older than 30 minutes');
          if (!c.ibd && c.chainLockHeight != null && c.blocks - c.chainLockHeight > Math.max(t.coreLagBlocks, 6)) flag('chainlock_lag', 'warn', 'ChainLock is behind the Core tip');
          if ((c.dkg || []).some((v) => v.aborted)) flag('dkg', 'warn', 'DKG session aborted');
          if (c.peerDiversity?.outbound === 0 && !c.ibd) flag('peers', 'warn', 'no outbound Core peers');
          if (c.synced === false) flag('mn_sync', 'warn', 'masternode sync not finished');
          const mn = c.masternode;
          if (['validator', 'masternode'].includes(h.role)) {
            if (!mn) flag('mn_ready', 'down', 'masternode status unavailable');
            else if (mn.state !== 'READY') flag('mn_ready', 'down', `masternode ${mn.state}`);
            if (mn?.posePenalty > 0) flag('pose', 'warn', `PoSe penalty ${mn.posePenalty}`);
          }
          for (const w of c.wallets || []) {
            if (h.role === 'wallet' && /faucet/i.test(w.name) && (w.trusted ?? 0) < t.balanceWarn) flag('wallet', 'warn', `wallet ${w.name} balance ${w.trusted}`, w.name);
          }
        }
      }
      if (h.role === 'validator' && !coreOnly) {
        const td = d.tenderdash;
        if (!td) flag('platform_rpc', 'down', 'Tenderdash RPC not answering');
        else {
          if (td.catchingUp) flag('platform_sync', 'warn', 'Tenderdash catching up');
          const lag = platformTip - (td.height || 0);
          if (lag > t.platformLagBlocks) flag('platform_lag', 'warn', `Platform ${lag} blocks behind tip`);
        }
        if (d.dapi && !d.dapi.ok) flag('dapi', 'down', `DAPI getStatus failed${d.dapi.error ? `: ${d.dapi.error}` : ''}`);
        if (d.dapi?.query?.ok === false) flag('dapi_query', 'down', 'DAPI Drive epoch query failed');
        if (d.dapi?.query?.protocol != null && d.tenderdash?.protocolApp && d.dapi.query.protocol !== d.tenderdash.protocolApp) flag('protocol', 'warn', 'DAPI epoch and consensus protocol disagree');
        if (d.dapi?.chainId && d.tenderdash?.network && d.dapi.chainId !== d.tenderdash.network) flag('chain_ids', 'down', 'DAPI and consensus chain IDs disagree');
        if (d.tenderdash?.round > 5) flag('consensus_round', 'warn', `consensus round ${d.tenderdash.round}`);
        // Short-lived (about 6 day) IP certificates renew with 3 days left.
        const tlsLeft = d.dapi?.tls?.expired ? 0 : d.dapi?.tls?.trusted && d.dapi.tls.expiresAt ? Date.parse(d.dapi.tls.expiresAt) - now : null;
        if (tlsLeft !== null && tlsLeft < 36 * 3600_000) flag('tls', tlsLeft <= 0 ? 'down' : 'warn', tlsLeft <= 0 ? 'gateway certificate expired' : `gateway certificate expires in ${Math.max(1, Math.round(tlsLeft / 3600_000))} h; renewal is not succeeding`);
        if (h.dapiPublic && !h.dapiPublic.ok) flag('dapi_public', 'warn', `DAPI :443 not reachable from status host (${h.dapiPublic.error})`);
      }
      if (h.p2p && !h.p2p.ok) flag('p2p', 'warn', `P2P :${h.p2p.port} not reachable from status host (${h.p2p.error})`, h.p2p.port);
      for (const k of d.containers || []) {
        const why = `container ${k.name} ${k.state}${k.exitCode ? ` (exit ${k.exitCode})` : ''}`;
        const completed = k.oneShot === true && k.state === 'exited' && k.exitCode === 0 && k.restartPolicy === 'no' && !k.restarting;
        // Shared images can serve different jobs (migration and indexer). Only
        // a replacement of the same service can supersede a stopped service.
        const replaced = !k.oneShot && (d.containers || []).some((o) => o !== k && o.running && o.repo === k.repo && (k.service ? o.service === k.service : !o.service));
        // On a Core-only devnet only Core's own containers (Core, its miner, Tor) are expected to run.
        // They are known by their image, or by the name of their service whatever the image.
        const idle = coreOnly && !replaced && COMPONENT_OF[k.repo] !== 'core' && sidecarOf(k) !== 'Tor' && !['core', 'core_tor', 'miner'].includes(k.service);
        if (completed) flag('container', 'info', `${why}; one-shot completed successfully`, k.name);
        else if (!k.running) flag('container', replaced || idle || k.state === 'created' ? 'info' : 'down', replaced ? `${why}; superseded by a running ${k.repo} container` : idle ? `${why}; not expected to run on a Core-only devnet` : why, k.name);
        // The Tor sidecar's health check is the image's own: a fetch of a public
        // site through an exit relay, a path Core never uses. It fails for minutes
        // when the public Tor network is slow, with Tor itself fine. A fault of its
        // own, which triage gives longer to pass (server/triage.js). Not so when
        // Core started after its Tor, or when that cannot be read: Tor is then in
        // the network namespace of a Core that is gone and never recovers by itself.
        else if (k.health === 'unhealthy' && torExitOnly(k, d.containers)) flag('tor_exit', 'warn', `Tor sidecar ${k.name} unhealthy: its check through an exit relay fails`);
        else if (k.health === 'unhealthy') flag('container', 'warn', `container ${k.name} unhealthy`, k.name);
      }
      const s = d.system;
      if (s) {
        for (const disk of s.disks || []) { const p = pct(disk.used, disk.size); if (p >= t.diskWarnPercent) flag('disk', 'warn', `disk ${disk.mount} ${p}%`, disk.mount); }
        const mem = pct(s.memTotal - s.memAvailable, s.memTotal);
        if (mem >= t.memWarnPercent) flag('memory', 'warn', `memory ${mem}%`);
      }
      if (d.insight && (d.insight.syncStatus !== 'finished' || coreTip - (d.insight.blocks || 0) > t.coreLagBlocks)) flag('insight', 'warn', `Insight ${d.insight.syncStatus || 'unknown'} at ${d.insight.blocks}`);
      if (d.insight?.query?.ok === false) flag('insight_query', 'down', 'Insight block/transaction/address query failed');
      if (d.faucet?.queue?.ok === false) flag('faucet_queue', 'warn', 'legacy faucet queue unavailable');
      if (d.faucet?.queue?.queued > 0 && d.faucet.queue.oldestQueuedAt && now / 1000 - d.faucet.queue.oldestQueuedAt > 3600) flag('faucet_wait', 'warn', 'legacy faucet has requests queued over one hour');
      if (h.role === 'mixer' && d.core?.coinjoin?.enabled === true && d.core.coinjoin.running === false) flag('coinjoin', 'warn', 'CoinJoin is enabled but not running');
      for (const service of d.services || []) {
        if (service.ok === false) flag('service', 'warn', `${service.service} functional health check failed`, service.service);
        else if (service.ok == null) flag('note', 'info', `${service.service} health not observed (${service.reason || 'unavailable'})`);
        else if (service.down > 0) flag('scrapes', 'warn', `${service.service} has ${service.down} failing scrape targets`, service.service);
      }
      if (h.observation?.core?.stalledSeconds >= 1800) flag('core_progress', 'down', 'Core height unchanged through 30 minutes of continuous observation');
      if (!coreOnly && h.observation?.platform?.stalledSeconds >= 1800) flag('platform_progress', 'down', 'Platform height unchanged through 30 minutes of continuous observation');
      if (h.observation?.restarts > 0) flag('note', 'info', `${h.observation.restarts} container restart/replacement(s) since previous sample`);
      if (d.faucet?.kind === 'dash-faucet') {
        if (d.faucet.state === 'low_balance') flag('faucet_balance', 'warn', `faucet balance ${d.faucet.balance} below payout reserve`);
        else if (d.faucet.status !== 200) flag('faucet_http', 'down', `faucet /api/status HTTP ${d.faucet.status}`);
      } else if (d.faucet && d.faucet.status >= 500) flag('faucet_http', 'down', `faucet HTTP ${d.faucet.status}`);
      if (d.quorumServer) {
        if (d.quorumServer.status !== 200) flag('quorums', 'down', `quorum server /health HTTP ${d.quorumServer.status}`);
        else if (!d.quorumServer.quorums) flag('quorums', 'warn', 'quorum server lists no quorums');
      }
      if (d.explorer) {
        if (d.explorer.status !== 200) flag('explorer_api', 'down', `explorer API /status HTTP ${d.explorer.status}`);
        else if (d.explorer.indexerRestarting === true || d.explorer.indexerState === 'restarting') flag('explorer_runtime', 'down', 'explorer indexer restarting');
        else if (d.explorer.indexerRunning !== true) flag('explorer_runtime', 'down', 'explorer indexer not running');
        else if (d.explorer.indexerHealth === 'unhealthy') flag('explorer_runtime', 'down', 'explorer indexer unhealthy');
        else if (d.explorer.indexerHealth === 'starting') flag('explorer_runtime', 'warn', 'explorer indexer health check starting');
        else if (!height(d.explorer.chainHeight) || !height(d.explorer.indexedHeight)) flag('explorer_heights', 'warn', 'explorer indexing heights unavailable');
        else if (d.explorer.indexedHeight > d.explorer.chainHeight) flag('explorer_heights', 'warn', 'explorer indexed height exceeds its chain height');
        else {
          const lag = Math.max(platformTip, d.explorer.chainHeight) - d.explorer.indexedHeight;
          if (lag > t.platformLagBlocks) flag('explorer_lag', 'warn', `explorer indexer ${lag} blocks behind`);
        }
      }
      if (network.chainType === 'mainnet') {
        const m = d.mainnet || {};
        const signals = network.mainnetSignals || {};
        const chainLockAge = Number.isFinite(m.chainLockAgeSeconds) ? m.chainLockAgeSeconds : null;
        const coreStall = m.coreStall === true;
        const platformStall = m.platformStall === true;
        if (!Number.isFinite(m.chainLockHeight) || m.chainLockHeight <= 0) flag('mainnet', 'down', 'mainnet ChainLock unavailable');
        if (chainLockAge !== null && chainLockAge > 1800) flag('mainnet', 'warn', `mainnet ChainLock is ${Math.round(chainLockAge)}s old`);
        if (m.platformSyncing === true) flag('mainnet', 'warn', 'mainnet observer Platform is catching up; live chain status not yet known');
        if (m.bigBans == null) flag('mainnet', 'warn', 'mainnet PoSe census unavailable');
        if (chainLockAge === null) flag('mainnet', 'warn', 'mainnet ChainLock age unavailable');
        if (coreStall) flag('mainnet', 'down', 'mainnet Core chain stalled');
        if (platformStall) flag('mainnet', 'down', 'mainnet Platform chain stalled');
        if (!Number.isFinite(m.platformHeight) || m.platformHeight <= 0) flag('mainnet', 'down', 'mainnet Platform height unavailable');
        if (m.quorumServer?.status !== 200 || !m.quorumServer?.quorums || !m.quorumServer?.listed) flag('mainnet', 'down', `mainnet quorum list HTTP ${m.quorumServer?.status ?? 'unavailable'}`);
        const banned = m.newBans;
        const banThreshold = Number.isFinite(signals.bigBanThreshold) ? signals.bigBanThreshold : 20;
        if (banned != null && banned >= banThreshold) flag('mainnet', 'warn', `mainnet newly PoSe-banned masternodes ${banned} in one hour`);
      }
    }
    // What the console's operations pinned belongs to the deployment it made. A Core-only
    // devnet is held to the Core image its entry names (images.core, hostImages), and to nothing else.
    const imageChecks = coreOnly ? convergence(h, d, network, {}, COMPONENT_OF).filter((c) => c.component === 'core') : convergence(h, d, network, expected, COMPONENT_OF);
    if (imageChecks.some((c) => ['drift', 'missing'].includes(c.status))) flag('images', 'warn', 'running images differ from the last confirmed deployment target');
    if (imageChecks.some((c) => c.status === 'rolling')) flag('note', 'info', 'image rollout in progress');
    // A console devnet under construction is not failing: say what is happening.
    if (building && level !== 'ok' && level !== 'stopped') {
      reasons.unshift(reason('note', 'deploying', `devnet ${network.lifecycle.status}; services start as the creation operation reaches them`));
      level = 'deploying';
    }
    return { host: h, data: d, level, reasons, convergence: imageChecks };
  });

  const counts = Object.fromEntries(LEVELS.map((l) => [l, rows.filter((r) => r.level === l).length]));
  let reportStale = false;
  if (network.source === 'report') {
    const observed = Date.parse(state?.generatedAt || '');
    const window = /^([0-9]+)(s|m|h)$/.exec(network.observationWindow || '30m');
    const maxAge = network.chainType === 'mainnet' ? 180_000 : window ? Number(window[1]) * (window[2] === 'h' ? 3600_000 : window[2] === 'm' ? 60_000 : 1000) : 30 * 60_000;
    const stale = !Number.isFinite(observed) || now - observed > maxAge || observed > now + 60_000;
    reportStale = stale;
    if (stale) {
      const row = rows.find((r) => ['fullnode', 'validator'].includes(r.host.role));
      if (row) { row.level = 'unreachable'; row.reasons.push(reason('mainnet', 'unreachable', 'mainnet observer report is stale')); }
    }
  }
  const refreshedCounts = Object.fromEntries(LEVELS.map((l) => [l, rows.filter((r) => r.level === l).length]));
  Object.assign(counts, refreshedCounts);
  const versions = {};
  for (const r of rows) for (const k of r.data.containers || []) {
    const component = COMPONENT_OF[k.repo];
    if (!component) continue;
    const v = versionOf(component, k, r.data, tags);
    versions[component] ??= {};
    versions[component][v] = (versions[component][v] || 0) + 1;
  }
  const tipData = live(tipHost) || {};
  const validatorRows = rows.filter((r) => r.host.role === 'validator');
  const summary = {
    core: coreTip ? { height: coreTip, blockTime: tipData.core?.blockTime ? tipData.core.blockTime * 1000 : null, chainLock: Math.max(0, ...rows.map((r) => r.data.core?.chainLockHeight || 0)) || null, difficulty: tipData.core?.difficulty, protocol: tipData.core?.protocol, chain: tipData.core?.chain } : null,
    platform: platformTip ? { height: platformTip, blockTime: platformHost ? Date.parse(live(platformHost).tenderdash.blockTime) : null, chainId: rows.map((r) => r.data.tenderdash?.network).find(Boolean) || null, protocol: validatorRows.map((r) => r.data.tenderdash?.protocolApp).find(Boolean) || null, validatorSet: validatorRows.map((r) => r.data.tenderdash?.validatorSetSize).find(Boolean) || null } : null,
    counts, versions,
    masternodes: {
      ready: rows.filter((r) => r.data.core?.masternode?.state === 'READY').length,
      total: rows.filter((r) => ['validator', 'masternode'].includes(r.host.role) && r.host.state === 'running').length,
      pose: rows.filter((r) => r.data.core?.masternode?.posePenalty > 0).length,
    },
    dapi: { ok: validatorRows.filter((r) => r.data.dapi?.ok).length, total: coreOnly ? 0 : validatorRows.filter((r) => r.host.state === 'running').length },
  };
  if (network.chainType !== 'mainnet') summary.monitoring = monitoringSummary(rows, coreOnly ? [] : state?.endpoints || [], now);
  const mainnetRow = rows.find((r) => ['fullnode', 'validator'].includes(r.host.role) && r.data.mainnet);
  if (network.chainType === 'mainnet' && mainnetRow) {
    const m = mainnetRow.data.mainnet || {};
    summary.mainnet = {
      chainLock: m.chainLockHeight ?? null,
      chainLockAgeSeconds: m.chainLockAgeSeconds ?? null,
      platformHeight: m.platformHeight ?? mainnetRow.data.tenderdash?.height ?? null,
      bigBans: m.bigBans ?? m.quorumServer?.banned ?? null,
      quorumCount: m.quorumServer?.quorums ?? null,
      coreStall: m.coreStall ?? null,
      platformStall: m.platformStall ?? null,
      platformSyncing: m.platformSyncing ?? null, newBans: m.newBans ?? null,
    };
  }
  // A state written before the declaration may still list the service names: they are not judged.
  const endpoints = coreOnly ? [] : liveServiceEndpoints(state?.endpoints, now);
  const endpointFailure = endpoints.some((e) => e.ok === false);
  const seedChains = summary.monitoring?.dapi.seedChains || [];
  const seedMismatch = seedChains.length > 1 || summary.monitoring?.dapi.seedHeightSpread > t.platformLagBlocks;
  const level = rows.reduce((a, r) => (r.host.duplicate || r.host.role === 'vpn' ? a : RANK[r.level] > RANK[a] ? r.level : a), 'ok');
  return { level: reportStale ? 'unreachable' : building ? 'deploying' : (endpointFailure || seedMismatch) && RANK[level] < RANK.warn ? 'warn' : level === 'stopped' ? 'ok' : level, rows, summary, tags, endpoints, generatedAt: state?.generatedAt || null, ageSeconds: state?.generatedAt ? Math.round((now - Date.parse(state.generatedAt)) / 1000) : null };
}

// Only a console devnet can be declared Core only, and only by its registry entry (devnetEntry).
export const isCoreOnly = (network) => network?.kind === 'dashnet' && !!coreOnlyOf(network);

function chainMatches(chain, network) {
  if (network.chainType === 'devnet') return chain === network.coreNetwork || chain === 'devnet';
  return chain === network.coreNetwork;
}

// Projection. Public: facts useful to infra engineers, without instance IDs,
// private addresses, raw probe errors or (unless enabled) wallet balances.
export function projectNetwork(network, evaluation, state, operator) {
  const hosts = evaluation.rows.map(({ host: h, data: d, level, reasons, convergence: imageChecks }) => {
    const c = d.core || {}, td = d.tenderdash || {}, s = d.system || {};
    const row = {
      name: h.name, role: h.role, level, reasons: reasons.map((r) => ({ level: r.level, text: operator ? r.text : publicReason(r.text, network) })),
      publicIp: h.publicIp, instanceType: h.instanceType, arch: h.arch, state: h.state, az: h.az, duplicate: !!h.duplicate,
      probedAt: h.probe?.at || null, probeMs: h.probe?.ms ?? null,
      convergence: imageChecks, observation: h.observation ? { ...h.observation, samples: undefined } : null, services: d.services || [],
      core: d.core ? { height: c.blocks, headers: c.headers, chainLock: c.chainLockHeight, version: c.subversion, protocol: c.protocol, peers: c.connections, peersIn: c.connectionsIn, ibd: c.ibd, synced: c.synced, sizeOnDisk: c.sizeOnDisk, mempool: c.mempool, bestBlock: c.bestBlockHash, blockTime: c.blockTime, rpcLatencyMs: c.rpcLatencyMs, peerDiversity: c.peerDiversity, dkg: c.dkg, quorums: c.quorums, coinjoin: c.coinjoin, mining: c.mining, payouts: c.payouts } : null,
      masternode: c.masternode ? { state: c.masternode.state, type: c.masternode.type, proTxHash: c.masternode.proTxHash, pose: c.masternode.posePenalty, lastPaid: c.masternode.lastPaidHeight, registered: c.masternode.registeredHeight, service: c.masternode.service } : null,
      platform: d.tenderdash ? { height: td.height, blockTime: td.blockTime, peers: td.peers, catchingUp: td.catchingUp, network: td.network, protocol: td.protocolApp, version: td.version, votingPower: td.votingPower, inValidatorSet: td.inValidatorSet, nodeId: td.nodeId, proposer: td.proposer, round: td.round, commitRound: td.commitRound, thresholdSigned: td.thresholdSigned } : null,
      dapi: d.dapi ? { ok: d.dapi.ok, query: d.dapi.query, latencyMs: d.dapi.latencyMs, height: d.dapi.height, dapiVersion: d.dapi.dapiVersion, driveVersion: d.dapi.driveVersion, tls: d.dapi.tls || null, error: operator ? d.dapi.error : undefined } : null,
      insight: d.insight || null, faucet: d.faucet ? (operator || network.showBalances ? d.faucet : { ...d.faucet, balance: undefined, utxos: undefined }) : null, quorumServer: d.quorumServer || null, explorer: d.explorer ? { ...d.explorer, indexerId: operator ? d.explorer.indexerId : undefined } : null,
      wallets: c.wallets && (network.showBalances || operator) ? c.wallets.filter((w) => w.name).map((w) => ({ name: w.name, trusted: w.trusted, pending: w.pending, immature: w.immature, coinjoin: w.coinjoin })) : c.wallets ? { count: c.wallets.filter((w) => w.name).length } : null,
      system: d.system ? { load: s.load, cpus: s.cpus, memPercent: pct(s.memTotal - s.memAvailable, s.memTotal), memTotal: s.memTotal, swapPercent: s.swapTotal ? pct(s.swapTotal - s.swapFree, s.swapTotal) : null, disks: (s.disks || []).map((x) => ({ mount: x.mount, percent: pct(x.used, x.size), size: x.size, avail: x.avail })), uptime: s.uptime, os: s.os, kernel: s.kernel } : null,
      containers: (d.containers || []).map((k) => ({ name: k.name, component: COMPONENT_OF[k.repo] || null, sidecar: sidecarOf(k), image: k.image, version: COMPONENT_OF[k.repo] ? versionOf(COMPONENT_OF[k.repo], k, d, evaluation.tags) : tagOf(k.image), digest: k.digest, state: k.state, running: k.running, restarting: k.restarting, service: k.service, restartPolicy: k.restartPolicy, oneShot: k.oneShot, exitCode: k.exitCode, restarts: k.restarts, startedAt: k.startedAt, health: k.health })),
      p2p: h.p2p ? { port: h.p2p.port, ok: h.p2p.ok, ms: h.p2p.ms } : null,
      dapiPublic: h.dapiPublic ? { ok: h.dapiPublic.ok, ms: h.dapiPublic.ms } : null,
      mainnet: d.mainnet ? {
        chainLockHeight: d.mainnet.chainLockHeight, chainLockAgeSeconds: d.mainnet.chainLockAgeSeconds,
        platformHeight: d.mainnet.platformHeight, bigBans: d.mainnet.bigBans,
        coreStall: d.mainnet.coreStall ?? null, platformStall: d.mainnet.platformStall ?? null,
        platformSyncing: d.mainnet.platformSyncing ?? null, newBans: d.mainnet.newBans ?? null,
        quorumServer: d.mainnet.quorumServer || null,
      } : null,
    };
    if (operator) Object.assign(row, { instanceId: h.instanceId, privateIp: h.privateIp, nameTag: h.nameTag, keyName: h.keyName, launchTime: h.launchTime, tagged: h.tagged, probeError: h.probe?.error || null, probeErrors: d.errors || [], lastGood: h.lastGood ? { at: h.lastGood.at } : null });
    return row;
  });
  return {
    name: network.name, displayName: network.displayName, description: network.description || '', chainType: network.chainType, coreNetwork: network.coreNetwork,
    public: network.public, deployable: network.deployable, kind: network.kind || 'managed', coreOnly: isCoreOnly(network) ? coreOnlyOf(network) : null, upgradeScopes: network.upgradeScopes || null, images: network.images || null, dashmate: !!network.dashmate, lifecycle: network.lifecycle || null, observationWindow: network.observationWindow, operationTimeout: network.operationTimeout, level: evaluation.level, generatedAt: evaluation.generatedAt, ageSeconds: evaluation.ageSeconds,
    pollSeconds: state?.pollSeconds || null, discovery: state?.discovery ? { at: state.discovery.at, error: operator ? state.discovery.error : state.discovery.error ? 'discovery failed' : null } : null,
    summary: evaluation.summary, endpoints: (evaluation.endpoints ?? state?.endpoints ?? []).map((e) => ({ label: e.label, kind: e.kind, url: e.url, status: e.status, ok: e.ok, ms: e.ms, error: e.error, height: e.height, version: e.version, chainId: e.chainId, state: e.state })),
    hosts, journal: operator ? state?.journal || null : undefined,
  };
}

function publicReason(text, network) {
  if (text.startsWith('probe failed')) return 'host not reachable by status agent';
  if (!network.showBalances && /balance/i.test(text)) return /faucet/i.test(text) ? 'faucet balance below threshold' : 'wallet balance below threshold';
  return text.replace(/: .*$/, '');
}
