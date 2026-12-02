// The block list: outside addresses the console denies at the network ACLs of
// every region it runs instances in. The web process is the only writer of the
// list (server/blocklist.js), the agent applies it (agent/aws-blocklist.js), and
// what may be on it is decided here, in one place, for every path that writes.
// Nothing in this file reads a file or calls anybody.
import { isIP } from 'node:net';
import { inRange, ipv4, is, knowsOurs, ourAddresses, outsideAddress, validNeverBlock, REGION } from './egress.js';

// A network ACL holds 20 rules a direction, its default rules included.
export const MAX_BLOCKS = 12;
// The rule numbers the console owns, inbound and outbound. Nothing outside
// them is ever created, changed or deleted.
export const BLOCK_RULES = Object.freeze({ first: 1, last: 40 });
// How long a block lasts when nobody says: the worker's always do.
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 365;
export const MAX_REASON = 200;

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

// Text somebody typed, as it is kept: control characters out, ends trimmed.
export const cleanReason = (v) => (typeof v === 'string' ? [...v].filter((ch) => { const c = ch.codePointAt(0); return c >= 32 && c !== 127 && !(c >= 0x80 && c <= 0x9f); }).join('').trim() : '');

// Who added a block: an account as operations record it ({ id, login, token? }),
// or the triage worker ({ worker: <its id> }).
const validBy = (by) => (!object(by) ? null : typeof by.worker === 'string' && /^[a-z][a-z0-9-]{0,38}$/.test(by.worker) ? { worker: by.worker }
  : Number.isSafeInteger(by.id) && typeof by.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(by.login) ? { id: by.id, login: by.login, ...(typeof by.token === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(by.token) ? { token: by.token } : {}) } : null);
function validBlock(b) {
  const address = ipv4(b?.address), addedAt = time(b?.addedAt), by = validBy(b?.by);
  if (!address || !addedAt || !by || (b.expiresAt !== null && !time(b.expiresAt))) return null;
  return { address, addedAt, by, reason: cleanReason(b.reason).slice(0, MAX_REASON), incident: typeof b.incident === 'string' && /^[a-f0-9]{16}$/.test(b.incident) ? b.incident : null, expiresAt: b.expiresAt === null ? null : time(b.expiresAt) };
}
// The list as it is on disk, or null when there is none that can be read: a
// file that is not a list blocks nothing and unblocks nothing.
export function readBlocklist(doc) {
  if (!object(doc) || doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.seq) || doc.seq < 0 || !Array.isArray(doc.blocks)) return null;
  const seen = new Set();
  const blocks = doc.blocks.map(validBlock).filter((b) => b && !seen.has(b.address) && seen.add(b.address));
  return { schemaVersion: 1, seq: doc.seq, updatedAt: time(doc.updatedAt), blocks };
}
// The blocks in force at `now`: one that has run out is not, whether or not anybody has removed it yet.
export const activeBlocks = (list, now) => (list?.blocks || []).filter((b) => b.expiresAt === null || Date.parse(b.expiresAt) > now);

// Why an address may not be on the list, in plain words, or null when it may.
//   blocks      the blocks in force (leave out to ask only about the address itself)
//   inventory   data/aws/inventory.json: what is ours, when it is whole and no older than half an hour at `now`
//   neverBlock  settings.aws.neverBlock: what is ours although the inventory does not list it
// The same rules, in the same order, make a peer a candidate or not (agent/aws-egress.js).
export function blockRefusal(address, { blocks = [], inventory = null, neverBlock = [], now = Date.now() } = {}) {
  if (typeof address !== 'string' || address.includes('/')) return 'a block is one address, not a range';
  if (isIP(address) === 6) return 'IPv6 addresses cannot be blocked yet';
  if (!ipv4(address)) return 'not an IPv4 address';
  if (!outsideAddress(address)) return 'not an address of the public internet (loopback, private, link-local, carrier-grade NAT, multicast or reserved)';
  if (!knowsOurs(inventory, now)) return 'cannot tell which addresses are ours right now (the AWS inventory is missing, incomplete or more than half an hour old)';
  if (ourAddresses(inventory).has(address)) return 'this is one of our own addresses';
  let never;
  try { never = validNeverBlock(neverBlock); } catch { return 'the never-block list in the settings cannot be read'; }
  if (never.some((range) => inRange(address, range))) return 'this address is on the never-block list (settings: aws.neverBlock)';
  if (blocks.some((b) => b.address === address)) return 'this address is blocked already';
  if (blocks.length >= MAX_BLOCKS) return `${MAX_BLOCKS} addresses are blocked already, which is as many as fit; unblock one first`;
  return null;
}

// What the agent last wrote about the network ACLs (agent/aws-blocklist.js),
// through an allowlist: region, ACL and VPC ids, addresses, rule numbers, error names.
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/, ACL = /^acl-[0-9a-f]{8,17}$/, VPC = /^vpc-[0-9a-f]{8,17}$/;
const names = (v) => (Array.isArray(v) ? v.filter((x) => is(NAME, x)).slice(0, 20) : []);
const addresses = (v) => (Array.isArray(v) ? v.map(ipv4).filter(Boolean).slice(0, 40) : []);
export function readBlockState(doc) {
  if (!object(doc) || !time(doc.at) || !Number.isSafeInteger(doc.seq) || !Array.isArray(doc.regions)) return null;
  return { at: time(doc.at), seq: doc.seq, errors: names(doc.errors), refused: addresses(doc.refused),
    regions: doc.regions.filter((r) => object(r) && is(REGION, r.region)).slice(0, 60).map((r) => ({ region: r.region, errors: names(r.errors),
      acls: (Array.isArray(r.acls) ? r.acls : []).filter((a) => object(a) && is(ACL, a.id)).slice(0, 200).map((a) => ({ id: a.id, vpcId: is(VPC, a.vpcId) ? a.vpcId : null,
        inbound: addresses(a.inbound), outbound: addresses(a.outbound), errors: names(a.errors),
        foreign: (Array.isArray(a.foreign) ? a.foreign : []).filter((f) => object(f) && Number.isSafeInteger(f.number) && ['inbound', 'outbound'].includes(f.direction)).slice(0, 80).map((f) => ({ number: f.number, direction: f.direction })) })) })) };
}
// Where one address stands: denied in both directions on how many of the ACLs that were read.
export function placed(state, address) {
  const acls = (state?.regions || []).flatMap((r) => r.acls);
  return { acls: acls.length, inPlace: acls.filter((a) => a.inbound.includes(address) && a.outbound.includes(address)).length };
}
// Every address the last state saw denied anywhere, in either direction.
export const addressesInPlace = (state) => new Set((state?.regions || []).flatMap((r) => r.acls.flatMap((a) => [...a.inbound, ...a.outbound])));
// Every fault of the last pass: [{ region | 'account', error }], one of each.
export function stateErrors(state) {
  const all = [...(state?.errors || []).map((error) => ({ region: 'account', error })), ...(state?.regions || []).flatMap((r) => [...r.errors, ...r.acls.flatMap((a) => a.errors)].map((error) => ({ region: r.region, error })))];
  const seen = new Set();
  return all.filter((e) => !seen.has(`${e.region}\n${e.error}`) && seen.add(`${e.region}\n${e.error}`));
}
