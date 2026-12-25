// Probes every discovered host on a fixed cadence and writes one state file per
// network. Each host result carries its own timestamp and the exact error when
// a source could not be read.
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { join } from 'node:path';
import { observe } from './trends.js';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { probePeer } from '../shared/egress.js';

const PROBE = readFileSync(new URL('./probe.py', import.meta.url), 'utf8');

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export function tcpCheck(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = tcpConnect({ host, port, timeout: timeoutMs });
    const done = (ok, error) => { socket.destroy(); resolve({ port, ok, ms: Date.now() - start, error }); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false, 'timeout'));
    socket.once('error', (e) => done(false, e.code || e.message));
  });
}

export async function httpCheck(url, timeoutMs = 8000) {
  const start = Date.now();
  try {
    const r = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await r.body?.cancel();
    return { url, status: r.status, ok: r.status >= 200 && r.status < 400, ms: Date.now() - start };
  } catch (e) {
    return { url, status: null, ok: false, ms: Date.now() - start, error: e.cause?.code || e.name || e.message };
  }
}

// Public port of the dashmate gateway (DAPI), e.g. "0.0.0.0:1443->10000/tcp".
export function gatewayPublicPort(data) {
  const gw = (data?.containers || []).find((c) => c.repo === 'dashpay/envoy' && c.running);
  if (gw?.network === 'host') return 1443; // dash-network-go gateway
  for (const p of gw?.ports || []) {
    const m = /^(0\.0\.0\.0|):(\d+)->(10000|443)\/tcp$/.exec(p);
    if (m) return Number(m[2]);
  }
  return null;
}

function protobuf(buf) {
  const fields = {};
  let i = 0;
  const varint = () => {
    let shift = 0n, v = 0n;
    for (;;) {
      if (i >= buf.length || shift > 63n) throw new Error('truncated protobuf');
      const b = buf[i++]; v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const key = Number(varint()), n = key >> 3, wire = key & 7;
    if (wire === 0) fields[n] = varint();
    else if (wire === 2) { const len = Number(varint()); if (i + len > buf.length) throw new Error('truncated protobuf'); fields[n] = buf.subarray(i, i + len); i += len; }
    else if (wire === 1) { fields[n] = buf.subarray(i, i + 8); i += 8; }
    else if (wire === 5) { fields[n] = buf.subarray(i, i + 4); i += 4; }
    else throw new Error('protobuf wire type');
  }
  return fields;
}

// DAPI Platform.getStatus over gRPC-Web, as a browser SDK would call it.
export async function dapiCheck(url, timeoutMs = 8000) {
  const start = Date.now();
  try {
    const r = await fetch(new URL('/org.dash.platform.dapi.v0.Platform/getStatus', url), {
      method: 'POST', headers: { 'content-type': 'application/grpc-web+proto', 'x-grpc-web': '1' },
      body: Buffer.from([0, 0, 0, 0, 2, 0x0a, 0]), signal: AbortSignal.timeout(timeoutMs),
    });
    const body = Buffer.from(await r.arrayBuffer());
    if (r.status !== 200 || body.length < 5 || body[0] !== 0) return { url, status: r.status, ok: false, ms: Date.now() - start, error: r.headers.get('grpc-message') || 'no gRPC message' };
    const v0 = protobuf(protobuf(body.subarray(5, 5 + body.readUInt32BE(1)))[1]);
    const version = protobuf(v0[1] || Buffer.alloc(0)), software = protobuf(version[1] || Buffer.alloc(0));
    const chain = protobuf(v0[3] || Buffer.alloc(0)), net = protobuf(v0[4] || Buffer.alloc(0));
    return { url, status: 200, ok: true, ms: Date.now() - start, height: chain[4] != null ? Number(chain[4]) : null,
      version: software[1] ? software[1].toString() : null, chainId: net[1] ? net[1].toString() : null };
  } catch (e) {
    return { url, status: null, ok: false, ms: Date.now() - start, error: e.cause?.code || e.name || e.message };
  }
}

export async function faucetCheck(url, timeoutMs = 8000) {
  const start = Date.now();
  try {
    const r = await fetch(new URL('/api/status', url), { signal: AbortSignal.timeout(timeoutMs) });
    const v = await r.json();
    return { url, status: r.status, ok: r.ok && v.status === 'ok' && Number.isFinite(v.blockHeight ?? v.block_height),
      state: ['ok', 'low_balance'].includes(v.status) ? v.status : 'unknown', height: v.blockHeight ?? v.block_height ?? null, ms: Date.now() - start };
  } catch (e) { return { url, ok: false, status: null, ms: Date.now() - start, error: e.name }; }
}

// What one pass saw of Platform on the network's own nodes: the chain they are
// on and its tip, as the evaluator takes them (shared/evaluate.js, platformTip).
export function platformSeen(hosts) {
  const data = hosts.filter((h) => h.probe?.ok).map((h) => h.probe.data || {});
  return { chainId: data.map((d) => d.tenderdash?.network).find(Boolean) || null,
    height: Math.max(0, ...data.map((d) => d.tenderdash?.height || d.dapi?.height || 0)) };
}

// The Platform chain a network of each kind runs. A devnet names its own.
const PLATFORM_CHAINS = { testnet: /^dash-testnet-\d+$/, mainnet: /^evo1$/ };
const blockHeight = (v) => (Number.isSafeInteger(v?.block?.height) && v.block.height > 0 ? v.block.height : null);

// A Platform Explorer run as a site of its own (pshenmic/platform-explorer):
// the page at `url`, its API on api.<the same host>. Healthy when both answer,
// the API is on this network's chain, and what it has indexed is within
// `maxLag` blocks of its own node's tip and of the tip the network's nodes
// showed (`seen`, platformSeen). As with a mainnet service row, `status` is
// set only by a check that passed; a failed one says why in `error`, in the
// words the evaluator has for a devnet's explorer.
export async function explorerCheck(url, { chainType, seen = {}, maxLag = 10 } = {}, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const start = Date.now();
  const failed = (error) => ({ url, status: null, ok: false, ms: Date.now() - start, error });
  try {
    const site = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await site.body?.cancel();
    if (site.status !== 200) return failed(`explorer site HTTP ${site.status}`);
    const api = new URL('/status', url); api.hostname = `api.${api.hostname}`;
    const r = await fetchImpl(api, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    // The API answers 503 with its usual body whenever its indexer is more than
    // one block behind its node, and a busy chain keeps it there for minutes
    // (testnet, 2026-12-11: a block every 1.5 s). How far behind is too far is
    // `maxLag`, judged below, so a 503 that carries both heights is read like a
    // 200; one that does not is the failure it was.
    if (r.status !== 200 && r.status !== 503) { await r.body?.cancel(); return failed(`explorer API /status HTTP ${r.status}`); }
    const v = r.status === 503 ? await r.json().catch(() => null) : await r.json();
    if (r.status === 503 && !(blockHeight(v?.api) && blockHeight(v?.tenderdash))) return failed('explorer API /status HTTP 503');
    const chain = typeof v?.network === 'string' ? v.network.slice(0, 64) : null;
    if (!chain || PLATFORM_CHAINS[chainType]?.test(chain) === false || (seen.chainId && chain !== seen.chainId)) return failed(`explorer on chain "${chain ?? 'unknown'}"`);
    const indexed = blockHeight(v.api), tip = blockHeight(v.tenderdash);
    if (!indexed || !tip) return failed('explorer indexing heights unavailable');
    const lag = Math.max(seen.height || 0, tip) - indexed;
    if (lag > maxLag) return { ...failed(`explorer indexer ${lag} blocks behind`), height: indexed, chainId: chain };
    return { url, status: 200, ok: true, ms: Date.now() - start, height: indexed, chainId: chain,
      version: typeof v.api?.version === 'string' ? v.api.version.slice(0, 32) : null };
  } catch (e) { return failed(e.cause?.code || e.name || e.message); }
}

// The probe names the peers a node sends bulk data to (probe.py, bulkPeers).
// Their addresses are third parties': they are taken out of the probe result
// here, before it is kept, written to the state file or evaluated, and go to a
// file of the agent's own that the web process cannot read (`peersDir`). The
// state file never holds them, so no projection of it can show them.
export function takeBulkPeers(data) {
  const core = data && typeof data === 'object' ? data.core : null;
  if (!core || typeof core !== 'object' || !('bulkPeers' in core)) return [];
  const peers = (Array.isArray(core.bulkPeers) ? core.bulkPeers : []).map(probePeer).filter(Boolean).slice(0, 5);
  delete core.bulkPeers;
  return peers;
}

export function createCollector({ pool, stateDir, peersDir = null, thresholds = () => null, log = console.log }) {
  const previous = new Map();

  async function probeHost(network, host) {
    const at = new Date().toISOString(), start = Date.now();
    const result = { at, ms: 0, ok: false };
    if (host.state !== 'running' || !host.publicIp) return { ...result, skipped: host.state || 'no address' };
    if (host.role === 'vpn' && !network.observeVpn) return { ...result, skipped: 'read-only VPN observation not enabled' };
    try {
      // The remote timeout kills a stuck probe so cycles never pile up on a host.
      const raw = host.role === 'vpn'
        ? await pool.exec(host, 'sudo -n /usr/bin/python3 /usr/local/libexec/dash-status-vpn-probe.py', null, 15_000)
        : await pool.exec(host, `timeout -k 5 75 sudo -n python3 - ${host.role} ${host.publicIp}`, PROBE, 85_000);
      result.data = JSON.parse(raw.trim().split('\n').pop());
      result.bulkPeers = takeBulkPeers(result.data);
      result.ok = true;
    } catch (e) {
      result.error = e.message.slice(0, 300);
    }
    result.ms = Date.now() - start;
    return result;
  }

  async function collectNetwork(network, hosts, meta) {
    const bulk = [];
    const results = await mapLimit(hosts, 16, async (host) => {
      const { bulkPeers, ...probe } = await probeHost(network, host);
      if (probe.ok) bulk.push({ name: host.name, instanceId: host.instanceId, at: probe.at, peers: bulkPeers });
      const port = probe.data?.core?.masternode?.service?.split(':').pop();
      const p2p = host.state === 'running' && host.publicIp && ['validator', 'masternode', 'seed'].includes(host.role)
        ? await tcpCheck(host.publicIp, Number(port) || network.p2pPort) : null;
      const gatewayPort = gatewayPublicPort(probe.data || previous.get(`${network.name}/${host.instanceId}`)?.data);
      const dapiPublic = host.role === 'validator' && host.state === 'running' && host.publicIp && gatewayPort ? await tcpCheck(host.publicIp, gatewayPort) : null;
      const key = `${network.name}/${host.instanceId}`;
      // Keep the last successful data next to a failed attempt: the failure is
      // still the host's current status, the old values are labelled with their time.
      if (probe.ok) previous.set(key, probe);
      const last = probe.ok ? null : previous.get(key) || null;
      return { ...host, probe, lastGood: last ? { at: last.at, data: last.data } : null, p2p, dapiPublic };
    });
    // The explorer is held to what this pass saw on the network's own nodes.
    const explorer = (e) => explorerCheck(e.url, { chainType: network.chainType, seen: platformSeen(results), maxLag: thresholds()?.platformLagBlocks });
    const endpoints = await Promise.all((network.endpoints || []).map(async (e) => ({ label: e.label, kind: e.kind || 'http', ...(await (e.kind === 'dapi' ? dapiCheck(e.url) : e.kind === 'faucet' ? faucetCheck(e.url) : e.kind === 'explorer' ? explorer(e) : httpCheck(e.url))) })));
    observe(results, readJSON(join(stateDir, `${network.name}.json`)));
    const state = { network: network.name, generatedAt: new Date().toISOString(), ...meta, endpoints, hosts: results };
    writeAtomic(join(stateDir, `${network.name}.json`), JSON.stringify(state));
    // Who took bulk data from which host on this pass, for agent/aws-egress.js. Replaced whole: a host that was not reached says nothing.
    // The state is written and must be returned whatever becomes of this file: the caller goes on to read the journal.
    if (peersDir) try { writeAtomic(join(peersDir, `${network.name}.json`), JSON.stringify({ network: network.name, tag: network.tag || network.name, at: state.generatedAt, hosts: bulk }), 0o600); }
    catch (e) { log(`collect ${network.name}: peers not written: ${e.code || e.name}`); }
    const failed = results.filter((h) => h.probe.error).length;
    log(`collect ${network.name}: ${results.length} hosts, ${failed} unreachable, ${Math.round(results.reduce((a, h) => Math.max(a, h.probe.ms), 0) / 100) / 10}s max`);
    return state;
  }
  // The peers of a network that is no longer configured are nobody's to keep: its file goes.
  function forgetPeers(names) {
    if (!peersDir) return;
    let files = [];
    try { files = readdirSync(peersDir); } catch { return; }
    for (const f of files) if (f.endsWith('.json') && !names.includes(f.slice(0, -5))) rmSync(join(peersDir, f), { force: true });
  }
  return { collectNetwork, forgetPeers };
}
