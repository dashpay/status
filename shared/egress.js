// What a report on data transfer out may hold, checked wherever it changes
// hands: the probe's peer list on its way into the agent, the agent's report on
// its way into an issue and into an API answer. A peer is somebody else's
// machine: its address is a third party's, and nothing it chose itself gets
// past this file. Its client name is one of a fixed list or the word `other`.
import { isIP } from 'node:net';

// The clients that are named: what a peer says it is (`subver`), with spaces
// taken out and in lower case, and how it is written here. Anything else is
// `other`. agent/probe.py holds the same list, and a test compares the two.
export const PEER_CLIENTS = Object.freeze({ dashcore: 'DashCore', opentxs: 'opentxs', 'dash-spv': 'dash-spv', 'rust-dash-spv': 'rust-dash-spv', rdashd: 'rdashd', 'dash-p2p': 'dash-p2p',
  bitcore: 'bitcore', dashj: 'dashj', 'dash-seeder': 'dash-seeder' });
// `<client>:<version>`, the version digits and dots only, or the word `other`.
export const PEER_CLIENT = new RegExp(`^(?:other|(?:${Object.values(PEER_CLIENTS).join('|')}):\\d{1,4}(?:\\.\\d{1,4}){0,3})$`);
export const GROUP = /^[A-Za-z0-9_.:-]{1,64}$/; // a network's tag (shared/settings.js), or `other`
export const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const INSTANCE = /^i-[0-9a-f]{8,17}$/, NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
// A form is asked of text only: `/x/.test(undefined)` asks it of the word "undefined".
export const is = (form, v) => typeof v === 'string' && form.test(v);

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
export const amount = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(object) : []);

// One IPv4 address, written the one way there is (no leading zeros, no port).
export const ipv4 = (v) => (typeof v === 'string' && isIP(v) === 4 ? v : null);
// An IP address in its one canonical spelling, or null: no host names, no
// ports, no zone (`%…`), nothing that only resembles an address. An IPv4
// address written as IPv6 (`::ffff:…`) is that IPv4 address.
export function peerAddress(v) {
  if (typeof v !== 'string' || v.length > 45 || v.includes('%')) return null;
  if (isIP(v) === 4) return v;
  if (isIP(v) !== 6) return null;
  let canonical;
  try { canonical = new URL(`http://[${v}]/`).hostname.slice(1, -1); } catch { return null; }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) { const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)]; return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  return canonical === v ? v : null;
}

// An address somebody outside can hold: not loopback, private, link-local,
// carrier-grade NAT, multicast or reserved. (Documentation ranges are not told
// apart: they do not occur on the wire.)
export function outsideAddress(address) {
  const v = peerAddress(address);
  if (!v) return false;
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  // Global unicast is 2000::/3. ::, ::1, fc00::/7, fe80::/10 and ff00::/8 are not.
  return /^[23][0-9a-f]{3}:/.test(v);
}

// settings.aws.neverBlock: addresses and ranges that are ours although this
// AWS account does not list them (hosts elsewhere, people, services). IPv4
// addresses or CIDRs, at most 100. Nothing inside is ever a candidate.
export const MAX_NEVER_BLOCK = 100;
export function validNeverBlock(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_NEVER_BLOCK) throw new Error(`aws.neverBlock must be a list of at most ${MAX_NEVER_BLOCK} IPv4 addresses or CIDRs`);
  return value.map((entry) => {
    const [address, bits, more] = typeof entry === 'string' ? entry.trim().split('/') : [];
    if (!ipv4(address) || more !== undefined || (bits !== undefined && (!/^\d{1,2}$/.test(bits) || Number(bits) > 32))) throw new Error(`aws.neverBlock: ${JSON.stringify(entry).slice(0, 60)} is not an IPv4 address or CIDR`);
    return bits === undefined ? address : `${address}/${Number(bits)}`;
  });
}
const number = (address) => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
export function inRange(address, range) {
  const [base, bits = '32'] = range.split('/'), size = 2 ** (32 - Number(bits));
  return Math.floor(number(address) / size) === Math.floor(number(base) / size);
}

// Whether the inventory (agent/aws.js) can say which addresses are ours: every
// listing that names one answered, and it is no older than three of its own
// scans. With a listing missing, or with last week's, one of our own nodes
// could be taken for a stranger.
export const INVENTORY_MAX_AGE_MS = 30 * 60_000;
const OURS_FROM = ['ec2:DescribeRegions', 'ec2:DescribeInstances', 'ec2:DescribeAddresses', 'ec2:DescribeNatGateways'];
const current = (inventory, now) => Number.isFinite(Date.parse(inventory?.at)) && now - Date.parse(inventory.at) <= INVENTORY_MAX_AGE_MS && Date.parse(inventory.at) <= now + 60_000;
export const knowsOurs = (inventory, now) => current(inventory, now) && Array.isArray(inventory.instances) && Array.isArray(inventory.addresses) && Array.isArray(inventory.natGateways)
  && Array.isArray(inventory.errors) && !inventory.errors.some((e) => OURS_FROM.includes(e?.scope));
// Whether it can say which instances there are, and where.
export const knowsInstances = (inventory, now) => current(inventory, now) && Array.isArray(inventory.instances) && Array.isArray(inventory.errors) && !inventory.errors.some((e) => OURS_FROM.slice(0, 2).includes(e?.scope));
// Every address of ours it lists: public and private of each instance, Elastic IPs, NAT gateways.
export const ourAddresses = (inventory) => new Set([...list(inventory?.instances).flatMap((i) => [i.publicIp, i.privateIp]), ...list(inventory?.addresses).map((a) => a.publicIp),
  ...list(inventory?.natGateways).map((n) => n.publicIp)].map(peerAddress).filter(Boolean));

const client = (v) => (is(PEER_CLIENT, v) ? v : 'other');
// One connection as the probe reports it (agent/probe.py, bulkPeers).
export function probePeer(p) {
  const address = peerAddress(p?.address), sentBytes = count(p?.sentBytes), seconds = count(p?.seconds);
  if (!address || sentBytes === null || seconds === null) return null;
  return { address, inbound: p.inbound === true, seconds, sentBytes, blockBytes: count(p.blockBytes) ?? 0, client: client(p.client) };
}

// One peer of the report (agent/aws-egress.js, peers), or null.
export function reportPeer(p) {
  const address = peerAddress(p?.address), hosts = count(p?.hosts), sentBytes = count(p?.sentBytes), bytesPerSecond = count(p?.bytesPerSecond);
  if (!address || !is(GROUP, p.network) || hosts === null || sentBytes === null || bytesPerSecond === null) return null;
  // `regions`: what its counting hosts measured in each region, never more than the whole says.
  const seen = new Set();
  const regions = list(p.regions).filter((r) => is(REGION, r.region) && !seen.has(r.region) && seen.add(r.region) && Number.isInteger(r.countingHosts) && r.countingHosts > 0 && count(r.sentBytes) !== null && count(r.bytesPerSecond) !== null).slice(0, 40)
    .map((r) => ({ region: r.region, countingHosts: Math.min(hosts, r.countingHosts), sentBytes: Math.min(sentBytes, r.sentBytes), bytesPerSecond: Math.min(bytesPerSecond, r.bytesPerSecond) }));
  return { network: p.network, group: is(GROUP, p.group) ? p.group : p.network, address, client: client(p.client), hosts, countingHosts: Math.min(hosts, count(p.countingHosts) ?? 0),
    sentBytes, blockBytes: count(p.blockBytes) ?? 0, bytesPerSecond, regions, inbound: p.inbound === true, at: time(p.at),
    candidate: p.candidate === true && isIP(address) === 4 };
}
// A peer is in the evidence of a group (one network in one region) when this many of its counting
// hosts are in that region: the same three that make a candidate (agent/aws-egress.js, CANDIDATE).
export const EVIDENCE_HOSTS = 3;
// What a peer's counting hosts in one region measured (`regions` of the report's peer), or null when there are too few of them there.
export const peerIn = (peer, region) => (Array.isArray(peer?.regions) ? peer.regions.find((r) => r?.region === region && r.countingHosts >= EVIDENCE_HOSTS) : null) || null;
// How much of a group's rise an address would explain at the rate it is taking now, 0 to 1, to four
// decimals and never rounded up: the bytes per second its counting hosts in that region measured, for
// six hours, over the bytes the group is above what was expected. It compares a rate with a rise. It
// does not say the address caused the rise: a connection that is twenty minutes old and fast reads the
// same as one that has been taking for six hours. `takenBytes` (what those hosts have sent it) says which.
export const peerShare = (here, excessBytes) => (count(excessBytes) > 0 ? Math.min(1, Math.floor((count(here?.bytesPerSecond) ?? 0) * 6 * 3600 * 1e4 / excessBytes) / 1e4) : 0);

const STATES = ['normal', 'above', 'high', 'learning'];
const series = (v, size) => (Array.isArray(v) ? v.slice(-size).map((x) => count(x) ?? 0) : []);
// A group of the report through an allowlist. `full` adds what names a machine.
export function reportGroup(g, full = false) {
  if (!object(g) || !is(REGION, g.region) || !is(GROUP, g.group) || !STATES.includes(g.state)) return null;
  const out = { region: g.region, group: g.group, instances: count(g.instances) ?? 0, baselinePerDayBytes: count(g.baselinePerDayBytes), last24hBytes: count(g.last24hBytes) ?? 0,
    recent6hBytes: count(g.recent6hBytes) ?? 0, expected6hBytes: count(g.expected6hBytes), ratio: count(g.ratio), excessBytes: amount(g.excessBytes), state: g.state, since: time(g.since),
    daily: series(g.daily, 15), hourly: series(g.hourly, 72) };
  if (full) out.top = list(g.top).slice(0, 8).filter((i) => is(INSTANCE, i.id)).map((i) => ({ id: i.id, name: is(GROUP, i.name) ? i.name : null,
    recent6hBytes: count(i.recent6hBytes) ?? 0, expected6hBytes: count(i.expected6hBytes) ?? 0 }));
  return out;
}
export const reportGroups = (report, full = false) => list(report?.groups).map((g) => reportGroup(g, full)).filter(Boolean);
export const reportPeers = (report) => list(report?.peers).map(reportPeer).filter(Boolean);
// What could not be read, and the name of the error: a name, never a message.
// `group`: one group of the region alone (its recent hours have a gap); without
// it, the whole region did not answer.
export const reportErrors = (report) => list(report?.errors).filter((e) => (is(REGION, e.region) || e.region === 'account') && is(NAME, e.scope))
  .map((e) => ({ region: e.region, scope: e.scope, error: is(NAME, e.error) ? e.error : 'collection failed', ...(is(GROUP, e.group) ? { group: e.group } : {}) }));
