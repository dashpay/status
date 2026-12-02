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
import { GROUP, REGION, inRange, is, knowsInstances, knowsOurs, ourAddresses, outsideAddress, probePeer, validNeverBlock } from '../shared/egress.js';
import { classify, networkOfName } from './discover.js';

export const HOUR_MS = 3600_000;
// A report at most this often: the metric is hourly, and it is asked for whole.
export const EVERY_MS = 30 * 60_000;
// After a report in which something could not be read, the next one is tried this soon.
export const RETRY_MS = 5 * 60_000;
// An hour counts once it has been over this long: CloudWatch is still filling in the last minutes of an hour that has just ended.
export const SETTLE_MS = 15 * 60_000;
// What is asked of CloudWatch: the 15 days before the last complete hour. Day 0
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
// And one that was far above is only "above" again below one of these.
export const HIGH_CLEAR = Object.freeze({ ratio: 3.25, excessBytes: 80e9 });
// Instances named for a group, by how far each is above its own median.
export const TOP_INSTANCES = 8;
// Hourly totals kept in the report for the page.
export const HOURLY_KEPT = 72;
// Metrics per GetMetricData call (the API's limit).
export const QUERIES_PER_CALL = 500;
// A peer the probe saw longer ago than this is not in the report.
export const PEER_MAX_AGE_MS = 30 * 60_000;
// A host counts for a peer when, on that host alone, this much was sent to it
// over its connections as they stand, at this average rate. One host's numbers
// never stand in for another's.
export const COUNTING_HOST = Object.freeze({ sentBytes: 268435456, bytesPerSecond: 100_000 });
// A candidate: at least this many counting hosts of one network at once, each
// of which carried its part of this much: three times what the third-largest
// of them sent must reach it (about 670 MB on each of three hosts).
export const CANDIDATE = Object.freeze({ hosts: 3, sentBytes: 2e9 });
// A recent hour is read when at least this share of the instances that were
// running in it have a datapoint for it (nine in ten).
export const READ_OF = Object.freeze({ atLeast: 9, all: 10 });
// What one host can add to a sum that is shown: one absurd reading does not fill a page.
export const HOST_CAP = Object.freeze({ sentBytes: 1e13, bytesPerSecond: 1e9 });
export const PEERS_PER_NETWORK = 20;
// The first report of a process waits this long, at most, for the first inventory scan of that process.
export const FIRST_SCAN_WAIT_MS = 5 * 60_000;

const HOURS = WINDOW_DAYS * 24;
const iso = (ms) => new Date(ms).toISOString();
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(object) : []);
const sum = (values) => values.reduce((a, b) => a + b, 0);
const median = (values) => { const s = [...values].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const raised = (state) => state === 'above' || state === 'high';

// Which network an instance belongs to, as discovery tells it (agent/discover.js):
// its network tag (`dashnet:network`, else the tag the settings name), else a
// `dn-<network>-…` name. `tags` are the configured networks' tags, which also
// name a host whose role discovery does not know. Anything else is `other`.
export function networkOf(instance, tags = [], tagKey = 'DashNetwork') {
  const t = object(instance?.tags) ? instance.tags : {};
  const known = tags.filter((x) => typeof x === 'string' && x).sort((a, b) => b.length - a.length);
  const named = typeof t.Name === 'string' ? known.find((tag) => classify(tag, t.Name)) || networkOfName(t.Name) : null;
  const network = t['dashnet:network'] || t[tagKey] || named;
  return is(GROUP, network) ? network : 'other';
}

// Who is taking the bytes. `observations` are the probe's bulk peers per host:
// [{ network, group, host, instanceId, at, peers }]. One entry per network and
// address: candidates first, then the largest.
//
// `candidate` means: monitoring measured this address taking bulk data from
// several of our nodes at once. It is an IPv4 address of the public internet,
// not one of ours (by a whole inventory no older than half an hour, and by the
// never-block list of the settings), and at least three hosts each measured it
// for themselves (COUNTING_HOST, CANDIDATE). Only a candidate may ever be
// offered for blocking, and a candidate is a measurement, not a verdict.
export function egressPeers({ observations = [], inventory = null, now, neverBlock = [] }) {
  const ours = ourAddresses(inventory), known = knowsOurs(inventory, now), seen = new Map();
  // Where each host is: a network in two regions is two groups, and each is compared with what its own hosts measured.
  const regionOf = new Map(list(inventory?.instances).filter((i) => typeof i.id === 'string' && is(REGION, i.region)).map((i) => [i.id, i.region]));
  // A never-block list that cannot be read protects everything.
  let never = null;
  try { never = validNeverBlock(neverBlock); } catch { /* no candidates */ }
  for (const o of list(observations)) {
    const at = Date.parse(o.at);
    if (!is(GROUP, o.network) || !Number.isFinite(at) || now - at > PEER_MAX_AGE_MS || at > now + 60_000) continue;
    const host = String(o.instanceId || o.host);
    for (const p of list(o.peers).map(probePeer).filter(Boolean)) {
      const key = `${o.network}\n${p.address}`;
      const e = seen.get(key) || { network: o.network, group: is(GROUP, o.group) ? o.group : o.network, address: p.address, client: p.client, largest: -1, hosts: new Map(), inbound: false, at: 0 };
      // Several connections from one address may name different clients: the largest one's is kept.
      if (p.sentBytes > e.largest) Object.assign(e, { largest: p.sentBytes, client: p.client });
      const h = e.hosts.get(host) || { sentBytes: 0, blockBytes: 0, bytesPerSecond: 0, region: regionOf.get(o.instanceId) || null };
      h.sentBytes += p.sentBytes; h.blockBytes += p.blockBytes; h.bytesPerSecond += p.seconds > 0 ? p.sentBytes / p.seconds : 0;
      e.hosts.set(host, h);
      e.inbound ||= p.inbound; e.at = Math.max(e.at, at);
      seen.set(key, e);
    }
  }
  const peers = [...seen.values()].map((e) => {
    const hosts = [...e.hosts.values()].map((h) => ({ region: h.region, sentBytes: Math.min(h.sentBytes, HOST_CAP.sentBytes), blockBytes: Math.min(h.blockBytes, h.sentBytes, HOST_CAP.sentBytes), bytesPerSecond: Math.min(h.bytesPerSecond, HOST_CAP.bytesPerSecond) }));
    const counting = hosts.filter((h) => h.sentBytes >= COUNTING_HOST.sentBytes && h.bytesPerSecond >= COUNTING_HOST.bytesPerSecond);
    // What its counting hosts measured, region by region: how many, what they have sent it, and at what rate. A host the inventory
    // does not place is in no region.
    const regions = [...new Set(counting.map((h) => h.region).filter(Boolean))].sort().map((region) => {
      const here = counting.filter((h) => h.region === region);
      return { region, countingHosts: here.length, sentBytes: sum(here.map((h) => h.sentBytes)), bytesPerSecond: Math.round(sum(here.map((h) => h.bytesPerSecond))) };
    });
    return { network: e.network, group: e.group, address: e.address, client: e.client, hosts: hosts.length, countingHosts: counting.length, sentBytes: sum(hosts.map((h) => h.sentBytes)), blockBytes: sum(hosts.map((h) => h.blockBytes)),
      bytesPerSecond: Math.round(sum(hosts.map((h) => h.bytesPerSecond))), regions, inbound: e.inbound, at: iso(e.at),
      candidate: known && never !== null && isIP(e.address) === 4 && !ours.has(e.address) && outsideAddress(e.address) && !never.some((range) => inRange(e.address, range))
        // Three hosts each carried their share: three times what the third-largest of them sent is the 2 GB, so no one host can supply it.
        && counting.length >= CANDIDATE.hosts && CANDIDATE.hosts * counting.map((h) => h.sentBytes).sort((a, b) => b - a)[CANDIDATE.hosts - 1] >= CANDIDATE.sentBytes };
  // A candidate is never cut from the report by larger peers that are none.
  }).sort((a, b) => a.network.localeCompare(b.network) || Number(b.candidate) - Number(a.candidate) || b.sentBytes - a.sentBytes || a.address.localeCompare(b.address));
  const kept = new Map();
  return peers.filter((p) => { const n = (kept.get(p.network) || 0) + 1; kept.set(p.network, n); return n <= PEERS_PER_NETWORK; });
}

// The report, from what was collected. Pure: no clock, no network.
//   instances  the inventory's instances that were asked about
//   series     { <instance id>: [[<ms>, <bytes sent in the hour beginning then>], …] }
//   regions    the regions asked; errors: those of them that did not answer
//   previous   the report before this one (for the states and `since`)
export function egressReport({ instances = [], series = {}, now, previous = null, tags = [], tagKey = 'DashNetwork', regions = [], errors = [], inventory = null, observations = [], neverBlock = [] }) {
  // Only complete hours count, and an hour is complete a quarter of an hour after it ended.
  const end = Math.floor((now - SETTLE_MS) / HOUR_MS) * HOUR_MS, start = end - HOURS * HOUR_MS, at = iso(now);
  const failed = new Set(errors.map((e) => e.region)), listed = knowsInstances(inventory, now), unread = [];
  // An hour with no datapoint is 0. `first`: the hour of the earliest datapoint. `seen`: the hours that have one.
  const hourly = (points) => {
    const hours = new Array(HOURS).fill(0), seen = new Set(); let first = null;
    for (const [t, v] of Array.isArray(points) ? points : []) {
      const i = Math.floor((t - start) / HOUR_MS);
      if (!Number.isInteger(i) || i < 0 || i >= HOURS || typeof v !== 'number' || !(v >= 0)) continue;
      hours[i] += v; seen.add(i); if (first === null || i < first) first = i;
    }
    return { hours, first, seen };
  };
  // 24-hour blocks counted back from the last complete hour, oldest first: [14] is day 0.
  const days = (hours) => Array.from({ length: WINDOW_DAYS }, (_, d) => sum(hours.slice(d * 24, d * 24 + 24)));
  const recent = (hours) => sum(hours.slice(-RECENT_HOURS));
  const groups = new Map();
  for (const i of list(instances)) {
    if (failed.has(i.region) || !regions.includes(i.region)) continue;
    const group = networkOf(i, tags, tagKey), key = `${i.region}/${group}`;
    if (!groups.has(key)) groups.set(key, { region: i.region, group, members: [] });
    groups.get(key).members.push({ id: i.id, name: String(i.tags?.Name || '').replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 64) || null, running: i.state === 'running', launched: Date.parse(i.launchTime), ...hourly(series[i.id]) });
  }
  const before = new Map([...list(previous?.remembered), ...list(previous?.groups).map((g) => ({ ...g, key: `${g.region}/${g.group}` }))].filter((g) => typeof g.key === 'string').map((g) => [g.key, g]));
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
    // A recent hour for which fewer than nine in ten of the instances that were running (and
    // launched by then) have a datapoint was not measured: datapoints still arriving for some of a
    // group are not a fall. The group is not judged on it (null), and the report says so.
    // A group that was raised is held to more before it is let down: see below.
    // [have, due] for each recent hour: of the instances due a datapoint, how many have one.
    const read = Array.from({ length: RECENT_HOURS }, (_, k) => HOURS - RECENT_HOURS + k).map((h) => {
      const due = g.members.filter((m) => m.running && !(m.launched > start + h * HOUR_MS));
      return [due.filter((m) => m.seen.has(h)).length, due.length];
    });
    const notJudged = () => { unread.push({ region: g.region, scope: 'cloudwatch:GetMetricData', error: 'IncompleteData', group: g.group }); return null; };
    if (read.some(([have, due]) => have * READ_OF.all < due * READ_OF.atLeast)) return notJudged();
    const expected = baseline * RECENT_HOURS / 24, excess = base.recent6hBytes - expected;
    // Without a division: a baseline of nothing has no ratio, and anything is above it.
    const meets = (t) => (expected > 0 ? base.recent6hBytes >= t.ratio * expected : base.recent6hBytes > 0) && excess >= t.excessBytes;
    const under = (t) => (expected > 0 && base.recent6hBytes < t.ratio * expected) || excess < t.excessBytes;
    const prior = before.get(key), was = raised(prior?.state);
    const state = meets(HIGH) || (prior?.state === 'high' && !under(HIGH_CLEAR)) ? 'high' : meets(ABOVE) || (was && !under(CLEAR)) ? 'above' : 'normal';
    // A rise seen in nine tenths of the data is a rise. A fall is not: the one instance whose hours
    // have not arrived may be the one that sends the most. A group that was raised goes down
    // (to normal, or from far above to above) only when every instance due has every recent hour.
    if (was && (state === 'normal' || (prior.state === 'high' && state === 'above')) && read.some(([have, due]) => have < due)) return notJudged();
    // Each instance against its own median of the same days: one that is new has none, and all it sends is above it.
    const top = g.members.map((m) => {
      const own = days(m.hours), expects = median(counted.map((d) => own[d])) * RECENT_HOURS / 24;
      return { id: m.id, name: m.name, recent6hBytes: Math.round(recent(m.hours)), expected6hBytes: Math.round(expects) };
    }).filter((m) => m.recent6hBytes > m.expected6hBytes).sort((a, b) => (b.recent6hBytes - b.expected6hBytes) - (a.recent6hBytes - a.expected6hBytes) || a.id.localeCompare(b.id)).slice(0, TOP_INSTANCES);
    return { ...base, baselinePerDayBytes: Math.round(baseline), expected6hBytes: Math.round(expected), ratio: expected > 0 ? Math.round(base.recent6hBytes / expected * 100) / 100 : null,
      excessBytes: Math.round(excess) || 0, state, since: raised(state) ? (was && prior.since) || at : null, top };
  }).filter(Boolean);
  // What this report cannot speak for, from the one before: a group that was
  // above stays known as that, with its date, so that the next report that can
  // measure it does not start again from "normal". Forgotten only when the group
  // is in this report, or when a whole, current instance listing and a region
  // that answered say there is no such group to measure.
  const judged = new Set(out.map((g) => `${g.region}/${g.group}`)), gapped = new Set(unread.map((e) => `${e.region}/${e.group}`));
  const remembered = [...before.values()].filter((g) => raised(g.state) && is(GROUP, String(g.key).split('/')[1]) && !judged.has(g.key)
    && !(listed && !failed.has(g.region) && !gapped.has(g.key))).map((g) => ({ key: g.key, region: g.region, state: g.state, since: g.since || null }));
  return { at, windowEndsAt: iso(end), regions: [...regions].sort(), inventory: { at: inventory?.at || null, complete: listed }, errors: [...errors, ...unread], groups: out,
    peers: egressPeers({ observations, inventory, now, neverBlock }), remembered };
}

export function createAwsEgress({ dataDir, peersDir = null, tags = () => [], tagKey = () => 'DashNetwork', neverBlock = () => [], clock = Date.now, cloudwatch = (region) => new CloudWatchClient({ region }), log = () => {} }) {
  const path = join(dataDir, 'aws', 'egress.json'), started = clock();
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
    // The first report of a process is made from a scan of that process, not from what an earlier one left behind.
    if (Date.parse(inventory.at) < started && clock() - started < FIRST_SCAN_WAIT_MS) return;
    running = true; last = clock();
    const previous = readJSON(path);
    const remembered = () => [...list(previous?.remembered), ...list(previous?.groups).map((g) => ({ key: `${g.region}/${g.group}`, region: g.region, state: g.state, since: g.since || null }))].filter((g) => raised(g.state));
    try {
      const now = clock(), end = Math.floor((now - SETTLE_MS) / HOUR_MS) * HOUR_MS;
      // A stopped instance is asked about too: what it sent last week is part of its group's baseline.
      const asked = list(inventory.instances).filter((i) => typeof i.id === 'string' && typeof i.region === 'string' && !['terminated', 'shutting-down'].includes(i.state));
      const regions = [...new Set(asked.filter((i) => i.state === 'running').map((i) => i.region))].sort();
      const series = {}, errors = [];
      for (let offset = 0; offset < regions.length; offset += 4) await Promise.all(regions.slice(offset, offset + 4).map(async (region) => {
        try {
          const client = cloudwatch(region), ids = asked.filter((i) => i.region === region).map((i) => i.id), complete = {};
          for (let n = 0; n < ids.length; n += QUERIES_PER_CALL) {
            const batch = ids.slice(n, n + QUERIES_PER_CALL), status = {}; let token;
            do {
              const r = await client.send(new GetMetricDataCommand({ StartTime: new Date(end - HOURS * HOUR_MS), EndTime: new Date(end), ScanBy: 'TimestampAscending', NextToken: token,
                MetricDataQueries: batch.map((id, k) => ({ Id: `m${k}`, ReturnData: true, MetricStat: { Metric: { Namespace: 'AWS/EC2', MetricName: 'NetworkOut', Dimensions: [{ Name: 'InstanceId', Value: id }] }, Period: 3600, Stat: 'Sum' } })) }),
              { abortSignal: AbortSignal.timeout(30_000) });
              for (const m of r.MetricDataResults || []) {
                const id = batch[Number(String(m.Id).slice(1))];
                if (!id) continue;
                if (['InternalError', 'Forbidden'].includes(m.StatusCode)) throw Object.assign(new Error('metric not returned'), { name: m.StatusCode });
                status[id] = m.StatusCode;
                (complete[id] ||= []).push(...(m.Timestamps || []).map((t, j) => [new Date(t).getTime(), m.Values?.[j]]));
              }
              token = r.NextToken;
            } while (token);
            // A query that was never answered, or only in part with no more pages to come, is not a quiet instance.
            if (batch.some((id) => status[id] !== 'Complete')) throw Object.assign(new Error('metric not returned whole'), { name: 'IncompleteData' });
          }
          // Publish nothing of a region from incomplete pagination or a failed read.
          Object.assign(series, complete);
        } catch (e) { errors.push({ region, scope: 'cloudwatch:GetMetricData', error: e.name || 'collection failed' }); }
      }));
      const report = egressReport({ instances: asked, series, now, previous, tags: tags(), tagKey: tagKey(), regions, errors, inventory, observations: observations(), neverBlock: neverBlock() });
      report.at = iso(clock());
      writeAtomic(path, JSON.stringify(report), 0o600);
      if (report.errors.length) last = clock() - EVERY_MS + RETRY_MS;
      log(`aws egress: ${report.groups.length} groups, ${report.groups.filter((g) => raised(g.state)).length} above baseline, ${report.peers.filter((p) => p.candidate).length} candidate peers, ${report.errors.length} collection errors`);
    } catch (e) {
      // A report that could not be made says so: a collector that fails without a word would look like a quiet week.
      try { writeAtomic(path, JSON.stringify({ at: iso(clock()), windowEndsAt: null, regions: [], inventory: { at: inventory.at || null, complete: false }, errors: [{ region: 'account', scope: 'egress', error: e.name || 'collection failed' }], groups: [], peers: [], remembered: remembered() }), 0o600); } catch { /* the log below still says it */ }
      last = clock() - EVERY_MS + RETRY_MS;
      throw e;
    } finally { running = false; }
  }
  return { tick };
}
