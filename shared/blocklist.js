// The block list: outside addresses the console denies at the network ACLs that
// were tagged for it. The web process is the only writer of the list
// (server/blocklist.js), the agent applies it (agent/aws-blocklist.js), and
// what may be on it is decided here, in one place, for every path that writes.
// Nothing in this file reads a file or calls anybody.
import { isIP } from 'node:net';
import { inRange, ipv4, is, knowsOurs, ourAddresses, outsideAddress, validNeverBlock, REGION } from './egress.js';

// A network ACL holds 20 rules a direction, its default rules included.
export const MAX_BLOCKS = 12;
// The rule numbers the console works in, inbound and outbound. Nothing outside
// them is ever created, changed or deleted, and inside them only what the list
// has a record of.
export const BLOCK_RULES = Object.freeze({ first: 1, last: 40 });
// The network ACLs the list is applied to: those somebody tagged for it, and no
// other. Which ones is the operator's choice; the IAM policy enforces it.
export const ACL_TAG = Object.freeze({ key: 'DashStatusBlocklist', value: 'managed' });
// How long a block lasts when nobody says: the worker's always do.
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 365;
export const MAX_REASON = 200;
// What was lifted is kept this long, and this many: it is the agent's record of
// which denies are the console's to remove.
export const LIFTED_KEEP_MS = 90 * 86400_000;
export const LIFTED_MAX = 200;
// The triage worker's part is narrower than an administrator's (server/web.js):
export const WORKER = Object.freeze({
  reportMaxAgeMs: 45 * 60_000, // the data transfer report it acts on is at most this old
  minShare: 0.2, // the peer accounts for at least this much of the rise
  maxBlocks: 3, // blocks of its own in force at once
  liftHoldsMs: 30 * 86400_000, // an administrator's unblock holds against it this long
});

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

// Text somebody typed, as it is kept: no control characters, and none of the
// characters that reorder or hide text (bidirectional controls, zero-width
// characters, line and paragraph separators); ends trimmed.
const HIDDEN = [[0, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
export const cleanReason = (v) => (typeof v === 'string' ? [...v].filter((ch) => { const c = ch.codePointAt(0); return !HIDDEN.some(([from, to]) => c >= from && c <= to); }).join('').trim() : '');

// Who added a block: an account as operations record it ({ id, login, token? }),
// or the triage worker ({ worker: <its id> }). Who lifted one: an account, or
// nobody ({ expiry: true }: it ran out).
const account = (by) => (object(by) && Number.isSafeInteger(by.id) && typeof by.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(by.login)
  ? { id: by.id, login: by.login, ...(typeof by.token === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(by.token) ? { token: by.token } : {}) } : null);
const validBy = (by) => (object(by) && typeof by.worker === 'string' && /^[a-z][a-z0-9-]{0,38}$/.test(by.worker) ? { worker: by.worker } : account(by));
function validBlock(b) {
  const address = ipv4(b?.address), addedAt = time(b?.addedAt), by = validBy(b?.by);
  if (!address || !addedAt || !by || (b.expiresAt !== null && !time(b.expiresAt))) return null;
  return { address, addedAt, by, reason: cleanReason(b.reason).slice(0, MAX_REASON), incident: typeof b.incident === 'string' && /^[a-f0-9]{16}$/.test(b.incident) ? b.incident : null, expiresAt: b.expiresAt === null ? null : time(b.expiresAt) };
}
function validLift(l) {
  const address = ipv4(l?.address), at = time(l?.at), by = object(l?.by) && l.by.expiry === true ? { expiry: true } : account(l?.by);
  return address && at && by ? { address, at, by } : null;
}
// The list as it is on disk, or null when there is none that can be read: a
// file that is not a list blocks nothing and unblocks nothing. `lifted`: the
// addresses that were on it and are not any more.
export function readBlocklist(doc) {
  if (!object(doc) || doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.seq) || doc.seq < 0 || !Array.isArray(doc.blocks) || (doc.lifted !== undefined && !Array.isArray(doc.lifted))) return null;
  const seen = new Set(), once = new Set();
  const blocks = doc.blocks.map(validBlock).filter((b) => b && !seen.has(b.address) && seen.add(b.address));
  const lifted = (doc.lifted || []).map(validLift).filter((l) => l && !once.has(l.address) && once.add(l.address)).slice(0, LIFTED_MAX);
  return { schemaVersion: 1, seq: doc.seq, updatedAt: time(doc.updatedAt), blocks, lifted };
}
// The blocks in force at `now`: one that has run out is not, whether or not anybody has removed it yet.
export const activeBlocks = (list, now) => (list?.blocks || []).filter((b) => b.expiresAt === null || Date.parse(b.expiresAt) > now);
// The addresses the list has a record of having let go, at `now`: those somebody
// unblocked or that were dropped when they ran out, and those that have run out
// and are still on it. Never one that is in force again. The agent removes a
// deny only for one of these (or for a block the guard rails refuse now).
export function liftedAddresses(list, now) {
  const active = new Set(activeBlocks(list, now).map((b) => b.address));
  return [...new Set([...(list?.lifted || []).map((l) => l.address), ...(list?.blocks || []).map((b) => b.address)])].filter((a) => !active.has(a));
}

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
//   read      false for a region that could not be read on that pass: its ACLs are as the pass before left them on record
//   inbound, outbound   the addresses denied there and in effect (a deny behind a rule that allows the address is not)
//   foreign   entries in the rule numbers that are not a deny of one address: number and direction
//   unowned   denies of one address there that the list has no record of: in place, not on the list, never removed
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/, ACL = /^acl-[0-9a-f]{8,17}$/, VPC = /^vpc-[0-9a-f]{8,17}$/;
const names = (v) => (Array.isArray(v) ? v.filter((x) => is(NAME, x)).slice(0, 20) : []);
const addresses = (v) => (Array.isArray(v) ? v.map(ipv4).filter(Boolean).slice(0, 40) : []);
const numbered = (v) => (Array.isArray(v) ? v : []).filter((f) => object(f) && Number.isSafeInteger(f.number) && ['inbound', 'outbound'].includes(f.direction)).slice(0, 80);
export function readBlockState(doc) {
  if (!object(doc) || !time(doc.at) || !Number.isSafeInteger(doc.seq) || !Array.isArray(doc.regions)) return null;
  return { at: time(doc.at), seq: doc.seq, errors: names(doc.errors), refused: addresses(doc.refused),
    regions: doc.regions.filter((r) => object(r) && is(REGION, r.region)).slice(0, 60).map((r) => ({ region: r.region, read: r.read !== false, errors: names(r.errors),
      acls: (Array.isArray(r.acls) ? r.acls : []).filter((a) => object(a) && is(ACL, a.id)).slice(0, 200).map((a) => ({ id: a.id, vpcId: is(VPC, a.vpcId) ? a.vpcId : null,
        inbound: addresses(a.inbound), outbound: addresses(a.outbound), errors: names(a.errors), foreign: numbered(a.foreign).map((f) => ({ number: f.number, direction: f.direction })),
        unowned: numbered(a.unowned).filter((u) => ipv4(u.address)).map((u) => ({ number: u.number, direction: u.direction, address: u.address })) })) })) };
}
// Where one address stands: denied and in effect in both directions on how many of the ACLs on record.
export function placed(state, address) {
  const acls = (state?.regions || []).flatMap((r) => r.acls);
  return { acls: acls.length, inPlace: acls.filter((a) => a.inbound.includes(address) && a.outbound.includes(address)).length };
}
// Every address the list has a record of that the last state has denied anywhere, in either direction.
export const addressesInPlace = (state) => new Set((state?.regions || []).flatMap((r) => r.acls.flatMap((a) => [...a.inbound, ...a.outbound])));
// Denies the list has no record of: in place, not on the list.
export const unownedDenies = (state) => (state?.regions || []).flatMap((r) => r.acls.flatMap((a) => a.unowned.map((u) => ({ region: r.region, acl: a.id, ...u }))));
// Every fault of the last pass: [{ region | 'account', error }], one of each.
export function stateErrors(state) {
  const all = [...(state?.errors || []).map((error) => ({ region: 'account', error })), ...(state?.regions || []).flatMap((r) => [...r.errors, ...r.acls.flatMap((a) => a.errors)].map((error) => ({ region: r.region, error })))];
  const seen = new Set();
  return all.filter((e) => !seen.has(`${e.region}\n${e.error}`) && seen.add(`${e.region}\n${e.error}`));
}
