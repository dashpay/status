// Data transfer out against its own baseline, and who is taking it. Read-only:
// CloudWatch NetworkOut per instance, summed per network and region, and the
// bulk peers the host probe saw on Dash Core's P2P port (agent/probe.py).
// Writes data/aws/egress.json for the incident sidecar and the AWS page.
//
// NetworkOut counts every byte an instance sends, to another instance of ours
// as well as to the internet: it is a measure that moves with the bill, not the
// bill. GetMetricData is charged per metric asked for ($0.01 per 1,000): one
// per instance, every half hour.
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { readdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { readJSON, writeAtomic } from '../shared/settings.js';
import { GROUP, peerAddress, probePeer } from '../shared/egress.js';
import { classify, networkOfName } from './discover.js';

export const HOUR_MS = 3600_000;
// A report at most this often: the metric is hourly, and it is asked for whole.
export const EVERY_MS = 30 * 60_000;
// After a report in which a region did not answer, the next one is tried this soon.
export const RETRY_MS = 5 * 60_000;
// What is asked of CloudWatch: the 15 days before the hour now running. Day 0
// is the last 24 complete hours, days 1 to 14 the fourteen before it.
export const WINDOW_DAYS = 15;
// A group's baseline is the median of days 1 to 14: one day of a week's rise
// does not move it, eight do.
export const BASELINE_DAYS = 14;
// Fewer days than this after the group's first datapoint: no baseline yet
// (`learning`), and nothing is raised.
export const MIN_BASELINE_DAYS = 7;
// What is compared with the baseline: the last 6 complete hours, against a
// quarter of the baseline day.
export const RECENT_HOURS = 6;
// Above its baseline: this many times what was expected, and this many bytes more.
export const ABOVE = Object.freeze({ ratio: 1.5, excessBytes: 25e9 });
// Far above (critical).
export const HIGH = Object.freeze({ ratio: 4, excessBytes: 100e9 });
// A group that was above is normal again only below one of these: a rise that
// hovers at the threshold is one rise, not one every half hour.
export const CLEAR = Object.freeze({ ratio: 1.25, excessBytes: 15e9 });
// Instances named for a group, by how far each is above its own median.
export const TOP_INSTANCES = 8;
// Hourly totals kept in the report for the page.
export const HOURLY_KEPT = 72;
// Metrics per GetMetricData call (the API's limit).
export const QUERIES_PER_CALL = 500;
// A peer the probe saw longer ago than this is not in the report.
export const PEER_MAX_AGE_MS = 30 * 60_000;
// A candidate: on at least this many hosts of one network at once, with this
// much sent to it over its connections as they stand, at this summed rate.
export const CANDIDATE = Object.freeze({ hosts: 3, sentBytes: 2e9, bytesPerSecond: 250_000 });
export const PEERS_PER_NETWORK = 20;

const HOURS = WINDOW_DAYS * 24;
const iso = (ms) => new Date(ms).toISOString();
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(object) : []);
const sum = (values) => values.reduce((a, b) => a + b, 0);
const median = (values) => { const s = [...values].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const raised = (state) => state === 'above' || state === 'high';

// Which network an instance belongs to, as discovery tells it (agent/discover.js):
// its network tag, else a `dn-<network>-…` name. `tags` are the configured
// networks' tags, which also name a host whose role discovery does not know.
// Anything else is `other`.
export function networkOf(instance, tags = []) {
  const t = object(instance?.tags) ? instance.tags : {};
  const known = tags.filter((x) => typeof x === 'string' && x).sort((a, b) => b.length - a.length);
  const named = typeof t.Name === 'string' ? known.find((tag) => classify(tag, t.Name)) || networkOfName(t.Name) : null;
  const network = t['dashnet:network'] || t.DashNetwork || named;
  return typeof network === 'string' && GROUP.test(network) ? network : 'other';
}

// An address somebody outside can hold: not loopback, private, link-local,
// carrier-grade NAT, multicast or reserved. (Documentation ranges are not told
// apart: they do not occur on the wire.)
export function outsideAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  if (isIP(address) !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  // Global unicast is 2000::/3. ::, ::1, fc00::/7, fe80::/10 and ff00::/8 are not.
  return mapped ? outsideAddress(mapped[1]) : /^[23][0-9a-f]{3}:/i.test(address);
}

// Whether the inventory can say which addresses are ours: with a listing
// missing, one of our own nodes could be taken for a stranger.
const OURS_FROM = ['ec2:DescribeRegions', 'ec2:DescribeInstances', 'ec2:DescribeAddresses', 'ec2:DescribeNatGateways'];
const knowsOurs = (inventory) => Array.isArray(inventory?.instances) && Array.isArray(inventory.addresses) && Array.isArray(inventory.natGateways)
  && Array.isArray(inventory.errors) && !inventory.errors.some((e) => OURS_FROM.includes(e?.scope));
const knowsInstances = (inventory) => Array.isArray(inventory?.errors) && !inventory.errors.some((e) => OURS_FROM.slice(0, 2).includes(e?.scope));

// Who is taking the bytes. `observations` are the probe's bulk peers per host:
// [{ network, group, host, instanceId, at, peers }]. One entry per network and
// address, largest first.
//
// `candidate` means: monitoring measured this address taking bulk data from
// several of our nodes at once. It is not one of ours, it is an address of the
// public internet, and what it holds open now meets CANDIDATE. Only a candidate
// may ever be offered for blocking, and a candidate is a measurement, not a verdict.
export function egressPeers({ observations = [], inventory = null, now }) {
  const ours = new Set([...list(inventory?.instances).flatMap((i) => [i.publicIp, i.privateIp]), ...list(inventory?.addresses).map((a) => a.publicIp),
    ...list(inventory?.natGateways).map((n) => n.publicIp)].map(peerAddress).filter(Boolean));
  const known = knowsOurs(inventory), seen = new Map();
  for (const o of list(observations)) {
    const at = Date.parse(o.at);
    if (!GROUP.test(o.network) || !Number.isFinite(at) || now - at > PEER_MAX_AGE_MS || at > now + 60_000) continue;
    for (const p of list(o.peers).map(probePeer).filter(Boolean)) {
      const key = `${o.network}\n${p.address}`;
      const e = seen.get(key) || { network: o.network, group: GROUP.test(o.group) ? o.group : o.network, address: p.address, client: p.client, largest: -1, hosts: new Set(), sentBytes: 0, blockBytes: 0, bytesPerSecond: 0, inbound: false, at: 0 };
      // Several connections from one address may name different clients: the largest one's is kept.
      if (p.sentBytes > e.largest) Object.assign(e, { largest: p.sentBytes, client: p.client });
      e.hosts.add(String(o.instanceId || o.host));
      e.sentBytes += p.sentBytes; e.blockBytes += p.blockBytes; e.bytesPerSecond += p.seconds > 0 ? p.sentBytes / p.seconds : 0;
      e.inbound ||= p.inbound; e.at = Math.max(e.at, at);
      seen.set(key, e);
    }
  }
  const peers = [...seen.values()].map((e) => {
    const peer = { network: e.network, group: e.group, address: e.address, client: e.client, hosts: e.hosts.size, sentBytes: e.sentBytes, blockBytes: e.blockBytes, bytesPerSecond: Math.round(e.bytesPerSecond), inbound: e.inbound, at: iso(e.at) };
    return { ...peer, candidate: known && !ours.has(e.address) && outsideAddress(e.address) && peer.hosts >= CANDIDATE.hosts && peer.sentBytes >= CANDIDATE.sentBytes && peer.bytesPerSecond >= CANDIDATE.bytesPerSecond };
  }).sort((a, b) => a.network.localeCompare(b.network) || b.sentBytes - a.sentBytes || a.address.localeCompare(b.address));
  const kept = new Map();
  return peers.filter((p) => { const n = (kept.get(p.network) || 0) + 1; kept.set(p.network, n); return n <= PEERS_PER_NETWORK; });
}

// The states a report cannot speak for (a region that did not answer), from the
// one before: a group that was above stays known as that, so that the next
// report that can measure it does not start again from "normal".
const remember = (previous, lost) => [...list(previous?.groups).map((g) => ({ key: `${g.region}/${g.group}`, region: g.region, state: g.state, since: g.since })), ...list(previous?.remembered)]
  .filter((g) => typeof g.key === 'string' && raised(g.state) && lost(g.region)).map((g) => ({ key: g.key, region: g.region, state: g.state, since: g.since || null }));

// The report, from what was collected. Pure: no clock, no network.
//   instances  the inventory's instances that were asked about
//   series     { <instance id>: [[<ms>, <bytes sent in the hour beginning then>], …] }
//   regions    the regions asked; errors: those of them that did not answer
//   previous   the report before this one (for the states and `since`)
export function egressReport({ instances = [], series = {}, now, previous = null, tags = [], regions = [], errors = [], inventory = null, observations = [] }) {
  // Only complete hours count: the hour now running is left out.
  const end = Math.floor(now / HOUR_MS) * HOUR_MS, start = end - HOURS * HOUR_MS, at = iso(now);
  const failed = new Set(errors.map((e) => e.region));
  // An hour with no datapoint is 0. `first`: the hour of the earliest datapoint.
  const hourly = (points) => {
    const hours = new Array(HOURS).fill(0); let first = null;
    for (const [t, v] of Array.isArray(points) ? points : []) {
      const i = Math.floor((t - start) / HOUR_MS);
      if (!Number.isInteger(i) || i < 0 || i >= HOURS || typeof v !== 'number' || !(v >= 0)) continue;
      hours[i] += v; if (first === null || i < first) first = i;
    }
    return { hours, first };
  };
  // 24-hour blocks counted back from the last complete hour, oldest first: [14] is day 0.
  const days = (hours) => Array.from({ length: WINDOW_DAYS }, (_, d) => sum(hours.slice(d * 24, d * 24 + 24)));
  const recent = (hours) => sum(hours.slice(-RECENT_HOURS));
  const groups = new Map();
  for (const i of list(instances)) {
    if (failed.has(i.region) || !regions.includes(i.region)) continue;
    const group = networkOf(i, tags), key = `${i.region}/${group}`;
    if (!groups.has(key)) groups.set(key, { region: i.region, group, members: [] });
    groups.get(key).members.push({ id: i.id, name: String(i.tags?.Name || '').replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 64) || null, ...hourly(series[i.id]) });
  }
  const before = new Map([...list(previous?.remembered), ...list(previous?.groups).map((g) => ({ ...g, key: `${g.region}/${g.group}` }))].map((g) => [g.key, g]));
  const out = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, g]) => {
    const hours = g.members.reduce((total, m) => total.map((v, h) => v + m.hours[h]), new Array(HOURS).fill(0));
    const firsts = g.members.map((m) => m.first).filter((f) => f !== null), first = firsts.length ? Math.min(...firsts) : null;
    const daily = days(hours);
    // The days of the baseline: those of days 1 to 14 that begin at or after the group's first datapoint.
    const counted = first === null ? [] : Array.from({ length: BASELINE_DAYS }, (_, d) => d).filter((d) => d * 24 >= first);
    const baseline = counted.length >= MIN_BASELINE_DAYS ? median(counted.map((d) => daily[d])) : null;
    const base = { region: g.region, group: g.group, instances: g.members.length, last24hBytes: Math.round(daily[WINDOW_DAYS - 1]), recent6hBytes: Math.round(recent(hours)),
      daily: daily.map(Math.round), hourly: hours.slice(-HOURLY_KEPT).map(Math.round) };
    if (baseline === null) return { ...base, baselinePerDayBytes: null, expected6hBytes: null, ratio: null, excessBytes: null, state: 'learning', since: null, top: [] };
    const expected = baseline * RECENT_HOURS / 24, excess = base.recent6hBytes - expected;
    // Without a division: a baseline of nothing has no ratio, and anything is above it.
    const meets = (t) => (expected > 0 ? base.recent6hBytes >= t.ratio * expected : base.recent6hBytes > 0) && excess >= t.excessBytes;
    const prior = before.get(key), was = raised(prior?.state);
    const cleared = (expected > 0 && base.recent6hBytes < CLEAR.ratio * expected) || excess < CLEAR.excessBytes;
    const state = meets(HIGH) ? 'high' : meets(ABOVE) || (was && !cleared) ? 'above' : 'normal';
    // Each instance against its own median of the same days: one that is new has none, and all it sends is above it.
    const top = g.members.map((m) => {
      const own = days(m.hours), expects = median(counted.map((d) => own[d])) * RECENT_HOURS / 24;
      return { id: m.id, name: m.name, recent6hBytes: Math.round(recent(m.hours)), expected6hBytes: Math.round(expects) };
    }).filter((m) => m.recent6hBytes > m.expected6hBytes).sort((a, b) => (b.recent6hBytes - b.expected6hBytes) - (a.recent6hBytes - a.expected6hBytes) || a.id.localeCompare(b.id)).slice(0, TOP_INSTANCES);
    return { ...base, baselinePerDayBytes: Math.round(baseline), expected6hBytes: Math.round(expected), ratio: expected > 0 ? Math.round(base.recent6hBytes / expected * 100) / 100 : null,
      excessBytes: Math.round(excess) || 0, state, since: raised(state) ? (was && prior.since) || at : null, top };
  });
  return { at, windowEndsAt: iso(end), regions: [...regions].sort(), inventory: { at: inventory?.at || null, complete: knowsInstances(inventory) }, errors, groups: out,
    peers: egressPeers({ observations, inventory, now }), remembered: remember(previous, (region) => failed.has(region)) };
}

export function createAwsEgress({ dataDir, peersDir = null, tags = () => [], clock = Date.now, cloudwatch = (region) => new CloudWatchClient({ region }), log = () => {} }) {
  const path = join(dataDir, 'aws', 'egress.json');
  let running = false, last = 0;
  // What the collector kept of each network's last probes (agent/collector.js).
  const observations = () => {
    let files = [];
    try { files = readdirSync(peersDir).filter((f) => f.endsWith('.json')).slice(0, 500); } catch { return []; }
    return files.flatMap((f) => { const o = readJSON(join(peersDir, f)); return list(o?.hosts).map((h) => ({ network: o.network, group: o.tag, host: h.name, instanceId: h.instanceId, at: h.at, peers: h.peers })); });
  };
  async function tick() {
    if (running || clock() - last < EVERY_MS) return;
    const inventory = readJSON(join(dataDir, 'aws', 'inventory.json'));
    if (!Array.isArray(inventory?.instances)) return;
    running = true; last = clock();
    const previous = readJSON(path);
    try {
      const now = clock(), end = Math.floor(now / HOUR_MS) * HOUR_MS;
      // A stopped instance is asked about too: what it sent last week is part of its group's baseline.
      const asked = list(inventory.instances).filter((i) => typeof i.id === 'string' && typeof i.region === 'string' && !['terminated', 'shutting-down'].includes(i.state));
      const regions = [...new Set(asked.filter((i) => i.state === 'running').map((i) => i.region))].sort();
      const series = {}, errors = [];
      for (let offset = 0; offset < regions.length; offset += 4) await Promise.all(regions.slice(offset, offset + 4).map(async (region) => {
        try {
          const client = cloudwatch(region), ids = asked.filter((i) => i.region === region).map((i) => i.id), complete = {};
          for (let n = 0; n < ids.length; n += QUERIES_PER_CALL) {
            const batch = ids.slice(n, n + QUERIES_PER_CALL); let token;
            do {
              const r = await client.send(new GetMetricDataCommand({ StartTime: new Date(end - HOURS * HOUR_MS), EndTime: new Date(end), ScanBy: 'TimestampAscending', NextToken: token,
                MetricDataQueries: batch.map((id, k) => ({ Id: `m${k}`, ReturnData: true, MetricStat: { Metric: { Namespace: 'AWS/EC2', MetricName: 'NetworkOut', Dimensions: [{ Name: 'InstanceId', Value: id }] }, Period: 3600, Stat: 'Sum' } })) }),
              { abortSignal: AbortSignal.timeout(30_000) });
              for (const m of r.MetricDataResults || []) {
                const id = batch[Number(String(m.Id).slice(1))];
                if (!id) continue;
                if (['InternalError', 'Forbidden'].includes(m.StatusCode)) throw Object.assign(new Error('metric not returned'), { name: m.StatusCode });
                (complete[id] ||= []).push(...(m.Timestamps || []).map((t, j) => [new Date(t).getTime(), m.Values?.[j]]));
              }
              token = r.NextToken;
            } while (token);
          }
          // Publish nothing of a region from incomplete pagination or a failed read.
          Object.assign(series, complete);
        } catch (e) { errors.push({ region, scope: 'cloudwatch:GetMetricData', error: e.name || 'collection failed' }); }
      }));
      const report = egressReport({ instances: asked, series, now, previous, tags: tags(), regions, errors, inventory, observations: observations() });
      report.at = iso(clock());
      writeAtomic(path, JSON.stringify(report), 0o600);
      if (errors.length) last = clock() - EVERY_MS + RETRY_MS;
      log(`aws egress: ${report.groups.length} groups, ${report.groups.filter((g) => raised(g.state)).length} above baseline, ${report.peers.filter((p) => p.candidate).length} candidate peers, ${errors.length} collection errors`);
    } catch (e) {
      // A report that could not be made says so: a collector that fails without a word would look like a quiet week.
      try { writeAtomic(path, JSON.stringify({ at: iso(clock()), windowEndsAt: null, regions: [], inventory: { at: inventory.at || null, complete: false }, errors: [{ region: 'account', scope: 'egress', error: e.name || 'collection failed' }], groups: [], peers: [], remembered: remember(previous, () => true) }), 0o600); } catch { /* the log below still says it */ }
      last = clock() - EVERY_MS + RETRY_MS;
      throw e;
    } finally { running = false; }
  }
  return { tick };
}
