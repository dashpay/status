// What a report on data transfer out may hold, checked wherever it changes
// hands: the probe's peer list on its way into the agent, the agent's report on
// its way into an issue and into an API answer. A peer is somebody else's
// machine: its address is a third party's, and the only words it chose itself
// (its `subver`) arrive here already reduced to a token by the probe.
import { isIP } from 'node:net';

// `name:version`, or the word `other`. Nothing a peer wrote gets past this form.
export const PEER_CLIENT = /^(?:other|[A-Za-z][A-Za-z0-9._-]{0,23}:[0-9][0-9A-Za-z.-]{0,15})$/;
export const GROUP = /^[A-Za-z0-9_.:-]{1,64}$/; // a network's tag (shared/settings.js), or `other`
export const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const INSTANCE = /^i-[0-9a-f]{8,17}$/;

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
export const amount = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(object) : []);

// An IP address as text, lower case, or null. No host names, no ports, no zones.
export const peerAddress = (v) => (typeof v === 'string' && v.length <= 45 && isIP(v) ? v.toLowerCase() : null);

// One connection as the probe reports it (agent/probe.py, bulkPeers).
export function probePeer(p) {
  const address = peerAddress(p?.address), sentBytes = count(p?.sentBytes), seconds = count(p?.seconds);
  if (!address || sentBytes === null || seconds === null) return null;
  return { address, inbound: p.inbound === true, seconds, sentBytes, blockBytes: count(p.blockBytes) ?? 0, client: typeof p.client === 'string' && PEER_CLIENT.test(p.client) ? p.client : 'other' };
}

// One peer of the report (agent/aws-egress.js, peers), or null.
export function reportPeer(p) {
  const address = peerAddress(p?.address), hosts = count(p?.hosts), sentBytes = count(p?.sentBytes), bytesPerSecond = count(p?.bytesPerSecond);
  if (!address || !GROUP.test(p.network) || hosts === null || sentBytes === null || bytesPerSecond === null) return null;
  return { network: p.network, group: GROUP.test(p.group) ? p.group : p.network, address, client: typeof p.client === 'string' && PEER_CLIENT.test(p.client) ? p.client : 'other',
    hosts, sentBytes, blockBytes: count(p.blockBytes) ?? 0, bytesPerSecond, inbound: p.inbound === true, at: time(p.at), candidate: p.candidate === true };
}

const STATES = ['normal', 'above', 'high', 'learning'];
const series = (v, size) => (Array.isArray(v) ? v.slice(-size).map((x) => count(x) ?? 0) : []);
// A group of the report through an allowlist. `full` adds what names a machine.
export function reportGroup(g, full = false) {
  if (!object(g) || !REGION.test(g.region) || !GROUP.test(g.group) || !STATES.includes(g.state)) return null;
  const out = { region: g.region, group: g.group, instances: count(g.instances) ?? 0, baselinePerDayBytes: count(g.baselinePerDayBytes), last24hBytes: count(g.last24hBytes) ?? 0,
    recent6hBytes: count(g.recent6hBytes) ?? 0, expected6hBytes: count(g.expected6hBytes), ratio: count(g.ratio), excessBytes: amount(g.excessBytes), state: g.state, since: time(g.since),
    daily: series(g.daily, 15), hourly: series(g.hourly, 72) };
  if (full) out.top = list(g.top).slice(0, 8).filter((i) => INSTANCE.test(i.id)).map((i) => ({ id: i.id, name: typeof i.name === 'string' && GROUP.test(i.name) ? i.name : null,
    recent6hBytes: count(i.recent6hBytes) ?? 0, expected6hBytes: count(i.expected6hBytes) ?? 0 }));
  return out;
}
export const reportGroups = (report, full = false) => list(report?.groups).map((g) => reportGroup(g, full)).filter(Boolean);
export const reportPeers = (report) => list(report?.peers).map(reportPeer).filter(Boolean);
// Which region did not answer which call, and the name of the error: a name, never a message.
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
export const reportErrors = (report) => list(report?.errors).filter((e) => (REGION.test(e.region) || e.region === 'account') && NAME.test(e.scope))
  .map((e) => ({ region: e.region, scope: e.scope, error: NAME.test(e.error) ? e.error : 'collection failed' }));
